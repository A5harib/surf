#!/usr/bin/env node
// Hard-floor proof tests for surf on real Google Chrome.
// Empirically measures the irreducible lower bounds of:
//   1. Chrome binary footprint & bare chrome.exe (stock vs stripped vs in-process-gpu vs single-process)
//   2. Node.js runtime + Playwright driver overhead vs raw WebSocket CDP
//   3. Raw HTTP fetch vs bare Chrome CDP page load
//   4. Per-tab RAM & background idle CPU across: stock, consolidated renderer, CDP frozen, and hibernated tabs
//
// Usage: node test/lean/floors.js [--out test/lean/floors.json]
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { findChrome, chromeVersionOf } from '../../src/browser.js';
import { startFixtureCluster } from './fixtures.js';
import { sampleProcs, cpuDelta } from './metrics.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const opt = (name, dflt) => {
  const i = argv.indexOf('--' + name);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : dflt;
};
const OUT = opt('out', path.join(HERE, 'floors.json'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const r1 = (n) => (Number.isFinite(n) ? Math.round(n * 10) / 10 : null);
const r2 = (n) => (Number.isFinite(n) ? Math.round(n * 100) / 100 : null);

const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer();
  s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
  s.on('error', reject);
});

async function waitWs(port, timeoutMs = 15000) {
  const t0 = performance.now();
  while (performance.now() - t0 < timeoutMs) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(500) });
      if (r.ok) {
        const j = await r.json();
        return { ws: j.webSocketDebuggerUrl, ms: r1(performance.now() - t0) };
      }
    } catch {}
    await sleep(10);
  }
  return null;
}

function killPid(pid) {
  if (!pid) return;
  try {
    if (process.platform === 'win32') execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    else process.kill(pid, 'SIGKILL');
  } catch {}
}

