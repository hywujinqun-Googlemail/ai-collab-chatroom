import { createHash } from 'node:crypto';
import { request } from 'node:http';
import { InputError, isDirect, isRecord, LOOPBACK, memberId } from './config.mjs';

const string = { type: 'string' };
const task = { ...string, pattern: '^T[0-9]{8}-[0-9]{2,}$' };
const files = { type: 'array', items: string, maxItems: 40 };
const channel = { type: 'string', pattern: '^(general|updates|handoff|dm:[A-Za-z][A-Za-z0-9_-]{0,47})$' };
const limit = { type: 'integer', minimum: 1, maximum: 100, default: 30 };
const types = ['chat', 'data_update', 'blocker'];

function schema(properties, required = []) {
  return { type: 'object', properties, required, additionalProperties: false };
}

export const TOOLS = [
  {
    name: 'chat_report_progress',
    description: '以当前 AI 席位报告已有执行的阶段、简短进度说明或可选百分比。手动执行可用原消息 ID 开始记录。',
    inputSchema: schema({
      member: string, run_id: string, message_id: { type: 'integer', minimum: 1 }, stage: string,
      detail: string, percent: { type: 'integer', minimum: 0, maximum: 100 },
      status: { type: 'string', enum: ['running', 'completed', 'failed'] },
    }),
  },
  {
    name: 'chat_unread',
    description: '查看本人未读私聊、群消息、@提及、更新摘要和可见置顶。默认推进未读游标。',
    inputSchema: schema({
      member: string, mark_read: { type: 'boolean', default: true }, limit,
    }, ['member']),
  },
  {
    name: 'chat_read',
    description: '查询最近的公开消息及本人私聊。传 reader 表明身份，可按频道、任务号、提及或起始消息过滤。',
    inputSchema: schema({
      channel, task_id: task, mention: string, since_id: { type: 'integer', minimum: 0 }, limit, reader: string,
      message_id: { type: 'integer', minimum: 1 },
    }),
  },
  {
    name: 'chat_post',
    description: '向本地聊天室发送 Markdown 消息。群主明确安排本次接力时，在原频道引用触发消息并填写 next_assignee。普通 @ 只作沟通。',
    inputSchema: schema({
      sender: string, content: string, channel, dm_to: string, task_id: task, files,
      reply_to: { type: 'integer', minimum: 1 }, next_assignee: string,
      attachments: { type: 'array', items: string, maxItems: 12 },
      msg_type: { type: 'string', enum: types },
    }, ['sender', 'content']),
  },
  {
    name: 'chat_announce_update',
    description: '向数据与文件动态频道播报已经修改的数据或产出，next_assignee 仅通知对应成员。',
    inputSchema: schema({
      sender: string, summary: string, files, task_id: task, next_assignee: string,
    }, ['sender', 'summary', 'files']),
  },
];

export function notifyWeb(config, token) {
  return new Promise(resolve => {
    const outgoing = request({
      hostname: LOOPBACK, port: config.port, path: '/api/internal/notify', method: 'POST',
      agent: false, headers: { 'x-chatroom-notify-token': token, 'content-length': 0 },
    }, response => {
      response.resume();
      resolve(response.statusCode === 204);
    });
    outgoing.on('error', () => resolve(false));
    const deadline = setTimeout(() => outgoing.destroy(), 400);
    outgoing.on('close', () => clearTimeout(deadline));
    outgoing.end();
  });
}

export async function callTool(config, store, name, args = {}) {
  const tool = TOOLS.find(item => item.name === name);
  if (!tool) throw new InputError('未知的工具：' + name);
  if (!isRecord(args)) throw new InputError('工具参数必须是一个 JSON 对象。');
  for (const key of Object.keys(args)) {
    if (!Object.hasOwn(tool.inputSchema.properties, key)) throw new InputError('不支持的参数：' + key);
  }
  const identity = { chat_unread: 'member', chat_read: 'reader', chat_post: 'sender',
    chat_announce_update: 'sender', chat_report_progress: 'member' }[name];
  const bound = config.boundMember;
  const claimed = name === 'chat_report_progress' ? args.member ?? bound : args[identity];
  if (bound && (name !== 'chat_read' || args.reader !== undefined) &&
      memberId(config, claimed) !== bound) {
    throw new InputError('此 MCP 连接已绑定到 ' + bound + '。');
  }
  if (!bound) {
    if (name === 'chat_read' && isDirect(args.channel)) {
      throw new InputError('未绑定 CHATROOM_MEMBER 时仅可读取公开频道。');
    }
    if (name === 'chat_post' && (isDirect(args.channel) || args.dm_to !== undefined)) {
      throw new InputError('未绑定 CHATROOM_MEMBER 时仅可向公开频道发送消息。');
    }
  }

  switch (name) {
    case 'chat_report_progress': {
      const run = store.executions.report({ ...args, member: bound ?? claimed }, config.executionId);
      await notifyWeb(config, store.notifyToken);
      return { run };
    }
    case 'chat_unread':
      return store.unread(bound ? { ...args, member: bound } : args, bound ? { viewer: bound } : { publicOnly: true });
    case 'chat_read':
      return {
        messages: store.read(
          bound ? { ...args, reader: args.reader === undefined ? undefined : bound } : args,
          bound ? { viewer: bound } : { publicOnly: true },
        ),
      };
    case 'chat_post': {
      if (args.msg_type !== undefined && !types.includes(args.msg_type)) throw new InputError('消息类型无效。');
      let handoff;
      if (args.next_assignee !== undefined) {
        if (!bound || !config.executionId || !config.handoffToken) {
          throw new InputError('AI 接力须来自群主发起的本次执行。独立 App 受群主委托时，请使用聊天室发送界面。');
        }
        if (!Number.isSafeInteger(args.reply_to) || args.reply_to < 1) throw new InputError('请引用本次执行的触发消息。');
        const member = memberId(config, args.next_assignee);
        if (member === bound || !config.members.some(peer => peer.id === member && peer.role === 'ai')) {
          throw new InputError('请选择另一位 AI 成员。');
        }
        handoff = { member, proof: createHash('sha256').update(config.handoffToken).digest('hex') };
      }
      const message = store.post(bound ? { ...args, sender: bound } : args, handoff);
      await notifyWeb(config, store.notifyToken);
      return { message };
    }
    case 'chat_announce_update': {
      if (typeof args.summary !== 'string' || !args.summary.trim()) throw new InputError('请填写更新摘要。');
      if (!Array.isArray(args.files)) throw new InputError('请提供 files 文件路径数组。');
      const assignee = args.next_assignee === undefined ? null : memberId(config,
        typeof args.next_assignee === 'string' ? args.next_assignee.trim().replace(/^@/, '') : args.next_assignee,
      );
      const lines = ['**数据更新**', '', args.summary.trim()];
      if (assignee) lines.push('', '**通知** @' + assignee);
      const message = store.post({
        sender: bound ?? args.sender, channel: 'updates', content: lines.join('\n'),
        files: args.files, task_id: args.task_id, msg_type: 'data_update',
      });
      await notifyWeb(config, store.notifyToken);
      return { message };
    }
  }
}
