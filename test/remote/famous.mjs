// Real-world famous-pages benchmark for remote surf on a live profile (default: a5harib).
// Opens Gemini, Wikipedia, YouTube, Facebook, and Instagram in a dedicated agent tab on the
// target profile, streams each through a realistic 250 kbps / 350 ms RTT bad-3G TCP proxy to
// a real 390x844 mobile Chrome running site/public/live.html + live.js, measures load/scroll/
// frame-size/bandwidth/tier metrics, and saves screenshots so readability can be inspected.
//
// Usage:
//   node test/remote/famous.mjs [--profile a5harib] [--net bad3g|slow4g|both]
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { WebSocketServer, WebSocket } from 'ws';
import { chromium } from 'playwright-core';
import { findChrome } from '../../src/browser.js';
import * as client from '../../src/client.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const PUBLIC_DIR = path.join(ROOT, 'site', 'public');
const argVal = (flag, def) => { const i = process.argv.indexOf(flag); return i > 0 ? process.argv[i + 1] : def; };
const PROFILE = argVal('--profile', 'a5harib');
const NET_ARG = argVal('--net', 'bad3g');
const SHOTS_DIR = argVal('--shots', path.join(os.tmpdir(), 'surf-famous-shots'));
const AGENT = 'perf-famous';

fs.mkdirSync(SHOTS_DIR, { recursive: true });

const SITES = [
  { name: 'Gemini',    url: 'https://gemini.google.com/app' },
  { name: 'Wikipedia', url: 'https://en.wikipedia.org/wiki/Internet' },
  { name: 'YouTube',   url: 'https://www.youtube.com/' },
  { name: 'Facebook',  url: 'https://www.facebook.com/' },
  { name: 'Instagram', url: 'https://www.instagram.com/' },
];

const NET_PROFILES = {
  bad3g:  { label: 'bad-3g (250kbps / 350ms RTT)',  downBps: 250_000, upBps: 100_000, rttMs: 350 },
  slow4g: { label: 'slow-mobile (500kbps / 200ms)', downBps: 500_000, upBps: 200_000, rttMs: 200 },
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 20000, what = 'condition') => {
  const t = Date.now();
  for (;;) {
    const v = await Promise.resolve().then(fn).catch(() => null);
    if (v) return v;
    if (Date.now() - t > ms) throw new Error(`timed out waiting for ${what}`);
    await sleep(50);
  }
};

// ---- Realistic TCP bandwidth + RTT throttling proxy ----
function createThrottleProxy(targetPort) {
  const cfg = { downBps: 250_000, upBps: 100_000, rttMs: 350 };
  const stats = { downBytes: 0, upBytes: 0 };
  const sockets = new Set();

  function pipe(src, dst, dir) {
    const queue = [];
    let busy = false, closed = false, availAt = 0;
    const drain = () => {
      if (busy || closed || !queue.length) return;
      busy = true;
      const item = queue.shift();
      const now = Date.now();
      const bps = dir === 'down' ? cfg.downBps : cfg.upBps;
      const serialMs = bps > 0 ? (item.buf.length * 8 * 1000) / bps : 0;
      const startAt = Math.max(now, item.releaseAt, availAt);
      const sendAt = startAt + serialMs;
      availAt = sendAt;
      setTimeout(() => {
        busy = false;
        if (closed) return;
        if (!dst.destroyed) {
          if (dir === 'down') stats.downBytes += item.buf.length;
          else stats.upBytes += item.buf.length;
          dst.write(item.buf);
        }
        drain();
      }, Math.max(0, sendAt - now));
    };
    src.on('data', (chunk) => {
      const seg = 4096;
      const releaseAt = Date.now() + Math.max(0, cfg.rttMs / 2);
      for (let off = 0; off < chunk.length; off += seg) {
        queue.push({ buf: chunk.subarray(off, Math.min(chunk.length, off + seg)), releaseAt });
      }
      drain();
    });
    src.on('end', () => {
      closed = true;
      const fin = () => (queue.length ? setTimeout(fin, 20) : (!dst.destroyed && dst.end()));
      fin();
    });
    src.on('error', () => { closed = true; dst.destroy(); });
  }

  const server = net.createServer((cs) => {
    sockets.add(cs);
    const up = net.connect({ host: '127.0.0.1', port: targetPort });
    sockets.add(up);
    cs.setNoDelay(true); up.setNoDelay(true);
    pipe(up, cs, 'down');
    pipe(cs, up, 'up');
    cs.on('close', () => { sockets.delete(cs); up.destroy(); });
    up.on('close', () => { sockets.delete(up); cs.destroy(); });
  });

  return {
    cfg, stats,
    reset() { stats.downBytes = 0; stats.upBytes = 0; },
    async listen() { await new Promise((r) => server.listen(0, '127.0.0.1', r)); return server.address().port; },
    close() { for (const s of sockets) s.destroy(); server.close(); },
  };
}

