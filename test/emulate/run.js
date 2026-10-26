// End-to-end test for src/emulate.js. Own fixture server, own temp SURF_HOME, drives node bin/surf.js.
//   node test/emulate/run.js
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const CLI = path.join(ROOT, 'bin', 'surf.js');
const HOME = path.join(os.tmpdir(), `surf-emulate-test-${process.pid}`);
const ENV = { ...process.env, SURF_HOME: HOME, SURF_SESSION: '', SURF_PROFILE: '' };

// Echoes the request headers so we can see what the network saw, not only what JS reports.
let lastHeaders = {};
const server = http.createServer((req, res) => {
  if (req.url.startsWith('/echo')) {
    lastHeaders = req.headers;
    res.writeHead(200, { 'content-type': 'application/json', 'access-control-allow-origin': '*' });
    return res.end(JSON.stringify(req.headers));
  }
  lastHeaders = req.headers;
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(`<!doctype html><title>Emu</title><meta name="viewport" content="width=device-width,initial-scale=1">
<style>body{background:#fff} @media (prefers-color-scheme: dark){body{background:#000}}</style><h1>emulate fixture</h1>`);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const U = (p = '/') => `http://127.0.0.1:${server.address().port}${p}`;

function surf(argv) {
  return new Promise((resolve) => {
    execFile(process.execPath, [CLI, ...argv, '--json'], { env: ENV, maxBuffer: 1 << 24, timeout: 120000 }, (err, stdout, stderr) => {
      let r;
      try { r = JSON.parse(stdout); } catch { r = { ok: false, error: `unparseable output: ${stdout.slice(0, 200)} ${stderr.slice(0, 200)}` }; }
      resolve(Array.isArray(r) ? r[r.length - 1] : r);
    });
  });
}
const split = (line) => (line.match(/"(?:[^"\\]|\\.)*"|\S+/g) || []).map((w) => (w.startsWith('"') ? JSON.parse(w) : w));
const S = (cmd) => surf(Array.isArray(cmd) ? cmd : split(cmd));

let pass = 0, failed = 0;
const failures = [];
async function test(name, fn) {
  try { await fn(); pass++; console.log(`  ok   ${name}`); }
  catch (e) { failed++; failures.push(name); console.log(`  FAIL ${name}\n       ${String(e.message).split('\n').join('\n       ')}`); }
}
const must = (r, msg = '') => { if (!r.ok) throw new Error(`${msg} command failed: ${r.error}`); return r.out; };
const has = (s, sub, msg = '') => { if (!String(s).includes(sub)) throw new Error(`${msg} expected ${JSON.stringify(String(s).slice(0, 300))} to contain ${JSON.stringify(sub)}`); };
const eq = (a, b, msg = '') => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${msg} expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`); };
const errOf = (r) => { if (r.ok) throw new Error(`expected an error, got ok: ${JSON.stringify(r.out).slice(0, 200)}`); return r.error; };
const ev = async (js) => { const out = must(await S(['eval', js])); try { return JSON.parse(out); } catch { return out; } };

// Everything "device off" must put back exactly.
const FINGER = `(async () => ({ ua: navigator.userAgent, w: innerWidth, h: innerHeight, dpr: devicePixelRatio, touch: navigator.maxTouchPoints,
  platform: navigator.platform, lang: navigator.language, langs: navigator.languages, webdriver: navigator.webdriver,
  sw: screen.width, sh: screen.height, mobile: navigator.userAgentData ? navigator.userAgentData.mobile : null,
  brands: navigator.userAgentData ? navigator.userAgentData.brands.map((b) => b.brand).join('|') : null,
  hints: navigator.userAgentData ? await navigator.userAgentData.getHighEntropyValues(['platform', 'platformVersion', 'model', 'fullVersionList', 'architecture']) : null }))()`;

console.log(`fixture at ${U()}, SURF_HOME ${HOME}\n`);
let before, beforeHeaders;
try {
  await test('baseline: 1280x800, desktop UA, webdriver false', async () => {
    must(await S(['open', U('/')]));
    before = await ev(FINGER);
    beforeHeaders = { ...lastHeaders };
    eq([before.w, before.h], [1280, 800], 'viewport');
    eq(before.webdriver, false, 'webdriver');
    if (/Headless/.test(before.ua)) throw new Error('headless UA: ' + before.ua);
    has(must(await S('emulate')), 'no emulation active');
  });

  await test('device iPhone 15: viewport, dpr, touch, Safari UA, no client hints', async () => {
    has(must(await S(['device', 'iPhone 15'])), 'iPhone 15 393x852 @3x mobile touch');
    must(await S('reload'));
    const d = await ev(FINGER);
    eq([d.w, d.h, d.dpr, d.touch], [393, 852, 3, 5]);
    has(d.ua, 'iPhone'); has(lastHeaders['user-agent'], 'iPhone', 'request header');
    eq(d.platform, 'iPhone');
    eq(d.webdriver, false, 'webdriver');
    eq(await ev('matchMedia("(pointer: coarse)").matches'), true, 'coarse pointer');
  });

  await test('device Pixel 8: Android UA with consistent client hints', async () => {
    has(must(await S('device pixel 8')), 'Pixel 8 412x915');
    must(await S('reload'));
    const d = await ev(FINGER);
    eq([d.w, d.h, d.dpr], [412, 915, 2.625]);
    has(d.ua, 'Android'); has(d.ua, 'Mobile Safari');
    eq(d.mobile, true, 'uaData.mobile');
    eq(d.hints.platform, 'Android'); eq(d.hints.model, 'Pixel 8');
    eq(d.brands, before.brands, 'brands match the real Chrome');
    eq(lastHeaders['sec-ch-ua-mobile'], '?1'); eq(lastHeaders['sec-ch-ua-platform'], '"Android"');
  });

  await test('device applies to a new tab', async () => {
    must(await S('device iphone'));
    must(await S(['open', U('/?tab2'), '--new']));
    const d = await ev(FINGER);
    eq([d.w, d.h], [393, 852], 'new tab viewport');
    has(d.ua, 'iPhone', 'new tab UA');
    must(await S('tab close'));
  });

  await test('device off restores exactly the previous UA and viewport', async () => {
    has(must(await S('device off')), 'viewport 1280x800');
    must(await S('reload'));
    const d = await ev(FINGER);
    eq(d, before, 'fingerprint');
    for (const h of ['user-agent', 'accept-language', 'sec-ch-ua', 'sec-ch-ua-mobile', 'sec-ch-ua-platform']) eq(lastHeaders[h], beforeHeaders[h], h);
  });

  await test('device errors and listing', async () => {
    has(errOf(await S('device nokia')), 'Pick one of');
    has(must(await S('device')), 'iPhone 15');
    has(must(await S('device desktop')), '1920x1080');
    eq(await ev('innerWidth'), 1920);
    must(await S('device off'));
  });

  await test('geolocation with permission grant', async () => {
    has(must(await S('geolocation 51.5074 -0.1278 --accuracy 25')), '±25m');
    const pos = await ev(`new Promise((ok) => navigator.geolocation.getCurrentPosition((p) => ok([p.coords.latitude, p.coords.longitude, p.coords.accuracy]), (e) => ok('err ' + e.message), { timeout: 5000 }))`);
    eq(pos, [51.5074, -0.1278, 25]);
    eq(await ev('navigator.permissions.query({ name: "geolocation" }).then((p) => p.state)'), 'granted');
    has(errOf(await S('geolocation 200 0')), 'Latitude -90..90');
    has(must(await S('geolocation off')), 'off');
    eq(await ev('navigator.permissions.query({ name: "geolocation" }).then((p) => p.state)'), 'prompt', 'permission back to prompt');
  });

  await test('permissions grant and clear, without denying the rest', async () => {
    const notif0 = await ev('Notification.permission');
    has(must(await S('permissions grant clipboard-read clipboard-write')), 'granted clipboard-read, clipboard-write');
    eq(await ev('navigator.permissions.query({ name: "clipboard-read" }).then((p) => p.state)'), 'granted');
    eq(await ev('Notification.permission'), notif0, 'notifications untouched');
    has(must(await S('permissions')), 'clipboard-read');
    has(errOf(await S('permissions grant teleport')), 'unknown permission');
    must(await S('permissions clear'));
    eq(await ev('navigator.permissions.query({ name: "clipboard-read" }).then((p) => p.state)'), 'prompt');
  });

  await test('timezone', async () => {
    has(must(await S('timezone Asia/Tokyo')), 'Asia/Tokyo');
    eq(await ev('Intl.DateTimeFormat().resolvedOptions().timeZone'), 'Asia/Tokyo');
    eq(await ev('new Date(0).getTimezoneOffset()'), -540);
    has(errOf(await S('timezone Mars/Olympus')), 'IANA');
    must(await S('timezone off'));
    eq(await ev('Intl.DateTimeFormat().resolvedOptions().timeZone'), Intl.DateTimeFormat().resolvedOptions().timeZone);
  });

  await test('locale: Intl, navigator.language and Accept-Language', async () => {
    has(must(await S('locale fr-FR')), 'fr-FR');
    must(await S('reload'));
    eq(await ev('navigator.language'), 'fr-FR');
    eq(await ev('new Intl.NumberFormat().format(1234.5)'), '1 234,5');
    has(lastHeaders['accept-language'], 'fr-FR');
    eq(await ev('navigator.userAgent'), before.ua, 'UA unchanged by locale');
    must(await S('locale off'));
    must(await S('reload'));
    eq(await ev(FINGER), before, 'fingerprint after locale off');
  });

  await test('offline on and off', async () => {
    has(must(await S('offline on')), 'offline');
    eq(await ev('navigator.onLine'), false);
    eq(await ev(`fetch(${JSON.stringify(U('/echo'))}).then(() => 'ok', () => 'failed')`), 'failed');
    has(must(await S('offline off')), 'online');
    eq(await ev(`fetch(${JSON.stringify(U('/echo'))}).then(() => 'ok', () => 'failed')`), 'ok');
  });

  await test('media dark, reduced-motion, print, off', async () => {
    has(must(await S('media dark reduced-motion')), 'media dark,reduced-motion');
    eq(await ev('matchMedia("(prefers-color-scheme: dark)").matches'), true);
    eq(await ev('getComputedStyle(document.body).backgroundColor'), 'rgb(0, 0, 0)');
    eq(await ev('matchMedia("(prefers-reduced-motion: reduce)").matches'), true);
    must(await S('media print'));
    eq(await ev('matchMedia("print").matches'), true);
    eq(await ev('matchMedia("(prefers-color-scheme: dark)").matches'), true, 'dark kept when adding print');
    has(must(await S('media light')), 'light');
    eq(await ev('matchMedia("(prefers-color-scheme: light)").matches'), true);
    has(errOf(await S('media sepia')), 'unknown media feature');
    must(await S('media off'));
    eq(await ev('matchMedia("print").matches'), false);
  });

  await test('emulate shows everything, emulate off undoes it', async () => {
    must(await S('device ipad'));
    must(await S('timezone UTC'));
    must(await S('media dark'));
    const st = must(await S('emulate'));
    has(st, 'device iPad'); has(st, 'timezone UTC'); has(st, 'media dark');
    has(must(await S('emulate off')), 'emulation off');
    must(await S('reload'));
    eq(await ev(FINGER), before, 'fingerprint after emulate off');
    has(must(await S('emulate')), 'no emulation active');
  });
} finally {
  await S('stop');
  server.close();
}

console.log(`\n${pass} passed, ${failed} failed${failed ? `: ${failures.join(', ')}` : ''}`);
try { fs.rmSync(HOME, { recursive: true, force: true, maxRetries: 5 }); } catch {}
process.exit(failed ? 1 : 0);
