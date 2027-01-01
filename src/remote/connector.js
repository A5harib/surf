// The remote connector: one long-running process per computer, the only part of surf that faces the internet.
//
//   phone (surf site page) --wss--> tunnel --> this process (127.0.0.1) --ws + daemon token--> profile daemon
//
// - Listens on 127.0.0.1 only. The tunnel (Tailscale Funnel, or a Cloudflare quick tunnel) is an outbound
//   connection from this computer, so no router port is opened. Chrome's debugging port and the daemons'
//   ports are never behind the tunnel: the tunnel points at this server, and this server speaks only /ws.
// - Every HTTP request and every WebSocket connect needs a live token: signed by the surf site with this
//   computer's live key, for this device, unexpired (90 s), never seen before, and on a WebSocket from the
//   site's origin. An open socket must present a fresh token every minute or it is closed.
// - Repeated bad tokens from one address lock that address out for 15 minutes.
// - Every 20 s it polls local daemons and reports changes to the site (plus a 5 min keepalive while idle),
//   and it forwards each takeover from a daemon's event stream to the site, which logs it and sends the push.
//
// Run by "surf remote start" (src/remote.js). Logs to remote.log, never a token, key or typed text.
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer, WebSocket } from 'ws';
import { files, readPairing, alive, takeoverUrl } from './config.js';
import { setupState } from '../onboard.js';
import { apiKey, liveKey, unseal, requestSig } from './sign.js';
import { startTunnel } from './tunnel.js';
import { base as baseDir, profileHome, readState, ensureDaemon, send, NAME_RE } from '../client.js';

