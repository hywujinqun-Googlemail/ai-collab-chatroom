import { extractTaskId, formatSummary, isStaleDispatch, renderMarkdown } from './format.mjs';
import { createRealtimeSession } from './connection.mjs';

const byId = id => document.getElementById(id);
const timeline = byId('timeline');
const messageList = byId('messages');
const draft = byId('draft');
const filePaths = byId('file-paths');
const messageType = byId('message-type');
const mentionSelect = byId('mention-select');
const senderSelect = byId('sender-select');
const proxySelect = byId('proxy-target');
const sendButton = byId('send');
const sendWakeButton = byId('send-wake');
const authOverlay = byId('auth-overlay');
const authForm = byId('auth-form');
const authTokenInput = byId('auth-token');
const authError = byId('auth-error');
const authSubmit = byId('auth-submit');
const authHint = byId('auth-hint');
let authRequired = false;
let authSubmitting = false;
const filter = byId('task-filter');
const filterError = byId('filter-error');
const moreButton = byId('history-more');
const jumpButton = byId('jump-latest');
const unreadButton = byId('jump-unread');
const connection = byId('connection');
const realtimeToggle = byId('realtime-toggle');
const dialog = byId('summary-dialog');
const summaryPreview = byId('summary-preview');
const summaryCount = byId('summary-count');
const summaryScope = byId('summary-scope');
const summaryRedact = byId('summary-redact');
const summaryKeywords = byId('summary-keywords');
const summaryCopy = byId('summary-copy');
const summaryStatus = byId('summary-status');
const composer = byId('composer');
const composerBox = byId('composer-box');
const imageInput = byId('image-input');

const PAGE_SIZE = 35;
const REALTIME_SETTING = 'ai-chatroom.realtime';
const MOTION_SETTING = 'ai-chatroom.motion';
const IMAGE_LIMIT = 10 * 1024 * 1024;
const IMAGE_URL = /^\/api\/attachments\/\d{4}-\d{2}\/[a-f0-9-]+\.(png|jpg|webp|gif)$/;
const FILE_LIMIT = 50 * 1024 * 1024;
const IMAGE_NAME = /\.(png|jpe?g|webp|gif)$/i;
const DOCUMENT_NAME = /\.(pdf|xlsx|xlsm|xls|docx|doc)$/i;
const ACTIVE_RUN = ['queued', 'starting', 'running'];
const NATIVE_SHELL = Boolean(window.webkit?.messageHandlers?.nativeApp);
const TYPE_NAMES = { data_update: '数据更新', task_change: '任务变更', blocker: '卡点求助' };
const shortDate = new Intl.DateTimeFormat('zh-CN', {
  month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false,
});
const fullDate = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'medium' });
const state = {
  channel: 'general', task: '', channels: [], direct: [], members: [], tasks: [], messages: [], redactNames: [],
  focusId: null, dispatch: { enabled: false, responders: [], running: [], queued: [], errors: [], profiles: [], runs: [] },
};
const channels = new Map();
const memberRows = new Map();
const drafts = new Map();
const readThrough = new Map();
const executionTimes = [];
let revision = 0;
let loading = false;
let historyReady = false;
let paging = false;
let hasMore = false;
let newMessages = false;
let toastTimer;
let formComposing = false;
let stateTimer;
let statePending = false;
let stateAgain = false;
let summaryRevision = 0;
let searchRevision = 0;
let pinRevision = 0;
let sending = false;
let pendingDeletion;
let nativeBadgeCount;
let nativeMessageId = 0;
let timelineStamp;
let pendingTimelineRefresh = false;
let proxyOptions;
let realtimeEnabled = true;
let motionEnabled = !matchMedia('(prefers-reduced-motion: reduce)').matches;
let unreadId = null;
let unreadInitialized = false;
let initialLoadCompleted = false;
let highlightedUntil = 0;
let dispatchInitialized = false;
try {
  realtimeEnabled = window.localStorage?.getItem(REALTIME_SETTING) !== 'off';
  const savedMotion = window.localStorage?.getItem(MOTION_SETTING);
  if (savedMotion === 'on' || savedMotion === 'off') motionEnabled = savedMotion === 'on';
} catch {
  // A native WebView can disable browser storage.
}
const dismissedWakeErrors = new Map();
const PENDING_PROFILES = 'ai-chatroom.pending-profiles';
const RESTART_DRAFTS = 'ai-chatroom.restart-drafts';
const SEAT_STATES = {
  connected: '已连接', busy: '执行中', ready: '可接活', starting: '启动中',
  unknown: '待确认', failed: '连接失败', disconnected: '已断开',
};
let seats = { members: [] };
let service = { mode: 'connecting', last_response_at: null, reason: null };
let connecting = new Set();
let lastAutoCheck = 0;
let checkNeeded = false;
let flushing = false;
const seatChips = new Map();

const isDirect = channel => channel.startsWith('dm:');
const memberName = id => state.members.find(member => member.id === id)?.name ?? id;
const sessionName = id => [...state.channels, ...state.direct].find(channel => channel.id === id)?.name ?? id;

function setMotion(enabled, save = true) {
  motionEnabled = enabled;
  document.documentElement?.setAttribute('data-motion', enabled ? 'on' : 'off');
  byId('motion-toggle').checked = enabled;
  if (save) {
    try { window.localStorage?.setItem(MOTION_SETTING, enabled ? 'on' : 'off'); } catch {}
  }
}
setMotion(motionEnabled, false);

function firstUnread(channel = state.channel) {
  return [...state.channels, ...state.direct].find(item => item.id === channel)?.first_unread_id ?? null;
}

function element(tag, className, value) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (value !== undefined) node.textContent = value;
  return node;
}

function requestId() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  const hex = [...bytes].map(value => value.toString(16).padStart(2, '0')).join('');
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}

function showAuthGate(message) {
  authRequired = true;
  if (typeof session !== 'undefined') session.close();
  if (authOverlay) authOverlay.hidden = false;
  if (authError) {
    authError.textContent = message || '';
    authError.hidden = !message;
  }
  if (authTokenInput) authTokenInput.focus?.();
}

function hideAuthGate() {
  authRequired = false;
  if (authOverlay) authOverlay.hidden = true;
  if (authError) {
    authError.textContent = '';
    authError.hidden = true;
  }
}

async function api(path, input, timeout) {
  const options = input === undefined ? undefined : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input),
  };
  if (options && timeout) options.signal = AbortSignal.timeout(timeout);
  let result;
  let data;
  try {
    result = await fetch(path, options);
    data = await result.json();
  } catch {
    throw Object.assign(new Error('没有收到本地服务的回应。'), { offline: true });
  }
  if (result.status === 401) {
    if (path !== '/api/auth/login') showAuthGate('会话已失效或服务已重启，请重新输入本机令牌。');
    throw Object.assign(new Error(data.error || '需要群主身份验证。'), { status: 401, unauthorized: true });
  }
  if (!result.ok) throw new Error(data.error || '请求失败。');
  return data;
}

function announce(value) {
  const toast = byId('toast');
  toast.textContent = value;
  toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toast.hidden = true; }, 3500);
}

function postToNative(payload) {
  try {
    window.webkit?.messageHandlers?.nativeApp?.postMessage(payload);
  } catch {
    // The standalone page can continue if the native window is closing.
  }
}

function nativeBadge() {
  const count = [...state.channels, ...state.direct].reduce((sum, channel) => sum + channel.unread, 0);
  if (count === nativeBadgeCount) return;
  nativeBadgeCount = count;
  postToNative({ type: 'badge', count });
}

function notifyNative(message) {
  if (message.id <= nativeMessageId) return;
  nativeMessageId = message.id;
  if (message.sender === 'owner' || message.via_proxy) return;
  if (!isDirect(message.channel) && message.channel !== 'handoff' && message.msg_type !== 'blocker' &&
      !message.mentions.includes('owner') && !message.mentions.includes('all')) return;
  postToNative({
    type: 'notify', title: memberName(message.sender) + ' · ' + sessionName(message.channel),
    body: message.content.trim().replace(/\s+/g, ' ').slice(0, 220) || '发送了图片',
  });
}

async function copy(value) {
  try {
    await navigator.clipboard.writeText(value);
    return true;
  } catch {
    const temporary = element('textarea', 'sr-only');
    temporary.value = value;
    temporary.readOnly = true;
    const previous = document.activeElement;
    (document.querySelector('dialog[open]') ?? document.body).append(temporary);
    temporary.select();
    temporary.setSelectionRange(0, value.length);
    try {
      return document.execCommand('copy');
    } catch {
      return false;
    } finally {
      temporary.remove();
      previous?.focus({ preventScroll: true });
    }
  }
}

function drawChannels() {
  const wrapper = byId('channels');
  const filterText = byId('conversation-search').value.trim().toLocaleLowerCase();
  for (const channel of state.channels) {
    if (!channels.has(channel.id)) {
      const button = element('button', 'channel-button');
      button.type = 'button';
      const hash = element('span', 'channel-hash', { general: '群', updates: '文', handoff: '任' }[channel.id] ?? '#');
      hash.setAttribute('aria-hidden', 'true');
      hash.dataset.channel = channel.id;
      const info = element('span', 'session-info');
      const label = element('span', 'channel-label');
      const preview = element('span', 'session-preview');
      info.append(label, preview);
      const meta = element('span', 'session-meta');
      const time = element('time', 'session-time');
      const count = element('span', 'unread-count');
      meta.append(time, count);
      button.append(hash, info, meta);
      button.addEventListener('click', () => openConversation(channel.id));
      wrapper.append(button);
      channels.set(channel.id, { button, label, preview, time, count });
    }
    const { button, label, preview, time, count } = channels.get(channel.id);
    label.textContent = channel.name;
    preview.textContent = conversationPreview(channel);
    time.textContent = conversationTime(channel.last_message?.created_at);
    button.hidden = Boolean(filterText) && ![channel.id, channel.name, channel.description].join(' ').toLocaleLowerCase().includes(filterText);
    count.textContent = channel.unread > 99 ? '99+' : channel.unread;
    count.hidden = channel.unread === 0;
    count.setAttribute('aria-label', channel.unread + ' 条未读');
    button.setAttribute('aria-current', channel.id === state.channel ? 'page' : 'false');
  }
  const selected = [...state.channels, ...state.direct].find(channel => channel.id === state.channel);
  if (selected) {
    byId('channel-name').textContent = selected.name;
    byId('channel-description').textContent = selected.description;
    byId('session-icon').textContent = isDirect(selected.id) ? '@' : '#';
    document.title = selected.name + ' · 本地 AI 协作聊天室';
  }
  const tag = byId('filter-tag');
  tag.hidden = !state.task;
  tag.textContent = state.task + ' ×';
}

function avatar(member) {
  const badge = element('span', 'avatar', member.badge);
  badge.setAttribute('aria-hidden', 'true');
  if (/^#[\da-f]{6}$/i.test(member.color)) badge.style.setProperty('--member-color', member.color);
  return badge;
}

function conversationPreview(session) {
  const message = session.last_message;
  if (!message) return session.description || '暂无消息';
  const content = message.content.trim().replace(/\s+/g, ' ') || (message.attachment_count ? '[附件]' : '');
  return memberName(message.sender) + '：' + content;
}

function conversationTime(timestamp) {
  if (!timestamp) return '';
  const date = new Date(timestamp);
  if (!Number.isFinite(date.getTime())) return '';
  const today = new Date();
  return date.toDateString() === today.toDateString() ?
    date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false }) :
    (date.getMonth() + 1) + '/' + date.getDate();
}

function drawMembers() {
  const list = byId('members');
  const filterText = byId('conversation-search').value.trim().toLocaleLowerCase();
  for (const session of state.direct) {
    const member = state.members.find(item => item.id === session.peer);
    if (!member) continue;
    if (!memberRows.has(member.id)) {
      const row = element('li');
      const button = element('button', 'member-row');
      button.type = 'button';
      const info = element('span', 'member-info');
      const name = element('span', 'member-name');
      const time = element('span', 'member-seen');
      const unread = element('span', 'unread-direct');
      const dot = element('span', 'member-dot');
      const meta = element('span', 'session-meta');
      const stamp = element('time', 'session-time');
      info.append(name, time);
      meta.append(stamp, unread, dot);
      button.append(avatar(member), info, meta);
      button.addEventListener('click', () => openConversation(session.id));
      row.append(button);
      list.append(row);
      memberRows.set(member.id, { row, button, name, time, stamp, unread, dot });
    }
    const { row, button, name, time, stamp, unread, dot } = memberRows.get(member.id);
    row.hidden = Boolean(filterText) && ![member.id, member.name].join(' ').toLocaleLowerCase().includes(filterText);
    button.setAttribute('aria-current', session.id === state.channel ? 'page' : 'false');
    const seat = seatOf(member.id);
    const tone = seatLabel(seat) + '：' + seatReason(seat);
    name.textContent = member.name;
    time.textContent = conversationPreview(session);
    stamp.textContent = conversationTime(session.last_message?.created_at);
    dot.className = 'member-dot';
    dot.dataset.state = seatState(seat);
    dot.title = tone;
    unread.hidden = session.unread === 0;
    unread.textContent = session.unread > 99 ? '99+' : session.unread;
    unread.setAttribute('aria-label', session.unread + ' 条私聊未读');
    const tooltip = [];
    if (member.last_post_at) tooltip.push('发言 ' + fullDate.format(new Date(member.last_post_at)));
    if (member.last_read_at) tooltip.push('读取 ' + fullDate.format(member.last_read_at));
    button.title = [tone, ...tooltip].join('\n');
  }
  const bot = state.members.find(member => member.role === 'system');
  if (bot) {
    const status = element('span', 'member-seen', bot.presence === 'watching' ? '值守中' : '监听待恢复');
    const indicator = element('span', 'member-dot ' + bot.presence);
    byId('system-status').replaceChildren(avatar(bot), element('strong', 'member-name', bot.name), status, indicator);
  }
}

function sessionDraft(channel = state.channel) {
  if (!drafts.has(channel)) drafts.set(channel, {
    content: '', paths: '', kind: 'chat', sender: 'owner', keep: false, wake: '', reply: null, images: [], uploads: [], uploading: 0,
  });
  return drafts.get(channel);
}

function rememberDraft() {
  const entry = sessionDraft();
  Object.assign(entry, {
    content: draft.value, paths: filePaths.value, kind: messageType.value,
    sender: senderSelect.value || 'owner', keep: byId('keep-proxy').checked,
  });
  return entry;
}

function showProxyTargets() {
  const proxy = senderSelect.value !== 'owner';
  const peers = state.dispatch.responders.filter(id => !isDirect(state.channel) || state.channel === 'dm:' + id);
  const entry = sessionDraft();
  byId('proxy-target-label').hidden = !proxy;
  const options = JSON.stringify(peers.map(id => [id, memberName(id)]));
  if (options !== proxyOptions) {
    proxyOptions = options;
    proxySelect.replaceChildren(new Option(peers.length ? '仅发送' : '仅发送 · 暂无可唤醒席位', ''),
      ...peers.map(id => new Option('唤醒 ' + memberName(id), id)));
  }
  proxySelect.disabled = !peers.length;
  proxySelect.value = proxy && peers.includes(entry.wake) ? entry.wake : '';
  sendButton.textContent = proxy ? (proxySelect.value ? '代贴并唤醒' : '发送代贴') : '发送 ↑';
}

function showSenders() {
  const selected = sessionDraft();
  const previousSender = senderSelect.value;
  const options = [new Option(memberName('owner') === 'owner' ? '项目主理人（群主）' : memberName('owner') + '（群主）', 'owner')];
  for (const member of state.members) {
    if (member.role === 'ai' && (!isDirect(state.channel) || member.id === state.channel.slice(3))) {
      options.push(new Option('代贴 · ' + member.name, member.id));
    }
  }
  senderSelect.replaceChildren(...options);
  senderSelect.value = options.some(option => option.value === selected.sender) ? selected.sender : 'owner';
  if (previousSender !== senderSelect.value) updateReactionIdentity();
  byId('keep-proxy').checked = selected.keep;
  byId('keep-proxy-label').hidden = senderSelect.value === 'owner';
  showProxyTargets();
}

