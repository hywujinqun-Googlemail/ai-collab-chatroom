// 连接状态：谁能接活。自动检查只运行各 CLI 自带的登录／列表命令，不发起模型请求；
// 只有群主点「连接」才会按所选模型启动一次最小对话。进程存活不作为在线依据。
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { accessSync, constants, readFileSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { InputError, memberId } from './config.mjs';
import { cleanText, parseEventLine } from './events.mjs';
import { CLI_DEFAULT, responderArguments } from './responder-options.mjs';
import { fillTemplate, lastLine, stopChild } from './dispatcher.mjs';

export const CONNECT_PROMPT = '这是聊天室的连接测试。不要读取文件、不要调用任何工具、不要执行开工流程，只回复三个字：已连接';
const RECENT_MS = 10 * 60_000;
const CHECK_VALID_MS = 30 * 60_000;
const FAILURE_VALID_MS = 24 * 3600_000;
const AUTO_GAP_MS = 15_000;
const OUTPUT_LIMIT = 256 * 1024;

function execute(command, args, options) {
  return new Promise(done => {
    execFile(command, args, { maxBuffer: 1024 * 1024, ...options }, (error, stdout, stderr) =>
      done({ error, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') }));
  });
}

const ready = reason => ({ state: 'ready', reason });
const unknown = reason => ({ state: 'unknown', reason });
const down = reason => ({ state: 'disconnected', reason });

// WorkBuddy 经本机网关唤醒。网关目录取自环境变量或唤醒脚本，只读服务状态，不创建任务。
function workbuddyGateway(adapter) {
  const script = adapter.args.find(arg => /(^|\/)wake-workbuddy(?:\.example)?\.mjs$/.test(arg));
  if (!script) return null;
  if (process.env.WORKBUDDY_GATEWAY_DIR) return process.env.WORKBUDDY_GATEWAY_DIR;
  try {
    const content = readFileSync(script, 'utf8');
    const explicit = content.match(/['"]([^'"]*CodexWorkBuddyGateway\/[^'"/]+)\/scripts\/workbuddy-call\.mjs['"]/)?.[1];
    if (explicit) return explicit;
    const template = content.match(/`([^`]*CodexWorkBuddyGateway\/[^`/]+)`/)?.[1];
    if (template) return template.replace(/\$\{process\.env\.HOME\}/g, process.env.HOME ?? '');
    return '';
  } catch { return ''; }
}

export async function inspectResponder(adapter, { run = execute, now = Date.now } = {}) {
  const gateway = workbuddyGateway(adapter);
  if (gateway !== null) {
    if (!gateway) return unknown('找不到 WorkBuddy 网关位置。');
    const { error, stdout } = await run(gateway + '/bin/workbuddy-service', ['status'], { timeout: 10_000 });
    let value;
    try { value = JSON.parse(stdout); } catch { return error?.code === 'ENOENT' ? down('找不到 WorkBuddy 网关。') : unknown('WorkBuddy 网关没有返回状态。'); }
    if (!value.installed || !value.launchdLoaded) return down('WorkBuddy 网关服务没有运行。');
    if (!value.desktopRegistered) return down('WorkBuddy 桌面端尚未接入网关。');
    if (!(now() - Date.parse(value.state?.updatedAt) < 60_000)) return unknown('WorkBuddy 网关状态尚未刷新。');
    return ready('网关在线。WorkBuddy 是否领取，以实际任务为准。');
  }
  if (adapter.command.startsWith('/')) {
    try { accessSync(adapter.command, constants.X_OK); } catch { return down('找不到可执行的唤醒命令。'); }
  }
  if (basename(adapter.command) !== adapter.engine) return unknown('自定义唤醒命令没有免费的检查方式，点「连接」确认。');
  const args = { claude: ['auth', 'status'], codex: ['login', 'status'], agy: ['models'] }[adapter.engine];
  if (!args) return unknown('这个 CLI 没有免费的检查方式，点「连接」确认。');
  const { error, stdout, stderr } = await run(adapter.command, args, { timeout: 20_000 });
  if (error?.killed) return unknown('检查超时，没有得到回应。');
  if (error?.code === 'ENOENT' || error?.code === 'EACCES') return down('找不到可执行的唤醒命令。');
  if (adapter.engine === 'claude') {
    let value;
    try { value = JSON.parse(stdout); } catch {}
    if (value?.loggedIn === true) return ready('CLI 已登录。网络和模型额度待确认。');
    if (value?.loggedIn === false) return down('Claude Code 未登录。');
  } else if (adapter.engine === 'codex') {
    const text = stdout + stderr;
    if (/not logged in/i.test(text)) return down('Codex 未登录。');
    if (!error && /logged in/i.test(text)) return ready('CLI 已登录。网络和模型额度待确认。');
  } else {
    if (/^\s*\S+\t+\S/m.test(stdout)) return ready('CLI 已登录并能联网。模型额度待确认。');
    if (/log ?in|sign ?in|auth/i.test(stderr)) return down('Antigravity CLI 需要重新登录。');
    return down('读取模型列表失败，请检查网络或登录状态。');
  }
  return unknown('CLI 没有返回可识别的登录状态。');
}

// 测试连接不需要写文件或自动批准工具，去掉相应参数。
export function probeArguments(engine, args) {
  const output = [];
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (engine === 'agy' && arg === '--dangerously-skip-permissions') continue;
    if (engine === 'claude' && ['--permission-mode', '--allowedTools'].includes(arg)) { index++; continue; }
    output.push(arg);
    if (engine === 'codex' && arg === '--sandbox') { output.push('read-only'); index++; }
  }
  return output;
}

export function createConnections(config, {
  executions, publish = () => {}, inspect = inspectResponder, spawnProbe = spawn, now = Date.now,
  connectTimeoutMs = 90_000, onError = () => {},
}) {
  const seats = config.members.filter(member => member.role === 'ai').map(member => member.id);
  const records = new Map(seats.map(member => [member, {}]));
  const startedAt = now(); // 服务重启前的回应也不能证明现在仍在线
  let wakeAt = 0;
  let closed = false;

  const adapterOf = member => config.responders[member]?.enabled ? config.responders[member] : null;
  const connectable = adapter => Boolean(adapter) && (workbuddyGateway(adapter) !== null || adapter.args.some(arg => arg.includes('{{prompt}}')));
  const sameProfile = (left, right) => (left.model ?? null) === (right.model ?? null) && (left.effort ?? null) === (right.effort ?? null);

  function describe(member, at) {
    const adapter = adapterOf(member);
    const record = records.get(member);
    const evidence = executions.evidence(member);
    const profile = executions.preference(member);
    const last = Math.max(evidence.last_response_at ?? 0, record.respondedAt ?? 0) || null;
    const base = { member, last_response_at: last, checked_at: record.checkedAt ?? null, checking: Boolean(record.checking),
      can_connect: connectable(adapter), model: profile.model, effort: profile.effort };
    const as = (state, reason) => ({ ...base, state, reason });
    if (record.attempt) return as('starting', '正在按所选配置启动，等待模型回应。');
    if (evidence.active) {
      const heard = Math.max(evidence.active.last_output_at ?? 0, evidence.active.created_at);
      return heard > wakeAt ? as('busy', '正在执行任务，新任务会排队。') : as('unknown', '任务仍在记录中，但 Mac 唤醒后还没有新输出。');
    }
    if (!adapter) return as('unknown', '靠人工代贴，没有可自动检查的连接。');
    const check = record.check;
    const checkFresh = check && record.checkedAt > wakeAt && at - record.checkedAt < CHECK_VALID_MS;
    if (checkFresh && check.state === 'disconnected' && record.checkedAt > (last ?? 0)) return as('disconnected', check.reason);
    const failures = [record.failure, evidence.failure].filter(item => item && item.at > (last ?? 0) &&
      at - item.at < FAILURE_VALID_MS && sameProfile(item, profile)).sort((a, b) => b.at - a.at);
    if (failures.length) return as('failed', failures[0].reason);
    if (last && last > Math.max(wakeAt, startedAt) && at - last < RECENT_MS) return as('connected', '最近 10 分钟内有真实回应。');
    if (checkFresh) return as(check.state, check.reason);
    if (record.checking) return as('unknown', '正在检查。');
    return as('unknown', wakeAt && (record.checkedAt ?? 0) <= wakeAt ? 'Mac 唤醒后尚未重新确认。' : check ? '上次检查已过期。' : '尚未检查。');
  }

  function snapshot() {
    const at = now();
    return { wake_at: wakeAt || null, members: seats.map(member => describe(member, at)) };
  }

  const changed = () => { if (!closed) publish(); };

  function check(member, force) {
    const adapter = adapterOf(member);
    const record = records.get(member);
    if (!adapter) return;
    if (record.checking) {
      if (record.checkStarted > wakeAt) return record.checking;
    } else if (!force && record.checkedAt > wakeAt && now() - record.checkedAt < AUTO_GAP_MS) return;
    const started = record.checkStarted = now();
    const job = record.checking = Promise.resolve().then(() => inspect(adapter, { now }))
      .catch(() => unknown('检查没有完成。')).then(result => {
        if (record.checking !== job) return; // 睡眠前发起的检查已作废
        record.checking = undefined;
        if (started <= wakeAt) return;
        record.check = result;
        record.checkedAt = now();
      }).finally(changed);
    return job;
  }

  async function probe(member, adapter, profile) {
    const record = records.get(member);
    const id = randomUUID();
    const values = { prompt: CONNECT_PROMPT, member, channel: 'general', message_id: '0', workspace: config.workspaceRoot,
      db_path: config.dbPath, model: profile.model ?? '', effort: profile.effort ?? '', run_id: id, proxy_note: '', origin: '群主', sender: 'owner' };
    let output = '';
    let stderr = '';
    const fail = reason => { record.failure = { at: now(), reason: cleanText(reason, config.redactNames), ...profile }; };
    const attempt = record.attempt = { profile };
    try {
      const template = { ...adapter, args: probeArguments(adapter.engine, adapter.args) };
      const child = spawnProbe(fillTemplate(adapter.command, values), responderArguments(template, profile, arg => fillTemplate(arg, values)), {
        cwd: resolve(config.workspaceRoot, fillTemplate(adapter.cwd, values)), shell: false, detached: true, stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, CHATROOM_MEMBER: member, CHATROOM_TARGET_MEMBER: member, CHATROOM_MODEL: values.model,
          CHATROOM_EFFORT: values.effort, CHATROOM_CONNECT_TEST: '1', COLLAB_WORKSPACE: config.workspaceRoot, CHATROOM_DB_PATH: config.dbPath },
      });
      attempt.child = child;
      child.stdout.on('data', chunk => { if (output.length < OUTPUT_LIMIT) output += chunk; });
      child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-8192); });
      const code = await new Promise((done, reject) => {
        attempt.timer = setTimeout(() => {
          attempt.timedOut = true;
          stopChild(child, 'SIGTERM');
          attempt.force = setTimeout(() => { stopChild(child, 'SIGKILL'); done(null); }, 1200);
        }, connectTimeoutMs);
        child.once('error', reject);
        child.once('close', done);
      });
      if (attempt.cancelled) return;
      const events = output.split(/\r?\n/).flatMap(line => parseEventLine(adapter.engine, line));
      const failed = events.filter(event => event.kind === 'error').at(-1);
      const said = events.filter(event => ['say', 'delta', 'out'].includes(event.kind) && event.text?.trim());
      if (attempt.timedOut) fail(Math.round(connectTimeoutMs / 1000) + ' 秒内没有回应。');
      else if (code !== 0 || failed) {
        fail([failed?.text, said.filter(event => event.kind !== 'delta').at(-1)?.text, lastLine(stderr)].filter(Boolean).join('；') || '进程退出，退出码 ' + code + '。');
      } else if (!said.length) fail('进程正常退出，但没有收到模型回应。');
      else {
        record.failure = undefined;
        record.respondedAt = now();
        executions.saveResponse(member, record.respondedAt);
      }
    } catch {
      fail('无法启动唤醒命令，请检查可执行文件和工作目录。');
    } finally {
      clearTimeout(attempt.timer);
      clearTimeout(attempt.force);
      record.attempt = undefined;
      changed();
    }
  }

  return {
    snapshot,
    async check({ member, force = false } = {}) {
      if (force !== true && force !== false) throw new InputError('force 必须是布尔值。');
      const targets = member === undefined ? seats : [memberId(config, member)].filter(id => records.has(id));
      const jobs = targets.map(id => check(id, force));
      changed();
      await Promise.all(jobs);
    },
    // 同一席位同时只有一次连接；重复点击返回正在进行的那次，也不改它的配置。
    connect(input) {
      const member = memberId(config, input.member);
      const adapter = adapterOf(member);
      const record = records.get(member);
      if (!connectable(adapter)) throw new InputError('这个席位没有可启动的唤醒命令。');
      if (closed || record.attempt) return { started: false };
      const chosen = Object.fromEntries(['model', 'effort'].filter(key => Object.hasOwn(input, key)).map(key => [key, input[key]]));
      if (Object.keys(chosen).length) executions.setProfile({ member, ...chosen });
      if (executions.evidence(member).active) return { started: false };
      if (workbuddyGateway(adapter) !== null) void check(member, true);
      else void probe(member, adapter, executions.preference(member) ?? CLI_DEFAULT).catch(onError);
      changed();
      return { started: true };
    },
    wake() {
      wakeAt = now();
      for (const record of records.values()) record.checking = undefined;
      changed();
    },
    close() {
      closed = true;
      for (const { attempt } of records.values()) {
        if (!attempt) continue;
        attempt.cancelled = true;
        try { stopChild(attempt.child, 'SIGKILL'); } catch (error) { onError(error); }
      }
    },
  };
}
