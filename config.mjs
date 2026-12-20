import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, posix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { responderOptions } from './responder-options.mjs';

export const PROJECT_DIR = dirname(fileURLToPath(import.meta.url));
export const LOOPBACK = '127.0.0.1';
export const VERSION = '2.6.0';

export const CHANNELS = [
  { id: 'general', name: '综合大厅', description: '日常沟通、派活讨论和成员提醒' },
  { id: 'updates', name: '数据与文件动态', description: '任务表、工作区文件和数据产出的更新' },
  { id: 'handoff', name: '任务交接与卡点', description: '上下游交接、报错求助和核对反馈' },
];

const DEFAULT_MEMBERS = [
  { id: 'owner', name: '项目主理人', badge: '主', color: '#76b8a3', role: 'owner' },
  { id: 'Antigravity', name: 'Antigravity', badge: 'AG', color: '#6ea8fe', role: 'ai' },
  { id: 'Gemini', name: 'Gemini', badge: 'G', color: '#a2b8f5', role: 'ai' },
  { id: 'Claude', name: 'Claude', badge: 'Cl', color: '#e7ad92', role: 'ai' },
  { id: 'Codex', name: 'Codex', badge: 'Cx', color: '#a7b3dd', role: 'ai' },
  { id: 'Codex-Team', name: 'Codex-Team', badge: 'CT', color: '#b7a7e8', role: 'ai' },
  { id: 'WorkBuddy', name: 'WorkBuddy', badge: 'WB', color: '#d8ba76', role: 'ai' },
  { id: 'SystemBot', name: '系统播报', badge: '系', color: '#96bacc', role: 'system' },
];

export class InputError extends Error {}

export function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function relativePath(value) {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0') ||
      posix.isAbsolute(value) || /^[A-Za-z]:|^\\/.test(value) ||
      value.split(/[\\/]/).includes('..')) {
    throw new InputError('文件和监听目录必须使用工作区内的相对路径。');
  }
  const normalized = posix.normalize(value).replace(/\/+$/, '');
  if (normalized === '.') throw new InputError('请指定具体的相对文件或目录。');
  return normalized;
}

export function memberId(config, value, { all = false } = {}) {
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (all && normalized === 'all') return 'all';
    const member = config.members.find(({ id }) => id.toLowerCase() === normalized);
    if (member) return member.id;
  }
  throw new InputError('成员标识无效。请使用预设成员或在 config.json 中添加。');
}

export function isDirect(channel) {
  return typeof channel === 'string' && channel.startsWith('dm:');
}

export function directChannel(config, value) {
  const peer = memberId(config, value);
  if (!config.members.some(member => member.id === peer && member.role === 'ai')) {
    throw new InputError('仅 AI 成员可作为私聊对象。');
  }
  return 'dm:' + peer;
}

export function requireChannel(config, id) {
  if (isDirect(id)) return directChannel(config, id.slice(3));
  if (!CHANNELS.some(channel => channel.id === id)) throw new InputError('频道不存在。');
  return id;
}

export function checkChannelAccess(member, channel) {
  if (isDirect(channel) && member !== 'owner' && (!member || channel !== 'dm:' + member)) {
    throw new InputError('只能访问本人参与的私聊。');
  }
}

function text(value, label, max) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max ||
      /[\u0000-\u001f\u007f]/.test(value)) {
    throw new InputError(label + ' 无效。');
  }
  return value.trim();
}

function readConfig(projectDir) {
  try {
    const settings = JSON.parse(readFileSync(resolve(projectDir, 'config.json'), 'utf8').replace(/^\uFEFF/, ''));
    if (!isRecord(settings)) throw new InputError('config.json 必须是一个 JSON 对象。');
    return settings;
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    if (error instanceof SyntaxError) throw new InputError('config.json 不是有效的 JSON。');
    throw error;
  }
}

