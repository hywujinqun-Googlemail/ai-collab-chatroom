import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import { once } from 'node:events';
import { createServer as createSocket } from 'node:net';
import { request } from 'node:http';
import { chmod, mkdtemp, mkdir, open, readFile, readdir, realpath, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { loadConfig, LOOPBACK, PROJECT_DIR } from './config.mjs';
import { openStore } from './store.mjs';
import { startServer } from './server.mjs';
import { startService, stopService } from './service.mjs';
import { parseTaskTable, taskChanges } from './workspace.mjs';
import { escapeHTML, findMentions, formatSummary, isStaleDispatch, renderMarkdown } from './web/format.mjs';
import { documentType, IMAGE_LIMIT, imageType } from './attachments.mjs';
import { matchingPrograms } from './presence.mjs';
import { createDispatcher } from './dispatcher.mjs';
import { inspectResponder, probeArguments } from './connections.mjs';
import { createRealtimeSession } from './web/connection.mjs';
import { notifyWeb } from './message-tools.mjs';
import { responderArguments, responderOptions } from './responder-options.mjs';
import { cleanText, createEventCollector, parseEventLine, redactSecrets, resumeCommand, KEEP_RUNS } from './events.mjs';

const exec = promisify(execFile);
const SAMPLE_ID = 'T20261128-01';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'ai-chatroom-test-'));
  const workspace = join(root, '工作区');
  const projectDir = join(workspace, '工具', 'ai-chatroom');
  const dbPath = join(root, '运行态', 'chat.db');
  const homeDir = join(root, '用户');
  const cleanups = [];
  await mkdir(projectDir, { recursive: true });
  t.after(async () => {
    try {
      for (const cleanup of cleanups.reverse()) await cleanup();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  const config = loadConfig({ COLLAB_WORKSPACE: workspace, CHATROOM_DB_PATH: dbPath }, { projectDir, homeDir });
  const errors = [];
  return {
    root, workspace, projectDir, dbPath, homeDir, config, errors,
    addCleanup: callback => cleanups.push(callback),
    env: port => ({ ...process.env, COLLAB_WORKSPACE: workspace, CHATROOM_DB_PATH: dbPath, CHATROOM_PORT: String(port) }),
    store(options) {
      const store = openStore(config, { onError: error => errors.push(error), ...options });
      cleanups.push(() => store.close());
      return store;
    },
    async server(options, overrides) {
      const app = await startServer({ ...config, port: 0, ...overrides }, { onError: error => errors.push(error), ...options });
      cleanups.push(() => app.close());
      return app;
    },
  };
}

function post(store, fields = {}) {
  return store.post({ sender: 'owner', content: '协作消息', ...fields });
}

async function waitFor(check, description = '异步结果', timeout = 6500) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const result = await check();
    if (result) return result;
    await sleep(25);
  }
  assert.fail('等待超时：' + description);
}

async function loginOwner(url, token) {
  const response = await fetch(url + '/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: url, 'sec-fetch-site': 'same-origin' },
    body: JSON.stringify({ token }),
    signal: AbortSignal.timeout(3000),
  });
  assert.equal(response.status, 200);
  const cookie = response.headers.get('set-cookie')?.split(';')[0];
  assert.match(cookie ?? '', /^chatroom_session=[a-f0-9]{64}$/);
  return cookie;
}

async function ownerSession(app) {
  if (app.ownerCookie) return app.ownerCookie;
  if (!app.ownerAuthToken) return undefined;
  app.ownerCookie = await loginOwner(app.url, app.ownerAuthToken);
  return app.ownerCookie;
}

async function json(app, path, input, fromChatroom = true, auth = 'owner') {
  const headers = {};
  if (auth === 'owner') {
    const cookie = await ownerSession(app);
    if (cookie) headers.cookie = cookie;
  } else if (typeof auth === 'string' && auth) {
    headers['x-chatroom-token'] = app.issueSeatToken(auth);
  }
  if (input !== undefined) {
    headers['content-type'] = 'application/json';
    if (fromChatroom) Object.assign(headers, { origin: app.url, 'sec-fetch-site': 'same-origin' });
  }
  let payload = input;
  if (input !== undefined && path === '/api/messages' && fromChatroom && auth === 'owner' &&
      input.authorize_wake === undefined && !input.via_proxy &&
      (input.sender === undefined || input.sender === 'owner')) {
    payload = { ...input, authorize_wake: true };
  }
  const options = input === undefined ? { headers } : {
    method: 'POST', headers, body: JSON.stringify(payload),
  };
  const response = await fetch(app.url + path, { ...options, signal: AbortSignal.timeout(3000) });
  return { response, body: await response.json() };
}

async function freePort() {
  const socket = createSocket();
  socket.listen(0, LOOPBACK);
  await once(socket, 'listening');
  const { port } = socket.address();
  await new Promise(resolveClose => socket.close(resolveClose));
  return port;
}

async function openSse(f, app, previous, member, auth = 'owner') {
  const controller = new AbortController();
  const events = [];
  const headers = {};
  if (auth === 'owner') {
    const cookie = await ownerSession(app);
    if (cookie) headers.cookie = cookie;
  } else if (typeof auth === 'string' && auth) {
    headers['x-chatroom-token'] = app.issueSeatToken(auth);
  }
  if (previous !== undefined) headers['Last-Event-ID'] = String(previous);
  const response = await fetch(app.url + '/api/stream' + (member ? '?' + new URLSearchParams({ member }) : ''), {
    signal: controller.signal, headers,
  });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /text\/event-stream/);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let pending = '';
  const reading = (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        pending += decoder.decode(value, { stream: true });
        let end;
        while ((end = pending.indexOf('\n\n')) >= 0) {
          const raw = pending.slice(0, end);
          pending = pending.slice(end + 2);
          const type = raw.match(/^event: (.+)$/m)?.[1];
          if (!type) continue;
          const data = raw.match(/^data: (.+)$/m)?.[1];
          events.push({ type, data: JSON.parse(data), id: Number(raw.match(/^id: (\d+)$/m)?.[1]) });
        }
      }
    } catch (error) {
      if (error.name !== 'AbortError') throw error;
    }
  })();
  f.addCleanup(async () => { controller.abort(); await reading; });
  await waitFor(() => events.find(event => event.type === 'ready'), 'SSE ready');
  return events;
}

