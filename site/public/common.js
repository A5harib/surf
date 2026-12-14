// Shared by the dashboard and the live view.
async function api(path, body, { timeoutMs = 15000 } = {}) {
  const signal = typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(timeoutMs) : undefined;
  const r = await fetch('/v1/' + path, body === undefined
    ? { credentials: 'same-origin', cache: 'no-store', signal }
    : { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(j.error || 'HTTP ' + r.status), { status: r.status, body: j });
  return j;
}

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => '&#' + c.charCodeAt(0) + ';');
const ago = (t) => {
  if (!t) return 'never';
  const s = Math.max(0, Math.round((Date.now() - t) / 1000));
  if (s < 60) return s + ' s ago';
  if (s < 3600) return Math.round(s / 60) + ' min ago';
  if (s < 86400) return Math.round(s / 3600) + ' h ago';
  return new Date(t).toLocaleDateString();
};
const hostOf = (u) => { try { const x = new URL(u); return x.host + (x.pathname === '/' ? '' : x.pathname); } catch { return u || ''; } };
const wsUrl = (tunnel, params) => {
  const base = tunnel.replace(/^http/, 'ws').replace(/\/$/, '') + '/ws';
  if (!params) return base;
  const qs = new URLSearchParams(params).toString();
  return qs ? `${base}?${qs}` : base;
};

function toast(msg, ms = 3200) {
  const t = document.createElement('div');
  t.className = 'toast';
  t.textContent = msg;
  document.body.append(t);
  setTimeout(() => t.remove(), ms);
}

// One control command (stop, start) to a profile on a computer, over a short-lived control socket.
async function control(deviceId, profile, msg) {
  const t = await api('live/token', { deviceId, profile, scope: 'control' });
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl(t.url), ['surf.v1', 'tok.' + t.token]);
    const timer = setTimeout(() => { ws.close(); reject(new Error('no answer from the computer')); }, 20000);
    ws.onopen = () => ws.send(JSON.stringify(msg));
    ws.onmessage = (e) => {
      const d = JSON.parse(e.data);
      if (d.t === 'done') { clearTimeout(timer); ws.close(); resolve(d.out); }
      if (d.t === 'err') { clearTimeout(timer); ws.close(); reject(new Error(d.msg)); }
    };
    ws.onerror = () => { clearTimeout(timer); reject(new Error('could not reach the computer')); };
  });
}

if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