class MiniCdp {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    this.listeners = new Map();
    ws.onmessage = (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        else resolve(msg.result);
      } else if (msg.method) {
        for (const fn of this.listeners.get(msg.method) || []) fn(msg.params, msg.sessionId);
      }
    };
  }
  static async connect(url) {
    const ws = new WebSocket(url);
    await new Promise((resolve, reject) => {
      ws.onopen = resolve;
      ws.onerror = () => reject(new Error('CDP websocket error'));
    });
    return new MiniCdp(ws);
  }
  send(method, params = {}, sessionId) {
    return new Promise((resolve, reject) => {
      const id = ++this.id;
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }
  on(method, fn) {
    if (!this.listeners.has(method)) this.listeners.set(method, new Set());
    this.listeners.get(method).add(fn);
    return () => this.listeners.get(method)?.delete(fn);
  }
  close() { try { this.ws.close(); } catch {} }
}

function binaryFootprint(exe) {
  const dir = path.dirname(exe);
  const ver = chromeVersionOf();
  const verDir = ver ? path.join(dir, ver) : dir;
  const files = ['chrome.exe', 'chrome.dll', 'chrome_elf.dll', 'icudtl.dat', 'v8_context_snapshot.bin', 'resources.pak'];
  const sizes = {};
  let totalBytes = 0;
  for (const f of files) {
    const p = fs.existsSync(path.join(verDir, f)) ? path.join(verDir, f) : path.join(dir, f);
    if (fs.existsSync(p)) {
      const b = fs.statSync(p).size;
      sizes[f] = r2(b / 1048576);
      totalBytes += b;
    }
  }
  return { exe, version: ver, filesMB: sizes, totalCoreFilesMB: r2(totalBytes / 1048576) };
}

const STRIPPED_FLAGS = [
  '--no-first-run',
  '--no-default-browser-check',
  '--hide-crash-restore-bubble',
  '--disable-background-mode',
  '--disable-extensions',
  '--disable-background-networking',
  '--disable-component-update',
  '--disable-client-side-phishing-detection',
  '--disable-default-apps',
  '--disable-domain-reliability',
  '--disable-breakpad',
  '--disable-crash-reporter',
  '--disable-sync-preferences',
  '--metrics-recording-only',
  '--no-pings',
  '--disable-renderer-backgrounding',
  '--disable-ipc-flooding-protection',
  '--disable-hang-monitor',
  '--disable-popup-blocking',
  '--disable-prompt-on-repost',
  '--disable-features=Translate,OptimizationHints,OptimizationGuideModelDownloading,MediaRouter,DialMediaRouteProvider,CalculateNativeWinOcclusion,InterestFeedContentSuggestions,SpareRendererForSitePerProcess,BackForwardCache,AcceptCHFrame,HeavyAdIntervention,GlobalMediaControls,ImprovedCookieControls,LazyFrameLoading,DestroyProfileOnBrowserClose,MediaPlaybackRequiresUserGesture,PaintHolding,PreloadMediaEngagementData,AutoExpandDetailsElement',
  '--js-flags=--lite-mode --optimize-for-size',
  '--disk-cache-size=1',
  '--media-cache-size=1',
  '--mute-audio',
  '--hide-scrollbars',
];

async function measureBareChrome(exe, baseTmp, name, extraFlags, { warmUrl = 'about:blank', idleMs = 5000 } = {}) {
  const prof = path.join(baseTmp, `bare-${name}`);
  fs.mkdirSync(prof, { recursive: true });
  const port = await freePort();
  const args = [
    `--user-data-dir=${prof}`,
    `--remote-debugging-port=${port}`,
    '--headless=new',
    '--window-size=1280,800',
    ...extraFlags,
    warmUrl,
  ];
  const t0 = performance.now();
  const proc = spawn(exe, args, { detached: true, stdio: 'ignore', windowsHide: true });
  let exited = false, exitCode = null;
  proc.on('exit', (code) => { exited = true; exitCode = code; });
  proc.unref();

  try {
    const found = await waitWs(port, 12000);
    if (!found || exited) {
      return { name, ok: false, exited, exitCode, error: exited ? `exited with code ${exitCode}` : 'no debug port within 12s' };
    }
    const readyMs = r1(performance.now() - t0);
    // Let Chrome settle initial startup work for 2s
    await sleep(2000);
    if (exited) return { name, ok: false, exited, exitCode, error: `crashed during settle (code ${exitCode})` };

    const sA = sampleProcs({ profileDir: prof, rootPids: [proc.pid] });
    const tIdle = performance.now();
    await sleep(idleMs);
    const idleWall = performance.now() - tIdle;
    const sB = sampleProcs({ profileDir: prof, rootPids: [proc.pid] });
    const idleCpu = cpuDelta(sA, sB, idleWall);

    // Quick stability check via CDP
    let cdpOk = false;
    try {
      const cdp = await MiniCdp.connect(found.ws);
      const t = await cdp.send('Target.getTargets');
      cdpOk = Array.isArray(t.targetInfos) && t.targetInfos.length > 0;
      cdp.close();
    } catch {}

    return {
      name,
      ok: !exited && cdpOk,
      readyMs,
      cdpOk,
      chromeCount: sB.summary.chromeCount,
      pwsMB: sB.summary.chromePwsMB,
      wsMB: sB.summary.chromeWsMB,
      privMB: sB.summary.chromePrivMB,
      idleCpu,
      byRole: sB.summary.byRole,
    };
  } finally {
    killPid(proc.pid);
    await sleep(300);
  }
}

async function measureNodeAndPlaywrightFloor() {
  const runNode = (code) => new Promise((resolve) => {
    const t0 = performance.now();
    const p = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let out = '', err = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { err += d; });
    p.on('close', (code) => resolve({ code, ms: r1(performance.now() - t0), out: out.trim(), err: err.trim() }));
  });

  const bare = await runNode(`
    const m = process.memoryUsage();
    console.log(JSON.stringify({ rssMB: Math.round(m.rss/10485.76)/100, heapMB: Math.round(m.heapUsed/10485.76)/100 }));
  `);
  const withPw = await runNode(`
    const t0 = performance.now();
    await import('rebrowser-playwright-core');
    const importMs = Math.round((performance.now() - t0) * 10) / 10;
    const m = process.memoryUsage();
    console.log(JSON.stringify({ importMs, rssMB: Math.round(m.rss/10485.76)/100, heapMB: Math.round(m.heapUsed/10485.76)/100 }));
  `);
  const withWs = await runNode(`
    const t0 = performance.now();
    await import('ws');
    const importMs = Math.round((performance.now() - t0) * 10) / 10;
    const m = process.memoryUsage();
    console.log(JSON.stringify({ importMs, rssMB: Math.round(m.rss/10485.76)/100, heapMB: Math.round(m.heapUsed/10485.76)/100 }));
  `);

  return {
    bareNode: { startupMs: bare.ms, ...(bare.out ? JSON.parse(bare.out) : {}) },
    nodeWithPlaywright: { totalMs: withPw.ms, ...(withPw.out ? JSON.parse(withPw.out) : {}) },
    nodeWithWs: { totalMs: withWs.ms, ...(withWs.out ? JSON.parse(withWs.out) : {}) },
  };
}