class MCPClient {
  constructor(f, port, framed = false, environment = {}) {
    this.frame = framed;
    this.buffer = Buffer.alloc(0);
    this.responses = [];
    this.stderr = '';
    this.child = spawn(process.execPath, [join(PROJECT_DIR, 'mcp-server.mjs')], {
      cwd: f.root, env: { ...f.env(port), ...environment }, stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.finished = once(this.child, 'close');
    this.child.stdout.on('data', chunk => {
      try {
        this.receive(chunk);
      } catch (error) {
        this.failure = error;
      }
    });
    this.child.stderr.setEncoding('utf8').on('data', chunk => { this.stderr += chunk; });
    this.child.stdin.on('error', error => { this.failure = error; });
    f.addCleanup(async () => {
      if (this.child.exitCode === null && this.child.signalCode === null && !this.child.stdin.destroyed) this.child.stdin.end();
      const force = setTimeout(() => this.child.kill('SIGKILL'), 2000);
      try { await this.finished; } finally { clearTimeout(force); }
    });
  }

  receive(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    for (;;) {
      if (!this.frame) {
        const end = this.buffer.indexOf('\n');
        if (end < 0) return;
        this.responses.push(JSON.parse(this.buffer.subarray(0, end).toString()));
        this.buffer = this.buffer.subarray(end + 1);
      } else {
        const split = this.buffer.indexOf('\r\n\r\n');
        if (split < 0) return;
        const mark = this.buffer.subarray(0, split).toString();
        assert.match(mark, /^Content-Length: \d+$/);
        const end = split + 4 + Number(mark.split(': ')[1]);
        if (end > this.buffer.length) return;
        this.responses.push(JSON.parse(this.buffer.subarray(split + 4, end).toString()));
        this.buffer = this.buffer.subarray(end);
      }
    }
  }

  encode(value) {
    const body = JSON.stringify(value);
    return Buffer.from(this.frame ? 'Content-Length: ' + Buffer.byteLength(body) + '\r\n\r\n' + body : body + '\n');
  }

  async send(message, fragmented = false) {
    const data = this.encode({ jsonrpc: '2.0', ...message });
    if (fragmented) {
      for (const offset of [0, 2, 12]) {
        const end = offset === 0 ? 2 : offset === 2 ? 12 : data.length - 2;
        this.child.stdin.write(data.subarray(offset, end));
        await sleep(5);
      }
      this.child.stdin.write(data.subarray(data.length - 2));
    } else {
      this.child.stdin.write(data);
    }
    if (message.id === undefined) return;
    return this.answer(message.id);
  }

  async answer(id) {
    return waitFor(() => {
      if (this.failure) throw this.failure;
      if (this.child.exitCode) assert.fail('MCP 子进程退出：' + this.stderr);
      return this.responses.find(message => message.id === id);
    }, 'MCP 请求 ' + id, 4200);
  }

  async tool(id, name, args, meta) {
    const response = await this.send({ id, method: 'tools/call', params: { name, arguments: args, ...meta } });
    assert.equal(response.error, undefined, JSON.stringify(response));
    assert.equal(response.result.isError, undefined, JSON.stringify(response));
    const data = JSON.parse(response.result.content[0].text);
    if (response.result.structuredContent) assert.deepEqual(response.result.structuredContent, data);
    return data;
  }

  async close() {
    this.child.stdin.end();
    const [code, signal] = await this.finished;
    assert.equal(code, 0, this.stderr);
    assert.equal(signal, null);
    assert.equal(this.buffer.length, 0);
    if (this.failure) throw this.failure;
  }
}

function taskLog(rows) {
  return '# 项目日志\n\n| 编号 | 任务 | 执行者 | 状态 | 更新时间 | 备注 |\n' +
    '| --- | --- | :--- | --- | --- | --- |\n' + rows.map(row => '| ' + row.join(' | ') + ' |').join('\n') + '\n';
}

async function replaceText(path, contents) {
  const temporary = path + '.tmp';
  await writeFile(temporary, contents);
  await rename(temporary, path);
}

test('默认工作区防跨目录并按工作区隔离数据库，嵌套目录有日志时兼容上溯两级', async t => {
  const f = await fixture(t);
  const isolated = loadConfig({}, { projectDir: f.projectDir, homeDir: f.homeDir });
  assert.equal(isolated.workspaceRoot, f.projectDir);
  assert.match(isolated.dbPath, new RegExp('^' + join(f.homeDir, '.ai-collab-chat', 'workspaces').replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '/[a-f0-9]{12}/chat\\.db$'));
  assert.equal(isolated.port, 3210);
  assert.deepEqual(isolated.watchDirs, ['任务', '产出', '核对']);
  assert.deepEqual(isolated.members.map(member => member.id), ['owner', 'Antigravity', 'Gemini', 'Claude', 'Codex', 'Codex-Team', 'WorkBuddy', 'SystemBot']);
  assert.equal(isolated.members[1].badge, 'AG');
  assert.equal(isolated.members[1].color, '#6ea8fe');
  assert.equal(isolated.members.at(-1).name, '系统播报');

  await writeFile(join(f.workspace, '日志.md'), '# 任务日志\n');
  const nested = loadConfig({}, { projectDir: f.projectDir, homeDir: f.homeDir });
  assert.equal(nested.workspaceRoot, f.workspace);
  assert.notEqual(nested.dbPath, isolated.dbPath);
});

test('支持主理人昵称、自定义成员、脱敏词及端口优先级', async t => {
  const f = await fixture(t);
  await writeFile(join(f.projectDir, 'config.json'), JSON.stringify({
    ownerName: '苹果', port: 4321, watchDirs: ['任务', './报表', '任务'],
    redactNames: ['刘明'], members: [{ id: 'Analyst', name: '分析员', color: '#99aaee' }],
  }));
  const local = { projectDir: f.projectDir, homeDir: f.homeDir };
  assert.equal(loadConfig({}, local).port, 4321);
  const config = loadConfig({ CHATROOM_PORT: '12345' }, local);
  assert.equal(config.port, 12345);
  assert.equal(config.members[0].name, '苹果');
  assert.equal(config.members.at(-1).badge, 'An');
  assert.deepEqual(config.watchDirs, ['任务', '报表']);
  assert.deepEqual(config.redactNames, ['刘明']);
  assert.throws(() => loadConfig({ CHATROOM_PORT: '0' }, local), /端口/);
});

test('初始化 SQLite 表及 WAL，数据库文件仅用户可访问', async t => {
  const f = await fixture(t);
  f.store();
  const observer = new DatabaseSync(f.dbPath);
  try {
    assert.equal(observer.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
    const tables = observer.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all().map(row => row.name);
    assert.ok(tables.includes('messages'));
    assert.ok(tables.includes('read_cursors'));
    assert.equal((await stat(f.dbPath)).mode & 0o777, 0o600);
  } finally {
    observer.close();
  }
});

test('消息自增，保留本地偏移时间并提取任务号与规范形式的 @提及', async t => {
  const f = await fixture(t);
  const now = new Date(2026, 10, 28, 9, 18, 20, 125).getTime();
  const store = f.store({ now: () => now });
  const first = post(store, { content: '请@gemini、@Codex-Team、@codex、@WorkBuddy、@ALL、@Gemini 协作 t20261128-01，a@Claude.test @ClaudeXYZ @owner' });
  assert.equal(first.id, 1);
  assert.equal(first.sender, 'owner');
  assert.equal(first.task_id, SAMPLE_ID);
  assert.deepEqual(first.mentions, ['Gemini', 'Codex-Team', 'Codex', 'WorkBuddy', 'all', 'owner']);
  assert.match(first.created_at, /^2026-11-28T09:18:20\.125[+-]\d\d:\d\d$/);
  assert.equal(Date.parse(first.created_at), now);
  assert.equal(post(store).id, 2);
});

test('显式任务号与文件路径正常入库，拒绝路径越界与空消息', async t => {
  const f = await fixture(t);
  const store = f.store();
  const message = post(store, { sender: 'claude', task_id: 't20261128-03', files: ['./产出/结果.xlsx', '产出//结果.xlsx'] });
  assert.equal(message.task_id, 'T20261128-03');
  assert.equal(message.sender, 'Claude');
  assert.deepEqual(message.files, ['产出/结果.xlsx']);
  for (const file of ['../秘密.txt', '/etc/passwd', '任务/../外面.pdf', 'C:\\temp\\文件.txt']) {
    assert.throws(() => post(store, { files: [file] }), /相对路径/);
  }
  assert.throws(() => post(store, { content: ' ' }), /消息/);
  assert.throws(() => post(store, { channel: 'other' }), /频道/);
  assert.throws(() => post(store, { task_id: 'T错误' }), /任务编号/);
  assert.throws(() => store.postMany([{ sender: 'owner', content: '可写' }, { sender: 'ghost', content: '无效' }]), /成员/);
  assert.equal(store.latestId(), 1);
});

test('消息查询支持频道、编号、提及、起始 ID 与历史分页', async t => {
  const f = await fixture(t);
  const store = f.store();
  post(store, { content: '@Gemini ' + SAMPLE_ID });
  const wanted = post(store, { channel: 'handoff', content: '@Gemini ' + SAMPLE_ID, msg_type: 'blocker' });
  post(store, { channel: 'handoff', content: '@all ' + SAMPLE_ID });
  const result = store.read({ channel: 'handoff', task_id: SAMPLE_ID, mention: '@Gemini', since_id: 1 });
  assert.deepEqual(result, [wanted]);
  assert.deepEqual(store.read({ channel: 'handoff', before_id: 3 }).map(row => row.id), [2]);
  assert.throws(() => store.read({ limit: 0 }), /limit/);
});

test('默认读取 30 条，上限 100 条，按时间线顺序返回', async t => {
  const f = await fixture(t);
  const store = f.store();
  store.postMany(Array.from({ length: 107 }, (_, i) => ({ sender: 'Codex', content: '第 ' + (i + 1) + ' 条' })));
  assert.deepEqual(store.read().map(row => row.id), Array.from({ length: 30 }, (_, i) => 78 + i));
  assert.equal(store.read({ limit: 999 }).length, 100);
});

test('未读游标按成员独立推进，窥读保留游标并返回更新摘要', async t => {
  const f = await fixture(t);
  const store = f.store();
  post(store, { content: '@Gemini 直接提醒' });
  post(store, { channel: 'updates', content: '@all 数据更新', msg_type: 'data_update', files: ['产出/a.xlsx'] });
  post(store, { content: '@Claude 直接提醒' });
  const peek = store.unread({ member: 'Gemini', mark_read: false, limit: 20 });
  assert.equal(peek.unread_count, 3);
  assert.equal(peek.last_message_id, 0);
  assert.deepEqual(peek.mentions.map(row => row.id), [1, 2]);
  assert.equal(peek.updates[0].summary, '@all 数据更新');
  assert.equal(store.unread({ member: 'Gemini' }).last_message_id, 3);
  assert.deepEqual(store.unread({ member: 'Gemini' }).messages, []);
  assert.deepEqual(store.unread({ member: 'Claude' }).mentions.map(row => row.id), [2, 3]);
  assert.ok(store.members().find(member => member.id === 'Gemini').last_read_at);
});

test('当未读提及超过一页时，后续调用仍能收到余下的每条提及', async t => {
  const f = await fixture(t);
  const store = f.store();
  for (let index = 0; index < 4; index++) post(store, { content: '@Gemini 提醒 ' + index });
  const page = store.unread({ member: 'Gemini', limit: 2 });
  assert.equal(page.has_more_mentions, true);
  assert.equal(page.last_message_id, 2);
  assert.deepEqual(page.mentions.map(row => row.id), [1, 2]);
  assert.deepEqual(store.unread({ member: 'Gemini', limit: 2 }).mentions.map(row => row.id), [3, 4]);
});

test('频道游标独立，窄条件查询记录活动但保留未读', async t => {
  const f = await fixture(t);
  const store = f.store();
  post(store, { content: SAMPLE_ID + ' @owner' });
  post(store, { channel: 'updates', content: '更新动态' });
  store.read({ reader: 'owner', task_id: SAMPLE_ID });
  assert.deepEqual(store.channels().map(channel => channel.unread), [1, 1, 0]);
  assert.equal(store.markChannel({ channel: 'general', last_message_id: 100 }).last_message_id, 1);
  store.markChannel({ channel: 'general', last_message_id: 0 });
  assert.deepEqual(store.channels().map(channel => channel.unread), [0, 1, 0]);
  assert.deepEqual(store.unread({ member: 'owner', mark_read: false }).messages.map(row => row.id), [2]);
  store.read({ reader: 'owner', channel: 'updates' });
  assert.deepEqual(store.channels().map(channel => channel.unread), [0, 0, 0]);
});

test('近期镜像只保留 80 条，日归档保留完整有序记录', async t => {
  const f = await fixture(t);
  const now = new Date(2026, 10, 28, 12, 0).getTime();
  const store = f.store({ now: () => now });
  store.postMany(Array.from({ length: 83 }, (_, i) => ({ sender: 'Codex', content: '唯一消息(' + (i + 1) + ')' })));
  assert.equal(await store.whenMirrored(), true);
  const mirror = await readFile(join(f.workspace, '聊天室', '最新群聊.md'), 'utf8');
  const archive = await readFile(join(f.workspace, '聊天室', '记录', '2026-11-28.md'), 'utf8');
  assert.equal([...mirror.matchAll(/唯一消息\(/g)].length, 80);
  assert.doesNotMatch(mirror, /唯一消息\([123]\)/);
  assert.match(mirror, /唯一消息\(83\)/);
  assert.equal([...archive.matchAll(/唯一消息\(/g)].length, 83);
  assert.ok(archive.indexOf('唯一消息(1)') < archive.indexOf('唯一消息(83)'));
});

test('镜像在 500ms 节流后以 rename 发布，日归档按本地午夜切分', async t => {
  const f = await fixture(t);
  let now = new Date(2026, 10, 28, 23, 59).getTime();
  const store = f.store({ now: () => now });
  const directory = join(f.workspace, '聊天室');
  const latest = join(directory, '最新群聊.md');
  post(store, { content: '午夜前', files: ['产出/表格.xlsx'] });
  await store.whenMirrored();
  const oldHandle = await open(latest);
  try {
    now = new Date(2026, 10, 29, 0, 1).getTime();
    post(store, { content: '午夜后' });
    await sleep(130);
    assert.doesNotMatch(await readFile(latest, 'utf8'), /午夜后/);
    await store.whenMirrored();
    assert.doesNotMatch(await oldHandle.readFile('utf8'), /午夜后/);
    assert.match(await readFile(latest, 'utf8'), /午夜后/);
    assert.match(await readFile(join(directory, '记录', '2026-11-28.md'), 'utf8'), /午夜前[\s\S]*产出\/表格\.xlsx/);
    assert.match(await readFile(join(directory, '记录', '2026-11-29.md'), 'utf8'), /午夜后/);
    assert.deepEqual((await readdir(directory)).sort(), ['最新群聊.md', '记录'].sort());
    assert.equal(f.errors.length, 0);
  } finally {
    await oldHandle.close();
  }
});

test('镜像写入失败不回滚消息，恢复后补发同一条记录', async t => {
  const f = await fixture(t);
  const target = join(f.workspace, '聊天室');
  await writeFile(target, '占位以模拟目录无法写入');
  const store = f.store();
  const message = post(store, { content: '待补镜像' });
  assert.equal(await store.whenMirrored(), false);
  assert.equal(store.read()[0].id, message.id);
  assert.equal(f.errors.length, 1);
  await rm(target);
  store.recoverMirrors();
  assert.equal(await store.whenMirrored(), true);
  const result = await readFile(join(target, '最新群聊.md'), 'utf8');
  assert.equal((result.match(/待补镜像/g) ?? []).length, 1);
});

test('WAL 允许持有写锁时读取，独立 CLI 写入等待锁释放', { timeout: 9000 }, async t => {
  const f = await fixture(t);
  const store = f.store();
  post(store, { content: '基线' });
  await store.whenMirrored();
  const db = new DatabaseSync(f.dbPath);
  db.exec('BEGIN IMMEDIATE');
  try {
    const port = await freePort();
    const child = exec(process.execPath, [join(PROJECT_DIR, 'chat-cli.mjs'), 'post', '--from', 'Gemini', '--msg', '等待锁'], { env: f.env(port) });
    assert.equal(store.read()[0].content, '基线');
    await sleep(270);
    db.exec('COMMIT');
    const result = JSON.parse((await child).stdout);
    assert.equal(result.message.id, 2);
    assert.equal(store.latestId(), 2);
  } finally {
    db.close();
  }
});

test('REST 提供静态界面、筛选消息和成员状态，HTTP 仅绑定 IPv4 回环', async t => {
  const f = await fixture(t);
  const app = await f.server();
  assert.equal(app.server.address().address, LOOPBACK);
  const base = await fetch(app.url);
  assert.equal(base.status, 200);
  assert.match(base.headers.get('content-security-policy'), /script-src 'self'.*frame-ancestors 'none'/);
  assert.match(await base.text(), /lang="zh-CN"[\s\S]*复制脱敏摘要/);
  assert.equal((await fetch(app.url + '/app.mjs')).status, 200);
  assert.equal((await fetch(app.url + '/config.mjs')).status, 404);
  const { response, body } = await json(app, '/api/messages', {
    content: SAMPLE_ID + ' @Claude 请核对', channel: 'handoff', msg_type: 'blocker',
  });
  assert.equal(response.status, 201);
  assert.equal(body.message.sender, 'owner');
  assert.equal((await json(app, '/api/messages?channel=handoff&task_id=' + SAMPLE_ID)).body.messages[0].id, body.message.id);
  const snapshot = (await json(app, '/api/state')).body;
  assert.equal(snapshot.channels.find(channel => channel.id === 'handoff').unread, 1);
  assert.ok(snapshot.members[0].last_post_at);
});

test('REST 拒绝跨源、异常 Host、无凭据内部通知及非法 JSON', async t => {
  const f = await fixture(t);
  const app = await f.server();
  const cross = await fetch(app.url + '/api/messages', {
    method: 'POST', headers: { origin: 'https://example.test', 'content-type': 'application/json' },
    body: '{"content":"不应写入"}',
  });
  assert.equal(cross.status, 403);
  const hostStatus = await new Promise((resolveHost, reject) => {
    const req = request(app.url + '/api/state', { headers: { Host: 'fake.invalid:' + app.port } }, response => {
      response.resume();
      resolveHost(response.statusCode);
    });
    req.on('error', reject);
    req.end();
  });
  assert.equal(hostStatus, 403);
  assert.equal((await fetch(app.url + '/api/internal/notify', { method: 'POST' })).status, 403);
  const ownerCookie = await ownerSession(app);
  assert.equal((await fetch(app.url + '/api/messages', {
    method: 'POST', headers: { cookie: ownerCookie }, body: 'text',
  })).status, 415);
  assert.equal((await fetch(app.url + '/api/messages', {
    method: 'POST', headers: { 'Content-Type': 'application/json', cookie: ownerCookie }, body: '[1]',
  })).status, 400);
  assert.deepEqual((await json(app, '/api/messages')).body.messages, []);
});

test('REST 频道已读接口更新计数，校验 ID 和 JSON 类型', async t => {
  const f = await fixture(t);
  const app = await f.server();
  const first = (await json(app, '/api/messages', { content: '先读这条' })).body.message;
  await json(app, '/api/messages', { channel: 'updates', content: '仍未读' });
  const read = await json(app, '/api/read', { channel: 'general', last_message_id: first.id });
  assert.equal(read.response.status, 200);
  assert.equal(read.body.last_message_id, first.id);
  const { body } = await json(app, '/api/state');
  assert.deepEqual(body.channels.map(channel => channel.unread), [0, 1, 0]);
  assert.ok(body.members[0].last_read_at);
  assert.equal((await json(app, '/api/read', { channel: 'general', last_message_id: '7' })).response.status, 400);
});

test('Markdown 安全渲染保留表格、粗体、代码块及高亮，转义恶意 HTML', async t => {
  const f = await fixture(t);
  const app = await f.server();
  const payload = [
    '**数据** @Codex-Team <img src=x onerror="globalThis.pwned=1">',
    '', '| 左 | 右 |', '| --- | --- |', '| <svg/onload=alert(1)> | @all |', '',
    '```html', '<script>alert(9)</script>', '```', '',
    '[click](javascript:alert(2)) & "image" <iframe srcdoc="x">',
  ].join('\n');
  const posted = await json(app, '/api/messages', { content: payload });
  assert.equal(posted.body.message.content, payload);
  const { body } = await json(app, '/api/messages');
  const html = renderMarkdown(body.messages[0].content, f.config.members);
  assert.match(html, /<strong>数据<\/strong>/);
  assert.match(html, /<span class="mention">@Codex-Team<\/span>/);
  assert.match(html, /<table>[\s\S]*<td>&lt;svg/);
  assert.match(html, /<pre><code>&lt;script&gt;alert\(9\)&lt;\/script&gt;/);
  assert.doesNotMatch(html, /<(img|svg|iframe|script|a)\b/i);
  assert.equal(escapeHTML('<>&"\''), '&lt;&gt;&amp;&quot;&#39;');
});

test('SSE 实时广播 REST 入库消息并回放断线后的消息', async t => {
  const f = await fixture(t);
  const app = await f.server({ reconcileMs: 30_000 });
  const events = await openSse(f, app);
  const first = (await json(app, '/api/messages', { content: '实时\n通知' })).body.message;
  const event = await waitFor(() => events.find(event => event.type === 'message'), 'REST SSE', 1400);
  assert.equal(event.id, first.id);
  assert.equal(event.data.content, '实时\n通知');
  const second = (await json(app, '/api/messages', { content: '断线补发' })).body.message;
  const replay = await openSse(f, app, first.id);
  const backfill = await waitFor(() => replay.find(event => event.type === 'message'), 'SSE 回放');
  assert.equal(backfill.id, second.id);
});

test('脱敏摘要保留正文数字和任务号，遮住附件基本名中的数字和姓名', () => {
  const message = {
    created_at: '2026-11-28T09:00:00.000+00:00', channel: 'updates', sender: 'Gemini', task_id: SAMPLE_ID,
    content: '正文金额 1234，关联 张三12.xlsx、`产出/2026 汇总李四42.docx`；示例 ```。',
    files: ['产出/2026 汇总李四42.docx', '任务2026/张三０１.xlsm'],
  };
  const masked = formatSummary([message], { redact: true, keywords: ['张三', '李四'] });
  assert.match(masked, /^````text\n/);
  assert.match(masked, /正文金额 1234/);
  assert.match(masked, /任务2026\/〔姓名〕〔数字〕\.xlsm/);
  assert.match(masked, /产出\/〔数字〕 汇总〔姓名〕〔数字〕\.docx/);
  assert.doesNotMatch(masked, /张三|李四|张三12/);
  assert.match(masked, new RegExp(SAMPLE_ID));
  assert.match(formatSummary([message]), /张三12\.xlsx/);
});

test('长正文和未闭合的反引号能完整渲染，成对多反引号保留代码内容', () => {
  const ticks = '`'.repeat(20_000);
  assert.equal(renderMarkdown('前缀 ' + ticks + ' 后缀'), '<p>前缀 ' + ticks + ' 后缀</p>');
  assert.equal(renderMarkdown('**文件** ``a`b<&``'), '<p><strong>文件</strong> <code>a`b&lt;&amp;</code></p>');
  const raw = '原'.repeat(24_000) + ' 合计 456。文件李明3.xlsx，详见 T20261128-02。';
  const result = formatSummary([{ channel: 'general', sender: 'owner', content: raw, files: [] }],
    { redact: true, keywords: ['李明'] });
  assert.ok(result.includes('原'.repeat(24_000) + ' 合计 456。文件〔姓名〕〔数字〕.xlsx'));
});

for (const running of [false, true]) {
  for (const framed of [false, true]) {
    const state = running ? 'Web 运行' : 'Web 关闭';
    const mode = framed ? 'Content-Length' : '逐行 JSON';
    test('MCP 四个工具 · ' + state + ' · ' + mode, { timeout: 11000 }, async t => {
      const f = await fixture(t);
      const app = running ? await f.server({ reconcileMs: 30_000 }) : null;
      const events = app ? await openSse(f, app) : null;
      const client = new MCPClient(f, app?.port ?? await freePort(), framed);
      const initialize = await client.send({
        id: 1, method: 'initialize',
        params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: '测试客户端', version: '1' } },
      }, true);
      assert.equal(initialize.result.protocolVersion, '2025-06-18');
      assert.equal(initialize.result.serverInfo.name, 'ai-chatroom');
      await client.send({ method: 'notifications/initialized' });
      assert.deepEqual((await client.send({ id: 2, method: 'ping' })).result, {});
      const list = await client.send({ id: 3, method: 'tools/list' });
      assert.deepEqual(list.result.tools.map(tool => tool.name).sort(),
        ['chat_announce_update', 'chat_post', 'chat_read', 'chat_report_progress', 'chat_unread']);

      const { message: posted } = await client.tool(4, 'chat_post', {
        sender: 'Gemini', channel: 'handoff', content: '请 @Claude 核对 ' + SAMPLE_ID + ' ✅',
        files: ['核对/对照.pdf'], msg_type: 'blocker',
      });
      assert.equal(posted.task_id, SAMPLE_ID);
      if (events) assert.equal((await waitFor(() => events.find(event => event.id === posted.id), 'MCP post SSE', 1500)).data.sender, 'Gemini');

      const { message: update } = await client.tool(5, 'chat_announce_update', {
        sender: 'WorkBuddy', summary: '汇总已更新 ' + SAMPLE_ID, files: ['产出/最终表.xlsm'], next_assignee: 'Claude',
      });
      assert.equal(update.channel, 'updates');
      assert.deepEqual(update.mentions, ['Claude']);
      assert.match(update.content, /通知.*@Claude/);
      if (events) assert.equal((await waitFor(() => events.find(event => event.id === update.id), 'MCP announce SSE', 1500)).data.msg_type, 'data_update');

      const { messages } = await client.tool(6, 'chat_read', { task_id: SAMPLE_ID, mention: 'Claude', reader: 'Codex', limit: 2 });
      assert.deepEqual(messages.map(row => row.id), [posted.id, update.id]);
      const unread = await client.tool(7, 'chat_unread', { member: 'Claude' });
      assert.deepEqual(unread.mentions.map(row => row.id), [posted.id, update.id]);
      assert.equal(unread.updates[0].id, update.id);
      assert.equal((await client.tool(8, 'chat_unread', { member: 'Claude' })).unread_count, 0);
      assert.ok(client.responses.every(message => Number.isInteger(message.id)));
      await client.close();
      const mirror = await readFile(join(f.workspace, '聊天室', '最新群聊.md'), 'utf8');
      assert.match(mirror, /核对\/对照\.pdf[\s\S]*产出\/最终表\.xlsm/);
      assert.equal(f.errors.length, 0);
    });
  }
}

test('MCP 新版支持无握手发现、能力声明和协议版本错误', async t => {
  const f = await fixture(t);
  const client = new MCPClient(f, await freePort());
  const meta = {
    _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} },
  };
  const { result } = await client.send({ id: 'discover', method: 'server/discover', params: meta });
  assert.deepEqual(result.supportedVersions, ['2026-07-28']);
  assert.equal(result.resultType, 'complete');
  assert.equal(result._meta['io.modelcontextprotocol/serverInfo'].name, 'ai-chatroom');
  const tools = await client.send({ id: 'tools', method: 'tools/list', params: meta });
  assert.equal(tools.result.tools.length, 5);
  assert.equal(tools.result.cacheScope, 'private');
  assert.equal((await client.tool('unread', 'chat_unread', { member: 'Gemini' }, meta)).unread_count, 0);
  const bad = await client.send({
    id: 'bad', method: 'server/discover', params: { _meta: { ...meta._meta, 'io.modelcontextprotocol/protocolVersion': '1900-01-01' } },
  });
  assert.equal(bad.error.code, -32022);
  await client.close();
});

test('MCP 解析错误后继续处理连接，工具参数错误返回 isError', async t => {
  const f = await fixture(t);
  const client = new MCPClient(f, await freePort());
  client.child.stdin.write('{错误JSON}\n');
  assert.equal((await client.answer(null)).error.code, -32700);
  const invalid = await client.send({ id: 'invalid', method: 'tools/call', params: { name: 'chat_post', arguments: { sender: '无效', content: 'x' } } });
  assert.equal(invalid.result.isError, true);
  assert.deepEqual((await client.send({ id: 'ping', method: 'ping' })).result, {});
  await client.close();
});

test('多个独立 MCP 进程并发写库，镜像无漏行、重叠或顺序回退', { timeout: 12000 }, async t => {
  const f = await fixture(t);
  const port = await freePort();
  const clients = [false, true, false].map(framed => new MCPClient(f, port, framed));
  const writes = await Promise.all(clients.map(async (client, worker) => {
    const result = [];
    for (let index = 0; index < 6; index++) {
      result.push((await client.tool(index, 'chat_post', {
        sender: 'Codex-Team', content: '并发(' + worker + '-' + index + ')',
      })).message.id);
    }
    await client.close();
    return result;
  }));
  assert.deepEqual(writes.flat().sort((a, b) => a - b), Array.from({ length: 18 }, (_, i) => i + 1));
  const mirror = await readFile(join(f.workspace, '聊天室', '最新群聊.md'), 'utf8');
  assert.equal(new Set([...mirror.matchAll(/并发\(\d-\d\)/g)].map(match => match[0])).size, 18);
  assert.deepEqual([...mirror.matchAll(/ · #(\d+) · #/g)].map(match => Number(match[1])), Array.from({ length: 18 }, (_, i) => i + 1));
});

test('CLI post、unread、tail 与 announce 可在任意目录离线使用', { timeout: 10000 }, async t => {
  const f = await fixture(t);
  const env = f.env(await freePort());
  const cli = async (...args) => JSON.parse((await exec(process.execPath, [join(PROJECT_DIR, 'chat-cli.mjs'), ...args], { env, cwd: f.root })).stdout);
  await cli('post', '--from', 'Gemini', '--msg', '@Codex ' + SAMPLE_ID, '--file', '任务/a.xlsx');
  await cli('announce', '--from', 'Claude', '--summary', '准备就绪', '--next', 'Codex', '--file', '产出/b.pdf');
  assert.equal((await cli('tail', '-n', '20', '--task', SAMPLE_ID)).messages.length, 1);
  assert.equal((await cli('unread', '--member', 'Codex', '--peek')).mentions.length, 2);
  assert.equal((await cli('unread', '--member', 'Codex')).last_message_id, 2);
  assert.equal((await cli('unread', '--member', 'Codex')).unread_count, 0);
});

test('任务表语法支持 CRLF、对齐行、Markdown 包裹和转义竖线', () => {
  const md = taskLog([['`T20261128-01`', '检查 \\| 数据', 'Codex', '**需返工**', '11-28', '重做']]);
  const result = parseTaskTable(md.replaceAll('\n', '\r\n'));
  assert.deepEqual(result, [{ id: SAMPLE_ID, title: '检查 | 数据', assignee: 'Codex', status: '需返工', updated_at: '11-28', note: '重做' }]);
  assert.deepEqual(taskChanges([], result).map(message => message.channel), ['updates', 'handoff']);
  assert.deepEqual(taskChanges(result, [{ ...result[0], updated_at: '12-01' }]), []);
});

test('任务监听以现有日志为基线，仅在指定字段变化时播报，并推送活跃任务', { timeout: 12000 }, async t => {
  const f = await fixture(t);
  const path = join(f.workspace, '日志.md');
  const row = [SAMPLE_ID, '核对报表', 'Gemini', '进行中', '09:00', '初稿'];
  const archived = ['T20261128-02', '历史任务', 'owner', '已归档', '08:00', ''];
  const canceled = ['T20261128-03', '已取消', 'owner', '已作废', '08:00', ''];
  await writeFile(path, taskLog([row, archived, canceled]));
  const app = await f.server();
  const events = await openSse(f, app);
  assert.equal((await json(app, '/api/tasks')).body.tasks.length, 1);
  assert.deepEqual((await json(app, '/api/messages')).body.messages, []);

  row[1] = '核对新报表';
  row[4] = '09:01';
  await replaceText(path, taskLog([row, archived, canceled]));
  await waitFor(() => events.find(event => event.type === 'tasks' && event.data[0].title === '核对新报表'), '任务卡标题刷新');
  assert.deepEqual((await json(app, '/api/messages')).body.messages, []);

  row[2] = 'Claude';
  row[3] = '已完成待核对';
  row[5] = '修改备注';
  await replaceText(path, taskLog([row, archived, canceled]));
  await waitFor(() => events.filter(event => event.type === 'message').length === 2, '任务变更与交接');
  let messages = (await json(app, '/api/messages')).body.messages;
  assert.deepEqual(messages.map(message => message.channel), ['updates', 'handoff']);
  assert.ok(messages.every(message => message.sender === 'SystemBot' && message.task_id === SAMPLE_ID));
  assert.match(messages[0].content, /Gemini.*Claude/);
  assert.match(messages[0].content, /初稿.*修改备注/);

  row[5] = '更新说明';
  await replaceText(path, taskLog([row, archived, canceled, ['T20261128-04', '新增行', 'Codex', '待处理', '09:02', '']]));
  await waitFor(() => events.filter(event => event.type === 'message').length === 4, '备注变更与新增任务');
  messages = (await json(app, '/api/messages')).body.messages;
  assert.deepEqual(messages.slice(2).map(message => message.channel), ['updates', 'updates']);
  assert.match(messages[3].content, /新增任务/);

  row[3] = '需返工';
  await replaceText(path, taskLog([row, archived, canceled]));
  await waitFor(() => events.filter(event => event.type === 'message').length === 6, '需返工交接');
  assert.equal((await json(app, '/api/messages?channel=handoff')).body.messages.length, 2);
  assert.equal(f.errors.length, 0);
});

test('日志短暂失去表格后恢复原样时，不会把既有任务重新播报', { timeout: 10000 }, async t => {
  const f = await fixture(t);
  const path = join(f.workspace, '日志.md');
  const log = taskLog([[SAMPLE_ID, '核对表格', 'Gemini', '需返工', '', '']]);
  await writeFile(path, log);
  const app = await f.server();
  await replaceText(path, '# 日志正在同步\n');
  await waitFor(async () => (await json(app, '/api/tasks')).body.tasks.length === 0, '暂时缺失的任务表');
  await replaceText(path, log);
  await waitFor(async () => (await json(app, '/api/tasks')).body.tasks.length === 1, '任务表恢复');
  assert.deepEqual((await json(app, '/api/messages')).body.messages, []);
});

test('文件监听递归合并新增与短时修改，忽略临时项，播报只含元数据', { timeout: 14000 }, async t => {
  const f = await fixture(t);
  await mkdir(join(f.workspace, '任务', '子任务'), { recursive: true });
  await mkdir(join(f.workspace, '产出', '子目录'), { recursive: true });
  await mkdir(join(f.workspace, '产出', '归档'), { recursive: true });
  await mkdir(join(f.workspace, '任务', '_临时'), { recursive: true });
  await mkdir(join(f.workspace, '产出', '聊天室'), { recursive: true });
  await writeFile(join(f.workspace, '任务', '历史.docx'), '历史内容也不应播报');
  const app = await f.server();
  const events = await openSse(f, app);
  const spreadsheet = '任务/子任务/销售.xlsx';
  const pdf = '产出/子目录/交付.pdf';
  const secret = '这里是业务正文 UNIQUE-PRIVATE-77';
  for (const name of [spreadsheet, pdf, '任务/.DS_Store', '产出/~$锁定.xlsm', '产出/过渡.tmp',
    '产出/备份.BAK', '产出/归档/历史.pdf', '任务/_临时/草稿.docx', '产出/聊天室/镜像.md']) {
    await writeFile(join(f.workspace, name), secret);
  }
  await symlink(join(f.workspace, pdf), join(f.workspace, '任务', '外链.xlsx'));
  await sleep(520);
  await writeFile(join(f.workspace, spreadsheet), secret + ' 最终文本');
  await sleep(500);
  assert.equal(events.filter(event => event.data?.msg_type === 'data_update').length, 0);
  const first = await waitFor(() => events.find(event => event.data?.msg_type === 'data_update'), '合并文件播报', 5700);
  assert.deepEqual(first.data.files.slice().sort(), [spreadsheet, pdf].sort());
  assert.match(first.data.content, /新增.*销售\.xlsx.*\d+ B.*T\d\d:/);
  assert.match(first.data.content, /新增.*交付\.pdf/);
  assert.doesNotMatch(JSON.stringify(first.data), /UNIQUE-PRIVATE|DS_Store|锁定|过渡|备份|外链/);
  assert.equal(events.filter(event => event.data?.msg_type === 'data_update').length, 1);

  await writeFile(join(f.workspace, pdf), secret + ' 修改');
  const second = await waitFor(() => events.find(event => event.id > first.id && event.data?.msg_type === 'data_update'), '文件更新播报', 5500);
  assert.deepEqual(second.data.files, [pdf]);
  assert.match(second.data.content, /更新.*交付\.pdf/);
  assert.doesNotMatch(second.data.content, /UNIQUE-PRIVATE/);
  const path = join(f.workspace, '聊天室', '最新群聊.md');
  const mirror = await waitFor(async () => (await readFile(path, 'utf8').catch(() => '')).includes('更新 `' + pdf) &&
    await readFile(path, 'utf8'), '镜像文件动态');
  assert.doesNotMatch(mirror, /UNIQUE-PRIVATE|DS_Store/);
  assert.equal(f.errors.length, 0);
});

test('监听启动后创建的配置子目录，忽略指向业务文件的日志符号链接', { timeout: 11000 }, async t => {
  const f = await fixture(t);
  const outside = join(f.root, '内部业务.xlsx');
  await writeFile(outside, taskLog([[SAMPLE_ID, '不可见正文', 'Gemini', '需返工', '', '']]));
  await symlink(outside, join(f.workspace, '日志.md'));
  const app = await f.server();
  assert.deepEqual((await json(app, '/api/tasks')).body.tasks, []);
  await mkdir(join(f.workspace, '核对', '新目录'), { recursive: true });
  await writeFile(join(f.workspace, '核对', '新目录', '结果.xlsm'), '隐藏数据');
  const events = await openSse(f, app);
  const found = await waitFor(() => events.find(event => event.data?.files?.includes('核对/新目录/结果.xlsm')), '新目录中的文件');
  assert.doesNotMatch(found.data.content, /隐藏数据|不可见正文/);
  assert.deepEqual((await json(app, '/api/tasks')).body.tasks, []);
});

test('后台管理写入 PID 和日志，重复启动复用进程，关闭前完成写入', { timeout: 14000 }, async t => {
  const f = await fixture(t);
  const config = { ...f.config, port: await freePort() };
  const seen = [];
  const launchBrowser = async address => { seen.push(address); };
  const address = await startService(config, { launchBrowser });
  f.addCleanup(() => stopService(config));
  const pidPath = join(config.stateDir, 'server.pid');
  const record = JSON.parse(await readFile(pidPath, 'utf8'));
  assert.equal(record.port, config.port);
  assert.equal(await startService(config, { launchBrowser }), address);
  assert.deepEqual(seen, [address, address]);
  assert.equal(JSON.parse(await readFile(pidPath, 'utf8')).pid, record.pid);
  assert.match(await readFile(join(config.stateDir, 'server.log'), 'utf8'), /聊天室已启动/);
  const home = await fetch(address + '/');
  assert.equal(home.status, 200);
  assert.equal(home.headers.get('set-cookie'), null);
  const ownerAuthToken = (await readFile(join(dirname(config.dbPath), 'owner.token'), 'utf8')).trim();
  const ownerCookie = await loginOwner(address, ownerAuthToken);
  const result = await json({ url: address, ownerCookie }, '/api/messages', { content: '关闭前入库' });
  assert.equal(result.response.status, 201);
  assert.equal(await stopService(config), true);
  await assert.rejects(stat(pidPath), { code: 'ENOENT' });
  assert.match(await readFile(join(f.workspace, '聊天室', '最新群聊.md'), 'utf8'), /关闭前入库/);
});

test('未标记版本的 v1.0 旧 CHECK 表原地迁移，保留 ID、自增位、数据、游标及镜像水位', async t => {
  const f = await fixture(t);
  await mkdir(join(f.root, '运行态'), { recursive: true });
  const old = new DatabaseSync(f.dbPath);
  const token = 'ab'.repeat(32);
  old.exec(`
    CREATE TABLE messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT, created_at TEXT NOT NULL,
      channel TEXT NOT NULL CHECK (channel IN ('general', 'updates', 'handoff')),
      sender TEXT NOT NULL, content TEXT NOT NULL, mentions TEXT NOT NULL CHECK (json_valid(mentions)),
      task_id TEXT, files TEXT NOT NULL CHECK (json_valid(files)),
      msg_type TEXT NOT NULL CHECK (msg_type IN ('chat', 'data_update', 'task_change', 'blocker'))
    );
    CREATE INDEX messages_channel ON messages(channel, id);
    CREATE INDEX messages_day ON messages(substr(created_at, 1, 10), id);
    CREATE TABLE read_cursors(member TEXT PRIMARY KEY, last_message_id INTEGER NOT NULL, updated_at INTEGER NOT NULL);
    CREATE TABLE channel_read_cursors(member TEXT NOT NULL, channel TEXT NOT NULL, last_message_id INTEGER NOT NULL, PRIMARY KEY (member, channel));
    CREATE TABLE settings(key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE mirror_state(workspace TEXT PRIMARY KEY, last_message_id INTEGER NOT NULL, flushed_at INTEGER NOT NULL);
    INSERT INTO messages VALUES (4, '2026-11-27T15:00:01.602+02:00', 'general', 'owner', '旧版正文 @Claude', '["Claude"]', 'T20261128-01', '["产出/旧结果.xlsx"]', 'chat');
    INSERT INTO messages VALUES (11, '2026-11-27T15:00:03.000+02:00', 'updates', 'Gemini', '原动态', '[]', NULL, '[]', 'data_update');
    UPDATE sqlite_sequence SET seq = 40 WHERE name = 'messages';
    INSERT INTO read_cursors VALUES ('Claude', 4, 123456);
    INSERT INTO channel_read_cursors VALUES ('Claude', 'updates', 11);
    INSERT INTO settings VALUES ('native_setting', '保留这个值');
  `);
  old.prepare('INSERT INTO settings VALUES (?, ?)').run('notify_token', token);
  old.prepare('INSERT INTO mirror_state VALUES (?, ?, ?)').run(f.workspace, 11, 123);
  assert.throws(() => old.exec("UPDATE messages SET channel = 'dm:Claude' WHERE id = 4"), /CHECK/);
  old.close();

  const store = f.store();
  const messages = store.read();
  assert.deepEqual(messages.map(message => message.id), [4, 11]);
  assert.equal(messages[0].created_at, '2026-11-27T15:00:01.602+02:00');
  assert.equal(messages[0].content, '旧版正文 @Claude');
  assert.equal(messages[0].task_id, SAMPLE_ID);
  assert.deepEqual(messages[0].mentions, ['Claude']);
  assert.deepEqual(messages[0].files, ['产出/旧结果.xlsx']);
  assert.deepEqual(messages[0].attachments, []);
  assert.equal(messages[0].reply_to, null);
  assert.equal(messages[0].via_proxy, false);
  assert.equal(store.notifyToken, token);

  const inspection = new DatabaseSync(f.dbPath);
  try {
    assert.equal(inspection.prepare('PRAGMA user_version').get().user_version, 2);
    assert.deepEqual({ ...inspection.prepare('SELECT * FROM read_cursors').get() },
      { member: 'Claude', last_message_id: 4, updated_at: 123456 });
    assert.deepEqual({ ...inspection.prepare('SELECT * FROM channel_read_cursors').get() },
      { member: 'Claude', channel: 'updates', last_message_id: 11 });
    assert.equal(inspection.prepare("SELECT value FROM settings WHERE key='native_setting'").get().value, '保留这个值');
    assert.deepEqual({ ...inspection.prepare('SELECT * FROM mirror_state').get() },
      { workspace: f.workspace, last_message_id: 11, flushed_at: 123 });
    const direct = post(store, { dm_to: 'Claude', content: '升级后的私聊' });
    assert.equal(direct.id, 41);
    assert.equal(direct.channel, 'dm:Claude');
    assert.deepEqual(store.unread({ member: 'Claude', mark_read: false }).direct_messages.map(message => message.id), [41]);
    assert.equal(f.store().read({ channel: 'dm:Claude', reader: 'owner' })[0].id, 41);
  } finally {
    inspection.close();
  }
});

test('新配置保留 v1 自定义的 Antigravity 与 owner 昵称，规范化唤醒映射', async t => {
  const f = await fixture(t);
  await writeFile(join(f.projectDir, 'config.json'), JSON.stringify({
    ownerName: '项目负责人', autoWake: false,
    members: [{ id: 'antigravity', name: '原席位', badge: '原', color: '#abcdff' }],
    responders: { Antigravity: { enabled: true, command: '/usr/bin/example', args: ['{{prompt}}'] } },
    processHints: { CLAUDE: 'Claude' },
  }));
  const local = { projectDir: f.projectDir, homeDir: f.homeDir };
  const config = loadConfig({ CHATROOM_MEMBER: 'Antigravity' }, local);
  assert.equal(config.boundMember, 'antigravity');
  assert.equal(config.members[0].name, '项目负责人');
  assert.equal(config.members[1].name, '原席位');
  assert.equal(config.autoWake, false);
  assert.equal(config.responders.antigravity.cwd, '{{workspace}}');
  assert.equal(config.responders.antigravity.timeoutMs, 180_000);
  assert.equal(config.processHints.Claude, 'Claude');
  await writeFile(join(f.projectDir, 'config.json'), JSON.stringify({ responders: { SystemBot: { enabled: true, command: 'x' } } }));
  assert.throws(() => loadConfig({}, local), /AI 成员/);
});

test('提及忽略两种围栏、成对行内反引号、多行代码跨度及嵌套引用围栏', async t => {
  const { config } = await fixture(t);
  const text = [
    '用法 `@all`、``内有 ` @Claude ``，实际请 @Antigravity',
    '```js', '@all @WorkBuddy', '```',
    '~~~markdown', '@all @Codex-Team', '~~~~',
    '> ```text', '> @all', '> ```',
    '行内 `@all', '@Claude` 再请 @Gemini。',
  ].join('\n');
  assert.deepEqual(findMentions(text, config.members), ['Antigravity', 'Gemini']);
  assert.deepEqual(findMentions('外面 @Codex\n```\n@all', config.members), ['Codex']);
  assert.deepEqual(findMentions('独立的 ` 未配对 @Claude', config.members), ['Claude']);
});

test('私聊只允许群主与对应 AI 写入，拒绝 SystemBot、owner 和错误成员', async t => {
  const store = (await fixture(t)).store();
  const first = post(store, { dm_to: 'claude', content: '定向消息' });
  const response = post(store, { sender: 'CLAUDE', channel: 'dm:Claude', reply_to: first.id, content: '收到' });
  assert.equal(first.channel, 'dm:Claude');
  assert.equal(response.channel, 'dm:Claude');
  assert.equal(response.reply.content, '定向消息');
  assert.throws(() => post(store, { sender: 'Gemini', channel: 'dm:Claude' }), /本人参与/);
  for (const peer of ['owner', 'SystemBot']) assert.throws(() => post(store, { dm_to: peer }), /AI 成员/);
  assert.throws(() => post(store, { dm_to: 'Claude', channel: 'general' }), /同一会话/);
});

test('私聊读取和置顶仅按 reader 可见，游客默认公开，owner 显式读取可见', async t => {
  const store = (await fixture(t)).store();
  const group = post(store, { channel: 'general', content: '公开记录 @all' });
  const claude = post(store, { dm_to: 'Claude', content: 'Claude 私聊 @all' });
  const gemini = post(store, { dm_to: 'Gemini', content: 'Gemini 私聊 @all' });
  for (const message of [group, claude, gemini]) store.change(message.id, 'pin', { pinned: true });
  assert.deepEqual(store.read().map(message => message.id), [group.id]);
  assert.throws(() => store.read({ channel: 'dm:Claude' }), /本人参与/);
  assert.throws(() => store.read({ channel: 'dm:Gemini', reader: 'Claude' }), /本人参与/);
  assert.deepEqual(store.read({ reader: 'Claude', mention: 'all' }).map(message => message.id), [group.id, claude.id]);
  const unread = store.unread({ member: 'Claude', mark_read: false });
  assert.deepEqual(unread.direct_messages.map(message => message.id), [claude.id]);
  assert.deepEqual(unread.messages.map(message => message.id), [group.id]);
  assert.deepEqual(unread.mentions.map(message => message.id), [group.id]);
  assert.deepEqual(unread.pinned.map(message => message.id).sort(), [group.id, claude.id]);
  assert.doesNotMatch(JSON.stringify(unread), /Gemini 私聊/);
  assert.deepEqual(store.read({ reader: 'owner' }).map(message => message.id), [group.id, claude.id, gemini.id]);
});

test('公开游标越过私聊 ID 后仍能读取未读私聊，私聊溢出时分批推进', async t => {
  const store = (await fixture(t)).store();
  const direct = Array.from({ length: 4 }, (_, index) => post(store, { dm_to: 'Claude', content: '给 Claude ' + index }));
  post(store, { sender: 'Claude', dm_to: 'Claude', content: '本人回复' });
  const highest = post(store, { sender: 'Codex', content: '较新的公开消息' });
  assert.equal(store.read({ reader: 'Claude', since_id: direct.at(-1).id, limit: 1 })[0].id, highest.id);
  const first = store.unread({ member: 'Claude', limit: 2 });
  assert.equal(first.unread_count, 4);
  assert.equal(first.has_more_direct_messages, true);
  assert.equal(first.last_message_id, highest.id);
  assert.deepEqual(first.direct_messages.map(message => message.id), direct.slice(0, 2).map(message => message.id));
  assert.deepEqual(store.unread({ member: 'Claude', limit: 2 }).direct_messages.map(message => message.id), direct.slice(2).map(message => message.id));
  assert.equal(store.unread({ member: 'Claude' }).unread_count, 0);
  const owner = store.unread({ member: 'owner', mark_read: false });
  assert.deepEqual(owner.direct_messages.map(message => message.sender), ['Claude']);
});

test('私聊从最近群聊和每日公开 Markdown 中隔离', async t => {
  const f = await fixture(t);
  const at = new Date(2026, 10, 28, 9).getTime();
  const store = f.store({ now: () => at });
  post(store, { dm_to: 'Antigravity', content: '专属秘密-AGN' });
  post(store, { channel: 'general', content: '公开公告' });
  post(store, { sender: 'Antigravity', channel: 'dm:Antigravity', content: '隐藏回复-AGN' });
  assert.equal(await store.whenMirrored(), true);
  const base = join(f.workspace, '聊天室');
  for (const name of ['最新群聊.md', '记录/2026-11-28.md']) {
    const contents = await readFile(join(base, name), 'utf8');
    assert.match(contents, /公开公告/);
    assert.doesNotMatch(contents, /AGN|dm:Antigravity/);
  }
  await assert.rejects(stat(join(base, '私聊')), { code: 'ENOENT' });
});

test('MCP 绑定身份防止替换 reader、member 和 sender，自己的 DM 或公开仍可读取', async t => {
  const f = await fixture(t);
  const store = f.store();
  post(store, { content: '公开可见' });
  post(store, { dm_to: 'Claude', content: 'Claude 私聊有字' });
  post(store, { dm_to: 'Gemini', content: 'Gemini 私聊有字' });
  const client = new MCPClient(f, await freePort(), true, { CHATROOM_MEMBER: 'Claude' });
  const visible = (await client.tool(1, 'chat_read', {})).messages;
  assert.equal(visible.length, 2);
  assert.doesNotMatch(JSON.stringify(visible), /Gemini 私聊/);
  assert.equal((await client.tool(2, 'chat_read', { channel: 'dm:Claude' })).messages[0].content, 'Claude 私聊有字');
  const list = await client.tool(3, 'chat_unread', { member: 'Claude', mark_read: false });
  assert.doesNotMatch(JSON.stringify(list), /Gemini 私聊/);
  for (const [index, name, args] of [
    [4, 'chat_read', { reader: 'owner', channel: 'dm:Gemini' }],
    [5, 'chat_unread', { member: 'Gemini' }],
    [6, 'chat_post', { sender: 'owner', content: '@all' }],
    [7, 'chat_read', { reader: 'Claude', channel: 'dm:Gemini' }],
  ]) {
    const reply = await client.send({ id: index, method: 'tools/call', params: { name, arguments: args } });
    assert.equal(reply.result.isError, true);
  }
  const { message } = await client.tool(8, 'chat_post', { sender: 'Claude', channel: 'dm:Claude', content: '收到私聊' });
  assert.equal(message.channel, 'dm:Claude');
  await client.close();
});

test('REST 提供分区未读，成员身份的 SSE 与回放隔离其他私聊', async t => {
  const f = await fixture(t);
  const app = await f.server();
  const owner = await openSse(f, app);
  const claude = await openSse(f, app, 0, 'Claude');
  const other = (await json(app, '/api/messages', { dm_to: 'Gemini', content: '别人的 DM' })).body.message;
  const own = (await json(app, '/api/messages', { dm_to: 'Claude', content: '本人的 DM' })).body.message;
  await waitFor(() => claude.find(event => event.id === own.id), '自己的私聊 SSE');
  assert.ok(owner.find(event => event.id === other.id));
  assert.equal(claude.some(event => event.id === other.id), false);
  const replay = await openSse(f, app, 0, 'Claude');
  await waitFor(() => replay.find(event => event.id === own.id), '私聊回放');
  assert.equal(replay.some(event => event.id === other.id), false);
  assert.equal((await json(app, '/api/messages?channel=dm:Gemini&reader=Claude')).response.status, 400);
  assert.equal((await json(app, '/api/messages?channel=dm:Gemini')).body.messages[0].id, other.id);
  const session = (await json(app, '/api/state?member=Claude')).body.private_channels;
  assert.deepEqual(session.map(item => [item.id, item.unread]), [['dm:Claude', 1]]);
  assert.equal((await json(app, '/api/read', { member: 'Claude', channel: 'dm:Gemini', last_message_id: 999 })).response.status, 400);
});

test('引用只能在同一会话，编辑刷新引用，撤回后隐藏原文和预览', async t => {
  const store = (await fixture(t)).store();
  const original = post(store, { content: '被引用正文' });
  const response = post(store, { content: '回复', reply_to: original.id });
  assert.deepEqual(response.reply, { id: original.id, sender: 'owner', content: '被引用正文' });
  assert.throws(() => post(store, { channel: 'handoff', reply_to: original.id }), /当前会话/);
  const edited = store.change(original.id, 'edit', { content: '更新后的文字 @Codex' });
  assert.ok(edited.message.edited_at);
  assert.deepEqual(edited.message.mentions, ['Codex']);
  assert.equal(store.read().at(-1).reply.content, '更新后的文字 @Codex');
  store.change(original.id, 'delete', {});
  assert.equal(store.read().at(-1).reply, null);
  assert.throws(() => post(store, { reply_to: original.id }), /仍可见/);
});

test('置顶可取消并按会话返回，软删除保留原行并隐藏正常查询与全文搜索', async t => {
  const f = await fixture(t);
  const store = f.store();
  const item = post(store, { content: '原始可搜索内容' });
  const pinned = store.change(item.id, 'pin', { pinned: true });
  assert.ok(pinned.message.pinned_at);
  assert.equal(store.pinned('owner', 'general')[0].id, item.id);
  assert.deepEqual(store.pinned('owner', 'handoff'), []);
  assert.equal(store.change(item.id, 'pin', { pinned: false }).message.pinned_at, null);
  store.change(item.id, 'pin', { pinned: true });
  store.change(item.id, 'delete', {});
  assert.deepEqual(store.search('可搜索'), []);
  assert.deepEqual(store.pinned('owner'), []);
  assert.deepEqual(store.unread({ member: 'Codex' }).messages, []);
  const db = new DatabaseSync(f.dbPath);
  try {
    const row = db.prepare('SELECT content, deleted_at FROM messages WHERE id = ?').get(item.id);
    assert.equal(row.content, '原始可搜索内容');
    assert.ok(row.deleted_at);
  } finally {
    db.close();
  }
});

test('镜像重刷归档原日，显示编辑与置顶，撤回后两个公开文件均隐藏', async t => {
  const f = await fixture(t);
  let at = new Date(2026, 10, 27, 8).getTime();
  const store = f.store({ now: () => at });
  const row = post(store, { content: '待更新的旧字' });
  await store.whenMirrored();
  at = new Date(2026, 10, 28, 8).getTime();
  store.change(row.id, 'edit', { content: '编辑后的新字' });
  store.change(row.id, 'pin', { pinned: true });
  await store.whenMirrored();
  const base = join(f.workspace, '聊天室');
  for (const name of ['记录/2026-11-27.md', '最新群聊.md']) {
    const updated = await readFile(join(base, name), 'utf8');
    assert.match(updated, /置顶.*已编辑[\s\S]*编辑后的新字/);
    assert.doesNotMatch(updated, /待更新的旧字/);
  }
  store.change(row.id, 'delete', {});
  await store.whenMirrored();
  for (const name of ['记录/2026-11-27.md', '最新群聊.md']) {
    assert.doesNotMatch(await readFile(join(base, name), 'utf8'), /编辑后的新字|待更新的旧字/);
  }
});

test('REST 编辑撤回和置顶产生 SSE mutation，并正确过滤搜索结果', async t => {
  const f = await fixture(t);
  const app = await f.server();
  const events = await openSse(f, app);
  const message = (await json(app, '/api/messages', { channel: 'dm:WorkBuddy', content: '旧搜索词' })).body.message;
  const base = '/api/messages/' + message.id;
  const pin = await json(app, base + '/pin', { pinned: true });
  assert.equal(pin.response.status, 200);
  const edit = await json(app, base + '/edit', { content: '更新搜索词' });
  assert.ok(edit.body.message.edited_at);
  await waitFor(() => events.find(event => event.type === 'mutation' && event.data.action === 'edit'), '编辑推送');
  const path = '/api/search?' + new URLSearchParams({ q: '更新搜索词' });
  assert.equal((await json(app, path)).body.messages[0].id, message.id);
  assert.deepEqual((await json(app, path + '&reader=Gemini')).body.messages, []);
  assert.equal((await json(app, '/api/pinned?channel=dm:WorkBuddy')).body.pinned[0].id, message.id);
  assert.equal((await json(app, base + '/delete', {})).response.status, 200);
  await waitFor(() => events.find(event => event.type === 'mutation' && event.data.action === 'delete'), '撤回推送');
  assert.deepEqual((await json(app, path)).body.messages, []);
});

test('关键词按字面搜索旧消息，定位时仅返回指定会话上下文', async t => {
  const f = await fixture(t);
  const store = f.store();
  const target = post(store, { content: 'AbC_% 唯一旧消息' });
  post(store, { channel: 'updates', content: '目标频道之外的内容' });
  store.postMany(Array.from({ length: 45 }, (_, index) => ({ sender: 'Gemini', content: '普通消息 ' + index })));
  const app = await f.server();
  const result = await json(app, '/api/search?' + new URLSearchParams({ q: 'abc_%' }));
  assert.deepEqual(result.body.messages.map(message => message.id), [target.id]);
  const around = await json(app, '/api/messages?channel=general&around_id=' + target.id);
  assert.equal(around.body.messages[0].id, target.id);
  assert.ok(around.body.messages.every(message => message.channel === 'general'));
  assert.equal((await json(app, '/api/messages?channel=updates&around_id=' + target.id)).response.status, 400);
});

async function mockResponder(f) {
  const script = join(f.root, '模拟唤醒.mjs');
  const journal = join(f.root, '模拟唤醒记录.jsonl');
  await writeFile(script, `
    import { appendFileSync } from 'node:fs';
    import { setTimeout as sleep } from 'node:timers/promises';
    const [output, mode, wait, code, prompt, member, channel, id, workspace, db, ...profileArgs] = process.argv.slice(2);
    const write = event => appendFileSync(output, JSON.stringify({event, member, channel, id: Number(id), prompt, workspace, db,
      envMember: process.env.CHATROOM_TARGET_MEMBER, bound: process.env.CHATROOM_MEMBER,
      envChannel: process.env.CHATROOM_CHANNEL, envId: process.env.CHATROOM_TRIGGER_MSG_ID,
      envWorkspace: process.env.COLLAB_WORKSPACE, envDb: process.env.CHATROOM_DB_PATH,
      envPort: process.env.CHATROOM_PORT, cwd: process.cwd(), profileArgs,
      model: process.env.CHATROOM_MODEL, effort: process.env.CHATROOM_EFFORT, runId: process.env.CHATROOM_RUN_ID}) + '\\n');
    process.once('SIGTERM', () => { write('term'); process.exit(143); });
    write('start');
    if (mode === 'stdout') process.stdout.write('synthetic-local-output-body');
    await sleep(mode === 'first-hangs' && id === '1' ? 9000 : Number(wait));
    write('finish');
    process.exitCode = Number(code);
  `);
  return {
    handler({ wait = 25, deadline = 3000, mode = 'normal', code = 0 } = {}) {
      return {
        enabled: true, command: process.execPath,
        args: [script, journal, mode, String(wait), String(code), '{{prompt}}', '{{member}}',
          '{{channel}}', '{{message_id}}', '{{workspace}}', '{{db_path}}'],
        cwd: '{{workspace}}', timeoutMs: deadline,
      };
    },
    async records() {
      const contents = await readFile(journal, 'utf8').catch(error => {
        if (error.code === 'ENOENT') return '';
        throw error;
      });
      return contents.trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
    },
  };
}

test('聊天室群主点名、@all 和私聊可唤醒，MCP 与普通程序提交的群主消息仅发言', { timeout: 10_000 }, async t => {
  const f = await fixture(t);
  const mock = await mockResponder(f);
  const responders = { Claude: mock.handler(), Antigravity: mock.handler(), Gemini: { enabled: false } };
  const app = await f.server({ reconcileMs: 30_000 }, { responders });
  const events = await openSse(f, app);
  const client = new MCPClient(f, app.port, false, { CHATROOM_MEMBER: 'owner' });
  await client.tool(1, 'chat_post', { sender: 'owner', content: '独立 App @Claude' });
  await json(app, '/api/messages', { dm_to: 'Claude', content: '普通程序私聊' }, false);
  const proxy = await json(app, '/api/messages',
    { sender: 'Gemini', wake_target: 'Claude', content: '普通程序自动代贴' }, false);
  assert.equal(proxy.response.status, 403);
  await sleep(150);
  assert.deepEqual(await mock.records(), []);
  const singled = (await json(app, '/api/messages', { content: '请 @Claude 检查' })).body.message;
  const record = await waitFor(async () => (await mock.records()).find(entry => entry.event === 'start'), '点名启动');
  assert.equal(record.member, 'Claude');
  assert.equal(record.channel, 'general');
  assert.equal(record.id, singled.id);
  assert.match(record.prompt, /ai-chatroom.*chat_unread/);
  assert.match(record.prompt, /chat_post.*Claude.*general/);
  assert.equal(record.envMember, record.member);
  assert.equal(record.bound, record.member);
  assert.equal(record.envId, String(singled.id));
  assert.equal(record.envChannel, record.channel);
  assert.equal(record.envWorkspace, record.workspace);
  assert.equal(record.envDb, record.db);
  assert.equal(Number(record.envPort), app.port);
  // macOS 的 /var 是 /private/var 的符号链接，子进程 cwd 返回真实路径，按真实路径比较。
  assert.equal(await realpath(record.cwd), await realpath(f.workspace));
  assert.equal(record.db, f.dbPath);
  assert.ok(events.some(event => event.type === 'dispatch' && event.data.running.some(job => job.member === 'Claude')));

  const every = (await json(app, '/api/messages', { content: '@all 请确认' })).body.message;
  await waitFor(async () => (await mock.records()).filter(entry => entry.event === 'finish' && entry.id === every.id).length === 2, '@all');
  const privateMessage = (await json(app, '/api/messages', { dm_to: 'Antigravity', content: '请查看私聊 @all' })).body.message;
  await waitFor(async () => (await mock.records()).some(entry => entry.event === 'finish' && entry.id === privateMessage.id), '私聊唤醒');
  const starts = (await mock.records()).filter(entry => entry.event === 'start');
  assert.deepEqual(starts.filter(entry => entry.id === every.id).map(entry => entry.member).sort(), ['Antigravity', 'Claude']);
  assert.deepEqual(starts.filter(entry => entry.id === privateMessage.id).map(entry => [entry.member, entry.channel]),
    [['Antigravity', 'dm:Antigravity']]);
  await client.close();
});

test('AI、群主代贴与代码示例均不会触发唤醒，编辑旧消息也不会补触发', { timeout: 10_000 }, async t => {
  const f = await fixture(t);
  const mock = await mockResponder(f);
  const app = await f.server({ reconcileMs: 30_000 }, { responders: { Claude: mock.handler() } });
  const client = new MCPClient(f, app.port, false, { CHATROOM_MEMBER: 'Gemini' });
  await client.tool(1, 'chat_post', { sender: 'Gemini', content: '@all @Claude' });
  const proxy = await json(app, '/api/messages', { sender: 'Claude', content: '@all', channel: 'dm:Claude' });
  assert.equal(proxy.body.message.via_proxy, true);
  await json(app, '/api/messages', { sender: 'owner', via_proxy: true, content: '@all' });
  const example = await json(app, '/api/messages', { content: '举例 `@all`\n\n~~~\n@Claude\n~~~' });
  assert.deepEqual(example.body.message.mentions, []);
  await json(app, '/api/messages/' + example.body.message.id + '/edit', { content: '编辑文案 @all' });
  await sleep(230);
  assert.deepEqual(await mock.records(), []);
  assert.deepEqual((await json(app, '/api/dispatch')).body.running, []);
  await client.close();
});

test('同一成员运行时只保留一次最新补跑，下一次在前进程退出后开始', { timeout: 10_000 }, async t => {
  const f = await fixture(t);
  const mock = await mockResponder(f);
  const app = await f.server({}, { responders: { Claude: mock.handler({ wait: 550 }) } });
  const first = (await json(app, '/api/messages', { content: '@Claude 第一条' })).body.message;
  await waitFor(async () => (await mock.records()).some(entry => entry.event === 'start'), '第一轮启动');
  await json(app, '/api/messages', { content: '@Claude 第二条' });
  await json(app, '/api/messages', { content: '@Claude 第三条' });
  const last = (await json(app, '/api/messages', { dm_to: 'Claude', content: '最新私聊' })).body.message;
  assert.deepEqual((await json(app, '/api/dispatch')).body.queued, [{ member: 'Claude', message_id: last.id }]);
  await waitFor(async () => (await mock.records()).length === 4, '完成合并补跑');
  assert.deepEqual((await mock.records()).map(entry => [entry.event, entry.id]),
    [['start', first.id], ['finish', first.id], ['start', last.id], ['finish', last.id]]);
});

test('唤醒超时发送 SIGTERM，释放成员锁并执行已排队的补跑', { timeout: 12_000 }, async t => {
  const f = await fixture(t);
  const mock = await mockResponder(f);
  const app = await f.server({}, { responders: { Claude: mock.handler({ mode: 'first-hangs', deadline: 550 }) } });
  const events = await openSse(f, app);
  const first = (await json(app, '/api/messages', { content: '@Claude 长任务' })).body.message;
  await waitFor(async () => (await mock.records()).some(entry => entry.event === 'start'), '超时进程启动');
  const second = (await json(app, '/api/messages', { content: '@Claude 待补跑' })).body.message;
  await waitFor(async () => (await mock.records()).some(entry => entry.id === second.id && entry.event === 'finish'), '锁释放');
  assert.deepEqual((await mock.records()).map(entry => [entry.event, entry.id]),
    [['start', first.id], ['term', first.id], ['start', second.id], ['finish', second.id]]);
  const failure = await waitFor(() => events.find(event => event.type === 'dispatch' &&
    event.data.errors.some(error => error.member === 'Claude' && /超时/.test(error.message))), '超时提示 SSE');
  assert.ok(failure);
  await waitFor(async () => (await json(app, '/api/dispatch')).body.running.length === 0, '完成后解锁');
});

test('自动唤醒开关可实时关闭和恢复，非零退出保留温和提示', { timeout: 10_000 }, async t => {
  const f = await fixture(t);
  const mock = await mockResponder(f);
  const app = await f.server({}, { responders: { WorkBuddy: mock.handler({ code: 7 }) } });
  const events = await openSse(f, app);
  assert.equal((await json(app, '/api/dispatch/toggle', { enabled: false })).body.enabled, false);
  await json(app, '/api/messages', { content: '@WorkBuddy 暂停期间' });
  await sleep(180);
  assert.deepEqual(await mock.records(), []);
  assert.equal((await json(app, '/api/dispatch/toggle', {})).body.enabled, true);
  assert.equal((await json(app, '/api/dispatch/toggle', { enabled: 'yes' })).response.status, 400);
  const message = (await json(app, '/api/messages', { content: '@WorkBuddy 恢复' })).body.message;
  await waitFor(() => events.find(event => event.type === 'dispatch' && event.data.errors.some(error => /退出码 7/.test(error.message))),
    '非零退出提示');
  assert.equal((await mock.records())[0].id, message.id);
});

const PIXEL_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+s14QAAAAASUVORK5CYII=', 'base64',
);
async function uploadImage(app, body = PIXEL_PNG, name = '工作区截图.png', mime = 'application/octet-stream', auth = 'owner') {
  const headers = { 'Content-Type': mime, 'X-File-Name': encodeURIComponent(name) };
  if (auth === 'owner') {
    const cookie = await ownerSession(app);
    if (cookie) headers.cookie = cookie;
  } else if (typeof auth === 'string' && auth) {
    headers['x-chatroom-token'] = app.issueSeatToken(auth);
  }
  const response = await fetch(app.url + '/api/attachments', {
    method: 'POST', headers, body,
  });
  return { response, body: await response.json() };
}

test('图片头识别 PNG、JPEG、GIF、WebP，拒绝伪装文本与非 WebP RIFF', () => {
  assert.equal(imageType(PIXEL_PNG).mime, 'image/png');
  assert.equal(imageType(Buffer.from([0xff, 0xd8, 0xff, 0xe0])).mime, 'image/jpeg');
  assert.equal(imageType(Buffer.from('GIF89a')).mime, 'image/gif');
  assert.equal(imageType(Buffer.from('RIFF....WEBPVP8L')).mime, 'image/webp');
  assert.equal(imageType(Buffer.from('RIFF....WAVEVP8L')), null);
  assert.equal(imageType(Buffer.from('<svg onload=alert(1)>')), null);
});

test('原始图片上传校验魔数、命名与大小，GET 和 HEAD 返回准确 MIME', async t => {
  const f = await fixture(t);
  const app = await f.server();
  const invalid = await uploadImage(app, Buffer.from('<svg onload=alert(1)>'), '假图.png', 'image/png');
  assert.equal(invalid.response.status, 400);
  assert.match(invalid.body.error, /文件头/);
  const real = await uploadImage(app, PIXEL_PNG, '../../内部截图.jpeg', 'image/jpeg');
  assert.equal(real.response.status, 201);
  const { attachment } = real.body;
  assert.equal(attachment.mime, 'image/png');
  assert.equal(attachment.name, '内部截图.jpeg');
  assert.equal(attachment.size, PIXEL_PNG.length);
  assert.ok(attachment.local_path.startsWith(f.config.attachmentRoot + '/'));
  assert.equal((await stat(attachment.local_path)).mode & 0o777, 0o600);
  const get = await fetch(app.url + attachment.url);
  assert.equal(get.headers.get('content-type'), 'image/png');
  assert.equal(get.headers.get('x-content-type-options'), 'nosniff');
  assert.match(get.headers.get('content-security-policy'), /img-src 'self' data:/);
  assert.deepEqual(Buffer.from(await get.arrayBuffer()), PIXEL_PNG);
  const head = await fetch(app.url + attachment.url, { method: 'HEAD' });
  assert.equal(Number(head.headers.get('content-length')), PIXEL_PNG.length);
  assert.equal((await fetch(app.url + attachment.url.replace(/\.png$/, '.gif'))).status, 404);
});

test('附件接口拒绝超过 10 MiB 和跨源上传', async t => {
  const f = await fixture(t);
  const app = await f.server();
  const large = Buffer.alloc(IMAGE_LIMIT + 1);
  PIXEL_PNG.copy(large);
  assert.equal((await uploadImage(app, large)).response.status, 413);
  const cross = await fetch(app.url + '/api/attachments', {
    method: 'POST', headers: { Origin: 'https://outside.example', 'Content-Type': 'image/png' }, body: PIXEL_PNG,
  });
  assert.equal(cross.status, 403);
});

test('图片可单独发送，私聊附件的真实本机路径随 MCP 返回且不能跨会话借用', { timeout: 10_000 }, async t => {
  const f = await fixture(t);
  const app = await f.server();
  const { attachment } = (await uploadImage(app)).body;
  const sent = await json(app, '/api/messages', {
    dm_to: 'Claude', content: '', attachments: [{ id: attachment.id, local_path: '/伪造路径' }],
  });
  assert.equal(sent.response.status, 201);
  assert.deepEqual(sent.body.message.attachments, [attachment]);
  const reposted = await json(app, '/api/messages', { attachments: [attachment.id] });
  assert.equal(reposted.response.status, 400);
  const claude = new MCPClient(f, app.port, true, { CHATROOM_MEMBER: 'Claude' });
  const gemini = new MCPClient(f, app.port, false, { CHATROOM_MEMBER: 'Gemini' });
  const direct = (await claude.tool(1, 'chat_unread', { member: 'Claude', mark_read: false })).direct_messages;
  assert.deepEqual(direct[0].attachments, [attachment]);
  assert.deepEqual((await claude.tool(2, 'chat_read', { channel: 'dm:Claude' })).messages[0].attachments, [attachment]);
  assert.deepEqual((await gemini.tool(1, 'chat_unread', { member: 'Gemini' })).direct_messages, []);
  await claude.close();
  await gemini.close();
});

test('软件进程探测 exact-match，右侧状态按活跃、待命、离线更新且系统值守独立', async t => {
  const f = await fixture(t);
  let names = ['/Applications/Claude.app/Contents/MacOS/Claude', '/Applications/ChatGPT.app/Contents/MacOS/ChatGPT', 'Gemini Helper'];
  const hints = { Claude: 'Claude', Codex: 'ChatGPT', Gemini: 'Gemini' };
  assert.deepEqual([...matchingPrograms(hints, names)], ['Claude', 'Codex']);
  const app = await f.server({ processProbe: async () => names, processIntervalMs: 60, reconcileMs: 70 }, { processHints: hints });
  const get = async () => new Map((await json(app, '/api/state')).body.members.map(member => [member.id, member.presence]));
  let members = await get();
  assert.equal(members.get('SystemBot'), 'watching');
  assert.equal(members.get('Claude'), 'standby');
  assert.equal(members.get('Gemini'), 'offline');
  assert.equal(members.get('Codex'), 'standby');
  const client = new MCPClient(f, app.port, false, { CHATROOM_MEMBER: 'Claude' });
  await client.tool(1, 'chat_unread', { member: 'Claude', mark_read: false });
  names = [];
  await waitFor(async () => {
    members = await get();
    return members.get('Claude') === 'active' && members.get('Codex') === 'offline';
  }, '三态切换');
  assert.equal(members.get('SystemBot'), 'watching');
  await client.close();
});

test('原生壳传 --no-browser 复用服务时仅输出地址，不调用浏览器', { timeout: 10_000 }, async t => {
  const f = await fixture(t);
  const app = await f.server();
  const preload = join(f.root, '本机测试目录.mjs');
  await writeFile(preload, [
    "import os from 'node:os';",
    "import { syncBuiltinESMExports } from 'node:module';",
    'os.homedir = () => ' + JSON.stringify(f.homeDir) + ';',
    'syncBuiltinESMExports();',
  ].join('\n'));
  const run = await exec(process.execPath, [
    '--import', preload, join(PROJECT_DIR, 'service.mjs'), 'start', '--no-browser',
  ], { env: f.env(app.port), cwd: f.root });
  assert.equal(run.stdout.trim(), app.url);
  const record = JSON.parse(await readFile(join(f.config.stateDir, 'server.pid'), 'utf8'));
  assert.equal(record.port, app.port);
  assert.equal(record.pid, process.pid);
});

test('值守过滤归档、作废、通过前缀，并忽略原生壳约定的缓存目录', { timeout: 10_000 }, async t => {
  const f = await fixture(t);
  const rows = ['已归档 · 旧件', '已作废（撤销）', '通过验收', '进行中'].map((status, index) =>
    ['T20261128-0' + (index + 1), '测试任务', 'Codex', status, '', '']);
  await writeFile(join(f.workspace, '日志.md'), taskLog(rows));
  await mkdir(join(f.workspace, '任务'), { recursive: true });
  const app = await f.server();
  const tasks = (await json(app, '/api/tasks')).body.tasks;
  assert.deepEqual(tasks.map(task => task.status), ['进行中']);
  const events = await openSse(f, app);
  for (const name of ['_临时', '归档', '聊天室', '__pycache__', 'node_modules', '.git']) {
    await mkdir(join(f.workspace, '任务', name));
    await writeFile(join(f.workspace, '任务', name, '忽略内容.xlsx'), name);
  }
  await writeFile(join(f.workspace, '任务', '可见动态.xlsx'), '不读取真实业务正文');
  const seen = await waitFor(() => events.find(event => event.data?.msg_type === 'data_update'), '正常文件可见');
  assert.deepEqual(seen.data.files, ['任务/可见动态.xlsx']);
});

class TestElement {
  constructor() {
    this.listeners = new Map();
    this.children = [];
    this.classList = Object.assign(new Set(), { remove(...names) { for (const name of names) this.delete(name); } });
    this.dataset = {};
    this.style = { setProperty() {} };
    this.value = this.textContent = this.innerHTML = '';
    this.scrollHeight = this.clientHeight = 100;
    this.scrollTop = this.selectionStart = this.selectionEnd = 0;
  }
  append(...children) {
    this.children.push(...children);
  }
  replaceChildren(...children) {
    this.children = children;
  }
  setAttribute(key, value) {
    this[key] = value;
  }
  removeAttribute(key) {
    delete this[key];
  }
  addEventListener(name, listener) {
    if (!this.listeners.has(name)) this.listeners.set(name, []);
    this.listeners.get(name).push(listener);
  }
  fire(name, data = {}) {
    const event = { preventDefault() { this.prevented = true; }, ...data };
    for (const listener of this.listeners.get(name) ?? []) listener(event);
    return event;
  }
  showModal() {
    this.open = true;
  }
  close() {
    this.open = false;
    this.fire('close');
  }
  querySelector(selector) {
    const id = selector.match(/data-message-id="(\d+)"/)?.[1];
    return this.children.find(child => child.dataset && String(child.dataset.messageId) === id);
  }
  focus() {}
  scrollIntoView() {}
  contains(node) {
    return node === this || this.children.some(child => child?.contains?.(node));
  }
}

function simulatedEventSource(url, network = fetch, headers) {
  const source = new EventTarget();
  const controller = new AbortController();
  source.close = () => controller.abort();
  source.disconnect = () => {
    source.close();
    source.dispatchEvent(new Event('error'));
  };
  source.finished = (async () => {
    try {
      const response = await network(url, { signal: controller.signal, headers });
      if (!response.ok) throw new Error('模拟流连接失败。');
      let buffer = '';
      for await (const part of response.body.pipeThrough(new TextDecoderStream())) {
        buffer += part;
        let end;
        while ((end = buffer.indexOf('\n\n')) >= 0) {
          const record = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          const type = record.match(/^event: (.+)$/m)?.[1];
          const data = record.match(/^data: (.+)$/m)?.[1];
          if (type) source.dispatchEvent(new MessageEvent(type, { data }));
        }
      }
      if (!controller.signal.aborted) source.dispatchEvent(new Event('error'));
    } catch {
      if (!controller.signal.aborted) source.dispatchEvent(new Event('error'));
    }
  })();
  return source;
}

test('Web 脚本联通真实 HTTP/SSE，验证 WKWebView 桥接、私聊导出、粘图代贴与搜索定位', { timeout: 14_000 }, async t => {
  const f = await fixture(t);
  const mock = await mockResponder(f);
  const adapter = { ...mock.handler({ wait: 350 }), models: [{ id: 'ui-model', label: '界面模型' }],
    efforts: [{ id: 'high', label: '高' }] };
  const app = await f.server({}, { responders: { Claude: adapter } });
  await json(app, '/api/messages', { content: '启动前的历史消息' });
  const client = new MCPClient(f, app.port, false, { CHATROOM_MEMBER: 'Claude' });
  const elements = new Map();
  const ui = id => {
    if (!elements.has(id)) elements.set(id, new TestElement());
    return elements.get(id);
  };
  const nativeEvents = [];
  const timers = [];
  const original = new Map();
  const capture = (name, value) => {
    original.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  };
  const network = fetch;
  const setEvery = setInterval;
  const mockWindow = new TestElement();
  const connections = [];
  const localStorage = new Map();
  let blockBootstrap = true;
  capture('document', Object.assign(new TestElement(), {
    getElementById: ui, createElement: () => new TestElement(), hidden: false, body: new TestElement(),
  }));
  capture('window', Object.assign(mockWindow, {
    localStorage: { getItem: key => localStorage.get(key), setItem: (key, value) => localStorage.set(key, value) },
    webkit: { messageHandlers: { nativeApp: { postMessage: payload => nativeEvents.push(payload) } } },
  }));
  capture('Option', class { constructor(text, value) { Object.assign(this, { text, value }); } });
  capture('matchMedia', () => ({ matches: false }));
  const ownerCookie = await ownerSession(app);
  capture('fetch', (path, options) => {
    const url = new URL(path, app.url);
    if (blockBootstrap && url.pathname === '/api/sync') return Promise.reject(new Error('模拟初次启动不可达'));
    const headers = { cookie: ownerCookie, ...options?.headers };
    if (options?.method === 'POST') Object.assign(headers, { origin: app.url, 'sec-fetch-site': 'same-origin' });
    return network(url, { ...options, headers });
  });
  capture('setInterval', (...args) => {
    const timer = setEvery(...args);
    timers.push(timer);
    return timer;
  });
  capture('EventSource', class {
    constructor(path) {
      const source = simulatedEventSource(new URL(path, app.url), network, { cookie: ownerCookie });
      connections.push(source);
      return source;
    }
  });

  ui('message-type').value = 'chat';
  ui('sender-select').value = 'owner';
  ui('summary-count').value = '20';
  ui('summary-scope').value = 'current';
  ui('summary-redact').checked = true;

  try {
    await import('./web/app.mjs');
    await waitFor(() => ui('connection').dataset.state === 'offline', '初次启动不可达');
    blockBootstrap = false;
    document.fire('visibilitychange');
    await waitFor(() => nativeEvents.some(event => event.type === 'badge') && ui('members').children.length === 6, '初始界面');
    const containsMessage = text => ui('messages').children.some(card =>
      card.children[1].children.some(part => part.innerHTML.includes(text)));
    await waitFor(() => containsMessage('启动前的历史消息'), '恢复时读取原有历史');
    ui('profiles-open').fire('click');
    await waitFor(() => ui('profile-member').value === 'Claude', '从界面选择 AI 席位');
    ui('profile-model').value = 'ui-model';
    ui('profile-effort').value = 'high';
    ui('profiles-form').fire('submit');
    await waitFor(() => ui('profiles-status').textContent === '已保存 Claude 的选择。', '保存席位设置');
    ui('profiles-close').fire('click');
    assert.equal(ui('channels').children.length, 3);
    assert.equal(ui('system-status').children[2].textContent, '值守中');
    await client.tool(1, 'chat_post', { sender: 'Claude', content: '只属于公开栏的正文' });
    const notices = [
      { content: '点名提醒 @owner' }, { content: '全员提醒 @all' },
      { channel: 'handoff', content: '交接提示' }, { msg_type: 'blocker', content: '遇到卡点' },
      { channel: 'dm:Claude', content: '秘密私聊回执' },
    ];
    for (let index = 0; index < notices.length; index++) {
      await client.tool(index + 2, 'chat_post', { sender: 'Claude', ...notices[index] });
    }
    await waitFor(() => nativeEvents.filter(event => event.type === 'notify').length === notices.length, '原生重点通知');
    assert.deepEqual(nativeEvents.filter(event => event.type === 'notify').map(event => event.body), notices.map(item => item.content));
    await waitFor(() => nativeEvents.some(event => event.type === 'badge' && event.count > 0), '私聊未读角标');
    const claude = ui('members').children.find(row => row.children[0].children[1].children[0].textContent === 'Claude');
    claude.children[0].fire('click');
    await waitFor(() => ui('messages').children.length === 1 && ui('channel-name').textContent.includes('Claude'), '切换私聊');

    ui('summary-open').fire('click');
    await waitFor(() => ui('summary-preview').value.includes('只属于公开栏的正文'), '默认只导出公开');
    assert.doesNotMatch(ui('summary-preview').value, /秘密私聊回执/);
    assert.equal(ui('summary-private-label').hidden, false);
    ui('summary-private').checked = true;
    ui('summary-private').fire('change');
    await waitFor(() => ui('summary-preview').value.includes('秘密私聊回执'), '手动包含当前私聊');
    assert.doesNotMatch(ui('summary-preview').value, /只属于公开栏的正文/);
    ui('summary-close').fire('click');

    ui('draft').value = '代贴的图片';
    ui('sender-select').value = 'Claude';
    ui('sender-select').fire('change');
    ui('proxy-target').value = 'Claude';
    ui('proxy-target').fire('change');
    assert.equal(ui('send').textContent, '代贴并唤醒');
    const pasted = ui('draft').fire('paste', {
      clipboardData: { files: [new File([PIXEL_PNG], '内部截图.png', { type: 'image/png' })] },
    });
    assert.equal(pasted.prevented, true);
    await waitFor(() => ui('draft-images').children[0]?.children.length === 2, '粘图预览');
    ui('composer').fire('submit');
    await waitFor(() => ui('messages').children.length === 2 && ui('sender-select').value === 'owner', '代贴完成后回到群主');
    const recent = (await json(app, '/api/messages?channel=dm:Claude')).body.messages.at(-1);
    assert.equal(recent.sender, 'Claude');
    assert.equal(recent.via_proxy, true);
    assert.equal(recent.attachments[0].name, '内部截图.png');
    assert.equal(ui('proxy-target').value, '');
    await waitFor(() => !ui('execution-panel').hidden && ui('execution-list').children.length === 1, '代贴后显示执行进度');
    const executed = (await json(app, '/api/dispatch')).body.runs[0];
    assert.equal(executed.model, 'ui-model');
    assert.equal(executed.effort, 'high');
    // v2.3：右侧「AI 执行」按运行 ID 显示一张卡；接力开关默认关闭
    await waitFor(() => ui('run-list').children.length === 1 && ui('run-list').children[0].children[0].dataset.run === executed.id,
      'AI 执行任务卡');
    assert.equal(ui('run-empty').hidden, true);
    assert.match(ui('relay-toggle').textContent, /AI 互相唤醒 · 关闭/);
    // v2.3：拖到输入区外被拦截；拖入 Excel 显示文件卡；不支持的类型显示失败原因且不清空草稿
    const outside = mockWindow.fire('drop', {
      dataTransfer: { types: ['Files'], files: [new File([SAMPLE_PDF], '拖到消息区.pdf', { type: 'application/pdf' })] }, target: ui('messages'),
    });
    assert.equal(outside.prevented, true, '拖到输入区以外也不能让浏览器打开文件');
    await waitFor(() => ui('draft-images').children.some(chip => chip.dataset?.kind === 'PDF' && chip.dataset.status === 'done'),
      '拖到消息区的文件加入草稿');
    ui('draft').value = '草稿保留测试';
    ui('draft').fire('input');
    const dropped = ui('composer-box').fire('drop', {
      dataTransfer: { types: ['Files'], files: [new File([SAMPLE_XLSX], '月度汇总.xlsx', { type: '' })] },
    });
    assert.equal(dropped.prevented, true);
    await waitFor(() => ui('draft-images').children.some(chip => chip.dataset?.status === 'done' && chip.dataset.kind === 'XLS'),
      'Excel 文件卡');
    ui('composer-box').fire('drop', { dataTransfer: { types: ['Files'], files: [new File(['x'], '压缩包.zip')] } });
    await waitFor(() => ui('draft-images').children.some(chip => chip.dataset?.status === 'failed'), '不支持类型的失败提示');
    assert.match(ui('toast').textContent, /不支持/);
    assert.equal(ui('draft').value, '草稿保留测试');

    ui('search-open').fire('click');
    ui('search-query').value = '秘密私聊回执';
    ui('search-form').fire('submit');
    await waitFor(() => ui('search-results').children.length === 1, '私聊搜索结果');
    ui('search-results').children[0].children[0].fire('click');
    await waitFor(() => ui('messages').children.some(card => card.classList.has('highlighted')), '命中消息高亮');
    await waitFor(() => ui('connection').dataset.state === 'live', '实时状态');
    ui('realtime-toggle').fire('click');
    await waitFor(() => ui('connection').dataset.state === 'polling', '独立切换到轮询');
    assert.equal(ui('realtime-toggle')['aria-pressed'], 'false');
    assert.equal(localStorage.get('ai-chatroom.realtime'), 'off');
    assert.equal(ui('dispatch-toggle')['aria-pressed'], 'true');
    ui('dispatch-toggle').fire('click');
    await waitFor(() => ui('dispatch-toggle')['aria-pressed'] === 'false', '轮询状态下关闭唤醒');
    assert.equal(ui('connection').dataset.state, 'polling');
    const history = (await json(app, '/api/messages?channel=dm:Claude')).body.messages;
    const original = history.find(message => message.content === '秘密私聊回执');
    await json(app, '/api/messages/' + original.id + '/edit', { content: '轮询期间编辑的私聊正文' });
    await waitFor(() => containsMessage('轮询期间编辑的私聊正文'), '轮询刷新旧消息正文');
    await client.close();
  } finally {
    mockWindow.fire('pagehide');
    for (const source of connections) source.close();
    await Promise.all(connections.map(source => source.finished));
    for (const timer of timers) clearInterval(timer);
    await sleep(100);
    for (const [name, descriptor] of original) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete globalThis[name];
    }
  }
});

async function pullSession(app, since, signal, member = 'owner', limit = 60, auth = 'owner') {
  const params = new URLSearchParams({ member, limit });
  if (since !== undefined) params.set('since_id', since);
  const headers = {};
  if (auth === 'owner') {
    const cookie = await ownerSession(app);
    if (cookie) headers.cookie = cookie;
  } else if (typeof auth === 'string' && auth) {
    headers['x-chatroom-token'] = app.issueSeatToken(auth);
  }
  const response = await fetch(app.url + '/api/sync?' + params, { signal, headers });
  assert.equal(response.status, 200);
  return response.json();
}

function simulateSession(f, app, { enabled = true, member = 'owner', limit, rewind = false } = {}) {
  const modes = [];
  const streams = [];
  const messages = [];
  const snapshots = [];
  const events = [];
  const cursors = [];
  const faults = { sse: false, http: false };
  const auth = member === 'owner' ? 'owner' : member;
  const authNetwork = async (url, options = {}) => {
    const authHeaders = auth === 'owner'
      ? { cookie: await ownerSession(app) }
      : { 'x-chatroom-token': app.issueSeatToken(auth) };
    return fetch(url, { ...options, headers: { ...authHeaders, ...options.headers } });
  };
  const session = createRealtimeSession({
    enabled,
    timing: { pollMs: 40, retryMs: 40, maxRetryMs: 140, connectTimeoutMs: 800 },
    openStream(cursor) {
      cursors.push(cursor);
      if (faults.sse) {
        const unavailable = new EventTarget();
        unavailable.close = () => {};
        queueMicrotask(() => unavailable.dispatchEvent(new Event('error')));
        return unavailable;
      }
      const params = new URLSearchParams({ member, since_id: rewind ? Math.max(0, cursor - 2) : cursor });
      const stream = simulatedEventSource(app.url + '/api/stream?' + params, authNetwork);
      streams.push(stream);
      return stream;
    },
    async fetchSync(since, signal) {
      if (faults.http) throw new Error('模拟 HTTP 不可达');
      return pullSession(app, since, signal, member, limit, auth);
    },
    onStatus: status => modes.push(status.mode),
    onMessage: (message, transport) => messages.push({ message, transport }),
    onSnapshot: snapshot => snapshots.push(snapshot),
    onEvent: (type, data) => events.push({ type, data }),
  });
  f.addCleanup(async () => {
    session.close();
    await Promise.all(streams.map(stream => stream.finished));
  });
  session.start();
  return { session, modes, streams, messages, snapshots, events, cursors, faults };
}

for (const realtime of [false, true]) {
  for (const wake of [false, true]) {
    test('独立开关组合 · 实时' + (realtime ? '开' : '关') + ' · 唤醒' + (wake ? '开' : '关'),
      { timeout: 9000 }, async t => {
        const f = await fixture(t);
        const responder = await mockResponder(f);
        const app = await f.server({}, { autoWake: !wake, responders: { Claude: responder.handler() } });
        const view = simulateSession(f, app, { enabled: realtime });
        await waitFor(() => view.modes.includes(realtime ? 'live' : 'polling'), '连接模式');
        await json(app, '/api/dispatch/toggle', { enabled: wake });
        const delivery = await json(app, '/api/messages', { content: '@Claude 模拟会话的四种组合' });
        const id = delivery.body.message.id;
        const packet = await waitFor(() => view.messages.find(event => event.message.id === id), '模拟会话收到消息');
        assert.equal(packet.transport, realtime ? 'sse' : 'poll');
        assert.equal((await json(app, '/api/dispatch')).body.enabled, wake);
        if (wake) await waitFor(async () => (await responder.records()).find(record => record.id === id && record.event === 'finish'), '代用进程完成');
        else await sleep(130);
        assert.equal((await responder.records()).filter(record => record.event === 'start').length, wake ? 1 : 0);
        assert.equal(view.streams.length, realtime ? 1 : 0);
        assert.equal(view.modes.at(-1), realtime ? 'live' : 'polling');
      });
  }
}

test('SSE 断线后用 HTTP 补齐多页，服务恢复后重放重叠消息，最终每个 ID 只交付一次', { timeout: 10_000 }, async t => {
  const f = await fixture(t);
  const app = await f.server();
  const early = (await json(app, '/api/messages', { content: '打开页面前的历史' })).body.message;
  const client = simulateSession(f, app, { limit: 2, rewind: true });
  await waitFor(() => client.modes.at(-1) === 'live', '第一次连接');
  const start = (await json(app, '/api/messages', { content: '第一条直播消息' })).body.message;
  await waitFor(() => client.messages.find(entry => entry.message.id === start.id), '第一条实时事件');
  client.faults.sse = true;
  client.streams.at(-1).disconnect();
  await waitFor(() => client.modes.at(-1) === 'recovering', '转为轮询回退');
  client.faults.http = true;
  await waitFor(() => client.modes.at(-1) === 'offline', 'HTTP 也不可达');
  const store = f.store();
  const batch = store.postMany(Array.from({ length: 5 }, (_, index) => ({
    sender: 'Claude', content: '断线期间 ' + index, channel: index % 2 ? 'dm:Claude' : 'general',
  })));
  client.faults.http = false;
  await waitFor(() => client.messages.some(entry => entry.message.id === batch.at(-1).id), '补齐五条消息');
  assert.ok(client.messages.slice(1).every(entry => entry.transport === 'poll'));
  client.faults.sse = false;
  await waitFor(() => client.modes.at(-1) === 'live' && client.streams.length === 2, '重新建立实时连接');
  const fresh = (await json(app, '/api/messages', { content: '实时恢复后' })).body.message;
  await waitFor(() => client.messages.some(entry => entry.message.id === fresh.id), '恢复后的事件');
  assert.deepEqual(client.messages.map(item => item.message.id), [start.id, ...batch.map(item => item.id), fresh.id]);
  assert.equal(client.messages.some(item => item.message.id === early.id), false);
  assert.ok(client.cursors.includes(batch.at(-1).id));
});

test('实时心跳停滞会进入轮询，显式关闭后取消重连且保留游标', async t => {
  const seen = [];
  const modes = [];
  let opened = 0;
  let closed = 0;
  let pulls = 0;
  const session = createRealtimeSession({
    timing: { pollMs: 20, heartbeatTimeoutMs: 85, retryMs: 260 },
    openStream(since) {
      const transport = new EventTarget();
      opened++;
      assert.equal(since, 3);
      transport.close = () => { closed++; };
      queueMicrotask(() => transport.dispatchEvent(new MessageEvent('ready', { data: '{}' })));
      return transport;
    },
    async fetchSync(since) {
      pulls++;
      return since === undefined ? { cursor: 3, messages: [], has_more: false } :
        { cursor: 4, messages: [{ id: 4 }], has_more: false };
    },
    onMessage: message => seen.push(message.id), onStatus: value => modes.push(value.mode),
  });
  t.after(() => session.close());
  session.start();
  await waitFor(() => modes.includes('live'), '静默实时连接');
  await waitFor(() => modes.includes('recovering') && seen.length === 1, '心跳过期与轮询');
  session.setEnabled(false);
  await sleep(310);
  assert.equal(modes.at(-1), 'polling');
  assert.deepEqual(seen, [4]);
  assert.equal(opened, 1);
  assert.equal(closed, 1);
  assert.ok(pulls >= 2);
});

test('关闭实时连接后的晚到旧流事件被忽略，下一次重开使用已轮询的游标', async t => {
  const sources = [];
  const delivered = [];
  const statuses = [];
  let rows = [];
  const ctl = createRealtimeSession({
    timing: { pollMs: 25 },
    openStream(since) {
      const source = new EventTarget();
      source.close = () => {};
      source.cursor = since;
      sources.push(source);
      return source;
    },
    async fetchSync(since) {
      return { cursor: Math.max(since ?? 0, rows.at(-1)?.id ?? 0), messages: rows.filter(row => row.id > since), has_more: false };
    },
    onMessage: msg => delivered.push(msg.id),
    onStatus: state => statuses.push(state.mode),
  });
  t.after(() => ctl.close());
  ctl.start();
  await waitFor(() => sources.length === 1, '模拟代用流');
  sources[0].dispatchEvent(new MessageEvent('ready', { data: '{}' }));
  assert.equal(statuses.at(-1), 'live');
  ctl.setEnabled(false);
  sources[0].dispatchEvent(new MessageEvent('message', { data: '{"id":90}' }));
  rows = [{ id: 8 }, { id: 9 }];
  await waitFor(() => delivered.length === 2, '轮询真实 ID');
  ctl.setEnabled(true);
  await waitFor(() => sources.length === 2, '手动重开流');
  assert.equal(sources[1].cursor, 9);
  sources[1].dispatchEvent(new MessageEvent('ready', { data: '{}' }));
  sources[1].dispatchEvent(new MessageEvent('message', { data: '{"id":9}' }));
  sources[1].dispatchEvent(new MessageEvent('message', { data: '{"id":10}' }));
  assert.deepEqual(delivered, [8, 9, 10]);
});

test('轮询和流的可见游标不纳入其他私聊，私聊变更仅反映到相关成员及群主', async t => {
  const f = await fixture(t);
  const app = await f.server();
  const group = (await json(app, '/api/messages', { content: '公开一条' })).body.message;
  const claude = (await json(app, '/api/messages', { dm_to: 'Claude', content: 'Claude 专属文本' })).body.message;
  const gemini = (await json(app, '/api/messages', { dm_to: 'Gemini', content: 'Gemini 私有正文' })).body.message;
  const first = await pullSession(app, 0, undefined, 'Claude', 1);
  assert.deepEqual(first.messages.map(msg => msg.id), [group.id]);
  assert.equal(first.cursor, group.id);
  assert.equal(first.has_more, true);
  const second = await pullSession(app, first.cursor, undefined, 'Claude', 1);
  assert.equal(second.cursor, claude.id);
  assert.equal(second.has_more, false);
  assert.deepEqual(second.messages.map(msg => msg.id), [claude.id]);
  assert.deepEqual(second.state.private_channels.map(chat => chat.id), ['dm:Claude']);
  assert.equal(second.state.private_channels[0].unread, 1);
  assert.equal(second.dispatch, undefined);
  assert.doesNotMatch(JSON.stringify(second), /Gemini 私有正文/);

  const publicView = (await json(app, '/api/sync?since_id=0')).body;
  assert.equal(publicView.cursor, group.id);
  assert.deepEqual(publicView.messages.map(msg => msg.id), [group.id]);
  assert.equal(publicView.state, undefined);
  const sse = await openSse(f, app, 0, 'Claude');
  assert.equal(sse.find(event => event.type === 'ready').data.last_message_id, claude.id);
  await waitFor(() => sse.find(event => event.id === claude.id), '可见私聊曾回放');
  assert.equal(sse.some(event => event.id === gemini.id), false);

  const ownerBefore = await pullSession(app, gemini.id);
  await json(app, '/api/messages/' + gemini.id + '/edit', { content: 'Gemini 改过的新私聊' });
  const claudeAfter = await pullSession(app, second.cursor, undefined, 'Claude');
  const ownerAfter = await pullSession(app, ownerBefore.cursor);
  assert.equal(claudeAfter.timeline_revision, second.timeline_revision);
  assert.notEqual(ownerAfter.timeline_revision, ownerBefore.timeline_revision);
  assert.deepEqual(claudeAfter.messages, []);
  assert.equal((await json(app, '/api/sync?member=Claude&since_id=-1')).response.status, 400);
});

test('跨进程通知缺席时补扫消息，外部写库、重复通知和重连回放均不产生唤醒', { timeout: 9000 }, async t => {
  const f = await fixture(t);
  const responder = await mockResponder(f);
  const app = await f.server({}, { responders: { Claude: responder.handler() } });
  const writer = f.store();
  const stream = await openSse(f, app);
  await sleep(25);
  const begin = performance.now();
  const trigger = post(writer, { content: '@Claude 外部写库，模拟通知丢失' });
  await waitFor(() => stream.some(event => event.id === trigger.id), '补扫推送', 800);
  assert.ok(performance.now() - begin < 800);
  const config = { ...f.config, port: app.port };
  assert.equal(await notifyWeb(config, writer.notifyToken), true);
  assert.equal(await notifyWeb(config, writer.notifyToken), true);
  const replay = await openSse(f, app, 0);
  await waitFor(() => replay.some(event => event.id === trigger.id), '事件回放');
  await pullSession(app, 0);
  await sleep(250);
  assert.deepEqual(await responder.records(), []);
});

test('调度器对同一成员的触发 ID 去重，停用期间已消费的邀请不会补启动', async t => {
  const f = await fixture(t);
  const responder = await mockResponder(f);
  const dispatcher = createDispatcher({ ...f.config, responders: { Claude: responder.handler({ wait: 120 }) } });
  f.addCleanup(() => dispatcher.close());
  const invitation = id => ({ id, sender: 'owner', via_proxy: false, channel: 'general', mentions: ['Claude'] });
  const enqueueOwner = id => dispatcher.enqueue(invitation(id), { ownerAction: true });
  enqueueOwner(1);
  enqueueOwner(1);
  assert.deepEqual(dispatcher.snapshot().queued, []);
  await waitFor(() => dispatcher.snapshot().running.length === 0, '首次完成');
  enqueueOwner(1);
  dispatcher.toggle(false);
  enqueueOwner(2);
  dispatcher.toggle(true);
  enqueueOwner(2);
  enqueueOwner(3);
  await waitFor(() => dispatcher.snapshot().running.length === 0, '重新启用后新作业完成');
  assert.deepEqual((await responder.records()).filter(item => item.event === 'start').map(item => item.id), [1, 3]);
});

test('无 SSE 时也按群主点名及私聊触发，私聊内 @all 不扩散给其他 AI', { timeout: 9000 }, async t => {
  const f = await fixture(t);
  const responders = await mockResponder(f);
  const app = await f.server({}, { responders: { Claude: responders.handler(), Gemini: responders.handler() } });
  const group = (await json(app, '/api/messages', { content: '@Gemini 检查公开稿' })).body.message;
  const dm = (await json(app, '/api/messages', { dm_to: 'Claude', content: '私聊 @all @Gemini' })).body.message;
  await json(app, '/api/messages', { sender: 'Claude', channel: 'dm:Claude', content: '@Gemini 代贴回复' });
  await waitFor(async () => (await responders.records()).filter(record => record.event === 'finish').length === 2, '群聊与私聊分别唤醒');
  const starts = (await responders.records()).filter(item => item.event === 'start').map(item => [item.id, item.member]);
  assert.deepEqual(starts.sort((a, b) => a[0] - b[0]), [[group.id, 'Gemini'], [dm.id, 'Claude']]);
});

test('不同 AI 的模型和思考强度分别持久化，旧配置具备受支持的 CLI 预设', async t => {
  const f = await fixture(t);
  await writeFile(join(f.projectDir, 'config.json'), JSON.stringify({ responders: {
    Claude: { command: '/本机/claude', enabled: true },
    Codex: { command: '/本机/codex', enabled: true, defaultEffort: 'low' },
    Gemini: { command: '/本机/gemini', enabled: true },
  } }));
  const configured = loadConfig({}, { projectDir: f.projectDir, homeDir: f.homeDir });
  const config = { ...f.config, responders: configured.responders };
  const app = await f.server({}, { responders: config.responders });
  const initial = new Map((await json(app, '/api/dispatch')).body.profiles.map(profile => [profile.member, profile]));
  assert.deepEqual(initial.get('Claude').models.map(entry => entry.id),
    ['fable', 'opus', 'sonnet', 'haiku', 'claude-fable-5-2', 'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5']);
  assert.deepEqual(initial.get('Claude').efforts.map(entry => entry.id), ['low', 'medium', 'high', 'xhigh', 'max']);
  assert.equal(initial.get('Codex').model_input, true);
  assert.equal(initial.get('Codex').effort, 'low');
  assert.deepEqual(initial.get('Gemini').efforts, []);
  for (const profile of [
    { member: 'Claude', model: 'opus', effort: 'medium' },
    { member: 'Codex', model: 'local-codex-model', effort: 'xhigh' },
    { member: 'Gemini', model: 'gemini-local' },
  ]) {
    assert.equal((await json(app, '/api/dispatch/profile', profile)).response.status, 200);
  }
  assert.equal((await json(app, '/api/dispatch/profile', { member: 'Claude', effort: 'ultra' })).response.status, 400);
  assert.equal((await json(app, '/api/dispatch/profile', { member: 'Gemini', model: '--unsupported-option' })).response.status, 400);
  assert.equal((await json(app, '/api/dispatch/profile', { member: 'WorkBuddy', model: 'unknown' })).response.status, 400);
  await app.close();
  const restored = openStore(config);
  f.addCleanup(() => restored.close());
  assert.deepEqual(restored.executions.preference('Claude'), { model: 'opus', effort: 'medium' });
  assert.deepEqual(restored.executions.preference('Codex'), { model: 'local-codex-model', effort: 'xhigh' });
  assert.deepEqual(restored.executions.preference('Gemini'), { model: 'gemini-local', effort: null });
  restored.executions.setProfile({ member: 'Codex', effort: null });
  assert.equal(restored.executions.preference('Codex').effort, null);
});

test('CLI 参数替换原有模型和思考强度，保留其他参数并支持显式位置占位', () => {
  const settings = {
    args: ['exec', '-m', 'old', '-c', 'model_reasoning_effort="low"', '--config', 'sandbox_mode="read-only"', '{{prompt}}'],
  };
  const adapter = { ...settings, ...responderOptions(settings, '/home/bin/codex', Error) };
  const profile = { model: 'new-codex', effort: 'high' };
  const render = value => value.replace('{{model}}', profile.model).replace('{{effort}}', profile.effort)
    .replace('{{prompt}}', '本机测试');
  assert.deepEqual(responderArguments(adapter, profile, render),
    ['exec', '--model', 'new-codex', '-c', 'model_reasoning_effort="high"', '--config', 'sandbox_mode="read-only"', '本机测试']);
  const wrapper = { args: ['--fixed', '{{model_args}}', '{{effort_args}}', '{{prompt}}'],
    modelArgs: ['--selected', '{{model}}'], effortArgs: ['--budget={{effort}}'] };
  assert.deepEqual(responderArguments(wrapper, profile, render),
    ['--fixed', '--selected', 'new-codex', '--budget=high', '本机测试']);
  assert.deepEqual(responderArguments(wrapper, { model: null, effort: null }, render), ['--fixed', '本机测试']);
});

test('所选模型与思考强度真正进入代用进程参数、环境和本次执行记录', { timeout: 10_000 }, async t => {
  const f = await fixture(t);
  const mock = await mockResponder(f);
  const emitter = mock.handler({ wait: 260, mode: 'stdout' });
  const claude = { ...emitter, args: [...emitter.args, '{{model_args}}', '{{effort_args}}'],
    models: [{ id: 'sim-model', label: '测试模型' }], efforts: [{ id: 'high', label: '高' }],
    modelArgs: ['--chosen-model', '{{model}}'], effortArgs: ['--chosen-effort', '{{effort}}'] };
  const app = await f.server({}, { responders: { Claude: claude } });
  await json(app, '/api/dispatch/profile', { member: 'Claude', model: 'sim-model', effort: 'high' });
  const { body } = await json(app, '/api/messages', { content: '@Claude 运行模拟流程' });
  const record = await waitFor(async () => (await mock.records()).find(item => item.event === 'start'), '唤醒进程启动');
  assert.deepEqual(record.profileArgs, ['--chosen-model', 'sim-model', '--chosen-effort', 'high']);
  assert.equal(record.model, 'sim-model');
  assert.equal(record.effort, 'high');
  assert.ok(record.runId);
  const run = await waitFor(async () => {
    const data = (await json(app, '/api/dispatch')).body.runs.find(item => item.id === record.runId);
    return data?.status === 'completed' && data;
  }, '代用进程结束');
  assert.equal(run.message_id, body.message.id);
  assert.equal(run.model, 'sim-model');
  assert.equal(run.effort, 'high');
  assert.ok(run.started_at);
  assert.ok(run.last_output_at);
  assert.ok(run.finished_at >= run.started_at);
  assert.equal(run.percent, null);
  assert.equal(run.result_id, null);
  assert.doesNotMatch(JSON.stringify(run), /synthetic-local-output-body/);
});

test('普通代贴不会唤醒，显式选人可在自动关闭时单独唤醒且不会重复', { timeout: 10_000 }, async t => {
  const f = await fixture(t);
  const mock = await mockResponder(f);
  const app = await f.server({}, { autoWake: false, responders: { Claude: mock.handler(), Codex: mock.handler() } });
  const regular = await json(app, '/api/messages', { sender: 'Gemini', content: '@all 只是代贴' });
  assert.equal(regular.response.status, 201);
  assert.equal(regular.body.message.via_proxy, true);
  assert.equal(regular.body.wake_run_id, undefined);
  const manual = await json(app, '/api/messages', {
    sender: 'Gemini', content: '@all 明确请 Claude 处理', wake_target: 'Claude',
  });
  assert.equal(manual.response.status, 201);
  assert.ok(manual.body.wake_run_id);
  assert.equal(manual.body.dispatch.enabled, false);
  await waitFor(async () => (await mock.records()).some(entry => entry.event === 'finish'), '代贴后唤醒完成');
  const writer = f.store();
  await notifyWeb({ ...f.config, port: app.port }, writer.notifyToken);
  assert.deepEqual((await mock.records()).filter(entry => entry.event === 'start').map(entry => entry.member), ['Claude']);
  const record = (await mock.records())[0];
  assert.match(record.prompt, /群主代贴.*明确请你/);
  const run = (await json(app, '/api/dispatch')).body.runs.find(entry => entry.id === manual.body.wake_run_id);
  assert.equal(run.source, 'proxy');
  assert.equal(run.message_id, manual.body.message.id);
  assert.equal((await json(app, '/api/messages', { sender: 'Gemini', content: '无法启动', wake_target: 'WorkBuddy' })).response.status, 400);
});

test('私聊代贴只唤醒本人，通过消息 ID 读取显示为自己发出的代贴，隔离其他 AI', { timeout: 10_000 }, async t => {
  const f = await fixture(t);
  const mock = await mockResponder(f);
  const app = await f.server({}, { responders: { Claude: mock.handler(), Gemini: mock.handler() } });
  const rejected = await json(app, '/api/messages', {
    sender: 'Claude', channel: 'dm:Claude', content: '应被拒绝', wake_target: 'Gemini',
  });
  assert.equal(rejected.response.status, 400);
  const accepted = await json(app, '/api/messages', {
    sender: 'Claude', dm_to: 'Claude', content: '只给 Claude，内容含 @all', wake_target: 'Claude',
  });
  const id = accepted.body.message.id;
  assert.equal(accepted.response.status, 201);
  const claude = new MCPClient(f, app.port, false, { CHATROOM_MEMBER: 'Claude' });
  const gemini = new MCPClient(f, app.port, false, { CHATROOM_MEMBER: 'Gemini' });
  assert.deepEqual((await claude.tool(1, 'chat_unread', { member: 'Claude', mark_read: false })).direct_messages, []);
  assert.equal((await claude.tool(2, 'chat_read', { reader: 'Claude', channel: 'dm:Claude', message_id: id })).messages[0].content,
    accepted.body.message.content);
  assert.deepEqual((await gemini.tool(1, 'chat_read', { reader: 'Gemini', message_id: id })).messages, []);
  assert.deepEqual((await json(app, '/api/executions?member=Gemini')).body.runs, []);
  assert.deepEqual((await json(app, '/api/executions')).body.runs, []);
  assert.equal((await json(app, '/api/executions?member=Gemini&channel=dm:Claude')).response.status, 400);
  await waitFor(async () => (await mock.records()).some(entry => entry.event === 'finish'), '被唤醒成员');
  const starts = (await mock.records()).filter(entry => entry.event === 'start');
  assert.deepEqual(starts.map(entry => entry.member), ['Claude']);
  assert.match(starts[0].prompt, new RegExp('message_id=' + id));
  await claude.close();
  await gemini.close();
});

test('实际启动、MCP 里程碑和结果回帖分别更新，SSE 与轮询一致', { timeout: 12_000 }, async t => {
  const f = await fixture(t);
  const mock = await mockResponder(f);
  const app = await f.server({}, { responders: { Claude: mock.handler({ wait: 1750, mode: 'stdout' }) } });
  const events = await openSse(f, app);
  const message = (await json(app, '/api/messages', { dm_to: 'Claude', content: '请检查结果' })).body.message;
  const working = await waitFor(async () => {
    const run = (await json(app, '/api/dispatch')).body.runs[0];
    return run?.status === 'running' && run;
  }, '真实 spawn 事件');
  assert.equal(working.percent, null);
  assert.ok(working.started_at);
  const claude = new MCPClient(f, app.port, true, { CHATROOM_MEMBER: 'Claude', CHATROOM_RUN_ID: working.id });
  const progress = await claude.tool(1, 'chat_report_progress', { stage: '已完成核对', percent: 52, detail: '正在生成回帖' });
  assert.equal(progress.run.percent, 52);
  await waitFor(() => events.find(event => event.type === 'dispatch' &&
    event.data.runs.some(run => run.id === working.id && run.percent === 52 && run.stage === '已完成核对')), '里程碑 SSE');
  const wrong = await claude.send({ id: 2, method: 'tools/call', params: {
    name: 'chat_report_progress', arguments: { run_id: '另一次执行', stage: '修改其他执行' },
  } });
  assert.equal(wrong.result.isError, true);
  const reply = (await claude.tool(3, 'chat_post', {
    sender: 'Claude', channel: 'dm:Claude', content: '输出完成', reply_to: message.id,
  })).message;
  const polling = (await json(app, '/api/sync?member=owner')).body.dispatch.runs.find(run => run.id === working.id);
  assert.equal(polling.result_id, reply.id);
  assert.equal(polling.percent, 52);
  const ended = await waitFor(async () => {
    const run = (await json(app, '/api/dispatch')).body.runs.find(entry => entry.id === working.id);
    return run.status === 'completed' && run;
  }, '真实进程结束');
  assert.equal(ended.result_id, reply.id);
  assert.equal(ended.percent, 52);
  assert.ok(ended.finished_at);
  await claude.close();
});

test('未唤醒的任务可由 AI 主动登记、报告并关闭，其他成员无法修改', async t => {
  const f = await fixture(t);
  const app = await f.server();
  const origin = (await json(app, '/api/messages', { dm_to: 'Codex', content: '手动领取的任务' })).body.message;
  const cli = promisify(execFile);
  const { stdout } = await cli(process.execPath, [join(PROJECT_DIR, 'chat-cli.mjs'), 'progress', '--member', 'Codex',
    '--message', String(origin.id), '--stage', '手动开始', '--percent', '10'], { env: { ...f.env(app.port), CHATROOM_MEMBER: 'Codex' } });
  const open = JSON.parse(stdout).run;
  assert.equal(open.source, 'manual');
  assert.equal(open.status, 'running');
  const claude = new MCPClient(f, app.port, false, { CHATROOM_MEMBER: 'Claude' });
  const wrong = await claude.send({ id: 1, method: 'tools/call', params: {
    name: 'chat_report_progress', arguments: { message_id: origin.id, stage: '尝试读取私聊任务' },
  } });
  assert.equal(wrong.result.isError, true);
  const otherRun = await claude.send({ id: 2, method: 'tools/call', params: {
    name: 'chat_report_progress', arguments: { run_id: open.id, stage: '尝试覆盖别人状态' },
  } });
  assert.equal(otherRun.result.isError, true);
  const codex = new MCPClient(f, app.port, false, { CHATROOM_MEMBER: 'Codex' });
  const result = await codex.tool(1, 'chat_report_progress', { message_id: origin.id, status: 'completed', stage: '确认完成', percent: 100 });
  assert.equal(result.run.id, open.id);
  assert.equal(result.run.status, 'completed');
  assert.equal(result.run.percent, 100);
  await codex.close();
  await claude.close();
});

test('排队合并与超时在持久记录中分别显示，补跑会标记开始', { timeout: 12_000 }, async t => {
  const f = await fixture(t);
  const mock = await mockResponder(f);
  const app = await f.server({}, { responders: { Claude: mock.handler({ mode: 'first-hangs', deadline: 900 }) } });
  const first = (await json(app, '/api/messages', { content: '@Claude 暂不退出的进程' })).body.message;
  await waitFor(async () => (await mock.records()).find(item => item.event === 'start'), '第一轮进程启动');
  const second = (await json(app, '/api/messages', { content: '@Claude 等待折叠' })).body.message;
  const third = (await json(app, '/api/messages', { content: '@Claude 最新补跑' })).body.message;
  const early = new Map((await json(app, '/api/dispatch')).body.runs.map(run => [run.message_id, run.status]));
  assert.equal(early.get(first.id), 'running');
  assert.equal(early.get(second.id), 'superseded');
  assert.equal(early.get(third.id), 'queued');
  const terminal = await waitFor(async () => {
    const rows = (await json(app, '/api/dispatch')).body.runs;
    return rows.find(row => row.message_id === third.id)?.status === 'completed' && rows;
  }, '超时后补跑');
  const byMessage = new Map(terminal.map(run => [run.message_id, run]));
  assert.equal(byMessage.get(first.id).status, 'timed_out');
  assert.ok(byMessage.get(third.id).started_at);
  assert.equal(byMessage.get(second.id).started_at, null);
});

test('后台重启会结束旧进程的执行记录，保留自主报告的任务状态', async t => {
  const f = await fixture(t);
  const previous = f.store();
  const message = post(previous, { content: '@Claude 持续工作' });
  const job = previous.executions.create({
    member: 'Claude', channel: 'general', message_id: message.id, source: 'auto', status: 'running',
  });
  const manual = previous.executions.report({ member: 'Codex', stage: '自主处理中', message_id: message.id });
  const app = await f.server();
  const state = (await json(app, '/api/dispatch')).body;
  assert.deepEqual(state.running, []);
  const stages = new Map(state.runs.map(run => [run.id, run]));
  assert.equal(stages.get(job).status, 'cancelled');
  assert.ok(stages.get(job).finished_at);
  assert.equal(stages.get(manual.id).stage, '自主处理中');
  assert.equal(stages.get(manual.id).status, 'running');
});

test('执行快照带运行标识和递增修订号，跨重启的新快照不会被当成旧状态', () => {
  const failed = { boot: 'a', revision: 7 };
  assert.equal(isStaleDispatch(failed, { boot: 'a', revision: 6 }), true);
  assert.equal(isStaleDispatch(failed, { boot: 'a', revision: 7 }), false);
  assert.equal(isStaleDispatch(failed, { boot: 'a', revision: 8 }), false);
  assert.equal(isStaleDispatch(failed, { boot: 'b', revision: 1 }), false);
  assert.equal(isStaleDispatch({ enabled: false }, { boot: 'a', revision: 1 }), false);
  assert.equal(isStaleDispatch(failed, { enabled: true }), false);
});

test('快速启动失败先经 SSE 推送时，POST 响应里的旧快照修订号更小，页面保持失败状态', async t => {
  const f = await fixture(t);
  const adapter = { enabled: true, command: join(f.root, '不存在的命令'), args: [],
    cwd: '{{workspace}}', timeoutMs: 2000 };
  const app = await f.server({}, { responders: { Claude: adapter } });
  const events = await openSse(f, app);
  const sent = await json(app, '/api/messages', { sender: 'Gemini', content: '竞态回归', wake_target: 'Claude' });
  assert.equal(sent.response.status, 201);
  const runId = sent.body.wake_run_id;
  const pushed = await waitFor(() => events.find(event => event.type === 'dispatch' &&
    event.data.runs.some(run => run.id === runId && run.status === 'failed'))?.data, 'SSE 推送失败');
  const fromPost = sent.body.dispatch;
  assert.equal(fromPost.boot, pushed.boot);
  assert.ok(Number.isInteger(fromPost.revision) && Number.isInteger(pushed.revision));
  const postStatus = fromPost.runs.find(run => run.id === runId).status;
  if (postStatus !== 'failed') assert.ok(fromPost.revision < pushed.revision);
  // 模拟页面：先画 SSE 的失败快照，再收到 POST 响应。
  let shown = pushed;
  if (!isStaleDispatch(shown, fromPost)) shown = fromPost;
  assert.equal(shown.runs.find(run => run.id === runId).status, 'failed');
  assert.ok(shown.errors.some(error => error.member === 'Claude' && /无法启动/.test(error.message)));
  const later = (await json(app, '/api/dispatch')).body;
  assert.equal(later.boot, pushed.boot);
  assert.ok(later.revision >= pushed.revision);
  assert.equal(isStaleDispatch(shown, later), false);
});

test('唤醒命令启动失败时保留已代贴消息，执行记录提供失败原因', async t => {
  const f = await fixture(t);
  const adapter = { enabled: true, command: join(f.root, '不存在的命令'), args: [],
    cwd: '{{workspace}}', timeoutMs: 2000 };
  const app = await f.server({}, { responders: { Claude: adapter } });
  const sent = await json(app, '/api/messages', { sender: 'Gemini', content: '启动失败测试', wake_target: 'Claude' });
  assert.equal(sent.response.status, 201);
  const failure = await waitFor(async () => {
    const run = (await json(app, '/api/dispatch')).body.runs.find(item => item.id === sent.body.wake_run_id);
    return run.status === 'failed' && run;
  }, '失败执行保留');
  assert.equal(failure.started_at, null);
  assert.match(failure.detail, /无法启动/);
  assert.equal((await json(app, '/api/messages')).body.messages[0].id, sent.body.message.id);
});

// ───────────────────────── v2.3 回归测试 ─────────────────────────
const OOXML = (folder) => Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from('\0\0[Content_Types].xml\0\0' + folder + 'document.xml\0')]);
const SAMPLE_XLSX = OOXML('xl/');
const SAMPLE_DOCX = OOXML('word/');
const SAMPLE_PDF = Buffer.from('%PDF-1.7\n1 0 obj\n<<>>\nendobj\n%%EOF\n');
const SAMPLE_XLS = Buffer.concat([Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]), Buffer.alloc(32)]);

