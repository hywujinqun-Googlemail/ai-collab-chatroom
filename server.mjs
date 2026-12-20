import { createServer } from 'node:http';
import { readdir, readFile, stat } from 'node:fs/promises';
import { chmodSync, mkdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { directChannel, InputError, isDirect, isRecord, loadConfig, LOOPBACK, memberId, requireChannel, VERSION } from './config.mjs';
import { openStore } from './store.mjs';
import { parseTaskTable, readTaskLogSafe, startWorkspaceWatcher } from './workspace.mjs';
import { createDispatcher } from './dispatcher.mjs';
import { createConnections } from './connections.mjs';
import { matchingPrograms, runningPrograms } from './presence.mjs';
import { contentDisposition, FILE_LIMIT, loadAttachment, saveAttachment, saveToDownloads } from './attachments.mjs';
import { dirname, join } from 'node:path';

const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/styles.css': ['styles.css', 'text/css; charset=utf-8'],
  '/app.mjs': ['app.mjs', 'text/javascript; charset=utf-8'],
  '/format.mjs': ['format.mjs', 'text/javascript; charset=utf-8'],
  '/connection.mjs': ['connection.mjs', 'text/javascript; charset=utf-8'],
};

const HEADERS = {
  'Cache-Control': 'no-store',
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
};

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function json(response, status, value) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(value));
}

function readBody(request, maximum, tooLarge = '请求内容过长。') {
  if (Number(request.headers['content-length']) > maximum) {
    request.resume();
    throw new HttpError(413, tooLarge);
  }

  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    request.on('data', chunk => {
      size += chunk.length;
      if (size > maximum) {
        chunks.length = 0;
        reject(new HttpError(413, tooLarge));
      } else {
        chunks.push(chunk);
      }
    });
    request.on('end', () => {
      if (size <= maximum) resolve(Buffer.concat(chunks, size));
    });
    request.on('aborted', () => reject(new HttpError(400, '请求已中断。')));
    request.on('error', reject);
  });
}

async function readJson(request) {
  if (request.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    request.resume();
    throw new HttpError(415, '请使用 application/json。');
  }
  const bytes = await readBody(request, 1024 * 1024);
  try {
    const value = JSON.parse(bytes.toString('utf8'));
    if (!isRecord(value)) throw new Error();
    return value;
  } catch {
    throw new InputError('请求必须包含有效的 JSON 对象。');
  }
}

function queryOptions(params) {
  const result = {};
  for (const key of ['channel', 'task_id', 'mention', 'reader', 'since_id', 'before_id', 'limit']) {
    if (!params.has(key)) continue;
    const value = params.get(key);
    result[key] = ['since_id', 'before_id', 'limit'].includes(key) && /^\d+$/.test(value) ? Number(value) : value;
  }
  return result;
}

function authorized(token, expected) {
  if (typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token)) return false;
  return timingSafeEqual(Buffer.from(token, 'hex'), Buffer.from(expected, 'hex'));
}

function readCookie(header, name) {
  if (typeof header !== 'string' || !header) return undefined;
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index <= 0) continue;
    if (part.slice(0, index).trim() === name) return part.slice(index + 1).trim();
  }
  return undefined;
}

function sendEvent(response, type, value, id) {
  if (response.destroyed || response.writableEnded) return;
  if (response.writableLength > 1024 * 1024) {
    response.destroy();
    return;
  }
  const prefix = id === undefined ? '' : 'id: ' + id + '\n';
  response.write(prefix + 'event: ' + type + '\ndata: ' + JSON.stringify(value) + '\n\n');
}

