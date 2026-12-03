// Lightweight Server-Sent Events (SSE) bus for daemon observability.
// Serves GET /events with text/event-stream, optional ?since= replay, and 25s heartbeats.

const MAX_HISTORY = 500;
const HEARTBEAT_MS = 25000;

const history = []; // [{ seq, ts, type, payload, frame }]
const clients = new Set(); // active http.ServerResponse streams
let seq = 0;
let heartbeatTimer = null;

function formatFrame(entry) {
  return `id: ${entry.seq}\nevent: ${entry.type}\ndata: ${JSON.stringify(entry.payload)}\n\n`;
}

function startHeartbeat() {
  if (heartbeatTimer) return;
  heartbeatTimer = setInterval(() => {
    for (const res of clients) {
      try { res.write(': heartbeat\n\n'); }
      catch { dropClient(res); }
    }
  }, HEARTBEAT_MS);
  heartbeatTimer.unref();
}

function dropClient(res) {
  clients.delete(res);
  if (!clients.size && heartbeatTimer) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
}

// Emit an event to all connected SSE clients and append to the ring buffer.
export function emit(type, data = {}) {
  const id = ++seq;
  const ts = Date.now();
  const extra = data && typeof data === 'object' ? data : { value: data };
  const payload = { id, ts, type, ...extra };
  const entry = { seq: id, ts, type, payload, frame: '' };
  entry.frame = formatFrame(entry);
  history.push(entry);
  if (history.length > MAX_HISTORY) history.shift();

  for (const res of clients) {
    try { res.write(entry.frame); }
    catch { dropClient(res); }
  }
  return payload;
}

// Return the last n emitted events as plain objects.
export function recent(n = 50) {
  const count = Math.max(0, Number(n) || 0);
  if (!count) return [];
  return history.slice(-count).map((e) => ({ ...e.payload }));
}

// HTTP handler for GET /events (caller must authenticate first via allowed(req)).
export function handleEvents(req, res) {
  let sinceRaw = null;
  try {
    const u = new URL(req.url || '/events', 'http://localhost');
    sinceRaw = u.searchParams.get('since');
  } catch {}
  if (sinceRaw == null && req.headers['last-event-id'] !== undefined) {
    sinceRaw = String(req.headers['last-event-id']);
  }

  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    'connection': 'keep-alive',
    'x-accel-buffering': 'no',
  });
  res.flushHeaders?.();

  if (sinceRaw !== null && sinceRaw !== '') {
    const since = Number(sinceRaw);
    let sent = 0;
    if (Number.isFinite(since)) {
      // Values > 1e12 are treated as epoch ms timestamps; smaller values as event sequence ids.
      const byTime = since > 1e12;
      for (const e of history) {
        if (byTime ? e.ts > since : e.seq > since) {
          res.write(e.frame);
          sent++;
        }
      }
    }
    if (!sent) res.write(': ok\n\n');
  } else {
    const hello = { id: seq, ts: Date.now(), type: 'hello', pid: process.pid };
    res.write(`id: ${seq}\nevent: hello\ndata: ${JSON.stringify(hello)}\n\n`);
  }

  clients.add(res);
  startHeartbeat();

  const cleanup = () => dropClient(res);
  req.on('close', cleanup);
  res.on('close', cleanup);
  res.on('error', cleanup);
}

// End all connected SSE streams cleanly during daemon shutdown.
export function closeAll() {
  for (const res of [...clients]) {
    dropClient(res);
    try { res.end(); } catch {}
  }
}
