// Remote mode, end to end on this machine without a tunnel: the connector in process, a real daemon and
// headless Chrome in a temp SURF_HOME, and a fake surf site that checks every signed call.
//   node test/remote/run.js
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';

const HOME = path.join(os.tmpdir(), `surf-remote-test-${process.pid}`);
fs.mkdirSync(HOME, { recursive: true });
process.env.SURF_HOME = HOME;
process.env.SURF_NOTIFY = '0';
process.env.SURF_IDLE_MINUTES = '0';

const sign = await import('../../src/remote/sign.js');
const { WebSocket } = await import('ws');

let pass = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); pass++; console.log(`  ok   ${name}`); }
  catch (e) { failed++; console.log(`  FAIL ${name}\n       ${String(e?.stack || e).split('\n').slice(0, 5).join('\n       ')}`); }
}
const eq = (a, b, msg = '') => { if (a !== b) throw new Error(`${msg} expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`); };
const ok = (v, msg) => { if (!v) throw new Error(msg); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 10000, what = 'condition') => { const t = Date.now(); for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t > ms) throw new Error(`timed out waiting for ${what}`); await sleep(100); } };

console.log('remote: tokens and signatures');

await test('site/lib/sign.js is the same file as src/remote/sign.js', () => {
  eq(fs.readFileSync(new URL('../../site/lib/sign.js', import.meta.url), 'utf8'), fs.readFileSync(new URL('../../src/remote/sign.js', import.meta.url), 'utf8'));
});

await test('seal and unseal: purpose, expiry, tampering, skew', () => {
  const k = crypto.randomBytes(32);
  const t = sign.seal(k, { p: 'live', d: 'x' }, 60);
  eq(sign.unseal(k, t, 'live').d, 'x');
  eq(sign.unseal(k, t, 'session'), null, 'wrong purpose');
  eq(sign.unseal(crypto.randomBytes(32), t, 'live'), null, 'wrong key');
  const [a, b] = t.split('.');
  eq(sign.unseal(k, `${Buffer.from(JSON.stringify({ p: 'live', d: 'y', exp: 9e9 })).toString('base64url')}.${b}`, 'live'), null, 'swapped payload');
  const old = sign.seal(k, { p: 'live', exp: Math.floor(Date.now() / 1000) - 10 });
  eq(sign.unseal(k, old, 'live'), null, 'expired');
  ok(sign.unseal(k, old, 'live', { skew: 30 }), 'inside skew');
  eq(sign.unseal(k, `${a}.${b}.x`, 'live'), null, 'three parts');
  eq(sign.unseal(k, sign.seal(k, { p: 'live' }), 'live'), null, 'no exp');
});

await test('device, api and live keys are distinct and stable', () => {
  const d1 = sign.deviceKey('master', 'dev', 1), d2 = sign.deviceKey('master', 'dev', 2);
  ok(d1 !== d2, 'version changes the key');
  eq(d1, sign.deviceKey('master', 'dev', 1));
  ok(!sign.apiKey(d1).equals(sign.liveKey(d1)), 'api and live differ');
  const s = sign.requestSig(sign.apiKey(d1), { method: 'post', path: '/v1/x', ts: 1, body: '{}' });
  eq(s, sign.requestSig(sign.apiKey(d1), { method: 'POST', path: '/v1/x', ts: 1, body: '{}' }));
  ok(s !== sign.requestSig(sign.apiKey(d1), { method: 'POST', path: '/v1/x', ts: 2, body: '{}' }), 'ts is signed');
});

const { normalizeUrl } = await import('../../src/remote/view.js');
await test('the address bar opens http(s) only, and searches words', () => {
  eq(normalizeUrl('example.com'), 'https://example.com');
  eq(normalizeUrl('https://a.b/c?d'), 'https://a.b/c?d');
  eq(normalizeUrl('javascript:alert(1)'), null);
  eq(normalizeUrl('file:///etc/passwd'), null);
  eq(normalizeUrl('chrome://settings'), null);
  ok(normalizeUrl('two words').startsWith('https://www.google.com/search?q=two%20words'), 'search');
});

