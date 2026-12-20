import { closeSync, lstatSync, mkdirSync, openSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { markdownCode } from './web/format.mjs';

export function atomicWrite(path, contents) {
  const temporary = join(dirname(path), '.' + basename(path) + '.' + randomUUID() + '.tmp');
  const fd = openSync(temporary, 'wx', 0o600);
  try {
    // The temp file is in the destination directory so rename is atomic.
    try {
      writeFileSync(fd, contents, 'utf8');
    } finally {
      closeSync(fd);
    }
    renameSync(temporary, path);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}

export function localTimestamp(date = new Date()) {
  const pad = (number, digits = 2) => String(number).padStart(digits, '0');
  const offset = -date.getTimezoneOffset();
  const minutes = Math.abs(offset);
  return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate()) +
    'T' + pad(date.getHours()) + ':' + pad(date.getMinutes()) + ':' + pad(date.getSeconds()) +
    '.' + pad(date.getMilliseconds(), 3) + (offset >= 0 ? '+' : '-') +
    pad(Math.floor(minutes / 60)) + ':' + pad(minutes % 60);
}

function formatMessage(message, channelNames) {
  const meta = [
    '#' + message.id,
    '#' + (channelNames.get(message.channel) ?? message.channel),
    message.sender,
    message.msg_type,
    message.task_id,
    message.pinned_at && '置顶',
    message.edited_at && '已编辑',
  ].filter(Boolean).join(' · ');
  const paths = JSON.parse(message.files);
  const mentions = JSON.parse(message.mentions);
  const section = ['## ' + message.created_at + ' · ' + meta, message.content];
  if (message.reply_to !== null) section.push('引用 #' + message.reply_to);
  const imageCount = JSON.parse(message.attachments).length;
  if (imageCount) section.push('图片附件 ' + imageCount + ' 张');
  if (mentions.length) section.push('提及 ' + mentions.map(name => '@' + name).join('、'));
  if (paths.length) section.push('关联文件\n' + paths.map(path => '- ' + markdownCode(path)).join('\n'));
  return section.join('\n\n');
}

function makeDirectory(path) {
  try {
    mkdirSync(path, { mode: 0o700 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  if (!lstatSync(path).isDirectory()) throw new Error('镜像目录必须是真实目录：' + path);
}

const THROTTLE_MS = 500;

export function createMirror(db, config, transaction, onError) {
  const root = config.workspaceRoot;
  const directory = join(root, '聊天室');
  const archive = join(directory, '记录');
  const labels = new Map(config.channels.map(({ id, name }) => [id, name]));
  const publicChannels = "channel IN ('general', 'updates', 'handoff')";
  const state = db.prepare('SELECT last_message_id, flushed_at FROM mirror_state WHERE workspace = ?');
  const revision = db.prepare('SELECT last_change_id FROM mirror_revisions WHERE workspace = ?');
  const head = db.prepare('SELECT coalesce(max(id), 0) AS id FROM messages WHERE ' + publicChannels);
  const changeHead = db.prepare('SELECT coalesce(max(id), 0) AS id FROM mirror_changes');
  const days = db.prepare(`
    SELECT substr(created_at, 1, 10) AS day FROM messages WHERE ${publicChannels} AND id > ? AND id <= ?
    UNION SELECT archive_day AS day FROM mirror_changes WHERE id > ? AND id <= ? ORDER BY day
  `);
  const perDay = db.prepare(`
    SELECT * FROM messages WHERE ${publicChannels} AND deleted_at IS NULL AND substr(created_at, 1, 10) = ? AND id <= ? ORDER BY id
  `);
  const latest = db.prepare('SELECT * FROM messages WHERE ' + publicChannels + ' AND deleted_at IS NULL AND id <= ? ORDER BY id DESC LIMIT 80');
  const saveRevision = db.prepare(`
    INSERT INTO mirror_revisions(workspace, last_change_id) VALUES (?, ?)
    ON CONFLICT(workspace) DO UPDATE SET last_change_id = excluded.last_change_id
  `);
  const save = db.prepare(`
    INSERT INTO mirror_state(workspace, last_message_id, flushed_at) VALUES (?, ?, ?)
    ON CONFLICT(workspace) DO UPDATE SET last_message_id = excluded.last_message_id,
      flushed_at = excluded.flushed_at
  `);

  let timer = null;
  let idle = Promise.resolve(true);
  let complete;
  let urgent = false;

  function document(title, messages) {
    return '# ' + title + '\n\n' + messages.map(row => formatMessage(row, labels)).join('\n\n---\n\n') + '\n';
  }

  function flush() {
    // Acquire SQLite's writer lock before reading the checkpoint. All processes
    // sharing this database publish snapshots in the same order.
    return transaction(() => {
      const previous = state.get(root);
      const last = previous?.last_message_id ?? 0;
      const current = head.get().id;
      const lastChange = revision.get(root)?.last_change_id ?? 0;
      const currentChange = changeHead.get().id;
      if (current <= last && currentChange <= lastChange) return 0;
      const delay = (previous?.flushed_at ?? 0) + THROTTLE_MS - Date.now();
      if (!urgent && delay > 0) return Math.min(delay, THROTTLE_MS);

      mkdirSync(root, { recursive: true });
      makeDirectory(directory);
      makeDirectory(archive);
      for (const { day } of days.all(last, current, lastChange, currentChange)) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new Error('消息归档日期无效。');
        atomicWrite(join(archive, day + '.md'), document(day + ' 群聊记录', perDay.all(day, current)));
      }
      atomicWrite(join(directory, '最新群聊.md'), document('最新群聊 · 最近 80 条', latest.all(current).reverse()));
      save.run(root, current, Date.now());
      saveRevision.run(root, currentChange);
      return 0;
    });
  }

  function run() {
    try {
      const delay = flush();
      if (delay) {
        timer = setTimeout(run, delay);
        return;
      }
      timer = null;
      urgent = false;
      complete(true);
    } catch (error) {
      timer = null;
      urgent = false;
      onError('Markdown 镜像写入失败，消息已保存在 SQLite：' + error.message);
      complete(false);
    }
  }

  return {
    schedule(immediately = false) {
      if (timer && !immediately) return;
      if (head.get().id <= (state.get(root)?.last_message_id ?? 0) &&
          changeHead.get().id <= (revision.get(root)?.last_change_id ?? 0)) return;
      if (timer) clearTimeout(timer);
      else idle = new Promise(resolve => { complete = resolve; });
      urgent = immediately;
      timer = setTimeout(run, urgent ? 0 : THROTTLE_MS);
    },
    whenIdle: () => idle,
  };
}
