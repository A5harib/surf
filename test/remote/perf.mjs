// Degraded-network benchmark + resilience suite for remote surf.
// Runs the real daemon, headless Chrome, connector, and actual site/public/live.html + live.js
// in a mobile-emulated Chrome (390x844, DPR 3, touch), through a realistic TCP/WS throttling
// proxy (bandwidth cap, RTT, blackout injection) and a fake surf site.
//
// Usage:
//   node test/remote/perf.mjs               # run benchmark across profiles + resilience assertions
//   node test/remote/perf.mjs --bench-only  # benchmark only (useful for baseline before fixes)
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { findChrome } from '../../src/browser.js';

const BENCH_ONLY = process.argv.includes('--bench-only');
const ASSERT_MODE = process.argv.includes('--assert');
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const PUBLIC_DIR = path.join(ROOT, 'site', 'public');

const HOME = path.join(os.tmpdir(), `surf-remote-perf-${process.pid}`);
fs.mkdirSync(HOME, { recursive: true });
process.env.SURF_HOME = HOME;
process.env.SURF_NOTIFY = '0';
process.env.SURF_IDLE_MINUTES = '0';

const sign = await import('../../src/remote/sign.js');
const client = await import('../../src/client.js');
const connector = await import('../../src/remote/connector.js');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 15000, what = 'condition') => {
  const t = Date.now();
  for (;;) {
    const v = await Promise.resolve().then(fn).catch(() => null);
    if (v) return v;
    if (Date.now() - t > ms) throw new Error(`timed out waiting for ${what}`);
    await sleep(50);
  }
};

// ---- Seed realistic Chrome Bookmarks + History + Favicons (to expose real home payload) ----
async function seedProfileHome(profileDir) {
  const def = path.join(profileDir, 'Default');
  fs.mkdirSync(def, { recursive: true });
  const bookmarks = {
    version: 1,
    roots: {
      bookmark_bar: {
        type: 'folder',
        children: Array.from({ length: 12 }, (_, i) => ({
          type: 'url',
          name: `Site ${i + 1}`,
          url: `https://site${i + 1}.example.com/`,
        })),
      },
      other: { type: 'folder', children: [] },
    },
  };
  fs.writeFileSync(path.join(def, 'Bookmarks'), JSON.stringify(bookmarks));

  let sqlite;
  try { sqlite = await import('node:sqlite'); } catch { return; }
  const toChrome = (ms) => (ms + 11644473600000) * 1000;
  const now = Date.now();

  const hdb = new sqlite.DatabaseSync(path.join(def, 'History'));
  hdb.exec(`
    CREATE TABLE urls (id INTEGER PRIMARY KEY, url TEXT, title TEXT, hidden INTEGER DEFAULT 0);
    CREATE TABLE visits (id INTEGER PRIMARY KEY, url INTEGER, visit_time INTEGER, transition INTEGER);
  `);
  const insU = hdb.prepare('INSERT INTO urls (id, url, title, hidden) VALUES (?, ?, ?, 0)');
  const insV = hdb.prepare('INSERT INTO visits (url, visit_time, transition) VALUES (?, ?, ?)');
  for (let i = 1; i <= 40; i++) {
    insU.run(i, `https://site${i}.example.com/article/${i}`, `Article ${i} on Example Site ${i}`);
    insV.run(i, toChrome(now - i * 3600000), 0x20000000 | 0);
  }
  hdb.close();

  const fdb = new sqlite.DatabaseSync(path.join(def, 'Favicons'));
  fdb.exec(`
    CREATE TABLE icon_mapping (id INTEGER PRIMARY KEY, page_url TEXT, icon_id INTEGER);
    CREATE TABLE favicon_bitmaps (id INTEGER PRIMARY KEY, icon_id INTEGER, width INTEGER, image_data BLOB);
  `);
  const insM = fdb.prepare('INSERT INTO icon_mapping (page_url, icon_id) VALUES (?, ?)');
  const insB = fdb.prepare('INSERT INTO favicon_bitmaps (icon_id, width, image_data) VALUES (?, 32, ?)');
  // ~7 KB incompressible PNG-like blob per host * 40 hosts ~= 380 KB base64 (realistic heavy profile)
  for (let i = 1; i <= 40; i++) {
    insM.run(`https://site${i}.example.com/`, i);
    insB.run(i, crypto.randomBytes(7000));
  }
  fdb.close();
}