const BASE = baseDir();
const F = files(BASE);
const VERSION = (() => { try { return JSON.parse(fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version; } catch { return '0'; } })();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const logToFile = process.argv.includes('--log');
const log = (...a) => {
  const line = `[${new Date().toISOString()}] ${a.map((x) => (typeof x === 'string' ? x : String(x))).join(' ')}\n`;
  if (logToFile) {
    try { fs.appendFileSync(F.log, line); return; } catch {}
  }
  process.stdout.write(line);
};

export const BEAT_MS = 20000;
export const KEEPALIVE_MS = 5 * 60000;
export const BACKOFF_BASE_MS = 2000;
export const BACKOFF_CAP_MS = 60000;
export const TOKEN_SKEW_S = 30;
const LOCK_FAILS = 8, LOCK_WINDOW = 10 * 60000, LOCK_MS = 15 * 60000;

// Exponential backoff capped at `cap` ms (2s, 4s, 8s, 16s, 32s, 60s, 60s...).
export function backoffMs(attempt, { base = BACKOFF_BASE_MS, cap = BACKOFF_CAP_MS } = {}) {
  return Math.min(cap, base * 2 ** Math.min(20, Math.max(0, attempt - 1)));
}

// Fingerprint of the parts of a heartbeat that represent real state (excluding ticking clocks).
export function statusFingerprint(status) {
  return JSON.stringify({
    tunnel: status?.tunnel ?? null,
    version: status?.version ?? '',
    host: status?.host ?? '',
    platform: status?.platform ?? '',
    synced: status?.synced ?? null,
    profiles: (status?.profiles || []).map((p) => ({
      name: p.name,
      running: !!p.running,
      lastUsed: p.running ? 0 : (p.lastUsed || 0),
      browser: p.browser || '',
      tabs: p.tabs || [],
      agents: (p.agents || []).map(({ runningMs, ...rest }) => rest),
      handoff: !!p.handoff,
      viewers: p.viewers || 0,
      takeovers: p.takeovers || [],
      activity: p.activity || [],
    })),
  });
}

// ---- auth -----------------------------------------------------------------------
export class Gate {
  constructor({ deviceId, deviceKey, siteOrigin, now = () => Date.now() }) {
    this.deviceId = deviceId;
    this.key = liveKey(deviceKey);
    this.siteOrigin = siteOrigin;
    this.now = now;
    this.seen = new Map();   // jti -> exp (s)
    this.fails = new Map();  // address -> [ms]
    this.locked = new Map(); // address -> until ms
  }

  isLocked(addr) {
    const until = this.locked.get(addr);
    if (until && until > this.now()) return true;
    if (until) this.locked.delete(addr);
    return false;
  }

  fail(addr) {
    const t = this.now();
    const list = (this.fails.get(addr) || []).filter((x) => t - x < LOCK_WINDOW);
    list.push(t);
    this.fails.set(addr, list);
    if (list.length >= LOCK_FAILS) { this.locked.set(addr, t + LOCK_MS); this.fails.delete(addr); log(`locked out ${addr} for 15 min after ${list.length} bad tokens`); }
  }

  // -> claims or null. Marks the token used: each one opens one connection or refreshes one.
  check(token, addr) {
    if (this.isLocked(addr)) return null;
    const c = unseal(this.key, token, 'live', { now: this.now(), skew: TOKEN_SKEW_S });
    if (!c || c.d !== this.deviceId || typeof c.jti !== 'string' || this.seen.has(c.jti) || typeof c.sub !== 'string' || !NAME_RE.test(String(c.prof || ''))) {
      this.fail(addr);
      return null;
    }
    this.seen.set(c.jti, c.exp);
    const nowS = this.now() / 1000;
    if (this.seen.size > 5000) for (const [j, e] of this.seen) if (e + TOKEN_SKEW_S < nowS) this.seen.delete(j);
    return c;
  }
}

// The address a request came from. Behind Tailscale Funnel or cloudflared every socket is loopback, and the
// tunnel puts the caller's address in a header. Off the tunnel (tests), the socket address.
// The last X-Forwarded-For entry is the one the tunnel added; anything before it came from the caller.
export function addressOf(req) {
  const h = req.headers['cf-connecting-ip'] || (req.headers['x-forwarded-for'] || '').split(',').at(-1).trim();
  return String(h || req.socket.remoteAddress || 'unknown').slice(0, 64);
}

const tokenFromProtocols = (header) => {
  const list = String(header || '').split(',').map((s) => s.trim());
  return { ok: list.includes('surf.v1'), token: (list.find((p) => p.startsWith('tok.')) || '').slice(4) };
};

// ---- site calls -------------------------------------------------------------------------
export function siteClient(pair) {
  const k = apiKey(pair.deviceKey);
  return async (route, body) => {
    const path = `/v1/${route}`;
    const text = JSON.stringify(body);
    const ts = Date.now();
    const r = await fetch(new URL(path, pair.site), {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-surf-device': pair.deviceId, 'x-surf-ts': String(ts), 'x-surf-sig': requestSig(k, { method: 'POST', path, ts, body: text }) },
      body: text,
      signal: AbortSignal.timeout(15000),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw Object.assign(new Error(j.error || `site said HTTP ${r.status}`), { status: r.status });
    return j;
  };
}

// ---- profiles and their daemons ---------------------------------------------------------
export function listProfiles(base = BASE) {
  const names = ['default'];
  try { for (const d of fs.readdirSync(path.join(base, 'profiles'), { withFileTypes: true })) if (d.isDirectory() && NAME_RE.test(d.name)) names.push(d.name); } catch {}
  return names;
}
// When a profile was last used: the newest of the files its daemon writes. A running one is in use now.
export function lastUsedOf(name) {
  let t = 0;
  for (const f of ['daemon.log', 'daemon.json', 'agent-tabs.json', 'sync-state.json']) {
    try { t = Math.max(t, fs.statSync(path.join(profileHome(name), f)).mtimeMs); } catch {}
  }
  return Math.round(t);
}
const pathsOf = (name) => { const home = profileHome(name); return { name, home, state: path.join(home, 'daemon.json'), log: path.join(home, 'daemon.log') }; };
const liveState = (name) => { const st = readState(pathsOf(name)); return st && st.port && alive(st.pid) ? st : null; };

function daemonGet(st, p) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: st.port, path: p, method: 'GET', headers: { 'x-surf-token': st.token }, agent: false, timeout: 4000 }, (res) => {
      let b = '';
      res.on('data', (c) => { b += c; });
      res.on('end', () => { try { resolve(res.statusCode === 200 ? JSON.parse(b) : null); } catch { resolve(null); } });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end();
  });
}

function daemonPost(st, p, body) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body || {});
    const req = http.request({
      host: '127.0.0.1',
      port: st.port,
      path: p,
      method: 'POST',
      headers: { 'x-surf-token': st.token, 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) },
      agent: false,
      timeout: 4000,
    }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode === 200));
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end(data);
  });
}

// The site's setup checklist: are this computer's logins synced, are passwords connected.
function syncedOf() {
  try { const s = setupState(BASE); return s.synced && { ...s.synced, bitwarden: s.bitwarden }; } catch { return null; }
}