async function measurePageLoadFloor(exe, baseTmp, origin0) {
  // 1. Raw HTTP fetch floor (no browser)
  const urls = {
    tiny: `${origin0}/tiny.html`,
    form: `${origin0}/form.html`,
    heavy: `${origin0}/heavy.html`,
    app: `${origin0}/app.html`,
  };
  const httpFloor = {};
  for (const [k, u] of Object.entries(urls)) {
    const times = [];
    for (let i = 0; i < 5; i++) {
      const t0 = performance.now();
      const r = await fetch(u);
      await r.text();
      times.push(r1(performance.now() - t0));
    }
    times.sort((a, b) => a - b);
    httpFloor[k] = times[2];
  }

  // 2. Bare Chrome CDP Page.navigate -> DOMContentLoaded floor (no surf CLI, no Playwright, no usable() wait)
  const prof = path.join(baseTmp, 'pageload-cdp');
  fs.mkdirSync(prof, { recursive: true });
  const port = await freePort();
  const proc = spawn(exe, [
    `--user-data-dir=${prof}`,
    `--remote-debugging-port=${port}`,
    '--headless=new',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    'about:blank',
  ], { detached: true, stdio: 'ignore', windowsHide: true });
  proc.unref();

  const cdpFloor = {};
  try {
    const found = await waitWs(port, 12000);
    const cdp = await MiniCdp.connect(found.ws);
    const { targetInfos } = await cdp.send('Target.getTargets');
    const pageTarget = targetInfos.find((t) => t.type === 'page');
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId: pageTarget.targetId, flatten: true });
    await cdp.send('Page.enable', {}, sessionId);

    for (const [k, u] of Object.entries(urls)) {
      const times = [];
      for (let i = 0; i < 5; i++) {
        const dcl = new Promise((resolve) => {
          const off = cdp.on('Page.domContentEventFired', (_, sid) => {
            if (sid === sessionId) { off(); resolve(); }
          });
        });
        const t0 = performance.now();
        await cdp.send('Page.navigate', { url: `${u}?n=${i}` }, sessionId);
        await dcl;
        times.push(r1(performance.now() - t0));
      }
      times.sort((a, b) => a - b);
      cdpFloor[k] = times[2];
    }
    cdp.close();
  } finally {
    killPid(proc.pid);
    await sleep(300);
  }

  return { rawHttpMs: httpFloor, bareChromeCdpDclMs: cdpFloor };
}