// ---- Realistic TCP bandwidth + RTT + blackout proxy ----
function createThrottleProxy(targetPort) {
  const cfg = {
    downBps: 250_000,   // bits per second (server -> phone)
    upBps: 100_000,     // bits per second (phone -> server)
    rttMs: 350,         // full round-trip latency
    blackhole: false,   // drop bytes silently (simulates dead cellular NAT / tunnel stall)
  };
  const stats = { downBytes: 0, upBytes: 0, connections: 0 };
  const sockets = new Set();

  function createPipe(src, dst, dir) {
    const queue = [];
    let busy = false;
    let closed = false;
    let availAt = 0;

    const drain = () => {
      if (busy || closed) return;
      if (!queue.length) return;
      if (cfg.blackhole) return;
      busy = true;
      const item = queue.shift();
      const now = Date.now();
      const bps = dir === 'down' ? cfg.downBps : cfg.upBps;
      const serialMs = bps > 0 ? (item.buf.length * 8 * 1000) / bps : 0;
      const startAt = Math.max(now, item.releaseAt, availAt);
      const sendAt = startAt + serialMs;
      availAt = sendAt;
      const delay = Math.max(0, sendAt - now);
      setTimeout(() => {
        busy = false;
        if (closed || cfg.blackhole) return;
        if (!dst.destroyed) {
          if (dir === 'down') stats.downBytes += item.buf.length;
          else stats.upBytes += item.buf.length;
          dst.write(item.buf);
        }
        drain();
      }, delay);
    };

    src.on('data', (chunk) => {
      if (cfg.blackhole) return;
      // Split large chunks into ~4 KB segments so bandwidth pacing is smooth like TCP packets
      const seg = 4096;
      const oneWay = Math.max(0, cfg.rttMs / 2);
      const releaseAt = Date.now() + oneWay;
      for (let off = 0; off < chunk.length; off += seg) {
        queue.push({ buf: chunk.subarray(off, Math.min(chunk.length, off + seg)), releaseAt });
      }
      drain();
    });
    src.on('end', () => {
      closed = true;
      const flushEnd = () => {
        if (queue.length && !cfg.blackhole) return setTimeout(flushEnd, 20);
        if (!dst.destroyed && !cfg.blackhole) dst.end();
      };
      flushEnd();
    });
    src.on('error', () => { closed = true; dst.destroy(); });
    return { drain };
  }

  const server = net.createServer((clientSock) => {
    stats.connections++;
    sockets.add(clientSock);
    const upstream = net.connect({ host: '127.0.0.1', port: targetPort });
    sockets.add(upstream);
    clientSock.setNoDelay(true);
    upstream.setNoDelay(true);
    const pDown = createPipe(upstream, clientSock, 'down');
    const pUp = createPipe(clientSock, upstream, 'up');
    clientSock.on('close', () => { sockets.delete(clientSock); upstream.destroy(); });
    upstream.on('close', () => { sockets.delete(upstream); clientSock.destroy(); });
    clientSock._pipes = [pDown, pUp];
  });

  return {
    cfg,
    stats,
    resetStats() { stats.downBytes = 0; stats.upBytes = 0; },
    dropAllSockets() { for (const s of sockets) s.destroy(); sockets.clear(); },
    async listen() {
      await new Promise((r) => server.listen(0, '127.0.0.1', r));
      return server.address().port;
    },
    close() {
      for (const s of sockets) s.destroy();
      server.close();
    },
  };
}

