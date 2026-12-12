// Remote mode against the real surf site and the real tunnel, from a phone-sized Chrome (390x844, touch,
// Android user agent) whose requests to the tunnel go out through public DNS, the way a phone off the
// tailnet reaches it.
//
//   doppler run -p html-2 -c prd_surf-remote -- node test/remote/e2e.mjs
//
// Google sign-in is the one step it cannot do for a person: it checks that the site's sign-in page reaches
// Google, then signs the phone in with a session cookie made from SURF_REMOTE_MASTER (which only the site and
// Doppler hold), exactly the cookie a real sign-in sets. Everything after that is the real path.
//
// It pairs this computer if it is not paired, uses a throwaway profile "remote-e2e" (removed at the end),
// and writes phone screenshots to docs/remote/. Nothing secret is printed.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import dns from 'node:dns/promises';
import os from 'node:os';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';
import { chromium } from 'playwright-core';
import { seal, sessionKey } from '../../src/remote/sign.js';
import { findChrome } from '../../src/browser.js';
import { readPairing, readRun, files } from '../../src/remote/config.js';
import { base } from '../../src/client.js';
import { tailscaleInfo } from '../../src/remote/tunnel.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SITE = process.env.SURF_PUBLIC_URL || 'https://surf-remote.vercel.app';
const SHOTS = path.join(ROOT, 'docs', 'remote');
const PROFILE = 'remote-e2e';
const MASTER = process.env.SURF_REMOTE_MASTER;
const EMAIL = (process.env.SURF_ALLOWED_EMAILS || '').split(/[\s,]+/)[0];
if (!MASTER || !EMAIL) { console.error('run under doppler run -p html-2 -c prd_surf-remote'); process.exit(2); }
fs.mkdirSync(SHOTS, { recursive: true });

const results = [];
const T0 = Date.now();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms, what) => { const t = Date.now(); for (;;) { const v = await fn().catch(() => null); if (v) return v; if (Date.now() - t > ms) throw new Error(`timed out: ${what}`); await sleep(250); } };
async function step(name, fn) {
  const t0 = Date.now();
  try { const note = await fn(); results.push({ name, ok: true, note: note || '', ms: Date.now() - t0 }); console.log(`  ok   ${name}${note ? ` (${note})` : ''}`); }
  catch (e) { results.push({ name, ok: false, note: e.message, ms: Date.now() - t0 }); console.log(`  FAIL ${name}\n       ${String(e?.stack || e).split('\n').slice(0, 3).join('\n       ')}`); }
}
const ok = (v, msg) => { if (!v) throw new Error(msg); return v; };
const masked = (s) => String(s).split(EMAIL).join('<owner>');

// surf CLI through the Node client, so this test does not depend on which binary is on PATH.
function surf(args, { timeout = 120000 } = {}) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [path.join(ROOT, 'bin', 'surf.js'), ...args], { cwd: ROOT, env: { ...process.env, SURF_REMOTE_MASTER: '', SURF_SERVER_SECRET: '', VAPID_PRIVATE_KEY: '', CLERK_SECRET_KEY: '' } });
    let out = '', err = '';
    p.stdout.on('data', (c) => { out += c; });
    p.stderr.on('data', (c) => { err += c; });
    const t = setTimeout(() => p.kill(), timeout);
    p.on('exit', (code) => { clearTimeout(t); resolve({ code, out: out.trim(), err: err.trim() }); });
  });
}

