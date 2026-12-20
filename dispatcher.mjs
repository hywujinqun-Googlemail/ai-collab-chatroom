import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { checkChannelAccess, InputError, isDirect, memberId } from './config.mjs';
import { CLI_DEFAULT, responderArguments } from './responder-options.mjs';
import { cleanText, createEventCollector } from './events.mjs';

const DEFAULT_PROMPT = [
  '{{origin}}刚在聊天室 {{channel}} 中向你发消息（消息 #{{message_id}}）。{{proxy_note}}',
  '用 ai-chatroom MCP 的 chat_unread 查看待办，并用 chat_read（reader={{member}}、channel={{channel}}、message_id={{message_id}}）读取触发消息。代贴即使显示为你自己发送，也要读取这条消息。',
  '开始工作及到达实际里程碑时，用 chat_report_progress 报告 member={{member}}、run_id={{run_id}} 和 stage。只有能估计时才填 percent。',
  '完成后请调用 chat_post，以 {{member}} 身份在原频道 {{channel}} 简明回复，并设置 reply_to 为 {{message_id}}。',
  '群主明确要求接力时，才在该引用回复中填写 next_assignee。普通 @ 只用于沟通。',
].join('\n');
const TEMPLATE = /\{\{(prompt|member|channel|message_id|workspace|db_path|model|effort|run_id|proxy_note|origin|sender)\}\}/g;
const TERMINATION_GRACE_MS = 1200;
const OUTPUT_UPDATE_MS = 1000;
const TAIL_BYTES = 8192;
const RELAY_MEMORY_MS = 15_000;
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const SESSION_PATTERNS = {
  codex: new RegExp('session id:\\s*(' + UUID + ')', 'i'),
  claude: new RegExp('"session_id"\\s*:\\s*"(' + UUID + ')"', 'i'),
};

export function fillTemplate(template, values) {
  return template.replace(TEMPLATE, (token, key) => values[key] ?? token);
}

export function stopChild(child, signal) {
  if (!child?.pid) return;
  try {
    if (process.platform === 'win32') child.kill(signal);
    else process.kill(-child.pid, signal);
  } catch (error) {
    if (error.code !== 'ESRCH') throw error;
  }
}

function appendTail(previous, chunk) {
  const next = previous + chunk.toString('utf8');
  return next.length > TAIL_BYTES ? next.slice(-TAIL_BYTES) : next;
}

// 失败原因取子进程最后一行有内容的输出（优先 stderr），去掉终端颜色码，截断到 240 字。
export function lastLine(text) {
  const lines = String(text ?? '').replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '').split(/\r?\n/)
    .map(line => line.replace(/\s+/g, ' ').trim()).filter(Boolean);
  const line = lines.at(-1) ?? '';
  return line.length > 240 ? line.slice(0, 239) + '…' : line;
}

export function profileLabel(profile) {
  const parts = [profile.model ? '模型 ' + profile.model : '本机 CLI 默认模型'];
  if (profile.effort) parts.push('思考强度 ' + profile.effort);
  return parts.join('，');
}