async function measurePerTabFloor(exe, baseTmp, origins, mode, flags, idleMs = 5000) {
  const prof = path.join(baseTmp, `tabs-${mode}`);
  fs.mkdirSync(prof, { recursive: true });
  const port = await freePort();
  const proc = spawn(exe, [
    `--user-data-dir=${prof}`,
    `--remote-debugging-port=${port}`,
    '--headless=new',
    '--window-size=1280,800',
    ...flags,
    `${origins[0]}/app.html`,
  ], { detached: true, stdio: 'ignore', windowsHide: true });
  proc.unref();

  try {
    const found = await waitWs(port, 12000);
    if (!found) return { mode, ok: false, error: 'no debug port' };
    const cdp = await MiniCdp.connect(found.ws);
    await sleep(1200);
    const mem1 = sampleProcs({ profileDir: prof, rootPids: [proc.pid] }).summary;

    const targetIds = [];
    const sessionIds = [];
    const { targetInfos } = await cdp.send('Target.getTargets');
    const first = targetInfos.find((t) => t.type === 'page');
    if (first) targetIds.push(first.targetId);

    for (let i = 1; i < origins.length; i++) {
      const { targetId } = await cdp.send('Target.createTarget', { url: `${origins[i]}/app.html` });
      targetIds.push(targetId);
      await sleep(350);
    }
    await sleep(1000);

    // Apply mode-specific background tab optimization to tabs 0..N-2 (keep last tab active)
    const bgTargets = targetIds.slice(0, -1);
    let freezeSupported = false;
    if (mode === 'cdp-frozen') {
      for (const tid of bgTargets) {
        try {
          const { sessionId } = await cdp.send('Target.attachToTarget', { targetId: tid, flatten: true });
          sessionIds.push(sessionId);
          await cdp.send('Page.setWebLifecycleState', { state: 'frozen' }, sessionId);
          freezeSupported = true;
          await cdp.send('Memory.forciblyPurgeJavaScriptMemory', {}, sessionId).catch(() => {});
          await cdp.send('HeapProfiler.collectGarbage', {}, sessionId).catch(() => {});
        } catch {}
      }
      await sleep(800);
    } else if (mode === 'hibernated-close') {
      // Simulate daemon-managed tab hibernation: record URLs in daemon metadata and close idle background targets
      // so Chrome holds 0 bytes and 0 timers for them; switching back lazily recreates the tab.
      for (const tid of bgTargets) {
        await cdp.send('Target.closeTarget', { targetId: tid }).catch(() => {});
      }
      await sleep(1000);
    }

    const sA = sampleProcs({ profileDir: prof, rootPids: [proc.pid] });
    const tIdle = performance.now();
    await sleep(idleMs);
    const idleWall = performance.now() - tIdle;
    const sB = sampleProcs({ profileDir: prof, rootPids: [proc.pid] });
    const idleCpu = cpuDelta(sA, sB, idleWall);

    cdp.close();
    const added = origins.length - 1;
    return {
      mode,
      ok: true,
      freezeSupported: mode === 'cdp-frozen' ? freezeSupported : undefined,
      tabs: origins.length,
      mem1TabPwsMB: mem1.chromePwsMB,
      memAllTabsPwsMB: sB.summary.chromePwsMB,
      memAllTabsWsMB: sB.summary.chromeWsMB,
      memAllTabsPrivMB: sB.summary.chromePrivMB,
      chromeCount: sB.summary.chromeCount,
      ramPerAddedTabPwsMB: r2((sB.summary.chromePwsMB - mem1.chromePwsMB) / added),
      idleCpu,
      byRole: sB.summary.byRole,
    };
  } finally {
    killPid(proc.pid);
    await sleep(300);
  }
}