// The fixture: a neutral sign-in wall at known coordinates, and a tall page to scroll.
const fixture = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(`<!doctype html><html><head><title>Example sign in</title><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;font:16px system-ui,sans-serif;background:#f6f7f9;color:#1d2330;height:3000px">
<div style="position:absolute;left:16px;top:20px;font-weight:700;font-size:22px">Example</div>
<div style="position:absolute;left:16px;top:56px;color:#5b6472">Sign in to continue</div>
<input id="user" placeholder="Username" style="position:absolute;left:16px;top:96px;width:300px;height:44px;font-size:17px;box-sizing:border-box;padding:0 10px;border:1px solid #c4c9d2;border-radius:6px">
<input id="pass" type="password" placeholder="Password" style="position:absolute;left:16px;top:152px;width:300px;height:44px;font-size:17px;box-sizing:border-box;padding:0 10px;border:1px solid #c4c9d2;border-radius:6px">
<button id="go" style="position:absolute;left:16px;top:212px;width:300px;height:46px;font-size:17px;border:0;border-radius:6px;background:#1d2330;color:#fff">Sign in</button>
<div style="position:absolute;left:16px;top:2900px">bottom</div>
<script>window.taps=0;document.getElementById('go').onclick=(e)=>{if(e.isTrusted)window.taps++;}</script></body></html>`);
});
await new Promise((r) => fixture.listen(0, '127.0.0.1', r));
const FIXTURE = `http://127.0.0.1:${fixture.address().port}/login`;

console.log(`e2e against ${SITE}`);

// ---- the phone ----
// Start unpaired, so every run proves pairing from scratch (SURF_E2E_KEEP_PAIRING=1 skips that).
if (readPairing(base()) && !process.env.SURF_E2E_KEEP_PAIRING) await surf(['remote', 'unpair']);
const pairing0 = readPairing(base());
let tunnelHost = readRun(base())?.tunnel ? new URL(readRun(base()).tunnel).hostname : null;
async function publicIp(host) { const r = new dns.Resolver(); r.setServers(['8.8.8.8', '1.1.1.1']); return (await r.resolve4(host))[0]; }

const UA = 'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Mobile Safari/537.36';
// A persistent profile, because Chrome only grants web push to the default browser context.
const tmpDirs = [];
async function phone(withRules) {
  const args = withRules ? [`--host-resolver-rules=MAP ${withRules.host} ${withRules.ip}`] : [];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'surf-phone-'));
  tmpDirs.push(dir);
  const ctx = await chromium.launchPersistentContext(dir, { executablePath: findChrome(), headless: true, args, viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true, userAgent: UA, locale: 'en-US', timezoneId: 'Asia/Karachi' });
  const cdp = await ctx.newCDPSession(ctx.pages()[0] || await ctx.newPage());
  for (const permission of [{ name: 'notifications' }, { name: 'push', userVisibleOnly: true }]) await cdp.send('Browser.setPermission', { origin: SITE, permission, setting: 'granted' });
  return { browser: ctx, ctx, page: () => ctx.pages()[0] };
}
const cookieFor = (email) => ({ name: '__Host-surf', value: seal(sessionKey(MASTER), { p: 'session', email, iat: Date.now() }, 3600), url: SITE, httpOnly: true, secure: true, sameSite: 'Strict' });