function restoreDraft() {
  const entry = sessionDraft();
  draft.value = entry.content;
  filePaths.value = entry.paths;
  messageType.value = entry.kind;
  showSenders();
  drawReply();
  drawDraftImages();
}

function openConversation(channel, target = null) {
  byId('workspace').classList.remove('sessions-open');
  byId('rail-chats').setAttribute('aria-expanded', 'false');
  if (channel === state.channel && target === null && state.focusId === null) return;
  rememberDraft();
  const privateTransition = channel !== state.channel && (isDirect(channel) || isDirect(state.channel));
  if (channel !== state.channel) unreadId = firstUnread(channel);
  state.channel = channel;
  if (target !== null || privateTransition) {
    state.task = '';
    filter.value = '';
    filterError.hidden = true;
    filter.removeAttribute('aria-invalid');
  }
  restoreDraft();
  drawChannels();
  drawMembers();
  drawExecutions();
  drawProcessing();
  if (privateTransition) {
    byId('pins').hidden = true;
    byId('pins').open = false;
  }
  void loadPinned();
  void loadMessages(true, target);
}

function drawMentionSelect() {
  const options = [new Option('@ 成员', ''), new Option('@all', 'all')];
  for (const member of state.members) {
    const label = '@' + member.id + (member.name === member.id ? '' : ' · ' + member.name);
    options.push(new Option(label, member.id));
  }
  mentionSelect.replaceChildren(...options);
}

function insertAtCursor(value) {
  const start = draft.selectionStart;
  const end = draft.selectionEnd;
  const before = start && !/\s/.test(draft.value[start - 1]) ? ' ' : '';
  draft.setRangeText(before + value + ' ', start, end, 'end');
  draft.focus();
}

function insertTask(id) {
  const previous = extractTaskId(draft.value);
  if (previous) {
    const index = draft.value.toUpperCase().indexOf(previous);
    draft.setRangeText(id, index, index + previous.length, 'end');
    draft.focus();
  } else {
    insertAtCursor(id);
  }
}

function taskTone(status) {
  if (status === '已完成待核对') return 'review';
  if (status === '需返工') return 'rework';
  if (/进行|执行/.test(status)) return 'progress';
  return '';
}

function drawTasks() {
  const list = byId('task-list');
  list.replaceChildren(...state.tasks.map(task => {
    const row = element('li');
    const button = element('button', 'task-card');
    button.type = 'button';
    button.title = '将 ' + task.id + ' 插入消息';
    const top = element('span', 'task-card-top');
    top.append(
      element('span', 'task-number', task.id),
      element('span', 'status-chip ' + taskTone(task.status), task.status || '未设置状态'),
    );
    button.append(top, element('span', 'task-title', task.title || '未命名任务'));
    if (task.assignee) button.append(element('span', 'task-assignee', '执行者 · ' + task.assignee));
    if (task.note) button.append(element('span', 'task-note', task.note));
    button.addEventListener('click', () => insertTask(task.id));
    row.append(button);
    return row;
  }));
  byId('task-count').textContent = state.tasks.length;
  byId('task-empty').hidden = state.tasks.length > 0;
}

function button(label, action, className = 'button button-soft') {
  const control = element('button', className, label);
  control.type = 'button';
  control.addEventListener('click', action);
  return control;
}

function snippet(message, limit = 135) {
  const text = message.content.trim().replace(/\s+/g, ' ');
  return text ? text.slice(0, limit) + (text.length > limit ? '…' : '') : '图片附件';
}

function drawReply() {
  const reply = sessionDraft().reply;
  byId('reply-bar').hidden = !reply;
  byId('reply-preview').textContent = reply ? '引用 ' + memberName(reply.sender) + ' · ' + snippet(reply) : '';
}

async function loadPinned() {
  const ticket = ++pinRevision;
  const channel = state.channel;
  try {
    const { pinned } = await api('/api/pinned?' + new URLSearchParams({ channel }));
    if (ticket !== pinRevision) return;
    byId('pins').hidden = pinned.length === 0;
    byId('pin-heading').textContent = '置顶消息 · ' + pinned.length;
    byId('pin-list').replaceChildren(...pinned.map(message => {
      const row = element('li');
      row.append(button(memberName(message.sender) + ' · ' + snippet(message), () => openConversation(channel, message.id), 'pin-link'));
      return row;
    }));
  } catch {
    if (ticket === pinRevision) byId('pins').hidden = true;
  }
}

function showImage(image) {
  if (!IMAGE_URL.test(image.url)) return;
  const view = byId('image-full');
  view.src = image.url;
  view.alt = image.name;
  byId('image-title').textContent = image.name;
  byId('image-dialog').showModal();
}

function imageThumbnail(image) {
  const control = button('', () => showImage(image), 'image-tile');
  control.title = image.name;
  const thumbnail = element('img');
  thumbnail.src = image.url;
  thumbnail.alt = image.name;
  thumbnail.loading = 'lazy';
  control.append(thumbnail);
  return control;
}

function formatSize(bytes) {
  if (bytes >= 1024 * 1024) return (bytes / 1024 / 1024).toFixed(bytes >= 10 * 1024 * 1024 ? 0 : 1) + ' MB';
  if (bytes >= 1024) return Math.round(bytes / 1024) + ' KB';
  return bytes + ' B';
}

function fileKind(name) {
  const extension = (String(name).match(/\.([a-z0-9]+)$/i)?.[1] ?? '').toLowerCase();
  if (extension === 'pdf') return 'PDF';
  if (['xlsx', 'xlsm', 'xls'].includes(extension)) return 'XLS';
  if (['docx', 'doc'].includes(extension)) return 'DOC';
  return extension.toUpperCase() || '文件';
}

function fileChip(file, status, note) {
  const chip = element('div', 'file-chip');
  chip.dataset.status = status;
  chip.dataset.kind = fileKind(file.name);
  const text = element('span', 'file-text');
  text.append(element('span', 'file-name', file.name),
    element('span', 'file-meta', [formatSize(file.size), note].filter(Boolean).join(' · ')));
  chip.append(element('span', 'file-kind', fileKind(file.name)), text);
  chip.title = file.name;
  return chip;
}

function removeButton(label, action) {
  const control = button('×', action, 'image-remove');
  control.setAttribute('aria-label', '移除 ' + label);
  return control;
}

function drawDraftImages() {
  const entry = sessionDraft();
  const box = byId('draft-images');
  const tiles = entry.images.map(item => {
    const remove = removeButton(item.name, () => {
      entry.images = entry.images.filter(candidate => candidate.id !== item.id);
      drawDraftImages();
    });
    if (IMAGE_URL.test(item.url)) {
      const tile = element('div', 'draft-image');
      tile.append(imageThumbnail(item), remove);
      return tile;
    }
    const chip = fileChip(item, 'done', '已上传');
    chip.append(remove);
    return chip;
  });
  for (const upload of entry.uploads) {
    if (upload.image && upload.status === 'uploading') {
      tiles.push(element('span', 'uploading-image', '正在添加图片…'));
      continue;
    }
    const chip = fileChip(upload, upload.status, upload.status === 'uploading' ? '上传中…' : '上传失败：' + upload.error);
    if (upload.status === 'failed') chip.append(removeButton(upload.name, () => {
      entry.uploads = entry.uploads.filter(candidate => candidate !== upload);
      drawDraftImages();
    }));
    tiles.push(chip);
  }
  box.replaceChildren(...tiles);
  box.hidden = tiles.length === 0;
  sendButton.disabled = sending || entry.uploading > 0;
  if (sendWakeButton) {
    sendWakeButton.disabled = sending || entry.uploading > 0;
    sendWakeButton.hidden = entry.sender !== 'owner';
  }
}

function classifyFile(file) {
  const name = file.name || '截图.png';
  const document = DOCUMENT_NAME.test(name);
  const image = !document && (file.type.startsWith('image/') || IMAGE_NAME.test(name) ||
    (!file.type && !/\.[a-z0-9]+$/i.test(name)));
  let error = '';
  if (!document && !image) error = '不支持的文件类型，可上传图片、Excel、Word 和 PDF。';
  else if (image && file.size > IMAGE_LIMIT) error = '单张图片最大 10 MiB。';
  else if (document && file.size > FILE_LIMIT) error = '单个文件最大 50 MiB。';
  return { name, error, image };
}