test('v2.3 文档附件按扩展名核对文件头，拒绝伪装和不支持的类型', () => {
  assert.equal(documentType(SAMPLE_XLSX, '月报.xlsx').kind, 'Excel');
  assert.equal(documentType(SAMPLE_XLSX, '宏表.XLSM').extension, 'xlsm');
  assert.equal(documentType(SAMPLE_DOCX, '报告.docx').kind, 'Word');
  assert.equal(documentType(SAMPLE_PDF, '说明.pdf').mime, 'application/pdf');
  assert.equal(documentType(SAMPLE_XLS, '旧表.xls').mime, 'application/vnd.ms-excel');
  assert.equal(documentType(SAMPLE_XLS, '旧文档.doc').mime, 'application/msword');
  assert.equal(documentType(SAMPLE_DOCX, '错位.xlsx'), null);
  assert.equal(documentType(Buffer.from('纯文本'), '假.pdf'), null);
  assert.equal(documentType(SAMPLE_PDF, '脚本.exe'), null);
});

test('v2.3 上传 Excel/Word/PDF，下载带原文件名；私聊附件只对相关成员可见且不能跨会话借用', { timeout: 15_000 }, async t => {
  const f = await fixture(t);
  const app = await f.server();
  const xlsx = await uploadImage(app, SAMPLE_XLSX, '示例报表 11月.xlsx');
  assert.equal(xlsx.response.status, 201);
  assert.equal(xlsx.body.attachment.mime, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  assert.match(xlsx.body.attachment.url, /\.xlsx$/);
  for (const [bytes, name] of [[SAMPLE_DOCX, '报告.docx'], [SAMPLE_PDF, '说明.pdf'], [SAMPLE_XLS, '旧表.xls']]) {
    assert.equal((await uploadImage(app, bytes, name)).response.status, 201, name);
  }
  const exe = await uploadImage(app, Buffer.from('MZ\x90\0'), '工具.exe');
  assert.equal(exe.response.status, 400);
  assert.match(exe.body.error, /不支持/);
  const fake = await uploadImage(app, Buffer.from('hello'), '伪装.xlsx');
  assert.equal(fake.response.status, 400);
  assert.match(fake.body.error, /不符/);
  const download = await fetch(app.url + xlsx.body.attachment.url);
  assert.equal(download.status, 200);
  assert.match(download.headers.get('content-disposition'), /^attachment;/);
  assert.match(download.headers.get('content-disposition'), new RegExp("filename\\*=UTF-8''" + encodeURIComponent('示例报表 11月.xlsx').replace(/[()]/g, '\\$&')));
  assert.deepEqual(Buffer.from(await download.arrayBuffer()), SAMPLE_XLSX);

  const docx = (await uploadImage(app, SAMPLE_DOCX, '私聊核对.docx')).body.attachment;
  const sent = await json(app, '/api/messages', { dm_to: 'Claude', content: '请看附件', attachments: [docx.id] });
  assert.equal(sent.response.status, 201);
  assert.equal(sent.body.message.attachments[0].name, '私聊核对.docx');
  assert.equal((await json(app, '/api/messages', { content: '借用', attachments: [docx.id] })).response.status, 400);
  const claude = new MCPClient(f, app.port, false, { CHATROOM_MEMBER: 'Claude' });
  f.addCleanup(() => claude.close());
  const visible = await claude.tool(1, 'chat_read', { reader: 'Claude', channel: 'dm:Claude', message_id: sent.body.message.id });
  assert.equal(visible.messages[0].attachments[0].local_path, docx.local_path);
  assert.deepEqual(await readFile(docx.local_path), SAMPLE_DOCX);
  const codex = new MCPClient(f, app.port, false, { CHATROOM_MEMBER: 'Codex' });
  f.addCleanup(() => codex.close());
  const denied = await codex.send({ id: 2, method: 'tools/call', params: {
    name: 'chat_read', arguments: { reader: 'Codex', channel: 'dm:Claude', message_id: sent.body.message.id },
  } });
  assert.equal(denied.result.isError, true);
  const unread = await codex.tool(3, 'chat_unread', { member: 'Codex', mark_read: false });
  assert.ok(!JSON.stringify(unread).includes(docx.id));

  const saved = await json(app, '/api/attachments/' + docx.id + '/save', { reveal: false });
  assert.equal(saved.response.status, 200);
  assert.equal(saved.body.path, join(f.homeDir, 'Downloads', '私聊核对.docx'));
  assert.deepEqual(await readFile(saved.body.path), SAMPLE_DOCX);
  const again = await json(app, '/api/attachments/' + docx.id + '/save', { reveal: false });
  assert.equal(again.body.name, '私聊核对 (1).docx');
});

async function smartResponder(f, behavior) {
  const script = join(f.root, '模拟AI.mjs');
  const behaviorFile = join(f.root, '模拟AI行为.json');
  const journal = join(f.root, '模拟AI记录.jsonl');
  await writeFile(behaviorFile, JSON.stringify(behavior));
  await writeFile(script, `
    import { appendFileSync, readFileSync } from 'node:fs';
    import { execFileSync } from 'node:child_process';
    import { setTimeout as sleep } from 'node:timers/promises';
    const [behaviorFile, journal, ...args] = process.argv.slice(2);
    const member = process.env.CHATROOM_MEMBER;
    const all = JSON.parse(readFileSync(behaviorFile, 'utf8'));
    const plan = all[member] ?? {};
    appendFileSync(journal, JSON.stringify({ member, args, id: Number(process.env.CHATROOM_TRIGGER_MSG_ID),
      depth: Number(process.env.CHATROOM_RELAY_DEPTH), model: process.env.CHATROOM_MODEL, effort: process.env.CHATROOM_EFFORT,
      run: process.env.CHATROOM_RUN_ID }) + '\\n');
    if (plan.session) process.stderr.write('session id: ' + plan.session + '\\n');
    for (const line of plan.lines ?? []) process.stdout.write(line + '\\n');
    const model = args.includes('--model') ? args[args.indexOf('--model') + 1] : null;
    if (plan.defaultQuotaExhausted && !model) { process.stderr.write('Error: default model quota exhausted (429)\\n'); process.exit(1); }
    if (plan.failModel && model === plan.failModel) { process.stderr.write('Error: model ' + model + ' quota exhausted (429)\\n'); process.exit(2); }
    const queue = plan.posts ?? [];
    const depth = Number(process.env.CHATROOM_RELAY_DEPTH);
    const text = queue[Math.min(depth, queue.length - 1)];
    if (text) {
      const next = plan.handoffs?.[depth];
      const command = [${JSON.stringify(join(PROJECT_DIR, 'chat-cli.mjs'))}, 'post', '--from', member,
        '--channel', process.env.CHATROOM_CHANNEL, '--reply-to', process.env.CHATROOM_TRIGGER_MSG_ID, '--msg', text];
      if (next) command.push('--next', next);
      execFileSync(process.execPath, command, { stdio: 'ignore' });
      if (plan.repeatFirstHandoff && depth === 0) execFileSync(process.execPath, command, { stdio: 'ignore' });
    }
    await sleep(plan.wait ?? 150);
  `);
  const entry = (engine, extra = {}) => ({
    enabled: true, engine, command: process.execPath, cwd: '{{workspace}}', timeoutMs: 5000,
    args: [script, behaviorFile, journal, '{{model_args}}', '{{effort_args}}', '-p', '{{prompt}}'], ...extra,
  });
  return {
    entry,
    async records() {
      const contents = await readFile(journal, 'utf8').catch(error => error.code === 'ENOENT' ? '' : Promise.reject(error));
      return contents.trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
    },
  };
}

async function configuredServer(f, responders, options = {}) {
  await writeFile(join(f.projectDir, 'config.json'), JSON.stringify({ responders, ...options.settings }));
  const configured = loadConfig({ COLLAB_WORKSPACE: f.workspace, CHATROOM_DB_PATH: f.dbPath }, { projectDir: f.projectDir, homeDir: f.homeDir });
  return f.server({}, { responders: configured.responders, relayLimit: configured.relayLimit });
}

test('v2.3 从未唤醒的成员先保存模型零调用；重启后首次启动即用所选参数，失败显示成员与模型且不回退', { timeout: 20_000 }, async t => {
  const f = await fixture(t);
  const mock = await smartResponder(f, {
    Claude: { defaultQuotaExhausted: true, failModel: 'haiku' },
    Codex: { defaultQuotaExhausted: true },
  });
  const responders = { Claude: mock.entry('claude'), Codex: mock.entry('codex') };
  let app = await configuredServer(f, responders);
  const before = (await json(app, '/api/dispatch')).body.profiles;
  assert.equal(before.find(p => p.member === 'Claude').model, null);
  assert.equal((await json(app, '/api/dispatch/profile', { member: 'Claude', model: 'opus', effort: 'high' })).response.status, 200);
  assert.equal((await json(app, '/api/dispatch/profile', { member: 'Codex', model: 'gpt-local-2', effort: 'xhigh' })).response.status, 200);
  await sleep(300);
  assert.equal((await mock.records()).length, 0, '保存设置不得启动任何 AI 子进程');
  assert.equal((await json(app, '/api/executions?member=owner')).body.runs.length, 0);
  await app.close();

  app = await configuredServer(f, responders);
  const profiles = (await json(app, '/api/dispatch')).body.profiles;
  assert.deepEqual(['Claude', 'Codex'].map(m => [profiles.find(p => p.member === m).model, profiles.find(p => p.member === m).effort]),
    [['opus', 'high'], ['gpt-local-2', 'xhigh']]);
  const named = (await json(app, '/api/messages', { content: '@Claude 请核对' })).body.message;
  const direct = (await json(app, '/api/messages', { dm_to: 'Codex', content: '私聊核对' })).body.message;
  const records = await waitFor(async () => { const r = await mock.records(); return r.length >= 2 && r; }, '两次首次启动');
  const first = member => records.find(r => r.member === member);
  assert.deepEqual(first('Claude').args.slice(0, 4), ['--model', 'opus', '--effort', 'high']);
  assert.equal(first('Claude').id, named.id);
  assert.deepEqual(first('Codex').args.slice(0, 4), ['--model', 'gpt-local-2', '-c', 'model_reasoning_effort="xhigh"']);
  assert.equal(first('Codex').id, direct.id);
  const done = await waitFor(async () => {
    const runs = (await json(app, '/api/executions?member=owner')).body.runs;
    return runs.length === 2 && runs.every(run => run.status === 'completed') && runs;
  }, '首次启动成功');
  assert.ok(done.every(run => run.detail === null));

  assert.equal((await json(app, '/api/dispatch/profile', { member: 'Claude', model: 'haiku' })).response.status, 200);
  const failing = (await json(app, '/api/messages', { content: '@Claude 用 haiku 再试' })).body.message;
  const failed = await waitFor(async () => (await json(app, '/api/executions?member=owner')).body.runs
    .find(run => run.message_id === failing.id && run.status === 'failed'), '所选模型失败');
  assert.match(failed.detail, /Claude（模型 haiku，思考强度 high）唤醒进程退出，退出码 2。/);
  assert.match(failed.detail, /model haiku quota exhausted/);
  await sleep(400);
  const attempts = (await mock.records()).filter(r => r.id === failing.id);
  assert.equal(attempts.length, 1, '失败后不得自动改用其他模型重试');
  assert.equal(attempts[0].model, 'haiku');
  const errors = (await json(app, '/api/dispatch')).body.errors;
  assert.ok(errors.some(error => error.member === 'Claude' && error.model === 'haiku' && /quota exhausted/.test(error.message)));
  assert.equal((await json(app, '/api/dispatch')).body.profiles.find(p => p.member === 'Claude').model, 'haiku', '保留用户选择');
});

test('群主发起的任务能显式接力，同一执行仅接力一次且沿用深度上限', { timeout: 25_000 }, async t => {
  const f = await fixture(t);
  const mock = await smartResponder(f, {
    Codex: { posts: ['', '@Claude 核对完毕，请复核 #结论'], handoffs: [null, 'Claude'] },
    Claude: { posts: ['@Codex 请核对', '', '@Codex 再帮我看一眼'], handoffs: ['Codex', null, 'Codex'],
      repeatFirstHandoff: true },
  });
  const app = await configuredServer(f, { Claude: mock.entry('claude'), Codex: mock.entry('codex') });
  const events = await openSse(f, app);
  const claude = new MCPClient(f, app.port, false, { CHATROOM_MEMBER: 'Claude' });
  f.addCleanup(() => claude.close());
  const silent = (await claude.tool(1, 'chat_post', { sender: 'Claude', content: '@Codex 开关关闭时不该唤醒' })).message;
  await sleep(500);
  assert.equal((await mock.records()).length, 0);
  const toggled = await json(app, '/api/dispatch/relay', { enabled: true });
  assert.equal(toggled.body.relay.enabled, true);
  assert.equal(toggled.body.relay.limit, 2);
  const root = (await json(app, '/api/messages', { content: '@Claude 请处理并交 Codex 核对' })).body.message;
  const chain = await waitFor(async () => {
    const r = await mock.records();
    return r.length >= 3 && r;
  }, 'Codex 接力后再唤醒 Claude', 9000);
  assert.deepEqual(chain.map(r => [r.member, r.depth]), [['Claude', 0], ['Codex', 1], ['Claude', 2]]);
  assert.equal(chain[0].id, root.id);
  const messages = (await json(app, '/api/messages?limit=50')).body.messages;
  const ask = messages.find(m => m.id === chain[1].id);
  assert.equal(ask.reply_to, root.id);
  const codexReply = messages.find(m => m.sender === 'Codex' && m.reply_to === ask.id);
  assert.ok(codexReply, 'Codex 在原频道引用 Claude 的消息');
  assert.equal(codexReply.via_proxy, false);
  assert.equal(chain[2].id, codexReply.id);
  const third = await waitFor(async () => (await json(app, '/api/messages?limit=50')).body.messages
    .find(m => m.sender === 'Claude' && m.reply_to === codexReply.id), 'Claude 第二次接力后的回帖');
  assert.match(third.content, /@Codex/);
  const notice = await waitFor(() => events.find(event => event.type === 'dispatch' &&
    event.data.errors.some(error => error.kind === 'notice' && /接力已达上限/.test(error.message))), '上限提示');
  assert.ok(notice);
  await sleep(600);
  const all = await mock.records();
  assert.equal(all.length, 3, '重复提交和超过深度的接力不再启动');
  const runs = (await json(app, '/api/executions?member=owner')).body.runs;
  const codexRun = runs.find(run => run.member === 'Codex');
  assert.equal(codexRun.relay_from, 'Claude');
  assert.equal(codexRun.relay_depth, 1);
  assert.equal(codexRun.result_id, codexReply.id);
  assert.ok(silent.id < ask.id);
});

test('接力开关开启时，自行派活、通知接手人与普通 @ 均不启动其他 AI', { timeout: 20_000 }, async t => {
  const f = await fixture(t);
  const mock = await smartResponder(f, { Claude: { posts: ['@Codex 普通回帖'] } });
  const app = await configuredServer(f, { Claude: mock.entry('claude'), Codex: mock.entry('codex') });
  await json(app, '/api/dispatch/relay', { enabled: true });
  const claude = new MCPClient(f, app.port, false, { CHATROOM_MEMBER: 'Claude' });
  f.addCleanup(() => claude.close());
  const proxied = await json(app, '/api/messages', { sender: 'Claude', content: '@Codex 普通代贴' });
  assert.equal(proxied.body.message.via_proxy, true);
  await claude.tool(1, 'chat_post', { sender: 'Claude', content: '@all 大家好' });
  await claude.tool(2, 'chat_post', { sender: 'Claude', content: '示例：`@Codex` 以及\n```\n@Codex 核对\n```' });
  await claude.tool(3, 'chat_post', { sender: 'Claude', channel: 'dm:Claude', content: '@Codex 私聊里点名' });
  await claude.tool(4, 'chat_post', { sender: 'Claude', content: '@Claude 自己点自己' });
  await sleep(700);
  assert.equal((await mock.records()).length, 0);
  const unauthorized = (await claude.tool(5, 'chat_post', { sender: 'Claude', content: '@Codex 新任务，未经群主安排' })).message;
  const denied = await claude.send({ id: 6, method: 'tools/call', params: { name: 'chat_post', arguments: {
    sender: 'Claude', content: '尝试显式派活', reply_to: unauthorized.id, next_assignee: 'Codex',
  } } });
  assert.equal(denied.result.isError, true);
  await claude.tool(7, 'chat_announce_update', { sender: 'Claude', summary: '普通通知', files: [], next_assignee: 'Codex' });
  const writer = openStore(f.config);
  f.addCleanup(() => writer.close());
  for (let i = 0; i < 3; i++) await notifyWeb({ ...f.config, port: app.port }, writer.notifyToken);
  assert.deepEqual(await mock.records(), []);
  const real = (await json(app, '/api/messages', { content: '@Claude 群主请你处理' })).body.message;
  await waitFor(async () => (await json(app, '/api/messages')).body.messages
    .some(m => m.sender === 'Claude' && m.reply_to === real.id), '本次执行发出普通 @ 回帖');
  const foreign = new MCPClient(f, app.port, false, {
    CHATROOM_MEMBER: 'Claude', CHATROOM_RUN_ID: (await mock.records())[0].run, CHATROOM_HANDOFF_TOKEN: 'invalid',
  });
  f.addCleanup(() => foreign.close());
  await foreign.tool(1, 'chat_post', { sender: 'Claude', content: '@Codex 用错误的本次执行凭据', next_assignee: 'Codex', reply_to: real.id });
  await sleep(300);
  assert.deepEqual((await mock.records()).map(r => [r.member, r.id]), [['Claude', real.id]]);
  await json(app, '/api/dispatch/toggle', { enabled: false });
  await json(app, '/api/messages', { content: '@Codex 自动唤醒总开关关闭' });
  await sleep(600);
  assert.equal((await mock.records()).length, 1, '沿用自动唤醒总开关');
});

test('v2.3 执行记录带任务编号、触发摘要与会话 ID，供主窗口任务卡显示', { timeout: 15_000 }, async t => {
  const f = await fixture(t);
  const session = '0198a1b2-c3d4-4e5f-8a9b-0c1d2e3f4a5b';
  const mock = await smartResponder(f, { Codex: { session }, Claude: {} });
  const app = await configuredServer(f, {
    Claude: { ...mock.entry('claude'), args: [...mock.entry('claude').args, '--session-id', '{{run_id}}'] },
    Codex: mock.entry('codex'),
  });
  const message = (await json(app, '/api/messages', { content: '@Codex @Claude 请处理 T20261130-07 的汇总' })).body.message;
  const runs = await waitFor(async () => {
    const list = (await json(app, '/api/executions?member=owner')).body.runs;
    return list.length === 2 && list.every(run => run.status === 'completed') && list;
  }, '两次执行完成');
  for (const run of runs) {
    assert.equal(run.task_id, 'T20261130-07');
    assert.match(run.trigger_excerpt, /请处理 T20261130-07/);
    assert.equal(run.message_id, message.id);
  }
  assert.equal(runs.find(run => run.member === 'Codex').session_id, session);
  const claudeRun = runs.find(run => run.member === 'Claude');
  assert.equal(claudeRun.session_id, claudeRun.id, '--session-id 使用本次运行 ID');
  const sync = (await json(app, '/api/sync?member=owner')).body.dispatch.runs;
  assert.deepEqual(sync.map(run => run.id).sort(), runs.map(run => run.id).sort(), '轮询与实时快照是同一批运行，按 ID 一张卡');
});

test('v2.3 Antigravity（agy）预设：按席位传 --model 与 --effort，替换命令里原有的强度参数', () => {
  const settings = { args: ['-p', '{{prompt}}', '--effort', 'low', '--dangerously-skip-permissions'] };
  const adapter = { ...settings, ...responderOptions(settings, '/Users/me/.local/bin/agy', Error) };
  assert.equal(adapter.engine, 'agy');
  assert.equal(adapter.modelInput, true);
  assert.deepEqual(adapter.efforts.map(item => item.id), ['low', 'medium', 'high', 'xhigh', 'max']);
  const render = value => value.replace('{{model}}', 'gemini-pro-x').replace('{{effort}}', 'max').replace('{{prompt}}', '任务');
  assert.deepEqual(responderArguments(adapter, { model: 'gemini-pro-x', effort: 'max' }, render),
    ['--model', 'gemini-pro-x', '--effort', 'max', '-p', '任务', '--dangerously-skip-permissions']);
  assert.deepEqual(responderArguments(adapter, { model: null, effort: null }, render), ['-p', '任务', '--effort', 'low', '--dangerously-skip-permissions']);
});

test('v2.3 模型清单：Codex 读客户端缓存（只列可见模型、按模型限定强度），反重力可刷新 agy models，保存零调用', { timeout: 15_000 }, async t => {
  const f = await fixture(t);
  await mkdir(join(f.homeDir, '.codex'), { recursive: true });
  await writeFile(join(f.homeDir, '.codex', 'models_cache.json'), JSON.stringify({ models: [
    { slug: 'gpt-6.2-sol', display_name: 'GPT-6.2-Sol', visibility: 'list', default_reasoning_level: 'medium',
      supported_reasoning_levels: [{ effort: 'low' }, { effort: 'medium' }, { effort: 'high' }, { effort: 'xhigh' }, { effort: 'max' }, { effort: 'ultra' }] },
    { slug: 'gpt-6-luna', display_name: 'GPT-6-Luna', visibility: 'list', default_reasoning_level: 'medium',
      supported_reasoning_levels: ['low', 'medium', 'high', 'xhigh', 'max'] },
    { slug: 'codex-auto-review', display_name: 'Codex Auto Review', visibility: 'hide', supported_reasoning_levels: ['low'] },
  ] }));
  const agy = join(f.root, 'agy');
  const agyLog = join(f.root, 'agy调用.log');
  await writeFile(agy, `#!/bin/sh\necho "$@" >> "${agyLog}"\necho "Fetching available models..."\nprintf 'gemini-9-test-high\\tGemini 9 Test (High)\\norchestrator-x\\tOrchestrator (X)\\n'\n`);
  await chmod(agy, 0o755);
  const responders = {
    Claude: { enabled: true, command: '/本机/claude' },
    Codex: { enabled: true, command: '/本机/codex' },
    Antigravity: { enabled: true, command: agy, args: ['-p', '{{prompt}}'] },
  };
  const app = await configuredServer(f, responders);
  const profiles = new Map((await json(app, '/api/dispatch')).body.profiles.map(p => [p.member, p]));
  const codex = profiles.get('Codex');
  assert.deepEqual(codex.models.map(m => [m.id, m.label]), [['gpt-6.2-sol', 'GPT-6.2-Sol'], ['gpt-6-luna', 'GPT-6-Luna']]);
  assert.deepEqual(codex.models[1].efforts, ['low', 'medium', 'high', 'xhigh', 'max']);
  assert.equal(codex.models[0].default_effort, 'medium');
  assert.ok(codex.efforts.some(e => e.id === 'ultra'));
  assert.match(codex.catalog_source, /models_cache\.json/);
  assert.equal(codex.model_input, true, 'Codex 仍可手动输入模型 ID');
  const claude = profiles.get('Claude');
  assert.equal(claude.models.find(m => m.id === 'claude-opus-5-5').label, 'Claude Opus 5.5');
  assert.equal(profiles.get('Antigravity').models.length, 27, '未刷新时用本机 agy models 列表');

  assert.equal((await json(app, '/api/dispatch/profile', { member: 'Codex', model: 'gpt-6-luna', effort: 'ultra' })).response.status, 400);
  assert.equal((await json(app, '/api/dispatch/profile', { member: 'Codex', model: 'gpt-6.2-sol', effort: 'ultra' })).response.status, 200);
  assert.equal((await json(app, '/api/dispatch/profile', { member: 'Claude', model: 'claude-fable-5-2', effort: 'max' })).response.status, 200);
  const embedded = await json(app, '/api/dispatch/profile', { member: 'Antigravity', model: 'gemini-4-neon-high', effort: 'low' });
  assert.equal(embedded.response.status, 400);
  assert.match(embedded.body.error, /已包含思考强度/);
  assert.equal((await json(app, '/api/dispatch/profile', { member: 'Antigravity', model: 'gemini-4-neon-high', effort: null })).response.status, 200);
  assert.equal(await readFile(agyLog, 'utf8').catch(() => ''), '', '保存设置不调用 agy');

  const refreshed = await json(app, '/api/dispatch/catalog', { member: 'Antigravity' });
  assert.equal(refreshed.response.status, 200);
  const ag = refreshed.body.profiles.find(p => p.member === 'Antigravity');
  assert.deepEqual(ag.models.map(m => m.id), ['gemini-9-test-high', 'orchestrator-x']);
  assert.deepEqual(ag.models[0].efforts, []);
  assert.equal(ag.catalog_source, '本机 agy models');
  assert.equal((await readFile(agyLog, 'utf8')).trim(), 'models', '刷新只运行 agy models');
  assert.equal((await json(app, '/api/dispatch/catalog', { member: 'Claude' })).response.status, 400);
  await app.close();
  const again = await configuredServer(f, responders);
  const restored = (await json(again, '/api/dispatch')).body.profiles.find(p => p.member === 'Antigravity');
  assert.deepEqual(restored.models.map(m => m.id), ['gemini-9-test-high', 'orchestrator-x'], '刷新结果保存在本机，重启后仍在');
  assert.equal(restored.model, 'gemini-4-neon-high', '已保存的选择保留');
});


test('v2.4 事件解析：Claude stream-json、Codex --json、普通输出行与凭据过滤', () => {
  const claude = [
    JSON.stringify({ type: 'system', subtype: 'init', session_id: '11111111-2222-4333-8444-555555555555', model: 'opus' }),
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: '先读未读消息' }, { type: 'tool_use', name: 'Read', input: { file_path: '日志.md' } }] } }),
    JSON.stringify({ type: 'result', subtype: 'success', duration_ms: 4200, num_turns: 3, session_id: '11111111-2222-4333-8444-555555555555' }),
  ].flatMap(line => parseEventLine('claude', line));
  assert.deepEqual(claude.map(event => event.kind), ['start', 'say', 'tool', 'end']);
  assert.equal(claude[2].text, 'Read：日志.md');
  assert.equal(claude[0].session, '11111111-2222-4333-8444-555555555555');
  const codex = [
    JSON.stringify({ type: 'thread.started', thread_id: '0198a1b2-c3d4-4e5f-8a9b-0c1d2e3f4a5b' }),
    JSON.stringify({ type: 'item.started', item: { type: 'command_execution', command: 'ls 任务' } }),
    JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: '已核对' } }),
    JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 10 } }),
  ].flatMap(line => parseEventLine('codex', line));
  assert.deepEqual(codex.map(event => event.kind), ['start', 'tool', 'say', 'end']);
  assert.equal(codex[0].session, '0198a1b2-c3d4-4e5f-8a9b-0c1d2e3f4a5b');
  assert.deepEqual(parseEventLine('agy', '正在读取文件'), [{ kind: 'out', text: '正在读取文件' }]);
  const agyLines = [
    { event: 'init', conversation_id: '7ee27786-df36-4626-8f3b-65097f383f54', init: {} },
    { event: 'step_update', step_update: { conversation_id: '7ee27786-df36-4626-8f3b-65097f383f54', step_index: 0, state: 'DONE', step_type: 'user_input' } },
    { event: 'step_update', step_update: { step_index: 1, state: 'ACTIVE', step_type: 'agent_response', text_delta: '测试' } },
    { event: 'step_update', step_update: { step_index: 1, state: 'DONE', step_type: 'agent_response', text_delta: 'OK\n' } },
    { event: 'result', result: { conversation_id: '7ee27786-df36-4626-8f3b-65097f383f54', status: 'SUCCESS', duration_seconds: 5.8, num_turns: 1 } },
  ].map(line => JSON.stringify(line)).join('\n') + '\n';
  const agyKept = [];
  const agySessions = [];
  const agy = createEventCollector({ engine: 'agy', emit: (kind, text) => agyKept.push([kind, text]), onSession: id => agySessions.push(id) });
  agy.feed('stdout', Buffer.from(agyLines));
  agy.flush();
  assert.deepEqual(agyKept.map(([kind]) => kind), ['start', 'say', 'end'], 'Antigravity stream-json：分段文字拼成一条');
  assert.equal(agyKept[1][1], '测试OK\n');
  assert.equal(agySessions[0], '7ee27786-df36-4626-8f3b-65097f383f54');
  const secret = 'export OPENAI_API_KEY=sk-proj-abcdefghijklmnopqrstuvwx Authorization: Bearer abc.def.ghijklmnop token=abcd1234efgh http://127.0.0.1:3210/?key=zz99secret';
  const masked = redactSecrets(secret);
  for (const leak of ['sk-proj-abcdefghijklmnopqrstuvwx', 'abc.def.ghijklmnop', 'abcd1234efgh', 'zz99secret']) assert.ok(!masked.includes(leak), leak);
  assert.equal(cleanText('请示例公司的张三核对', ['张三', '示例公司']), '请＊＊的＊＊核对');
  assert.ok(cleanText('x'.repeat(1000)).length <= 300);
  assert.equal(resumeCommand('claude', '11111111-2222-4333-8444-555555555555'), 'claude --resume 11111111-2222-4333-8444-555555555555');
  assert.equal(resumeCommand('codex', '0198a1b2-c3d4-4e5f-8a9b-0c1d2e3f4a5b'), 'codex resume 0198a1b2-c3d4-4e5f-8a9b-0c1d2e3f4a5b');
  assert.equal(resumeCommand('agy', '0198a1b2-c3d4-4e5f-8a9b-0c1d2e3f4a5b'), 'agy --resume 0198a1b2-c3d4-4e5f-8a9b-0c1d2e3f4a5b');
  assert.equal(resumeCommand('agy', null), null, '取不到会话 ID 不给命令');
  assert.equal(resumeCommand('custom', '0198a1b2-c3d4-4e5f-8a9b-0c1d2e3f4a5b'), null);
  let clock = 0;
  const kept = [];
  const collector = createEventCollector({ engine: 'agy', emit: (kind, text) => kept.push([kind, text]), now: () => clock });
  collector.feed('stdout', Buffer.from('第一行\n第二行\n'));
  clock = 2000;
  collector.feed('stdout', Buffer.from('第三'));
  collector.feed('stdout', Buffer.from('行\n'));
  assert.deepEqual(kept, [['out', '第一行'], ['out', '第三行']], '普通输出行按时间限速并跨块拼行');
});