// ---- the fake site ----
const MASTER = crypto.randomBytes(32).toString('base64url');
const DEVICE = 'dev_test_1';
const DKEY = sign.deviceKey(MASTER, DEVICE, 1);
const seen = { beats: [], takeovers: [], bad: 0 };
const site = http.createServer(async (req, res) => {
  let body = '';
  for await (const c of req) body += c;
  const ts = Number(req.headers['x-surf-ts']);
  const want = sign.requestSig(sign.apiKey(DKEY), { method: req.method, path: req.url, ts, body });
  if (req.headers['x-surf-device'] !== DEVICE || !sign.safeEqual(want, req.headers['x-surf-sig'] || '') || Math.abs(Date.now() - ts) > 120000) { seen.bad++; res.writeHead(401); return res.end('{}'); }
  const j = JSON.parse(body);
  if (req.url === '/v1/device/heartbeat') seen.beats.push(j);
  if (req.url === '/v1/device/takeover') seen.takeovers.push(j);
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ ok: true, id: 'site-' + (j.id || ''), pushed: 1 }));
});
await new Promise((r) => site.listen(0, '127.0.0.1', r));
const SITE = `http://127.0.0.1:${site.address().port}`;
fs.writeFileSync(path.join(HOME, 'remote.json'), JSON.stringify({ site: SITE, deviceId: DEVICE, deviceKey: DKEY, name: 'test pc' }));

// A page with a field, a button and a tall body, at known places.
const page = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html' });
  if (req.url.startsWith('/two')) return res.end('<!doctype html><title>two</title><h1>two</h1>');
  res.end(`<!doctype html><title>fixture</title><meta name="viewport" content="width=device-width">
<body style="margin:0;height:4000px;font:16px sans-serif">
<input id="f" style="position:absolute;left:10px;top:10px;width:300px;height:50px;font-size:18px">
<button id="b" style="position:absolute;left:10px;top:80px;width:300px;height:60px">Sign in</button>
<script>window.hits=[];document.getElementById('b').onclick=(e)=>hits.push(e.isTrusted)</script>`);
});
await new Promise((r) => page.listen(0, '127.0.0.1', r));
const PAGE = `http://127.0.0.1:${page.address().port}/`;

// ---- daemon + connector ----
const client = await import('../../src/client.js');
const paths = client.resolve('default');
const st = await client.ensureDaemon(paths);
const run1 = async (cmd, args = [], flags = {}, agent) => (await client.send(client.readState(paths), [{ cmd, args, flags }], agent))[0];
const opened = await run1('open', [PAGE]);
ok(opened.ok, `open: ${opened.error}`);

const connector = await import('../../src/remote/connector.js');
const conn = await connector.run({ tunnel: 'none', publicUrl: 'https://tunnel.invalid' });
const URLC = `http://127.0.0.1:${conn.port}`;
const LIVE = sign.liveKey(DKEY);
const tok = (extra = {}, ttl = 90) => sign.seal(LIVE, { p: 'live', d: DEVICE, prof: 'default', tk: null, sc: 'view', sub: 'owner@example.com', jti: crypto.randomBytes(9).toString('base64url'), ...extra }, ttl);