async function addFiles(files) {
  const entry = sessionDraft();
  const available = 12 - entry.images.length - entry.uploading;
  if (files.length > available) announce('每条消息最多附加 12 个附件。');
  const selected = files.slice(0, Math.max(0, available));
  if (!selected.length) return;
  const jobs = selected.map(file => {
    const { name, error, image } = classifyFile(file);
    const upload = { name, size: file.size, status: error ? 'failed' : 'uploading', error, image };
    entry.uploads.push(upload);
    if (error) announce(name + '：' + error);
    return { file, upload };
  }).filter(job => job.upload.status === 'uploading');
  entry.uploading += jobs.length;
  drawDraftImages();
  for (const { file, upload } of jobs) {
    try {
      const response = await fetch('/api/attachments', {
        method: 'POST', headers: {
          'Content-Type': file.type || 'application/octet-stream',
          'X-File-Name': encodeURIComponent(upload.name),
        }, body: file,
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || '上传失败（HTTP ' + response.status + '）。');
      entry.images.push(data.attachment);
      entry.uploads = entry.uploads.filter(candidate => candidate !== upload);
    } catch (error) {
      upload.status = 'failed';
      upload.error = error instanceof TypeError ? '本地服务暂不可达，草稿已保留。' : error.message;
      announce(upload.name + ' 上传失败：' + upload.error);
    } finally {
      entry.uploading--;
      if (entry === sessionDraft()) drawDraftImages();
    }
  }
}

function attachmentLink(item) {
  const chip = fileChip(item, 'done', '');
  const download = element('a', 'button button-soft file-download', NATIVE_SHELL ? '保存到下载' : '下载');
  download.href = item.url;
  download.download = item.name;
  download.title = '下载 ' + item.name;
  if (NATIVE_SHELL) download.addEventListener('click', async event => {
    event.preventDefault();
    try {
      const saved = await api('/api/attachments/' + item.id + '/save', {});
      announce('已保存到「下载」：' + saved.name);
    } catch (error) {
      announce('保存失败：' + error.message);
    }
  });
  chip.append(download);
  return chip;
}

function applyMutation(change) {
  if (change.action === 'reaction') {
    if (change.channel !== state.channel) return;
    const message = state.messages.find(item => item.id === change.id);
    if (!message) return;
    message.reactions = change.message.reactions;
    const card = messageList.querySelector('[data-message-id="' + change.id + '"]');
    if (card) updateCardReactions(card, message.reactions);
    return;
  }
  queueState();
  if (change.channel !== state.channel) return;
  if (change.action === 'delete' && unreadId === change.id) {
    unreadId = state.messages.find(item => item.id > change.id && (!isDirect(state.channel) || item.sender !== 'owner'))?.id ?? null;
  }
  const wasAtBottom = !state.focusId && nearBottom();
  const revised = [];
  for (const previous of state.messages) {
    let message = previous.id === change.id ? change.message : previous;
    if (!message || (state.task && message.task_id !== state.task)) continue;
    if (message.reply_to === change.id && change.action !== 'pin') {
      const source = change.message;
      message = { ...message, reply: source ? { id: source.id, sender: source.sender, content: source.content.slice(0, 180) } : null };
    }
    revised.push(message);
  }
  state.messages = revised;
  const entry = sessionDraft();
  if (entry.reply?.id === change.id && change.action !== 'pin') {
    entry.reply = change.message;
    drawReply();
  }
  drawTimeline({ bottom: wasAtBottom });
  void loadPinned();
  markVisible();
}

async function changeMessage(message, action, input = {}) {
  try {
    const result = await api('/api/messages/' + message.id + '/' + action, input);
    receiveMutation(result);
    return true;
  } catch (error) {
    announce(error.message);
    return false;
  }
}

function editMessage(message, markdown) {
  if (markdown.hidden) return;
  markdown.hidden = true;
  const edit = element('form', 'message-edit');
  const field = element('textarea');
  field.value = message.content;
  field.rows = 3;
  field.maxLength = 32_000;
  field.setAttribute('aria-label', '编辑消息正文');
  const buttons = element('div', 'edit-buttons');
  const save = element('button', 'button button-primary', '保存');
  save.type = 'submit';
  buttons.append(button('取消', () => {
    edit.remove();
    markdown.hidden = false;
    if (pendingTimelineRefresh && !messageList.querySelector('.message-edit')) refreshTimeline();
  }), save);
  edit.append(field, buttons);
  markdown.after(edit);
  edit.addEventListener('submit', async event => {
    event.preventDefault();
    save.disabled = true;
    if (!(await changeMessage(message, 'edit', { content: field.value }))) save.disabled = false;
    else if (pendingTimelineRefresh) refreshTimeline();
  });
  field.focus();
}

function messageCard(message, animate = false) {
  const member = state.members.find(person => person.id === message.sender) ??
    { id: message.sender, name: message.sender, badge: message.sender.slice(0, 2), role: 'ai' };
  const card = element('article', 'message message-' + member.role);
  card.dataset.type = message.msg_type;
  card.dataset.messageId = message.id;
  if (animate) card.classList.add('message-new');
  if (message.id === unreadId && !state.task) card.dataset.unread = 'true';
  if (state.focusId === message.id && Date.now() < highlightedUntil) {
    card.classList.add('highlighted');
    setTimeout(() => card.classList.remove('highlighted'), Math.max(0, highlightedUntil - Date.now()));
  }
  const body = element('div');
  const meta = element('div', 'message-meta');
  const at = new Date(message.created_at);
  const time = element('time', 'message-time', shortDate.format(at));
  time.dateTime = message.created_at;
  time.title = fullDate.format(at);
  meta.append(element('span', 'message-sender', member.name), time);
  if (member.role === 'owner') meta.append(element('span', 'role-chip', '群主'));
  if (message.via_proxy) meta.append(element('span', 'role-chip', '代贴'));
  if (TYPE_NAMES[message.msg_type]) meta.append(element('span', 'type-chip', TYPE_NAMES[message.msg_type]));
  if (message.task_id) meta.append(element('span', 'task-id-chip', message.task_id));
  if (message.edited_at) meta.append(element('span', 'message-time', '已编辑'));
  if (message.pinned_at) meta.append(element('span', 'role-chip', '已置顶'));
  const markdown = element('div', 'markdown');
  markdown.innerHTML = renderMarkdown(message.content, state.members);
  const tools = element('div', 'message-tools');
  tools.append(
    button('回复', () => {
      sessionDraft().reply = message;
      drawReply();
      draft.focus();
    }, 'message-tool'),
    button('复制', async () => {
      announce(await copy(message.content || '') ? '已复制消息内容' : '无法写入剪贴板。');
    }, 'message-tool'),
    button('编辑', () => editMessage(message, markdown), 'message-tool'),
    button(message.pinned_at ? '取消置顶' : '置顶', () => void changeMessage(message, 'pin', { pinned: !message.pinned_at }), 'message-tool'),
    button('撤回', () => {
      pendingDeletion = message;
      byId('delete-dialog').showModal();
    }, 'message-tool destructive'),
  );
  const heading = element('div', 'message-heading');
  heading.append(meta, tools);
  body.append(heading);
  if (message.reply_to !== null) {
    if (message.reply) {
      body.append(button('引用 ' + memberName(message.reply.sender) + ' · ' + snippet(message.reply),
        () => openConversation(message.channel, message.reply_to), 'reply-link'));
    } else {
      body.append(element('p', 'reply-link unavailable', '被引用的消息已撤回'));
    }
  }
  body.append(markdown);
  const reactions = element('div', 'message-reactions');
  for (const emoji of ['✅', '👀', '❓']) {
    const control = button(emoji, async () => {
      try {
        const change = await api('/api/messages/' + message.id + '/reactions', { member: senderSelect.value || 'owner', emoji });
        receiveMutation(change);
      } catch (error) { announce(error.message); }
    }, 'reaction-button');
    control.dataset.emoji = emoji;
    updateReactionButton(control, message.reactions);
    reactions.append(control);
  }
  body.append(reactions);
  const images = message.attachments.filter(image => IMAGE_URL.test(image.url));
  if (images.length) {
    const photos = element('div', 'message-images');
    photos.append(...images.map(imageThumbnail));
    body.append(photos);
  }
  const documents = message.attachments.filter(item => !IMAGE_URL.test(item.url));
  if (documents.length) {
    const list = element('div', 'message-attachments');
    list.append(...documents.map(attachmentLink));
    body.append(list);
  }
  if (message.files.length) {
    const files = element('div', 'message-files');
    for (const path of message.files) {
      const button = element('button', 'file-button');
      button.type = 'button';
      button.title = '复制相对路径 ' + path;
      button.setAttribute('aria-label', button.title);
      const icon = element('span', '', '⧉');
      icon.setAttribute('aria-hidden', 'true');
      button.append(element('span', '', path), icon);
      button.addEventListener('click', async () => {
        announce(await copy(path) ? '已复制相对路径' : '无法写入剪贴板。');
      });
      files.append(button);
    }
    body.append(files);
  }
  card.append(avatar(member), body);
  return card;
}

function nearBottom() {
  return timeline.scrollHeight - timeline.scrollTop - timeline.clientHeight < 55;
}

function drawTimeline({ bottom = false, addedAbove = false, newId = null } = {}) {
  const beforeHeight = timeline.scrollHeight;
  const beforeTop = timeline.scrollTop;
  messageList.replaceChildren(...state.messages.map(message => messageCard(message, message.id === newId)));
  moreButton.hidden = Boolean(state.focusId) || !hasMore || loading;
  const empty = byId('empty');
  byId('skeleton').hidden = initialLoadCompleted || !loading;
  empty.hidden = Boolean(state.messages.length) || !byId('skeleton').hidden;
  if (!empty.hidden) {
    byId('empty-title').textContent = loading ? '正在读取消息' : state.task ? '没有匹配的消息' : '这个会话还没有消息';
    byId('empty-description').textContent = loading ? '' : state.task ? '可以清除筛选或切换频道。' : '在下方发送第一条消息。';
  }
  if (bottom) timeline.scrollTop = timeline.scrollHeight;
  else if (addedAbove) timeline.scrollTop = beforeTop + timeline.scrollHeight - beforeHeight;
  updateUnreadButton();
}

function updateUnreadButton() {
  if (!unreadId || state.task) { unreadButton.hidden = true; return; }
  const target = messageList.querySelector('[data-message-id="' + unreadId + '"]');
  if (!target) { unreadButton.hidden = false; return; }
  if (!target.getBoundingClientRect || !timeline.getBoundingClientRect) { unreadButton.hidden = true; return; }
  const box = target.getBoundingClientRect();
  const view = timeline.getBoundingClientRect();
  unreadButton.hidden = box.bottom > view.top && box.top < view.bottom;
}

function markVisible() {
  if (loading || state.task || state.focusId || document.hidden || !nearBottom()) return;
  const channel = state.channel;
  const id = state.messages.at(-1)?.id ?? 0;
  if ((readThrough.get(channel) ?? -1) >= id) return;
  readThrough.set(channel, id);
  api('/api/read', { channel, last_message_id: id }).then(queueState).catch(() => {
    if (readThrough.get(channel) === id) readThrough.delete(channel);
  });
}

function messageQuery({ before, around, limit = PAGE_SIZE, channel = state.channel, task = state.task } = {}) {
  const params = new URLSearchParams({ limit });
  if (channel) params.set('channel', channel);
  if (task) params.set('task_id', task);
  if (before !== undefined) params.set('before_id', before);
  if (around != null) params.set('around_id', around);
  return '/api/messages?' + params;
}

function mergeMessages(incoming) {
  const messages = new Map(state.messages.map(message => [message.id, message]));
  for (const message of incoming) messages.set(message.id, message);
  state.messages = [...messages.values()].sort((left, right) => left.id - right.id);
}

async function loadMessages(reset, around = null) {
  if (!reset && loading) return;
  const token = reset ? ++revision : revision;
  const follow = around === null && (reset || nearBottom());
  if (reset) {
    pendingTimelineRefresh = false;
    state.focusId = around;
    highlightedUntil = around === null ? 0 : Date.now() + 1500;
    state.messages = [];
    historyReady = false;
    hasMore = false;
    paging = false;
    moreButton.disabled = false;
    newMessages = false;
    jumpButton.hidden = around === null;
    jumpButton.textContent = around === null ? '查看最新消息 ↓' : '回到最新消息 ↓';
    loading = true;
    drawTimeline();
  }
  try {
    const { messages } = await api(messageQuery({ around }));
    if (token !== revision) return;
    historyReady = true;
    initialLoadCompleted = true;
    if (reset || state.messages.length === 0) hasMore = messages.length === PAGE_SIZE;
    mergeMessages(messages);
    loading = false;
    drawTimeline({ bottom: follow });
    if (around !== null) {
      messageList.querySelector('[data-message-id="' + around + '"]')?.scrollIntoView({ block: 'center' });
    }
    markVisible();
  } catch (error) {
    if (token !== revision) return;
    historyReady = false;
    initialLoadCompleted = true;
    loading = false;
    byId('skeleton').hidden = true;
    byId('empty').hidden = Boolean(state.messages.length);
    if (!state.messages.length) {
      byId('empty-title').textContent = '暂时无法读取消息';
      byId('empty-description').textContent = '连接恢复后会自动刷新。';
    }
    announce(error.message);
  }
}

async function loadOlder() {
  if (paging || !state.messages.length) return;
  const token = revision;
  paging = true;
  moreButton.disabled = true;
  try {
    const { messages } = await api(messageQuery({ before: state.messages[0].id }));
    if (token !== revision) return;
    mergeMessages(messages);
    hasMore = messages.length === PAGE_SIZE;
    drawTimeline({ addedAbove: true });
  } catch (error) {
    announce(error.message);
  } finally {
    if (token === revision) {
      paging = false;
      moreButton.disabled = false;
    }
  }
}

function acceptMessage(message, forceBottom = false) {
  if (message.channel !== state.channel || (state.task && message.task_id !== state.task)) return;
  if (state.focusId) return;
  if (state.messages.some(current => current.id === message.id)) return;
  const follow = forceBottom || nearBottom();
  if (!follow && !unreadId) unreadId = message.id;
  const latest = state.messages.at(-1)?.id ?? 0;
  mergeMessages([message]);
  if (latest && latest < message.id && !loading) {
    messageList.append(messageCard(message, true));
    if (follow) timeline.scrollTop = timeline.scrollHeight;
  } else {
    drawTimeline({ bottom: follow, newId: !loading ? message.id : null });
  }
  if (!follow) {
    newMessages = true;
    jumpButton.hidden = false;
  }
  updateUnreadButton();
  markVisible();
}

function queueState() {
  if (statePending) {
    stateAgain = true;
    return;
  }
  if (stateTimer) return;
  stateTimer = setTimeout(() => {
    stateTimer = undefined;
    void refreshState();
  }, 70);
}

function drawState(data) {
  const previousMembers = JSON.stringify(state.members.map(({ id, name, badge, color }) => [id, name, badge, color]));
  const nextMembers = JSON.stringify(data.members.map(({ id, name, badge, color }) => [id, name, badge, color]));
  if (JSON.stringify(state.tasks) !== JSON.stringify(data.tasks)) {
    state.tasks = data.tasks;
    drawTasks();
  }
  state.channels = data.channels;
  state.direct = data.private_channels;
  state.members = data.members;
  state.redactNames = data.redact_names;
  if (!unreadInitialized) { unreadId = firstUnread(); unreadInitialized = true; }
  drawChannels();
  drawMembers();
  nativeBadge();
  if (previousMembers !== nextMembers) {
    drawMentionSelect();
    showSenders();
    if (state.messages.length) drawTimeline({ bottom: !state.focusId && nearBottom() });
  }
}

async function refreshState() {
  if (statePending) {
    stateAgain = true;
    return;
  }
  statePending = true;
  try {
    drawState(await api('/api/state'));
  } catch {
    // The next stream event or polling snapshot refreshes the interface.
  } finally {
    statePending = false;
    if (stateAgain) {
      stateAgain = false;
      queueState();
    }
  }
}

function applyFilter(value) {
  const id = value.trim().toUpperCase();
  if (id && !/^T\d{8}-\d{2,}$/.test(id)) {
    filterError.textContent = '请输入完整任务编号。';
    filterError.hidden = false;
    filter.setAttribute('aria-invalid', 'true');
    return;
  }
  filterError.hidden = true;
  filter.removeAttribute('aria-invalid');
  filter.value = id;
  if (state.task === id) return;
  state.task = id;
  drawChannels();
  void loadMessages(true);
}

const seatOf = id => seats.members.find(item => item.member === id);
// 本地服务断开时，页面上的旧状态都不能算数。
const seatState = seat => service.mode === 'offline' || !seat ? 'unknown' : seat.state;
const seatLabel = seat => SEAT_STATES[seatState(seat)] ?? '待确认';
const seatReason = seat => service.mode === 'offline' ? '本地服务断开，无法确认。' : seat ? seat.reason : '尚未检查。';
const seatTime = seat => seat?.last_response_at ? '最后响应 ' + shortDate.format(seat.last_response_at) : '没有响应记录';

function drawService() {
  const offline = service.mode === 'offline';
  byId('service-line').hidden = !offline;
  byId('service-text').textContent = offline ? '本地服务已断开：' + (service.reason ?? '原因待确认') + '。' +
    (service.last_response_at ? '最后响应 ' + fullDate.format(service.last_response_at) + '。' : '') +
    (NATIVE_SHELL ? '' : '重试无效时，双击「启动聊天室.command」。') : '';
  byId('service-start').hidden = !offline || !NATIVE_SHELL;
}

function drawSeats() {
  for (const seat of seats.members) {
    if (!seatChips.has(seat.member)) {
      const chip = element('button', 'seat-chip');
      const parts = { chip, name: element('strong'), label: element('span', 'seat-label'), time: element('small') };
      chip.type = 'button';
      chip.dataset.member = seat.member;
      chip.append(parts.name, parts.label, parts.time);
      chip.addEventListener('click', () => void openProfiles(seat.member));
      byId('readiness-list').append(chip);
      seatChips.set(seat.member, parts);
    }
    const { chip, name, label, time } = seatChips.get(seat.member);
    chip.dataset.state = seatState(seat);
    chip.title = [seatReason(seat), seatTime(seat), seat.checked_at ? '检查于 ' + fullDate.format(seat.checked_at) : null].filter(Boolean).join('\n');
    name.textContent = memberName(seat.member);
    label.textContent = seatLabel(seat);
    time.textContent = seat.last_response_at ? conversationTime(seat.last_response_at) : '无记录';
  }
  byId('readiness-check').disabled = service.mode === 'offline' || seats.members.some(seat => seat.checking);
  drawMembers();
  drawSeatDetail();
  if (activeMainView === 'members') renderTeamCards();
}

function drawSeatDetail() {
  const member = byId('profile-member').value;
  const seat = seatOf(member);
  byId('seat-status').dataset.state = seatState(seat);
  byId('seat-state').textContent = seatLabel(seat);
  byId('seat-reason').textContent = seatReason(seat);
  byId('seat-time').textContent = seatTime(seat);
  const busy = connecting.has(member) || ['starting', 'busy'].includes(seatState(seat));
  const control = byId('seat-connect');
  control.disabled = busy || !seat?.can_connect;
  control.textContent = connecting.has(member) || seatState(seat) === 'starting' ? '启动中…' :
    ['failed', 'disconnected'].includes(seatState(seat)) ? '重试连接' : '连接';
  byId('seat-check').disabled = service.mode === 'offline' || !seat?.can_connect || seat.checking;
}

function receiveConnections(value) {
  if (!value || isStaleDispatch(seats, value)) return;
  const recheck = value.boot !== seats.boot || value.wake_at !== seats.wake_at;
  seats = value;
  drawSeats();
  if (recheck) void checkSeats();
}

// 免费检查：登录、网关和模型列表。页面隐藏时不查，避免 Mac 合盖期间的短暂唤醒反复触发。
async function checkSeats(member, force = false) {
  if (document.hidden && !force) {
    checkNeeded = true;
    return;
  }
  checkNeeded = false;
  lastAutoCheck = Date.now();
  try {
    receiveConnections(await api('/api/connections/check', { member, force }, 10_000));
  } catch (error) {
    if (force) announce(error.message);
  }
}

function pendingProfiles() {
  try { return JSON.parse(window.localStorage?.getItem(PENDING_PROFILES) || '{}') ?? {}; } catch { return {}; }
}
function savePending(value) {
  try { window.localStorage?.setItem(PENDING_PROFILES, JSON.stringify(value)); return true; } catch { return false; }
}
function dropPending(member) {
  const rest = pendingProfiles();
  if (!Object.hasOwn(rest, member)) return;
  delete rest[member];
  savePending(rest);
}
// 本地服务断开时选的模型先留在本窗口，恢复后补存；只保存，不自动启动。
async function flushProfiles() {
  if (flushing) return;
  flushing = true;
  try {
    for (const [member, choice] of Object.entries(pendingProfiles())) {
      try {
        drawDispatch(await api('/api/dispatch/profile', { member, ...choice }, 10_000));
      } catch (error) {
        if (error.offline) return;
        announce(memberName(member) + ' 暂存的选择没有保存：' + error.message);
      }
      if (JSON.stringify(pendingProfiles()[member]) === JSON.stringify(choice)) dropPending(member);
    }
  } finally {
    flushing = false;
  }
}

function drawConnection({ enabled, mode, last_response_at = null, reason = null }) {
  const label = {
    live: '实时已连接', polling: '轮询同步中', recovering: '重连中 · 轮询同步',
    offline: '本地服务暂不可达', checking: '正在检查本地服务', connecting: '正在连接实时推送',
  }[mode];
  connection.dataset.state = mode;
  connection.textContent = label;
  connection.title = [label, reason, last_response_at ? '最后响应 ' + fullDate.format(last_response_at) : null].filter(Boolean).join('\n');
  const wasOffline = service.mode === 'offline';
  service = { mode, last_response_at, reason };
  drawService();
  if (wasOffline !== (mode === 'offline')) {
    drawSeats();
    drawExecutions();
    drawRuns();
    drawProcessing();
    if (dispatchInitialized) drawDispatch(state.dispatch);
  }
  realtimeToggle.setAttribute('aria-pressed', String(enabled));
  realtimeToggle.textContent = enabled ? '实时连接 · 开启' : '实时连接 · 关闭';
}

function recordTimeline(next) {
  if (typeof next !== 'string' || next === timelineStamp) return false;
  const [boot, revision] = next.split(':');
  const [priorBoot, priorRevision] = (timelineStamp ?? '').split(':');
  if (boot === priorBoot && Number(revision) < Number(priorRevision)) return false;
  timelineStamp = next;
  return true;
}

function refreshTimeline() {
  void loadMessages(true, state.focusId);
  void loadPinned();
}

function syncTimeline(next) {
  const previous = timelineStamp;
  if (!recordTimeline(next) || previous === undefined) return;
  if (messageList.querySelector('.message-edit')) pendingTimelineRefresh = true;
  else refreshTimeline();
}

function hydrateTimeline() {
  if (!historyReady && !loading) void loadMessages(true, state.focusId);
}

function receiveMutation(change) {
  if (recordTimeline(change.timeline_revision)) applyMutation(change);
}

function refreshExecutionTimes() {
  for (const { clock, run } of executionTimes) {
    const seconds = Math.max(0, Math.floor(((run.finished_at ?? Date.now()) - (run.started_at ?? run.created_at)) / 1000));
    const duration = seconds >= 60 ? Math.floor(seconds / 60) + ' 分 ' + seconds % 60 + ' 秒' : seconds + ' 秒';
    clock.textContent = run.started_at ? '用时 ' + duration : '等待 ' + duration;
  }
}

function drawProcessing() {
  const members = [...new Set(state.dispatch.runs.filter(run => run.channel === state.channel &&
    run.status === 'running' && !run.result_id && service.mode !== 'offline').map(run => memberName(run.member)))];
  byId('processing').hidden = members.length === 0;
  byId('processing-text').textContent = members.length ? members.join('、') + ' 正在处理' : '';
}

function updateReactionButton(control, reactions = []) {
  const emoji = control.dataset.emoji;
  const group = reactions.find(item => item.emoji === emoji);
  control.textContent = emoji + (group ? ' ' + group.count : '');
  control.title = group ? group.members.map(memberName).join('、') : '';
  control.setAttribute('aria-label', emoji + ' 回应' + (group ? '，' + group.count + ' 人' : ''));
  control.setAttribute('aria-pressed', String(Boolean(group?.members.includes(senderSelect.value || 'owner'))));
}

function updateCardReactions(card, reactions) {
  for (const control of card.querySelectorAll('.reaction-button')) updateReactionButton(control, reactions);
}

function updateReactionIdentity() {
  const messages = new Map(state.messages.map(message => [String(message.id), message]));
  for (const card of messageList.querySelectorAll?.('[data-message-id]') ?? []) {
    updateCardReactions(card, messages.get(card.dataset.messageId)?.reactions);
  }
}

function unknownProgress() {
  const scale = element('div', 'execution-meter');
  const track = element('span', 'indeterminate-progress');
  track.setAttribute('role', 'progressbar');
  track.setAttribute('aria-label', '进度未知');
  scale.append(track, element('span', '', '进度未知'));
  return scale;
}

function addStatusAnimation(card, run, transitions) {
  card.dataset.status = run.status;
  if (transitions.get(run.id) === 'completed') card.classList.add('status-completed');
  if (transitions.get(run.id) === 'failed') card.classList.add('status-failed');
}

function drawExecutions(transitions = new Map()) {
  const panel = byId('execution-panel');
  const recent = state.dispatch.runs.filter(run => run.channel === state.channel).slice(0, 8);
  executionTimes.length = 0;
  panel.hidden = recent.length === 0;
  if (!recent.length) {
    byId('execution-list').replaceChildren();
    return;
  }
  const active = recent.filter(run => ['queued', 'starting', 'running'].includes(run.status)).length;
  byId('execution-title').textContent = active ? '执行进度 · ' + active + (service.mode === 'offline' ? ' 项待确认' : ' 项进行中') : '执行进度 · 最近记录';
  byId('execution-list').replaceChildren(...recent.map(run => {
    const card = element('li', 'execution-card');
    addStatusAnimation(card, run, transitions);
    const heading = element('div', 'execution-heading');
    const label = runLabel(run);
    const badge = element('span', 'execution-status', label);
    if (run.status === 'completed' && (run.result_id || run.source === 'manual')) badge.textContent = '✓ ' + label;
    badge.dataset.status = run.status;
    const clock = element('span', 'execution-clock');
    clock.title = run.started_at ? '开始于 ' + fullDate.format(run.started_at) : '记录于 ' + fullDate.format(run.created_at);
    executionTimes.push({ clock, run });
    heading.append(element('strong', '', memberName(run.member)), badge, clock,
      button('#' + run.message_id, () => openConversation(run.channel, run.message_id), 'message-tool'));
    if (ACTIVE_RUN.includes(run.status)) {
      heading.append(button('停止', () => void cancelRun(run), 'message-tool destructive'));
    }
    const profile = state.dispatch.profiles.find(item => item.member === run.member);
    const effort = profile?.efforts.find(option => option.id === run.effort)?.label ?? run.effort;
    const details = [run.model, effort ? '思考强度 ' + effort : null,
      run.last_output_at ? '最近输出 ' + fullDate.format(run.last_output_at) : null].filter(Boolean);
    card.append(heading);
    if (details.length) card.append(element('p', 'execution-subtitle', details.join(' · ')));
    if (run.stage) card.append(element('p', 'execution-stage', run.stage));
    if (run.detail) card.append(element('p', 'execution-subtitle', run.detail));
    if (run.percent !== null) {
      const progress = element('progress');
      progress.max = 100;
      progress.value = run.percent;
      progress.setAttribute('aria-label', 'AI 报告的完成比例');
      const scale = element('div', 'execution-meter');
      scale.append(progress, element('span', '', run.percent + '%'));
      card.append(scale);
    } else if (run.status === 'running') card.append(unknownProgress());
    if (run.result_id) card.append(button('查看结果回帖', () => openConversation(run.channel, run.result_id)));
    return card;
  }));
  refreshExecutionTimes();
}

// 已提交（排队、启动）→ 执行中 → 已完成。进程结束但没有回帖、或服务断开时，不当作完成或在跑。
function runLabel(run) {
  const label = {
    queued: '已提交 · 排队中', starting: '已提交 · 正在启动', running: '执行中',
    completed: run.result_id ? '已完成 · 已回帖' : run.source === 'manual' ? '已完成 · AI 报告' : '进程已结束 · 结果待确认',
    failed: '失败', timed_out: '超时', superseded: '已合并至新任务',
    cancelled: /^本地服务中断/.test(run.detail ?? '') ? '已中断 · 结果待确认' : '已取消',
  }[run.status] ?? run.status;
  return service.mode === 'offline' && ACTIVE_RUN.includes(run.status) ? '断线前' + label + ' · 待确认' : label;
}

// 右侧「AI 执行」：来自聊天室 SQLite 的运行记录，按运行 ID 一张卡，状态在原卡上更新。
function drawRuns(transitions = new Map()) {
  const now = Date.now();
  const runs = state.dispatch.runs.filter(run => ACTIVE_RUN.includes(run.status) ||
    now - (run.finished_at ?? run.updated_at ?? run.created_at) < 6 * 3600_000).slice(0, 12);
  byId('run-count').textContent = runs.filter(run => ACTIVE_RUN.includes(run.status)).length;
  byId('run-empty').hidden = runs.length > 0;
  byId('run-list').replaceChildren(...runs.map(run => {
    const row = element('li');
    const card = element('div', 'task-card run-card');
    addStatusAnimation(card, run, transitions);
    card.dataset.run = run.id;
    const top = element('span', 'task-card-top');
    const badge = element('span', 'execution-status', runLabel(run));
    if (run.status === 'completed' && (run.result_id || run.source === 'manual')) badge.textContent = '✓ ' + runLabel(run);
    badge.dataset.status = run.status;
    const clock = element('span', 'execution-clock');
    executionTimes.push({ clock, run });
    top.append(element('strong', 'run-member', memberName(run.member)), badge, clock);
    card.append(top);
    const origin = run.relay_from ? '接力自 ' + memberName(run.relay_from) + '（' + run.relay_depth + '/' + (state.dispatch.relay?.limit ?? 2) + '）' :
      run.source === 'proxy' ? '代贴唤醒' : run.source === 'manual' ? 'AI 自主登记' : isDirect(run.channel) ? '群主私聊' : '群主点名';
    card.append(element('span', 'task-assignee', [sessionName(run.channel), run.task_id, origin, run.model].filter(Boolean).join(' · ')));
    const task = run.task_id ? state.tasks.find(item => item.id === run.task_id) : null;
    if (task?.title) card.append(element('span', 'task-title', task.title));
    if (run.trigger_excerpt) card.append(element('span', 'task-note', run.trigger_excerpt));
    if (run.stage) card.append(element('span', 'run-stage', run.stage));
    if (run.percent !== null && run.percent !== undefined) {
      const progress = element('progress');
      progress.max = 100;
      progress.value = run.percent;
      progress.setAttribute('aria-label', 'AI 报告的完成比例');
      const scale = element('div', 'execution-meter');
      scale.append(progress, element('span', '', run.percent + '%'));
      card.append(scale);
    } else if (run.status === 'running') card.append(unknownProgress());
    if (run.detail && !ACTIVE_RUN.includes(run.status) && run.status !== 'completed') card.append(element('span', 'run-detail', run.detail));
    const actions = element('span', 'run-actions');
    actions.append(button('原消息 #' + run.message_id, () => openConversation(run.channel, run.message_id), 'message-tool'));
    if (run.result_id) actions.append(button('结果 #' + run.result_id, () => openConversation(run.channel, run.result_id), 'message-tool'));
    actions.append(button('执行详情', () => void openRunDetail(run.id), 'message-tool'));
    if (ACTIVE_RUN.includes(run.status)) {
      actions.append(button('停止', () => void cancelRun(run), 'message-tool destructive'));
    }
    const resume = resumeControl(run);
    if (resume) actions.append(resume);
    card.append(actions);
    row.append(card);
    return row;
  }));
}

// 复制会话命令：服务端只在拿到会话 ID 且该客户端支持恢复时给出 resume_command；取不到就不显示按钮。
function resumeControl(run) {
  if (!run.resume_command || (run.status === 'failed' && !run.last_output_at)) return null;
  const command = run.resume_command;
  const hint = '（在终端粘贴运行；各家桌面 App 不显示聊天室会话）';
  const control = button('复制会话命令', async () => announce(await copy(command) ? '已复制：' + command + hint : '复制失败，会话 ID：' + run.session_id), 'message-tool');
  control.title = '会话 ID ' + run.session_id;
  return control;
}

const RUN_KIND = { status: '状态', progress: '进度', start: '开始', say: '说明', tool: '工具', error: '错误', out: '输出', end: '结束', reply: '回帖', note: '备注' };
const RUN_MODE = {
  status: '仅有状态及回复：这个成员的唤醒网关不提供执行过程明细，下面只有状态变化、AI 主动报告的进度和回帖。',
  report: 'AI 自主登记的执行：只有 AI 主动报告的进度。',
};
let runDetail = null;

function drawRunDetail(data, reset) {
  const { run, events } = data;
  byId('run-title').textContent = '执行详情 · ' + memberName(run.member);
  byId('run-meta').textContent = [sessionName(run.channel), runLabel(run), run.model, run.task_id,
    '开始 ' + new Date(run.created_at).toLocaleString('zh-CN', { hour12: false })].filter(Boolean).join(' · ');
  const list = byId('run-events');
  if (reset) list.replaceChildren();
  const atBottom = list.scrollTop + list.clientHeight >= list.scrollHeight - 24;
  for (const event of events) {
    const row = element('li');
    if (!reset) row.classList.add('run-event-new');
    row.dataset.kind = event.kind;
    const stamp = element('time', '', new Date(event.at).toLocaleTimeString('zh-CN', { hour12: false }));
    stamp.dateTime = new Date(event.at).toISOString();
    row.append(stamp, element('span', 'run-kind', RUN_KIND[event.kind] ?? event.kind), element('span', 'run-text', event.text));
    list.append(row);
    runDetail.after = event.id;
    if (event.kind === 'say' || event.kind === 'tool') runDetail.structured = true;
    if (event.kind === 'out') runDetail.plain = true;
  }
  if (atBottom || reset) list.scrollTop = list.scrollHeight;
  const mode = byId('run-mode');
  mode.dataset.mode = run.events_mode ?? '';
  mode.textContent = RUN_MODE[run.events_mode] ?? (runDetail.structured ? '实时事件：来自该 CLI 的结构化输出（已过滤凭据并截断）。' :
    runDetail.plain ? '该 CLI 没有输出结构化事件，下面是限速保留的关键输出行（已过滤凭据）。' :
    ACTIVE_RUN.includes(run.status) ? '等待该 CLI 输出…' : '该 CLI 这次没有输出可显示的过程，只有状态与回帖。');
  byId('run-empty-events').hidden = list.children.length > 0;
  const bar = byId('run-actions-bar');
  const controls = [button('原消息 #' + run.message_id, () => { byId('run-dialog').close(); openConversation(run.channel, run.message_id); })];
  if (run.result_id) controls.push(button('最终回复 #' + run.result_id, () => { byId('run-dialog').close(); openConversation(run.channel, run.result_id); }));
  const resume = resumeControl(run);
  if (resume) controls.push(resume);
  bar.replaceChildren(...controls);
  runDetail.active = ACTIVE_RUN.includes(run.status);
}

async function refreshRunDetail(reset) {
  if (!runDetail) return;
  const current = runDetail;
  try {
    const data = await api('/api/executions/' + encodeURIComponent(current.id) + '/events?' + new URLSearchParams({ member: 'owner', after: reset ? 0 : current.after }));
    if (runDetail !== current) return;
    drawRunDetail(data, reset);
  } catch (error) {
    if (runDetail === current) byId('run-mode').textContent = error.message;
  }
  if (runDetail === current && byId('run-dialog').open) {
    clearTimeout(current.timer);
    current.timer = setTimeout(() => void refreshRunDetail(false), current.active ? 1500 : 6000);
  }
}

async function openRunDetail(id) {
  if (runDetail) clearTimeout(runDetail.timer);
  runDetail = { id, after: 0, structured: false, plain: false, active: true };
  byId('run-dialog').showModal();
  await refreshRunDetail(true);
}

const MANUAL_MODEL = '__manual__';

function chosenModel() {
  const select = byId('profile-model');
  return byId('profile-model-label').hidden || select.value === MANUAL_MODEL ? byId('profile-model-id').value.trim() : select.value;
}

// 思考强度跟随所选模型：Codex 各模型支持的档位不同；反重力模型名已带档位时不再单独选。
function showEfforts(profile, keep) {
  const model = profile?.models.find(item => item.id === chosenModel());
  const options = model?.efforts ? (profile?.efforts ?? []).filter(option => model.efforts.includes(option.id)) : profile?.efforts ?? [];
  const control = byId('profile-effort');
  const current = keep ?? control.value;
  control.replaceChildren(new Option('沿用本机 CLI 设置', ''), ...options.map(option =>
    new Option(option.label + (model?.default_effort === option.id ? '（客户端默认）' : ''), option.id)));
  control.value = options.some(option => option.id === current) ? current : '';
  control.disabled = options.length === 0;
  byId('profile-effort-hint').textContent = model?.efforts?.length === 0 ? '这个模型名已包含思考强度档位，无需再选。' : '';
}

function showProfile(member) {
  const profile = state.dispatch.profiles.find(item => item.member === member);
  const select = byId('profile-model');
  const modelId = byId('profile-model-id');
  const options = profile?.models ?? [];
  const manual = profile?.model_input === true;
  const listed = options.some(option => option.id === profile?.model);
  select.replaceChildren(new Option('沿用本机 CLI 设置', ''),
    ...options.map(option => new Option(option.label === option.id ? option.id : option.label + ' · ' + option.id, option.id)),
    ...(manual && options.length ? [new Option('手动输入模型 ID…', MANUAL_MODEL)] : []));
  select.value = profile?.model ? (listed ? profile.model : manual && options.length ? MANUAL_MODEL : '') : '';
  select.disabled = options.length === 0;
  const typing = manual && (options.length === 0 || select.value === MANUAL_MODEL);
  byId('profile-model-label').hidden = manual && options.length === 0;
  byId('profile-model-id-label').hidden = !typing;
  modelId.disabled = !typing;
  modelId.value = typing ? profile?.model ?? '' : '';
  showEfforts(profile, profile?.effort ?? '');
  byId('profile-source').textContent = profile?.catalog_source ? '模型列表来自' + profile.catalog_source +
    (profile.catalog_updated_at ? '，更新于 ' + fullDate.format(profile.catalog_updated_at) : '') + '，共 ' + options.length + ' 个。' : '';
  byId('profile-refresh').hidden = !profile?.refreshable;
  byId('profiles-save').disabled = !manual && !options.length && !(profile?.efforts ?? []).length;
  const status = byId('profiles-status');
  if (!profile?.enabled) status.textContent = '此席位尚未启用唤醒命令。';
  else if (!manual && !options.length && !(profile?.efforts ?? []).length) status.textContent = '此席位的唤醒命令没有模型参数，沿用客户端里的选择。';
  else status.textContent = '保存后用于这个席位的新执行。';
  const pending = pendingProfiles()[member];
  if (pending) status.textContent = '已暂存 ' + (pending.model ?? '默认模型') + '，本地服务恢复后自动保存。';
  drawSeatDetail();
}

async function openProfiles(selected) {
  const dialog = byId('profiles-dialog');
  dialog.showModal();
  try {
    if (!state.dispatch.profiles.length) drawDispatch(await api('/api/dispatch'));
    if (!dialog.open) return;
    const profiles = state.dispatch.profiles;
    const member = byId('profile-member');
    member.replaceChildren(...profiles.map(profile => new Option(memberName(profile.member), profile.member)));
    member.value = profiles.find(item => item.member === selected)?.member ?? profiles.find(item => 'dm:' + item.member === state.channel)?.member ??
      profiles.find(item => item.enabled)?.member ?? profiles[0]?.member ?? '';
    showProfile(member.value);
  } catch (error) {
    byId('profiles-status').textContent = error.message;
  }
}

function drawDispatch(value) {
  if (isStaleDispatch(state.dispatch, value)) return;
  const previous = new Map(state.dispatch.runs.map(run => [run.id, run.status]));
  const transitions = new Map();
  for (const run of value.runs) {
    if ((!previous.has(run.id) && !dispatchInitialized) || previous.get(run.id) === run.status) continue;
    if (run.status === 'completed') transitions.set(run.id, 'completed');
    if (['failed', 'timed_out'].includes(run.status)) transitions.set(run.id, 'failed');
  }
  state.dispatch = value;
  dispatchInitialized = true;
  showProxyTargets();
  drawExecutions(transitions);
  drawRuns(transitions);
  drawProcessing();
  refreshExecutionTimes();
  const relay = value.relay ?? { enabled: false, limit: 2 };
  const relayToggle = byId('relay-toggle');
  relayToggle.disabled = false;
  relayToggle.setAttribute('aria-pressed', String(relay.enabled));
  relayToggle.textContent = relay.enabled ? 'AI 互相唤醒 · 开启' : 'AI 互相唤醒 · 关闭';
  relayToggle.title = '接力限群主发起的任务。AI 引用本次任务并明确提交接力对象。每条链最多 ' + relay.limit + ' 次' +
    (value.enabled ? '' : '。当前自动唤醒已关闭，接力也不会启动');
  const toggle = byId('dispatch-toggle');
  toggle.disabled = false;
  toggle.setAttribute('aria-pressed', String(value.enabled));
  toggle.textContent = value.enabled ? '自动唤醒 · 开启' : '自动唤醒 · 关闭';
  toggle.title = value.responders.length ? '已接入 ' + value.responders.map(memberName).join('、') : '没有配置已启用的唤醒器';
  const offline = service.mode === 'offline';
  const running = byId('dispatch-running');
  running.hidden = value.running.length === 0 || offline;
  running.textContent = value.running.length ? '⚡ 本机正在处理 ' + value.running.map(job => memberName(job.member)).join('、') +
    ' 的任务' + (value.queued.length ? ' · 等待补跑 ' + value.queued.length : '') : '';
  const errors = value.errors.filter(error => dismissedWakeErrors.get(error.member) !== error.id);
  byId('dispatch-errors').replaceChildren(...errors.map(error => {
    const notice = element('div', error.kind === 'notice' ? 'wake-error wake-notice' : 'wake-error');
    const text = error.kind === 'notice' || error.message.startsWith(error.member) ? error.message : memberName(error.member) + ' · ' + error.message;
    notice.append(element('span', '', text), button('关闭', () => {
      dismissedWakeErrors.set(error.member, error.id);
      drawDispatch(state.dispatch);
    }, 'message-tool'));
    return notice;
  }));
  byId('dispatch-panel').hidden = running.hidden && errors.length === 0;
}

async function searchMessages() {
  const query = byId('search-query').value.trim();
  if (!query) return;
  const ticket = ++searchRevision;
  const status = byId('search-status');
  const results = byId('search-results');
  const search = byId('search-dialog');
  status.textContent = '正在搜索…';
  results.replaceChildren();
  try {
    const { messages } = await api('/api/search?' + new URLSearchParams({ q: query, limit: 60 }));
    if (ticket !== searchRevision || !search.open) return;
    status.textContent = messages.length ? '找到 ' + messages.length + ' 条消息' : '没有匹配的消息';
    results.replaceChildren(...messages.map(message => {
      const row = element('li');
      const result = button('', () => {
        search.close();
        openConversation(message.channel, message.id);
      }, 'search-result');
      result.append(
        element('strong', '', sessionName(message.channel) + ' · ' + memberName(message.sender)),
        element('span', '', snippet(message, 220)),
      );
      row.append(result);
      return row;
    }));
  } catch (error) {
    if (ticket === searchRevision) status.textContent = error.message;
  }
}

async function refreshSummary() {
  const ticket = ++summaryRevision;
  const limit = Number(summaryCount.value);
  summaryCopy.disabled = true;
  summaryPreview.value = '';
  summaryKeywords.disabled = !summaryRedact.checked;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    summaryStatus.textContent = '请输入 1 到 100 之间的整数。';
    return;
  }
  summaryStatus.textContent = '正在生成预览…';
  try {
    const direct = isDirect(state.channel);
    const includeDirect = direct && byId('summary-private').checked;
    const recent = summaryScope.value === 'recent';
    const queries = [];
    if (!includeDirect || recent) queries.push(messageQuery({
      limit, channel: !recent && !direct ? state.channel : '', task: recent ? '' : state.task,
    }));
    if (includeDirect) queries.push(messageQuery({ limit, task: recent ? '' : state.task }));
    const pages = await Promise.all(queries.map(path => api(path)));
    const messages = pages.flatMap(page => page.messages).sort((left, right) => left.id - right.id).slice(-limit);
    if (!dialog.open || ticket !== summaryRevision) return;
    summaryPreview.value = formatSummary(messages, {
      redact: summaryRedact.checked,
      keywords: summaryKeywords.value.split(/[,，、\n]/),
      channels: [...state.channels, ...state.direct],
      members: state.members,
    });
    summaryStatus.textContent = messages.length + ' 条消息';
    summaryCopy.disabled = messages.length === 0;
  } catch (error) {
    if (ticket !== summaryRevision) return;
    summaryPreview.value = '';
    summaryStatus.textContent = error.message;
  }
}