export function createDispatcher(config, {
  publish = () => {},
  spawnResponder = spawn,
  effectivePort = () => config.port,
  onError = error => process.stderr.write(error.message + '\n'),
  executions,
} = {}) {
  const available = new Map(config.members.filter(member => member.role === 'ai' && config.responders[member.id]?.enabled)
    .map(({ id }) => [id, config.responders[id]]));
  const aiMembers = new Set(config.members.filter(member => member.role === 'ai').map(member => member.id));
  const relayLimit = Number.isSafeInteger(config.relayLimit) && config.relayLimit >= 0 ? config.relayLimit : 2;
  const running = new Map();
  const pending = new Map();
  const errors = new Map();
  const finishedChains = new Map();
  const lastTrigger = new Map();
  let enabled = config.autoWake;
  let relayEnabled = false;
  try { relayEnabled = executions?.relaySetting?.() ?? false; } catch (error) { onError(error); }
  let closed = false;
  let errorId = 0;

  function snapshot() {
    const summarize = ({ member, message, relay }) => ({ member, message_id: message.id, ...(relay ? { relay_from: relay.from, relay_depth: relay.depth } : {}) });
    return {
      enabled, responders: [...available.keys()],
      relay: { enabled: relayEnabled, limit: relayLimit },
      running: [...running.values()].map(summarize), queued: [...pending.values()].map(summarize),
      errors: [...errors.values()],
    };
  }

  function changed() {
    if (!closed) publish(snapshot());
  }

  function persist(fn) {
    if (!executions) return;
    try { return fn(executions); } catch (error) { onError(error); }
  }

  function noteFailure(member, message, extra = {}) {
    if (!closed) errors.set(member, { id: ++errorId, member, message, kind: 'error', ...extra });
  }

  function noteRelay(member, message) {
    if (!closed) errors.set('relay:' + member, { id: ++errorId, member, message, kind: 'notice' });
  }

  function terminal(job, status, detail) {
    persist(store => store.transition(job.id, status, detail));
  }

  function terminate(job) {
    clearTimeout(job.timeout);
    try {
      stopChild(job.child, 'SIGTERM');
    } catch (error) {
      onError(error);
    }
    if (!job.force) job.force = setTimeout(() => {
      try { stopChild(job.child, 'SIGKILL'); } catch (error) { onError(error); }
    }, TERMINATION_GRACE_MS);
  }

  function describe(job, base) {
    const rawTail = lastLine(job.stderr) || lastLine(job.stdout);
    const tail = rawTail ? cleanText(rawTail, config.redactNames) : '';
    const safeBase = cleanText(base, config.redactNames);
    return job.member + '（' + profileLabel(job.profile) + '）' + safeBase + (tail ? ' 最后输出：' + tail : '');
  }

  function finish(job, failure) {
    if (running.get(job.member) !== job) return;
    try { job.events?.flush(); } catch (error) { onError(error); }
    clearTimeout(job.timeout);
    clearTimeout(job.force);
    running.delete(job.member);
    const message = failure ? describe(job, failure) : undefined;
    terminal(job, job.outcome ?? (message ? 'failed' : 'completed'), message);
    if (message) noteFailure(job.member, message, { model: job.profile.model, effort: job.profile.effort });
    finishedChains.set(job.member, { authorization: job.authorization, at: Date.now() });
    const next = pending.get(job.member);
    pending.delete(job.member);
    job.resolve();
    if (!closed && next) start(next);
    changed();
  }

  function captureSession(job, adapter, args) {
    const flag = args.indexOf('--session-id');
    if (flag >= 0 && new RegExp('^' + UUID + '$', 'i').test(args[flag + 1] ?? '')) {
      job.session = args[flag + 1];
      persist(store => store.session(job.id, job.session));
      return;
    }
    job.sessionPattern = adapter.sessionPattern ? new RegExp(adapter.sessionPattern, 'i') : SESSION_PATTERNS[adapter.engine];
  }

  function adoptSession(job, found) {
    if (job.session || !found) return;
    job.session = found;
    persist(store => store.session(job.id, found));
  }

  function scanSession(job) {
    if (job.session || !job.sessionPattern) return;
    const found = (job.stdout + '\n' + job.stderr).match(job.sessionPattern)?.[1];
    if (found) {
      job.session = found;
      persist(store => store.session(job.id, found));
    }
  }

  function start(job) {
    const { member, message, profile } = job;
    const adapter = available.get(member);
    const origin = job.relay ? job.relay.from + ' ' : message.sender === 'owner' ? '群主' : message.sender + ' ';
    const proxyNote = job.source === 'proxy' ? '这是群主代贴的内容，群主明确请你处理。' : job.relay ?
      '这是 ' + job.relay.from + ' 在公开频道点名你（AI 接力，第 ' + job.relay.depth + '/' + relayLimit +
      ' 次）。请处理本次交接，在原频道引用回复。后续接力须按群主明确指示。' : '';
    const values = {
      member, channel: message.channel, message_id: String(message.id),
      workspace: config.workspaceRoot, db_path: config.dbPath,
      model: profile.model ?? '', effort: profile.effort ?? '', run_id: job.id,
      proxy_note: proxyNote, origin, sender: message.sender,
    };
    values.prompt = fillTemplate(config.wakePrompt ?? DEFAULT_PROMPT, values);
    job.done = new Promise(resolveJob => { job.resolve = resolveJob; });
    job.stdout = '';
    job.stderr = '';
    running.set(member, job);
    terminal(job, 'starting');
    try {
      const args = responderArguments(adapter, profile, arg => fillTemplate(arg, values));
      captureSession(job, adapter, args);
      job.events = createEventCollector({
        engine: adapter.engine,
        emit: (kind, text) => persist(store => store.event?.(job.id, kind, text)),
        onSession: found => adoptSession(job, found),
      });
      const child = spawnResponder(fillTemplate(adapter.command, values), args, {
        cwd: resolve(config.workspaceRoot, fillTemplate(adapter.cwd, values)),
        env: {
          ...process.env,
          CHATROOM_TARGET_MEMBER: member, CHATROOM_MEMBER: member, CHATROOM_CHANNEL: message.channel,
          CHATROOM_TRIGGER_MSG_ID: String(message.id), CHATROOM_PORT: String(effectivePort()),
          COLLAB_WORKSPACE: config.workspaceRoot, CHATROOM_DB_PATH: config.dbPath,
          CHATROOM_MODEL: values.model, CHATROOM_EFFORT: values.effort, CHATROOM_RUN_ID: job.id,
          CHATROOM_RELAY_DEPTH: String(job.relay?.depth ?? 0),
          CHATROOM_HANDOFF_TOKEN: job.handoffToken,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: false,
        detached: process.platform !== 'win32',
      });
      job.child = child;
      child.once('spawn', () => {
        terminal(job, 'running');
        changed();
      });
      let lastOutput = 0;
      child.stdout?.on('data', chunk => {
        job.stdout = appendTail(job.stdout, chunk);
        scanSession(job);
        try { job.events.feed('stdout', chunk); } catch (error) { onError(error); }
        const at = Date.now();
        if (at - lastOutput < OUTPUT_UPDATE_MS) return;
        lastOutput = at;
        persist(store => store.output(job.id));
        changed();
      });
      child.stderr?.on('data', chunk => {
        job.stderr = appendTail(job.stderr, chunk);
        scanSession(job);
        try { job.events.feed('stderr', chunk); } catch (error) { onError(error); }
      });
      child.once('error', () => { job.failure = '无法启动唤醒命令，请检查可执行文件和工作目录。'; });
      child.once('close', (code, signal) => {
        let failure = job.failure;
        if (!failure && code !== 0) {
          failure = code === null ? '唤醒进程已中止（' + signal + '）。' : '唤醒进程退出，退出码 ' + code + '。';
        }
        finish(job, failure);
      });
      if (adapter.timeoutMs > 0) {
        job.timeout = setTimeout(() => {
          job.outcome = 'timed_out';
          job.failure = '唤醒超时，请检查客户端或延长唤醒等待时间。';
          terminate(job);
        }, adapter.timeoutMs);
      }
    } catch {
      finish(job, '无法启动唤醒命令，请检查可执行文件和工作目录。');
    }
  }

  // 首次启动即使用目标成员当前保存的模型和思考强度；失败时不改用其他模型。
  function schedule(member, message, source, relay = null) {
    const profile = persist(store => store.preference(member)) ?? CLI_DEFAULT;
    const handoffToken = randomUUID();
    const authorization = {
      proof: createHash('sha256').update(handoffToken).digest('hex'),
      message, depth: relay?.depth ?? 0, used: false,
    };
    const job = { id: randomUUID(), member, message, source, profile, relay, handoffToken, authorization };
    const waiting = running.has(member);
    const saved = persist(store => store.create({
      id: job.id, member, channel: message.channel, message_id: message.id, source,
      status: waiting ? 'queued' : 'starting', profile, relay,
    }));
    if (executions && !saved) {
      noteFailure(member, '无法保存执行记录，请检查聊天室数据库。');
      return null;
    }
    if (waiting) {
      const previous = pending.get(member);
      if (previous) terminal(previous, 'superseded', '已合并到同一席位的新任务。');
      pending.set(member, job);
    } else start(job);
    return job.id;
  }

  function enqueueRelay(message, { member, proof }) {
    if (!enabled || !relayEnabled || isDirect(message.channel) ||
        member === message.sender || !available.has(member) || message.id <= (lastTrigger.get(member) ?? 0)) return false;
    const recent = finishedChains.get(message.sender);
    const candidates = [running.get(message.sender)?.authorization,
      recent && Date.now() - recent.at < RELAY_MEMORY_MS ? recent.authorization : null];
    const authorized = candidates.find(entry => entry?.proof === proof && !entry.used &&
      entry.message.id === message.reply_to && entry.message.channel === message.channel &&
      (!message.task_id || message.task_id === entry.message.task_id));
    if (!authorized) return false;
    lastTrigger.set(member, message.id);
    const depth = authorized.depth + 1;
    if (depth > relayLimit) {
      noteRelay(member, '接力已达上限（每条链最多 ' + relayLimit + ' 次）：' + message.sender + ' 在 #' + message.id +
        ' 点名 ' + member + '，消息照常显示，未启动 ' + member + '。');
      return true;
    }
    authorized.used = Boolean(schedule(member, message, 'auto', { from: message.sender, depth }));
    return true;
  }

  function enqueue(message, { ownerAction = false, handoff } = {}) {
    if (closed) return;
    if (message.sender !== 'owner') {
      if (handoff && aiMembers.has(message.sender) && message.via_proxy === false && enqueueRelay(message, handoff)) changed();
      return;
    }
    if (!ownerAction || message.via_proxy !== false) return;
    const targets = isDirect(message.channel) ? [message.channel.slice(3)] :
      message.mentions.includes('all') ? [...available.keys()] : message.mentions;
    let updated = false;
    for (const member of new Set(targets)) {
      if (!available.has(member) || message.id <= (lastTrigger.get(member) ?? 0)) continue;
      lastTrigger.set(member, message.id);
      if (!enabled) continue;
      schedule(member, message, 'auto');
      updated = true;
    }
    if (updated) changed();
  }

  function proxyTarget(requested, channel) {
    const member = memberId(config, requested);
    if (!available.has(member)) throw new InputError('此席位尚未启用唤醒命令，可直接代贴。');
    checkChannelAccess(member, channel);
    return member;
  }

  return {
    snapshot, enqueue, proxyTarget,
    requestProxy(message, requested) {
      const member = proxyTarget(requested, message.channel);
      if (!message.via_proxy || message.sender === 'owner') throw new InputError('请从代贴发送栏发起手动唤醒。');
      if (closed || message.id <= (lastTrigger.get(member) ?? 0)) return null;
      lastTrigger.set(member, message.id);
      const id = schedule(member, message, 'proxy');
      changed();
      return id;
    },
    toggle(next) {
      if (next !== undefined && typeof next !== 'boolean') throw new InputError('enabled 必须是布尔值。');
      enabled = next ?? !enabled;
      if (!enabled) {
        for (const [member, job] of pending) {
          if (job.source !== 'auto') continue;
          pending.delete(member);
          terminal(job, 'cancelled', '自动唤醒已关闭。');
        }
      }
      const current = snapshot();
      changed();
      return current;
    },
    setRelay(next) {
      if (typeof next !== 'boolean') throw new InputError('enabled 必须是布尔值。');
      relayEnabled = next;
      persist(store => store.saveRelay(next));
      if (!next) {
        for (const [member, job] of pending) {
          if (!job.relay) continue;
          pending.delete(member);
          terminal(job, 'cancelled', 'AI 接力已关闭。');
        }
        for (const key of [...errors.keys()]) if (key.startsWith('relay:')) errors.delete(key);
      }
      changed();
      return snapshot();
    },
    cancel({ member, run_id } = {}) {
      if (run_id !== undefined && (typeof run_id !== 'string' || !run_id.trim())) {
        throw new InputError('run_id 必须是非空字符串。');
      }
      const targetMember = member !== undefined ? memberId(config, member) : null;
      const targetRunId = run_id !== undefined ? run_id.trim() : null;
      if (!targetMember && !targetRunId) throw new InputError('请指定要停止的成员或运行 ID。');
      let stopped = false;
      let stoppedMember = targetMember;
      let stoppedRunId = targetRunId;

      for (const [m, job] of pending) {
        if ((targetMember && m !== targetMember) || (targetRunId && job.id !== targetRunId)) continue;
        pending.delete(m);
        terminal(job, 'cancelled', '群主手动停止。');
        stopped = true;
        stoppedMember = m;
        stoppedRunId = job.id;
      }

      for (const [m, job] of running) {
        if ((targetMember && m !== targetMember) || (targetRunId && job.id !== targetRunId)) continue;
        job.outcome = 'cancelled';
        job.failure = '群主手动停止。';
        terminate(job);
        stopped = true;
        stoppedMember = m;
        stoppedRunId = job.id;
      }

      if (stopped) changed();
      return { stopped, member: stoppedMember, run_id: stoppedRunId };
    },
    async close() {
      closed = true;
      for (const job of pending.values()) terminal(job, 'cancelled', '本地服务已停止。');
      pending.clear();
      const jobs = [...running.values()];
      for (const job of jobs) {
        job.outcome = 'cancelled';
        job.failure = '本地服务已停止。';
        terminate(job);
      }
      await Promise.all(jobs.map(job => job.done));
    },
  };
}
