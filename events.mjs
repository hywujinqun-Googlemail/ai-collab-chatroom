// 执行详情：把唤醒进程的输出整理成可展示的少量事件，保存在聊天室数据库（~/.ai-collab-chat/chat.db，目录 700、文件 600）。
// 只保存时间、类型和简短摘要；原始 stdout/stderr 不整份落盘，也不写进 iCloud 工作区。

export const EVENT_KINDS = ['status', 'progress', 'start', 'say', 'tool', 'error', 'out', 'end', 'reply', 'note'];
export const EVENT_TEXT_MAX = 300;
export const EVENTS_PER_RUN = 400;
export const KEEP_RUNS = 100;
export const KEEP_MS = 7 * 24 * 3600_000;
const PLAIN_GAP_MS = 1500;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// 常见凭据写法。命中的部分替换为 ［已隐藏］，宁可多遮也不漏。每条规则写明替换方式。
const HIDDEN = '［已隐藏］';
const SECRET_RULES = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, HIDDEN],
  [/\b(?:sk|pk|rk)-(?:[A-Za-z0-9]+-)*[A-Za-z0-9_-]{16,}/g, HIDDEN],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}/g, HIDDEN],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}/g, HIDDEN],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}/g, HIDDEN],
  [/\bAKIA[0-9A-Z]{16}\b/g, HIDDEN],
  [/\bAIza[0-9A-Za-z_-]{30,}/g, HIDDEN],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, HIDDEN],
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 ' + HIDDEN],
  [/\b([A-Z][A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD))(\s*[:=]\s*)["']?[^\s"']{4,}["']?/g, '$1$2' + HIDDEN],
  [/\b(api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|token|secret|client[_-]?secret|password|passwd|pwd|authorization|cookie|set-cookie|session[_-]?key)(["']?\s*[:=]\s*["']?)[^\s"',;&]{4,}/gi, '$1$2' + HIDDEN],
  [/([?&](?:key|token|access_token|api_key|auth|sig|signature)=)[^\s&#"']+/gi, '$1' + HIDDEN],
];

export function redactSecrets(text) {
  let value = String(text ?? '');
  for (const [pattern, replacement] of SECRET_RULES) value = value.replace(pattern, replacement);
  return value;
}

// 保存和显示前都调用：先遮凭据，再遮 redactNames（补充），最后压缩空白并截断。
export function cleanText(text, names = [], max = EVENT_TEXT_MAX) {
  let value = redactSecrets(String(text ?? '').replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, ''));
  for (const name of names) if (name) value = value.split(name).join('＊＊');
  value = value.replace(/\s+/g, ' ').trim();
  return value.length > max ? value.slice(0, max - 1) + '…' : value;
}

function short(value, max = 140) {
  const text = typeof value === 'string' ? value : value === undefined || value === null ? '' : JSON.stringify(value);
  return text.length > max ? text.slice(0, max - 1) + '…' : text;
}

function toolSummary(name, input) {
  if (!input || typeof input !== 'object') return name;
  const key = ['command', 'file_path', 'path', 'pattern', 'url', 'query', 'description'].find(field => typeof input[field] === 'string');
  return key ? name + '：' + short(input[key], 120) : name;
}

function textOf(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map(part => typeof part === 'string' ? part : part?.text ?? '').filter(Boolean).join(' ');
  return '';
}

// Claude Code：claude -p … --output-format stream-json --verbose
function claudeEvents(data) {
  const out = [];
  if (data.type === 'system' && data.subtype === 'init') {
    out.push({ kind: 'start', text: '会话开始' + (data.model ? '（' + data.model + '）' : ''), session: data.session_id });
  } else if (data.type === 'assistant') {
    for (const part of data.message?.content ?? []) {
      if (part.type === 'text' && part.text?.trim()) out.push({ kind: 'say', text: part.text });
      else if (part.type === 'tool_use') out.push({ kind: 'tool', text: toolSummary(part.name, part.input) });
    }
  } else if (data.type === 'user') {
    for (const part of data.message?.content ?? []) {
      if (part.type === 'tool_result' && part.is_error) out.push({ kind: 'error', text: '工具返回错误：' + short(textOf(part.content), 160) });
    }
  } else if (data.type === 'result') {
    const seconds = Number.isFinite(data.duration_ms) ? '，用时 ' + Math.round(data.duration_ms / 1000) + ' 秒' : '';
    const turns = Number.isFinite(data.num_turns) ? '，' + data.num_turns + ' 轮' : '';
    out.push({ kind: data.is_error ? 'error' : 'end', text: (data.is_error ? '执行出错' : '执行结束') + turns + seconds, session: data.session_id });
  }
  return out;
}

// Codex：codex exec --json
function codexEvents(data) {
  const out = [];
  const item = data.item ?? {};
  if (data.type === 'thread.started') out.push({ kind: 'start', text: '会话开始', session: data.thread_id });
  else if (data.type === 'item.started' && item.type === 'command_execution') out.push({ kind: 'tool', text: '命令：' + short(item.command, 160) });
  else if (data.type === 'item.started' && item.type === 'mcp_tool_call') out.push({ kind: 'tool', text: 'MCP：' + [item.server, item.tool].filter(Boolean).join('.') });
  else if (data.type === 'item.started' && item.type === 'web_search') out.push({ kind: 'tool', text: '搜索：' + short(item.query, 120) });
  else if (data.type === 'item.completed' && item.type === 'agent_message' && item.text?.trim()) out.push({ kind: 'say', text: item.text });
  else if (data.type === 'item.completed' && item.type === 'file_change') {
    out.push({ kind: 'tool', text: '改文件：' + short((item.changes ?? []).map(change => change.path).join('、'), 160) });
  } else if (data.type === 'item.completed' && item.type === 'command_execution' && item.exit_code && item.exit_code !== 0) {
    out.push({ kind: 'error', text: '命令退出码 ' + item.exit_code + '：' + short(item.command, 120) });
  } else if (data.type === 'turn.completed') out.push({ kind: 'end', text: '本轮完成' });
  else if (data.type === 'turn.failed' || data.type === 'error') out.push({ kind: 'error', text: short(data.error?.message ?? data.message ?? '执行出错', 200) });
  return out;
}

// Antigravity：agy -p … --output-format stream-json（2026-12-01 实测：init / step_update / result）。
// agent_response 的文字以 text_delta 分段到达，由收集器按步骤拼好、在步骤 DONE 时整段记一条。
function agyEvents(data) {
  if (data.event === 'init') return [{ kind: 'start', text: '会话开始', session: data.conversation_id }];
  if (data.event === 'result') {
    const result = data.result ?? {};
    const ok = result.status === 'SUCCESS';
    const seconds = Number.isFinite(result.duration_seconds) ? '，用时 ' + Math.round(result.duration_seconds) + ' 秒' : '';
    const turns = Number.isFinite(result.num_turns) ? '，' + result.num_turns + ' 轮' : '';
    return [{ kind: ok ? 'end' : 'error', text: (ok ? '执行结束' : '执行状态 ' + (result.status ?? '未知')) + turns + seconds, session: result.conversation_id }];
  }
  if (data.event !== 'step_update') return [];
  const step = data.step_update ?? {};
  const session = step.conversation_id;
  if (step.step_type === 'agent_response') {
    return [{ kind: 'delta', step: step.step_index, text: step.text_delta ?? '', done: step.state === 'DONE', session }];
  }
  if (step.step_type === 'user_input' || step.state !== 'DONE' && step.state !== 'ERROR' && step.state !== 'FAILED') return [];
  const name = [step.tool_name, step.name, step.tool, step.title].find(value => typeof value === 'string' && value.trim());
  const target = [step.command, step.path, step.file_path, step.query, step.url].find(value => typeof value === 'string' && value.trim());
  const label = [name ?? step.step_type, target ? short(target, 120) : null].filter(Boolean).join('：');
  return [{ kind: step.state === 'DONE' ? 'tool' : 'error', text: label || '步骤完成', session }];
}

// 其他 JSON 行：只认会话 ID 和明确的文本字段，不猜测格式。
function genericEvents(data) {
  const session = [data.session_id, data.sessionId, data.conversation_id, data.conversationId, data.thread_id]
    .find(value => typeof value === 'string' && UUID.test(value));
  const text = [data.text, data.message, data.content].find(value => typeof value === 'string' && value.trim());
  const out = [];
  if (text) out.push({ kind: data.type === 'error' ? 'error' : 'say', text, session });
  else if (session) out.push({ kind: 'start', text: '取得会话 ID', session });
  return out;
}

// CLI 启动时的固定提示，不算过程。
const NOISE = [/^Reading (additional )?(input|prompt) from stdin/i];

export function parseEventLine(engine, line) {
  const trimmed = line.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith('{')) {
    try {
      const data = JSON.parse(trimmed);
      if (data && typeof data === 'object') {
        const events = engine === 'claude' ? claudeEvents(data) : engine === 'codex' ? codexEvents(data) :
          engine === 'agy' ? agyEvents(data) : genericEvents(data);
        return events.map(event => ({ ...event, structured: true }));
      }
    } catch {}
  }
  if (NOISE.some(rule => rule.test(trimmed))) return [];
  return [{ kind: 'out', text: trimmed }];
}