function sessionFilter() {
  drawChannels();
  drawMembers();
  const noMatch = ![...channels.values()].some(item => !item.button.hidden) &&
    ![...memberRows.values()].some(item => !item.row.hidden);
  byId('no-sessions').hidden = !noMatch || !byId('conversation-search').value.trim();
}

function openSessions(showMembers) {
  const workspace = byId('workspace');
  if (workspace.classList.contains('sidebar-collapsed')) setSidebarCollapsed(false);
  const show = showMembers || !workspace.classList.contains('sessions-open');
  workspace.classList.toggle('sessions-open', show);
  workspace.classList.remove('task-open');
  byId('rail-tasks').setAttribute('aria-pressed', 'false');
  byId('rail-chats').setAttribute('aria-expanded', String(show));
  byId('member-panel').open = true;
  if (showMembers) {
    byId('conversation-search').value = '';
    sessionFilter();
    byId('member-panel').scrollIntoView({ block: 'nearest' });
    byId('member-panel').querySelector('summary').focus({ preventScroll: true });
  } else if (show || !matchMedia('(max-width: 720px)').matches) byId('conversation-search').focus();
}

byId('conversation-search').addEventListener('input', () => {
  if (byId('conversation-search').value.trim()) byId('member-panel').open = true;
  sessionFilter();
});
byId('rail-chats').addEventListener('click', () => {
  if (activeMainView !== 'chat') setMainView('chat');
  else openSessions(false);
});
byId('rail-members').addEventListener('click', () => setMainView('members'));
byId('header-menu').addEventListener('click', event => {
  if (event.target.closest('button')) byId('header-menu').open = false;
});
document.addEventListener('click', event => {
  if (!byId('header-menu').contains(event.target)) byId('header-menu').open = false;
});
byId('rail-tasks').addEventListener('click', () => setMainView('ops'));
byId('rail-search').addEventListener('click', () => {
  byId('search-dialog').showModal();
  byId('search-query').focus();
});
byId('rail-settings').addEventListener('click', () => void openProfiles());