// ---- Rich target page (high visual entropy so JPEGs are realistically heavy!) ----
const targetServer = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(`<!doctype html><html><head><meta charset="utf-8"><title>Rich Feed Fixture</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>
  body { margin: 0; font: 15px/1.45 system-ui, sans-serif; background: #f4f5f7; color: #151922; }
  .top { position: sticky; top: 0; z-index: 5; background: #fff; border-bottom: 1px solid #ddd; padding: 10px 12px; display: flex; gap: 8px; align-items: center; }
  #btn { padding: 10px 16px; border: 0; border-radius: 8px; background: #1d4ed8; color: #fff; font-weight: 700; font-size: 15px; }
  #btn.clicked { background: #16a34a; }
  #inp { flex: 1; height: 40px; padding: 0 10px; border: 1px solid #cbd5e1; border-radius: 8px; font-size: 15px; }
  .card { margin: 12px; background: #fff; border-radius: 12px; overflow: hidden; box-shadow: 0 1px 4px rgba(0,0,0,.08); }
  .card canvas { display: block; width: 100%; height: 220px; }
  .card .p { padding: 12px; }
  .card h3 { margin: 0 0 6px; font-size: 17px; }
  .card p { margin: 0; color: #475569; font-size: 14px; }
  #badge { font-weight: 800; font-size: 14px; padding: 4px 8px; border-radius: 6px; background: #e2e8f0; }
</style></head><body>
<div class="top">
  <button id="btn">Tap Me</button>
  <input id="inp" placeholder="Type here">
  <span id="badge">0</span>
</div>
<div id="feed"></div>
<script>
  window.clicks = 0;
  window.lastClickAt = 0;
  const btn = document.getElementById('btn');
  const badge = document.getElementById('badge');
  btn.onclick = () => {
    window.clicks++;
    window.lastClickAt = Date.now();
    btn.classList.toggle('clicked');
    btn.textContent = 'Clicked ' + window.clicks;
    badge.textContent = String(window.clicks);
  };
  // Generate 16 photographic-entropy cards with deterministic PRNG textures so JPEG frames are 60-180 KB at high quality
  const feed = document.getElementById('feed');
  let seed = 1337;
  const rand = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
  for (let i = 0; i < 16; i++) {
    const card = document.createElement('div');
    card.className = 'card';
    const c = document.createElement('canvas');
    c.width = 400; c.height = 220;
    const ctx = c.getContext('2d');
    const img = ctx.createImageData(400, 220);
    const d = img.data;
    // Blocky high-frequency texture mimicking photos + edges (hard for JPEG to trivially collapse)
    const hue = (i * 57) % 255;
    for (let y = 0; y < 220; y++) {
      for (let x = 0; x < 400; x++) {
        const idx = (y * 400 + x) * 4;
        const n = ((x * 17 ^ y * 31) + i * 73 + Math.floor(rand() * 90)) & 255;
        d[idx] = (hue + x * 0.5 + n * 0.4) & 255;
        d[idx + 1] = ((255 - hue) + y + n * 0.5) & 255;
        d[idx + 2] = (120 + Math.sin(x / 7 + i) * 60 + n * 0.4) & 255;
        d[idx + 3] = 255;
      }
    }
    ctx.putImageData(img, 0, 0);
    ctx.fillStyle = 'rgba(0,0,0,0.45)';
    ctx.fillRect(10, 165, 240, 42);
    ctx.fillStyle = '#fff';
    ctx.font = 'bold 20px system-ui';
    ctx.fillText('Story #' + (i + 1) + ' — Live Feed', 20, 193);
    const p = document.createElement('div');
    p.className = 'p';
    p.innerHTML = '<h3>Card headline ' + (i + 1) + ': Detailed mobile web content</h3><p>Dense readable paragraph text for sharpness and scrolling latency checks across slow cellular connections. Item ' + (i + 1) + ' has realistic layout density.</p>';
    card.append(c, p);
    feed.append(card);
  }
</script></body></html>`);
});
await new Promise((r) => targetServer.listen(0, '127.0.0.1', r));
const TARGET_URL = `http://127.0.0.1:${targetServer.address().port}/`;

// ---- Fake surf site serving real site/public/* + /v1/live/token ----
const MASTER = crypto.randomBytes(32).toString('base64url');
const DEVICE = 'dev_perf_1';
const DKEY = sign.deviceKey(MASTER, DEVICE, 1);
const LIVE_KEY = sign.liveKey(DKEY);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webmanifest': 'application/manifest+json',
};