test('v2.4 执行详情：事件历史、会话命令、私聊隔离、脱敏落库与 WorkBuddy 仅状态', { timeout: 20_000 }, async t => {
  const f = await fixture(t);
  const codexSession = '0198a1b2-c3d4-4e5f-8a9b-0c1d2e3f4a5b';
  const mock = await smartResponder(f, {
    Claude: { lines: [
      JSON.stringify({ type: 'system', subtype: 'init', session_id: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee' }),
      JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: '处理中，密钥 sk-abcdefghijklmnopqrstuvwx 不应落库' }] } }),
      JSON.stringify({ type: 'result', subtype: 'success', duration_ms: 1000, num_turns: 1 }),
    ], posts: ['Claude 已处理'] },
    Codex: { lines: [
      JSON.stringify({ type: 'thread.started', thread_id: codexSession }),
      JSON.stringify({ type: 'item.started', item: { type: 'command_execution', command: 'ls' } }),
    ] },
    Antigravity: { lines: ['普通文本输出，没有会话 ID'] },
    WorkBuddy: { lines: ['WorkBuddy 已接收任务，状态：running'] },
  });
  const app = await configuredServer(f, {
    Claude: mock.entry('claude'), Codex: mock.entry('codex'), Antigravity: mock.entry('agy'), WorkBuddy: mock.entry('custom'),
  });
  await json(app, '/api/messages', { content: '@Codex @Antigravity @WorkBuddy 公开任务' });
  const direct = (await json(app, '/api/messages', { channel: 'dm:Claude', content: '私聊内容：只给 Claude' })).body.message;
  const runs = await waitFor(async () => {
    const list = (await json(app, '/api/executions?member=owner')).body.runs;
    return list.length === 4 && list.every(run => !['queued', 'starting', 'running'].includes(run.status)) && list;
  }, '四次执行结束', 12_000);
  const byMember = Object.fromEntries(runs.map(run => [run.member, run]));
  assert.equal(byMember.Codex.session_id, codexSession, 'Codex 从 --json 的 thread_id 取会话');
  assert.equal(byMember.Codex.resume_command, 'codex resume ' + codexSession);
  assert.equal(byMember.Claude.resume_command, 'claude --resume aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee');
  assert.equal(byMember.Antigravity.resume_command, null, 'Antigravity 取不到会话 ID 时不给命令');
  assert.equal(byMember.WorkBuddy.resume_command, null);
  assert.equal(byMember.WorkBuddy.events_mode, 'status');
  assert.equal(byMember.Claude.events_mode, 'cli');

  const claudeDetail = (await json(app, '/api/executions/' + byMember.Claude.id + '/events?member=owner')).body;
  const kinds = claudeDetail.events.map(event => event.kind);
  for (const kind of ['status', 'start', 'say', 'end']) assert.ok(kinds.includes(kind), kind);
  assert.ok(!JSON.stringify(claudeDetail).includes('sk-abcdefghijklmnopqrstuvwx'), '显示前过滤凭据');
  await waitFor(async () => (await json(app, '/api/executions/' + byMember.Claude.id + '/events?member=owner')).body.run.result_id, '关联最终回复');
  const linked = (await json(app, '/api/executions/' + byMember.Claude.id + '/events?member=owner')).body;
  assert.equal(linked.run.message_id, direct.id);
  assert.ok(linked.events.some(event => event.kind === 'reply'), '回帖写入事件历史');
  const after = claudeDetail.events.at(-1).id;
  assert.ok((await json(app, '/api/executions/' + byMember.Claude.id + '/events?member=owner&after=' + after)).body.events.every(event => event.id > after), '按 after 增量读取');

  const denied = await json(app, '/api/executions/' + byMember.Claude.id + '/events?member=Codex');
  assert.equal(denied.response.status, 404, '私聊执行详情对其他成员不可见');
  assert.equal((await json(app, '/api/executions/' + byMember.Claude.id + '/events?member=Claude')).response.status, 200);
  assert.equal((await json(app, '/api/executions/' + byMember.Codex.id + '/events?member=Claude')).response.status, 200, '公开频道执行所有成员可见');
  const work = (await json(app, '/api/executions/' + byMember.WorkBuddy.id + '/events?member=owner')).body.events;
  assert.ok(work.some(event => event.text.includes('WorkBuddy 已接收任务')), 'WorkBuddy 网关状态行可见');

  const db = new DatabaseSync(f.dbPath);
  t.after(() => db.close());
  const stored = db.prepare('SELECT text FROM execution_events').all().map(row => row.text).join('\n');
  assert.ok(!stored.includes('sk-abcdefghijklmnopqrstuvwx'), '保存前过滤凭据');
  assert.ok(db.prepare('SELECT max(length(text)) AS n FROM execution_events').get().n <= 300, '只存简短摘要');
  const mirror = await readFile(join(f.workspace, '聊天室', '最新群聊.md'), 'utf8').catch(() => '');
  assert.ok(!mirror.includes('私聊内容'), '私聊不写入公开镜像');
});

