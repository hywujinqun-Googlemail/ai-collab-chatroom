import { constants, watch } from 'node:fs';
import { lstat, open, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { localTimestamp } from './markdown-mirror.mjs';
import { isTableSeparator, markdownCode, splitTableRow } from './web/format.mjs';

const LOG_NAME = '日志.md';
const COLUMNS = ['编号', '任务', '执行者', '状态', '更新时间', '备注'];
const HANDOFF = new Set(['已完成待核对', '需返工']);
const INACTIVE = /^(已归档|已作废|通过)/;
const IGNORED_DIRS = new Set(['_临时', '归档', '聊天室', '__pycache__', 'node_modules', '.git']);
const QUIET_MS = 1500;
const RECONCILE_MS = 2100;

function plainCell(value) {
  return value.replace(/^(\*\*|`)(.*)\1$/, '$2').trim();
}

function taskRows(source) {
  const lines = source.replace(/^\uFEFF/, '').split(/\r?\n/);
  const tasks = new Map();
  let found = false;
  for (let index = 0; index + 1 < lines.length; index++) {
    if (!lines[index].includes('|')) continue;
    const header = splitTableRow(lines[index]);
    if (header.length !== COLUMNS.length || !header.every((cell, column) => plainCell(cell) === COLUMNS[column])) continue;
    const separator = splitTableRow(lines[index + 1]);
    if (separator.length !== COLUMNS.length || !isTableSeparator(separator)) continue;
    found = true;

    for (index += 2; index < lines.length && lines[index].includes('|'); index++) {
      const cells = splitTableRow(lines[index]);
      if (cells.length !== COLUMNS.length) break;
      const [number, title, assignee, status, updatedAt, note] = cells.map(plainCell);
      if (!/^T\d{8}-\d{2,}$/i.test(number)) continue;
      const id = number.toUpperCase();
      tasks.set(id, { id, title, assignee, status, updated_at: updatedAt, note });
    }
    index--;
  }
  return found ? [...tasks.values()] : null;
}

export function parseTaskTable(source) {
  return taskRows(source) ?? [];
}

export function taskChanges(previous, next) {
  const baseline = new Map(previous.map(task => [task.id, task]));
  const messages = [];
  for (const task of next) {
    const old = baseline.get(task.id);
    const statusChanged = old?.status !== task.status;
    const assigneeChanged = old?.assignee !== task.assignee;
    const noteChanged = old?.note !== task.note;
    if (old && !statusChanged && !assigneeChanged && !noteChanged) continue;

    const display = value => markdownCode(value || '未填写');
    const header = '**' + (old ? '任务变更' : '新增任务') + '** · ' + task.id + ' ' + task.title;
    const lines = [
      header, '',
      '- 状态：' + (old && statusChanged ? display(old.status) + ' → ' : '') + display(task.status),
      '- 执行者：' + (old && assigneeChanged ? display(old.assignee) + ' → ' : '') + display(task.assignee),
      '- 备注：' + (old && noteChanged ? display(old.note) + ' → ' : '') + display(task.note),
    ];
    if (task.updated_at) lines.push('- 更新时间：' + display(task.updated_at));
    const message = {
      sender: 'SystemBot', channel: 'updates', content: lines.join('\n'),
      task_id: task.id, files: [LOG_NAME], msg_type: 'task_change',
    };
    messages.push(message);
    if (statusChanged && HANDOFF.has(task.status)) {
      messages.push({ ...message, channel: 'handoff', content: '**交接提醒** · ' + lines.join('\n') });
    }
  }
  return messages;
}

function gone(error) {
  return error.code === 'ENOENT' || error.code === 'ENOTDIR';
}

async function ifPresent(operation) {
  try {
    return await operation();
  } catch (error) {
    if (!gone(error)) throw error;
    return null;
  }
}

function fingerprint(info) {
  return [info.dev, info.ino, info.size, info.mtimeMs, info.ctimeMs].join(':');
}

function identity(info) {
  return info.dev + ':' + info.ino;
}

const MAX_LOG_BYTES = 2 * 1024 * 1024;

export async function readTaskLogSafe(root, maxBytes = MAX_LOG_BYTES) {
  const filename = join(root, LOG_NAME);
  const link = await ifPresent(() => lstat(filename));
  if (!link?.isFile() || link.size > maxBytes) return null;
  let handle;
  try {
    handle = await open(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = await handle.stat();
    if (!info.isFile() || info.size > maxBytes) return null;
    const contents = await handle.readFile({ encoding: 'utf8' });
    return taskRows(contents);
  } catch (error) {
    if (!gone(error) && error.code !== 'ELOOP') throw error;
    return null;
  } finally {
    await handle?.close();
  }
}

async function readTasks(root, lastStamp) {
  const filename = join(root, LOG_NAME);
  const link = await ifPresent(() => lstat(filename));
  if (!link?.isFile()) return lastStamp === null ? undefined : { stamp: null, rows: null };
  if (fingerprint(link) === lastStamp) return undefined;

  let handle;
  try {
    // This is the only watched path opened for contents.
    handle = await open(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const before = await handle.stat();
    if (!before.isFile()) return undefined;
    const stamp = fingerprint(before);
    const contents = await handle.readFile({ encoding: 'utf8' });
    if (fingerprint(await handle.stat()) !== stamp) return undefined;
    return { stamp, rows: taskRows(contents) };
  } catch (error) {
    if (!gone(error) && error.code !== 'ELOOP') throw error;
    return undefined;
  } finally {
    await handle?.close();
  }
}

function ignored(path) {
  return path.split('/').some(part =>
    IGNORED_DIRS.has(part) || part === '.DS_Store' || part.startsWith('~$') || /\.(tmp|bak)$/i.test(part),
  );
}

async function scanDirectory(workspace, relative, metadata) {
  const directory = join(workspace, relative);
  const entries = await ifPresent(() => readdir(directory, { withFileTypes: true }));
  for (const entry of entries ?? []) {
    const path = relative + '/' + entry.name;
    if (ignored(path) || entry.isSymbolicLink()) continue;
    const info = await ifPresent(() => lstat(join(workspace, path)));
    if (info?.isDirectory()) {
      await scanDirectory(workspace, path, metadata);
    } else if (info?.isFile()) {
      metadata.set(path, { stamp: fingerprint(info), size: info.size, mtime: info.mtimeMs });
    }
  }
}

async function scanWorkspace(config) {
  const root = config.workspaceRoot;
  const metadata = new Map();
  const directories = new Map();
  const rootInfo = await ifPresent(() => stat(root));
  if (!rootInfo?.isDirectory()) return { metadata, directories };
  directories.set('', identity(rootInfo));
  for (const relative of config.watchDirs) {
    if (ignored(relative)) continue;
    let info;
    let path = root;
    for (const segment of relative.split('/')) {
      path = join(path, segment);
      info = await ifPresent(() => lstat(path));
      if (!info?.isDirectory()) break;
    }
    if (!info?.isDirectory()) continue;
    directories.set(relative, identity(info));
    await scanDirectory(root, relative, metadata);
  }
  return { metadata, directories };
}

function fileMessages(files) {
  const rows = [...files.entries()].sort(([left], [right]) => left.localeCompare(right, 'zh-CN'));
  const messages = [];
  for (let index = 0; index < rows.length; index += 10) {
    const batch = rows.slice(index, index + 10);
    const lines = batch.map(([path, { type, size, mtime }]) => {
      const action = type === 'added' ? '新增' : '更新';
      return '- ' + action + ' ' + markdownCode(path) + ' · ' + size + ' B · ' + localTimestamp(new Date(mtime));
    });
    messages.push({
      sender: 'SystemBot', channel: 'updates', msg_type: 'data_update',
      content: ['**文件动态**', '', ...lines].join('\n'), files: batch.map(([path]) => path),
    });
  }
  return messages;
}

export async function startWorkspaceWatcher(config, publish, {
  onError = error => process.stderr.write('工作区监听：' + error.message + '\n'),
} = {}) {
  const root = config.workspaceRoot;
  const handles = new Map();
  const watchedRoots = new Set(config.watchDirs.filter(path => !ignored(path)).map(path => path.split('/')[0]));
  const pendingFiles = new Map();
  let fileBaseline = new Map();
  let logRows = [];
  let activeTasks = [];
  let logStamp = null;
  let flushAt = 0;
  let initialized = false;
  let healthy = false;
  let stopped = false;
  let timer;
  let scheduledAt = Infinity;
  let inflight;
  let rescan = false;

  function reconcileWatches(directories) {
    if (stopped) return;
    for (const [path, entry] of handles) {
      if (directories.get(path) !== entry.identity) {
        entry.handle.close();
        handles.delete(path);
      }
    }
    for (const [path, directoryId] of directories) {
      if (handles.has(path)) continue;
      try {
        const handle = watch(join(root, path), { recursive: Boolean(path), persistent: false }, (_, name) => {
          if (!name) {
            schedule(80);
            return;
          }
          if (ignored(path ? path + '/' + name : name)) return;
          if (path || name === LOG_NAME || watchedRoots.has(name.split('/')[0])) schedule(80);
        });
        handles.set(path, { handle, identity: directoryId });
        handle.on('error', () => {
          handle.close();
          if (handles.get(path)?.handle === handle) handles.delete(path);
          schedule(200);
        });
      } catch {
        // Some iCloud mounts may reject a watch. The metadata sweep still runs.
      }
    }
  }

  function observeFiles(metadata) {
    let changed = false;
    for (const [path, info] of metadata) {
      const previous = fileBaseline.get(path);
      if (previous?.stamp === info.stamp) continue;
      const type = pendingFiles.get(path)?.type ?? (previous ? 'modified' : 'added');
      pendingFiles.set(path, { ...info, type });
      changed = true;
    }
    for (const path of pendingFiles.keys()) {
      if (!metadata.has(path)) pendingFiles.delete(path);
    }
    fileBaseline = metadata;
    if (changed) flushAt = Date.now() + QUIET_MS;
  }

  async function scan() {
    const [{ metadata, directories }, log] = await Promise.all([
      scanWorkspace(config), readTasks(root, logStamp),
    ]);
    if (stopped) return;
    reconcileWatches(directories);
    if (initialized) observeFiles(metadata);
    else fileBaseline = metadata;

    const rows = log?.rows ?? logRows;
    const tasks = log ? (log.rows ?? []).filter(task => !INACTIVE.test(task.status)) : activeTasks;
    const tasksChanged = !initialized || JSON.stringify(tasks) !== JSON.stringify(activeTasks);
    const messages = initialized && log?.rows ? taskChanges(logRows, rows) : [];
    const flushFiles = pendingFiles.size && Date.now() >= flushAt;
    if (flushFiles) messages.push(...fileMessages(pendingFiles));
    if (messages.length || tasksChanged) publish(messages, tasksChanged ? tasks : undefined);

    if (flushFiles) pendingFiles.clear();
    if (log) logStamp = log.stamp;
    logRows = rows;
    activeTasks = tasks;
    initialized = true;
    healthy = true;
  }

  function scanFailed(error) {
    healthy = false;
    onError(error);
  }

  function schedule(delay) {
    const due = Date.now() + delay;
    if (stopped || due >= scheduledAt) return;
    clearTimeout(timer);
    scheduledAt = due;
    timer = setTimeout(() => {
      scheduledAt = Infinity;
      if (inflight) {
        rescan = true;
        return;
      }
      inflight = scan().catch(scanFailed).finally(() => {
        inflight = null;
        if (rescan) {
          rescan = false;
          schedule(80);
        }
        if (pendingFiles.size) schedule(Math.max(100, flushAt - Date.now()));
      });
    }, delay);
    timer.unref();
  }

  await scan().catch(scanFailed);
  const reconciliation = setInterval(() => schedule(0), RECONCILE_MS);
  reconciliation.unref();

  return {
    get healthy() { return healthy && !stopped; },
    async close() {
      stopped = true;
      clearInterval(reconciliation);
      clearTimeout(timer);
      for (const { handle } of handles.values()) handle.close();
      await inflight;
      if (pendingFiles.size) {
        // Preserve changes already observed before a normal shutdown.
        publish(fileMessages(pendingFiles));
      }
    },
  };
}