const siteOpts = {
  proxyUrl: '',
  tokenDelayMs: 0,
  failNextTokenRefresh: 0,
  tokenTtl: 90,
  tokenCalls: 0,
  refreshCalls: 0,
};

const siteServer = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://127.0.0.1');
  if (u.pathname.startsWith('/v1/')) {
    let body = '';
    for await (const c of req) body += c;
    if (u.pathname === '/v1/device/heartbeat' || u.pathname === '/v1/device/takeover') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ ok: true }));
    }
    if (u.pathname === '/v1/live/token') {
      const b = JSON.parse(body || '{}');
      siteOpts.tokenCalls++;
      if (b.refresh) siteOpts.refreshCalls++;
      if (siteOpts.tokenDelayMs > 0) await sleep(siteOpts.tokenDelayMs);
      if (b.refresh && siteOpts.failNextTokenRefresh > 0) {
        siteOpts.failNextTokenRefresh--;
        res.writeHead(503, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ error: 'simulated cellular timeout' }));
      }
      const token = sign.seal(LIVE_KEY, {
        p: 'live',
        d: DEVICE,
        prof: b.profile || 'default',
        tk: null,
        sc: b.scope === 'control' ? 'control' : 'view',
        sub: 'owner@example.com',
        jti: crypto.randomBytes(12).toString('base64url'),
      }, siteOpts.tokenTtl);
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ url: siteOpts.proxyUrl, token, ttl: siteOpts.tokenTtl, device: 'perf-pc', takeover: null }));
    }
    res.writeHead(404);
    return res.end('{}');
  }
  const rel = u.pathname === '/' ? '/index.html' : u.pathname;
  const full = path.join(PUBLIC_DIR, path.normalize(rel).replace(/^(\.\.[/\\])+/, ''));
  if (!fs.existsSync(full) || fs.statSync(full).isDirectory()) { res.writeHead(404); return res.end('not found'); }
  const ext = path.extname(full);
  res.writeHead(200, { 'content-type': MIME[ext] || 'application/octet-stream', 'cache-control': 'no-cache' });
  fs.createReadStream(full).pipe(res);
});
await new Promise((r) => siteServer.listen(0, '127.0.0.1', r));
const SITE_URL = `http://127.0.0.1:${siteServer.address().port}`;
fs.writeFileSync(path.join(HOME, 'remote.json'), JSON.stringify({ site: SITE_URL, deviceId: DEVICE, deviceKey: DKEY, name: 'perf-pc' }));

// ---- Start daemon + open heavy fixture + start connector + proxy ----
const paths = client.resolve('default');
await seedProfileHome(path.join(paths.home, 'profile'));
await client.ensureDaemon(paths);
const run1 = async (cmd, args = [], flags = {}) => (await client.send(client.readState(paths), [{ cmd, args, flags }]))[0];
const openRes = await run1('open', [TARGET_URL]);
if (!openRes.ok) throw new Error(`open target failed: ${openRes.error}`);

const conn = await connector.run({ tunnel: 'none', publicUrl: 'https://unused.invalid' });
const proxy = createThrottleProxy(conn.port);
const proxyPort = await proxy.listen();
siteOpts.proxyUrl = `http://127.0.0.1:${proxyPort}`;

// ---- Launch mobile Chrome client ----
const phoneBrowser = await chromium.launch({ executablePath: findChrome(), headless: true });