// 每次运行一个：按行切分输出，结构化事件全部保留（受每次上限约束），普通输出行限速保留。
export function createEventCollector({ engine, emit, onSession, now = Date.now }) {
  const buffers = { stdout: '', stderr: '' };
  let lastPlain = -Infinity;
  let count = 0;
  let structured = false;
  const deltas = new Map();
  function accept(event) {
    if (event.session && UUID.test(event.session)) onSession?.(event.session);
    if (event.structured) structured = true;
    if (event.kind === 'delta') {
      const text = ((deltas.get(event.step) ?? '') + event.text).slice(0, 4000);
      if (!event.done) { deltas.set(event.step, text); return; }
      deltas.delete(event.step);
      if (!text.trim()) return;
      event = { kind: 'say', text };
    }
    if (event.kind === 'out') {
      const at = now();
      if (at - lastPlain < PLAIN_GAP_MS) return;
      lastPlain = at;
    }
    if (count >= EVENTS_PER_RUN) return;
    count++;
    emit(event.kind, event.text);
  }
  function feed(stream, chunk) {
    const text = buffers[stream] + chunk.toString('utf8');
    const lines = text.split(/\r?\n/);
    buffers[stream] = lines.pop() ?? '';
    if (buffers[stream].length > 65536) buffers[stream] = buffers[stream].slice(-65536);
    for (const line of lines) for (const event of parseEventLine(engine, line)) accept(event);
  }
  return {
    feed,
    flush() {
      for (const stream of Object.keys(buffers)) {
        const rest = buffers[stream];
        buffers[stream] = '';
        for (const event of parseEventLine(engine, rest)) accept(event);
      }
      for (const step of [...deltas.keys()]) accept({ kind: 'delta', step, text: '', done: true });
    },
    get structured() { return structured; },
  };
}

// 会话恢复命令：只在拿到会话 ID 且该客户端支持时给出。
// command：配置里的可执行文件。是该 CLI 本身的绝对路径就照用，避免终端 PATH 里没有（如 codex 只装在 ChatGPT.app 内）。
export function resumeCommand(engine, sessionId, command) {
  if (!sessionId || !UUID.test(sessionId)) return null;
  const flag = { claude: '--resume', codex: 'resume', agy: '--resume' }[engine];
  if (!flag) return null;
  const bin = typeof command === 'string' && command.startsWith('/') && !/[\0\n]/.test(command) &&
    command.split('/').pop() === engine
    ? (/^[\w./@+-]+$/.test(command) ? command : "'" + command.replaceAll("'", "'\\''") + "'")
    : engine;
  return bin + ' ' + flag + ' ' + sessionId;
}

// 详情来源：cli = 唤醒进程有输出可整理；status = 只有状态与回复（如 WorkBuddy 网关）。
export function eventMode(engine) {
  return engine === 'claude' || engine === 'codex' || engine === 'agy' || engine === 'gemini' ? 'cli' : 'status';
}
