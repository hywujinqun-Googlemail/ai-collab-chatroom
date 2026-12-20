import { spawn } from 'node:child_process';
import { closeSync, mkdirSync, openSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { loadConfig, LOOPBACK, PROJECT_DIR, VERSION } from './config.mjs';
import { atomicWrite } from './markdown-mirror.mjs';

function url(port) {
  return 'http://' + LOOPBACK + ':' + port;
}

async function health(port) {
  try {
    const response = await fetch(url(port) + '/api/health', { signal: AbortSignal.timeout(350), redirect: 'error' });
    if (!response.ok) return null;
    const status = await response.json();
    if (status.service === 'ai-chatroom' && Number.isSafeInteger(status.pid) && status.pid > 1) return status;
  } catch {
    // There may be no server yet.
  }
  return null;
}

function pidFile(config) {
  return join(config.stateDir, 'server.pid');
}

function readPid(config) {
  try {
    const value = JSON.parse(readFileSync(pidFile(config), 'utf8'));
    if (Number.isSafeInteger(value.pid) && value.pid > 1 && Number.isSafeInteger(value.port) &&
        value.port > 0 && value.port <= 65535 && value.instance === config.instanceId) return value;
  } catch (error) {
    if (error.code && error.code !== 'ENOENT') throw error;
  }
  return null;
}

async function openBrowser(address) {
  await new Promise((resolve, reject) => {
    const opener = spawn('open', [address], { stdio: 'ignore' });
    opener.once('error', reject);
    opener.once('exit', code => code === 0 ? resolve() : reject(new Error('无法打开默认浏览器。访问 ' + address)));
  });
}

export async function startService(config, { launchBrowser = openBrowser, noBrowser = false } = {}) {
  mkdirSync(config.stateDir, { recursive: true, mode: 0o700 });
  const record = readPid(config);
  const existingPort = record?.port ?? config.port;
  let port = existingPort;
  let running = await health(port);
  if (running?.instance !== config.instanceId && port !== config.port) {
    port = config.port;
    running = await health(port);
  }

  if (!running) {
    const log = join(config.stateDir, 'server.log');
    const fd = openSync(log, 'a', 0o600);
    let child;
    try {
      child = spawn(process.execPath, [join(PROJECT_DIR, 'server.mjs')], {
        detached: true, stdio: ['ignore', fd, fd],
        env: {
          ...process.env, COLLAB_WORKSPACE: config.workspaceRoot, CHATROOM_DB_PATH: config.dbPath,
          CHATROOM_ATTACHMENTS_DIR: config.attachmentRoot, CHATROOM_PORT: String(port),
        },
      });
    } finally {
      closeSync(fd);
    }
    let spawnError;
    child.once('error', error => { spawnError = error; });
    child.unref();
    const deadline = Date.now() + 8000;
    while (!running && Date.now() < deadline) {
      if (spawnError) throw spawnError;
      running = await health(port);
      if (running || child.exitCode !== null || child.signalCode !== null) break;
      await sleep(120);
    }
    if (!running) throw new Error('服务未能启动。请查看 ' + log);
  }
  if (running.instance !== config.instanceId) throw new Error('该端口已有另一个工作区的聊天室。');
  if (running.version !== VERSION) throw new Error('该端口仍在运行其他版本的聊天室。停止后再启动当前版本。');
  atomicWrite(pidFile(config), JSON.stringify({ pid: running.pid, port, instance: running.instance }) + '\n');
  if (!noBrowser) await launchBrowser(url(port));
  return url(port);
}

function isRunning(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === 'ESRCH') return false;
    throw error;
  }
}

export async function stopService(config) {
  const record = readPid(config);
  let port = record?.port ?? config.port;
  let running = await health(port);
  if (running?.instance !== config.instanceId && port !== config.port) {
    port = config.port;
    running = await health(port);
  }
  if (running?.instance !== config.instanceId) {
    if (record && !isRunning(record.pid) && readPid(config)?.pid === record.pid) rmSync(pidFile(config), { force: true });
    return false;
  }

  try {
    process.kill(running.pid, 'SIGTERM');
  } catch (error) {
    if (error.code !== 'ESRCH') throw error;
  }
  const deadline = Date.now() + 8000;
  while (isRunning(running.pid) && Date.now() < deadline) await sleep(100);
  if (isRunning(running.pid) && (await health(port))?.pid === running.pid) {
    throw new Error('聊天室未在限定时间内停止。请查看 server.log。');
  }
  if (record && readPid(config)?.pid === record.pid) rmSync(pidFile(config), { force: true });
  return true;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const config = loadConfig();
    if (process.argv[2] === 'start') {
      const noBrowser = process.argv.slice(3).includes('--no-browser');
      const address = await startService(config, { noBrowser });
      process.stdout.write((noBrowser ? address : '聊天室运行于 ' + address) + '\n');
    } else if (process.argv[2] === 'stop') {
      const stopped = await stopService(config);
      process.stdout.write((stopped ? '聊天室已关闭。' : '该工作区的聊天室当前未运行。') + '\n');
    } else {
      throw new Error('用法：node service.mjs start [--no-browser] 或 node service.mjs stop');
    }
  } catch (error) {
    process.stderr.write('聊天室：' + error.message + '\n');
    process.exitCode = 1;
  }
}