// ---- the connector ----------------------------------------------------------------------
export async function run({
  tunnel: tunnelKind = 'auto',
  port: wantPort = 0,
  publicUrl = null,
  startTunnelFn = startTunnel,
  beatMs = BEAT_MS,
  keepaliveMs = KEEPALIVE_MS,
  backoffBaseMs = BACKOFF_BASE_MS,
  backoffCapMs = BACKOFF_CAP_MS,
  onStop = null,
} = {}) {
  const pair = readPairing(BASE);
  if (!pair) throw new Error('not paired: run "surf remote connect" first');
  const siteOrigin = new URL(pair.site).origin;
  const gate = new Gate({ deviceId: pair.deviceId, deviceKey: pair.deviceKey, siteOrigin });
  const site = siteClient(pair);
  const reported = new Map(); // takeover id -> profile, sent to the site
  const activity = new Map(); // profile -> [{ agent, cmd, ok, at }]
  const streams = new Map();  // profile -> { req, pid }
  let tunnelUrl = publicUrl, tun = null, stopping = false;

  // ---- HTTP + WebSocket server ----
  const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024, perMessageDeflate: false, handleProtocols: (set) => (set.has('surf.v1') ? 'surf.v1' : false) });
  const server = http.createServer((req, res) => {
    const addr = addressOf(req);
    const deny = (code, msg) => { res.writeHead(code, { 'content-type': 'text/plain', 'cache-control': 'no-store' }); res.end(msg); };
    if (gate.isLocked(addr)) return deny(429, 'locked out, try again later');
    const m = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization || '');
    const claims = m ? gate.check(m[1], addr) : (gate.fail(addr), null);
    if (!claims) return deny(401, 'surf remote: open this computer from the surf site');
    if (req.method === 'GET' && (req.url || '').split('?')[0] === '/health') { res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' }); return res.end(JSON.stringify({ ok: true, device: pair.deviceId })); }
    return deny(404, 'not found');
  });
  server.on('upgrade', (req, socket, head) => {
    const addr = addressOf(req);
    const refuse = (code, why) => { socket.end(`HTTP/1.1 ${code}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`); log(`refused ws from ${addr}: ${why}`); };
    if ((req.url || '').split('?')[0] !== '/ws') { gate.fail(addr); return refuse('404 Not Found', 'path'); }
    if (gate.isLocked(addr)) return refuse('429 Too Many Requests', 'locked out');
    if (req.headers.origin !== siteOrigin) { gate.fail(addr); return refuse('403 Forbidden', 'origin'); }
    const { ok, token } = tokenFromProtocols(req.headers['sec-websocket-protocol']);
    const claims = ok && token ? gate.check(token, addr) : (gate.fail(addr), null);
    if (!claims) return refuse('401 Unauthorized', 'token');
    try { socket.setNoDelay(true); } catch {}
    const hint = new URL(req.url || '/ws', 'http://x').searchParams;
    wss.handleUpgrade(req, socket, head, (ws) => session(ws, claims, addr, hint).catch((e) => { log('session error', e.message); try { ws.close(1011, 'error'); } catch {} }));
  });

  async function session(phone, claims, addr, hint = new URLSearchParams()) {
    let exp = claims.exp;
    const who = claims.sub;
    log(`live ${claims.sc} for ${who.replace(/(.).*@/, '$1***@')} profile ${claims.prof}${claims.tk ? ` takeover ${claims.tk}` : ''} from ${addr}`);
    const expiry = setInterval(() => { if (Date.now() / 1000 > exp + TOKEN_SKEW_S) phone.close(4401, 'sign-in expired'); }, 5000);
    phone.on('close', () => clearInterval(expiry));
    const refresh = (d) => {
      const c = gate.check(d.token, addr);
      if (!c || c.sub !== who || c.prof !== claims.prof) { phone.close(4401, 'bad token'); return; }
      exp = c.exp;
    };

    if (claims.sc === 'control') {
      phone.on('message', async (data, bin) => {
        if (bin) return;
        let d; try { d = JSON.parse(String(data)); } catch { return; }
        if (d.t === 'auth') return refresh(d);
        if (d.t === 'ping') { phone.send(JSON.stringify({ t: 'pong', ts: d.ts || 0 })); return; }
        try {
          const out = await control(d, claims.prof);
          phone.send(JSON.stringify({ t: 'done', of: d.t, out }));
        } catch (e) { phone.send(JSON.stringify({ t: 'err', of: d.t, msg: e.message })); }
      });
      phone.send(JSON.stringify({ t: 'hello', scope: 'control', profile: claims.prof }));
      return;
    }

    // A live view: the profile's daemon, started if it is not running.
    const st = liveState(claims.prof) || await ensureDaemon(pathsOf(claims.prof));
    const q = new URLSearchParams({ who, scope: 'view' });
    if (claims.tk) q.set('takeover', claims.tk);
    // Forward safe, non-secret display/network hints so the daemon renders the right size and tier on frame 1.
    for (const k of ['m', 'w', 'h', 'dpr', 'q', 'webp', 'net']) {
      const v = hint.get(k);
      if (v && v.length <= 24) q.set(k, v);
    }
    const local = new WebSocket(`ws://127.0.0.1:${st.port}/remote?${q}`, { headers: { 'x-surf-token': st.token }, perMessageDeflate: false });
    const pending = [];
    local.on('open', () => { for (const m of pending.splice(0)) local.send(m); });
    local.on('message', (data, bin) => {
      if (phone.readyState !== 1) return;
      if (bin && phone.bufferedAmount > 256 * 1024) {
        // The phone socket is backed up: drop this frame and tell the daemon immediately so it frees inflight and adapts down.
        if (local.readyState === 1) local.send('{"t":"dropped"}');
        return;
      }
      phone.send(data, { binary: bin });
    });
    local.on('close', () => { if (phone.readyState === 1) phone.close(1012, 'browser went away'); });
    local.on('error', (e) => { log('daemon socket', e.message); });
    phone.on('message', (data, bin) => {
      if (bin) return;
      const s = String(data);
      if (s.length > 64 * 1024) return;
      let d; try { d = JSON.parse(s); } catch { return; }
      if (d?.t === 'auth') return refresh(d);
      if (local.readyState === 1) local.send(s); else if (local.readyState === 0) pending.push(s);
    });
    phone.on('close', () => { try { local.close(); } catch {} });
    phone.on('error', () => {});
  }

  // Stop button and friends. Only for the profile named in the token.
  async function control(d, prof) {
    const st = liveState(prof);
    if (d.t === 'stop') {
      if (!st) return 'not running';
      const r = await send(st, [{ cmd: 'stop', args: [], flags: {} }]).catch((e) => [{ ok: false, error: e.message }]);
      log(`stop ${prof} from the site: ${r[0]?.ok ? 'stopped' : r[0]?.error}`);
      setTimeout(() => beat().catch(() => {}), 500);
      return r[0]?.ok ? 'stopped' : r[0]?.error;
    }
    if (d.t === 'kill-agent' && typeof d.agent === 'string') {
      if (!st) return 'not running';
      const r = await send(st, [{ cmd: 'kill-agent', args: [d.agent.slice(0, 40)], flags: {} }]).catch((e) => [{ ok: false, error: e.message }]);
      return r[0]?.ok ? String(r[0].out) : r[0]?.error;
    }
    if (d.t === 'start') { await ensureDaemon(pathsOf(prof)); setTimeout(() => beat().catch(() => {}), 1500); return 'started'; }
    throw new Error('unknown control');
  }

  // ---- daemon event streams: takeovers and activity ----
  function watch(name, st) {
    const cur = streams.get(name);
    if (cur && cur.pid === st.pid && !cur.dead) return;
    cur?.req?.destroy();
    const entry = { pid: st.pid, dead: false, req: null };
    streams.set(name, entry);
    const req = http.request({ host: '127.0.0.1', port: st.port, path: '/events', method: 'GET', headers: { 'x-surf-token': st.token, accept: 'text/event-stream' }, agent: false }, (res) => {
      if (res.statusCode !== 200) { entry.dead = true; res.resume(); return; }
      let buf = '';
      res.setEncoding('utf8');
      res.on('data', (c) => {
        buf += c;
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const frame = buf.slice(0, i); buf = buf.slice(i + 2);
          const type = /^event: (.+)$/m.exec(frame)?.[1];
          const data = /^data: (.+)$/m.exec(frame)?.[1];
          if (type && data) { try { onEvent(name, type, JSON.parse(data)); } catch {} }
        }
      });
      res.on('end', () => { entry.dead = true; });
      res.on('error', () => { entry.dead = true; });
    });
    req.on('error', () => { entry.dead = true; });
    req.end();
    entry.req = req;
  }

  function onEvent(prof, type, e) {
    if (type === 'command') {
      const list = activity.get(prof) || [];
      list.push({ agent: e.agent || '', cmd: String(e.cmd || '').slice(0, 30), ok: !!e.ok, at: e.ts || Date.now() });
      activity.set(prof, list.slice(-8));
    } else if (type === 'takeover-start') reportStart(prof, e);
    else if (type === 'takeover-end') {
      reported.delete(e.id);
      site('device/takeover', { op: 'end', id: e.id, reason: String(e.reason || ''), by: String(e.by || '') }).catch((err) => log('takeover end not sent:', err.message));
      setTimeout(() => beat().catch(() => {}), 300);
    }
  }

  function reportStart(prof, t) {
    if (reported.has(t.id)) return;
    reported.set(t.id, prof);
    site('device/takeover', { op: 'start', id: t.id, profile: prof, msg: t.msg, agent: t.agent || '', title: t.title || '', url: t.url || '' })
      .then((r) => {
        log(`takeover ${t.id} on ${prof} sent, ${r.pushed} push${r.pushed === 1 ? '' : 'es'}`);
        if (r?.id) {
          const st = liveState(prof);
          const url = takeoverUrl(pair.site, pair.deviceId, prof, r.id);
          if (st) daemonPost(st, '/remote/takeover-ack', { id: t.id, siteId: r.id, url }).catch(() => {});
        }
      })
      .catch((err) => { reported.delete(t.id); log('takeover start not sent:', err.message); });
  }

  // ---- heartbeat ----
  let beating = null;
  let lastSentFp = null;
  let lastSentAt = 0;
  async function beat({ force = false } = {}) {
    if (stopping) return false;
    if (beating) {
      const sent = await beating;
      if (!force || sent || stopping) return sent;
    }
    beating = (async () => {
      const profiles = [];
      for (const name of listProfiles()) {
        const st = liveState(name);
        let sum = null;
        if (st) { sum = await daemonGet(st, '/remote/state').catch(() => null); if (sum) watch(name, st); }
        if (sum) for (const t of sum.takeovers || []) reportStart(name, t); // one that began before we were listening
        profiles.push({ name, running: !!sum, lastUsed: sum ? Date.now() : lastUsedOf(name), ...(sum || { browser: 'stopped', tabs: [], agents: [], takeovers: [] }), activity: activity.get(name) || [] });
      }
      if (stopping) return false;
      const now = Date.now();
      const status = { tunnel: tunnelUrl, version: VERSION, host: os.hostname(), platform: process.platform, profiles, synced: syncedOf(), at: now };
      const fp = statusFingerprint(status);
      if (!force && lastSentAt > 0 && fp === lastSentFp && now - lastSentAt < keepaliveMs) return false;
      await site('device/heartbeat', { status });
      lastSentFp = fp;
      lastSentAt = now;
      return true;
    })().finally(() => { beating = null; });
    return beating;
  }

  // ---- start ----
  await new Promise((r, j) => { server.once('error', j); server.listen(wantPort, '127.0.0.1', r); });
  const port = server.address().port;
  log(`listening on 127.0.0.1:${port} for ${siteOrigin}`);
  const wantTunnel = !publicUrl && tunnelKind !== 'none';
  let tunnelFailures = 0, nextTunnelAt = 0;
  const startedAt = Date.now();
  const writeRun = () => fs.writeFileSync(F.run, JSON.stringify({
    pid: process.pid,
    port,
    tunnel: tunnelUrl,
    site: pair.site,
    deviceId: pair.deviceId,
    started: startedAt,
    tunnelKind: tun?.kind || (publicUrl ? 'given' : wantTunnel ? 'reconnecting' : 'none'),
  }), { mode: 0o600 });

  async function ensureTunnel(initial = false) {
    if (!wantTunnel) return true;
    if (tun && !tun.dead) return true;
    if (!initial && Date.now() < nextTunnelAt) return false;
    if (tun && tun.dead) {
      log('tunnel exited, reconnecting');
      tunnelUrl = null;
      tun = null;
      writeRun();
    }
    try {
      const next = await startTunnelFn(tunnelKind, port, log);
      tun = next;
      tunnelUrl = next.url;
      if (tunnelFailures) log(`tunnel reconnected after ${tunnelFailures} failed attempt(s): ${tunnelUrl}`);
      else log(`tunnel: ${tunnelUrl}`);
      tunnelFailures = 0;
      nextTunnelAt = 0;
      writeRun();
      return true;
    } catch (e) {
      tunnelFailures++;
      const wait = backoffMs(tunnelFailures, { base: backoffBaseMs, cap: backoffCapMs });
      nextTunnelAt = Date.now() + wait;
      log(`tunnel ${initial ? 'unavailable on start' : 'reconnect failed'} (attempt ${tunnelFailures}, retry in ${Math.round(wait / 1000)}s):`, e.message);
      if (initial) writeRun();
      return false;
    }
  }

  if (wantTunnel) await ensureTunnel(true);
  else { log(`tunnel: ${tunnelUrl || 'none'}`); writeRun(); }

  const sleepUntil = async (ms, wake) => {
    const end = Date.now() + ms;
    while (!stopping && Date.now() < end) {
      if (wake && wake()) break;
      await sleep(Math.min(250, Math.max(25, end - Date.now())));
    }
  };

  let beatFailures = 0;
  const loop = async () => {
    while (!stopping) {
      await ensureTunnel(false);
      if (stopping) break;
      try {
        await beat();
        if (beatFailures) log(`site reconnected after ${beatFailures} failed attempt(s)`);
        beatFailures = 0;
      } catch (e) {
        beatFailures++;
        if (e.status === 401 && /removed|unknown/.test(e.message)) {
          log('this computer was removed on the site; stopping');
          await stop();
          return;
        }
        const wait = backoffMs(beatFailures, { base: backoffBaseMs, cap: backoffCapMs });
        log(`site unreachable (attempt ${beatFailures}, retry in ${Math.round(wait / 1000)}s):`, e.message);
        await sleepUntil(wait, () => wantTunnel && (!tun || tun.dead) && Date.now() >= nextTunnelAt);
        continue;
      }
      const wait = wantTunnel && (!tun || tun.dead) ? Math.min(beatMs, Math.max(250, nextTunnelAt - Date.now())) : beatMs;
      await sleepUntil(wait, () => wantTunnel && (!tun || tun.dead) && Date.now() >= nextTunnelAt);
    }
  };
  loop();

  async function stop() {
    if (stopping) return;
    stopping = true;
    log('stopping');
    for (const s of streams.values()) s.req?.destroy();
    await site('device/heartbeat', { status: null, offline: true }).catch(() => {});
    await tun?.close?.().catch?.(() => {});
    for (const c of wss.clients) { try { c.close(1001, 'computer going offline'); } catch {} }
    server.close();
    try { if (JSON.parse(fs.readFileSync(F.run, 'utf8')).pid === process.pid) fs.unlinkSync(F.run); } catch {}
    try { if (fs.readFileSync(F.lock, 'utf8') === String(process.pid)) fs.unlinkSync(F.lock); } catch {}
    onStop?.();
  }
  return { port, get tunnel() { return tunnelUrl; }, stop, beat: (opts) => beat({ force: true, ...opts }), gate };
}