// ---- 1. signed out ----
{
  const { browser, ctx, page } = await phone(null);
  const pg = page();
  await step('signed out: the site shows only the Google sign-in', async () => {
    await pg.goto(SITE, { waitUntil: 'networkidle' });
    await pg.waitForSelector('#signin:not([hidden])', { timeout: 10000 });
    ok(await pg.isHidden('#app'), 'dashboard hidden');
    await pg.screenshot({ path: path.join(SHOTS, 'phone-signin.png') });
  });
  await step('signed out: every data and live endpoint answers 401', async () => {
    const codes = await pg.evaluate(async () => Promise.all(['/v1/me', '/v1/devices', '/v1/takeovers', '/v1/audit'].map((p) => fetch(p).then((r) => r.status)).concat(
      fetch('/v1/live/token', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"deviceId":"x"}' }).then((r) => r.status),
      fetch('/v1/pair/claim', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"code":"ABCD2345"}' }).then((r) => r.status))));
    ok(codes.every((c) => c === 401), `codes ${codes}`);
    return codes.join(' ');
  });
  await step('a forged or foreign session cookie is refused', async () => {
    await ctx.addCookies([{ ...cookieFor(EMAIL), value: cookieFor(EMAIL).value.replace(/.$/, (c) => (c === 'A' ? 'B' : 'A')) }]);
    ok((await pg.evaluate(() => fetch('/v1/me').then((r) => r.status))) === 401, 'tampered cookie');
    await ctx.clearCookies();
    await ctx.addCookies([cookieFor('someone.else@example.com')]);
    ok((await pg.evaluate(() => fetch('/v1/me').then((r) => r.status))) === 401, 'an email not on the allow list');
    await ctx.clearCookies();
  });
  await step('Google sign-in: the site hands off to Google through Clerk', async () => {
    await pg.goto(`${SITE}/v1/auth/google`);
    await pg.waitForURL(/accounts\.google\.com/, { timeout: 25000 });
    return new URL(pg.url()).host;
  });
  await browser.close();
}

// ---- 2. pairing ----
// The site's Google callback records the sign-in (and makes the account the first time) before it sets the
// cookie. The minted cookie skips that callback, so record the sign-in the same way it does.
await step('sign-in recorded for the allowed account', async () => {
  const r = await fetch(`${process.env.CONVEX_URL}/api/mutation`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ path: 'surf:signIn', args: { secret: process.env.SURF_SERVER_SECRET, email: EMAIL }, format: 'json' }) });
  const j = await r.json();
  ok(j.status === 'success', j.errorMessage || r.status);
  return j.value.role;
});
let pairChild = null, pairOut = '';
const ts = tailscaleInfo();
const ip = ts?.dns ? await publicIp(ts.dns) : null;
const { browser: pb, ctx: pctx, page: dashPage } = await phone(ip ? { host: ts.dns, ip } : null);
await pctx.addCookies([cookieFor(EMAIL)]);
const dash = dashPage();
if (!pairing0) {
  await step('pairing: surf remote connect prints a code, the phone enters it, the computer goes online', async () => {
    pairChild = spawn(process.execPath, [path.join(ROOT, 'bin', 'surf.js'), 'remote', 'connect', '--no-open'], { cwd: ROOT, env: { ...process.env, SURF_REMOTE_MASTER: '', SURF_SERVER_SECRET: '', VAPID_PRIVATE_KEY: '', CLERK_SECRET_KEY: '' } });
    pairChild.stdout.on('data', (c) => { pairOut += c; });
    pairChild.stderr.on('data', (c) => { pairOut += c; });
    const code = await until(async () => /pairing code: ([A-Z0-9]{4}-[A-Z0-9]{4})/.exec(pairOut)?.[1], 20000, 'a pairing code');
    await dash.goto(`${SITE}/#pair`, { waitUntil: 'networkidle' });
    await dash.fill('#code', code.toLowerCase().replace('-', ' '));
    await dash.click('#pairform button');
    await dash.waitForFunction(() => /Paired/.test(document.getElementById('pairnote').textContent), null, { timeout: 15000 });
    await until(async () => /online as/.test(pairOut), 60000, 'connector online');
    return 'code accepted';
  });
} else {
  await step('already paired: surf remote start brings it online', async () => {
    const r = await surf(['remote', 'start']);
    ok(r.code === 0 && /online as/.test(r.out), r.err || r.out);
  });
}
const run = readRun(base());
tunnelHost = run?.tunnel ? new URL(run.tunnel).hostname : null;
const TUNNEL = run?.tunnel;
const deviceId = readPairing(base())?.deviceId;
console.log(`  tunnel ${TUNNEL ? 'up' : 'missing'} (${run?.tunnelKind})`);

// ---- 3. dashboard ----
await step('dashboard: the computer is online with its profiles listed', async () => {
  await surf(['profile', 'new', PROFILE]);
  const o = await surf(['--profile', PROFILE, '--agent', 'e2e', 'open', FIXTURE]);
  ok(o.code === 0, o.err);
  await dash.goto(SITE, { waitUntil: 'networkidle' });
  const n = await until(async () => {
    const d = await dash.evaluate(() => fetch('/v1/devices').then((r) => r.json()));
    const me = d.devices.find((x) => x.id === deviceId);
    return me?.online && me.status?.profiles?.some((p) => p.name === PROFILE && p.running) ? me.status.profiles.length : null;
  }, 60000, 'online with the test profile running');
  await dash.reload({ waitUntil: 'networkidle' });
  await dash.waitForSelector('.dot.on', { timeout: 10000 });
  return `${n} profiles`;
});