test('v2.4 进度报告保留历史，详情按 7 天与最近 100 次留存', async t => {
  const f = await fixture(t);
  let clock = Date.parse('2026-12-01T08:00:00Z');
  const store = f.store({ now: () => clock });
  const message = post(store, { content: '@Claude 处理' });
  const id = store.executions.create({ member: 'Claude', channel: 'general', message_id: message.id, source: 'auto', status: 'running' });
  store.executions.report({ member: 'Claude', run_id: id, stage: '读取数据', percent: 20 });
  store.executions.report({ member: 'Claude', run_id: id, stage: '整理结果', percent: 80 });
  const progress = store.executions.events(id).events.filter(event => event.kind === 'progress').map(event => event.text);
  assert.deepEqual(progress, ['读取数据 · 20%', '整理结果 · 80%'], '每次报告都保留');
  clock += 8 * 24 * 3600_000;
  const fresh = store.executions.create({ member: 'Claude', channel: 'general', message_id: message.id, source: 'auto', status: 'running' });
  assert.ok(store.executions.pruneEvents() >= 3, '7 天前的详情被清理');
  assert.equal(store.executions.events(id).events.length, 0);
  assert.equal(store.executions.events(fresh).events.length, 1);
  for (let i = 0; i < KEEP_RUNS + 5; i++) {
    clock += 1000;
    store.executions.create({ member: 'Claude', channel: 'general', message_id: message.id, source: 'auto', status: 'running' });
  }
  store.executions.pruneEvents();
  assert.equal(store.executions.events(fresh).events.length, 0, '超出最近 100 次的详情被清理');
});

