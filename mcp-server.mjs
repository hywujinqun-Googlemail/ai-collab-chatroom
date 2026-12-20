import { once } from 'node:events';
import { InputError, isRecord, loadConfig, VERSION } from './config.mjs';
import { callTool, TOOLS } from './message-tools.mjs';
import { openStore } from './store.mjs';

const LEGACY_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05', '2024-10-07'];
const MODERN_VERSION = '2026-07-28';
const IMPLEMENTATION = { name: 'ai-chatroom', version: VERSION };
const CAPABILITIES = { tools: {} };
const CACHE = { cacheScope: 'private', ttlMs: 60_000 };
const VERSION_FIELD = 'io.modelcontextprotocol/protocolVersion';
const CAPABILITIES_FIELD = 'io.modelcontextprotocol/clientCapabilities';
const SERVER_FIELD = 'io.modelcontextprotocol/serverInfo';
const MAX_BYTES = 1024 * 1024;

class FramingError extends Error {}

class StdioFrames {
  #buffer = Buffer.alloc(0);
  #length = null;
  mode = null;

  *read(chunk, eof = false) {
    if (chunk.length) this.#buffer = Buffer.concat([this.#buffer, chunk]);
    if (!this.mode) {
      while (this.#buffer.length && [9, 10, 13, 32].includes(this.#buffer[0])) {
        this.#buffer = this.#buffer.subarray(1);
      }
      if (!this.#buffer.length) return;
      const prefix = this.#buffer.toString('ascii', 0, Math.min(15, this.#buffer.length)).toLowerCase();
      if ('content-length:'.startsWith(prefix) || 'content-type:'.startsWith(prefix)) {
        if (!prefix.includes(':') && !eof) return;
      }
      this.mode = prefix.startsWith('content-') ? 'header' : 'line';
    }

    if (this.mode === 'line') {
      let newline;
      while ((newline = this.#buffer.indexOf(10)) !== -1) {
        if (newline > MAX_BYTES) throw new FramingError('JSON 行过长。');
        yield this.#buffer.subarray(0, newline);
        this.#buffer = this.#buffer.subarray(newline + 1);
      }
      if (this.#buffer.length > MAX_BYTES) throw new FramingError('JSON 行过长。');
      if (eof && this.#buffer.length) {
        yield this.#buffer;
        this.#buffer = Buffer.alloc(0);
      }
      return;
    }

    for (;;) {
      if (this.#length === null) {
        const crlf = this.#buffer.indexOf('\r\n\r\n');
        const lf = this.#buffer.indexOf('\n\n');
        const end = crlf >= 0 && (lf < 0 || crlf < lf) ? crlf : lf;
        if (end < 0) {
          if (this.#buffer.length > 8192 || (eof && this.#buffer.length)) {
            throw new FramingError('Content-Length 头部不完整。');
          }
          break;
        }
        if (end > 8192) throw new FramingError('Content-Length 头部过长。');
        const header = this.#buffer.toString('ascii', 0, end);
        const lengths = [...header.matchAll(/^content-length:[ \t]*(\d+)[ \t]*\r?$/gim)];
        if (lengths.length !== 1) throw new FramingError('Content-Length 头部无效。');
        this.#length = Number(lengths[0][1]);
        if (this.#length < 1 || this.#length > MAX_BYTES) throw new FramingError('Content-Length 超出范围。');
        this.#buffer = this.#buffer.subarray(end + (end === crlf ? 4 : 2));
      }
      if (this.#buffer.length < this.#length) {
        if (eof) throw new FramingError('Content-Length 正文不完整。');
        break;
      }
      yield this.#buffer.subarray(0, this.#length);
      this.#buffer = this.#buffer.subarray(this.#length);
      this.#length = null;
    }
  }

  async write(value) {
    const json = JSON.stringify(value);
    const output = this.mode === 'header' ? 'Content-Length: ' + Buffer.byteLength(json) + '\r\n\r\n' + json : json + '\n';
    if (!process.stdout.write(output)) await once(process.stdout, 'drain');
  }
}

function rpcError(id, code, message, data) {
  return { jsonrpc: '2.0', id, error: { code, message, ...(data === undefined ? {} : { data }) } };
}

function validId(value) {
  return value === null || typeof value === 'string' || Number.isSafeInteger(value);
}

function createHandler(config, store) {
  let legacyVersion = LEGACY_VERSIONS[0];

  return async function handle(message) {
    if (!isRecord(message) || message.jsonrpc !== '2.0' || typeof message.method !== 'string' ||
        (Object.hasOwn(message, 'id') && !validId(message.id))) {
      return rpcError(isRecord(message) && validId(message.id) ? message.id : null, -32600, 'Invalid Request');
    }
    if (!Object.hasOwn(message, 'id')) return undefined;

    const { method, id, params = {} } = message;
    if (!isRecord(params)) return rpcError(id, -32602, 'Invalid params');
    const version = params._meta?.[VERSION_FIELD];
    const modern = method === 'server/discover' || version !== undefined;
    if (modern) {
      if (typeof version !== 'string' || !isRecord(params._meta?.[CAPABILITIES_FIELD])) {
        return rpcError(id, -32602, 'Missing protocolVersion or clientCapabilities');
      }
      if (version !== MODERN_VERSION) {
        return rpcError(id, -32022, 'Unsupported protocol version', { supported: [MODERN_VERSION], requested: version });
      }
    }

    const success = (result, complete = true) => ({
      jsonrpc: '2.0', id, result: modern ? {
        ...(complete ? { resultType: 'complete' } : {}), ...result,
        _meta: { [SERVER_FIELD]: IMPLEMENTATION },
      } : result,
    });

    switch (method) {
      case 'server/discover':
        return success({ supportedVersions: [MODERN_VERSION], capabilities: CAPABILITIES, ...CACHE });
      case 'initialize': {
        if (modern) return rpcError(id, -32601, 'Method not found');
        legacyVersion = LEGACY_VERSIONS.includes(params.protocolVersion) ? params.protocolVersion : LEGACY_VERSIONS[0];
        return success({ protocolVersion: legacyVersion, capabilities: CAPABILITIES, serverInfo: IMPLEMENTATION });
      }
      case 'ping':
        return success({}, false);
      case 'tools/list':
        return success({ tools: TOOLS, ...(modern ? CACHE : {}) });
      case 'tools/call': {
        if (!TOOLS.some(tool => tool.name === params.name)) return rpcError(id, -32602, 'Unknown tool');
        try {
          const data = await callTool(config, store, params.name, params.arguments);
          const result = { content: [{ type: 'text', text: JSON.stringify(data) }] };
          if (modern || legacyVersion >= '2025-06-18') result.structuredContent = data;
          return success(result);
        } catch (error) {
          if (!(error instanceof InputError)) process.stderr.write(error.stack + '\n');
          return success({
            isError: true,
            content: [{ type: 'text', text: error instanceof InputError ? error.message : '聊天室操作失败。' }],
          });
        }
      }
      default:
        return rpcError(id, -32601, 'Method not found');
    }
  };
}

async function run() {
  const config = loadConfig();
  const store = openStore(config);
  const frames = new StdioFrames();
  const decode = new TextDecoder('utf-8', { fatal: true });
  const handle = createHandler(config, store);
  let stopped = false;
  const stop = () => {
    stopped = true;
    process.stdin.destroy();
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);

  async function receive(bytes) {
    let request;
    try {
      const text = decode.decode(bytes);
      if (!text.trim()) return;
      request = JSON.parse(text);
    } catch {
      await frames.write(rpcError(null, -32700, 'Parse error'));
      return;
    }
    const answer = await handle(request);
    if (answer) await frames.write(answer);
  }

  try {
    for await (const chunk of process.stdin) {
      for (const body of frames.read(chunk)) await receive(body);
    }
    for (const body of frames.read(Buffer.alloc(0), true)) await receive(body);
  } catch (error) {
    if (error instanceof FramingError) await frames.write(rpcError(null, -32700, error.message));
    else if (!stopped) throw error;
  } finally {
    await store.close();
  }
}

try {
  await run();
} catch (error) {
  process.stderr.write('MCP 聊天室：' + error.message + '\n');
  process.exitCode = 1;
}