async function runScenario(name, netCfg, { mode = null, testScroll = true, testTap = true } = {}) {
  Object.assign(proxy.cfg, { blackhole: false, ...netCfg });
  proxy.resetStats();
  siteOpts.tokenDelayMs = Math.round(netCfg.rttMs / 2);

  const ctx = await phoneBrowser.newContext({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 3,
    isMobile: true,
    hasTouch: true,
    userAgent: 'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Mobile Safari/537.36',
  });
  const page = await ctx.newPage();

  // Instrument WebSocket frames & text messages on the phone side
  await page.addInitScript((wantMode) => {
    if (wantMode) localStorage.setItem('surf.quality', wantMode);
    else localStorage.removeItem('surf.quality');
    localStorage.setItem('surf.layout', '1');
    const OrigWS = window.WebSocket;
    window.__perf = {
      t0: performance.now(),
      wsOpenAt: null,
      frames: [],       // { at, bytes, w, h }
      textIn: [],       // { at, t, bytes }
      textOut: [],      // { at, t, bytes }
      firstFrameAt: null,
      firstMobileFrameAt: null,
      wsCount: 0,
      closes: [],
    };
    window.WebSocket = function(url, protocols) {
      const ws = new OrigWS(url, protocols);
      window.__perf.wsCount++;
      ws.addEventListener('open', () => {
        if (window.__perf.wsOpenAt === null) window.__perf.wsOpenAt = performance.now() - window.__perf.t0;
      });
      ws.addEventListener('close', (e) => {
        window.__perf.closes.push({ at: performance.now() - window.__perf.t0, code: e.code, reason: e.reason });
      });
      ws.addEventListener('message', (e) => {
        const at = performance.now() - window.__perf.t0;
        if (typeof e.data === 'string') {
          let t = '?';
          try { t = JSON.parse(e.data).t || '?'; } catch {}
          window.__perf.textIn.push({ at, t, bytes: e.data.length });
        } else {
          const bytes = e.data.size || e.data.byteLength || 0;
          const c = document.getElementById('screen');
          window.__perf.frames.push({ at, bytes, cw: c?.width || 0, ch: c?.height || 0 });
          if (window.__perf.firstFrameAt === null) window.__perf.firstFrameAt = at;
        }
      });
      const origSend = ws.send.bind(ws);
      ws.send = (data) => {
        if (typeof data === 'string') {
          let t = '?';
          try { t = JSON.parse(data).t || '?'; } catch {}
          window.__perf.textOut.push({ at: performance.now() - window.__perf.t0, t, bytes: data.length });
        }
        return origSend(data);
      };
      return ws;
    };
    window.WebSocket.prototype = OrigWS.prototype;
    window.WebSocket.OPEN = OrigWS.OPEN;
    window.WebSocket.CONNECTING = OrigWS.CONNECTING;
    window.WebSocket.CLOSING = OrigWS.CLOSING;
    window.WebSocket.CLOSED = OrigWS.CLOSED;
  }, mode);

  // Reset target page scroll & click count before each scenario
  await run1('eval', ['window.scrollTo(0, 0); window.clicks = 0; document.getElementById("inp").value = "";']);

  const navStart = Date.now();
  await page.goto(`${SITE_URL}/live.html?device=${DEVICE}&profile=default`, { waitUntil: 'domcontentloaded' });

  // Wait for first frame drawn on canvas with mobile width (~390)
  let firstPaintedMs = null;
  let mobilePaintedMs = null;
  await until(async () => {
    const info = await page.evaluate(() => {
      const c = document.getElementById('screen');
      const coverHidden = document.getElementById('cover').hidden;
      const w = parseFloat(c.style.width) || 0;
      return { cw: c.width, ch: c.height, cssW: w, coverHidden };
    });
    if (info.cw > 0 && info.coverHidden && firstPaintedMs === null) firstPaintedMs = Date.now() - navStart;
    if (info.cw > 0 && info.coverHidden && info.cssW > 0 && info.cssW <= 420) {
      mobilePaintedMs = Date.now() - navStart;
      return true;
    }
    return false;
  }, 25000, `${name}: mobile frame painted`);

  const afterLoadDownKB = Math.round(proxy.stats.downBytes / 1024);

  // Tap latency test: tap the "Tap Me" button (approx x=55, y=30 on target page)
  let tapToDomMs = null;
  let tapToFrameMs = null;
  if (testTap) {
    await sleep(300);
    const beforeFrames = await page.evaluate(() => window.__perf.frames.length);
    const beforeClicks = Number((await run1('eval', ['window.clicks'])).out) || 0;
    const pt = await page.evaluate(() => {
      const r = document.getElementById('screen').getBoundingClientRect();
      const w = parseFloat(document.getElementById('screen').style.width) || 390;
      const s = r.width / w;
      return { x: r.left + 55 * s, y: r.top + 30 * s };
    });
    const tapStart = Date.now();
    await page.touchscreen.tap(pt.x, pt.y);
    await until(async () => {
      const c = Number((await run1('eval', ['window.clicks'])).out) || 0;
      return c > beforeClicks;
    }, 10000, `${name}: tap click`);
    tapToDomMs = Date.now() - tapStart;
    await until(async () => (await page.evaluate(() => window.__perf.frames.length)) > beforeFrames, 10000, `${name}: post-tap frame`);
    tapToFrameMs = Date.now() - tapStart;
  }

  // Scroll burst test: swipe up 3 times and measure frames, bytes, and settle
  let scrollFrames = 0;
  let scrollDownKB = 0;
  let scrollY = 0;
  let settleFrameKB = null;
  if (testScroll) {
    const preDown = proxy.stats.downBytes;
    const preFrames = await page.evaluate(() => window.__perf.frames.length);
    const cdp = await ctx.newCDPSession(page);
    for (let s = 0; s < 2; s++) {
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: 195, y: 620 }] });
      for (let i = 1; i <= 8; i++) {
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: 195, y: 620 - i * 40 }] });
        await sleep(20);
      }
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await sleep(500);
    }
    await sleep(1400); // allow settle frame
    scrollY = Math.round(Number((await run1('eval', ['window.scrollY'])).out) || 0);
    const post = await page.evaluate((pre) => {
      const fs = window.__perf.frames.slice(pre);
      return { count: fs.length, lastBytes: fs.at(-1)?.bytes || 0 };
    }, preFrames);
    scrollFrames = post.count;
    scrollDownKB = Math.round((proxy.stats.downBytes - preDown) / 1024);
    settleFrameKB = Math.round((post.lastBytes / 1024) * 10) / 10;
  }

  const p = await page.evaluate(() => {
    const f = window.__perf.frames;
    const sizes = f.map((x) => x.bytes).sort((a, b) => a - b);
    const med = sizes.length ? sizes[Math.floor(sizes.length / 2)] : 0;
    const max = sizes.length ? sizes.at(-1) : 0;
    const avg = sizes.length ? sizes.reduce((a, b) => a + b, 0) / sizes.length : 0;
    const homeBytes = window.__perf.textIn.filter((x) => x.t === 'home').reduce((a, b) => a + b.bytes, 0);
    const textBytes = window.__perf.textIn.reduce((a, b) => a + b.bytes, 0);
    return {
      frameCount: f.length,
      medFrameKB: Math.round((med / 1024) * 10) / 10,
      avgFrameKB: Math.round((avg / 1024) * 10) / 10,
      maxFrameKB: Math.round((max / 1024) * 10) / 10,
      homeKB: Math.round((homeBytes / 1024) * 10) / 10,
      textKB: Math.round((textBytes / 1024) * 10) / 10,
      chip: document.getElementById('chip')?.textContent || '',
      closes: window.__perf.closes,
    };
  });

  await ctx.close();
  return {
    name,
    firstPaintedMs,
    mobilePaintedMs,
    afterLoadDownKB,
    tapToDomMs,
    tapToFrameMs,
    scrollY,
    scrollFrames,
    scrollDownKB,
    settleFrameKB,
    totalDownKB: Math.round(proxy.stats.downBytes / 1024),
    ...p,
  };
}