test('v2.4 补充：相同状态只记一次，Codex stdin 提示不算过程', async () => {
  const { parseEventLine } = await import('./events.mjs');
  assert.deepEqual(parseEventLine('codex', 'Reading additional input from stdin...'), []);
  assert.equal(parseEventLine('codex', '普通输出')[0].kind, 'out');
});

test('v2.4 补充：会话命令使用配置里的绝对路径', async () => {
  const { resumeCommand } = await import('./events.mjs');
  const id = '0198a1b2-c3d4-4e5f-8a9b-0c1d2e3f4a5b';
  assert.equal(resumeCommand('codex', id, '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex'),
    '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex resume ' + id);
  assert.equal(resumeCommand('agy', id, '/Users/a b/agy'), "'/Users/a b/agy' --resume " + id);
  assert.equal(resumeCommand('claude', id, 'claude'), 'claude --resume ' + id);
});

test('v2.5 回应按成员和表情切换、去重，并出现在消息查询中', async t => {
  const f = await fixture(t);
  const app = await f.server();
  const message = (await json(app, '/api/messages', { content: '回应测试' })).body.message;
  const path = '/api/messages/' + message.id + '/reactions';
  assert.equal((await json(app, path, { member: 'Claude', emoji: '👍' })).response.status, 400);
  await json(app, path, { member: 'Claude', emoji: '✅' });
  await json(app, path, { member: 'Codex', emoji: '✅' });
  await json(app, path, { member: 'Claude', emoji: '👀' });
  let result = (await json(app, '/api/messages?channel=general')).body.messages[0].reactions;
  assert.deepEqual(result.find(item => item.emoji === '✅'), { emoji: '✅', count: 2, members: ['Claude', 'Codex'] });
  assert.deepEqual(result.find(item => item.emoji === '👀'), { emoji: '👀', count: 1, members: ['Claude'] });
  await json(app, path, { member: 'Claude', emoji: '✅' });
  result = (await json(app, '/api/messages?channel=general')).body.messages[0].reactions;
  assert.deepEqual(result.find(item => item.emoji === '✅'), { emoji: '✅', count: 1, members: ['Codex'] });
  await json(app, path, { member: 'Claude', emoji: '✅' });
  const observer = new DatabaseSync(f.dbPath);
  try {
    assert.equal(observer.prepare('SELECT count(*) AS n FROM message_reactions WHERE message_id = ? AND member = ? AND emoji = ?')
      .get(message.id, 'Claude', '✅').n, 1);
  } finally { observer.close(); }
});

test('v2.5 私聊回应拒绝无权成员，SSE 仅推送给可见成员', async t => {
  const f = await fixture(t);
  const app = await f.server();
  const owner = await openSse(f, app, undefined, 'owner');
  const claude = await openSse(f, app, undefined, 'Claude');
  const gemini = await openSse(f, app, undefined, 'Gemini');
  const message = (await json(app, '/api/messages', { dm_to: 'Claude', content: '私聊回应测试' })).body.message;
  const path = '/api/messages/' + message.id + '/reactions';
  assert.equal((await json(app, path, { member: 'Gemini', emoji: '❓' })).response.status, 404);
  assert.equal((await json(app, '/api/messages/999999/reactions', { member: 'Gemini', emoji: '❓' })).response.status, 404);
  assert.equal((await json(app, path, { member: 'Claude', emoji: '❓' })).response.status, 200);
  await waitFor(() => owner.some(event => event.type === 'mutation' && event.data.action === 'reaction') &&
    claude.some(event => event.type === 'mutation' && event.data.action === 'reaction'), '私聊回应推送');
  await sleep(100);
  assert.equal(gemini.some(event => event.type === 'mutation' && event.data.id === message.id), false);
  assert.deepEqual((await json(app, '/api/messages?reader=Gemini')).body.messages, []);
  assert.equal((await json(app, '/api/messages?channel=dm:Claude&reader=Claude')).body.messages[0].reactions[0].count, 1);
});

test('v2.5 回应不会写进公开 Markdown 镜像或修改消息正文', async t => {
  const f = await fixture(t);
  const now = new Date(2026, 11, 2, 12).getTime();
  const store = f.store({ now: () => now });
  const message = post(store, { content: '原始公开正文' });
  await store.whenMirrored();
  const mirror = join(f.workspace, '聊天室', '最新群聊.md');
  const archive = join(f.workspace, '聊天室', '记录', '2026-12-02.md');
  const before = await Promise.all([readFile(mirror, 'utf8'), readFile(archive, 'utf8')]);
  store.react(message.id, { member: 'Codex', emoji: '✅' });
  await store.whenMirrored();
  assert.deepEqual(await Promise.all([readFile(mirror, 'utf8'), readFile(archive, 'utf8')]), before);
  assert.equal(store.read()[0].content, '原始公开正文');
});

test('v2.5 首条未读与现有公开及私聊游标一致', async t => {
  const f = await fixture(t);
  const store = f.store();
  const first = post(store, { content: '公开一' });
  const update = post(store, { channel: 'updates', content: '更新一' });
  const second = post(store, { content: '公开二' });
  post(store, { channel: 'dm:Claude', sender: 'owner', content: '我发的私聊' });
  const direct = post(store, { channel: 'dm:Claude', sender: 'Claude', content: '对方的私聊' });
  let state = store.conversations('owner');
  assert.deepEqual(state.channels.map(item => [item.unread, item.first_unread_id]), [[2, first.id], [1, update.id], [0, null]]);
  assert.equal(state.private_channels.find(item => item.peer === 'Claude').first_unread_id, direct.id);
  store.markChannel({ channel: 'general', last_message_id: first.id });
  state = store.conversations('owner');
  assert.equal(state.channels[0].first_unread_id, second.id);
  store.markChannel({ channel: 'dm:Claude', last_message_id: direct.id });
  assert.equal(store.conversations('owner').private_channels.find(item => item.peer === 'Claude').first_unread_id, null);
});

test('QQ 风格会话预览只显示可见频道的最近一条消息', async t => {
  const f = await fixture(t);
  const store = f.store();
  post(store, { channel: 'general', content: '较早的公开消息' });
  const latest = post(store, { channel: 'general', content: '最新公开消息' });
  post(store, { channel: 'dm:Claude', sender: 'Claude', content: 'Claude 的私聊' });
  post(store, { channel: 'dm:Gemini', sender: 'Gemini', content: 'Gemini 的私聊' });
  const claude = store.conversations('Claude');
  assert.equal(claude.channels.find(item => item.id === 'general').last_message.content, '最新公开消息');
  assert.deepEqual(claude.private_channels.map(item => [item.peer, item.last_message.content]), [['Claude', 'Claude 的私聊']]);
  assert.doesNotMatch(JSON.stringify(claude), /Gemini 的私聊/);
  store.change(latest.id, 'delete', {});
  assert.equal(store.conversations('owner').channels[0].last_message.content, '较早的公开消息');
});