// One live socket, with its messages collected.
// from: the address the connector sees (X-Forwarded-For), so refusal tests do not lock out the good ones.
let nextAddr = 1;
const fresh = () => `198.51.100.${nextAddr++}`;
function open(token, { origin = SITE, protocols, from = '203.0.113.7' } = {}) {
  return new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${conn.port}/ws`, protocols || ['surf.v1', `tok.${token}`], { origin, headers: { 'x-forwarded-for': from } });
    const msgs = [], frames = [];
    ws.on('message', (d, bin) => { if (bin) { frames.push(d); ws.send(JSON.stringify({ t: 'ack' })); } else msgs.push(JSON.parse(String(d))); });
    ws.on('open', () => resolve({ ws, msgs, frames, ok: true, send: (o) => ws.send(JSON.stringify(o)) }));
    ws.on('unexpected-response', (req, res) => resolve({ ok: false, status: res.statusCode }));
    ws.on('error', () => resolve({ ok: false, status: 0 }));
  });
}
const evalIn = async (js) => { const r = await run1('eval', [js]); ok(r.ok, `eval: ${r.error}`); return r.out; };

console.log('remote: who gets in');

await test('plain HTTP without a token is refused, with a token only /health answers', async () => {
  const from = fresh(), h = (extra = {}) => ({ headers: { 'x-forwarded-for': from, ...extra } });
  eq((await fetch(`${URLC}/`, h())).status, 401);
  eq((await fetch(`${URLC}/json/version`, h())).status, 401, 'no CDP through the connector');
  eq((await fetch(`${URLC}/health`, h({ authorization: 'Bearer junk' }))).status, 401);
  const t = tok();
  eq((await fetch(`${URLC}/health`, h({ authorization: `Bearer ${t}` }))).status, 200);
  eq((await fetch(`${URLC}/health`, h({ authorization: `Bearer ${t}` }))).status, 401, 'a token works once');
  eq((await fetch(`${URLC}/json/version`, h({ authorization: `Bearer ${tok()}` }))).status, 404, 'even signed in, nothing but /health');
});

await test('WebSocket: no token, bad token, wrong origin, wrong device, expired and replayed tokens are refused', async () => {
  const from = fresh();
  eq((await open(null, { protocols: ['surf.v1'], from })).status, 401, 'no token');
  eq((await open('abc.def', { from })).status, 401, 'bad token');
  eq((await open(tok(), { origin: 'https://evil.example', from })).status, 403, 'origin');
  eq((await open(tok({ d: 'other' }), { from })).status, 401, 'device');
  eq((await open(sign.seal(LIVE, { p: 'live', d: DEVICE, prof: 'default', sc: 'view', sub: 'x', jti: 'old1', exp: Math.floor(Date.now() / 1000) - 120 }), { from })).status, 401, 'expired');
  eq((await open(sign.seal(crypto.randomBytes(32), { p: 'live', d: DEVICE, prof: 'default', sc: 'view', sub: 'x', jti: 'k1' }, 60), { from: fresh() })).status, 401, 'other key');
  const t = tok();
  const a = await open(t, { from: fresh() });
  ok(a.ok, 'first use opens');
  a.ws.close();
  eq((await open(t, { from: fresh() })).status, 401, 'replay');
});

console.log('remote: the live view');
let v;
await test('a live socket gets hello, the page, tabs and JPEG frames', async () => {
  v = await open(tok());
  ok(v.ok, 'open');
  await until(() => v.msgs.find((m) => m.t === 'hello') && v.frames.length > 0, 10000, 'hello and a frame');
  const f = v.frames[0];
  ok(f[0] === 0xff && f[1] === 0xd8, 'JPEG');
  await until(() => v.msgs.find((m) => m.t === 'page' && m.url === PAGE), 5000, 'page url');
  ok(v.msgs.find((m) => m.t === 'meta')?.w > 0, 'meta');
  await until(() => v.msgs.find((m) => m.t === 'tabs')?.tabs.length >= 1, 5000, 'tabs');
});

await test('a tap clicks the button under it, as trusted input', async () => {
  v.send({ t: 'tap', x: 100, y: 110 });
  await until(async () => (await evalIn('window.hits.length')) === '1' || (await evalIn('window.hits.length')) === 1, 5000, 'click');
  eq(String(await evalIn('window.hits[0]')), 'true');
});

await test('text and keys land in the focused field', async () => {
  v.send({ t: 'tap', x: 100, y: 30 });
  v.send({ t: 'text', text: 'hello surf' });
  v.send({ t: 'key', key: 'Backspace' });
  await until(async () => (await evalIn("document.getElementById('f').value")) === 'hello sur', 5000, 'typed value');
});

await test('the wheel scrolls the page', async () => {
  v.send({ t: 'wheel', x: 200, y: 300, dx: 0, dy: 600 });
  await until(async () => Number(await evalIn('scrollY')) > 100, 5000, 'scrollY');
});

await test('navigate from the address bar, then back', async () => {
  v.send({ t: 'nav', url: PAGE + 'two' });
  await until(() => v.msgs.find((m) => m.t === 'page' && m.url.endsWith('/two')), 8000, 'second page');
  v.send({ t: 'back' });
  await until(() => v.msgs.filter((m) => m.t === 'page').at(-1)?.url === PAGE, 8000, 'back');
});

await test('phone layout resizes the remote viewport, and off restores it', async () => {
  v.send({ t: 'layout', mobile: true, w: 390, h: 700, dpr: 2 });
  await until(() => v.msgs.filter((m) => m.t === 'meta').at(-1)?.w === 390, 8000, 'meta w 390');
  v.send({ t: 'layout', mobile: false });
  await until(() => v.msgs.filter((m) => m.t === 'meta').at(-1)?.w > 390, 8000, 'meta back to desktop');
});

await test('an agent drives the same browser while the view is open', async () => {
  const r = await run1('open', [PAGE + 'two'], {}, 'other');
  ok(r.ok, r.error);
  const s = await run1('title', [], {}, 'other');
  eq(s.out, 'two');
  ok(v.ws.readyState === 1, 'view still open');
});

await test('the heartbeat reports profiles, tabs and agents, signed', async () => {
  await conn.beat();
  const b = seen.beats.at(-1);
  eq(b.status.tunnel, 'https://tunnel.invalid');
  const p = b.status.profiles.find((x) => x.name === 'default');
  ok(p.running && p.tabs.length >= 2, 'tabs');
  ok(p.tabs.every((t) => !t.url.includes('?')), 'no query strings leave the computer');
  eq(seen.bad, 0, 'every call verified');
});

console.log('remote: takeovers');
await test('a handoff becomes a takeover: site told, Hand back ends it, the agent learns who', async () => {
  const pending = client.send(client.readState(paths), [{ cmd: 'handoff', args: ['Fixture wants you to sign in'], flags: { timeout: '60' } }], 'agentx');
  const start = await until(() => seen.takeovers.find((t) => t.op === 'start'), 10000, 'takeover start at the site');
  eq(start.msg, 'Fixture wants you to sign in');
  eq(start.agent, 'agentx');
  const t = await open(tok({ tk: start.id, sub: 'owner@example.com' }));
  ok(t.ok, 'takeover socket');
  await until(() => t.msgs.find((m) => m.t === 'hello')?.takeover?.id === start.id, 5000, 'hello with the takeover');
  t.send({ t: 'handback' });
  const [r] = await pending;
  ok(r.ok, r.error);
  ok(/^done: handed back by owner@example\.com after \d+s/.test(r.out), r.out);
  await until(() => seen.takeovers.find((x) => x.op === 'end' && x.id === start.id), 5000, 'takeover end at the site');
  eq(seen.takeovers.find((x) => x.op === 'end').by, 'owner@example.com');
  await until(() => t.msgs.find((m) => m.t === 'ended'), 3000, 'ended message');
  t.ws.close();
});

await test('a socket that stops refreshing its token is closed', async () => {
  const short = sign.seal(LIVE, { p: 'live', d: DEVICE, prof: 'default', sc: 'view', sub: 'x', jti: 'short1', exp: Math.floor(Date.now() / 1000) - (connector.TOKEN_SKEW_S - 3) });
  const s = await open(short);
  ok(s.ok, 'opens inside the skew');
  const code = await new Promise((r) => s.ws.on('close', (c) => r(c)));
  eq(code, 4401);
});

await test('a fresh token keeps the socket open', async () => {
  const s = await open(sign.seal(LIVE, { p: 'live', d: DEVICE, prof: 'default', sc: 'view', sub: 'x', jti: 'short2', exp: Math.floor(Date.now() / 1000) - (connector.TOKEN_SKEW_S - 3) }));
  s.send({ t: 'auth', token: tok({ sub: 'x' }) });
  await sleep(7000);
  eq(s.ws.readyState, 1, 'still open');
  s.ws.close();
});

await test('control: Stop stops the profile browser', async () => {
  v.ws.close();
  const c = await open(tok({ sc: 'control' }));
  ok(c.ok);
  c.send({ t: 'stop' });
  await until(() => c.msgs.find((m) => m.t === 'done'), 20000, 'stop done');
  eq(c.msgs.find((m) => m.t === 'done').out, 'stopped');
  await until(() => !client.readState(paths) || !client.pidAlive(st.pid), 10000, 'daemon gone');
});

await test('eight bad tokens from one address lock it out', async () => {
  const from = fresh();
  for (let i = 0; i < 8; i++) await fetch(`${URLC}/`, { headers: { authorization: 'Bearer bad', 'x-forwarded-for': from } });
  eq((await fetch(`${URLC}/health`, { headers: { authorization: `Bearer ${tok()}`, 'x-forwarded-for': from } })).status, 429, 'even a good token waits out the lock');
  eq((await fetch(`${URLC}/health`, { headers: { authorization: `Bearer ${tok()}`, 'x-forwarded-for': `${from}, 203.0.113.99` } })).status, 200, 'another address (the last X-Forwarded-For entry) is not locked');
});

await conn.stop();
site.close(); page.close();
console.log(`\n${pass} passed, ${failed} failed`);
try { fs.rmSync(HOME, { recursive: true, force: true }); } catch {}
process.exit(failed ? 1 : 0);
