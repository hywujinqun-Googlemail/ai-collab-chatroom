import { closeSync, mkdirSync, openSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { checkChannelAccess, directChannel, InputError, isDirect, isRecord, memberId, relativePath, requireChannel } from './config.mjs';
import { createMirror, localTimestamp } from './markdown-mirror.mjs';
import { extractTaskId, findMentions } from './web/format.mjs';
import { createExecutionStore, installExecutions } from './executions.mjs';

const MESSAGE_TYPES = ['chat', 'data_update', 'task_change', 'blocker'];
const PUBLIC = "m.channel IN ('general', 'updates', 'handoff')";
const LIVE = 'm.deleted_at IS NULL';
const OLD_COLUMNS = 'id, created_at, channel, sender, content, mentions, task_id, files, msg_type';
const EXTRA_COLUMNS = ['reply_to', 'attachments', 'via_proxy', 'edited_at', 'deleted_at', 'pinned_at'];
const SELECT = `
  SELECT m.*, r.sender AS quoted_sender, substr(r.content, 1, 180) AS quoted_content FROM messages AS m
  LEFT JOIN messages AS r ON r.id = m.reply_to AND r.channel = m.channel AND r.deleted_at IS NULL
`;
const CREATE_MESSAGES = `
  CREATE TABLE messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    created_at TEXT NOT NULL,
    channel TEXT NOT NULL CHECK (
      channel IN ('general', 'updates', 'handoff') OR
      (substr(channel, 1, 3) = 'dm:' AND length(channel) BETWEEN 4 AND 51 AND
       substr(channel, 4, 1) GLOB '[A-Za-z]' AND substr(channel, 4) NOT GLOB '*[^A-Za-z0-9_-]*')
    ),
    sender TEXT NOT NULL,
    content TEXT NOT NULL,
    mentions TEXT NOT NULL CHECK (json_valid(mentions)),
    task_id TEXT,
    files TEXT NOT NULL CHECK (json_valid(files)),
    msg_type TEXT NOT NULL CHECK (msg_type IN ('chat', 'data_update', 'task_change', 'blocker')),
    reply_to INTEGER REFERENCES messages(id),
    attachments TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(attachments)),
    via_proxy INTEGER NOT NULL DEFAULT 0 CHECK (via_proxy IN (0, 1)),
    edited_at TEXT,
    deleted_at TEXT,
    pinned_at TEXT
  )
`;

function initialize(db) {
  const version = db.prepare('PRAGMA user_version').get().user_version;
  if (version > 2) throw new Error('此数据库由更新版本的聊天室写入。');
  const current = db.prepare("SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = 'messages'").get();
  const columns = new Set(db.prepare('PRAGMA table_info(messages)').all().map(column => column.name));
  if (!current) db.exec(CREATE_MESSAGES);
  else if (!current.sql.includes("'dm:'") || EXTRA_COLUMNS.some(name => !columns.has(name))) {
    const sequence = db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'messages'").get()?.seq ?? 0;
    db.exec('ALTER TABLE messages RENAME TO messages_v1');
    db.exec(CREATE_MESSAGES);
    const retained = [OLD_COLUMNS, ...EXTRA_COLUMNS.filter(name => columns.has(name))].join(', ');
    db.exec('INSERT INTO messages (' + retained + ') SELECT ' + retained + ' FROM messages_v1');
    db.exec('DROP TABLE messages_v1');
    const recorded = db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'messages'").get();
    if (!recorded && sequence) db.prepare("INSERT INTO sqlite_sequence(name, seq) VALUES ('messages', ?)").run(sequence);
    else if (recorded && recorded.seq < sequence) db.prepare("UPDATE sqlite_sequence SET seq = ? WHERE name = 'messages'").run(sequence);
  }
  db.exec(`
    CREATE INDEX IF NOT EXISTS messages_channel ON messages (channel, id);
    CREATE INDEX IF NOT EXISTS messages_task ON messages (task_id, id);
    CREATE INDEX IF NOT EXISTS messages_sender ON messages (sender, id);
    CREATE INDEX IF NOT EXISTS messages_day ON messages (substr(created_at, 1, 10), id);
    CREATE INDEX IF NOT EXISTS messages_pinned ON messages (channel, pinned_at) WHERE deleted_at IS NULL AND pinned_at IS NOT NULL;
    CREATE TABLE IF NOT EXISTS read_cursors (
      member TEXT PRIMARY KEY, last_message_id INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS channel_read_cursors (
      member TEXT NOT NULL, channel TEXT NOT NULL, last_message_id INTEGER NOT NULL,
      PRIMARY KEY (member, channel)
    );
    CREATE TABLE IF NOT EXISTS mirror_state (
      workspace TEXT PRIMARY KEY, last_message_id INTEGER NOT NULL, flushed_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS mirror_changes (
      id INTEGER PRIMARY KEY AUTOINCREMENT, archive_day TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS mirror_revisions (
      workspace TEXT PRIMARY KEY, last_change_id INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS message_handoffs (
      message_id INTEGER PRIMARY KEY REFERENCES messages(id),
      member TEXT NOT NULL,
      proof TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS message_requests (
      request_id TEXT PRIMARY KEY, message_id INTEGER NOT NULL REFERENCES messages(id), created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS message_reactions (
      message_id INTEGER NOT NULL REFERENCES messages(id), member TEXT NOT NULL,
      emoji TEXT NOT NULL, created_at TEXT NOT NULL,
      PRIMARY KEY (message_id, member, emoji)
    );
    CREATE TABLE IF NOT EXISTS attachment_records (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, mime TEXT NOT NULL, size INTEGER NOT NULL,
      url TEXT NOT NULL UNIQUE, local_path TEXT NOT NULL, channel TEXT
    );
    PRAGMA user_version = 2;
  `);
  installExecutions(db);
  db.prepare("INSERT OR IGNORE INTO settings(key, value) VALUES ('notify_token', ?)")
    .run(randomBytes(32).toString('hex'));
}

function integer(value, label, minimum = 0) {
  if (!Number.isSafeInteger(value) || value < minimum) throw new InputError(label + ' 必须是大于或等于 ' + minimum + ' 的整数。');
  return value;
}

function limitOf(value) {
  return value === undefined ? 30 : Math.min(100, integer(value, 'limit', 1));
}

function explicitTaskId(value) {
  if (typeof value !== 'string' || !/^T\d{8}-\d{2,}$/i.test(value.trim())) {
    throw new InputError('任务编号格式应为 T20261128-01。');
  }
  return value.trim().toUpperCase();
}

function fromRow(row) {
  const { quoted_sender, quoted_content, ...message } = row;
  return {
    ...message, mentions: JSON.parse(message.mentions), files: JSON.parse(message.files),
    attachments: JSON.parse(message.attachments), via_proxy: Boolean(message.via_proxy),
    reply: quoted_sender === null || quoted_sender === undefined ? null : {
      id: message.reply_to, sender: quoted_sender, content: quoted_content,
    },
  };
}

function messageContent(value, hasImage) {
  if (typeof value !== 'string' || (!value.trim() && !hasImage) || value.length > 32_000 || value.includes('\0')) {
    throw new InputError('请填写消息或添加图片，正文最多 32,000 个字符。');
  }
  return value;
}

function prepareMessage(config, input, now) {
  if (!isRecord(input)) throw new InputError('消息必须是一个 JSON 对象。');
  const { content = '', files = [], attachments = [], msg_type = 'chat', via_proxy = false } = input;
  if (!MESSAGE_TYPES.includes(msg_type)) throw new InputError('消息类型无效。');
  if (typeof via_proxy !== 'boolean') throw new InputError('via_proxy 必须是布尔值。');
  if (!Array.isArray(attachments) || attachments.length > 12) throw new InputError('每条消息最多附加 12 个附件。');
  const imageIds = attachments.map(value => {
    const id = isRecord(value) ? value.id : value;
    if (typeof id !== 'string' || !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(id)) throw new InputError('图片附件无效。');
    return id;
  });
  if (!Array.isArray(files) || files.length > 40) throw new InputError('关联文件须为数组，最多 40 项。');
  const paths = files.map(path => {
    if (typeof path !== 'string' || path.length > 4096) throw new InputError('关联文件路径无效。');
    return relativePath(path);
  });
  const body = messageContent(content, imageIds.length > 0);
  const sender = memberId(config, input.sender);
  const selected = input.channel === undefined ? undefined : requireChannel(config, input.channel);
  const direct = input.dm_to === undefined ? undefined : directChannel(config, input.dm_to);
  if (selected !== undefined && direct !== undefined && selected !== direct) {
    throw new InputError('channel 和 dm_to 必须指定同一会话。');
  }
  const channel = selected ?? direct ?? 'general';
  checkChannelAccess(sender, channel);
  return {
    created_at: localTimestamp(new Date(now())), channel, sender, content: body,
    mentions: findMentions(body, config.members),
    task_id: input.task_id === undefined ? extractTaskId(body) : explicitTaskId(input.task_id),
    files: [...new Set(paths)], msg_type, via_proxy: Number(via_proxy), attachmentIds: [...new Set(imageIds)],
    reply_to: input.reply_to == null ? null : integer(input.reply_to, 'reply_to', 1),
  };
}

function setJournalMode(db) {
  const retryTimer = new Int32Array(new SharedArrayBuffer(4));
  const finishBy = Date.now() + 5000;
  for (;;) {
    try {
      if (db.prepare('PRAGMA journal_mode = WAL').get().journal_mode !== 'wal') throw new Error('无法开启 SQLite WAL 模式。');
      return;
    } catch (error) {
      if (![5, 6].includes(error.errcode) || Date.now() >= finishBy) throw error;
      Atomics.wait(retryTimer, 0, 0, 30);
    }
  }
}

export function openStore(config, {
  now = Date.now,
  onError = message => process.stderr.write(message + '\n'),
} = {}) {
  mkdirSync(dirname(config.dbPath), { recursive: true, mode: 0o700 });
  closeSync(openSync(config.dbPath, 'a', 0o600));
  const db = new DatabaseSync(config.dbPath);
  let closing;

  function transaction(callback, write = true) {
    db.exec(write ? 'BEGIN IMMEDIATE' : 'BEGIN');
    try {
      const result = callback();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw error;
    }
  }

  try {
    db.exec('PRAGMA busy_timeout = 5000');
    setJournalMode(db);
    db.exec('PRAGMA synchronous = NORMAL');
    transaction(() => initialize(db));
  } catch (error) {
    db.close();
    throw error;
  }

  const stamp = () => localTimestamp(new Date(now()));
  const executions = createExecutionStore(db, config, transaction, now);
  const notifyToken = db.prepare("SELECT value FROM settings WHERE key = 'notify_token'").get().value;
  const insert = db.prepare(`
    INSERT INTO messages(created_at, channel, sender, content, mentions, task_id, files, msg_type, reply_to, attachments, via_proxy)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const latest = db.prepare('SELECT coalesce(max(id), 0) AS id FROM messages');
  const addHandoff = db.prepare('INSERT INTO message_handoffs(message_id, member, proof) VALUES (?, ?, ?)');
  const findHandoff = db.prepare('SELECT member, proof FROM message_handoffs WHERE message_id = ?');
  const dataVersion = db.prepare('PRAGMA data_version');
  const lastPublic = db.prepare('SELECT coalesce(max(m.id), 0) AS id FROM messages AS m WHERE ' + PUBLIC);
  const latestChannel = db.prepare('SELECT coalesce(max(id), 0) AS id FROM messages WHERE channel = ?');
  const byId = db.prepare(SELECT + ' WHERE m.id = ? AND ' + LIVE);
  const after = db.prepare(SELECT + ' WHERE m.id > ? AND ' + LIVE + ' ORDER BY m.id LIMIT 100');
  const cursor = db.prepare('SELECT last_message_id FROM read_cursors WHERE member = ?');
  const touch = db.prepare(`
    INSERT INTO read_cursors(member, last_message_id, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(member) DO UPDATE SET last_message_id = max(last_message_id, excluded.last_message_id),
      updated_at = max(updated_at, excluded.updated_at)
  `);
  const touchChannel = db.prepare(`
    INSERT INTO channel_read_cursors(member, channel, last_message_id) VALUES (?, ?, ?)
    ON CONFLICT(member, channel) DO UPDATE SET last_message_id = max(last_message_id, excluded.last_message_id)
  `);
  const activity = db.prepare(`
    SELECT m.sender, m.created_at FROM messages AS m
    JOIN (SELECT max(id) AS id FROM messages GROUP BY sender) AS latest ON m.id = latest.id
  `);
  const activityReaders = db.prepare('SELECT member, updated_at FROM read_cursors');
  const findImage = db.prepare('SELECT id, name, mime, size, url, local_path, channel FROM attachment_records WHERE id = ?');
  const claimImage = db.prepare('UPDATE attachment_records SET channel = ? WHERE id = ? AND channel IS NULL');
  const addImage = db.prepare('INSERT INTO attachment_records(id, name, mime, size, url, local_path) VALUES (?, ?, ?, ?, ?, ?)');
  const invalidate = db.prepare('INSERT INTO mirror_changes(archive_day) VALUES (?)');
  const mirror = createMirror(db, config, transaction, onError);
  mirror.schedule();

  function view(member) {
    if (member === 'owner') return { sql: '1', args: [] };
    if (!member || member === 'SystemBot') return { sql: PUBLIC, args: [] };
    return { sql: '(' + PUBLIC + ' OR m.channel = ?)', args: ['dm:' + member] };
  }

  function withReactions(rows) {
    if (!rows.length) return rows;
    const grouped = new Map(rows.map(row => [row.id, []]));
    const reactions = db.prepare('SELECT message_id, emoji, member FROM message_reactions WHERE message_id IN (' +
      rows.map(() => '?').join(',') + ') ORDER BY emoji, member').all(...rows.map(row => row.id));
    for (const { message_id, emoji, member } of reactions) {
      const groups = grouped.get(message_id);
      let group = groups.find(item => item.emoji === emoji);
      if (!group) groups.push(group = { emoji, members: [], count: 0 });
      group.members.push(member);
      group.count++;
    }
    return rows.map(row => ({ ...row, reactions: grouped.get(row.id) }));
  }

  function query(conditions, args, { order = 'm.id DESC', limit = 30 } = {}) {
    return withReactions(db.prepare(SELECT + ' WHERE ' + [LIVE, ...conditions].join(' AND ') + ' ORDER BY ' + order + ' LIMIT ?')
      .all(...args, limit).map(fromRow));
  }

  function feed({ member: input, since_id, limit: requested } = {}) {
    const member = input === undefined ? undefined : memberId(config, input);
    const since = since_id === undefined ? undefined : integer(since_id, 'since_id');
    const limit = limitOf(requested);
    const access = view(member);
    return transaction(() => {
      const { id: head } = db.prepare('SELECT coalesce(max(m.id), 0) AS id FROM messages AS m WHERE ' + access.sql)
        .get(...access.args);
      // Seed from the visible high-water mark, including withdrawn rows. A welcome
      // snapshot never turns existing messages into desktop notifications.
      if (since === undefined) return { cursor: head, messages: [], has_more: false };
      const messages = query([access.sql, 'm.id > ?', 'm.id <= ?'], [...access.args, since, head],
        { order: 'm.id', limit: limit + 1 });
      const has_more = messages.length > limit;
      if (has_more) messages.pop();
      return { cursor: has_more ? messages.at(-1).id : Math.max(since, head), messages, has_more };
    }, false);
  }

  function pinned(member, channel, { publicOnly = false } = {}) {
    const actor = publicOnly ? undefined : member;
    const access = view(actor);
    const conditions = ['m.pinned_at IS NOT NULL', access.sql];
    if (channel !== undefined) {
      const canonical = requireChannel(config, channel);
      checkChannelAccess(actor, canonical);
      conditions.push('m.channel = ?');
      access.args.push(canonical);
    }
    return withReactions(db.prepare(SELECT + ' WHERE ' + [LIVE, ...conditions].join(' AND ') + ' ORDER BY m.pinned_at DESC, m.id DESC')
      .all(...access.args).map(fromRow));
  }

  // 同一次发送（含断线后的重发）只入库一次；重复请求须通过身份与会话权限校验后才返回原消息，由调用方跳过派单。
  function postOnce(input, requestId, { actor } = {}) {
    if (requestId === undefined) return { message: postMany([input])[0], duplicate: false };
    if (typeof requestId !== 'string' || !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(requestId)) throw new InputError('client_request_id 无效。');
    const known = db.prepare('SELECT message_id FROM message_requests WHERE request_id = ?').get(requestId);
    if (known) {
      if (!isRecord(input)) throw new InputError('消息必须是一个 JSON 对象。');
      const sender = memberId(config, input.sender);
      const viewer = actor === undefined ? sender : memberId(config, actor);
      const selected = input.channel === undefined ? undefined : requireChannel(config, input.channel);
      const direct = input.dm_to === undefined ? undefined : directChannel(config, input.dm_to);
      if (selected !== undefined && direct !== undefined && selected !== direct) {
        throw new InputError('channel 和 dm_to 必须指定同一会话。');
      }
      const targetChannel = selected ?? direct ?? 'general';
      const meta = db.prepare('SELECT channel, sender, deleted_at FROM messages WHERE id = ?').get(known.message_id);
      if (!meta) throw Object.assign(new InputError('无权复用其他会话的请求标识。'), { status: 403 });
      try {
        checkChannelAccess(viewer, meta.channel);
      } catch {
        throw Object.assign(new InputError('无权复用其他会话的请求标识。'), { status: 403 });
      }
      if (meta.channel !== targetChannel || (viewer !== 'owner' && meta.sender !== viewer)) {
        throw Object.assign(new InputError('请求标识已被其他会话或身份使用。'), { status: 403 });
      }
      const row = byId.get(known.message_id);
      if (!row) throw new InputError('这条消息已发送，之后被撤回。');
      return { message: withReactions([fromRow(row)])[0], duplicate: true };
    }
    db.prepare('DELETE FROM message_requests WHERE created_at < ?').run(now() - 7 * 24 * 3600_000);
    return { message: postMany([input], undefined, requestId)[0], duplicate: false };
  }

  function postMany(inputs, handoff, requestId) {
    const messages = inputs.map(input => prepareMessage(config, input, now));
    const posted = transaction(() => messages.map(message => {
      if (message.reply_to !== null && byId.get(message.reply_to)?.channel !== message.channel) {
        throw new InputError('引用的消息须属于当前会话且仍可见。');
      }
      const images = message.attachmentIds.map(id => {
        const image = findImage.get(id);
        if (!image || (image.channel !== null && image.channel !== message.channel)) {
          throw new InputError('附件不存在或属于其他会话。');
        }
        claimImage.run(message.channel, id);
        const { channel, ...metadata } = image;
        return metadata;
      });
      const result = insert.run(
        message.created_at, message.channel, message.sender, message.content, JSON.stringify(message.mentions),
        message.task_id, JSON.stringify(message.files), message.msg_type, message.reply_to,
        JSON.stringify(images), message.via_proxy,
      );
      if (requestId) db.prepare('INSERT INTO message_requests(request_id, message_id, created_at) VALUES (?, ?, ?)')
        .run(requestId, result.lastInsertRowid, now());
      if (handoff) addHandoff.run(result.lastInsertRowid, handoff.member, handoff.proof);
      const posted = withReactions([fromRow(byId.get(result.lastInsertRowid))])[0];
      executions.linkReply(posted);
      return posted;
    }));
    if (posted.some(message => !isDirect(message.channel))) mirror.schedule();
    return posted;
  }

  function markRows(member, rows, channel) {
    let publicMax = 0;
    if (channel) {
      touchChannel.run(member, channel, rows.at(-1)?.id ?? 0);
    } else {
      const privateMax = new Map();
      for (const row of rows) {
        if (isDirect(row.channel)) privateMax.set(row.channel, row.id);
        else publicMax = row.id;
      }
      for (const [session, id] of privateMax) touchChannel.run(member, session, id);
    }
    touch.run(member, publicMax, now());
  }

  function read(options = {}, { viewer, publicOnly = false } = {}) {
    if (!isRecord(options)) throw new InputError('查询参数必须是一个 JSON 对象。');
    const { task_id, mention, since_id, before_id, reader, message_id } = options;
    const member = reader === undefined ? undefined : memberId(config, reader);
    const actor = publicOnly ? undefined : (viewer ?? member);
    const { sql, args } = view(actor);
    const clauses = [sql];
    let channel;
    if (options.channel !== undefined) {
      channel = requireChannel(config, options.channel);
      checkChannelAccess(actor, channel);
      clauses.push('m.channel = ?');
      args.push(channel);
    }
    if (task_id !== undefined) {
      clauses.push('m.task_id = ?');
      args.push(explicitTaskId(task_id));
    }
    if (mention !== undefined) {
      clauses.push('EXISTS (SELECT 1 FROM json_each(m.mentions) WHERE value = ?)');
      const name = typeof mention === 'string' ? mention.trim().replace(/^@/, '') : mention;
      args.push(memberId(config, name, { all: true }));
    }
    if (since_id !== undefined) {
      clauses.push('m.id > ?');
      args.push(integer(since_id, 'since_id'));
    }
    if (before_id !== undefined) {
      clauses.push('m.id < ?');
      args.push(integer(before_id, 'before_id', 1));
    }
    if (message_id !== undefined) {
      clauses.push('m.id = ?');
      args.push(integer(message_id, 'message_id', 1));
    }
    const limit = limitOf(options.limit);
    function run() {
      const rows = query(clauses, args, { limit }).reverse();
      if (member) {
        if (task_id === undefined && mention === undefined && before_id === undefined && message_id === undefined) markRows(member, rows, channel);
        else touch.run(member, 0, now());
      }
      return rows;
    }
    return member ? transaction(run) : run();
  }

  const channelCursor = `m.id > coalesce((
    SELECT last_message_id FROM channel_read_cursors c WHERE c.member = ? AND c.channel = m.channel
  ), 0)`;

  function unread(options, { viewer, publicOnly = false } = {}) {
    if (!isRecord(options)) throw new InputError('查询参数必须是一个 JSON 对象。');
    const member = viewer !== undefined ? memberId(config, viewer) : memberId(config, options.member);
    const limit = limitOf(options.limit);
    const mark = options.mark_read === undefined ? true : options.mark_read;
    if (typeof mark !== 'boolean') throw new InputError('mark_read 必须是布尔值。');

    return transaction(() => {
      const last = cursor.get(member)?.last_message_id ?? 0;
      const head = lastPublic.get().id;
      const publicConditions = [PUBLIC, channelCursor, 'm.id > ?', 'm.id <= ?'];
      const allPublicArgs = [member, last, head];
      const priority = 'EXISTS (SELECT 1 FROM json_each(m.mentions) WHERE value IN (?, \'all\'))';
      const mentions = query([...publicConditions, priority], [...allPublicArgs, member], { order: 'm.id', limit: limit + 1 });
      const moreMentions = mentions.length > limit;
      if (moreMentions) mentions.pop();
      const through = moreMentions ? mentions.at(-1).id : head;
      const publicArgs = [member, last, through];
      const updates = query([...publicConditions, "(m.channel = 'updates' OR m.msg_type IN ('data_update', 'task_change'))"],
        publicArgs, { limit }).reverse().map(row => ({
        id: row.id, created_at: row.created_at, channel: row.channel, sender: row.sender,
        task_id: row.task_id, msg_type: row.msg_type, files: row.files, summary: row.content.trim().slice(0, 700),
      }));
      const count = (clauses, args) => db.prepare('SELECT count(*) AS n FROM messages AS m WHERE ' +
        [LIVE, ...clauses].join(' AND ')).get(...args).n;
      let total = count(publicConditions, allPublicArgs);
      let direct_messages = [];
      let moreDirect = false;
      if (!publicOnly) {
        const scope = view(member);
        const privateConditions = ["m.channel LIKE 'dm:%'", scope.sql, channelCursor, 'm.sender <> ?'];
        const privateArgs = [...scope.args, member, member];
        total += count(privateConditions, privateArgs);
        direct_messages = query(privateConditions, privateArgs, { order: 'm.id', limit: limit + 1 });
        moreDirect = direct_messages.length > limit;
        if (moreDirect) direct_messages.pop();
        if (mark) markRows(member, direct_messages);
      }
      touch.run(member, mark ? through : last, now());
      return {
        member, direct_messages, messages: query(publicConditions, publicArgs, { limit }).reverse(), mentions, updates,
        pinned: pinned(publicOnly ? undefined : member, undefined, { publicOnly }),
        previous_cursor: last, last_message_id: mark ? through : last,
        latest_message_id: publicOnly ? head : latest.get().id,
        unread_count: total, has_more_mentions: moreMentions, has_more_direct_messages: moreDirect,
      };
    });
  }

  function markChannel({ member: input = 'owner', channel: requested, last_message_id }) {
    const member = memberId(config, input);
    const id = integer(last_message_id, 'last_message_id');
    const channel = requireChannel(config, requested);
    checkChannelAccess(member, channel);
    return transaction(() => {
      const through = Math.min(id, latestChannel.get(channel).id);
      touch.run(member, 0, now());
      touchChannel.run(member, channel, through);
      const row = db.prepare('SELECT last_message_id FROM channel_read_cursors WHERE member = ? AND channel = ?')
        .get(member, channel);
      return { member, channel, last_message_id: row.last_message_id };
    });
  }

  function members({ standingBy = new Set(), watching = false } = {}) {
    const posted = new Map(activity.all().map(row => [row.sender, row.created_at]));
    const readers = new Map(activityReaders.all().map(row => [row.member, row.updated_at]));
    const at = now();
    return config.members.map(member => {
      const last_post_at = posted.get(member.id) ?? null;
      const last_read_at = readers.get(member.id) ?? null;
      const last_active_at = Math.max(last_post_at ? Date.parse(last_post_at) : 0, last_read_at ?? 0) || null;
      let presence = 'offline';
      if (member.role === 'system') presence = watching ? 'watching' : 'offline';
      else if (last_active_at !== null && at - last_active_at <= 600_000) presence = 'active';
      else if (standingBy.has(member.id)) presence = 'standby';
      return { ...member, last_post_at, last_read_at, last_active_at, presence };
    });
  }

  function channelCounts(input) {
    const member = memberId(config, input);
    const access = view(member);
    const result = transaction(() => db.prepare(`
      SELECT m.channel, count(*) AS n, min(m.id) AS first_unread_id FROM messages AS m
      WHERE ${LIVE} AND ${access.sql} AND ${channelCursor}
        AND ((${PUBLIC} AND m.id > ?) OR (m.channel LIKE 'dm:%' AND m.sender <> ?))
      GROUP BY m.channel
    `).all(...access.args, member, cursor.get(member)?.last_message_id ?? 0, member), false);
    return new Map(result.map(row => [row.channel, { unread: row.n, first_unread_id: row.first_unread_id }]));
  }

  function conversations(input = 'owner') {
    const member = memberId(config, input);
    const counts = channelCounts(member);
    const access = view(member);
    const latest = db.prepare(`
      SELECT m.channel, m.sender, m.created_at, substr(m.content, 1, 160) AS content,
        json_array_length(m.attachments) AS attachment_count
      FROM messages m JOIN (
        SELECT channel, max(id) AS id FROM messages WHERE deleted_at IS NULL GROUP BY channel
      ) recent ON recent.id = m.id WHERE ${access.sql}
    `).all(...access.args);
    const previews = new Map(latest.map(({ channel, ...message }) => [channel, message]));
    const countsFor = channel => counts.get(channel) ?? { unread: 0, first_unread_id: null };
    const channels = config.channels.map(channel => ({ ...channel, ...countsFor(channel.id), last_message: previews.get(channel.id) ?? null }));
    const private_channels = config.members.filter(peer => peer.role === 'ai' && (member === 'owner' || member === peer.id))
      .map(peer => ({
        id: 'dm:' + peer.id, peer: peer.id, name: '私聊 · ' + peer.name,
        description: '与 ' + peer.name + ' 的一对一会话', ...countsFor('dm:' + peer.id),
        last_message: previews.get('dm:' + peer.id) ?? null,
      }));
    return { channels, private_channels };
  }

  function context({ id: input, channel: requested, viewer = 'owner', publicOnly = false }) {
    const id = integer(input, 'around_id', 1);
    const channel = requireChannel(config, requested);
    const actor = publicOnly ? undefined : viewer;
    checkChannelAccess(actor, channel);
    const row = byId.get(id);
    if (!row || row.channel !== channel) throw new InputError('这条消息在当前会话中不可见。');
    const older = query(['m.channel = ?', 'm.id < ?'], [channel, id], { limit: 17 }).reverse();
    const newer = query(['m.channel = ?', 'm.id > ?'], [channel, id], { order: 'm.id', limit: 17 });
    return [...older, ...withReactions([fromRow(row)]), ...newer];
  }

  function search(text, { channel, limit, viewer = 'owner', publicOnly = false } = {}) {
    if (typeof text !== 'string' || !text.trim() || text.length > 300) throw new InputError('请输入最多 300 个字符的关键词。');
    const actor = publicOnly ? undefined : viewer;
    const access = view(actor);
    const conditions = [access.sql, "instr(lower(m.content || ' ' || coalesce(m.task_id, '') || ' ' || m.files), lower(?)) > 0"];
    const args = [...access.args, text.trim()];
    if (channel !== undefined) {
      const canonical = requireChannel(config, channel);
      checkChannelAccess(actor, canonical);
      conditions.push('m.channel = ?');
      args.push(canonical);
    }
    return query(conditions, args, { limit: limitOf(limit) });
  }

  function change(id, action, input) {
    integer(id, 'id', 1);
    const result = transaction(() => {
      const old = byId.get(id);
      if (!old) throw new InputError('消息已经撤回或不存在。');
      if (action === 'edit') {
        const content = messageContent(input.content, JSON.parse(old.attachments).length > 0);
        db.prepare('UPDATE messages SET content = ?, mentions = ?, task_id = ?, edited_at = ? WHERE id = ?').run(
          content, JSON.stringify(findMentions(content, config.members)),
          input.task_id === undefined ? extractTaskId(content) ?? old.task_id : explicitTaskId(input.task_id),
          stamp(), id,
        );
      } else if (action === 'delete') {
        db.prepare('UPDATE messages SET deleted_at = ?, pinned_at = NULL WHERE id = ?').run(stamp(), id);
      } else if (action === 'pin') {
        if (typeof input.pinned !== 'boolean') throw new InputError('pinned 必须是布尔值。');
        db.prepare('UPDATE messages SET pinned_at = ? WHERE id = ?').run(input.pinned ? old.pinned_at ?? stamp() : null, id);
      } else {
        throw new InputError('未知的消息操作。');
      }
      if (!isDirect(old.channel)) invalidate.run(old.created_at.slice(0, 10));
      const updated = byId.get(id);
      return { action, id, channel: old.channel, message: updated ? withReactions([fromRow(updated)])[0] : null };
    });
    if (!isDirect(result.channel)) mirror.schedule(action === 'delete');
    return result;
  }

  function react(id, input) {
    integer(id, 'id', 1);
    const member = memberId(config, input.member ?? 'owner');
    const emoji = input.emoji;
    if (!['✅', '👀', '❓'].includes(emoji)) throw new InputError('回应表情无效。');
    return transaction(() => {
      const row = byId.get(id);
      if (!row || (isDirect(row.channel) && member !== 'owner' && row.channel !== 'dm:' + member)) {
        throw Object.assign(new InputError('消息不存在或无权查看。'), { status: 404 });
      }
      const removed = db.prepare('DELETE FROM message_reactions WHERE message_id = ? AND member = ? AND emoji = ?')
        .run(id, member, emoji).changes;
      if (!removed) db.prepare('INSERT INTO message_reactions(message_id, member, emoji, created_at) VALUES (?, ?, ?, ?)')
        .run(id, member, emoji, stamp());
      return { action: 'reaction', id, channel: row.channel, message: withReactions([fromRow(row)])[0] };
    });
  }

  return {
    post: (input, handoff) => postMany([input], handoff)[0], postOnce, postMany, read, unread, markChannel, members, conversations, executions,
    channels: member => conversations(member).channels, context, search, change, react, pinned, notifyToken,
    registerAttachment: ({ id, name, mime, size, url, local_path }) => addImage.run(id, name, mime, size, url, local_path),
    attachment: id => findImage.get(id),
    handoff: id => findHandoff.get(id),
    latestId: () => latest.get().id, after: id => withReactions(after.all(id).map(fromRow)), feed,
    dataVersion: () => dataVersion.get().data_version,
    recoverMirrors: mirror.schedule, whenMirrored: mirror.whenIdle,
    close() {
      closing ??= mirror.whenIdle().finally(() => db.close());
      return closing;
    },
  };
}