// Screenshots must not show the owner's email or any real tab: only the test profile's rows stay visible.
async function scrub(pg) {
  await pg.evaluate((prof) => {
    const who = document.getElementById('who'); if (who) who.textContent = 'you@example.com';
    for (const p of document.querySelectorAll('.profile')) if (p.querySelector('.pname')?.textContent !== prof) p.remove();
    for (const d of document.querySelectorAll('details.profile')) d.remove();
    for (const m of document.querySelectorAll('#log .meta')) m.textContent = m.textContent.replace(/opened by .*/, 'opened by you@example.com');
  }, PROFILE);
}

// ---- 4. push ----
let pushOn = false;
await step('notifications: the phone subscribes to web push', async () => {
  await dash.waitForSelector('#pushbtn:not([hidden])', { timeout: 15000 });
  if ((await dash.textContent('#pushstate')).includes('On for')) { pushOn = true; return 'already on'; }
  await dash.click('#pushbtn');
  await dash.waitForFunction(() => /On for this device/.test(document.getElementById('pushstate').textContent) || /Could not/.test(document.querySelector('.toast')?.textContent), null, { timeout: 20000 });
  const err = await dash.locator('.toast').filter({ hasText: 'Could not' }).allTextContents();
  ok(!err.length, err.join(' '));
  pushOn = true;
  const me = await dash.evaluate(() => fetch('/v1/me').then((r) => r.json()));
  ok(me.push > 0, `the site holds ${me.push} subscriptions`);
  return `${me.push} subscription${me.push === 1 ? '' : 's'} on the site`;
});
await dash.evaluate(() => { window.__push = []; navigator.serviceWorker.addEventListener('message', (e) => { if (e.data?.type === 'push') window.__push.push(e.data); }); });

// ---- 5. takeover ----
let handoff = null, takeoverUrl = null;
await step('an agent at a sign-in wall starts a takeover: the dashboard shows "Needs you"', async () => {
  handoff = surf(['--profile', PROFILE, '--agent', 'e2e', 'handoff', 'Example wants you to sign in', '--timeout', '300'], { timeout: 320000 });
  await dash.waitForSelector('.card.need', { timeout: 30000 });
  takeoverUrl = await dash.getAttribute('.card.need a.btn', 'href');
  await scrub(dash);
  await dash.screenshot({ path: path.join(SHOTS, 'phone-dashboard.png'), fullPage: false });
});
await step('the phone gets a push notification for the takeover', async () => {
  ok(pushOn, 'push is not on');
  const p = await until(async () => dash.evaluate(() => window.__push[0]), 45000, 'the push').catch(async (e) => {
    const t = await dash.evaluate(() => fetch('/v1/takeovers').then((r) => r.json()));
    throw new Error(`${e.message}; the site says pushed=${t.takeovers?.[0]?.pushed}`);
  });
  ok(p.url.startsWith('/live.html?') && p.url.includes('takeover='), p.url);
  takeoverUrl = p.url;
  return `"${p.title}"`;
});

await step('another agent keeps using surf from the CLI during the takeover', async () => {
  const a = await surf(['--profile', PROFILE, '--agent', 'other', 'open', 'https://example.com']);
  const b = await surf(['--profile', PROFILE, '--agent', 'other', 'title']);
  ok(a.code === 0 && b.out === 'Example Domain', `${a.err} ${b.out}`);
  return b.out;
});

