const TIMING = {
  pollMs: 1200,
  retryMs: 350,
  maxRetryMs: 5000,
  connectTimeoutMs: 2000,
  heartbeatTimeoutMs: 35_000,
  requestTimeoutMs: 3000,
};
const STREAM_EVENTS = ['message', 'mutation', 'dispatch', 'connections', 'tasks', 'activity', 'heartbeat'];

export function createRealtimeSession({
  enabled = true, openStream, fetchSync, onMessage = () => {}, onSnapshot = () => {},
  onEvent = () => {}, onStatus = () => {}, timing = {},
}) {
  const options = { ...TIMING, ...timing };
  let running = false;
  let wantsStream = enabled;
  let source;
  let live = false;
  let failed = false;
  let reachable = null;
  let cursor;
  let pollTimer;
  let retryTimer;
  let watchdog;
  let request;
  let lastPacket = 0;
  let delay = options.retryMs;
  let lastStatus;
  let lastSeen = null;
  let reason = null;

  function report() {
    const mode = live ? 'live' : reachable === false ? 'offline' :
      !wantsStream ? (reachable ? 'polling' : 'checking') : failed ? 'recovering' : 'connecting';
    const key = mode + ':' + wantsStream + ':' + (mode === 'offline' ? reason : '');
    if (key === lastStatus) return;
    lastStatus = key;
    onStatus({ enabled: wantsStream, mode, last_response_at: lastSeen, reason: mode === 'offline' ? reason : null });
  }

  function closeStream() {
    clearTimeout(watchdog);
    const previous = source;
    source = undefined;
    live = false;
    previous?.close();
  }

  function cancelPoll() {
    clearTimeout(pollTimer);
    const previous = request;
    request = undefined;
    previous?.abort();
  }

  function retry() {
    if (!running || !wantsStream || retryTimer !== undefined) return;
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      connect();
    }, delay);
    delay = Math.min(options.maxRetryMs, delay * 2);
  }

  function streamFailed() {
    closeStream();
    failed = true;
    report();
    retry();
    kickPoll();
  }

  function heartbeat() {
    lastPacket = lastSeen = Date.now();
    clearTimeout(watchdog);
    watchdog = setTimeout(streamFailed, options.heartbeatTimeoutMs);
  }

  function deliver(message, transport) {
    if (!Number.isSafeInteger(message?.id) || message.id < 1 || message.id <= cursor) return;
    cursor = message.id;
    onMessage(message, transport);
  }

  function connect() {
    if (!running || !wantsStream || source || cursor === undefined) return;
    let next;
    try {
      next = openStream(cursor);
      source = next;
      watchdog = setTimeout(streamFailed, options.connectTimeoutMs);
    } catch {
      streamFailed();
      return;
    }

    next.addEventListener('error', () => {
      if (source === next) streamFailed();
    });
    function receive(event) {
      try {
        return JSON.parse(event.data);
      } catch {
        streamFailed();
        return undefined;
      }
    }
    next.addEventListener('ready', event => {
      if (source !== next) return;
      const data = receive(event);
      if (data === undefined) return;
      live = true;
      reachable = true;
      failed = false;
      delay = options.retryMs;
      cancelPoll();
      heartbeat();
      report();
      onEvent('ready', data);
    });
    for (const type of STREAM_EVENTS) {
      next.addEventListener(type, event => {
        if (source !== next || !live) return;
        heartbeat();
        if (type === 'heartbeat') return;
        const data = receive(event);
        if (data === undefined) return;
        if (type === 'message') deliver(data, 'sse');
        else onEvent(type, data);
      });
    }
  }

  async function poll() {
    if (!running || live || request) return;
    const attempt = new AbortController();
    request = attempt;
    let timeout;
    try {
      let snapshot;
      do {
        const previous = cursor;
        timeout = setTimeout(() => attempt.abort(), options.requestTimeoutMs);
        snapshot = await fetchSync(previous, attempt.signal);
        clearTimeout(timeout);
        if (request !== attempt || live) return;
        if (!Number.isSafeInteger(snapshot.cursor) || snapshot.cursor < (previous ?? 0) ||
            (snapshot.has_more && snapshot.cursor === previous)) throw new Error('无效的同步游标。');
        if (previous !== undefined) {
          for (const message of snapshot.messages) deliver(message, 'poll');
        }
        cursor = Math.max(cursor ?? 0, snapshot.cursor);
      } while (snapshot.has_more);

      reachable = true;
      lastSeen = Date.now();
      report();
      onSnapshot(snapshot);
      if (retryTimer === undefined) connect();
    } catch (error) {
      if (request === attempt && !live) {
        reachable = false;
        reason = attempt.signal.aborted ? '本地服务超时未响应' : error instanceof TypeError ? '连不上本地服务，它可能已停止' : '本地服务返回异常';
        report();
      }
    } finally {
      clearTimeout(timeout);
      if (request === attempt) {
        request = undefined;
        if (running && !live) pollTimer = setTimeout(() => void poll(), options.pollMs);
      }
    }
  }

  function kickPoll() {
    clearTimeout(pollTimer);
    void poll();
  }

  return {
    start() {
      if (running) return;
      running = true;
      report();
      kickPoll();
    },
    setEnabled(value) {
      if (value === wantsStream) return;
      wantsStream = value;
      clearTimeout(retryTimer);
      retryTimer = undefined;
      delay = options.retryMs;
      failed = false;
      if (value) connect();
      else closeStream();
      report();
      kickPoll();
    },
    // 休眠后旧连接可能看似正常：立即丢弃，先用 HTTP 确认服务，再重建推送。游标保留，不重复交付。
    wake() {
      if (!running) return;
      clearTimeout(retryTimer);
      retryTimer = undefined;
      delay = options.retryMs;
      closeStream();
      cancelPoll();
      reachable = null;
      failed = false;
      report();
      kickPoll();
    },
    lastResponseAt: () => lastSeen,
    refresh() {
      if (live && Date.now() - lastPacket >= options.heartbeatTimeoutMs) streamFailed();
      else if (!live) kickPoll();
    },
    close() {
      running = false;
      clearTimeout(retryTimer);
      retryTimer = undefined;
      closeStream();
      cancelPoll();
    },
  };
}