// ---- Mini local connector forwarding to the target profile daemon (does NOT touch home/remote.json!) ----
const paths = client.resolve(PROFILE);
const st = await client.ensureDaemon(paths);
const sendCmd = async (cmd, args = [], flags = {}, agent = AGENT) => {
  const res = await client.send(client.readState(paths), [{ cmd, args, flags }], agent);
  return res[0];
};

// Track which tab ID our agent owns so the viewer attaches directly to it!
let currentTabId = null;

const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024, perMessageDeflate: false, handleProtocols: (set) => (set.has('surf.v1') ? 'surf.v1' : false) });
const bridgeServer = http.createServer((req, res) => { res.writeHead(404); res.end(); });
bridgeServer.on('upgrade', (req, socket, head) => {
  try { socket.setNoDelay(true); } catch {}
  const hint = new URL(req.url || '/ws', 'http://x').searchParams;
  wss.handleUpgrade(req, socket, head, (phone) => {
    const q = new URLSearchParams({ who: 'perf@local', scope: 'view' });
    if (currentTabId) q.set('tab', currentTabId);
    for (const k of ['m', 'w', 'h', 'dpr', 'q', 'webp', 'net']) {
      const v = hint.get(k);
      if (v && v.length <= 24) q.set(k, v);
    }
    const curSt = client.readState(paths);
    const local = new WebSocket(`ws://127.0.0.1:${curSt.port}/remote?${q}`, { headers: { 'x-surf-token': curSt.token }, perMessageDeflate: false });
    const pending = [];
    local.on('open', () => { for (const m of pending.splice(0)) local.send(m); });
    local.on('message', (data, bin) => {
      if (phone.readyState !== 1) return;
      if (bin && phone.bufferedAmount > 256 * 1024) {
        if (local.readyState === 1) local.send('{"t":"dropped"}');
        return;
      }
      phone.send(data, { binary: bin });
    });
    local.on('close', () => { if (phone.readyState === 1) phone.close(1012, 'closed'); });
    local.on('error', () => {});
    phone.on('message', (data, bin) => {
      if (bin) return;
      const s = String(data);
      let d; try { d = JSON.parse(s); } catch { return; }
      if (d?.t === 'auth') return;
      if (local.readyState === 1) local.send(s); else if (local.readyState === 0) pending.push(s);
    });
    phone.on('close', () => { try { local.close(); } catch {} });
    phone.on('error', () => {});
  });
});
await new Promise((r) => bridgeServer.listen(0, '127.0.0.1', r));
const proxy = createThrottleProxy(bridgeServer.address().port);
const proxyPort = await proxy.listen();

// ---- Local static server for real site/public/* + fake /v1/live/token ----
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.webmanifest': 'application/manifest+json' };
const siteServer = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://127.0.0.1');
  if (u.pathname === '/v1/live/token') {
    await sleep(Math.round(proxy.cfg.rttMs / 2));
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ url: `http://127.0.0.1:${proxyPort}`, token: crypto.randomBytes(16).toString('base64url'), ttl: 90, device: PROFILE, takeover: null }));
  }
  const rel = u.pathname === '/' ? '/index.html' : u.pathname;
  const full = path.join(PUBLIC_DIR, path.normalize(rel).replace(/^(\.\.[/\\])+/, ''));
  if (!fs.existsSync(full) || fs.statSync(full).isDirectory()) { res.writeHead(404); return res.end('not found'); }
  res.writeHead(200, { 'content-type': MIME[path.extname(full)] || 'application/octet-stream', 'cache-control': 'no-cache' });
  fs.createReadStream(full).pipe(res);
});
await new Promise((r) => siteServer.listen(0, '127.0.0.1', r));
const SITE_URL = `http://127.0.0.1:${siteServer.address().port}`;

