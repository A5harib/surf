// Remote mode, end to end on this machine without a tunnel: the connector in process, a real daemon and
// headless Chrome in a temp SURF_HOME, and a fake surf site that checks every signed call.
//   node test/remote/run.js
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HOME = path.join(os.tmpdir(), `surf-remote-test-${process.pid}`);
fs.mkdirSync(HOME, { recursive: true });
process.env.SURF_HOME = HOME;
process.env.SURF_NOTIFY = '0';
process.env.SURF_VIEWER = 'none';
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

const { normalizeUrl, initialTier, chooseTier } = await import('../../src/remote/view.js');
const { profileOf } = await import('../../src/remote/config.js');
await test('adaptive tier logic keeps desktop sharp over high-RTT tunnels and drops only on real congestion', () => {
  eq(initialTier({ qMode: 'auto', mobile: false, net: '4g', hasHints: true }), 3, 'desktop starts high');
  eq(initialTier({ qMode: 'auto', mobile: true, net: '4g', hasHints: true }), 1, 'mobile starts low for fast first paint');
  eq(initialTier({ qMode: 'saver', mobile: false, net: '4g', hasHints: true }), 0, 'explicit saver');
  // 240ms tunnel RTT with fast transfer (excessMs=25) must stay in high
  const steady = chooseTier({ tierIdx: 3, qMode: 'auto', lastFrameMs: 265, excessMs: 25, ewmaExcessMs: 30, ewmaBps: 2_500_000, fastStreak: 2, dropped: false });
  eq(steady.target, 3, 'high RTT without transfer excess stays high');
  // Real 2G/3G congestion (excessMs=900, ewmaBps=200kbps) drops to saver
  const slow = chooseTier({ tierIdx: 3, qMode: 'auto', lastFrameMs: 1250, excessMs: 900, ewmaExcessMs: 700, ewmaBps: 200_000, fastStreak: 0, dropped: false });
  eq(slow.target, 0, 'real low bandwidth drops to saver');
  // Recovery out of saver once excessMs is clean and ewmaBps climbs
  const up1 = chooseTier({ tierIdx: 0, qMode: 'auto', lastFrameMs: 220, excessMs: 40, ewmaExcessMs: 50, ewmaBps: 350_000, fastStreak: 1, dropped: false });
  eq(up1.target, 1, 'recovers from saver to low');
});
await test('profileOf derives the profile name from SURF_HOME', () => {
  eq(profileOf(HOME), 'default');
  eq(profileOf(path.join(HOME, 'profiles', 'a5harib')), 'a5harib');
  eq(profileOf(path.join(HOME, 'sessions', 'work')), 'work');
});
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
const seen = { beats: [], takeovers: [], unpairs: 0, pairStarts: 0, bad: 0, failBeats: 0 };
const site = http.createServer(async (req, res) => {
  let body = '';
  for await (const c of req) body += c;
  if (req.url === '/v1/pair/start') { seen.pairStarts++; res.writeHead(500); return res.end('{"error":"should not mint new code"}'); }
  const ts = Number(req.headers['x-surf-ts']);
  const want = sign.requestSig(sign.apiKey(DKEY), { method: req.method, path: req.url, ts, body });
  if (req.headers['x-surf-device'] !== DEVICE || !sign.safeEqual(want, req.headers['x-surf-sig'] || '') || Math.abs(Date.now() - ts) > 120000) { seen.bad++; res.writeHead(401); return res.end('{}'); }
  const j = JSON.parse(body);
  if (req.url === '/v1/device/heartbeat') {
    if (seen.failBeats > 0 && !j.offline) { seen.failBeats--; res.writeHead(503, { 'content-type': 'application/json' }); return res.end('{"error":"temporary outage"}'); }
    seen.beats.push(j);
  }
  if (req.url === '/v1/device/takeover') seen.takeovers.push(j);
  if (req.url === '/v1/device/unpair') seen.unpairs++;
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

await test('a tap clicks the button under it, as trusted input, and returns ack_in', async () => {
  v.send({ t: 'tap', id: 42, x: 100, y: 110 });
  await until(async () => (await evalIn('window.hits.length')) === '1' || (await evalIn('window.hits.length')) === 1, 5000, 'click');
  eq(String(await evalIn('window.hits[0]')), 'true');
  await until(() => v.msgs.find((m) => m.t === 'ack_in' && m.id === 42), 5000, 'ack_in');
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

await test('navigate from the address bar emits loading state, then back', async () => {
  const beforeLoad = v.msgs.length;
  v.send({ t: 'nav', url: PAGE + 'two' });
  await until(() => v.msgs.find((m) => m.t === 'page' && m.url.endsWith('/two')), 8000, 'second page');
  ok(v.msgs.slice(beforeLoad).some((m) => m.t === 'loading' && m.on === true), 'loading started');
  await until(() => v.msgs.slice(beforeLoad).some((m) => m.t === 'loading' && m.on === false), 5000, 'loading stopped');
  v.send({ t: 'back' });
  await until(() => v.msgs.filter((m) => m.t === 'page').at(-1)?.url === PAGE, 8000, 'back');
});

await test('phone layout and desktop stage layout resize the remote viewport, and off restores it', async () => {
  const origW = v.msgs.find((m) => m.t === 'meta')?.w;
  ok(origW > 800, `origW=${origW}`);
  v.send({ t: 'layout', mobile: true, w: 390, h: 700, dpr: 2 });
  await until(() => v.msgs.filter((m) => m.t === 'meta').at(-1)?.w === 390, 8000, 'meta w 390');
  v.send({ t: 'layout', mobile: false, w: 1440, h: 860, dpr: 1 });
  await until(() => v.msgs.filter((m) => m.t === 'meta').at(-1)?.w === 1440, 8000, 'meta w 1440');
  v.send({ t: 'layout', mobile: false });
  await until(() => v.msgs.filter((m) => m.t === 'meta').at(-1)?.w === origW, 8000, `meta back to ${origW} desktop`);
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

await test('handoff start returns the direct surf-remote takeover link, and local /done or remote handback ends both', async () => {
  const [st] = await client.send(client.readState(paths), [{ cmd: 'handoff', args: ['start', 'Dual mode check'], flags: { timeout: '60' } }], 'agenty');
  ok(st.ok, st.error);
  const start = await until(() => seen.takeovers.find((t) => t.op === 'start' && t.msg === 'Dual mode check'), 10000, 'parallel takeover start');
  eq(start.agent, 'agenty');
  const wantRemoteUrl = `${SITE}/live.html?device=${DEVICE}&profile=default&takeover=site-${start.id}`;
  ok(st.out.includes(`url: ${wantRemoteUrl}`), `expected direct remote takeover url ${wantRemoteUrl} in:\n${st.out}`);
  const [u] = await client.send(client.readState(paths), [{ cmd: 'handoff', args: ['url'], flags: {} }], 'agenty');
  ok(u.ok && u.out.includes(`url: ${wantRemoteUrl}`), `handoff url mismatch:\n${u.out}`);
  const waiting = client.send(client.readState(paths), [{ cmd: 'handoff', args: ['wait'], flags: { timeout: '60' } }], 'agenty');
  const v = JSON.parse(fs.readFileSync(path.join(HOME, 'viewer.json'), 'utf8'));
  const doneRes = await fetch(v.url.replace('/?t=', '/done?t='), { method: 'POST', body: '{}' });
  eq(doneRes.status, 204, 'local /done status:');
  const [r] = await waiting;
  ok(r.ok, r.error);
  ok(r.out.includes('done: the person pressed Done'), r.out);
  await until(() => seen.takeovers.find((x) => x.op === 'end' && x.id === start.id), 5000, 'remote takeover ended when local finished');
});

await test('handoff start on a named cold profile emits profile=<name> in the takeover link and routes to that profile', async () => {
  const workPaths = client.resolve('work');
  const workSt = await client.ensureDaemon(workPaths);
  try {
    const [op] = await client.send(workSt, [{ cmd: 'open', args: [PAGE + 'two'], flags: {} }], 'agentw');
    ok(op.ok, `work open: ${op.error}`);
    // Do NOT call conn.beat() first: this tests a cold named-profile daemon before the connector watches it.
    const [st] = await client.send(workSt, [{ cmd: 'handoff', args: ['start', 'Work profile check'], flags: { timeout: '60' } }], 'agentw');
    ok(st.ok, st.error);
    const start = await until(() => seen.takeovers.find((t) => t.op === 'start' && t.msg === 'Work profile check'), 10000, 'named profile takeover start');
    eq(start.profile, 'work', 'site takeover profile:');
    const wantRemoteUrl = `${SITE}/live.html?device=${DEVICE}&profile=work&takeover=site-${start.id}`;
    ok(st.out.includes(`url: ${wantRemoteUrl}`), `expected named profile takeover url ${wantRemoteUrl} in:\n${st.out}`);
    const [u] = await client.send(workSt, [{ cmd: 'handoff', args: ['url'], flags: {} }], 'agentw');
    ok(u.ok && u.out.includes(`url: ${wantRemoteUrl}`), `named handoff url mismatch:\n${u.out}`);

    const waiting = client.send(workSt, [{ cmd: 'handoff', args: ['wait'], flags: { timeout: '60' } }], 'agentw');
    const tw = await open(tok({ prof: 'work', tk: start.id, sub: 'owner@example.com' }));
    ok(tw.ok, 'work takeover socket');
    const hello = await until(() => tw.msgs.find((m) => m.t === 'hello'), 5000, 'work hello');
    eq(hello.profile, 'work', 'hello profile:');
    eq(hello.takeover?.id, start.id, 'hello takeover id:');
    tw.send({ t: 'handback' });
    const [r] = await waiting;
    ok(r.ok, r.error);
    ok(/^done: handed back by owner@example\.com/.test(r.out), r.out);
    tw.ws.close();
  } finally {
    await client.send(workSt, [{ cmd: 'stop', args: [], flags: {} }]).catch(() => {});
  }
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

console.log('remote: persistence, reconnect, autostart, session');

await test('exponential backoff doubles and caps cleanly', () => {
  eq(connector.backoffMs(1, { base: 2000, cap: 60000 }), 2000);
  eq(connector.backoffMs(2, { base: 2000, cap: 60000 }), 4000);
  eq(connector.backoffMs(3, { base: 2000, cap: 60000 }), 8000);
  eq(connector.backoffMs(5, { base: 2000, cap: 60000 }), 32000);
  eq(connector.backoffMs(6, { base: 2000, cap: 60000 }), 60000);
  eq(connector.backoffMs(25, { base: 2000, cap: 60000 }), 60000);
});

await test('statusFingerprint ignores ticking clocks and detects real state changes', () => {
  const base = {
    tunnel: 'https://a.example', version: '0.1.0', host: 'pc', platform: 'win32', at: 1000,
    profiles: [{ name: 'default', running: true, lastUsed: 1000, browser: 'up', tabs: [{ id: '1', title: 'A', url: 'https://a.test', agent: '' }], agents: [{ id: 'a1', running: true, cmd: 'open', runningMs: 100, tabs: 1, lastUsed: 900 }], handoff: false, viewers: 0, takeovers: [], activity: [] }],
  };
  const ticked = {
    ...base, at: 21000,
    profiles: [{ ...base.profiles[0], lastUsed: 21000, agents: [{ ...base.profiles[0].agents[0], runningMs: 20100 }] }],
  };
  eq(connector.statusFingerprint(base), connector.statusFingerprint(ticked), 'ticking clocks should not change fingerprint');
  const tabChanged = {
    ...base,
    profiles: [{ ...base.profiles[0], tabs: [{ id: '1', title: 'B', url: 'https://b.test', agent: '' }] }],
  };
  ok(connector.statusFingerprint(base) !== connector.statusFingerprint(tabChanged), 'tab change changes fingerprint');
});

await test('heartbeat skips unchanged polls until keepaliveMs, and sends immediately on change', async () => {
  const beatsBefore = seen.beats.length;
  let tun = { kind: 'tailscale', url: 'https://idle-1.example.ts.net:8443', dead: false, close: async () => { tun.dead = true; } };
  let n = 1;
  const fakeTun = async () => {
    tun = { kind: 'tailscale', url: `https://idle-${n++}.example.ts.net:8443`, dead: false, close: async () => { tun.dead = true; } };
    return tun;
  };
  const cIdle = await connector.run({ tunnel: 'auto', startTunnelFn: fakeTun, beatMs: 120, keepaliveMs: 700, backoffBaseMs: 50, backoffCapMs: 150 });
  try {
    await until(() => seen.beats.slice(beatsBefore).length >= 1, 3000, 'initial heartbeat');
    await sleep(350); // ~3 poll ticks, all unchanged and < keepaliveMs
    eq(seen.beats.slice(beatsBefore).length, 1, 'unchanged polls do not send extra heartbeats');
    await until(() => seen.beats.slice(beatsBefore).length >= 2, 3000, 'keepalive heartbeat after keepaliveMs');
    const afterKeepalive = seen.beats.slice(beatsBefore).length;
    tun.dead = true; // forces tunnel url change on next tick
    await until(() => seen.beats.slice(beatsBefore).some((b) => b.status?.tunnel === 'https://idle-2.example.ts.net:8443'), 3000, 'change triggers immediate heartbeat');
    ok(seen.beats.slice(beatsBefore).length > afterKeepalive, 'tunnel change sent a heartbeat');
  } finally {
    await cIdle.stop();
  }
});

await test('connector survives tunnel outage at startup, tunnel drop, and site outage', async () => {
  let tunAttempts = 0;
  let activeTun = null;
  const fakeStartTunnel = async () => {
    tunAttempts++;
    if (tunAttempts === 1) throw new Error('tailscale not ready yet');
    activeTun = { kind: 'tailscale', url: `https://retry-${tunAttempts}.example.ts.net:8443`, dead: false, close: async () => { activeTun.dead = true; } };
    return activeTun;
  };
  seen.failBeats = 2;
  const beatsBefore = seen.beats.length;
  const c2 = await connector.run({ tunnel: 'auto', startTunnelFn: fakeStartTunnel, beatMs: 300, backoffBaseMs: 80, backoffCapMs: 250 });
  try {
    eq(c2.tunnel, null, 'starts even when tunnel is initially unavailable');
    await until(() => c2.tunnel === 'https://retry-2.example.ts.net:8443', 5000, 'tunnel startup recovery');
    await until(() => seen.beats.slice(beatsBefore).some((b) => b.status?.tunnel === 'https://retry-2.example.ts.net:8443'), 5000, 'site recovery after 503s');
    activeTun.dead = true;
    await until(() => c2.tunnel === 'https://retry-3.example.ts.net:8443', 5000, 'tunnel drop recovery');
    await until(() => seen.beats.slice(beatsBefore).some((b) => b.status?.tunnel === 'https://retry-3.example.ts.net:8443'), 5000, 'heartbeat reports new tunnel url');
  } finally {
    await c2.stop();
  }
});

const REMOTE_SCRIPT = fileURLToPath(new URL('../../src/remote.js', import.meta.url));
const runRemoteCli = (args, extraEnv = {}) => new Promise((resolve) => {
  execFile(process.execPath, [REMOTE_SCRIPT, ...args], { env: { ...process.env, SURF_HOME: HOME, ...extraEnv }, timeout: 20000 }, (err, stdout, stderr) => {
    resolve({ code: err ? err.code || 1 : 0, out: String(stdout).trim(), err: String(stderr).trim() });
  });
});

await test('surf remote connect reuses saved pairing with no new code; status and unpair work', async () => {
  const fakeAppData = path.join(HOME, 'appdata');
  const pairStartBefore = seen.pairStarts;
  const c = await runRemoteCli(['connect', '--tunnel', 'none', '--public-url', 'https://reused.invalid'], { APPDATA: fakeAppData });
  eq(c.code, 0, c.err || c.out);
  ok(c.out.includes('already linked as "test pc"'), `expected reuse notice, got: ${c.out}`);
  ok(c.out.includes('online as "test pc"'), `expected online output, got: ${c.out}`);
  eq(seen.pairStarts, pairStartBefore, 'must not call /v1/pair/start when already paired');

  const st1 = await runRemoteCli(['status', '--json'], { APPDATA: fakeAppData });
  eq(st1.code, 0, st1.err);
  const j1 = JSON.parse(st1.out);
  eq(j1.paired, true);
  eq(j1.online, true);
  eq(j1.tunnel, 'https://reused.invalid');
  eq(j1.autostart.enabled, false);

  const u = await runRemoteCli(['unpair'], { APPDATA: fakeAppData });
  eq(u.code, 0, u.err || u.out);
  ok(seen.unpairs >= 1, 'unpair revoked on site');
  eq(fs.existsSync(path.join(HOME, 'remote.json')), false, 'remote.json deleted');

  const st2 = await runRemoteCli(['status', '--json'], { APPDATA: fakeAppData });
  eq(JSON.parse(st2.out).paired, false);
  eq(JSON.parse(st2.out).online, false);

  const quietStart = await runRemoteCli(['start', '--if-paired'], { APPDATA: fakeAppData });
  eq(quietStart.code, 0, 'start --if-paired exits quietly when unpaired');
});

await test('autostart writes hidden per-user startup entry with no secrets and removes cleanly', async () => {
  const autostart = await import('../../src/remote/autostart.js');
  const tmpApp = path.join(HOME, 'fake-appdata');
  const opts = { platform: 'win32', env: { APPDATA: tmpApp } };
  eq(autostart.statusAutostart(opts).enabled, false);
  const on = autostart.enableAutostart(HOME, opts);
  eq(on.enabled, true);
  ok(fs.existsSync(on.path), 'startup vbs created');
  const vbs = fs.readFileSync(on.path, 'utf8');
  ok(vbs.includes('start --if-paired'), 'runs start --if-paired');
  ok(vbs.includes(', 0, False'), 'runs hidden');
  ok(vbs.includes(HOME), 'sets SURF_HOME');
  ok(!vbs.includes(DKEY), 'never writes deviceKey');
  eq(autostart.statusAutostart(opts).enabled, true);
  const off = autostart.disableAutostart(opts);
  eq(off.enabled, false);
  eq(off.removed, true);
  eq(fs.existsSync(on.path), false, 'startup vbs removed');
});

await test('site session cookie is long-lived (365d), SameSite=Lax, HttpOnly, Secure, and revocable', async () => {
  const prevMaster = process.env.SURF_REMOTE_MASTER;
  const prevAllow = process.env.SURF_ALLOWED_EMAILS;
  process.env.SURF_REMOTE_MASTER = MASTER;
  process.env.SURF_ALLOWED_EMAILS = 'owner@example.com';
  try {
    const core = await import('../../site/lib/core.js');
    eq(core.SESSION_DAYS, 365);
    const cookie = core.sessionCookie('owner@example.com');
    ok(cookie.includes('HttpOnly') && cookie.includes('Secure') && cookie.includes('SameSite=Lax'), cookie);
    ok(cookie.includes(`Max-Age=${365 * 86400}`), cookie);
    const pair = cookie.split(';')[0];
    const req = new Request('https://surf-remote.vercel.app/v1/me', { headers: { cookie: pair } });
    const info = core.sessionInfo(req);
    eq(info?.email, 'owner@example.com');
    ok(typeof info?.iat === 'number' && info.iat > 0, 'has iat for sliding refresh');
    process.env.SURF_ALLOWED_EMAILS = '*';
    eq(core.allowed('anyone@example.org'), true, 'open sign-up'); eq(core.allowed(''), false, 'an account without an email');
    process.env.SURF_ALLOWED_EMAILS = 'other@example.com';
    eq(core.sessionInfo(req), null, 'revoked immediately when removed from allow list');
  } finally {
    if (prevMaster === undefined) delete process.env.SURF_REMOTE_MASTER; else process.env.SURF_REMOTE_MASTER = prevMaster;
    if (prevAllow === undefined) delete process.env.SURF_ALLOWED_EMAILS; else process.env.SURF_ALLOWED_EMAILS = prevAllow;
  }
});

site.close(); page.close();
console.log(`\n${pass} passed, ${failed} failed`);
try { fs.rmSync(HOME, { recursive: true, force: true }); } catch {}
process.exit(failed ? 1 : 0);