// The phone that follows the notification. Its tunnel traffic resolves through public DNS.
ok(!tunnelHost || tunnelHost === ts?.dns, 'the tunnel is the tailscale name the phones resolve');
const { browser: lb, ctx: lctx, page: livePage } = await phone(ip ? { host: tunnelHost, ip } : null);
await lctx.addCookies([cookieFor(EMAIL)]);
const live = livePage();
const toScreen = (x, y) => live.evaluate(([x, y]) => { const r = document.getElementById('screen').getBoundingClientRect(); const w = parseFloat(document.getElementById('screen').style.width); const s = r.width / w; return { x: r.left + x * s, y: r.top + y * s, s }; }, [x, y]);
const cdp = await lctx.newCDPSession(live);
async function swipe(x, y, dx, dy, steps = 8) {
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
  for (let i = 1; i <= steps; i++) { await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: x + dx * i / steps, y: y + dy * i / steps }] }); await sleep(16); }
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
}
async function pinch(cx, cy, from, to) {
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: cx - from, y: cy, id: 1 }, { x: cx + from, y: cy, id: 2 }] });
  for (let i = 1; i <= 10; i++) { const d = from + (to - from) * i / 10; await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: cx - d, y: cy, id: 1 }, { x: cx + d, y: cy, id: 2 }] }); await sleep(16); }
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
}
const frameDrawn = () => live.evaluate(() => { const c = document.getElementById('screen'); if (!c.width) return false; const d = c.getContext('2d').getImageData(Math.floor(c.width / 2), Math.floor(c.height / 4), 1, 1).data; return d[0] + d[1] + d[2] > 60; });

await step('tapping the notification opens the takeover live, through the public tunnel', async () => {
  ok(takeoverUrl, 'a takeover link');
  await live.goto(new URL(takeoverUrl, SITE).href, { waitUntil: 'domcontentloaded' });
  await live.waitForSelector('#banner:not([hidden])', { timeout: 30000 });
  await until(frameDrawn, 30000, 'a drawn frame');
  await live.waitForFunction(() => document.getElementById('cover').hidden, null, { timeout: 15000 });
  const msg = await live.textContent('#tmsg');
  ok(msg === 'Example wants you to sign in', msg);
  return msg;
});

await step('a tap lands on the right field, and typing on the phone keyboard fills it', async () => {
  await sleep(800); // the phone layout settles
  const p = await toScreen(166, 118); // the Username field
  await live.touchscreen.tap(p.x, p.y);
  await sleep(400);
  const kb = await live.locator('#kbbtn').boundingBox();
  await live.touchscreen.tap(kb.x + kb.width / 2, kb.y + kb.height / 2);
  await live.keyboard.type('surf-phone-test', { delay: 30 });
  await sleep(300);
  await live.keyboard.press('Backspace');
  await sleep(1200);
  await live.screenshot({ path: path.join(SHOTS, 'phone-takeover.png') });
  return `tapped at ${Math.round(p.x)},${Math.round(p.y)} scale ${p.s.toFixed(2)}`;
});

await step('a tap on the button clicks it as trusted input', async () => {
  const p = await toScreen(166, 235);
  await live.touchscreen.tap(p.x, p.y);
  await sleep(800);
});

await step('pinch zooms the view around the fingers', async () => {
  const before = await live.evaluate(() => document.getElementById('screen').style.transform);
  await pinch(195, 400, 40, 120);
  await sleep(300);
  const after = await live.evaluate(() => document.getElementById('screen').style.transform);
  const s = Number(/scale\(([\d.]+)\)/.exec(after)?.[1]);
  ok(s > 1.5, `scale ${after} (before ${before})`);
  await live.click('#fit');
  return `scale ${s.toFixed(2)}`;
});

await step('a swipe scrolls the page', async () => {
  await swipe(195, 600, 0, -350);
  await sleep(1500);
});

await step('Hand back ends the takeover; the waiting agent learns who handed back', async () => {
  await live.click('#handback');
  await live.waitForFunction(() => /Handed back/.test(document.getElementById('covertitle').textContent), null, { timeout: 15000 });
  const r = await handoff;
  ok(r.code === 0 && /^done: handed back by /.test(r.out), masked(r.err || r.out));
  return masked(r.out.split('\n')[0]);
});

await step('the agent finds the typed text, the click and the scroll in its own tab', async () => {
  const v = await surf(['--profile', PROFILE, '--agent', 'e2e', 'eval', "JSON.stringify([document.getElementById('user').value, window.taps, Math.round(scrollY)])"]);
  const [val, taps, y] = JSON.parse(v.out);
  ok(val === 'surf-phone-tes', `value "${val}"`);
  ok(taps === 1, `taps ${taps}`);
  ok(y > 50, `scrollY ${y}`);
  return `value "${val}", ${taps} trusted click, scrollY ${y}`;
});

