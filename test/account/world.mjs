// What the account tests share: a mock database behind the real site session code, signed device calls, and a small
// login site with server-side sessions (cookie login and a token-in-localStorage login).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { deviceKey, apiKey, requestSig, safeEqual } from '../../src/remote/sign.js';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const listen = (h) => new Promise((r) => { const s = http.createServer(h); s.listen(0, '127.0.0.1', () => r(s)); });
const bodyOf = async (req) => { let b = ''; for await (const c of req) b += c; return b; };

export async function world(tag) {
  const TMP = fs.mkdtempSync(path.join(os.tmpdir(), `surf-${tag}-`));
  const rows = new Map();
  const db = await listen(async (req, res) => {
    const u = new URL(req.url, 'http://x'), q = u.searchParams, b = await bodyOf(req);
    if (req.headers.apikey !== 'db-key') { res.writeHead(401); return res.end('{}'); }
    const send = (c, d) => { res.writeHead(c, { 'content-type': 'application/json' }); res.end(d === undefined ? '' : JSON.stringify(d)); };
    const hit = [...rows.values()].filter((r) => ['profile_name', 'hash'].every((k) => {
      const f = q.get(k); if (!f) return true;
      return f.startsWith('like.') ? r[k].startsWith(f.slice(5, -1)) : r[k] === f.slice(3);
    }));
    if (req.method === 'GET') return send(200, hit);
    const d = JSON.parse(b);
    if (req.method === 'PATCH') { hit.forEach((r) => Object.assign(r, d)); return send(200, hit); }
    if (rows.has(d.profile_name) && !q.get('on_conflict')) return send(409, {});
    rows.set(d.profile_name, d); send(201, [d]);
  });
  process.env.SESSIONS_SUPABASE_URL = `http://127.0.0.1:${db.address().port}`;
  process.env.SESSIONS_SUPABASE_KEY = 'db-key';
  const api = await import('../../site/lib/sessions.js');
  const MASTER = crypto.randomBytes(32).toString('base64url'), devices = new Map();
  const state = { conflicts: 0, calls: 0, down: false, beats: [], pairs: new Map() };
  const site = await listen(async (req, res) => {
    const b = await bodyOf(req), send = (c, d) => { res.writeHead(c, { 'content-type': 'application/json' }); res.end(JSON.stringify(d)); };
    state.calls++;
    if (state.down) return req.socket.destroy();
    const j = JSON.parse(b || '{}');
    if (req.url === '/v1/pair/start') { const id = crypto.randomUUID(); state.pairs.set(id, null); return send(200, { pairingId: id, code: 'ABCD-2345', pollSecret: 'x', expiresAt: Date.now() + 60000 }); }
    if (req.url === '/v1/pair/poll') { const d = state.pairs.get(j.pairingId); return d ? send(200, { status: 'paired', ...d }) : send(202, { status: 'pending' }); }
    const id = req.headers['x-surf-device'], d = devices.get(id);
    if (!d || d.removed || !safeEqual(req.headers['x-surf-sig'] || '', requestSig(apiKey(d.deviceKey), { method: 'POST', path: req.url, ts: Number(req.headers['x-surf-ts']), body: b }))) return send(401, { error: 'unknown device' });
    if (req.url === '/v1/device/account') return send(200, { key: api.accountKey(MASTER, d.account), account: d.account, email: `${d.account}@test`, name: d.name });
    if (req.url === '/v1/device/sessions') return send(200, { sessions: await api.listSessions(d.account) });
    if (req.url === '/v1/device/session/get') return send(200, await api.getSession(d.account, j.profile, j.known));
    if (req.url === '/v1/device/session/put') {
      if (await api.putSession(d.account, j.profile, { ...j, base: j.base || null, by: d.name })) return send(200, { ok: true });
      state.conflicts++; return send(409, { error: 'another computer saved first' });
    }
    if (req.url === '/v1/device/heartbeat') state.beats.push(j);
    send(200, { ok: true });
  });
  const SITE = `http://127.0.0.1:${site.address().port}`;

  // http://<anything>.localhost:<port>: each name is its own site to Chrome.
  const live = new Map(), tokens = new Map();
  const shop = await listen(async (req, res) => {
    const u = new URL(req.url, 'http://x'), sid = /(?:^|; )sid=([^;]+)/.exec(req.headers.cookie || '')?.[1], tok = req.headers['x-token'];
    const html = (b, h = {}) => { res.writeHead(200, { 'content-type': 'text/html', ...h }); res.end(`<!doctype html><title>shop</title>${b}`); };
    if (u.pathname === '/api/me') { res.writeHead(200); return res.end(tokens.get(tok) || 'nobody'); }
    if (u.pathname === '/login') {
      const f = new URLSearchParams(await bodyOf(req)), id = crypto.randomUUID();
      if (f.get('password') !== 'hunter2') return html('wrong');
      live.set(id, f.get('email'));
      res.writeHead(303, { location: '/', 'set-cookie': `sid=${id}; HttpOnly; Path=/; SameSite=Lax${f.get('short') ? '' : '; Max-Age=864000'}` }); return res.end();
    }
    if (u.pathname === '/logout') { live.delete(sid); res.writeHead(303, { location: '/', 'set-cookie': 'sid=; Path=/; Max-Age=0' }); return res.end(); }
    if (u.pathname === '/tlogin') { const t = crypto.randomUUID(); tokens.set(t, u.searchParams.get('who')); return html(`<p>ok</p><script>localStorage.setItem('token','${t}')</script>`); }
    if (u.pathname === '/tlogout') return html(`<p>ok</p><script>localStorage.removeItem('token')</script>`);
    if (u.pathname === '/token') return html(`<p id=w></p><script>fetch('/api/me',{headers:{'x-token':localStorage.getItem('token')||''}}).then(r=>r.text()).then(t=>{w.textContent='token user: '+t})</script>`);
    html(live.has(sid) ? `<p>Signed in as ${live.get(sid)}</p>` : '<p>Signed out</p><form method=post action=/login><input name=email><input name=password type=password><button>Sign in</button></form>');
  });
  const PORT = shop.address().port;

  const CLEAN = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(SURF_|BW_|OP_|SESSIONS_)/.test(k)));
  function pair(name, account) {
    const deviceId = `dev-${name}`, key = deviceKey(MASTER, deviceId, 1);
    devices.set(deviceId, { deviceKey: key, account, name });
    return { deviceId, deviceKey: key, name };
  }
  function pc(name, account, extra = {}) {
    const HOME = path.join(TMP, name);
    fs.mkdirSync(HOME, { recursive: true });
    if (account) fs.writeFileSync(path.join(HOME, 'remote.json'), JSON.stringify({ site: SITE, ...pair(name, account) }));
    const env = { ...CLEAN, SURF_HOME: HOME, SURF_REMOTE_SITE: SITE, SURF_REMOTE_TUNNEL: 'none', SURF_OPENED_LOG: path.join(HOME, 'opened.txt'), SURF_OFFSCREEN: '1', SURF_ACCOUNT_TICK_MS: '1000', ...extra };
    const S = (...argv) => new Promise((resolve, reject) => execFile(process.execPath, [path.join(ROOT, 'bin', 'surf.js'), ...argv, '--json'], { env, timeout: 90000, maxBuffer: 1 << 24 }, (e, out, err) => {
      let r; try { r = JSON.parse(out); } catch { return reject(new Error(`${argv.join(' ')}: ${out.slice(0, 200)} ${err.slice(0, 300)}`)); }
      r.ok ? resolve(Object.assign(Object(r.out), { notice: r.notice })) : reject(new Error(`${argv.join(' ')}: ${r.error}`));
    }));
    const see = async (url) => { await S('open', url); let t = ''; for (let i = 0; i < 25 && !/Signed|token user|\bok\b|wrong/.test(t); i++) { await sleep(150); t = String(await S('text')).replace(/url:.*/, ''); } if (!/Signed|token user|\bok\b/.test(t)) console.log(`  [${name}] ${url} -> ${await S('eval', 'location.href+document.body.innerHTML+JSON.stringify(localStorage)').catch((e) => e.message)}\n${String(await S('tabs').catch(() => ''))}`); return t; };
    const run = (script, ...argv) => new Promise((resolve) => execFile(process.execPath, [path.join(ROOT, script), ...argv], { env, timeout: 90000 }, (e, out, err) => resolve({ code: e?.code || 0, out: out + err })));
    return { name, HOME, env, S, run, see, log: () => { try { return fs.readFileSync(path.join(HOME, 'daemon.log'), 'utf8'); } catch { return ''; } } };
  }
  return {
    TMP, SITE, MASTER, rows, devices, state, live, tokens, pc, pair, api, url: (host, p = '/') => `http://${host}.localhost:${PORT}${p}`,
    async close(pcs) {
      await Promise.all(pcs.map((p) => p.S('stop').catch(() => {})));
      for (const s of [db, site, shop]) { s.closeAllConnections?.(); s.close(); }
      try { fs.rmSync(TMP, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }); } catch (e) { console.log(`  left ${TMP}: ${e.code}`); }
    },
  };
}

export function tester() {
  const t = { pass: 0, failed: 0 };
  t.test = async (name, fn) => {
    const at = Date.now();
    try { await fn(); t.pass++; console.log(`  ok   ${name} (${Date.now() - at} ms)`); } catch (e) { t.failed++; console.log(`  FAIL ${name}\n       ${e.stack.split('\n').slice(0, 3).join('\n       ')}`); }
  };
  t.done = () => { console.log(`\n${t.pass} passed, ${t.failed} failed`); process.exit(t.failed ? 1 : 0); };
  return t;
}
export const ok = (v, m = 'not true') => { if (!v) throw new Error(m); };
export const has = (s, x) => ok(String(s).includes(x), `no "${x}" in: ${JSON.stringify(String(s).slice(0, 300))}`);
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const until = async (fn, ms, what) => { for (const t = Date.now(); Date.now() - t < ms; await sleep(300)) { const v = await fn(); if (v) return v; } throw new Error(`waited ${ms} ms for ${what}`); };