// Query daemon /remote/state to get the stable tabId for our agent's tab
async function getAgentTabId() {
  const curSt = client.readState(paths);
  const r = await fetch(`http://127.0.0.1:${curSt.port}/remote/state`, { headers: { 'x-surf-token': curSt.token } });
  const j = await r.json();
  return j.tabs?.find((t) => t.agent === AGENT)?.id || null;
}

const phoneBrowser = await chromium.launch({ executablePath: findChrome(), headless: true });

async function testSite(site, netKey) {
  const netCfg = NET_PROFILES[netKey];
  Object.assign(proxy.cfg, netCfg);

  // Open the site in our dedicated agent tab on a5harib and let the real site load first.
  const opened = await sendCmd('open', [site.url]);
  if (!opened.ok) return { site: site.name, net: netKey, error: `open failed: ${opened.error}` };
  await sleep(1800); // let SPA feeds/thumbnails render in Chrome before measuring remote surf streaming
  currentTabId = await getAgentTabId();
  if (!currentTabId) return { site: site.name, net: netKey, error: 'agent tab not found in /remote/state' };

  const actualUrl = (await sendCmd('url')).out || site.url;
  const actualTitle = (await sendCmd('title')).out || '';

  proxy.reset();

  const ctx = await phoneBrowser.newContext({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 3,
    isMobile: true,
    hasTouch: true,
    userAgent: 'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Mobile Safari/537.36',
  });
  const page = await ctx.newPage();

  await page.addInitScript(() => {
    localStorage.setItem('surf.layout', '1');
    localStorage.removeItem('surf.quality');
    const OrigWS = window.WebSocket;
    window.__perf = { t0: performance.now(), frames: [], textIn: [], closes: [] };
    window.WebSocket = function(url, protocols) {
      const ws = new OrigWS(url, protocols);
      ws.addEventListener('close', (e) => window.__perf.closes.push(e.code));
      ws.addEventListener('message', (e) => {
        const at = performance.now() - window.__perf.t0;
        if (typeof e.data === 'string') {
          let t = '?'; try { t = JSON.parse(e.data).t || '?'; } catch {}
          window.__perf.textIn.push({ at, t, bytes: e.data.length });
        } else {
          window.__perf.frames.push({ at, bytes: e.data.size || e.data.byteLength || 0 });
        }
      });
      return ws;
    };
    window.WebSocket.prototype = OrigWS.prototype;
    window.WebSocket.OPEN = OrigWS.OPEN;
  });

  const navStart = Date.now();
  await page.goto(`${SITE_URL}/live.html?device=local&profile=${encodeURIComponent(PROFILE)}`, { waitUntil: 'domcontentloaded' });

  let ttffMs = null;
  await until(async () => {
    const ok = await page.evaluate(() => {
      const c = document.getElementById('screen');
      const w = parseFloat(c.style.width) || 0;
      return c.width > 0 && document.getElementById('cover').hidden && w > 0 && w <= 420;
    });
    if (ok) { ttffMs = Date.now() - navStart; return true; }
    return false;
  }, 20000, `${site.name}: mobile frame painted`);

  const initDownKB = Math.round(proxy.stats.downBytes / 1024);

  // Measure 2 seconds of live viewing (catches auto-playing video/animation floods like YouTube/IG!)
  const idleStartBytes = proxy.stats.downBytes;
  const idleStartFrames = await page.evaluate(() => window.__perf.frames.length);
  await sleep(2000);
  const idleDownKB = Math.round((proxy.stats.downBytes - idleStartBytes) / 1024);
  const idleFrames = (await page.evaluate(() => window.__perf.frames.length)) - idleStartFrames;

  // Measure scrolling (2 realistic mobile touch swipes + 1.2s settle)
  const scrollBeforeY = Number((await sendCmd('eval', ['Math.round(window.scrollY || document.scrollingElement?.scrollTop || 0)'])).out) || 0;
  const scrollStartBytes = proxy.stats.downBytes;
  const scrollStartFrames = await page.evaluate(() => window.__perf.frames.length);
  const cdp = await ctx.newCDPSession(page);
  for (let s = 0; s < 2; s++) {
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: 195, y: 620 }] });
    for (let i = 1; i <= 8; i++) {
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: 195, y: 620 - i * 42 }] });
      await sleep(20);
    }
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await sleep(600);
  }
  await sleep(1400);

  const scrollAfterY = Number((await sendCmd('eval', ['Math.round(window.scrollY || document.scrollingElement?.scrollTop || 0)'])).out) || 0;
  const scrollDownKB = Math.round((proxy.stats.downBytes - scrollStartBytes) / 1024);
  const shotPath = path.join(SHOTS_DIR, `${site.name.toLowerCase()}-${netKey}.png`);
  await page.screenshot({ path: shotPath });

  const metrics = await page.evaluate((scrollStart) => {
    const f = window.__perf.frames;
    const sizes = f.map((x) => x.bytes).sort((a, b) => a - b);
    const med = sizes.length ? sizes[Math.floor(sizes.length / 2)] : 0;
    const avg = sizes.length ? sizes.reduce((a, b) => a + b, 0) / sizes.length : 0;
    const max = sizes.length ? sizes.at(-1) : 0;
    const sf = f.slice(scrollStart);
    const homeKB = Math.round((window.__perf.textIn.filter((x) => x.t === 'home').reduce((a, b) => a + b.bytes, 0) / 1024) * 10) / 10;
    return {
      frameCount: f.length,
      medFrameKB: Math.round((med / 1024) * 10) / 10,
      avgFrameKB: Math.round((avg / 1024) * 10) / 10,
      maxFrameKB: Math.round((max / 1024) * 10) / 10,
      scrollFrames: sf.length,
      lastFrameKB: Math.round(((sf.at(-1)?.bytes || f.at(-1)?.bytes || 0) / 1024) * 10) / 10,
      homeKB,
      chip: document.getElementById('chip')?.textContent || '',
      closes: window.__perf.closes,
    };
  }, scrollStartFrames);

  await ctx.close();
  return {
    site: site.name,
    net: netKey,
    url: actualUrl.slice(0, 60),
    title: actualTitle.slice(0, 40),
    ttffMs,
    initDownKB,
    idleFrames,
    idleDownKB,
    scrollDeltaY: scrollAfterY - scrollBeforeY,
    scrollDownKB,
    totalDownKB: Math.round(proxy.stats.downBytes / 1024),
    shotPath,
    ...metrics,
  };
}