// ---- as a process ----------------------------------------------------------------
function lock() {
  fs.mkdirSync(BASE, { recursive: true });
  for (let i = 0; i < 3; i++) {
    try { const fd = fs.openSync(F.lock, 'wx', 0o600); fs.writeSync(fd, String(process.pid)); fs.closeSync(fd); return true; } catch (e) { if (e.code !== 'EEXIST') throw e; }
    const pid = Number(fs.readFileSync(F.lock, 'utf8'));
    if (alive(pid)) return false;
    try { fs.unlinkSync(F.lock); } catch {}
  }
  return false;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (!lock()) { log('another connector is running'); process.exit(0); }
  const arg = (n) => { const i = process.argv.indexOf(`--${n}`); return i > 0 ? process.argv[i + 1] : undefined; };
  run({
    tunnel: arg('tunnel') || process.env.SURF_REMOTE_TUNNEL || 'auto',
    port: Number(arg('port') || process.env.SURF_REMOTE_PORT || 0),
    publicUrl: arg('public-url') || null,
    onStop: () => setTimeout(() => process.exit(0), 50).unref(),
  })
    .then((c) => {
      const bye = () => c.stop().finally(() => process.exit(0));
      process.on('SIGINT', bye); process.on('SIGTERM', bye);
      // Windows has no SIGTERM from taskkill without /F; "surf remote stop" asks over a file instead.
      setInterval(() => { try { if (fs.existsSync(F.run + '.stop')) { fs.unlinkSync(F.run + '.stop'); bye(); } } catch {} }, 500).unref();
    })
    .catch((e) => { log('connector failed:', e.message); try { fs.unlinkSync(F.lock); } catch {} process.exit(1); });
  process.on('uncaughtException', (e) => log('uncaught', e?.stack || e));
  process.on('unhandledRejection', (e) => log('unhandled', e?.stack || e));
}
