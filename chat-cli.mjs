import { parseArgs } from 'node:util';
import { InputError, loadConfig } from './config.mjs';
import { callTool } from './message-tools.mjs';
import { openStore } from './store.mjs';

const HELP = `本地协作聊天室 CLI

  node chat-cli.mjs post --from Gemini --msg "请 @Claude 核对 T20261128-01"
    [--channel general|updates|handoff|dm:Claude] [--dm-to Claude] [--reply-to ID]
    [--task T编号] [--file 路径]... [--type chat|data_update|blocker] [--next 成员]
  node chat-cli.mjs unread --member Gemini [--peek] [-n 30]
  node chat-cli.mjs tail -n 20 [--channel general] [--task T编号] [--mention Gemini] [--since 0] [--reader owner]
  node chat-cli.mjs announce --from Gemini --summary "已更新汇总" --file "产出/汇总.xlsx"
    [--task T编号] [--next Claude]
  node chat-cli.mjs progress --member Claude [--run UUID | --message ID] --stage "正在核对"
    [--percent 40] [--detail 说明] [--status running|completed|failed]

命令返回 JSON。--file 可以多次使用。
`;

const str = { type: 'string' };
const count = { type: 'string', short: 'n' };
const path = { type: 'string', multiple: true };
const commands = {
  post: {
    options: { from: str, msg: str, channel: str, 'dm-to': str, 'reply-to': str, task: str, file: path, type: str, next: str },
    tool: 'chat_post',
    arguments: values => ({
      sender: values.from, content: values.msg, channel: values.channel,
      dm_to: values['dm-to'], reply_to: number(values['reply-to'], 'reply-to'),
      task_id: values.task, files: values.file, msg_type: values.type, next_assignee: values.next,
    }),
  },
  unread: {
    options: { member: str, peek: { type: 'boolean' }, limit: count },
    tool: 'chat_unread',
    arguments: values => ({ member: values.member, mark_read: !values.peek, limit: number(values.limit, 'limit') }),
  },
  tail: {
    options: { channel: str, task: str, mention: str, since: str, limit: count, reader: str, message: str },
    tool: 'chat_read',
    arguments: values => ({
      channel: values.channel, task_id: values.task, mention: values.mention,
      since_id: number(values.since, 'since'), limit: number(values.limit, 'limit'), reader: values.reader,
      message_id: number(values.message, 'message'),
    }),
  },
  announce: {
    options: { from: str, summary: str, file: path, task: str, next: str },
    tool: 'chat_announce_update',
    arguments: values => ({
      sender: values.from, summary: values.summary, files: values.file,
      task_id: values.task, next_assignee: values.next,
    }),
  },
  progress: {
    options: { member: str, run: str, message: str, stage: str, percent: str, detail: str, status: str },
    tool: 'chat_report_progress',
    arguments: values => ({
      member: values.member, run_id: values.run, message_id: number(values.message, 'message'), stage: values.stage,
      percent: number(values.percent, 'percent'), detail: values.detail, status: values.status,
    }),
  },
};

function number(value, option) {
  if (value === undefined) return undefined;
  if (!/^\d+$/.test(value)) throw new InputError('--' + option + ' 应为整数。');
  return Number(value);
}

try {
  const [command, ...args] = process.argv.slice(2);
  if (!command || command === '--help' || command === 'help' || args.includes('--help')) {
    process.stdout.write(HELP);
  } else {
    if (!Object.hasOwn(commands, command)) throw new InputError('未知命令。使用 --help 查看用法。');
    const spec = commands[command];
    const { values } = parseArgs({ args, options: spec.options, strict: true });
    const input = spec.arguments(values);
    const config = loadConfig();
    const store = openStore(config);
    try {
      const result = await callTool(config, store, spec.tool, input);
      process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    } finally {
      await store.close();
    }
  }
} catch (error) {
  process.stderr.write('聊天室 CLI：' + error.message + '\n');
  process.exitCode = 1;
}