// ---- Resilience tests (only when not --bench-only) ----
async function runResilienceTests() {
  let pass = 0, failed = 0;
  const check = async (name, fn) => {
    try { await fn(); pass++; console.log(`  ok   ${name}`); }
    catch (e) { failed++; console.log(`  FAIL ${name}\n       ${e.message}`); }
  };

  console.log('\nresilience: bad internet recovery');

  // 1. Token refresh transient failure must retry and NOT drop the socket with 4401
  await check('token refresh retries on 503 and keeps socket alive', async () => {
    Object.assign(proxy.cfg, { downBps: 500_000, upBps: 200_000, rttMs: 250, blackhole: false });
    siteOpts.tokenTtl = 90;
    siteOpts.failNextTokenRefresh = 1;
    siteOpts.refreshCalls = 0;

    const ctx = await phoneBrowser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
    const page = await ctx.newPage();
    await page.addInitScript(() => {
      window.__closes = [];
      const OrigWS = window.WebSocket;
      window.WebSocket = function(url, protocols) {
        const ws = new OrigWS(url, protocols);
        window.__ws = ws;
        ws.addEventListener('close', (e) => window.__closes.push(e.code));
        return ws;
      };
      window.WebSocket.prototype = OrigWS.prototype;
      window.WebSocket.OPEN = OrigWS.OPEN;
    });
    await page.goto(`${SITE_URL}/live.html?device=${DEVICE}&profile=default`, { waitUntil: 'domcontentloaded' });
    await until(() => page.evaluate(() => document.getElementById('cover').hidden), 12000, 'live open');
    // Trigger refresh directly via visibilitychange after spoofing lastAuthAt or waiting? We expose a hook or check refresh retry
    // Wait: test via window.__triggerRefresh if present, else fail clearly
    const hasRetry = await page.evaluate(async () => {
      if (typeof window.__surfRefreshNow !== 'function') return false;
      await window.__surfRefreshNow();
      return true;
    });
    if (!hasRetry) { await ctx.close(); throw new Error('missing refresh retry mechanism'); }
    await until(() => siteOpts.refreshCalls >= 2, 12000, 'second refresh attempt after 503');
    const closes = await page.evaluate(() => window.__closes);
    await ctx.close();
    if (closes.length > 0) throw new Error(`socket closed unexpectedly: ${closes}`);
  });

  // 2. Silent blackhole / half-open socket detection + auto-reconnect keeping last frame visible
  await check('silent blackhole drop is detected by heartbeat and reconnects without wiping canvas', async () => {
    Object.assign(proxy.cfg, { downBps: 500_000, upBps: 200_000, rttMs: 200, blackhole: false });
    siteOpts.failNextTokenRefresh = 0;
    const ctx = await phoneBrowser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
    const page = await ctx.newPage();
    await page.addInitScript(() => {
      window.__wsCount = 0;
      const OrigWS = window.WebSocket;
      window.WebSocket = function(url, protocols) {
        window.__wsCount++;
        return new OrigWS(url, protocols);
      };
      window.WebSocket.prototype = OrigWS.prototype;
      window.WebSocket.OPEN = OrigWS.OPEN;
    });
    await page.goto(`${SITE_URL}/live.html?device=${DEVICE}&profile=default`, { waitUntil: 'domcontentloaded' });
    await until(() => page.evaluate(() => document.getElementById('cover').hidden && document.getElementById('screen').width > 0), 12000, 'initial frame');

    // Simulate dead cellular NAT: blackhole packets silently (no TCP FIN!)
    proxy.cfg.blackhole = true;
    await sleep(1500);
    // Re-enable network after 1.5s? Wait: blackhole must stay long enough for ping timeout to detect it, then heal
    await until(() => page.evaluate(() => window.__wsCount >= 2 || document.getElementById('chip').textContent !== 'live'), 26000, 'dead socket detected by ping/pong');
    // Check that canvas stayed visible (not covered by opaque full-screen cover) while reconnecting
    const coverHiddenDuringReconnect = await page.evaluate(() => document.getElementById('cover').hidden);
    proxy.cfg.blackhole = false;
    proxy.dropAllSockets();
    await until(() => page.evaluate(() => window.__wsCount >= 2 && document.getElementById('chip').textContent.startsWith('live')), 15000, 'reconnected');
    await ctx.close();
    if (!coverHiddenDuringReconnect) throw new Error('full-screen cover hid last frame during transient reconnect');
  });

  // 3. Home payload does not block non-blank tabs; blank tab loads home without blocking taps
  await check('non-blank tab skips 400 KB home payload on connect', async () => {
    const r = await runScenario('check-no-home', { downBps: 250_000, upBps: 100_000, rttMs: 350 }, { testScroll: false, testTap: false });
    if (r.homeKB > 5) throw new Error(`sent ${r.homeKB} KB of home data on non-blank tab`);
  });

  return { pass, failed };
}