byId('filter-form').addEventListener('submit', event => {
  event.preventDefault();
  applyFilter(filter.value);
});
byId('filter-tag').addEventListener('click', () => applyFilter(''));
filter.addEventListener('input', () => {
  if (!filter.value) applyFilter('');
});
mentionSelect.addEventListener('change', () => {
  if (mentionSelect.value) insertAtCursor('@' + mentionSelect.value);
  mentionSelect.value = '';
});
moreButton.addEventListener('click', loadOlder);
jumpButton.addEventListener('click', () => {
  if (state.focusId) void loadMessages(true);
  else timeline.scrollTop = timeline.scrollHeight;
});
unreadButton.addEventListener('click', () => {
  if (!unreadId) return;
  const target = messageList.querySelector('[data-message-id="' + unreadId + '"]');
  if (target) {
    target.scrollIntoView({ block: 'center' });
    updateUnreadButton();
  } else void loadMessages(true, unreadId);
});
timeline.addEventListener('scroll', () => {
  if (newMessages && nearBottom()) {
    newMessages = false;
    jumpButton.hidden = true;
  }
  updateUnreadButton();
  markVisible();
}, { passive: true });

draft.addEventListener('compositionstart', () => { formComposing = true; });
draft.addEventListener('compositionend', () => { formComposing = false; });
draft.addEventListener('keydown', event => {
  if (handleMentionKeydown(event)) return;
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && event.keyCode !== 229 && !formComposing) {
    event.preventDefault();
    composer.requestSubmit();
  }
});
byId('reply-cancel').addEventListener('click', () => {
  sessionDraft().reply = null;
  drawReply();
  draft.focus();
});
senderSelect.addEventListener('change', () => {
  rememberDraft();
  byId('keep-proxy-label').hidden = senderSelect.value === 'owner';
  showProxyTargets();
  updateReactionIdentity();
});
proxySelect.addEventListener('change', () => {
  sessionDraft().wake = proxySelect.value;
  showProxyTargets();
});
byId('keep-proxy').addEventListener('change', rememberDraft);
byId('choose-images').addEventListener('click', () => imageInput.click());
imageInput.addEventListener('change', () => {
  void addFiles(Array.from(imageInput.files ?? []));
  imageInput.value = '';
});
draft.addEventListener('paste', event => {
  const data = event.clipboardData;
  const files = Array.from(data?.files ?? []);
  const candidates = files.length ? files : Array.from(data?.items ?? []).filter(item => item.kind === 'file')
    .map(item => item.getAsFile()).filter(Boolean);
  const accepted = candidates.filter(file => file.type.startsWith('image/') || !file.type || DOCUMENT_NAME.test(file.name || ''));
  if (!accepted.length) return;
  event.preventDefault();
  void addFiles(accepted);
});
composerBox.addEventListener('dragover', event => {
  if (Array.from(event.dataTransfer?.types ?? []).includes('Files')) {
    event.preventDefault();
    composerBox.classList.add('dropping');
  }
});
composerBox.addEventListener('dragleave', event => {
  if (!composerBox.contains(event.relatedTarget)) composerBox.classList.remove('dropping');
});
composerBox.addEventListener('drop', event => {
  composerBox.classList.remove('dropping');
  const files = Array.from(event.dataTransfer?.files ?? []);
  if (!files.length) return;
  event.preventDefault();
  void addFiles(files);
});
// 拖到输入区以外时阻止浏览器或 WKWebView 直接打开文件。
const draggingFiles = event => Array.from(event.dataTransfer?.types ?? []).includes('Files');
window.addEventListener('dragover', event => {
  if (!draggingFiles(event) || composerBox.contains(event.target)) return;
  event.preventDefault();
  composerBox.classList.add('dropping');
});
window.addEventListener('drop', event => {
  if (!draggingFiles(event) || composerBox.contains(event.target)) return;
  event.preventDefault();
  composerBox.classList.remove('dropping');
  const files = Array.from(event.dataTransfer?.files ?? []);
  if (!files.length) return;
  announce('已把 ' + files.length + ' 个文件加入输入框。');
  void addFiles(files);
});

async function submitMessage({ authorizeWake = false } = {}) {
  const entry = rememberDraft();
  const { content, paths, sender, kind, reply } = entry;
  if (sending || entry.uploading || (!content.trim() && !entry.images.length)) return;
  const wakeTarget = sender !== 'owner' && proxySelect.value ? proxySelect.value : undefined;
  const channel = state.channel;
  const files = paths.split(/\r?\n/).map(path => path.trim()).filter(Boolean);
  const attachments = entry.images.map(image => image.id);
  sending = true;
  drawDraftImages();
  try {
    const payload = {
      channel, sender, content, files, attachments, reply_to: reply?.id, msg_type: kind, via_proxy: sender !== 'owner',
      wake_target: wakeTarget,
      ...(sender === 'owner' && authorizeWake ? { authorize_wake: true } : {}),
    };
    const fingerprint = JSON.stringify(payload);
    if (entry.request?.fingerprint !== fingerprint) entry.request = { fingerprint, id: requestId() };
    const { message, wake_run_id, dispatch } = await api('/api/messages', { ...payload, client_request_id: entry.request.id }, 20_000);
    entry.request = undefined;
    if (channel === state.channel) rememberDraft();
    if (entry.content === content) entry.content = '';
    if (entry.paths === paths) entry.paths = '';
    if (entry.reply?.id === reply?.id) entry.reply = null;
    if (entry.wake === wakeTarget) entry.wake = '';
    if (!entry.keep && entry.sender === sender) entry.sender = 'owner';
    entry.images = entry.images.filter(image => !attachments.includes(image.id));
    entry.uploads = entry.uploads.filter(upload => upload.status === 'uploading');
    if (dispatch) drawDispatch(dispatch);
    if (sender !== 'owner') {
      if (wake_run_id) announce('代贴已发送，已安排 ' + memberName(wakeTarget));
      else announce(wakeTarget ? '代贴已发送，唤醒未启动。' : '代贴已发送');
    } else if (authorizeWake) {
      announce('已发送并授权唤醒');
    }
    if (channel === state.channel) {
      restoreDraft();
      if (state.focusId) void loadMessages(true);
      else {
        acceptMessage(message, true);
        if (!state.task || state.task === message.task_id) timeline.scrollTop = timeline.scrollHeight;
        markVisible();
      }
      draft.focus();
    }
    queueState();
  } catch (error) {
    announce(error.offline ? '没有收到本地服务确认，草稿已保留。直接重发不会重复派单。' : error.message);
  } finally {
    sending = false;
    drawDraftImages();
  }
}

composer.addEventListener('submit', async event => {
  event.preventDefault();
  await submitMessage({ authorizeWake: false });
});

sendWakeButton?.addEventListener('click', () => {
  void submitMessage({ authorizeWake: true });
});

byId('profiles-open').addEventListener('click', () => void openProfiles());
byId('profiles-close').addEventListener('click', () => byId('profiles-dialog').close());
byId('motion-toggle').addEventListener('change', () => setMotion(byId('motion-toggle').checked));
byId('profile-member').addEventListener('change', () => showProfile(byId('profile-member').value));
byId('profile-model').addEventListener('change', () => {
  const profile = state.dispatch.profiles.find(item => item.member === byId('profile-member').value);
  const typing = byId('profile-model').value === MANUAL_MODEL;
  byId('profile-model-id-label').hidden = !typing;
  byId('profile-model-id').disabled = !typing;
  if (typing) byId('profile-model-id').focus();
  showEfforts(profile);
});
byId('profile-model-id').addEventListener('input', () => {
  showEfforts(state.dispatch.profiles.find(item => item.member === byId('profile-member').value));
});
byId('profile-refresh').addEventListener('click', async () => {
  const member = byId('profile-member').value;
  const control = byId('profile-refresh');
  control.disabled = true;
  byId('profiles-status').textContent = '正在读取本机客户端的模型列表…';
  try {
    drawDispatch(await api('/api/dispatch/catalog', { member }));
    showProfile(member);
    const count = state.dispatch.profiles.find(item => item.member === member)?.models.length ?? 0;
    byId('profiles-status').textContent = '已刷新 ' + memberName(member) + ' 的模型列表，共 ' + count + ' 个。';
  } catch (error) {
    byId('profiles-status').textContent = error.message;
  } finally {
    control.disabled = false;
  }
});
byId('profiles-form').addEventListener('submit', async event => {
  event.preventDefault();
  const member = byId('profile-member').value;
  const profile = state.dispatch.profiles.find(item => item.member === member);
  if (!profile) return;
  const save = byId('profiles-save');
  const model = chosenModel();
  const effort = byId('profile-effort').value;
  save.disabled = true;
  try {
    drawDispatch(await api('/api/dispatch/profile', { member, model: model || null, effort: effort || null }, 10_000));
    dropPending(member);
    if (byId('profile-member').value === member) {
      showProfile(member);
      byId('profiles-status').textContent = '已保存 ' + memberName(member) + ' 的选择。';
    }
  } catch (error) {
    const kept = error.offline && savePending({ ...pendingProfiles(), [member]: { model: model || null, effort: effort || null } });
    byId('profiles-status').textContent = kept ? '本地服务断开。选择已暂存，恢复后自动保存。' : error.message;
  } finally {
    const selected = state.dispatch.profiles.find(item => item.member === byId('profile-member').value);
    save.disabled = !selected || (!selected.model_input && !selected.models.length && !selected.efforts.length);
  }
});