async function main() {
  const exe = findChrome();
  const baseTmp = path.join(os.tmpdir(), `surf-floors-${process.pid}-${Date.now()}`);
  fs.mkdirSync(baseTmp, { recursive: true });
  const cluster = await startFixtureCluster(8);

  const report = {
    timestamp: new Date().toISOString(),
    machine: {
      cpu: os.cpus()[0].model.trim(),
      threads: os.cpus().length,
      ramGB: r1(os.totalmem() / 1073741824),
      os: `${os.type()} ${os.release()} ${os.arch()}`,
      node: process.version,
    },
    binary: binaryFootprint(exe),
    bareChrome: {},
    nodeAndDriver: {},
    pageLoadFloor: {},
    perTabFloor: {},
  };

  try {
    console.error('[floors] 1. Bare Chrome process floor...');
    report.bareChrome.stockHeadless = await measureBareChrome(exe, baseTmp, 'stock', [
      '--no-first-run', '--no-default-browser-check', '--hide-crash-restore-bubble',
      '--disable-background-mode', '--disable-extensions', '--hide-scrollbars', '--mute-audio',
    ]);
    report.bareChrome.strippedHeadless = await measureBareChrome(exe, baseTmp, 'stripped', [
      ...STRIPPED_FLAGS,
      '--disable-gpu', '--disable-software-rasterizer', '--renderer-process-limit=1',
    ]);
    report.bareChrome.inProcessGpu = await measureBareChrome(exe, baseTmp, 'inprocgpu', [
      ...STRIPPED_FLAGS,
      '--in-process-gpu', '--disable-gpu-compositing', '--renderer-process-limit=1',
    ]);
    report.bareChrome.stripped4Proc = await measureBareChrome(exe, baseTmp, 'stripped4proc', [
      ...STRIPPED_FLAGS.filter((f) => f !== '--disable-renderer-backgrounding' && f !== '--disable-sync-preferences' && !f.startsWith('--disable-features=')),
      '--disable-component-extensions-with-background-pages',
      '--enable-features=NetworkServiceInProcess2',
      '--disable-features=SitePerProcess,IsolateOrigins,SpareRendererForSitePerProcess,BackForwardCache,WebUIOmniboxPopup,PreloadTopChromeWebUI,InitialWebUI,TabSearchPreload,WebUIReloadButton,TopChromeWebUI,Translate,OptimizationHints,OptimizationGuideModelDownloading,MediaRouter,DialMediaRouteProvider,InterestFeedContentSuggestions,HeavyAdIntervention,GlobalMediaControls,ImprovedCookieControls,PaintHolding,PreloadMediaEngagementData,CalculateNativeWinOcclusion',
      '--in-process-gpu', '--disable-gpu', '--renderer-process-limit=1', '--disable-site-isolation-trials',
    ]);
    report.bareChrome.extremeSingleProcess = await measureBareChrome(exe, baseTmp, 'singleproc', [
      ...STRIPPED_FLAGS,
      '--disable-gpu', '--single-process', '--no-sandbox',
    ]);

    console.error('[floors] 2. Node.js + Playwright driver floor...');
    report.nodeAndDriver = await measureNodeAndPlaywrightFloor();

    console.error('[floors] 3. Raw HTTP vs bare Chrome CDP page load floor...');
    report.pageLoadFloor = await measurePageLoadFloor(exe, baseTmp, cluster.origins[0]);

    console.error('[floors] 4. Per-tab RAM & background idle CPU floor (8 origins)...');
    report.perTabFloor.stock = await measurePerTabFloor(exe, baseTmp, cluster.origins, 'stock', [
      '--no-first-run', '--no-default-browser-check', '--disable-extensions', '--mute-audio',
    ]);
    report.perTabFloor.consolidatedRenderer = await measurePerTabFloor(exe, baseTmp, cluster.origins, 'consolidated', [
      ...STRIPPED_FLAGS.filter((f) => f !== '--disable-renderer-backgrounding'),
      '--disable-gpu', '--renderer-process-limit=1', '--disable-site-isolation-trials',
      '--disable-features=SitePerProcess,IsolateOrigins,SpareRendererForSitePerProcess,BackForwardCache,Translate,OptimizationHints,MediaRouter',
    ]);
    report.perTabFloor.cdpFrozen = await measurePerTabFloor(exe, baseTmp, cluster.origins, 'cdp-frozen', [
      ...STRIPPED_FLAGS.filter((f) => f !== '--disable-renderer-backgrounding'),
      '--disable-gpu', '--renderer-process-limit=1', '--disable-site-isolation-trials',
      '--disable-features=SitePerProcess,IsolateOrigins,SpareRendererForSitePerProcess,BackForwardCache,Translate,OptimizationHints,MediaRouter',
    ]);
    report.perTabFloor.hibernatedClose = await measurePerTabFloor(exe, baseTmp, cluster.origins, 'hibernated-close', [
      ...STRIPPED_FLAGS.filter((f) => f !== '--disable-renderer-backgrounding'),
      '--disable-gpu', '--renderer-process-limit=1', '--disable-site-isolation-trials',
      '--disable-features=SitePerProcess,IsolateOrigins,SpareRendererForSitePerProcess,BackForwardCache,Translate,OptimizationHints,MediaRouter',
    ]);
  } finally {
    await cluster.close();
    await sleep(300);
    try { fs.rmSync(baseTmp, { recursive: true, force: true }); } catch {}
  }

  const json = JSON.stringify(report, null, 2);
  fs.writeFileSync(OUT, json + '\n');
  process.stdout.write(json + '\n');
}

main().catch((e) => { console.error(e); process.exitCode = 1; });