const nets = NET_ARG === 'both' ? ['bad3g', 'slow4g'] : [NET_ARG];
console.log(`famous pages remote surf test (profile=${PROFILE}, shots=${SHOTS_DIR})`);

const all = [];
for (const netKey of nets) {
  console.log(`\n=== ${NET_PROFILES[netKey].label} ===`);
  for (const s of SITES) {
    const r = await testSite(s, netKey);
    all.push(r);
    if (r.error) {
      console.log(`  FAIL ${r.site}: ${r.error}`);
    } else {
      console.log(`  ${r.site.padEnd(10)} TTFF=${String(r.ttffMs).padStart(4)}ms  init=${String(r.initDownKB).padStart(3)}KB  med=${String(r.medFrameKB).padStart(4)}KB (max ${String(r.maxFrameKB).padStart(4)}KB)  idle2s=${r.idleFrames}f/${r.idleDownKB}KB  scroll=${r.scrollFrames}f/${r.scrollDownKB}KB (dy=${r.scrollDeltaY}px)  total=${r.totalDownKB}KB  [${r.chip}]  (${r.title || r.url})`);
    }
  }
}

// Clean up our dedicated agent tab while leaving a5harib's other tabs and Chrome untouched.
await sendCmd('done', [], { keep: true }).catch(() => {});
await phoneBrowser.close();
proxy.close();
bridgeServer.close();
siteServer.close();
console.log(`\nDone. Screenshots saved to ${SHOTS_DIR}`);
process.exit(0);