// ---- Run benchmarks ----
console.log('remote perf benchmark (390x844 mobile Chrome, rich feed fixture)');
const profiles = [
  ['bad-3g (250kbps / 350ms RTT, auto)', { downBps: 250_000, upBps: 100_000, rttMs: 350 }, {}],
  ['bad-3g (250kbps / 350ms RTT, saver)', { downBps: 250_000, upBps: 100_000, rttMs: 350 }, { mode: 'saver' }],
  ['slow-mobile (500kbps / 200ms RTT, auto)', { downBps: 500_000, upBps: 200_000, rttMs: 200 }, {}],
  ['good-wifi (10Mbps / 30ms RTT, auto)', { downBps: 10_000_000, upBps: 5_000_000, rttMs: 30 }, {}],
];

const results = [];
for (const [label, netCfg, opts] of profiles) {
  const r = await runScenario(label, netCfg, opts);
  results.push(r);
  console.log(`\n  [${label}]`);
  console.log(`    TTFF (first/mobile): ${r.firstPaintedMs} ms / ${r.mobilePaintedMs} ms`);
  console.log(`    Init wire down:      ${r.afterLoadDownKB} KB  (home JSON: ${r.homeKB} KB)`);
  console.log(`    Frame size med/avg:  ${r.medFrameKB} KB / ${r.avgFrameKB} KB  (max ${r.maxFrameKB} KB, n=${r.frameCount})`);
  console.log(`    Tap DOM / visual:    ${r.tapToDomMs} ms / ${r.tapToFrameMs} ms`);
  console.log(`    Scroll:              y=${r.scrollY}px, ${r.scrollFrames} frames, ${r.scrollDownKB} KB (last ${r.settleFrameKB} KB)`);
  console.log(`    Total wire down:     ${r.totalDownKB} KB  chip="${r.chip}"`);
}