await step('the takeover log has who, when, which computer and tab, start and end', async () => {
  const row = await until(async () => {
    const t = await dash.evaluate(() => fetch('/v1/takeovers').then((r) => r.json()));
    return t.takeovers?.find((x) => x.msg === 'Example wants you to sign in' && x.status === 'ended' && x.profile === PROFILE && x.startedAt > T0);
  }, 30000, 'an ended row in the takeover log');
  ok(row.viewers.some((v) => v.email === EMAIL), 'who opened it');
  ok(/handed back/.test(row.endReason) && row.endedBy === EMAIL, `end ${row.endReason} by ${masked(row.endedBy)}`);
  ok(row.tabUrl.startsWith('http://127.0.0.1') && row.deviceId === deviceId && row.endedAt > row.startedAt, 'tab and computer');
  return `${Math.round((row.endedAt - row.startedAt) / 1000)} s, ${row.pushed} push`;
});

// ---- 6. plain live view: navigation, tabs ----
await step('live view: open a URL from the address bar, go back, switch tabs', async () => {
  await live.goto(`${SITE}/live.html?device=${encodeURIComponent(deviceId)}&profile=${PROFILE}`, { waitUntil: 'domcontentloaded' });
  await until(frameDrawn, 30000, 'a frame');
  await live.fill('#url', FIXTURE);
  await live.press('#url', 'Enter');
  await live.waitForFunction(() => document.title.startsWith('Example sign in'), null, { timeout: 20000 });
  await live.fill('#url', 'example.com');
  await live.press('#url', 'Enter');
  await live.waitForFunction(() => document.title.startsWith('Example Domain'), null, { timeout: 20000 });
  await sleep(1500);
  await live.screenshot({ path: path.join(SHOTS, 'phone-live-example.png') });
  await live.click('#back');
  await live.waitForFunction(() => document.title.startsWith('Example sign in'), null, { timeout: 20000 });
  await live.click('#tabsbtn');
  const n = await live.locator('.tabrow').count();
  ok(n >= 2, `tabs ${n}`);
  const other = live.locator('.tabrow:not(.cur) .grow .t').first();
  const want = (await other.textContent()).trim();
  await other.click();
  await live.waitForFunction((w) => document.title.startsWith(w), want, { timeout: 20000 });
  return `${n} tabs`;
});

// ---- 7. security from outside ----
const outside = (p, opts = {}) => new Promise((resolve) => {
  const args = ['-s', '-o', os.devNull, '-w', '%{http_code}', '--max-time', '10', '--resolve', `${tunnelHost}:${opts.port || 8443}:${ip}`, ...(opts.h || []).flatMap((h) => ['-H', h]), `https://${tunnelHost}:${opts.port || 8443}${p}`];
  try { resolve(execFileSync('curl', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })); } catch (e) { resolve(`fail:${e.status}`); }
});
await step('outside: the tunnel answers 401 without a token, and has no CDP paths', async () => {
  const codes = [await outside('/'), await outside('/json/version'), await outside('/devtools/browser'), await outside('/health', { h: ['authorization: Bearer junk'] })];
  ok(codes.every((c) => c === '401'), codes.join(' '));
  return codes.join(' ');
});
await step('outside: WebSocket connects without a valid token, or from another origin, are refused', async () => {
  const tryWs = (protocols, origin) => new Promise((resolve) => {
    const ws = new WebSocket(`wss://${ip}:8443/ws`, protocols, { origin, servername: tunnelHost, headers: { host: `${tunnelHost}:8443` } });
    ws.on('open', () => { ws.close(); resolve('open'); });
    ws.on('unexpected-response', (q, r) => resolve(String(r.statusCode)));
    ws.on('error', (e) => resolve('error ' + e.message));
  });
  const a = await tryWs(['surf.v1'], SITE), b = await tryWs(['surf.v1', 'tok.abc.def'], SITE);
  const t = await dash.evaluate((d) => fetch('/v1/live/token', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ deviceId: d, profile: 'remote-e2e', refresh: true }) }).then((r) => r.json()), deviceId);
  const c = await tryWs(['surf.v1', `tok.${t.token}`], 'https://evil.example');
  ok(a === '401' && b === '401' && c === '403', `${a} ${b} ${c}`);
  return `${a} ${b} ${c}`;
});
await step('outside: the browser\'s debugging port is not reachable', async () => {
  // surf deletes DevToolsActivePort once it has connected, so read the port off Chrome's command line.
  const ps = execFileSync('powershell', ['-NoProfile', '-Command', `(Get-CimInstance Win32_Process -Filter "Name='chrome.exe'" | Where-Object { $_.CommandLine -like '*profiles\\${PROFILE}\\profile*remote-debugging-port=*' } | Select-Object -First 1).CommandLine`], { encoding: 'utf8' });
  const port = /--remote-debugging-port=(\d+)/.exec(ps)?.[1];
  ok(port, 'the cdp port of the test profile');
  const viaFunnel = await outside('/json/version', { port });
  const local = await fetch(`http://127.0.0.1:${port}/json/version`).then((r) => r.status).catch(() => 0);
  ok(viaFunnel.startsWith('fail') || viaFunnel === '000', `funnel on the cdp port answered ${viaFunnel}`);
  ok(local === 200, 'it still works on localhost for surf itself');
  return `port ${port}: outside ${viaFunnel}, localhost ${local}`;
});