function getPort(value) {
  if (!/^\d+$/.test(String(value)) || Number(value) < 1 || Number(value) > 65535) {
    throw new InputError('端口必须是 1 到 65535 之间的整数。');
  }
  return Number(value);
}

function memberSettings(members, value, label, parse) {
  if (!isRecord(value)) throw new InputError(label + ' 必须是对象。');
  const mapped = new Map();
  for (const [key, entry] of Object.entries(value)) {
    const id = memberId({ members }, key);
    if (!members.some(member => member.id === id && member.role === 'ai') || mapped.has(id)) {
      throw new InputError(label + ' 需要使用唯一的 AI 成员标识。');
    }
    mapped.set(id, parse(entry));
  }
  return Object.fromEntries(mapped);
}

function responder(entry) {
  if (!isRecord(entry) || (entry.enabled !== undefined && typeof entry.enabled !== 'boolean')) {
    throw new InputError('responders 的每一项必须包含布尔值 enabled。');
  }
  const { enabled = false, command, args = [], cwd = '{{workspace}}' } = entry;
  const rawTimeout = entry.timeoutMs === undefined ? 180_000 : entry.timeoutMs;
  const timeoutMs = rawTimeout === null ? 0 : rawTimeout;
  if (!Array.isArray(args) || args.some(arg => typeof arg !== 'string' || arg.includes('\0'))) {
    throw new InputError('唤醒命令 args 必须是字符串数组。');
  }
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > 2_147_000_000) {
    throw new InputError('唤醒命令 timeoutMs 无效。');
  }
  const executable = enabled || command !== undefined ? text(command, '唤醒命令', 4096) : undefined;
  const { sessionPattern } = entry;
  if (sessionPattern !== undefined) {
    try {
      if (typeof sessionPattern !== 'string' || sessionPattern.length > 300 || !/\(/.test(sessionPattern)) throw new Error();
      new RegExp(sessionPattern);
    } catch {
      throw new InputError('sessionPattern 必须是含一个捕获组的正则表达式字符串。');
    }
  }
  return {
    enabled, command: executable,
    args, cwd: text(cwd, '唤醒命令工作目录', 4096), timeoutMs, ...(sessionPattern ? { sessionPattern } : {}),
    ...responderOptions(entry, executable, InputError),
  };
}

function isLegacyNestedLayout(projectDir) {
  const abs = resolve(projectDir);
  const parent = dirname(abs);
  if (basename(parent) !== '工具' || basename(abs) !== 'ai-chatroom') return false;
  return existsSync(resolve(dirname(parent), '日志.md'));
}