let exitCode = 0;
if (ASSERT_MODE) {
  const bad = results[0];
  const saver = results[1];
  const slow = results[2];
  const wifi = results[3];
  const errs = [];
  if (bad.mobilePaintedMs > 2600) errs.push(`bad-3g auto mobilePaintedMs=${bad.mobilePaintedMs} > 2600`);
  if (bad.homeKB > 5) errs.push(`bad-3g homeKB=${bad.homeKB} > 5`);
  if (bad.medFrameKB > 30) errs.push(`bad-3g auto medFrameKB=${bad.medFrameKB} > 30`);
  if (bad.tapToDomMs > 1000) errs.push(`bad-3g tapToDomMs=${bad.tapToDomMs} > 1000`);
  if (bad.scrollY < 100) errs.push(`bad-3g scrollY=${bad.scrollY} < 100`);
  if (bad.scrollFrames < 2) errs.push(`bad-3g auto scrollFrames=${bad.scrollFrames} < 2`);
  if (saver.mobilePaintedMs > 1800) errs.push(`bad-3g saver mobilePaintedMs=${saver.mobilePaintedMs} > 1800`);
  if (saver.medFrameKB > 24) errs.push(`bad-3g saver medFrameKB=${saver.medFrameKB} > 24`);
  if (slow.scrollFrames < 3) errs.push(`slow-mobile scrollFrames=${slow.scrollFrames} < 3`);
  if (wifi.mobilePaintedMs > 600) errs.push(`good-wifi mobilePaintedMs=${wifi.mobilePaintedMs} > 600`);
  if (errs.length) {
    console.log('\nPERF ASSERTIONS FAILED:\n  ' + errs.join('\n  '));
    exitCode = 1;
  } else {
    console.log('\nPERF ASSERTIONS PASSED');
  }
}

if (!BENCH_ONLY) {
  const res = await runResilienceTests();
  console.log(`\nresilience: ${res.pass} passed, ${res.failed} failed`);
  if (res.failed > 0) exitCode = 1;
}

await phoneBrowser.close();
proxy.close();
await conn.stop();
await run1('stop').catch(() => {});
siteServer.close();
targetServer.close();
try { fs.rmSync(HOME, { recursive: true, force: true }); } catch {}
process.exit(exitCode);