// ---- 8. stop ----
await step('the dashboard Stop button stops the profile browser', async () => {
  await dash.reload({ waitUntil: 'networkidle' });
  dash.once('dialog', (d) => d.accept());
  const btn = await until(async () => (await dash.locator(`[data-stop][data-profile="${PROFILE}"]`).count()) ? dash.locator(`[data-stop][data-profile="${PROFILE}"]`) : null, 30000, 'a Stop button');
  await btn.click();
  await dash.waitForSelector('.toast', { timeout: 20000 });
  const toast = await dash.textContent('.toast');
  ok(/stopped/.test(toast), toast);
  const st = await surf(['--profile', PROFILE, 'status']);
  ok(/not running/.test(st.out), st.out);
  return toast;
});

// ---- 9. lockout, last: it locks this computer's own public address out for 15 minutes ----
await step('outside: repeated bad tokens lock the address out (429)', async () => {
  const codes = [];
  for (let i = 0; i < 9; i++) codes.push(await outside('/', { h: ['authorization: Bearer nope'] }));
  ok(codes.at(-1) === '429', codes.join(' '));
  const addr = fs.readFileSync(files(base()).log, 'utf8').match(/locked out (\S+) for 15 min/g)?.at(-1);
  ok(addr, 'the connector logs the lockout');
  return `${codes.join(' ')}; address locked out for 15 min`;
});

// Drop the throwaway phones' push subscription, so later takeovers only notify real devices.
const endpoint = await dash.evaluate(async () => (await (await navigator.serviceWorker.ready).pushManager.getSubscription())?.endpoint).catch(() => null);
if (endpoint) await fetch(`${process.env.CONVEX_URL}/api/mutation`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ path: 'surf:pushDrop', args: { secret: process.env.SURF_SERVER_SECRET, endpoint }, format: 'json' }) });
await lb.close(); await pb.close(); fixture.close();
for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true });
// The lockout is in memory: restart the connector so the owner is not locked out.
await surf(['remote', 'stop']); await surf(['remote', 'start']);
await surf(['profile', 'rm', PROFILE, '--yes']);
if (pairChild) pairChild.kill();

const failed = results.filter((r) => !r.ok);
fs.writeFileSync(path.join(SHOTS, 'e2e-results.json'), JSON.stringify({ when: new Date().toISOString(), site: SITE, tunnel: run?.tunnelKind, results: results.map((r) => ({ ...r, note: masked(r.note) })) }, null, 2));
console.log(`\n${results.length - failed.length} passed, ${failed.length} failed`);
process.exit(failed.length ? 1 : 0);