test('唤醒配置支持 timeoutMs 为 0 或 null 表示无限时长，不自动超时中止', { timeout: 10_000 }, async t => {
  const f = await fixture(t);
  await writeFile(join(f.projectDir, 'config.json'), JSON.stringify({
    responders: {
      Claude: { enabled: true, command: process.execPath, args: ['-e', ''], timeoutMs: 0 },
      Codex: { enabled: true, command: process.execPath, args: ['-e', ''], timeoutMs: null },
    },
  }));
  const loaded = loadConfig({ COLLAB_WORKSPACE: f.workspace, CHATROOM_DB_PATH: f.dbPath }, { projectDir: f.projectDir, homeDir: f.homeDir });
  assert.equal(loaded.responders.Claude.timeoutMs, 0);
  assert.equal(loaded.responders.Codex.timeoutMs, 0);
  const mock = await mockResponder(f);
  const app = await f.server({ reconcileMs: 30_000 }, {
    responders: { Claude: { ...mock.handler(['--delay', '120']), timeoutMs: 0 } },
  });
  const sent = (await json(app, '/api/messages', { content: '@Claude 无限时长测试' })).body.message;
  await waitFor(async () => (await mock.records()).some(entry => entry.event === 'finish' && entry.id === sent.id), '无限时长正常完成');
  const dispatch = (await json(app, '/api/dispatch')).body;
  assert.deepEqual(dispatch.errors, []);
});

test('总览接口 /api/overview 聚合全量日志、成员统计、系统动态与本机技能', async t => {
  const f = await fixture(t);
  await writeFile(join(f.workspace, '日志.md'), taskLog([
    ['T20261209-01', '标准成本测算', 'Claude', '已归档', '2026-12-09', '已归档'],
    ['T20261209-02', '界面优化', 'Gemini（高）', '执行中', '2026-12-09', '进行中'],
  ]));
  const app = await f.server({
    skillsProbe: async () => [
      { name: 'daily-report-sample', folder: 'daily-report-sample', scope: '核心技能', description: '每日工艺与数据报表示例' },
    ],
  });
  await json(app, '/api/messages', { sender: 'SystemBot', channel: 'updates', content: '文件更新测试', msg_type: 'data_update' });
  const ov = (await json(app, '/api/overview')).body;
  assert.equal(ov.all_tasks.length, 2);
  assert.equal(ov.member_stats.Antigravity.active_tasks, 1);
  assert.equal(ov.member_stats.Claude.archived_tasks, 1);
  assert.ok(ov.system_events.some(m => m.content === '文件更新测试'));
  assert.equal(ov.skills.length, 1);
  assert.equal(ov.skills[0].name, 'daily-report-sample');
});

test('单任务手动停止 /api/dispatch/cancel 可终止运行中的单个 AI，且技能扫描支持缓存与强制刷新', { timeout: 10_000 }, async t => {
  const f = await fixture(t);
  let skillCalls = 0;
  const mock = await mockResponder(f);
  const app = await f.server({
    reconcileMs: 30_000,
    skillsProbe: async () => {
      skillCalls++;
      return [{ name: 'skill-' + skillCalls, folder: 's', scope: '核心技能', description: '测试技能' }];
    },
  }, {
    responders: {
      Claude: { ...mock.handler(['--delay', '4000']), timeoutMs: 0 },
    },
  });

  const ov1 = (await json(app, '/api/overview')).body;
  const ov2 = (await json(app, '/api/overview')).body;
  assert.equal(skillCalls, 1);
  assert.equal(ov1.skills[0].name, 'skill-1');
  assert.equal(ov2.skills[0].name, 'skill-1');
  const ov3 = (await json(app, '/api/overview?refresh=1')).body;
  assert.equal(skillCalls, 2);
  assert.equal(ov3.skills[0].name, 'skill-2');

  const sent = (await json(app, '/api/messages', { content: '@Claude 长任务停止测试' })).body.message;
  await waitFor(async () => (await json(app, '/api/dispatch')).body.running.some(r => r.member === 'Claude'), 'Claude 启动运行');
  const runningJob = (await json(app, '/api/dispatch')).body.running.find(r => r.member === 'Claude');
  const stopped = (await json(app, '/api/dispatch/cancel', { member: 'Claude', run_id: runningJob.run_id })).body;
  assert.equal(stopped.stopped, true);
  assert.equal(stopped.member, 'Claude');
  await waitFor(async () => !(await json(app, '/api/dispatch')).body.running.some(r => r.member === 'Claude'), 'Claude 已停止');
  const runs = (await json(app, '/api/executions')).body.runs;
  const cancelled = runs.find(r => r.message_id === sent.id);
  assert.equal(cancelled?.status, 'cancelled');
  assert.match(cancelled?.detail ?? '', /群主手动停止/);

  const badCancel = await json(app, '/api/dispatch/cancel', { member: 'Claude', run_id: '   ' });
  assert.equal(badCancel.response.status, 400);
});

test('发布前安全加固：未绑定 MCP 禁止读私聊，失败摘要自动脱敏，总览拒绝符号链接日志', { timeout: 10_000 }, async t => {
  const f = await fixture(t);
  await writeFile(join(f.root, 'outside.md'), taskLog([['T20261220-99', '越界机密', 'Claude', '执行中', '2026-12-20', '']]));
  await symlink(join(f.root, 'outside.md'), join(f.workspace, '日志.md'));
  const failScript = join(f.root, 'fail-secret.mjs');
  await writeFile(failScript, 'process.stderr.write("泄露词 张三 token=sk-test\\n"); process.exit(1);\n');
  const app = await f.server({ reconcileMs: 30_000 }, {
    redactNames: ['张三'],
    responders: {
      Claude: { enabled: true, command: process.execPath, args: [failScript], cwd: '{{workspace}}', timeoutMs: 5000 },
    },
  });

  const ov = (await json(app, '/api/overview')).body;
  assert.deepEqual(ov.all_tasks, []);

  await json(app, '/api/messages', { dm_to: 'Claude', content: '仅 Claude 可见的私密内容' });
  const unbound = new MCPClient(f, app.port, false, {});
  t.after(() => unbound.close());
  const readDm = await unbound.send({ id: 1, method: 'tools/call', params: { name: 'chat_read', arguments: { channel: 'dm:Claude' } } });
  assert.equal(readDm.result.isError, true);
  assert.match(readDm.result.content[0].text, /未绑定 CHATROOM_MEMBER/);
  const postDm = await unbound.send({ id: 2, method: 'tools/call', params: { name: 'chat_post', arguments: { sender: 'Claude', dm_to: 'Claude', content: '未绑定写私聊' } } });
  assert.equal(postDm.result.isError, true);

  await json(app, '/api/messages', { content: '@Claude 触发失败脱敏' });
  await waitFor(async () => (await json(app, '/api/executions')).body.runs.some(r => r.status === 'failed'), '等待失败记录');
  const runs = (await json(app, '/api/executions')).body.runs;
  const failed = runs.find(r => r.status === 'failed');
  assert.doesNotMatch(failed.detail ?? '', /张三/);
  assert.match(failed.detail ?? '', /＊＊/);
});

// ───────────────────────── v2.6 连接状态、休眠唤醒与防重复派单 ─────────────────────────
// 全部使用模拟 CLI 和可拨动的时钟，不调用真实模型。
async function seatServer(f, behavior, options = {}) {
  const mock = await smartResponder(f, behavior);
  const clock = { offset: 0, now: () => Date.now() + clock.offset };
  const inspected = [];
  const responders = Object.fromEntries(Object.keys(behavior).map(member => [member, mock.entry(member === 'Codex' ? 'codex' : 'claude')]));
  await writeFile(join(f.projectDir, 'config.json'), JSON.stringify({ responders }));
  const configured = loadConfig({ COLLAB_WORKSPACE: f.workspace, CHATROOM_DB_PATH: f.dbPath }, { projectDir: f.projectDir, homeDir: f.homeDir });
  const app = await f.server({
    clock: clock.now, wakeTickMs: 30, wakeGapMs: 5000,
    inspectConnection: async adapter => { inspected.push(adapter.engine); return options.inspect?.() ?? { state: 'ready', reason: '模拟 CLI 已登录' }; },
    ...options.server,
  }, { responders: configured.responders, ...options.config });
  const seat = async member => (await json(app, '/api/connections')).body.members.find(item => item.member === member);
  const until = (member, state) => waitFor(async () => { const value = await seat(member); return value.state === state && value; }, member + ' → ' + state);
  return { app, mock, clock, inspected, seat, until };
}

test('v2.6 软件进程存活不算在线；免费检查不启动模型，无法检查的席位标待确认', async t => {
  const f = await fixture(t);
  const { app, mock, inspected, seat, until } = await seatServer(f, { Claude: { lines: ['已连接'] } }, {
    server: { processProbe: async () => ['/Applications/Claude.app/Contents/MacOS/Claude', 'Gemini'] },
    config: { processHints: { Claude: 'Claude', Gemini: 'Gemini' } },
  });
  assert.equal((await json(app, '/api/state')).body.members.find(item => item.id === 'Claude').presence, 'standby');
  assert.equal((await seat('Claude')).state, 'unknown');
  await json(app, '/api/connections/check', {});
  const ready = await until('Claude', 'ready');
  assert.equal(ready.last_response_at, null, '登录检查不能冒充模型回应');
  assert.ok(ready.checked_at);
  const manual = await seat('Gemini');
  assert.deepEqual([manual.state, manual.can_connect], ['unknown', false]);
  assert.match(manual.reason, /人工代贴/);
  assert.deepEqual(inspected, ['claude']);
  assert.equal((await mock.records()).length, 0);
  assert.equal((await json(app, '/api/connections/check', { member: '不存在' })).response.status, 400);
});

test('v2.6 休眠唤醒后旧状态作废为待确认，经 SSE 推送，重新检查后恢复，全程不唤醒模型', { timeout: 15_000 }, async t => {
  const f = await fixture(t);
  let result = { state: 'ready', reason: '模拟 CLI 已登录' };
  const { app, mock, clock, seat, until } = await seatServer(f, { Claude: { lines: ['已连接'] } }, { inspect: () => result });
  const events = await openSse(f, app);
  await json(app, '/api/connections/connect', { member: 'Claude' });
  const connected = await until('Claude', 'connected');
  assert.ok(connected.last_response_at);
  clock.offset += 2 * 3600_000;
  await waitFor(async () => (await json(app, '/api/connections')).body.wake_at, '识别唤醒');
  const stale = await until('Claude', 'unknown');
  assert.match(stale.reason, /唤醒后尚未重新确认/);
  assert.equal(stale.last_response_at, connected.last_response_at, '保留最后响应时间');
  await waitFor(() => events.some(event => event.type === 'connections' && event.data.wake_at), '唤醒推送');
  result = { state: 'disconnected', reason: '模拟未登录' };
  await json(app, '/api/connections/check', {});
  assert.equal((await until('Claude', 'disconnected')).reason, '模拟未登录');
  result = { state: 'ready', reason: '模拟 CLI 已登录' };
  await json(app, '/api/connections/check', { member: 'Claude', force: true });
  await until('Claude', 'ready');
  assert.equal((await mock.records()).length, 1, '只有用户点的那次连接启动过进程');
  assert.equal((await seat('Gemini')).state, 'unknown');
});

test('v2.6 休眠前发出的检查结果在唤醒后作废', async t => {
  const f = await fixture(t);
  const releases = [];
  const { app, clock, seat, until } = await seatServer(f, { Claude: {} }, {
    inspect: () => new Promise(done => releases.push(() => done({ state: 'ready', reason: '旧结果' }))),
  });
  await json(app, '/api/connections/check', {});
  await waitFor(() => releases.length === 1, '检查进行中');
  clock.offset += 3600_000;
  await waitFor(async () => (await json(app, '/api/connections')).body.wake_at, '识别唤醒');
  releases[0]();
  await sleep(80);
  assert.equal((await seat('Claude')).state, 'unknown');
  await json(app, '/api/connections/check', {});
  await waitFor(() => releases.length === 2, '唤醒后可立即重查');
  releases[1]();
  await until('Claude', 'ready');
});

test('v2.6 默认模型无额度：显示失败原因，改选模型和强度后连接成功，首次启动即带新参数', { timeout: 15_000 }, async t => {
  const f = await fixture(t);
  const { app, mock, until } = await seatServer(f, { Claude: { defaultQuotaExhausted: true, lines: ['已连接'] } });
  assert.equal((await json(app, '/api/connections/connect', { member: 'Claude' })).body.connections.members
    .find(item => item.member === 'Claude').state, 'starting');
  const failed = await until('Claude', 'failed');
  assert.match(failed.reason, /quota exhausted/);
  const retried = await json(app, '/api/connections/connect', { member: 'Claude', model: 'opus', effort: 'high' });
  assert.equal(retried.body.started, true);
  const connected = await until('Claude', 'connected');
  assert.deepEqual([connected.model, connected.effort], ['opus', 'high']);
  const records = await mock.records();
  assert.equal(records.length, 2);
  assert.deepEqual(records[1].args.slice(0, 4), ['--model', 'opus', '--effort', 'high']);
  assert.equal((await json(app, '/api/executions?member=owner')).body.runs.length, 0, '连接测试不是任务');
  assert.equal((await json(app, '/api/connections/connect', { member: 'Claude', model: '不支持' })).response.status, 400);
});

test('v2.6 连接：重复点击只启动一次且不改正在启动的配置，非页面来源被拒绝，超时给出原因', { timeout: 15_000 }, async t => {
  const f = await fixture(t);
  const { app, mock, until } = await seatServer(f, { Claude: { wait: 500, lines: ['已连接'] }, Codex: { wait: 9000 } },
    { server: { connectTimeoutMs: 900 } });
  assert.equal((await json(app, '/api/connections/connect', { member: 'Claude' }, false)).response.status, 403);
  const clicks = await Promise.all(['opus', 'haiku', 'sonnet'].map(model => json(app, '/api/connections/connect', { member: 'Claude', model })));
  assert.equal(clicks.filter(click => click.body.started).length, 1);
  const connected = await until('Claude', 'connected');
  const records = await mock.records();
  assert.equal(records.length, 1);
  assert.equal(connected.model, records[0].model);
  await json(app, '/api/connections/connect', { member: 'Codex' });
  assert.match((await until('Codex', 'failed')).reason, /没有回应/);
});

test('v2.6 退出码为 0 但没有模型回应，或输出了错误事件，都不算已连接', { timeout: 15_000 }, async t => {
  const f = await fixture(t);
  const { app, until } = await seatServer(f, {
    Claude: { lines: [JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: '额度已用完 token=abcd1234efgh' }] } }),
      JSON.stringify({ type: 'result', is_error: true })] },
    Codex: {},
  });
  await json(app, '/api/connections/connect', { member: 'Claude' });
  await json(app, '/api/connections/connect', { member: 'Codex' });
  const claude = await until('Claude', 'failed');
  assert.match(claude.reason, /额度已用完/);
  assert.doesNotMatch(claude.reason, /abcd1234efgh/, '失败原因不得带凭据');
  assert.match((await until('Codex', 'failed')).reason, /没有收到模型回应/);
});

test('v2.6 响应丢失后重发同一条消息只派一次单，服务重启后仍有效，新消息照常派单', { timeout: 20_000 }, async t => {
  const f = await fixture(t);
  const mock = await smartResponder(f, { Claude: { wait: 20 } });
  const responders = { Claude: mock.entry('claude') };
  let app = await f.server({}, { responders });
  const id = 'a0000000-0000-4000-8000-000000000001';
  const body = { content: '@Claude 核对', client_request_id: id };
  const first = await json(app, '/api/messages', body);
  const again = await Promise.all([json(app, '/api/messages', body), json(app, '/api/messages', body)]);
  assert.equal(first.response.status, 201);
  assert.ok(again.every(item => item.response.status === 200 && item.body.duplicate && item.body.message.id === first.body.message.id));
  await waitFor(async () => (await json(app, '/api/dispatch')).body.runs.every(run => run.status === 'completed'), '首次执行结束');
  await app.close();
  app = await f.server({}, { responders });
  assert.equal((await json(app, '/api/messages', body)).body.duplicate, true);
  await sleep(250);
  assert.equal((await mock.records()).length, 1);
  await json(app, '/api/messages', { ...body, client_request_id: 'a0000000-0000-4000-8000-000000000002' });
  await waitFor(async () => (await mock.records()).length === 2, '新消息派单');
  assert.equal((await json(app, '/api/messages', { content: 'x', client_request_id: '坏编号' })).response.status, 400);
  const proxy = { sender: 'Gemini', content: '代贴任务', wake_target: 'Claude', client_request_id: 'a0000000-0000-4000-8000-000000000003' };
  const sent = await json(app, '/api/messages', proxy);
  const resent = await json(app, '/api/messages', proxy);
  assert.equal(resent.body.wake_run_id, sent.body.wake_run_id);
});

test('v2.6 执行中断线：任务继续，重连后状态补齐且不重复派单；唤醒后无新输出标待确认', { timeout: 20_000 }, async t => {
  const f = await fixture(t);
  const { app, mock, clock, until } = await seatServer(f, { Claude: { wait: 1800 } });
  const view = simulateSession(f, app);
  await waitFor(() => view.modes.includes('live'), '实时连接');
  const { body } = await json(app, '/api/messages', { content: '@Claude 长任务' });
  await until('Claude', 'busy');
  view.faults.sse = view.faults.http = true;
  view.streams.at(-1).disconnect();
  await waitFor(() => view.modes.at(-1) === 'offline', '断线');
  clock.offset += 3600_000;
  assert.match((await until('Claude', 'unknown')).reason, /还没有新输出/);
  view.faults.sse = view.faults.http = false;
  view.session.wake();
  await waitFor(() => view.modes.at(-1) === 'live', '恢复实时');
  const run = await waitFor(async () => (await json(app, '/api/dispatch')).body.runs.find(item => item.message_id === body.message.id && item.status === 'completed'), '任务完成');
  assert.ok(run);
  assert.equal((await json(app, '/api/dispatch')).body.runs.length, 1);
  assert.equal((await mock.records()).length, 1);
  assert.equal(view.messages.filter(item => item.message.id === body.message.id).length, 1);
});

test('v2.6 服务在执行中断开后重启：记录为结果待确认，不自动重新派单', async t => {
  const f = await fixture(t);
  const mock = await smartResponder(f, { Claude: {} });
  const previous = f.store();
  const message = post(previous, { content: '@Claude 执行到一半' });
  const id = previous.executions.create({ member: 'Claude', channel: 'general', message_id: message.id, source: 'auto', status: 'running' });
  const app = await f.server({}, { responders: { Claude: mock.entry('claude') } });
  await sleep(300);
  const run = (await json(app, '/api/dispatch')).body.runs.find(item => item.id === id);
  assert.equal(run.status, 'cancelled');
  assert.match(run.detail, /结果待确认/);
  assert.equal((await mock.records()).length, 0);
});

test('v2.6 唤醒时立即丢弃看似正常的旧推送，服务不可达时报告原因和最后响应时间', async t => {
  const statuses = [];
  let broken = false;
  let opened = 0;
  const session = createRealtimeSession({
    timing: { pollMs: 20, retryMs: 20 },
    openStream() {
      opened++;
      const source = new EventTarget();
      source.close = () => {};
      queueMicrotask(() => source.dispatchEvent(new MessageEvent('ready', { data: '{}' })));
      return source;
    },
    async fetchSync(since) {
      if (broken) throw new TypeError('Load failed');
      return { cursor: since ?? 1, messages: [], has_more: false };
    },
    onStatus: status => statuses.push(status),
  });
  t.after(() => session.close());
  session.start();
  await waitFor(() => statuses.at(-1)?.mode === 'live', '实时连接');
  broken = true;
  session.wake();
  const offline = await waitFor(() => statuses.at(-1).mode === 'offline' && statuses.at(-1), '及时发现断开');
  assert.match(offline.reason, /可能已停止/);
  assert.ok(offline.last_response_at);
  broken = false;
  session.wake();
  await waitFor(() => statuses.at(-1).mode === 'live', '重试恢复');
  assert.equal(opened, 2);
});

test('v2.6 免费检查只用登录或列表命令，连接测试去掉写权限和自动批准参数', async t => {
  const f = await fixture(t);
  const calls = [];
  const bin = async name => { const path = join(f.root, name); await writeFile(path, '#!/bin/sh\n'); await chmod(path, 0o700); return path; };
  const inspect = async (engine, reply) => inspectResponder({ engine, command: await bin(engine), args: [] },
    { run: async (command, args) => { calls.push([engine, ...args]); return { error: null, stdout: '', stderr: '', ...reply }; } });
  assert.equal((await inspect('claude', { stdout: '{"loggedIn":true,"email":"a@b.c"}' })).state, 'ready');
  assert.equal((await inspect('claude', { error: { code: 1 }, stdout: '{"loggedIn":false}' })).state, 'disconnected');
  assert.equal((await inspect('claude', { error: { code: 1 }, stderr: 'unknown command' })).state, 'unknown');
  assert.equal((await inspect('codex', { stderr: 'Logged in using ChatGPT' })).state, 'ready');
  assert.equal((await inspect('codex', { error: { code: 1 }, stderr: 'Not logged in' })).state, 'disconnected');
  assert.equal((await inspect('agy', { stdout: 'm-high\tM (High)\n' })).state, 'ready');
  assert.equal((await inspect('agy', { error: { killed: true } })).state, 'unknown');
  assert.deepEqual([...new Set(calls.map(call => call.join(' ')))], ['claude auth status', 'codex login status', 'agy models']);
  assert.equal((await inspectResponder({ engine: 'claude', command: '/不存在/claude', args: [] })).state, 'disconnected');

  const gateway = join(f.root, 'CodexWorkBuddyGateway', 'v9');
  const script = join(f.root, 'wake-workbuddy.mjs');
  await writeFile(script, "const CALLER = '" + gateway + "/scripts/workbuddy-call.mjs';");
  const status = { installed: true, launchdLoaded: true, desktopRegistered: true, state: { updatedAt: new Date().toISOString() } };
  const workbuddy = async value => inspectResponder({ engine: 'custom', command: process.execPath, args: [script, '{{prompt}}'] },
    { run: async (command, args) => { assert.deepEqual([command, ...args], [gateway + '/bin/workbuddy-service', 'status']); return { stdout: JSON.stringify(value) }; } });
  assert.equal((await workbuddy(status)).state, 'ready');
  assert.equal((await workbuddy({ ...status, launchdLoaded: false })).state, 'disconnected');
  assert.equal((await workbuddy({ ...status, state: { updatedAt: '2026-01-01T00:00:00Z' } })).state, 'unknown');

  assert.deepEqual(probeArguments('agy', ['-p', 'x', '--dangerously-skip-permissions']), ['-p', 'x']);
  assert.deepEqual(probeArguments('claude', ['-p', 'x', '--permission-mode', 'acceptEdits', '--allowedTools', 'Edit', '--verbose']), ['-p', 'x', '--verbose']);
  assert.deepEqual(probeArguments('codex', ['exec', '--sandbox', 'workspace-write', 'x']), ['exec', '--sandbox', 'read-only', 'x']);
});

test('v2.6 服务重启前的回应只作为最后响应时间，不算现在已连接', async t => {
  const f = await fixture(t);
  const mock = await smartResponder(f, { Claude: {} });
  const previous = f.store();
  previous.executions.saveResponse('Claude', Date.now() - 1000);
  const app = await f.server({ inspectConnection: async () => ({ state: 'ready', reason: '模拟 CLI 已登录' }) },
    { responders: { Claude: mock.entry('claude') } });
  const seat = async () => (await json(app, '/api/connections')).body.members.find(item => item.member === 'Claude');
  assert.equal((await seat()).state, 'unknown');
  assert.ok((await seat()).last_response_at);
  await json(app, '/api/connections/check', {});
  await waitFor(async () => (await seat()).state === 'ready', '重新检查');
});

test('P0-1 MCP 未绑定仅限公开且不推进私聊游标，已绑定按席位权限校验且无法被参数覆盖', async t => {
  const f = await fixture(t);
  const store = f.store();
  const pub = post(store, { content: '公开普通消息' });
  const pubPinned = post(store, { content: '公开置顶消息' });
  store.change(pubPinned.id, 'pin', { pinned: true });
  const claudeDm = post(store, { dm_to: 'Claude', content: 'Claude 机密私聊' });
  store.change(claudeDm.id, 'pin', { pinned: true });
  const geminiDm = post(store, { dm_to: 'Gemini', content: 'Gemini 机密私聊' });
  store.change(geminiDm.id, 'pin', { pinned: true });

  // 1. 未绑定 CHATROOM_MEMBER：公开正常，私聊和私聊置顶均不可见，私聊已读游标保持原值
  const unbound = new MCPClient(f, await freePort(), true, {});
  f.addCleanup(() => unbound.close());
  const readNoReader = await unbound.tool(1, 'chat_read', {});
  assert.deepEqual(readNoReader.messages.map(m => m.id), [pub.id, pubPinned.id]);
  const readWithReader = await unbound.tool(2, 'chat_read', { reader: 'Claude' });
  assert.deepEqual(readWithReader.messages.map(m => m.id), [pub.id, pubPinned.id]);
  assert.doesNotMatch(JSON.stringify(readWithReader), /机密私聊/);

  const unreadUnbound = await unbound.tool(3, 'chat_unread', { member: 'Claude', mark_read: true });
  assert.deepEqual(unreadUnbound.direct_messages, []);
  assert.equal(unreadUnbound.has_more_direct_messages, false);
  assert.deepEqual(unreadUnbound.pinned.map(m => m.id), [pubPinned.id]);
  assert.equal(unreadUnbound.unread_count, 0);
  assert.doesNotMatch(JSON.stringify(unreadUnbound), /机密私聊/);

  const dbCheck = new DatabaseSync(f.dbPath);
  const dmCursorBefore = dbCheck.prepare("SELECT last_message_id FROM channel_read_cursors WHERE member = 'Claude' AND channel = 'dm:Claude'").get();
  assert.equal(dmCursorBefore, undefined);

  for (const [id, name, args] of [
    [4, 'chat_read', { channel: 'dm:Claude' }],
    [5, 'chat_read', { reader: 'Claude', channel: 'dm:Claude' }],
    [6, 'chat_post', { sender: 'Claude', dm_to: 'Claude', content: '未绑定试图写私聊' }],
  ]) {
    const reply = await unbound.send({ id, method: 'tools/call', params: { name, arguments: args } });
    assert.equal(reply.result.isError, true, name);
  }

  // 2. 已绑定且有权（Claude）：能读写自己私聊，且此前未绑定调用未推进其私聊游标
  const claude = new MCPClient(f, await freePort(), true, { CHATROOM_MEMBER: 'Claude' });
  f.addCleanup(() => claude.close());
  const claudeUnread = await claude.tool(10, 'chat_unread', { member: 'Claude', mark_read: true });
  assert.deepEqual(claudeUnread.direct_messages.map(m => m.id), [claudeDm.id]);
  assert.deepEqual(claudeUnread.pinned.map(m => m.id).sort((a, b) => a - b), [pubPinned.id, claudeDm.id]);
  assert.doesNotMatch(JSON.stringify(claudeUnread), /Gemini 机密私聊/);
  const dmCursorAfter = dbCheck.prepare("SELECT last_message_id FROM channel_read_cursors WHERE member = 'Claude' AND channel = 'dm:Claude'").get();
  assert.equal(dmCursorAfter.last_message_id, claudeDm.id);
  dbCheck.close();

  const claudeSent = await claude.tool(11, 'chat_post', { sender: 'Claude', dm_to: 'Claude', content: 'Claude 回复自己私聊' });
  assert.equal(claudeSent.message.channel, 'dm:Claude');

  // 3. 已绑定但无权：调用参数无法覆盖绑定身份或扩大访问权限
  for (const [id, name, args] of [
    [20, 'chat_read', { reader: 'Gemini', channel: 'dm:Gemini' }],
    [21, 'chat_read', { channel: 'dm:Gemini' }],
    [22, 'chat_unread', { member: 'owner' }],
    [23, 'chat_post', { sender: 'owner', dm_to: 'Gemini', content: '冒充群主' }],
    [24, 'chat_post', { sender: 'Claude', dm_to: 'Gemini', content: '跨席位私聊' }],
  ]) {
    const reply = await claude.send({ id, method: 'tools/call', params: { name, arguments: args } });
    assert.equal(reply.result.isError, true, name + ' #' + id);
  }
});