byId('seat-connect').addEventListener('click', async () => {
  const member = byId('profile-member').value;
  const profile = state.dispatch.profiles.find(item => item.member === member);
  if (!profile || connecting.has(member)) return;
  const choice = { model: chosenModel() || null, effort: byId('profile-effort').value || null };
  const adjustable = profile.model_input || profile.models.length || profile.efforts.length;
  connecting.add(member);
  drawSeatDetail();
  try {
    const result = await api('/api/connections/connect', { member, ...(adjustable ? choice : {}) }, 10_000);
    if (result.started) dropPending(member);
    drawDispatch(result.dispatch);
    receiveConnections(result.connections);
    byId('profiles-status').textContent = result.started ? '已按所选配置开始连接。' : '这个席位已在启动或执行任务，没有重复启动。';
  } catch (error) {
    const kept = error.offline && adjustable && savePending({ ...pendingProfiles(), [member]: choice });
    byId('profiles-status').textContent = kept ? '本地服务断开，没有启动。选择已暂存，恢复后请再点「连接」。' : error.message;
  } finally {
    connecting.delete(member);
    drawSeatDetail();
  }
});
byId('seat-check').addEventListener('click', () => void checkSeats(byId('profile-member').value, true));
byId('readiness-check').addEventListener('click', () => void checkSeats(undefined, true));
byId('service-retry').addEventListener('click', () => {
  byId('service-text').textContent = '正在重新连接本地服务…';
  session.wake();
});
byId('service-start').addEventListener('click', () => {
  // 原生窗口会重新加载页面，先留住各会话未发送的文字。
  rememberDraft();
  const kept = [...drafts].filter(([, entry]) => entry.content).map(([channel, entry]) => [channel, entry.content]);
  try { window.localStorage?.setItem(RESTART_DRAFTS, JSON.stringify(kept)); } catch {}
  postToNative({ type: 'retry' });
});
byId('dispatch-toggle').addEventListener('click', async () => {
  const toggle = byId('dispatch-toggle');
  toggle.disabled = true;
  try {
    drawDispatch(await api('/api/dispatch/toggle', { enabled: !state.dispatch.enabled }));
  } catch (error) {
    announce(error.message);
    toggle.disabled = false;
  }
});
byId('relay-toggle').addEventListener('click', async () => {
  const control = byId('relay-toggle');
  control.disabled = true;
  try {
    const next = !(state.dispatch.relay?.enabled ?? false);
    drawDispatch(await api('/api/dispatch/relay', { enabled: next }));
    announce(next ? '已开启群主任务内接力。普通 @ 只发通知。' : '已关闭 AI 互相唤醒。');
  } catch (error) {
    announce(error.message);
  } finally {
    control.disabled = false;
  }
});
byId('search-open').addEventListener('click', () => {
  byId('search-dialog').showModal();
  byId('search-query').focus();
});

const commandDialog = byId('command-dialog');
const commandQuery = byId('command-query');
let commandItems = [];
let commandIndex = 0;
let commandComposing = false;

function fuzzyMatch(query, label) {
  const needle = query.toLocaleLowerCase().replace(/\s+/g, '');
  const text = label.toLocaleLowerCase().replace(/\s+/g, '');
  let offset = 0;
  for (const character of needle) {
    const at = text.indexOf(character, offset);
    if (at < 0) return false;
    offset = at + character.length;
  }
  return true;
}

function drawCommands() {
  const query = commandQuery.value.trim();
  const options = [
    ...state.channels.map(channel => ({ label: '跳转频道 · ' + channel.name, keywords: channel.id, run: () => openConversation(channel.id) })),
    ...state.direct.map(channel => ({ label: '打开私聊 · ' + channel.name, keywords: channel.peer, run: () => openConversation(channel.id) })),
    ...state.members.filter(member => member.role !== 'system').map(member => ({
      label: '插入 @' + member.id + ' · ' + member.name, run: () => insertAtCursor('@' + member.id),
    })),
    { label: '搜索全部消息', run: () => { byId('search-dialog').showModal(); byId('search-query').focus(); } },
    { label: '切换实时连接', run: () => realtimeToggle.click() },
    { label: '切换自动唤醒', run: () => byId('dispatch-toggle').click() },
    { label: '切换 AI 互相唤醒', run: () => byId('relay-toggle').click() },
    { label: '切换动效', run: () => setMotion(!motionEnabled) },
  ];
  commandItems = options.filter(item => fuzzyMatch(query, item.label + ' ' + (item.keywords ?? '')));
  if (query) commandItems.push({ label: '搜索消息：' + query, run: () => {
    byId('search-query').value = query;
    byId('search-dialog').showModal();
    void searchMessages();
    byId('search-query').focus();
  } });
  commandIndex = Math.min(commandIndex, Math.max(0, commandItems.length - 1));
  byId('command-results').replaceChildren(...commandItems.map((item, index) => {
    const row = element('li');
    const control = button(item.label, () => executeCommand(index), 'command-option');
    control.setAttribute('role', 'option');
    control.setAttribute('aria-selected', String(index === commandIndex));
    row.append(control);
    return row;
  }));
}

function executeCommand(index = commandIndex) {
  const selected = commandItems[index];
  if (!selected) return;
  commandDialog.close();
  selected.run();
}

byId('command-close').addEventListener('click', () => commandDialog.close());
commandQuery.addEventListener('compositionstart', () => { commandComposing = true; });
commandQuery.addEventListener('compositionend', () => { commandComposing = false; commandIndex = 0; drawCommands(); });
commandQuery.addEventListener('input', () => { if (!commandComposing) { commandIndex = 0; drawCommands(); } });
commandQuery.addEventListener('keydown', event => {
  if (event.isComposing || event.keyCode === 229 || commandComposing) return;
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    event.preventDefault();
    if (commandItems.length) commandIndex = (commandIndex + (event.key === 'ArrowDown' ? 1 : -1) + commandItems.length) % commandItems.length;
    drawCommands();
    byId('command-results').querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
  } else if (event.key === 'Enter') {
    event.preventDefault();
    executeCommand();
  } else if (event.key === 'Escape') {
    event.preventDefault();
    commandDialog.close();
  }
});
function openCommandPanel() {
  commandQuery.value = '';
  commandIndex = 0;
  drawCommands();
  commandDialog.showModal();
  commandQuery.focus();
}
byId('session-command').addEventListener('click', openCommandPanel);
document.addEventListener('keydown', event => {
  if (event.isComposing || event.keyCode === 229 || formComposing || commandComposing) return;
  if ((event.metaKey || event.ctrlKey) && String(event.key).toLowerCase() === 'k') {
    if (commandDialog.open) { event.preventDefault(); commandDialog.close(); return; }
    if (document.querySelector?.('dialog[open]')) return;
    event.preventDefault();
    openCommandPanel();
  }
});
byId('search-close').addEventListener('click', () => byId('search-dialog').close());
byId('run-close').addEventListener('click', () => byId('run-dialog').close());
byId('run-dialog').addEventListener('close', () => { if (runDetail) clearTimeout(runDetail.timer); runDetail = null; });
byId('search-form').addEventListener('submit', event => {
  event.preventDefault();
  void searchMessages();
});
byId('delete-cancel').addEventListener('click', () => byId('delete-dialog').close());
byId('delete-dialog').addEventListener('close', () => { pendingDeletion = null; });
byId('delete-confirm').addEventListener('click', async () => {
  if (!pendingDeletion) return;
  const confirmation = byId('delete-confirm');
  confirmation.disabled = true;
  if (await changeMessage(pendingDeletion, 'delete')) byId('delete-dialog').close();
  confirmation.disabled = false;
});
byId('image-close').addEventListener('click', () => byId('image-dialog').close());
byId('image-dialog').addEventListener('close', () => byId('image-full').removeAttribute('src'));

byId('summary-open').addEventListener('click', () => {
  summaryKeywords.value = state.redactNames.join(', ');
  byId('summary-private').checked = false;
  byId('summary-private-label').hidden = !isDirect(state.channel);
  summaryPreview.value = '';
  dialog.showModal();
  void refreshSummary();
});
byId('summary-close').addEventListener('click', () => dialog.close());
for (const control of [summaryScope, summaryCount, summaryRedact, summaryKeywords, byId('summary-private')]) {
  control.addEventListener('change', refreshSummary);
}
summaryKeywords.addEventListener('input', refreshSummary);
summaryCount.addEventListener('input', refreshSummary);
summaryCopy.addEventListener('click', async () => {
  const copied = await copy(summaryPreview.value);
  if (!copied) summaryPreview.select();
  summaryStatus.textContent = copied ? '已复制 · ' + summaryStatus.textContent.replace(/^已复制 · /, '') : '请使用 ⌘C 复制选中的文本。';
});

if (matchMedia('(max-width: 620px)').matches) {
  byId('member-panel').open = false;
  byId('task-panel').open = false;
}
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) {
    drawMembers();
    markVisible();
    queueState();
    session.refresh();
    if (service.mode !== 'offline' && (checkNeeded || Date.now() - lastAutoCheck > 5 * 60_000)) void checkSeats();
  }
});
// 合盖期间计时器停摆，时间突然跳过一大段就是刚唤醒。窗口一直可见时不会触发 visibilitychange，要靠它。
let lastBeat = Date.now();
setInterval(() => {
  const gap = Date.now() - lastBeat;
  lastBeat = Date.now();
  if (document.hidden) return;
  if (gap > 30_000) session.wake();
  else if (service.mode !== 'offline' && Date.now() - lastAutoCheck > 15 * 60_000) void checkSeats();
}, 5000);
window.addEventListener?.('online', () => { if (!document.hidden) void checkSeats(); });
setInterval(drawMembers, 60_000);
setInterval(refreshExecutionTimes, 1000);

const session = createRealtimeSession({
  enabled: realtimeEnabled,
  openStream: since => new EventSource('/api/stream?' + new URLSearchParams({ member: 'owner', since_id: since })),
  async fetchSync(since, signal) {
    const params = new URLSearchParams({ member: 'owner', limit: 60 });
    if (since !== undefined) params.set('since_id', since);
    const response = await fetch('/api/sync?' + params, { signal });
    if (response.status === 401) {
      showAuthGate('会话已失效或服务已重启，请重新输入本机令牌。');
      throw Object.assign(new Error('需要群主身份验证。'), { status: 401, unauthorized: true });
    }
    if (!response.ok) throw new Error('聊天室同步失败。');
    return response.json();
  },
  onStatus: drawConnection,
  onMessage(message, transport) {
    notifyNative(message);
    acceptMessage(message);
    if (transport === 'sse') queueState();
  },
  onSnapshot(snapshot) {
    if (snapshot.state) drawState(snapshot.state);
    if (snapshot.dispatch) drawDispatch(snapshot.dispatch);
    receiveConnections(snapshot.connections);
    void flushProfiles();
    syncTimeline(snapshot.timeline_revision);
    hydrateTimeline();
  },
  onEvent(type, data) {
    if (type === 'mutation') receiveMutation(data);
    else if (type === 'dispatch') drawDispatch(data);
    else if (type === 'connections') receiveConnections(data);
    else {
      if (type === 'ready') {
        syncTimeline(data.timeline_revision);
        hydrateTimeline();
        void loadPinned();
      }
      queueState();
    }
  },
});
realtimeToggle.addEventListener('click', () => {
  realtimeEnabled = !realtimeEnabled;
  try {
    window.localStorage?.setItem(REALTIME_SETTING, realtimeEnabled ? 'on' : 'off');
  } catch {}
  session.setEnabled(realtimeEnabled);
});

const SIDEBAR_SETTING = 'ai-chatroom-sidebar';
const DRAFT_HEIGHT_SETTING = 'ai-chatroom-draft-height';

function setSidebarCollapsed(collapsed, save = true) {
  const workspace = byId('workspace');
  const toggle = byId('sidebar-toggle');
  if (!workspace || !toggle) return;
  workspace.classList.toggle('sidebar-collapsed', collapsed);
  if (collapsed) workspace.classList.remove('sessions-open');
  toggle.setAttribute('aria-pressed', String(collapsed));
  toggle.title = (collapsed ? '显示左侧边栏' : '隐藏左侧边栏') + '（⌘\\）';
  if (save) {
    try { window.localStorage?.setItem(SIDEBAR_SETTING, collapsed ? 'collapsed' : 'open'); } catch {}
  }
}

try {
  if (window.localStorage?.getItem(SIDEBAR_SETTING) === 'collapsed') setSidebarCollapsed(true, false);
} catch {}

byId('sidebar-toggle')?.addEventListener('click', () => {
  const collapsed = byId('workspace')?.classList.contains('sidebar-collapsed');
  setSidebarCollapsed(!collapsed);
});

document.addEventListener('keydown', event => {
  if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key === '\\') {
    event.preventDefault();
    const collapsed = byId('workspace')?.classList.contains('sidebar-collapsed');
    setSidebarCollapsed(!collapsed);
  }
});

function clampDraftHeight(px) {
  const maxHeight = Math.max(180, Math.round((window.innerHeight || 800) * 0.65));
  return Math.max(60, Math.min(maxHeight, Math.round(px)));
}

function applyDraftHeight(px, save = true) {
  if (!draft) return;
  if (px === null) {
    draft.style.height = '';
    if (save) {
      try { window.localStorage?.removeItem(DRAFT_HEIGHT_SETTING); } catch {}
    }
    return;
  }
  const next = clampDraftHeight(px);
  draft.style.height = next + 'px';
  if (save) {
    try { window.localStorage?.setItem(DRAFT_HEIGHT_SETTING, String(next)); } catch {}
  }
}

try {
  const savedHeight = Number(window.localStorage?.getItem(DRAFT_HEIGHT_SETTING));
  if (Number.isFinite(savedHeight) && savedHeight >= 60) applyDraftHeight(savedHeight, false);
} catch {}

