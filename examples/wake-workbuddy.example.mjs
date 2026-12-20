#!/usr/bin/env node
// Optional adapter example for WorkBuddy desktop queue gateway (external dependency, not bundled).
// Set WORKBUDDY_GATEWAY_DIR to your installed gateway path before enabling in config.json.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const GATEWAY_DIR = process.env.WORKBUDDY_GATEWAY_DIR || `${process.env.HOME}/Library/Application Support/CodexWorkBuddyGateway/v0.7.0`;
const CALLER = `${GATEWAY_DIR}/scripts/workbuddy-call.mjs`;
const WORKSPACE = process.env.COLLAB_WORKSPACE || process.cwd();
const MSG_ID = process.env.CHATROOM_TRIGGER_MSG_ID || String(Date.now());
const CHANNEL = process.env.CHATROOM_CHANNEL || 'general';
const TASK_ID = `chatroom-wake-${MSG_ID}`;
const PROMPT = process.argv[2] || [
  `群主刚在聊天室 ${CHANNEL} 中向你发消息（消息 #${MSG_ID}）。`,
  '请立即调用 ai-chatroom MCP（若未加载则运行 node 工具/ai-chatroom/chat-cli.mjs）读取 WorkBuddy 的未读消息及本会话上下文。',
  `完成后以 WorkBuddy 身份在原频道 ${CHANNEL} 简明回复（reply_to 可设为 ${MSG_ID}）。`,
].join('\n');

async function callWB(tool, payload) {
  const { stdout } = await exec(process.execPath, [CALLER, tool, JSON.stringify(payload)], {
    cwd: WORKSPACE,
    timeout: 90_000,
    maxBuffer: 2 * 1024 * 1024,
  });
  return JSON.parse(stdout.trim());
}

const objective = [
  PROMPT,
  '',
  '执行要求：先用 ai-chatroom MCP（或运行 node chat-cli.mjs）读取未读消息和本会话上下文；按聊天室消息和 日志.md 中指派给 WorkBuddy 的任务执行，可在授权工作区内读写文件；不得删除文件，不得修改任务单、原始输入或其他成员的文件。完成后在原频道简明回复（chat-cli.mjs post --from WorkBuddy ...）。',
].join('\n');

const sent = await callWB('workbuddy_send_task', {
  taskId: TASK_ID,
  objective,
  workspace: WORKSPACE,
  sessionMode: 'existing',
  constraints: [
    '用 ai-chatroom MCP 或 chat-cli.mjs 读取消息并在原频道回复；按聊天室消息和 日志.md 中指派给 WorkBuddy 的任务执行，可在授权工作区内读写文件；不得删除文件，不得修改任务单、原始输入或其他成员的文件。',
  ],
  timeoutSeconds: 86400,
  detail: 'brief',
});

const realId = sent?.task?.taskId || sent?.taskId || TASK_ID;
// 聊天室「执行详情」只能拿到网关返回的状态，逐次打印，便于显示带时间的状态变化。
const say = text => process.stdout.write(text + '\n');
say('WorkBuddy 已接收任务，状态：' + (sent?.task?.state || sent?.state || 'unknown'));
const terminal = new Set(['needs_review', 'completed', 'accepted', 'failed', 'blocked', 'cancelled']);
let finalState = sent?.task?.state || sent?.state;

while (!terminal.has(finalState)) {
  const waited = await callWB('workbuddy_wait', { taskId: realId, timeoutSeconds: 45, detail: 'brief' });
  const nextState = waited?.task?.state || waited?.state;
  if (nextState !== finalState) say('WorkBuddy 状态：' + (nextState || 'unknown'));
  finalState = nextState;
}

if (finalState === 'needs_review') {
  // Leave acceptance to human review or explicit verification in the chatroom.
  say('WorkBuddy 轮次已结束（needs_review），请在聊天室核对实际回帖结果。');
  process.exit(0);
}

if (finalState === 'completed' || finalState === 'accepted') {
  process.exit(0);
}

process.stderr.write(`WorkBuddy 直连唤醒未完成，状态：${finalState || 'unknown'}\n`);
process.exit(1);