export function loadConfig(env = process.env, { projectDir = PROJECT_DIR, homeDir = homedir() } = {}) {
  const settings = readConfig(projectDir);
  const stateDir = resolve(homeDir, '.ai-collab-chat');
  const defaultWorkspace = isLegacyNestedLayout(projectDir) ? resolve(projectDir, '../..') : resolve(projectDir);
  const workspaceRoot = resolve(projectDir, env.COLLAB_WORKSPACE || settings.workspace || defaultWorkspace);
  const workspaceKey = createHash('sha256').update(workspaceRoot).digest('hex').slice(0, 12);
  const workspaceStateDir = resolve(stateDir, 'workspaces', workspaceKey);
  const dbPath = env.CHATROOM_DB_PATH ? resolve(projectDir, env.CHATROOM_DB_PATH) : resolve(workspaceStateDir, 'chat.db');
  const attachmentRoot = env.CHATROOM_ATTACHMENTS_DIR
    ? resolve(projectDir, env.CHATROOM_ATTACHMENTS_DIR)
    : resolve(dirname(dbPath), 'attachments');
  const legacyAttachmentRoots = [...new Set([
    resolve(stateDir, 'attachments'),
    resolve(workspaceStateDir, 'attachments'),
  ])].filter(dir => dir !== attachmentRoot);
  const port = getPort(env.CHATROOM_PORT ?? settings.port ?? 3210);
  const members = DEFAULT_MEMBERS.map(member => ({ ...member }));
  members[0].name = text(settings.ownerName ?? members[0].name, '主理人昵称', 48);
  const custom = settings.members ?? [];
  if (!Array.isArray(custom)) throw new InputError('members 必须是数组。');
  const customIds = new Set();
  for (const member of custom) {
    if (!isRecord(member) || typeof member.id !== 'string' ||
        !/^[A-Za-z][A-Za-z0-9_-]{0,47}$/.test(member.id) ||
        member.id.toLowerCase() === 'all' || customIds.has(member.id.toLowerCase())) {
      throw new InputError('自定义成员的 id 必须唯一，使用英文字母开头，可包含数字、下划线和连字符。');
    }
    const existing = members.findIndex(item => item.id.toLowerCase() === member.id.toLowerCase());
    const legacyAntigravity = existing !== -1 && members[existing].id === 'Antigravity';
    if (existing !== -1 && !legacyAntigravity) throw new InputError('自定义成员与预设标识重复。');
    customIds.add(member.id.toLowerCase());
    const fallback = legacyAntigravity ? members[existing] : {};
    const color = member.color ?? fallback.color ?? '#9ab6ce';
    if (typeof color !== 'string' || !/^#[\da-f]{6}$/i.test(color)) {
      throw new InputError('成员色标必须使用 #RRGGBB 格式。');
    }
    const customMember = {
      id: member.id,
      name: text(member.name ?? member.id, '成员昵称', 48),
      badge: text(member.badge ?? fallback.badge ?? member.id.slice(0, 2), '成员徽章', 6),
      color,
      role: 'ai',
    };
    if (legacyAntigravity) members[existing] = customMember;
    else members.push(customMember);
  }
  const dirs = settings.watchDirs ?? ['任务', '产出', '核对'];
  const redactNames = settings.redactNames ?? [];
  if (!Array.isArray(dirs)) throw new InputError('watchDirs 必须是数组。');
  if (!Array.isArray(redactNames)) throw new InputError('redactNames 必须是数组。');
  const autoWake = settings.autoWake ?? true;
  if (typeof autoWake !== 'boolean') throw new InputError('autoWake 必须是布尔值。');
  const responders = memberSettings(members, settings.responders ?? {}, 'responders', responder);
  const processHints = memberSettings(members, settings.processHints ?? {}, 'processHints',
    value => text(value, '软件进程名称', 160));
  const relayLimit = settings.relayLimit ?? 2;
  if (!Number.isSafeInteger(relayLimit) || relayLimit < 0 || relayLimit > 1000) throw new InputError('relayLimit 必须是 0 到 1000 的整数。');
  const wakePrompt = settings.wakePrompt;
  if (wakePrompt !== undefined && (typeof wakePrompt !== 'string' || !wakePrompt.trim() ||
      wakePrompt.length > 6000 || wakePrompt.includes('\0'))) throw new InputError('wakePrompt 无效。');
  const boundMember = env.CHATROOM_MEMBER ?? env.CHATROOM_TARGET_MEMBER;
  return {
    port, workspaceRoot, dbPath, stateDir, members, channels: CHANNELS,
    attachmentRoot, legacyAttachmentRoots, downloadDir: resolve(homeDir, 'Downloads'), codexModelsCache: resolve(homeDir, '.codex', 'models_cache.json'), autoWake, relayLimit, responders, processHints, wakePrompt,
    boundMember: boundMember === undefined ? undefined : memberId({ members }, boundMember),
    executionId: env.CHATROOM_RUN_ID || undefined,
    handoffToken: env.CHATROOM_HANDOFF_TOKEN || undefined,
    watchDirs: [...new Set(dirs.map(relativePath))],
    redactNames: [...new Set(redactNames.map(name => text(name, '脱敏关键词', 80)))],
    instanceId: createHash('sha256').update(workspaceRoot + '\0' + dbPath).digest('hex'),
  };
}