const composerResizer = byId('composer-resizer');
if (composerResizer && draft) {
  composerResizer.addEventListener('mousedown', event => {
    if (event.button !== 0) return;
    event.preventDefault();
    const startY = event.clientY;
    const startHeight = draft.getBoundingClientRect().height || 76;
    let latestHeight = startHeight;
    document.body?.classList.add('resizing-composer');
    const onMove = moveEvent => {
      latestHeight = clampDraftHeight(startHeight + (startY - moveEvent.clientY));
      draft.style.height = latestHeight + 'px';
    };
    const onUp = () => {
      document.body?.classList.remove('resizing-composer');
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      applyDraftHeight(latestHeight, true);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  });
  composerResizer.addEventListener('dblclick', () => applyDraftHeight(null, true));
}

// --- 三视图工作台（聊天 / AI 团队与快捷派活中心 / 系统后台与执行中心）---
let activeMainView = 'chat';
let overviewData = null;
let selectedMemberFilter = 'all';
let selectedHubTab = 'projects';
let selectedOpsTab = 'all';

const TEMPLATE_STORAGE_KEY = 'ai-chatroom-prompt-templates';
const DEFAULT_PROMPT_TEMPLATES = [
  { id: 'tpl-daily', title: '每日进度与数据跟进', body: '@Antigravity 请核对今日最新数据与任务进度，整理变更摘要并更新日志。', builtin: true },
  { id: 'tpl-review', title: '核对最新待核对产出', body: '@Claude 请核对 日志.md 中状态为「已完成待核对」的最新产出，并给出核对意见。', builtin: true },
  { id: 'tpl-archive', title: '归档已通过任务', body: '@Claude 请按归档规则将 日志.md 中状态为「通过」的任务整套移入 归档/YYYY-MM/ 并更新日志。', builtin: true },
  { id: 'tpl-plan', title: '只读排查·方案先行', body: '请先做只读排查并给出完整修改方案（含涉及文件与风险），等我确认后再修改代码。', builtin: true },
];

const MEMBER_SPECIALTIES = {
  Antigravity: { tags: ['本地工程落地', '多模态读图', '联网核实', '交叉审查'], desc: '支持自动唤醒 · 负责代码/脚本/图纸分析' },
  Claude: { tags: ['总调度', '任务单编写', '质检核对', '任务归档'], desc: '支持自动唤醒 · 负责核对把关与归档' },
  Codex: { tags: ['涉密深度推理', '后端排错', '作图', '逻辑把关'], desc: '支持自动唤醒 · 个人大号客户端' },
  WorkBuddy: { tags: ['Excel/WPS 批量', '套模板', '数据整理'], desc: '支持自动唤醒 · 办公文件批量主力' },
  'Codex-Team': { tags: ['通用代码打包', '深度搜索', '非涉密模板'], desc: '网页拼车小号 · 涉密须开临时对话' },
  Gemini: { tags: ['快速问答', '图文速读', '文案构思'], desc: '桌面 Gemini.app · 结论用底部代贴入群' },
};

function loadPromptTemplates() {
  try {
    const raw = window.localStorage?.getItem(TEMPLATE_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed) && parsed.length) return parsed;
    }
  } catch {}
  return DEFAULT_PROMPT_TEMPLATES.map(item => ({ ...item }));
}

let promptTemplates = loadPromptTemplates();

function savePromptTemplates() {
  try { window.localStorage?.setItem(TEMPLATE_STORAGE_KEY, JSON.stringify(promptTemplates)); } catch {}
}

function fillComposerAndSwitch(text, channel = null) {
  setMainView('chat');
  if (channel) openConversation(channel);
  if (draft) {
    draft.value = text;
    draft.focus();
    draft.setSelectionRange(text.length, text.length);
  }
}

function setMainView(view) {
  activeMainView = view;
  const workspace = byId('workspace');
  if (workspace) workspace.dataset.view = view;
  const membersView = byId('members-view');
  const opsView = byId('ops-view');
  if (membersView) membersView.hidden = view !== 'members';
  if (opsView) opsView.hidden = view !== 'ops';
  byId('rail-chats')?.classList.toggle('selected', view === 'chat');
  byId('rail-members')?.classList.toggle('selected', view === 'members');
  byId('rail-tasks')?.classList.toggle('selected', view === 'ops');
  byId('rail-tasks')?.setAttribute('aria-pressed', String(view === 'ops'));
  if (view === 'members') {
    renderTeamCards();
    renderTemplates();
    void loadOverview();
  } else if (view === 'ops') {
    void loadOverview();
    byId('ops-search')?.focus();
  }
}

function formatRunElapsed(run) {
  if (!run.started_at) return '';
  const end = run.finished_at ?? Date.now();
  const sec = Math.max(0, Math.round((end - run.started_at) / 1000));
  if (sec < 60) return sec + ' 秒';
  return Math.floor(sec / 60) + ' 分 ' + (sec % 60) + ' 秒';
}

function taskMatchesMember(task, memberIdValue) {
  if (memberIdValue === 'all' || !memberIdValue) return true;
  const text = String(task.assignee || '').toLowerCase();
  const id = memberIdValue.toLowerCase();
  if (id === 'antigravity') return text.includes('antigravity') || text.includes('gemini');
  if (id === 'codex') return /\bcodex\b/.test(text) && !text.includes('codex-team');
  return text.includes(id);
}

async function loadOverview(force = false) {
  try {
    overviewData = await api('/api/overview' + (force ? '?refresh=1' : ''));
    populateOpsMemberSelect();
    if (activeMainView === 'members') {
      renderTeamCards();
      renderMembersBottom();
    } else if (activeMainView === 'ops') {
      renderOpsView();
    }
  } catch (error) {
    announce('加载后台数据失败：' + error.message);
  }
}

async function cancelRun(run) {
  try {
    const res = await api('/api/dispatch/cancel', { member: run.member, run_id: run.id });
    if (res.dispatch) drawDispatch(res.dispatch);
    announce(res.stopped ? `已停止 ${memberName(run.member)} 的当前任务` : '该任务已结束。');
    if (activeMainView === 'ops') void loadOverview();
  } catch (error) {
    announce('停止失败：' + error.message);
  }
}

function renderTeamCards() {
  const grid = byId('team-grid');
  const statusEl = byId('team-status-text');
  if (!grid) return;
  const aiMembers = state.members.filter(m => m.role === 'ai');
  const profileMap = new Map((state.dispatch?.profiles ?? []).map(p => [p.member, p]));
  const onlineCount = aiMembers.filter(m => ['connected', 'ready', 'busy'].includes(seatState(seatOf(m.id)))).length;
  if (statusEl) statusEl.textContent = `共 ${aiMembers.length} 位 AI 成员 · 可接活 ${onlineCount} 位（额度以实际任务为准）`;

  const cards = aiMembers.map(member => {
    const prof = profileMap.get(member.id);
    const stat = overviewData?.member_stats?.[member.id];
    const spec = MEMBER_SPECIALTIES[member.id] ?? { tags: ['协作席位'], desc: '' };
    const card = element('article', 'quota-card');

    const top = element('div', 'quota-card-top');
    const titleWrap = element('div', 'quota-card-title');
    const titleRow = element('strong');
    titleRow.append(
      document.createTextNode(member.name),
      element('span', 'quota-plan-chip', seatLabel(seatOf(member.id))),
    );
    const modelLabel = prof?.model
      ? `模型：${prof.model}${prof.effort ? ' · ' + prof.effort : ''}`
      : (spec.desc || '手动/代贴席位');
    titleWrap.append(titleRow, element('span', 'quota-card-sub', modelLabel),
      element('span', 'quota-card-sub', seatTime(seatOf(member.id)) + ' · ' + seatReason(seatOf(member.id))));
    top.append(avatar(member), titleWrap);
    card.append(top);

    const tags = element('div', 'team-tags');
    for (const tag of spec.tags) tags.append(element('span', 'team-tag', tag));
    card.append(tags);

    const metrics = element('div', 'team-metrics');
    if (stat) {
      metrics.append(
        element('span', '', `任务：${stat.total_tasks}（活跃 ${stat.active_tasks}）`),
        element('span', '', `执行：${stat.total_runs} 次`),
      );
      if (stat.avg_duration_sec !== null) {
        metrics.append(element('span', '', `均耗：${stat.avg_duration_sec} 秒`));
      }
    } else {
      metrics.append(element('span', '', '正在汇总历史履历…'));
    }
    card.append(metrics);

    const foot = element('div', 'quota-card-foot');
    const dmBtn = element('button', 'button button-soft', '发私聊');
    dmBtn.type = 'button';
    dmBtn.addEventListener('click', () => {
      setMainView('chat');
      openConversation('dm:' + member.id);
    });
    const wakeBtn = element('button', 'button button-soft', '@' + member.id + ' 派活');
    wakeBtn.type = 'button';
    wakeBtn.addEventListener('click', () => fillComposerAndSwitch('@' + member.id + ' ', 'general'));
    const modelBtn = element('button', 'button button-soft', '连接与模型');
    modelBtn.type = 'button';
    modelBtn.addEventListener('click', () => void openProfiles(member.id));
    foot.append(dmBtn, wakeBtn);
    if (prof) foot.append(modelBtn);
    card.append(foot);
    return card;
  });
  grid.replaceChildren(...cards);
}

function renderTemplates() {
  const grid = byId('template-grid');
  if (!grid) return;
  if (!promptTemplates.length) {
    grid.replaceChildren(element('div', 'hub-empty', '暂无派活模板，点击上方「＋ 新增模板」添加。'));
    return;
  }
  grid.replaceChildren(...promptTemplates.map(tpl => {
    const card = element('article', 'template-card');
    card.append(element('strong', '', tpl.title), element('p', '', tpl.body));
    const actions = element('div', 'hub-item-actions');
    const useBtn = element('button', 'button button-primary', '填入输入框');
    useBtn.type = 'button';
    useBtn.addEventListener('click', () => fillComposerAndSwitch(tpl.body));
    actions.append(useBtn);
    if (!tpl.builtin) {
      const delBtn = element('button', 'button button-soft', '删除');
      delBtn.type = 'button';
      delBtn.addEventListener('click', () => {
        promptTemplates = promptTemplates.filter(item => item.id !== tpl.id);
        savePromptTemplates();
        renderTemplates();
      });
      actions.append(delBtn);
    }
    card.append(actions);
    return card;
  }));
}

function renderMembersBottom() {
  const pillsEl = byId('member-filter-pills');
  const statsEl = byId('member-stats-strip');
  const listEl = byId('member-project-list');
  if (!pillsEl || !statsEl || !listEl) return;

  const keyword = (byId('member-project-search')?.value || '').trim().toLowerCase();

  if (selectedHubTab === 'skills') {
    pillsEl.hidden = true;
    statsEl.hidden = true;
    const allSkills = overviewData?.skills ?? [];
    const matched = allSkills.filter(s => !keyword || [s.name, s.folder, s.scope, s.description].join(' ').toLowerCase().includes(keyword));
    if (!matched.length) {
      listEl.replaceChildren(element('div', 'hub-empty', allSkills.length ? '没有匹配的技能。' : '未扫描到本机技能目录。'));
      return;
    }
    listEl.replaceChildren(...matched.map(skill => {
      const card = element('article', 'hub-item-card');
      const head = element('div', 'hub-item-head');
      const left = element('div', 'hub-item-left');
      left.append(
        element('span', 'hub-item-title', skill.name),
        element('span', 'quota-plan-chip', skill.scope),
      );
      head.append(left, element('span', 'hub-subtle', skill.folder));
      card.append(head);
      if (skill.description) card.append(element('div', 'hub-item-note', skill.description));
      const actions = element('div', 'hub-item-actions');
      const useBtn = element('button', 'button button-soft', '用此技能派活');
      useBtn.type = 'button';
      useBtn.addEventListener('click', () => fillComposerAndSwitch(`请使用 ${skill.name} 技能完成以下任务：\n`));
      actions.append(useBtn);
      card.append(actions);
      return card;
    }));
    return;
  }

  pillsEl.hidden = false;
  statsEl.hidden = false;
  const aiMembers = state.members.filter(m => m.role === 'ai');
  const pillDefs = [{ id: 'all', name: '全部 AI' }, ...aiMembers.map(m => ({ id: m.id, name: m.name }))];
  pillsEl.replaceChildren(...pillDefs.map(item => {
    const b = element('button', 'pill-button' + (selectedMemberFilter === item.id ? ' active' : ''), item.name);
    b.type = 'button';
    b.addEventListener('click', () => {
      selectedMemberFilter = item.id;
      renderMembersBottom();
    });
    return b;
  }));

  const allTasks = overviewData?.all_tasks ?? [];
  const runs = overviewData?.runs ?? [];

  const filteredTasks = allTasks.filter(t => {
    if (!taskMatchesMember(t, selectedMemberFilter)) return false;
    if (!keyword) return true;
    return [t.id, t.title, t.assignee, t.status, t.note].join(' ').toLowerCase().includes(keyword);
  });
  const filteredRuns = selectedMemberFilter === 'all' ? runs : runs.filter(r => r.member === selectedMemberFilter);
  const completedRuns = filteredRuns.filter(r => r.status === 'completed');
  const avgSec = (() => {
    const ds = completedRuns.map(r => (r.finished_at && r.started_at ? Math.max(0, r.finished_at - r.started_at) : null)).filter(v => v !== null);
    return ds.length ? Math.round(ds.reduce((a, b) => a + b, 0) / ds.length / 1000) : null;
  })();

  const statsItems = [
    ['参与任务数', String(filteredTasks.length)],
    ['活跃 / 待核对', String(filteredTasks.filter(t => !/^(已归档|已作废|通过)/.test(t.status)).length)],
    ['已完成 / 已归档', String(filteredTasks.filter(t => /^(已归档|通过)/.test(t.status)).length)],
    ['聊天室执行次数', String(filteredRuns.length)],
    ['平均执行用时', avgSec === null ? '-' : (avgSec < 60 ? avgSec + ' 秒' : Math.floor(avgSec / 60) + ' 分 ' + (avgSec % 60) + ' 秒')],
  ];
  statsEl.replaceChildren(...statsItems.map(([label, val]) => {
    const box = element('div', 'stat-box');
    box.append(element('span', '', label), element('strong', '', val));
    return box;
  }));

  if (!filteredTasks.length) {
    listEl.replaceChildren(element('div', 'hub-empty', '当前筛选条件下没有历史项目记录。'));
    return;
  }

  listEl.replaceChildren(...filteredTasks.map(task => {
    const card = element('article', 'hub-item-card');
    const head = element('div', 'hub-item-head');
    const left = element('div', 'hub-item-left');
    left.append(
      element('span', 'task-id-chip', task.id),
      element('span', 'hub-item-title', task.title || '未命名任务'),
      element('span', 'status-chip ' + taskTone(task.status), task.status || '未设置'),
    );
    const metaRight = element('span', 'hub-subtle', [task.assignee, task.updated_at].filter(Boolean).join(' · '));
    head.append(left, metaRight);
    card.append(head);
    if (task.note) card.append(element('div', 'hub-item-note', task.note));
    const actions = element('div', 'hub-item-actions');
    const goBtn = element('button', 'button button-soft', '在聊天中筛选该任务');
    goBtn.type = 'button';
    goBtn.addEventListener('click', () => {
      setMainView('chat');
      applyFilter(task.id);
    });
    const cpBtn = element('button', 'button button-soft', '复制任务号');
    cpBtn.type = 'button';
    cpBtn.addEventListener('click', async () => {
      announce(await copy(task.id) ? '已复制任务编号 ' + task.id : '无法写入剪贴板。');
    });
    actions.append(goBtn, cpBtn);
    card.append(actions);
    return card;
  }));
}

function populateOpsMemberSelect() {
  const select = byId('ops-member-filter');
  if (!select) return;
  const current = select.value;
  const options = [new Option('全部成员', '')];
  for (const m of state.members) {
    if (m.role === 'owner') continue;
    options.push(new Option(m.name, m.id));
  }
  select.replaceChildren(...options);
  select.value = current;
}