async function scanLocalSkills(home = homedir()) {
  const roots = [
    { dir: join(home, '.gemini', 'config', 'skills'), scope: '核心技能' },
    { dir: join(home, '.gemini', 'config', 'plugins', 'ai-workspace-bridge', 'skills'), scope: '互通共享' },
  ];
  const seen = new Map();
  for (const { dir, scope } of roots) {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      let raw;
      try {
        raw = await readFile(join(dir, entry.name, 'SKILL.md'), 'utf8');
      } catch {
        continue;
      }
      const head = raw.slice(0, 2000);
      const fm = head.match(/^---\r?\n([\s\S]*?)\r?\n---/);
      let name = entry.name;
      let description = '';
      if (fm) {
        const body = fm[1];
        const nameMatch = body.match(/^name:\s*(.+)$/m);
        if (nameMatch) name = nameMatch[1].trim().replace(/^['"]|['"]$/g, '');
        const descLine = body.match(/^description:\s*(.*)$/m);
        if (descLine) {
          const first = descLine[1].trim();
          if (first && first !== '>' && first !== '|') {
            description = first.replace(/^['"]|['"]$/g, '');
          } else {
            const idx = body.indexOf(descLine[0]) + descLine[0].length;
            const lines = [];
            for (const line of body.slice(idx).split(/\r?\n/).slice(1)) {
              if (/^\s+\S/.test(line)) lines.push(line.trim());
              else if (line.trim()) break;
            }
            description = lines.join(' ');
          }
        }
      }
      const key = name.toLowerCase();
      if (!seen.has(key)) {
        seen.set(key, { name, folder: entry.name, scope, description: description.slice(0, 260) });
      }
    }
  }
  return [...seen.values()].sort((a, b) => {
    if (a.scope !== b.scope) return a.scope === '核心技能' ? -1 : 1;
    return a.name.localeCompare(b.name, 'zh-CN');
  });
}

export async function startServer(config = loadConfig(), {
  onError = error => process.stderr.write((error.stack ?? error) + '\n'),
  reconcileMs = 200,
  processProbe = runningPrograms,
  processIntervalMs = 20_000,
  spawnResponder,
  skillsProbe = scanLocalSkills,
  inspectConnection,
  spawnProbe,
  connectTimeoutMs,
  clock = Date.now,
  wakeTickMs = 5000,
  wakeGapMs = 30_000,
} = {}) {
  const store = openStore(config, { onError });
  const staticCache = new Map();
  let skillsCache = null;
  const SKILLS_TTL_MS = 60_000;

  async function readStaticAsset(filename) {
    const fileUrl = new URL('./web/' + filename, import.meta.url);
    const cached = staticCache.get(filename);
    try {
      const info = await stat(fileUrl);
      if (cached && cached.mtimeMs === info.mtimeMs && cached.size === info.size) return cached.data;
      const data = await readFile(fileUrl);
      staticCache.set(filename, { data, mtimeMs: info.mtimeMs, size: info.size });
      return data;
    } catch (error) {
      if (cached) return cached.data;
      throw error;
    }
  }

  await Promise.all(Object.values(STATIC).map(([filename]) => readStaticAsset(filename).catch(() => {})));

  async function getCachedSkills(force = false) {
    if (!force && skillsCache && Date.now() - skillsCache.at < SKILLS_TTL_MS) return skillsCache.items;
    const items = await Promise.resolve().then(() => skillsProbe()).catch(() => skillsCache?.items ?? []);
    skillsCache = { items, at: Date.now() };
    return items;
  }
  const streams = new Map();
  const boot = randomUUID();
  const ownerAuthToken = randomBytes(32).toString('hex');
  const ownerTokenPath = join(dirname(config.dbPath), 'owner.token');
  const ownerSessions = new Set();
  const seatTokens = new Map();
  const directRevisions = new Map();

  function issueOwnerSession() {
    const token = randomBytes(32).toString('hex');
    ownerSessions.add(token);
    return token;
  }

  function sessionCookieHeader(token) {
    return 'chatroom_session=' + token + '; HttpOnly; SameSite=Strict; Path=/';
  }

  function issueSeatToken(member) {
    const canonical = memberId(config, member);
    if (canonical === 'owner') throw new InputError('群主会话须通过身份验证签发。');
    let token = seatTokens.get(canonical);
    if (!token) {
      token = randomBytes(32).toString('hex');
      seatTokens.set(canonical, token);
    }
    return token;
  }

  function extractToken(request) {
    const headerToken = typeof request.headers['x-chatroom-token'] === 'string'
      ? request.headers['x-chatroom-token'].trim() : undefined;
    const cookieToken = readCookie(request.headers.cookie, 'chatroom_session');
    return headerToken || cookieToken || undefined;
  }

  function resolveAuth(request) {
    const token = extractToken(request);
    if (!token) return null;
    for (const expected of ownerSessions) {
      if (authorized(token, expected)) return 'owner';
    }
    for (const [member, expected] of seatTokens) {
      if (authorized(token, expected)) return member;
    }
    return null;
  }

  function requireAuth(auth, message = '需要有效的聊天室会话凭据。') {
    if (!auth) throw new HttpError(401, message);
    return auth;
  }

  function requireOwner(auth, message = '仅群主有权执行此操作。') {
    requireAuth(auth);
    if (auth !== 'owner') throw new HttpError(403, message);
    return 'owner';
  }

  function requireMemberScope(auth, requested, { allowUnboundPublic = false } = {}) {
    if (!auth) {
      if (allowUnboundPublic && requested === undefined) return undefined;
      throw new HttpError(401, '需要有效的聊天室会话凭据。');
    }
    if (auth === 'owner') return requested === undefined ? 'owner' : memberId(config, requested);
    if (requested !== undefined && memberId(config, requested) !== auth) {
      throw new HttpError(403, '无权以其他成员身份访问。');
    }
    return auth;
  }

  function requireDirectAccess(auth, channel) {
    if (!isDirect(channel)) return;
    requireAuth(auth);
    if (auth !== 'owner' && channel !== 'dm:' + auth) {
      throw new HttpError(403, '无权访问其他成员的私聊。');
    }
  }
  let allRevisions = 0;
  let publicRevision = 0;
  let observedVersion = store.dataVersion();
  let publishedId = store.latestId();
  let activityStamp;
  let dispatchStamp;
  let dispatchShown;
  let dispatchRevision = 0;
  let standingBy = new Set();
  let processTask;
  let watcher;
  let tasks = [];
  let port;
  let closing;
  let stopping = false;
  const dispatcher = createDispatcher(config, {
    publish: publishDispatch, spawnResponder, effectivePort: () => port ?? config.port, onError, executions: store.executions,
  });

  const connections = createConnections(config, {
    executions: store.executions, publish: publishConnections, inspect: inspectConnection, spawnProbe, connectTimeoutMs, now: clock, onError,
  });
  let connectionShown;
  let connectionSent;
  let connectionRevision = 0;

  function connectionSnapshot() {
    const snapshot = connections.snapshot();
    const stamp = JSON.stringify(snapshot);
    if (stamp !== connectionShown) {
      connectionShown = stamp;
      connectionRevision++;
    }
    return { ...snapshot, boot, revision: connectionRevision };
  }

  function publishConnections() {
    if (stopping) return;
    const snapshot = connectionSnapshot();
    if (snapshot.revision === connectionSent) return;
    connectionSent = snapshot.revision;
    broadcast('connections', snapshot);
  }

  function visibleTo(member, message) {
    return !isDirect(message.channel) || member === 'owner' || message.channel === 'dm:' + member;
  }

  function timelineRevision(member) {
    if (member === 'owner') return boot + ':' + allRevisions;
    return boot + ':' + publicRevision + ':' + (directRevisions.get('dm:' + member) ?? 0);
  }

  function markRevision(channel) {
    allRevisions++;
    if (isDirect(channel)) directRevisions.set(channel, (directRevisions.get(channel) ?? 0) + 1);
    else publicRevision++;
  }

  function broadcast(type, data, id) {
    for (const [response, member] of streams) {
      if ((type === 'message' || type === 'mutation') && !visibleTo(member, data)) continue;
      if (['dispatch', 'connections'].includes(type) && member !== 'owner') continue;
      const packet = type === 'mutation' ? { ...data, timeline_revision: timelineRevision(member) } : data;
      sendEvent(response, type, packet, id);
    }
  }

  // 每次内容变化都递增修订号；同一次运行（boot）内，修订号更大的快照更新。
  // 前端据此丢弃晚到的旧快照（例如先经 SSE 收到「失败」，后收到 POST 响应里的「启动中」）。
  function dispatchSnapshot() {
    const snapshot = { ...dispatcher.snapshot(), profiles: store.executions.profiles(), runs: store.executions.list('owner') };
    const stamp = JSON.stringify(snapshot);
    if (stamp !== dispatchShown) {
      dispatchShown = stamp;
      dispatchRevision++;
    }
    return { ...snapshot, boot, revision: dispatchRevision };
  }

  function publishDispatch() {
    const snapshot = dispatchSnapshot();
    if (snapshot.revision === dispatchStamp) return;
    dispatchStamp = snapshot.revision;
    broadcast('dispatch', snapshot);
    publishConnections();
  }

  function publishMessages(ownerAction) {
    let runId;
    let page;
    do {
      page = store.after(publishedId);
      for (const message of page) {
        publishedId = message.id;
        if (ownerAction?.id === message.id && ownerAction.target) {
          runId = dispatcher.requestProxy(message, ownerAction.target);
        } else {
          dispatcher.enqueue(message, {
            ownerAction: ownerAction?.id === message.id,
            handoff: message.via_proxy ? undefined : store.handoff(message.id),
          });
        }
        broadcast('message', message, message.id);
      }
    } while (page.length === 100);
    publishDispatch();
    return runId;
  }

  function publishActivity() {
    const stamp = JSON.stringify(currentMembers());
    if (stamp === activityStamp) return;
    activityStamp = stamp;
    broadcast('activity', {});
  }

  function currentMembers() {
    return store.members({ standingBy, watching: watcher?.healthy });
  }

  function stateFor(member) {
    return { ...store.conversations(member), members: currentMembers(), tasks, redact_names: config.redactNames };
  }

  function refreshPrograms() {
    if (processTask || !Object.keys(config.processHints).length) return processTask;
    processTask = Promise.resolve().then(() => processProbe()).then(programs => {
      if (stopping || !Array.isArray(programs)) return;
      standingBy = matchingPrograms(config.processHints, programs);
      publishActivity();
    }).catch(onError).finally(() => { processTask = undefined; });
    return processTask;
  }

  function replay(response, rawId, member) {
    if (typeof rawId !== 'string' || !/^\d+$/.test(rawId)) return;
    let id = Number(rawId);
    if (!Number.isSafeInteger(id)) return;
    let page;
    do {
      page = store.feed({ member, since_id: id, limit: 100 });
      for (const message of page.messages) {
        if (response.destroyed) return;
        sendEvent(response, 'message', message, message.id);
      }
      id = page.cursor;
    } while (page.has_more);
  }

  watcher = await startWorkspaceWatcher(config, (messages, activeTasks) => {
    if (messages.length) {
      store.postMany(messages);
      publishMessages();
      publishActivity();
    }
    if (activeTasks) {
      tasks = activeTasks;
      broadcast('tasks', tasks);
    }
  }, { onError });

  async function route(request, response) {
    for (const [key, value] of Object.entries(HEADERS)) response.setHeader(key, value);
    if (stopping) throw new HttpError(503, '聊天室正在关闭。');
    const host = request.headers.host;
    if (host !== LOOPBACK + ':' + port && host !== 'localhost:' + port &&
        !(port === 80 && (host === LOOPBACK || host === 'localhost'))) {
      throw new HttpError(403, '请使用本机的聊天室地址。');
    }
    const origin = request.headers.origin;
    if ((origin && origin !== 'http://' + host) || request.headers['sec-fetch-site'] === 'cross-site') {
      throw new HttpError(403, '聊天室只接受同源访问。');
    }
    const target = request.url;
    if (!target?.startsWith('/') || target.startsWith('//')) throw new HttpError(400, '请求地址无效。');
    const { pathname, searchParams } = new URL(target, 'http://' + host);
    const method = request.method;

    if ((method === 'GET' || method === 'HEAD') && Object.hasOwn(STATIC, pathname)) {
      const [filename, contentType] = STATIC[pathname];
      const file = await readStaticAsset(filename);
      response.writeHead(200, { 'Content-Type': contentType, 'Content-Length': file.length });
      response.end(method === 'HEAD' ? undefined : file);
      return;
    }
    if (method === 'GET' && pathname === '/api/health') {
      json(response, 200, { service: 'ai-chatroom', version: VERSION, pid: process.pid, instance: config.instanceId });
      return;
    }
    const auth = resolveAuth(request);
    if (method === 'GET' && pathname === '/api/auth/status') {
      json(response, 200, { authenticated: Boolean(auth), role: auth });
      return;
    }
    if (method === 'POST' && pathname === '/api/auth/login') {
      const input = await readJson(request);
      if (!authorized(input.token, ownerAuthToken)) throw new HttpError(401, '群主身份验证失败。');
      const session = issueOwnerSession();
      response.setHeader('Set-Cookie', sessionCookieHeader(session));
      json(response, 200, { authenticated: true, role: 'owner' });
      return;
    }
    if (method === 'POST' && pathname === '/api/auth/logout') {
      const token = extractToken(request);
      if (token) ownerSessions.delete(token);
      response.setHeader('Set-Cookie', 'chatroom_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0');
      json(response, 200, { authenticated: false, role: null });
      return;
    }
    if (method === 'GET' && pathname === '/api/state') {
      const member = requireMemberScope(auth, searchParams.has('member') ? searchParams.get('member') : undefined);
      json(response, 200, stateFor(member));
      return;
    }
    if (method === 'GET' && pathname === '/api/sync') {
      const requested = searchParams.has('member') ? searchParams.get('member') : undefined;
      const member = requested === undefined ? undefined : requireMemberScope(auth, requested);
      const { since_id, limit } = queryOptions(searchParams);
      const batch = store.feed({ member, since_id, limit });
      json(response, 200, {
        ...batch, timeline_revision: timelineRevision(member),
        ...(!batch.has_more && member ? { state: stateFor(member) } : {}),
        ...(!batch.has_more && auth === 'owner' && member === 'owner' ? { dispatch: dispatchSnapshot(), connections: connectionSnapshot() } : {}),
      });
      return;
    }
    if (method === 'GET' && pathname === '/api/tasks') {
      json(response, 200, { tasks });
      return;
    }
    if (method === 'GET' && pathname === '/api/overview') {
      requireOwner(auth);
      const parsedRows = await readTaskLogSafe(config.workspaceRoot);
      const allTasks = parsedRows ? parsedRows.reverse() : [...tasks].reverse();
      const runs = store.executions.list();
      const systemEvents = store.read({ channel: 'updates', limit: 100 }).reverse();
      const skills = await getCachedSkills(searchParams.get('refresh') === '1');
      const memberStats = {};
      const matchAssignee = (memberIdValue, assignee) => {
        const text = String(assignee || '').toLowerCase();
        if (!text) return false;
        const id = memberIdValue.toLowerCase();
        if (id === 'antigravity') return text.includes('antigravity') || text.includes('gemini');
        if (id === 'codex') return /\bcodex\b/.test(text) && !text.includes('codex-team');
        return text.includes(id);
      };
      for (const member of config.members.filter(m => m.role === 'ai')) {
        const mTasks = allTasks.filter(t => matchAssignee(member.id, t.assignee));
        const mRuns = runs.filter(r => r.member === member.id);
        const completed = mRuns.filter(r => r.status === 'completed');
        const durations = completed
          .map(r => (r.finished_at && r.started_at ? Math.max(0, r.finished_at - r.started_at) : null))
          .filter(v => v !== null);
        const avgSec = durations.length ? Math.round(durations.reduce((a, b) => a + b, 0) / durations.length / 1000) : null;
        memberStats[member.id] = {
          total_tasks: mTasks.length,
          active_tasks: mTasks.filter(t => !/^(已归档|已作废|通过)/.test(t.status)).length,
          archived_tasks: mTasks.filter(t => /^(已归档|通过)/.test(t.status)).length,
          total_runs: mRuns.length,
          completed_runs: completed.length,
          failed_runs: mRuns.filter(r => r.status === 'failed' || r.status === 'timed_out').length,
          avg_duration_sec: avgSec,
        };
      }
      json(response, 200, {
        all_tasks: allTasks,
        active_tasks: tasks,
        runs,
        system_events: systemEvents,
        member_stats: memberStats,
        skills,
      });
      return;
    }
    if (method === 'GET' && pathname === '/api/messages') {
      const query = queryOptions(searchParams);
      const around = searchParams.get('around_id');
      requireDirectAccess(auth, query.channel);
      if (around !== null) {
        if (!/^\d+$/.test(around)) throw new InputError('around_id 必须是整数。');
        const viewer = auth ? requireMemberScope(auth, query.reader) : undefined;
        json(response, 200, {
          messages: store.context({ channel: query.channel, id: Number(around), viewer, publicOnly: !auth }),
        });
        return;
      }
      if (!auth) {
        if (query.reader !== undefined) throw new HttpError(401, '需要有效的聊天室会话凭据。');
        json(response, 200, { messages: store.read(query, { publicOnly: true }) });
        return;
      }
      const publicView = !isDirect(query.channel) && query.reader === undefined;
      const viewer = publicView ? undefined : requireMemberScope(auth, query.reader);
      json(response, 200, { messages: store.read(query, publicView ? { publicOnly: true } : { viewer }) });
      if (query.reader !== undefined) publishActivity();
      return;
    }
    if (method === 'GET' && pathname === '/api/search') {
      const query = queryOptions(searchParams);
      requireDirectAccess(auth, query.channel);
      if (!auth && query.reader !== undefined) requireAuth(auth);
      const viewer = auth ? requireMemberScope(auth, query.reader) : undefined;
      json(response, 200, { messages: store.search(searchParams.get('q'), { ...query, viewer, publicOnly: !auth }) });
      return;
    }
    if (method === 'GET' && pathname === '/api/pinned') {
      const query = queryOptions(searchParams);
      requireDirectAccess(auth, query.channel);
      if (!auth && query.reader !== undefined) requireAuth(auth);
      const viewer = auth ? requireMemberScope(auth, query.reader) : undefined;
      json(response, 200, { pinned: store.pinned(viewer, query.channel, { publicOnly: !auth }) });
      return;
    }
    if (method === 'POST' && pathname === '/api/messages') {
      requireAuth(auth);
      const input = await readJson(request);
      const sender = requireMemberScope(auth, input.sender);
      if (input.via_proxy !== undefined && typeof input.via_proxy !== 'boolean') throw new InputError('via_proxy 必须是布尔值。');
      if (input.authorize_wake !== undefined && typeof input.authorize_wake !== 'boolean') {
        throw new InputError('authorize_wake 必须是布尔值。');
      }
      if (input.next_assignee !== undefined) {
        throw new HttpError(403, '无授权接力不能触发唤醒，请通过群主当前执行或群主明确派活。');
      }
      const fromChatroom = origin === 'http://' + host && request.headers['sec-fetch-site'] === 'same-origin';
      let wakeTarget;
      if (input.wake_target !== undefined) {
        if (auth !== 'owner') throw new HttpError(403, '仅群主有权发起代贴唤醒。');
        if (!fromChatroom) throw new HttpError(403, '请在聊天室中选择「代贴并唤醒」。');
        if (!config.members.some(member => member.id === sender && member.role === 'ai')) {
          throw new InputError('手动唤醒目标用于 AI 代贴。');
        }
        const channel = input.channel !== undefined ? requireChannel(config, input.channel) :
          input.dm_to !== undefined ? directChannel(config, input.dm_to) : 'general';
        wakeTarget = dispatcher.proxyTarget(input.wake_target, channel);
      }
      const { client_request_id: requestId, authorize_wake: authorizeWake, ...fields } = input;
      const viaProxy = auth === 'owner' ? (sender !== 'owner' || input.via_proxy === true) : false;
      const { message, duplicate } = store.postOnce({ ...fields, sender, via_proxy: viaProxy }, requestId, { actor: auth });
      if (duplicate) {
        const run = auth === 'owner' ? store.executions.list('owner').find(item => item.message_id === message.id) : null;
        json(response, 200, { message, duplicate: true, ...(wakeTarget ? { wake_run_id: run?.id ?? null, dispatch: dispatchSnapshot() } : {}) });
        return;
      }
      const explicitOwnerWake = auth === 'owner' && fromChatroom && (
        wakeTarget !== undefined || (sender === 'owner' && authorizeWake === true)
      );
      const wake_run_id = publishMessages(explicitOwnerWake ? { id: message.id, target: wakeTarget } : undefined);
      publishActivity();
      json(response, 201, { message, ...(wakeTarget ? { wake_run_id: wake_run_id ?? null, dispatch: dispatchSnapshot() } : {}) });
      return;
    }
    const reaction = pathname.match(/^\/api\/messages\/(\d+)\/reactions$/);
    if (method === 'POST' && reaction) {
      requireAuth(auth);
      const input = await readJson(request);
      const member = requireMemberScope(auth, input.member);
      const result = store.react(Number(reaction[1]), { ...input, member });
      markRevision(result.channel);
      const revision = timelineRevision(auth);
      broadcast('mutation', result);
      json(response, 200, { ...result, timeline_revision: revision });
      return;
    }
    const change = pathname.match(/^\/api\/messages\/(\d+)\/(edit|delete|pin)$/);
    if (method === 'POST' && change) {
      requireOwner(auth);
      const input = await readJson(request);
      const result = store.change(Number(change[1]), change[2], input);
      markRevision(result.channel);
      const revision = timelineRevision('owner');
      broadcast('mutation', result);
      if (result.action === 'delete') publishDispatch();
      if (result.action === 'delete' && !isDirect(result.channel)) await store.whenMirrored();
      json(response, 200, { ...result, timeline_revision: revision });
      return;
    }
    if (method === 'POST' && pathname === '/api/attachments') {
      requireAuth(auth);
      const bytes = await readBody(request, FILE_LIMIT, '单个文件最大 50 MiB。');
      const attachment = await saveAttachment(config, store, bytes, request.headers['x-file-name']);
      json(response, 201, { attachment });
      return;
    }
    const saving = pathname.match(/^\/api\/attachments\/([a-f0-9-]{36})\/save$/);
    if (method === 'POST' && saving) {
      requireAuth(auth);
      const input = Number(request.headers['content-length'] ?? 0) > 0 ? await readJson(request) : {};
      const viewer = requireMemberScope(auth, input.member);
      const rec = store.attachment(saving[1]);
      if (rec?.channel && isDirect(rec.channel) && viewer !== 'owner' && rec.channel !== 'dm:' + viewer) {
        throw new HttpError(403, '无权访问其他成员的私聊附件。');
      }
      json(response, 200, await saveToDownloads(config, store, saving[1], {
        reveal: input.reveal !== false, downloads: config.downloadDir,
      }));
      return;
    }
    if ((method === 'GET' || method === 'HEAD') && pathname.startsWith('/api/attachments/')) {
      const matchId = pathname.match(/\/([a-f0-9-]{36})\.[a-z0-9]+$/);
      const rec = matchId ? store.attachment(matchId[1]) : null;
      if (rec?.channel && isDirect(rec.channel)) {
        requireAuth(auth);
        const viewer = requireMemberScope(auth, searchParams.has('member') ? searchParams.get('member') : undefined);
        if (viewer !== 'owner' && rec.channel !== 'dm:' + viewer) {
          throw new HttpError(403, '无权访问其他成员的私聊附件。');
        }
      }
      const file = await loadAttachment(config, store, pathname, method === 'HEAD');
      if (!file) throw new HttpError(404, '附件不存在。');
      response.writeHead(200, {
        'Content-Type': file.mime, 'Content-Length': file.size,
        'Content-Disposition': contentDisposition(file.name, file.image),
      });
      response.end(file.data);
      return;
    }
    if (method === 'GET' && pathname === '/api/dispatch') {
      requireOwner(auth);
      json(response, 200, dispatchSnapshot());
      return;
    }
    if (method === 'GET' && pathname === '/api/connections') {
      requireOwner(auth);
      json(response, 200, connectionSnapshot());
      return;
    }
    if (method === 'POST' && pathname === '/api/connections/check') {
      requireOwner(auth);
      const input = await readJson(request);
      if (input.member !== undefined) memberId(config, input.member);
      void connections.check({ member: input.member, force: input.force === true }).catch(onError);
      json(response, 200, connectionSnapshot());
      return;
    }
    if (method === 'POST' && pathname === '/api/connections/connect') {
      requireOwner(auth);
      const input = await readJson(request);
      // 连接会用少量模型额度，只接受群主在聊天室页面上的点击。
      if (origin !== 'http://' + host || request.headers['sec-fetch-site'] !== 'same-origin') {
        throw new HttpError(403, '请在聊天室中点「连接」。');
      }
      const result = connections.connect(input);
      publishDispatch();
      json(response, 200, { ...result, connections: connectionSnapshot(), dispatch: dispatchSnapshot() });
      return;
    }
    const detail = method === 'GET' && pathname.match(/^\/api\/executions\/([0-9a-f-]{36})\/events$/i);
    if (detail) {
      const member = requireMemberScope(auth, searchParams.has('member') ? searchParams.get('member') : undefined);
      const after = Number(searchParams.get('after') ?? 0);
      json(response, 200, store.executions.events(detail[1], member, Number.isSafeInteger(after) ? after : 0));
      return;
    }
    if (method === 'GET' && pathname === '/api/executions') {
      requireAuth(auth);
      const requested = searchParams.has('member') ? searchParams.get('member') : undefined;
      const member = auth === 'owner' ? (requested ? memberId(config, requested) : undefined) : requireMemberScope(auth, requested);
      json(response, 200, { runs: store.executions.list(member, searchParams.get('channel') ?? undefined) });
      return;
    }
    if (method === 'POST' && pathname === '/api/dispatch/profile') {
      requireOwner(auth);
      store.executions.setProfile(await readJson(request));
      publishDispatch();
      json(response, 200, dispatchSnapshot());
      return;
    }
    if (method === 'POST' && pathname === '/api/dispatch/toggle') {
      requireOwner(auth);
      const input = !request.headers['content-type'] && !request.headers['transfer-encoding'] &&
        Number(request.headers['content-length'] ?? 0) === 0 ? {} : await readJson(request);
      dispatcher.toggle(input.enabled);
      json(response, 200, dispatchSnapshot());
      return;
    }
    if (method === 'POST' && pathname === '/api/dispatch/catalog') {
      requireOwner(auth);
      await store.executions.refreshCatalog(await readJson(request));
      publishDispatch();
      json(response, 200, dispatchSnapshot());
      return;
    }
    if (method === 'POST' && pathname === '/api/dispatch/relay') {
      requireOwner(auth);
      const input = await readJson(request);
      dispatcher.setRelay(input.enabled);
      json(response, 200, dispatchSnapshot());
      return;
    }
    if (method === 'POST' && pathname === '/api/dispatch/cancel') {
      requireOwner(auth);
      if (origin && origin !== 'http://' + host) throw new HttpError(403, '聊天室只接受同源停止操作。');
      const input = await readJson(request);
      const result = dispatcher.cancel(input);
      publishDispatch();
      json(response, 200, { ...result, dispatch: dispatchSnapshot() });
      return;
    }
    if (method === 'POST' && pathname === '/api/read') {
      requireAuth(auth);
      const input = await readJson(request);
      const member = requireMemberScope(auth, input.member);
      const result = store.markChannel({ ...input, member });
      publishActivity();
      json(response, 200, result);
      return;
    }
    if (method === 'POST' && pathname === '/api/internal/notify') {
      request.resume();
      if (!authorized(request.headers['x-chatroom-notify-token'], store.notifyToken)) {
        throw new HttpError(403, '内部通知凭据无效。');
      }
      publishMessages();
      publishActivity();
      response.writeHead(204);
      response.end();
      return;
    }
    if (method === 'GET' && pathname === '/api/stream') {
      const member = requireMemberScope(auth, searchParams.has('member') ? searchParams.get('member') : undefined);
      response.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        'Connection': 'keep-alive',
      });
      response.flushHeaders();
      response.write('retry: 1000\n\n');
      sendEvent(response, 'ready', {
        last_message_id: store.feed({ member }).cursor, timeline_revision: timelineRevision(member),
      });
      if (auth === 'owner' && member === 'owner') {
        sendEvent(response, 'dispatch', dispatchSnapshot());
        sendEvent(response, 'connections', connectionSnapshot());
      }
      const remembered = request.headers['last-event-id'];
      replay(response, remembered ?? searchParams.get('since_id'), member);
      if (!response.destroyed) streams.set(response, member);
      response.on('close', () => streams.delete(response));
      return;
    }
    throw new HttpError(404, '请求的页面或接口不存在。');
  }

  const server = createServer({ requestTimeout: 15_000, headersTimeout: 10_000 }, (request, response) => {
    route(request, response).catch(error => {
      if (response.headersSent || response.destroyed) {
        response.destroy();
        return;
      }
      const status = error instanceof HttpError ? error.status : error instanceof InputError ? (error.status ?? 400) : 500;
      if (status === 500) onError(error);
      json(response, status, { error: status === 500 ? '聊天室暂时无法完成请求。' : error.message });
    });
  });

  let listening = false;
  let tmpToken;
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(config.port, LOOPBACK, () => {
        server.removeListener('error', reject);
        listening = true;
        resolve();
      });
    });
    port = server.address().port;
    mkdirSync(dirname(ownerTokenPath), { recursive: true, mode: 0o700 });
    tmpToken = ownerTokenPath + '.' + process.pid + '.' + randomBytes(6).toString('hex') + '.tmp';
    writeFileSync(tmpToken, ownerAuthToken + '\n', { mode: 0o600, flag: 'wx' });
    chmodSync(tmpToken, 0o600);
    renameSync(tmpToken, ownerTokenPath);
    tmpToken = undefined;
    chmodSync(ownerTokenPath, 0o600);
  } catch (error) {
    stopping = true;
    if (tmpToken) {
      try { rmSync(tmpToken, { force: true }); } catch {}
    }
    try { connections.close(); } catch {}
    for (const response of streams.keys()) response.end();
    streams.clear();
    if (listening || server.listening) {
      try {
        const closed = new Promise(resolve => server.close(resolve));
        server.closeAllConnections();
        await closed;
      } catch {}
    }
    try { await watcher.close(); } catch {}
    try { await store.close(); } catch {}
    throw error;
  }
  try { store.executions.recover(); store.executions.pruneEvents(); } catch (error) { onError(error); }
  await refreshPrograms();
  const processes = setInterval(refreshPrograms, processIntervalMs);
  processes.unref();

  const reconcile = setInterval(() => {
    try {
      const version = store.dataVersion();
      if (version === observedVersion) return;
      publishMessages();
      publishActivity();
      observedVersion = version;
    } catch (error) {
      onError(error);
    }
  }, reconcileMs);
  reconcile.unref();

  // 计时器在休眠时停摆：两次触发之间的墙上时间明显偏长，就是刚唤醒。只作废旧状态，由打开的页面发起免费检查。
  let lastTick = clock();
  const wakeWatch = setInterval(() => {
    const at = clock();
    const gap = at - lastTick;
    lastTick = at;
    try {
      if (gap > wakeGapMs) {
        standingBy = new Set();
        connections.wake();
        void refreshPrograms();
      } else publishConnections();
    } catch (error) {
      onError(error);
    }
  }, wakeTickMs);
  wakeWatch.unref();

  let pruneTick = 0;
  const maintenance = setInterval(() => {
    try {
      publishActivity();
      store.recoverMirrors();
      if (++pruneTick % 3600 === 0) store.executions.pruneEvents();
    } catch (error) {
      onError(error);
    }
  }, 1000);
  maintenance.unref();

  const heartbeat = setInterval(() => broadcast('heartbeat', {}), 15_000);
  heartbeat.unref();

  function close() {
    closing ??= (async () => {
      stopping = true;
      clearInterval(processes);
      clearInterval(reconcile);
      clearInterval(maintenance);
      clearInterval(heartbeat);
      clearInterval(wakeWatch);
      connections.close();
      for (const response of streams.keys()) response.end();
      streams.clear();
      const closed = new Promise(resolve => server.close(resolve));
      const force = setTimeout(() => server.closeAllConnections(), 2000);
      force.unref();
      try {
        await Promise.all([watcher.close(), dispatcher.close()]);
      } finally {
        await closed;
        clearTimeout(force);
        await store.close();
      }
    })();
    return closing;
  }

  return {
    server, port, url: 'http://' + LOOPBACK + ':' + port,
    ownerAuthToken, ownerTokenPath, issueSeatToken,
    close,
  };
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const app = await startServer();
    process.stdout.write('本地协作聊天室已启动 ' + app.url + '\n');
    const stop = () => app.close().catch(error => {
      process.stderr.write(error.stack + '\n');
      process.exitCode = 1;
    });
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  } catch (error) {
    process.stderr.write('启动失败：' + error.message + '\n');
    process.exitCode = 1;
  }
}