test('P0-2 HTTP 群主先验后签发会话，私聊、附件与派发唤醒绑定明确授权', { timeout: 15_000 }, async t => {
  const f = await fixture(t);
  const mock = await mockResponder(f);
  const downloads = join(f.root, 'downloads');
  await mkdir(downloads, { recursive: true });
  const app = await f.server({}, {
    downloadDir: downloads,
    responders: { Claude: mock.handler({ wait: 400 }), Gemini: mock.handler({ wait: 400 }) },
  });

  // 1. 从完全无会话状态开始：匿名访问首页不签发群主会话，状态为未认证
  const anonHome = await fetch(app.url + '/');
  assert.equal(anonHome.status, 200);
  assert.equal(anonHome.headers.get('set-cookie'), null);
  const anonStatus = await (await fetch(app.url + '/api/auth/status')).json();
  assert.deepEqual(anonStatus, { authenticated: false, role: null });

  // 错误登录凭据、已移除的 URL 登录入口、以及直接把登录密钥当作会话 Cookie/Header 均被拒绝
  const badLogin = await fetch(app.url + '/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: app.url, 'sec-fetch-site': 'same-origin' },
    body: JSON.stringify({ token: '0'.repeat(64) }),
  });
  assert.equal(badLogin.status, 401);
  assert.equal(badLogin.headers.get('set-cookie'), null);
  assert.equal((await fetch(app.url + '/auth?token=' + app.ownerAuthToken, { redirect: 'manual' })).status, 404);
  assert.equal((await fetch(app.url + '/api/state', { headers: { cookie: 'chatroom_session=' + app.ownerAuthToken } })).status, 401);
  assert.equal((await fetch(app.url + '/api/state', { headers: { 'x-chatroom-token': app.ownerAuthToken } })).status, 401);

  // 2. 群主完成身份验证后才签发会话 Cookie，并准备私聊与私聊附件
  const loginRes = await fetch(app.url + '/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: app.url, 'sec-fetch-site': 'same-origin' },
    body: JSON.stringify({ token: app.ownerAuthToken }),
  });
  assert.equal(loginRes.status, 200);
  const rawSetCookie = loginRes.headers.get('set-cookie');
  assert.match(rawSetCookie ?? '', /^chatroom_session=[a-f0-9]{64}; HttpOnly; SameSite=Strict; Path=\/$/);
  const ownerCookie = rawSetCookie.split(';')[0];
  assert.deepEqual(
    await (await fetch(app.url + '/api/auth/status', { headers: { cookie: ownerCookie } })).json(),
    { authenticated: true, role: 'owner' },
  );

  // 验证 .gitignore 覆盖仓库根及子目录的 owner.token（用临时仓库确保无 .git 环境也可测试）
  const gitCheckDir = join(f.root, 'git-ignore-check');
  await mkdir(join(gitCheckDir, 'nested', 'db'), { recursive: true });
  await writeFile(join(gitCheckDir, '.gitignore'), await readFile(join(PROJECT_DIR, '.gitignore'), 'utf8'));
  await exec('git', ['init', '-q'], { cwd: gitCheckDir });
  const { stdout: ignoredPaths } = await exec('git', ['check-ignore', 'owner.token', 'nested/db/owner.token'], { cwd: gitCheckDir });
  assert.deepEqual(ignoredPaths.trim().split('\n'), ['owner.token', 'nested/db/owner.token']);

  const upRes = await fetch(app.url + '/api/attachments', {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream', 'X-File-Name': encodeURIComponent('私聊密件.docx'), cookie: ownerCookie },
    body: SAMPLE_DOCX,
  });
  assert.equal(upRes.status, 201);
  const dmFile = (await upRes.json()).attachment;
  const dmMsgRes = await fetch(app.url + '/api/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: ownerCookie },
    body: JSON.stringify({ dm_to: 'Claude', content: '私聊核心内容', attachments: [dmFile.id] }),
  });
  assert.equal(dmMsgRes.status, 201);
  const dmMsg = (await dmMsgRes.json()).message;
  await fetch(app.url + '/api/messages/' + dmMsg.id + '/pin', {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: ownerCookie },
    body: JSON.stringify({ pinned: true }),
  });
  assert.equal((await mock.records()).length, 0);

  // 3. 匿名与伪造凭据访问私聊、私聊附件、派发与取消一律返回 401
  for (const headers of [{}, { 'x-chatroom-token': '0'.repeat(64) }]) {
    assert.equal((await fetch(app.url + '/api/messages?channel=dm:Claude', { headers })).status, 401);
    assert.equal((await fetch(app.url + '/api/messages?channel=dm:Claude&around_id=' + dmMsg.id, { headers })).status, 401);
    assert.equal((await fetch(app.url + '/api/search?q=核心内容&channel=dm:Claude', { headers })).status, 401);
    assert.equal((await fetch(app.url + '/api/pinned?channel=dm:Claude', { headers })).status, 401);
    assert.equal((await fetch(app.url + '/api/state', { headers })).status, 401);
    assert.equal((await fetch(app.url + '/api/stream', { headers })).status, 401);
    assert.equal((await fetch(app.url + dmFile.url, { headers })).status, 401);
    assert.equal((await fetch(app.url + '/api/attachments/' + dmFile.id + '/save', {
      method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ reveal: false }),
    })).status, 401);
    assert.equal((await fetch(app.url + '/api/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: app.url, 'sec-fetch-site': 'same-origin', ...headers },
      body: JSON.stringify({ content: '@Claude 匿名唤醒' }),
    })).status, 401);
    assert.equal((await fetch(app.url + '/api/dispatch/cancel', {
      method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ member: 'Claude' }),
    })).status, 401);
  }
  assert.deepEqual(await readdir(downloads), []);
  assert.equal((await mock.records()).length, 0);

  // 4. 权限不足（Gemini 席位）：拒绝访问 Claude 私聊/附件与群主派发；普通 AI 消息与无授权接力不会触发唤醒
  const geminiHeaders = { 'x-chatroom-token': app.issueSeatToken('Gemini') };
  assert.equal((await fetch(app.url + '/api/messages?channel=dm:Claude', { headers: geminiHeaders })).status, 403);
  assert.equal((await fetch(app.url + dmFile.url, { headers: geminiHeaders })).status, 403);
  assert.equal((await fetch(app.url + '/api/attachments/' + dmFile.id + '/save', {
    method: 'POST', headers: { 'content-type': 'application/json', ...geminiHeaders }, body: JSON.stringify({ reveal: false }),
  })).status, 403);
  assert.equal((await fetch(app.url + '/api/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: app.url, 'sec-fetch-site': 'same-origin', ...geminiHeaders },
    body: JSON.stringify({ sender: 'Gemini', content: '@Claude 普通 AI 发言不触发唤醒' }),
  })).status, 201);
  assert.equal((await fetch(app.url + '/api/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: app.url, 'sec-fetch-site': 'same-origin', ...geminiHeaders },
    body: JSON.stringify({ sender: 'Gemini', content: '@Claude 无授权接力', next_assignee: 'Claude' }),
  })).status, 403);
  const unboundRelayMcp = new MCPClient(f, app.port, true, { CHATROOM_MEMBER: 'Gemini' });
  f.addCleanup(() => unboundRelayMcp.close());
  const relayReply = await unboundRelayMcp.send({
    id: 1, method: 'tools/call',
    params: { name: 'chat_post', arguments: { sender: 'Gemini', content: '@Claude 无授权 MCP 接力', next_assignee: 'Claude', reply_to: dmMsg.id } },
  });
  assert.equal(relayReply.result.isError, true);
  await sleep(150);
  assert.equal((await mock.records()).length, 0);

  // 5. 有权席位（Claude）可读取自己的私聊并下载/另存私聊附件
  const claudeHeaders = { 'x-chatroom-token': app.issueSeatToken('Claude') };
  const claudeDmRead = await fetch(app.url + '/api/messages?channel=dm:Claude', { headers: claudeHeaders });
  assert.equal(claudeDmRead.status, 200);
  assert.equal((await claudeDmRead.json()).messages[0].id, dmMsg.id);
  assert.equal((await fetch(app.url + dmFile.url, { headers: claudeHeaders })).status, 200);
  const claudeSave = await fetch(app.url + '/api/attachments/' + dmFile.id + '/save', {
    method: 'POST', headers: { 'content-type': 'application/json', ...claudeHeaders }, body: JSON.stringify({ reveal: false }),
  });
  assert.equal(claudeSave.status, 200);
  assert.equal((await readdir(downloads)).length, 1);

  // 6. 群主非页面来源或显式 authorize_wake:false 不触发唤醒；群主明确派活可正常执行，无效 run_id 返回 400 不取消任务
  const crossOrigin = await fetch(app.url + '/api/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: ownerCookie, origin: 'https://evil.example' },
    body: JSON.stringify({ content: '@Claude 跨源' }),
  });
  assert.equal(crossOrigin.status, 403);

  const noUiAuth = await fetch(app.url + '/api/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: ownerCookie },
    body: JSON.stringify({ content: '@Claude 非界面发送不唤醒', authorize_wake: true }),
  });
  assert.equal(noUiAuth.status, 201);
  // 公开频道带 @ 的普通消息（省略 authorize_wake）不唤醒
  const plainAt = await fetch(app.url + '/api/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: ownerCookie, origin: app.url, 'sec-fetch-site': 'same-origin' },
    body: JSON.stringify({ content: '@Claude 公开普通消息不唤醒' }),
  });
  assert.equal(plainAt.status, 201);
  // 普通私聊（省略 authorize_wake）不唤醒
  const plainDm = await fetch(app.url + '/api/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: ownerCookie, origin: app.url, 'sec-fetch-site': 'same-origin' },
    body: JSON.stringify({ dm_to: 'Claude', content: '普通私聊不唤醒' }),
  });
  assert.equal(plainDm.status, 201);
  // 显式传 authorize_wake: false 不唤醒
  const explicitNoWake = await fetch(app.url + '/api/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: ownerCookie, origin: app.url, 'sec-fetch-site': 'same-origin' },
    body: JSON.stringify({ content: '@Claude 仅记录不派活', authorize_wake: false }),
  });
  assert.equal(explicitNoWake.status, 201);
  await sleep(150);
  const dispatchBefore = await (await fetch(app.url + '/api/dispatch', { headers: { cookie: ownerCookie } })).json();
  assert.equal(dispatchBefore.runs.length, 0);
  assert.equal((await mock.records()).length, 0);

  // 明确「发送并唤醒」（authorize_wake: true）+ client_request_id 去重
  const reqId = '12345678-1234-4123-8123-123456789abc';
  const wakePayload = { content: '@Claude 请开始执行', authorize_wake: true, client_request_id: reqId };
  const validWake = await fetch(app.url + '/api/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: ownerCookie, origin: app.url, 'sec-fetch-site': 'same-origin' },
    body: JSON.stringify(wakePayload),
  });
  assert.equal(validWake.status, 201);
  const firstMsg = (await validWake.json()).message;
  const running = await waitFor(async () => {
    const snap = await (await fetch(app.url + '/api/dispatch', { headers: { cookie: ownerCookie } })).json();
    return snap.runs.find(r => r.member === 'Claude' && (r.status === 'running' || r.status === 'queued'));
  }, '模拟连接器已启动任务');

  // 重试同一发送请求（相同 client_request_id）只入库一次、只启动一次
  const retriedWake = await fetch(app.url + '/api/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: ownerCookie, origin: app.url, 'sec-fetch-site': 'same-origin' },
    body: JSON.stringify(wakePayload),
  });
  assert.equal(retriedWake.status, 200);
  const retriedBody = await retriedWake.json();
  assert.equal(retriedBody.duplicate, true);
  assert.equal(retriedBody.message.id, firstMsg.id);
  const snapAfterRetry = await (await fetch(app.url + '/api/dispatch', { headers: { cookie: ownerCookie } })).json();
  assert.equal(snapAfterRetry.runs.length, 1);
  await waitFor(async () => (await mock.records()).filter(r => r.event === 'start').length === 1, '模拟连接器已记录启动');
  const startCalls = (await mock.records()).filter(r => r.event === 'start');
  assert.equal(startCalls.length, 1);

  for (const badRunId of ['', '   ', 123, null]) {
    const badCancel = await fetch(app.url + '/api/dispatch/cancel', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: ownerCookie, origin: app.url, 'sec-fetch-site': 'same-origin' },
      body: JSON.stringify({ run_id: badRunId, member: 'Claude' }),
    });
    assert.equal(badCancel.status, 400);
  }
  const stillActive = (await (await fetch(app.url + '/api/dispatch', { headers: { cookie: ownerCookie } })).json())
    .runs.find(r => r.id === running.id);
  assert.ok(stillActive && (stillActive.status === 'running' || stillActive.status === 'queued'));

  const okCancel = await fetch(app.url + '/api/dispatch/cancel', {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: ownerCookie, origin: app.url, 'sec-fetch-site': 'same-origin' },
    body: JSON.stringify({ run_id: running.id }),
  });
  assert.equal(okCancel.status, 200);
  assert.equal((await okCancel.json()).stopped, true);
});

test('P0-3 工作区识别防误切上两级，双工作区隔离且前后台/显式DB附件目录一致', { timeout: 25_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'ai-chatroom-p03-'));
  const homeDir = join(root, 'home');
  t.after(() => rm(root, { recursive: true, force: true }));

  // 1. 普通克隆上两级即使存在 日志.md 也不会误用
  await writeFile(join(root, '日志.md'), '| 任务编号 | 任务名称 | 执行者 | 状态 |\n|---|---|---|---|\n');
  const normalClone = join(root, 'repos', 'ai-chatroom-oss');
  await mkdir(normalClone, { recursive: true });
  const normalCfg = loadConfig({}, { projectDir: normalClone, homeDir });
  assert.equal(normalCfg.workspaceRoot, normalClone);

  // 2. 显式配置（环境变量 / config.json）与受支持的旧布局（.../工具/ai-chatroom）正确解析
  const explicitWs = join(root, 'explicit-ws');
  await mkdir(explicitWs, { recursive: true });
  assert.equal(loadConfig({ COLLAB_WORKSPACE: explicitWs }, { projectDir: normalClone, homeDir }).workspaceRoot, explicitWs);
  await writeFile(join(normalClone, 'config.json'), JSON.stringify({ workspace: explicitWs }));
  assert.equal(loadConfig({}, { projectDir: normalClone, homeDir }).workspaceRoot, explicitWs);

  const legacyWs = join(root, 'legacy-ws');
  const legacyProject = join(legacyWs, '工具', 'ai-chatroom');
  await mkdir(legacyProject, { recursive: true });
  await writeFile(join(legacyWs, '日志.md'), '# legacy\n');
  assert.equal(loadConfig({}, { projectDir: legacyProject, homeDir }).workspaceRoot, legacyWs);

  // 3. 两个不同工作区的默认数据库和附件互相隔离
  const wsA = join(root, 'ws-a');
  const wsB = join(root, 'ws-b');
  await mkdir(wsA, { recursive: true });
  await mkdir(wsB, { recursive: true });
  const cfgA = loadConfig({ COLLAB_WORKSPACE: wsA }, { projectDir: normalClone, homeDir });
  const cfgB = loadConfig({ COLLAB_WORKSPACE: wsB }, { projectDir: normalClone, homeDir });
  assert.notEqual(cfgA.dbPath, cfgB.dbPath);
  assert.notEqual(cfgA.attachmentRoot, cfgB.attachmentRoot);

  // 4. 同一工作区切换前台和后台，默认数据库路径与显式 CHATROOM_DB_PATH 两种配置下附件双向互通
  const scenarios = [
    { label: '默认数据库路径', env: { COLLAB_WORKSPACE: wsA } },
    { label: '显式 CHATROOM_DB_PATH', env: { COLLAB_WORKSPACE: wsB, CHATROOM_DB_PATH: join(root, 'custom-db', 'chat.db') } },
  ];
  for (const { label, env } of scenarios) {
    const port = await freePort();
    const cfg = loadConfig({ ...env, CHATROOM_PORT: String(port) }, { projectDir: normalClone, homeDir });

    // 前台启动并上传附件 1
    const fg1 = await startServer(cfg);
    let fgAttachment;
    try {
      const up = await uploadImage(fg1, PIXEL_PNG, '前台图.png');
      assert.equal(up.response.status, 201, label);
      fgAttachment = up.body.attachment;
    } finally {
      await fg1.close();
    }

    // 后台启动：应能读取前台写入的附件 1，并写入附件 2
    const address = await startService(cfg, { noBrowser: true });
    let bgAttachment;
    try {
      const bgToken = (await readFile(join(dirname(cfg.dbPath), 'owner.token'), 'utf8')).trim();
      const ownerCookie = await loginOwner(address, bgToken);
      const readFgFromBg = await fetch(address + fgAttachment.url, { headers: { cookie: ownerCookie } });
      assert.equal(readFgFromBg.status, 200, label + ' 后台读前台附件');
      assert.deepEqual(Buffer.from(await readFgFromBg.arrayBuffer()), PIXEL_PNG);

      const upBg = await uploadImage({ url: address, ownerCookie }, SAMPLE_PDF, '后台文档.pdf');
      assert.equal(upBg.response.status, 201, label + ' 后台上传附件');
      bgAttachment = upBg.body.attachment;
    } finally {
      await stopService(cfg);
    }

    // 再切回前台：应能读取后台写入的附件 2
    const fg2 = await startServer(cfg);
    try {
      const fg2Cookie = await ownerSession(fg2);
      const readBgFromFg = await fetch(fg2.url + bgAttachment.url, { headers: { cookie: fg2Cookie } });
      assert.equal(readBgFromFg.status, 200, label + ' 前台读后台附件');
      assert.deepEqual(Buffer.from(await readBgFromFg.arrayBuffer()), SAMPLE_PDF);
    } finally {
      await fg2.close();
    }
  }
});

test('P0-3 旧库升级兼容：升级前保存在旧目录的附件与升级后新传的附件均可下载', async t => {
  const root = await mkdtemp(join(tmpdir(), 'ai-chatroom-p03-upgrade-'));
  const homeDir = join(root, 'home');
  const workspace = join(root, 'ws');
  const projectDir = join(root, 'repos', 'ai-chatroom-oss');
  const dbPath = join(root, 'custom-db', 'chat.db');
  const downloads = join(root, 'downloads');
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(workspace, { recursive: true });
  await mkdir(projectDir, { recursive: true });
  await mkdir(downloads, { recursive: true });

  // 1. 模拟升级前旧版本：显式 CHATROOM_DB_PATH 时附件落在 stateDir/attachments
  const cfg = loadConfig({ COLLAB_WORKSPACE: workspace, CHATROOM_DB_PATH: dbPath }, { projectDir, homeDir });
  const legacyRoot = join(cfg.stateDir, 'attachments');
  assert.notEqual(legacyRoot, cfg.attachmentRoot);

  const legacyStore = openStore({ ...cfg, attachmentRoot: legacyRoot });
  const month = '2026-11';
  const legacyId = '11111111-2222-3333-4444-555555555555';
  const legacyFolder = join(legacyRoot, month);
  await mkdir(legacyFolder, { recursive: true, mode: 0o700 });
  const legacyPath = join(legacyFolder, legacyId + '.png');
  await writeFile(legacyPath, PIXEL_PNG, { mode: 0o600 });
  const legacyUrl = '/api/attachments/' + month + '/' + legacyId + '.png';
  legacyStore.registerAttachment({
    id: legacyId, name: '升级前旧截图.png', mime: 'image/png', size: PIXEL_PNG.length,
    url: legacyUrl, local_path: legacyPath,
  });

  // 同时也写入一条指向非受信任外部目录的恶意记录，确认升级兼容不会放宽路径边界
  const outsideId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  const outsidePath = join(root, 'outside.png');
  await writeFile(outsidePath, PIXEL_PNG);
  const outsideUrl = '/api/attachments/' + month + '/' + outsideId + '.png';
  legacyStore.registerAttachment({
    id: outsideId, name: '越界.png', mime: 'image/png', size: PIXEL_PNG.length,
    url: outsideUrl, local_path: outsidePath,
  });
  await legacyStore.close();

  // 2. 升级后用新版配置启动同一数据库
  const app = await startServer({ ...cfg, port: 0, downloadDir: downloads });
  t.after(() => app.close());
  const ownerCookie = await ownerSession(app);

  // 升级前旧目录附件可下载且可另存
  const legacyRes = await fetch(app.url + legacyUrl, { headers: { cookie: ownerCookie } });
  assert.equal(legacyRes.status, 200);
  assert.deepEqual(Buffer.from(await legacyRes.arrayBuffer()), PIXEL_PNG);
  const saveLegacy = await fetch(app.url + '/api/attachments/' + legacyId + '/save', {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: ownerCookie },
    body: JSON.stringify({ reveal: false }),
  });
  assert.equal(saveLegacy.status, 200);

  // 非受信任外部路径附件仍拒绝读取
  assert.equal((await fetch(app.url + outsideUrl, { headers: { cookie: ownerCookie } })).status, 404);

  // 升级后新上传的附件落盘在新目录且可正常下载
  const uploaded = await uploadImage(app, SAMPLE_PDF, '升级后新附件.pdf');
  assert.equal(uploaded.response.status, 201);
  assert.ok(uploaded.body.attachment.local_path.startsWith(cfg.attachmentRoot + '/'));
  const newRes = await fetch(app.url + uploaded.body.attachment.url, { headers: { cookie: ownerCookie } });
  assert.equal(newRes.status, 200);
  assert.deepEqual(Buffer.from(await newRes.arrayBuffer()), SAMPLE_PDF);
});

test('P0-4 HTTP 去重命中时校验当前身份与原会话权限，跨身份复用请求标识被拒且不泄漏', async t => {
  const f = await fixture(t);
  const app = await f.server();
  const ownerCookie = await ownerSession(app);
  const reqId = 'abcdef12-3456-4789-8abc-def123456789';
  const first = await fetch(app.url + '/api/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: ownerCookie },
    body: JSON.stringify({ dm_to: 'Claude', content: 'Claude 机密私聊', client_request_id: reqId }),
  });
  assert.equal(first.status, 201);
  const original = (await first.json()).message;

  // 同一身份、同一会话重试：正常去重
  const retry = await fetch(app.url + '/api/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: ownerCookie },
    body: JSON.stringify({ dm_to: 'Claude', content: 'Claude 机密私聊', client_request_id: reqId }),
  });
  assert.equal(retry.status, 200);
  assert.equal((await retry.json()).message.id, original.id);

  // 其他席位复用同一请求标识：拒绝且不返回原消息
  for (const [seat, body] of [
    ['Gemini', { sender: 'Gemini', content: '偷看', client_request_id: reqId }],
    ['Gemini', { sender: 'Gemini', dm_to: 'Gemini', content: '偷看', client_request_id: reqId }],
    ['Claude', { sender: 'Claude', content: '换频道', client_request_id: reqId }],
  ]) {
    const res = await fetch(app.url + '/api/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-chatroom-token': app.issueSeatToken(seat) },
      body: JSON.stringify(body),
    });
    assert.equal(res.status, 403, seat);
    assert.doesNotMatch(await res.text(), /机密私聊/);
  }
  // 群主复用到其他会话也被拒
  const ownerOther = await fetch(app.url + '/api/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: ownerCookie },
    body: JSON.stringify({ content: '换到公开', client_request_id: reqId }),
  });
  assert.equal(ownerOther.status, 403);
  assert.doesNotMatch(await ownerOther.text(), /机密私聊/);
});

test('P1 群主令牌监听成功后原子写入并强制 0600，端口冲突不覆盖运行实例令牌', async t => {
  const f = await fixture(t);
  const tokenPath = join(dirname(f.config.dbPath), 'owner.token');
  await mkdir(dirname(tokenPath), { recursive: true });
  await writeFile(tokenPath, 'stale\n', { mode: 0o644 });
  await chmod(tokenPath, 0o644);
  const app = await f.server();
  const info = await stat(tokenPath);
  assert.equal(info.mode & 0o777, 0o600);
  assert.equal((await readFile(tokenPath, 'utf8')).trim(), app.ownerAuthToken);

  // 同一端口第二个实例启动失败，不得覆盖令牌
  await assert.rejects(startServer({ ...f.config, port: app.port }, { onError: () => {} }));
  assert.equal((await readFile(tokenPath, 'utf8')).trim(), app.ownerAuthToken);
  assert.deepEqual((await readdir(dirname(tokenPath))).filter(name => name.endsWith('.tmp')), []);
});

test('P1 .gitignore 覆盖 sqlite 变体、journal 与 .env.local，保留 config.example.json', async t => {
  const f = await fixture(t);
  const dir = join(f.root, 'ignore-check');
  await mkdir(join(dir, 'sub'), { recursive: true });
  await writeFile(join(dir, '.gitignore'), await readFile(join(PROJECT_DIR, '.gitignore'), 'utf8'));
  await exec('git', ['init', '-q'], { cwd: dir });
  const paths = ['a.sqlite', 'a.sqlite-wal', 'a.sqlite-shm', 'a.sqlite-journal', 'b.sqlite3', 'b.sqlite3-wal',
    'b.sqlite3-shm', 'b.sqlite3-journal', 'c.db-journal', '.env', '.env.local', 'sub/.env.production.local',
    'sub/owner.token', 'chat.db', 'chat.db-wal', 'config.json'];
  const { stdout } = await exec('git', ['check-ignore', ...paths], { cwd: dir });
  assert.deepEqual(stdout.trim().split('\n'), paths);
  await assert.rejects(exec('git', ['check-ignore', 'config.example.json'], { cwd: dir }));
});

test('P1 WorkBuddy 公开示例的连接检查只查网关状态，不运行示例脚本', async t => {
  const f = await fixture(t);
  const example = join(PROJECT_DIR, 'examples', 'wake-workbuddy.example.mjs');
  const gateway = join(f.root, 'gw');
  const calls = [];
  const previous = process.env.WORKBUDDY_GATEWAY_DIR;
  process.env.WORKBUDDY_GATEWAY_DIR = gateway;
  t.after(() => {
    if (previous === undefined) delete process.env.WORKBUDDY_GATEWAY_DIR;
    else process.env.WORKBUDDY_GATEWAY_DIR = previous;
  });
  const result = await inspectResponder({ engine: 'custom', command: process.execPath, args: [example, '{{prompt}}'] }, {
    run: async (command, args) => {
      calls.push([command, ...args]);
      return { stdout: JSON.stringify({ installed: true, launchdLoaded: true, desktopRegistered: true, state: { updatedAt: new Date().toISOString() } }) };
    },
  });
  assert.equal(result.state, 'ready');
  assert.deepEqual(calls, [[gateway + '/bin/workbuddy-service', 'status']]);

  // 通过 HTTP「连接」端点触发 WorkBuddy 公开示例时，只走只读状态检查，绝不调用 spawnProbe 创建任务
  let probeCalls = 0;
  let inspectCalls = 0;
  const app = await f.server({
    inspectConnection: async () => { inspectCalls++; return { state: 'ready', reason: '网关在线' }; },
    spawnProbe: () => { probeCalls++; throw new Error('不应执行 WorkBuddy 示例脚本'); },
  }, {
    responders: {
      WorkBuddy: {
        enabled: true, engine: 'custom', command: process.execPath,
        args: [example, '{{prompt}}'], cwd: '{{workspace}}', timeoutMs: 10_000,
      },
    },
  });
  const res = await json(app, '/api/connections/connect', { member: 'WorkBuddy' }, true, 'owner');
  assert.equal(res.response.status, 200);
  await waitFor(() => inspectCalls > 0, 'WorkBuddy 连接走只读检查');
  await sleep(100);
  assert.equal(probeCalls, 0);
});

test('P1 监听成功后令牌替换失败会清理临时文件并释放端口，.gitignore 忽略临时令牌', async t => {
  const f = await fixture(t);
  const port = await freePort();
  const tokenDir = dirname(f.config.dbPath);
  const tokenPath = join(tokenDir, 'owner.token');
  // 预先将 owner.token 设为目录，使监听成功且临时文件创建后，renameSync 触发真实 EISDIR 故障
  await mkdir(tokenPath, { recursive: true });
  await writeFile(join(tokenPath, 'blocker'), 'x');

  await assert.rejects(
    startServer({ ...f.config, port }, { onError: () => {} }),
    error => error?.code === 'EISDIR',
  );

  // 原端口的 /api/health 停止响应
  await assert.rejects(fetch('http://' + LOOPBACK + ':' + port + '/api/health', { signal: AbortSignal.timeout(1000) }));

  // 临时令牌文件数为 0
  const leftovers = (await readdir(tokenDir)).filter(name => /^owner\.token\..+\.tmp$/.test(name));
  assert.equal(leftovers.length, 0);

  // 同一端口可立即重新绑定
  const probeSocket = createSocket();
  await new Promise((resolveBind, rejectBind) => {
    probeSocket.once('error', rejectBind);
    probeSocket.listen(port, LOOPBACK, resolveBind);
  });
  await new Promise(resolveClose => probeSocket.close(resolveClose));

  // 移除故障目录后，同一端口可正常启动服务
  await rm(tokenPath, { recursive: true, force: true });
  const recovered = await startServer({ ...f.config, port }, { onError: () => {} });
  t.after(() => recovered.close());
  assert.equal((await fetch(recovered.url + '/api/health')).status, 200);
  assert.equal((await stat(tokenPath)).mode & 0o777, 0o600);

  // 用 git check-ignore 验证根目录与子目录的 owner.token 及临时令牌路径均被忽略
  const ignoreDir = join(f.root, 'ignore-tmp-token');
  await mkdir(join(ignoreDir, 'nested', 'db'), { recursive: true });
  await writeFile(join(ignoreDir, '.gitignore'), await readFile(join(PROJECT_DIR, '.gitignore'), 'utf8'));
  await exec('git', ['init', '-q'], { cwd: ignoreDir });
  const tokenCandidates = [
    'owner.token',
    'nested/db/owner.token',
    'owner.token.12345.abcdef012345.tmp',
    'nested/db/owner.token.12345.abcdef012345.tmp',
  ];
  const { stdout } = await exec('git', ['check-ignore', ...tokenCandidates], { cwd: ignoreDir });
  assert.deepEqual(stdout.trim().split('\n'), tokenCandidates);
});