function renderOpsView() {
  const content = byId('ops-content');
  const summary = byId('ops-summary');
  if (!content) return;
  const q = (byId('ops-search')?.value || '').trim().toLowerCase();
  const memberFilter = byId('ops-member-filter')?.value || '';
  const statusFilter = byId('ops-status-filter')?.value || '';

  const allRuns = overviewData?.runs ?? [];
  const allTasks = overviewData?.all_tasks ?? [];
  const allSys = overviewData?.system_events ?? [];

  const runs = allRuns.filter(r => {
    if (memberFilter && r.member !== memberFilter) return false;
    if (statusFilter === 'active' && !['queued', 'starting', 'running'].includes(r.status)) return false;
    if (statusFilter === 'done' && !['completed', 'superseded'].includes(r.status)) return false;
    if (statusFilter === 'error' && !['failed', 'timed_out', 'cancelled'].includes(r.status)) return false;
    if (!q) return true;
    return [r.member, r.channel, r.task_id, r.model, r.stage, r.detail, r.trigger_excerpt, runLabel(r), '#' + r.message_id]
      .join(' ').toLowerCase().includes(q);
  });

  const tasksList = allTasks.filter(t => {
    if (memberFilter && !taskMatchesMember(t, memberFilter)) return false;
    const isInactive = /^(已归档|已作废|通过)/.test(t.status);
    if (statusFilter === 'active' && isInactive) return false;
    if (statusFilter === 'done' && !/^(已归档|通过)/.test(t.status)) return false;
    if (statusFilter === 'error' && !/返工|作废|失败/.test(t.status)) return false;
    if (!q) return true;
    return [t.id, t.title, t.assignee, t.status, t.updated_at, t.note].join(' ').toLowerCase().includes(q);
  });

  const sysEvents = allSys.filter(m => {
    if (memberFilter && m.sender !== memberFilter) return false;
    if (statusFilter === 'error' && m.msg_type !== 'blocker') return false;
    if (!q) return true;
    return [m.sender, m.task_id, m.content, ...(m.files ?? []), '#' + m.id].join(' ').toLowerCase().includes(q);
  });

  if (summary) {
    summary.textContent = `匹配结果：AI 执行记录 ${runs.length} 条 · 任务日志 ${tasksList.length} 条 · 后台文件动态 ${sysEvents.length} 条`;
  }

  const sections = [];

  if (selectedOpsTab === 'all' || selectedOpsTab === 'runs') {
    const sec = element('section');
    sec.append(element('h3', 'ops-group-title', `AI 执行记录（${runs.length}）`));
    const list = element('div', 'hub-card-list');
    const slice = selectedOpsTab === 'all' ? runs.slice(0, 15) : runs;
    if (!slice.length) {
      list.append(element('div', 'hub-empty', '没有匹配的 AI 执行记录。'));
    } else {
      for (const run of slice) {
        const card = element('article', 'hub-item-card');
        const head = element('div', 'hub-item-head');
        const left = element('div', 'hub-item-left');
        left.append(
          element('span', 'hub-item-title', memberName(run.member)),
          element('span', 'status-chip', runLabel(run)),
        );
        if (run.task_id) left.append(element('span', 'task-id-chip', run.task_id));
        if (run.model) left.append(element('span', 'role-chip', run.model));
        const right = element('span', 'hub-subtle', [formatRunElapsed(run), run.created_at ? shortDate.format(new Date(run.created_at)) : ''].filter(Boolean).join(' · '));
        head.append(left, right);
        card.append(head);
        const noteText = [run.stage, run.detail, run.trigger_excerpt].filter(Boolean).join(' — ');
        if (noteText) card.append(element('div', 'hub-item-note', noteText));
        const actions = element('div', 'hub-item-actions');
        const detailBtn = element('button', 'button button-soft', '执行详情');
        detailBtn.type = 'button';
        detailBtn.addEventListener('click', () => void openRunDetail(run.id));
        actions.append(detailBtn);
        if (ACTIVE_RUN.includes(run.status)) {
          const stopBtn = element('button', 'button button-danger-soft', '停止');
          stopBtn.type = 'button';
          stopBtn.addEventListener('click', () => void cancelRun(run));
          actions.append(stopBtn);
        }
        if (run.message_id) {
          const origBtn = element('button', 'button button-soft', '原消息 #' + run.message_id);
          origBtn.type = 'button';
          origBtn.addEventListener('click', () => {
            setMainView('chat');
            openConversation(run.channel, run.message_id);
          });
          actions.append(origBtn);
        }
        if (run.result_id) {
          const resBtn = element('button', 'button button-soft', '结果 #' + run.result_id);
          resBtn.type = 'button';
          resBtn.addEventListener('click', () => {
            setMainView('chat');
            openConversation(run.channel, run.result_id);
          });
          actions.append(resBtn);
        }
        card.append(actions);
        list.append(card);
      }
    }
    sec.append(list);
    sections.push(sec);
  }

  if (selectedOpsTab === 'all' || selectedOpsTab === 'tasks') {
    const sec = element('section');
    sec.append(element('h3', 'ops-group-title', `任务日志总表 · 日志.md（${tasksList.length}）`));
    const list = element('div', 'hub-card-list');
    const slice = selectedOpsTab === 'all' ? tasksList.slice(0, 15) : tasksList;
    if (!slice.length) {
      list.append(element('div', 'hub-empty', '没有匹配的任务日志记录。'));
    } else {
      for (const task of slice) {
        const card = element('article', 'hub-item-card');
        const head = element('div', 'hub-item-head');
        const left = element('div', 'hub-item-left');
        left.append(
          element('span', 'task-id-chip', task.id),
          element('span', 'hub-item-title', task.title || '未命名任务'),
          element('span', 'status-chip ' + taskTone(task.status), task.status || '未设置'),
        );
        head.append(left, element('span', 'hub-subtle', [task.assignee, task.updated_at].filter(Boolean).join(' · ')));
        card.append(head);
        if (task.note) card.append(element('div', 'hub-item-note', task.note));
        const actions = element('div', 'hub-item-actions');
        const jumpBtn = element('button', 'button button-soft', '按任务筛选聊天');
        jumpBtn.type = 'button';
        jumpBtn.addEventListener('click', () => {
          setMainView('chat');
          applyFilter(task.id);
        });
        actions.append(jumpBtn);
        card.append(actions);
        list.append(card);
      }
    }
    sec.append(list);
    sections.push(sec);
  }

  if (selectedOpsTab === 'all' || selectedOpsTab === 'system') {
    const sec = element('section');
    sec.append(element('h3', 'ops-group-title', `系统后台文件与状态动态（${sysEvents.length}）`));
    const list = element('div', 'hub-card-list');
    const slice = selectedOpsTab === 'all' ? sysEvents.slice(0, 20) : sysEvents;
    if (!slice.length) {
      list.append(element('div', 'hub-empty', '没有匹配的系统后台更新记录。'));
    } else {
      for (const msg of slice) {
        const card = element('article', 'hub-item-card');
        const head = element('div', 'hub-item-head');
        const left = element('div', 'hub-item-left');
        left.append(
          element('span', 'hub-item-title', memberName(msg.sender)),
          element('span', 'type-chip', TYPE_NAMES[msg.msg_type] ?? msg.msg_type),
        );
        if (msg.task_id) left.append(element('span', 'task-id-chip', msg.task_id));
        head.append(left, element('span', 'hub-subtle', '#' + msg.id + ' · ' + shortDate.format(new Date(msg.created_at))));
        card.append(head);
        card.append(element('div', 'hub-item-note', String(msg.content || '').slice(0, 400)));
        const actions = element('div', 'hub-item-actions');
        const locBtn = element('button', 'button button-soft', '在频道中查看');
        locBtn.type = 'button';
        locBtn.addEventListener('click', () => {
          setMainView('chat');
          openConversation(msg.channel, msg.id);
        });
        actions.append(locBtn);
        for (const fPath of (msg.files ?? []).slice(0, 4)) {
          const fBtn = element('button', 'button button-soft', '复制 ' + fPath);
          fBtn.type = 'button';
          fBtn.addEventListener('click', async () => {
            announce(await copy(fPath) ? '已复制相对路径' : '无法写入剪贴板。');
          });
          actions.append(fBtn);
        }
        card.append(actions);
        list.append(card);
      }
    }
    sec.append(list);
    sections.push(sec);
  }

  content.replaceChildren(...sections);
}

byId('members-refresh')?.addEventListener('click', () => void loadOverview(true));
byId('member-project-search')?.addEventListener('input', renderMembersBottom);

const BG_THEME_KEY = 'ai-chatroom-bg-theme';
const BG_PRESETS = {
  default: { bg: '#f5f5f6', dark: false },
  white: { bg: '#ffffff', dark: false },
  warm: { bg: '#f5f1e6', dark: false },
  ice: { bg: '#eef4fb', dark: false },
  dark: { bg: '#1b1e24', dark: true },
};

function isDarkHex(hex) {
  const m = String(hex).match(/^#([0-9a-f]{6})$/i);
  if (!m) return false;
  const n = parseInt(m[1], 16);
  const r = (n >> 16) & 255, g = (n >> 8) & 255, b = n & 255;
  return (r * 299 + g * 587 + b * 114) / 1000 < 128;
}

function applyBgTheme(value = 'default', save = true) {
  const root = document.documentElement;
  if (!root) return;
  const key = Object.hasOwn(BG_PRESETS, value) ? value : 'default';
  const preset = BG_PRESETS[key];
  if (key === 'default') root.removeAttribute('data-bg-theme');
  else root.setAttribute('data-bg-theme', key);
  if (preset.dark) root.setAttribute('data-theme', 'dark');
  else root.removeAttribute('data-theme');
  for (const btn of byId('bg-swatches')?.querySelectorAll('[data-bg-theme]') ?? []) {
    btn.classList.toggle('active', btn.dataset.bgTheme === key);
  }
  if (save) {
    try { window.localStorage?.setItem(BG_THEME_KEY, key); } catch {}
  }
}

try {
  applyBgTheme(window.localStorage?.getItem(BG_THEME_KEY) || 'default', false);
} catch {}

byId('bg-swatches')?.addEventListener('click', event => {
  const btn = event.target.closest?.('[data-bg-theme]');
  if (btn) applyBgTheme(btn.dataset.bgTheme, true);
});
byId('hub-bottom-tabs')?.addEventListener('click', event => {
  const btn = event.target.closest?.('[data-hub-tab]');
  if (!btn) return;
  selectedHubTab = btn.dataset.hubTab;
  for (const item of byId('hub-bottom-tabs').querySelectorAll('[data-hub-tab]')) {
    item.classList.toggle('active', item === btn);
  }
  renderMembersBottom();
});
byId('template-add-toggle')?.addEventListener('click', () => {
  const form = byId('template-form');
  if (!form) return;
  form.hidden = !form.hidden;
  if (!form.hidden) byId('template-title')?.focus();
});
byId('template-cancel')?.addEventListener('click', () => {
  const form = byId('template-form');
  if (form) form.hidden = true;
});
byId('template-form')?.addEventListener('submit', event => {
  event.preventDefault();
  const title = (byId('template-title')?.value || '').trim();
  const body = (byId('template-body')?.value || '').trim();
  if (!title || !body) return;
  promptTemplates.push({ id: 'tpl-' + Date.now(), title, body, builtin: false });
  savePromptTemplates();
  byId('template-title').value = '';
  byId('template-body').value = '';
  byId('template-form').hidden = true;
  renderTemplates();
  announce('已保存派活模板：' + title);
});
byId('ops-refresh')?.addEventListener('click', () => void loadOverview(true));
byId('ops-search')?.addEventListener('input', renderOpsView);
byId('ops-member-filter')?.addEventListener('change', renderOpsView);
byId('ops-status-filter')?.addEventListener('change', renderOpsView);
byId('ops-tabs')?.addEventListener('click', event => {
  const btn = event.target.closest?.('[data-ops-tab]');
  if (!btn) return;
  selectedOpsTab = btn.dataset.opsTab;
  for (const item of byId('ops-tabs').querySelectorAll('[data-ops-tab]')) {
    item.classList.toggle('active', item === btn);
  }
  renderOpsView();
});
authForm?.addEventListener('submit', async event => {
  event.preventDefault();
  if (authSubmitting) return;
  const token = (authTokenInput?.value ?? '').trim();
  if (!token) {
    if (authError) {
      authError.textContent = '请输入本机群主令牌。';
      authError.hidden = false;
    }
    return;
  }
  authSubmitting = true;
  if (authSubmit) authSubmit.disabled = true;
  if (authError) authError.hidden = true;
  try {
    await api('/api/auth/login', { token }, 10_000);
    if (authTokenInput) authTokenInput.value = '';
    hideAuthGate();
    session.start();
    void loadMessages(true);
    void loadPinned();
  } catch (error) {
    if (authError) {
      authError.textContent = error.offline ? '无法连接到本地聊天室服务。' : (error.message || '群主身份验证失败。');
      authError.hidden = false;
    }
    authTokenInput?.focus?.();
  } finally {
    authSubmitting = false;
    if (authSubmit) authSubmit.disabled = false;
  }
});

async function bootstrapChatroom() {
  try {
    const response = await fetch('/api/auth/status');
    if (response.ok) {
      const status = await response.json();
      if (!status.authenticated) {
        showAuthGate('');
        return;
      }
    }
  } catch {
    // 真正的服务不可达时继续走 session.start()，由其展示断线提示并自动重连。
  }
  hideAuthGate();
  session.start();
  void loadPinned();
}

window.addEventListener?.('pagehide', session.close);
window.addEventListener?.('pageshow', () => {
  if (!authRequired) session.start();
});
try {
  const kept = JSON.parse(window.localStorage?.getItem(RESTART_DRAFTS) || '[]');
  window.localStorage?.removeItem?.(RESTART_DRAFTS);
  for (const [channel, content] of kept) sessionDraft(channel).content = content;
  if (kept.length) restoreDraft();
} catch {}
void bootstrapChatroom();

// --- 输入框 @成员 实时补全浮层 ---
const mentionPopup = byId('mention-popup');
let mentionState = { open: false, start: 0, end: 0, items: [], index: 0 };

function closeMentionPopup() {
  mentionState.open = false;
  if (mentionPopup) mentionPopup.hidden = true;
}

function mentionCandidates(query) {
  const q = query.toLowerCase();
  const base = [
    { id: 'all', name: '所有人', desc: '唤醒全部已启用 AI' },
    ...state.members
      .filter(m => m.role === 'ai' || m.role === 'owner')
      .map(m => ({ id: m.id, name: m.name, desc: m.role === 'owner' ? '群主' : (m.status === 'active' ? '活跃' : m.status === 'standby' ? '待命' : '离线') })),
  ];
  return base.filter(item => !q || item.id.toLowerCase().includes(q) || item.name.toLowerCase().includes(q));
}

function selectMentionCandidate(item) {
  if (!draft || !item) return;
  const val = draft.value;
  const insert = '@' + item.id + ' ';
  const nextVal = val.slice(0, mentionState.start) + insert + val.slice(mentionState.end);
  draft.value = nextVal;
  const cursor = mentionState.start + insert.length;
  draft.setSelectionRange?.(cursor, cursor);
  draft.focus?.();
  closeMentionPopup();
  rememberDraft();
}

function renderMentionPopup() {
  if (!mentionPopup) return;
  if (!mentionState.open || !mentionState.items.length) {
    mentionPopup.hidden = true;
    return;
  }
  mentionPopup.hidden = false;
  mentionPopup.replaceChildren(...mentionState.items.map((item, idx) => {
    const btn = element('button', 'mention-option');
    btn.type = 'button';
    btn.setAttribute('role', 'option');
    btn.setAttribute('aria-selected', String(idx === mentionState.index));
    btn.append(
      element('span', 'mention-option-id', '@' + item.id),
      element('span', '', item.name === item.id ? '' : item.name),
      element('span', 'mention-option-desc', item.desc),
    );
    btn.addEventListener('mousedown', event => {
      event.preventDefault();
      selectMentionCandidate(item);
    });
    return btn;
  }));
}

function updateMentionPopup() {
  if (!draft || !mentionPopup) return;
  const pos = draft.selectionStart ?? draft.value.length;
  const before = draft.value.slice(0, pos);
  const match = before.match(/(?:^|[\s(（[【，。、])@([A-Za-z0-9_-]*)$/);
  if (!match) {
    closeMentionPopup();
    return;
  }
  const query = match[1] ?? '';
  const items = mentionCandidates(query);
  if (!items.length) {
    closeMentionPopup();
    return;
  }
  mentionState = {
    open: true,
    start: pos - query.length - 1,
    end: pos,
    items,
    index: Math.min(mentionState.index, items.length - 1),
  };
  renderMentionPopup();
}

function handleMentionKeydown(event) {
  if (!mentionState.open || !mentionState.items.length) return false;
  if (event.key === 'ArrowDown') {
    event.preventDefault();
    mentionState.index = (mentionState.index + 1) % mentionState.items.length;
    renderMentionPopup();
    return true;
  }
  if (event.key === 'ArrowUp') {
    event.preventDefault();
    mentionState.index = (mentionState.index - 1 + mentionState.items.length) % mentionState.items.length;
    renderMentionPopup();
    return true;
  }
  if ((event.key === 'Enter' || event.key === 'Tab') && !event.isComposing && !formComposing) {
    event.preventDefault();
    selectMentionCandidate(mentionState.items[mentionState.index]);
    return true;
  }
  if (event.key === 'Escape') {
    event.preventDefault();
    closeMentionPopup();
    return true;
  }
  return false;
}

draft?.addEventListener('input', updateMentionPopup);
draft?.addEventListener('click', updateMentionPopup);
draft?.addEventListener('blur', () => setTimeout(closeMentionPopup, 120));
