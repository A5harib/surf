#!/usr/bin/env node
// Repeatable performance benchmark for surf (startup, page load, RAM/tab, total RAM, idle CPU, busy CPU).
// Always runs in an isolated temporary SURF_HOME and never touches any real user profile.
//
// Usage:
//   node test/lean/bench.js [--label baseline] [--out test/lean/baseline.json] [--runs 3] [--tabs 8] [--idle-ms 5000]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startFixtureCluster } from './fixtures.js';
import { sampleProcs, cpuDelta } from './metrics.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const NODE_CLI = path.join(ROOT, 'bin', 'surf.js');
const RUST_CLI = path.join(ROOT, 'bin', process.platform === 'win32' ? 'surf.exe' : 'surf');
const HAS_RUST = fs.existsSync(RUST_CLI);

const argv = process.argv.slice(2);
const opt = (name, dflt) => {
  const i = argv.indexOf('--' + name);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : dflt;
};
const LABEL = opt('label', 'run');
const OUT = opt('out', '');
const COLD_RUNS = Number(opt('runs', 3));
const WARM_RUNS = Number(opt('warm-runs', 5));
const TAB_COUNT = Math.max(2, Number(opt('tabs', 8)));
const IDLE_MS = Number(opt('idle-ms', 5000));
const USE_RUST = argv.includes('--rust') && HAS_RUST;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const median = (a) => {
  const s = [...a].sort((x, y) => x - y);
  if (!s.length) return NaN;
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : Math.round(((s[m - 1] + s[m]) / 2) * 10) / 10;
};
const r1 = (n) => (Number.isFinite(n) ? Math.round(n * 10) / 10 : null);
const r2 = (n) => (Number.isFinite(n) ? Math.round(n * 100) / 100 : null);

function readJSON(f) {
  try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; }
}

function execCli(home, args, { rust = false, extraEnv = {}, timeoutMs = 60000 } = {}) {
  const file = rust && HAS_RUST ? RUST_CLI : process.execPath;
  const pre = rust && HAS_RUST ? [] : [NODE_CLI];
  const env = {
    ...process.env,
    SURF_HOME: home,
    SURF_DAEMON: path.join(ROOT, 'src', 'daemon.js'),
    SURF_SESSION: '',
    SURF_PROFILE: '',
    SURF_IDLE_MINUTES: '0',
    ...extraEnv,
  };
  return new Promise((resolve) => {
    const t0 = performance.now();
    let out = '', err = '', done = false;
    const fin = (code, ms) => {
      if (done) return;
      done = true;
      clearTimeout(to);
      setTimeout(() => resolve({ code, ms: Math.round(ms * 10) / 10, out: out.trim(), err: err.trim() }), 15);
    };
    const p = spawn(file, [...pre, ...args], { env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const to = setTimeout(() => { try { p.kill(); } catch {} fin(-2, performance.now() - t0); }, timeoutMs);
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { err += d; });
    p.on('error', (e) => { err += String(e); fin(-1, performance.now() - t0); });
    p.on('exit', (code) => fin(code, performance.now() - t0));
  });
}

function killHome(home) {
  const st = readJSON(path.join(home, 'daemon.json'));
  const cs = readJSON(path.join(home, 'chrome.json'));
  for (const pid of [cs?.pid, st?.pid].filter(Boolean)) {
    try {
      if (process.platform === 'win32') execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
      else process.kill(pid, 'SIGKILL');
    } catch {}
  }
}

function stateOf(home) {
  const d = readJSON(path.join(home, 'daemon.json'));
  const c = readJSON(path.join(home, 'chrome.json'));
  return { daemonPid: d?.pid || 0, chromePid: c?.pid || 0, profileDir: path.join(home, 'profile') };
}

function chromeVersion() {
  const e = process.env;
  const c = process.platform === 'win32'
    ? [`${e.PROGRAMFILES}\\Google\\Chrome\\Application\\chrome.exe`, `${e['PROGRAMFILES(X86)']}\\Google\\Chrome\\Application\\chrome.exe`, `${e.LOCALAPPDATA}\\Google\\Chrome\\Application\\chrome.exe`]
    : ['/usr/bin/google-chrome', '/usr/bin/chromium'];
  const hit = c.find((p) => p && fs.existsSync(p));
  if (!hit) return 'unknown';
  try {
    const dirs = fs.readdirSync(path.dirname(hit)).filter((x) => /^\d+\.\d+\.\d+\.\d+$/.test(x)).sort();
    if (dirs.length) return dirs.at(-1);
  } catch {}
  return 'unknown';
}

async function main() {
  const baseTmp = path.join(os.tmpdir(), `surf-lean-bench-${process.pid}-${Date.now()}`);
  fs.mkdirSync(baseTmp, { recursive: true });
  const cluster = await startFixtureCluster(Math.max(TAB_COUNT, 8));
  const origin0 = cluster.origins[0];
  const homes = [];

  const mkHome = (tag) => {
    const h = path.join(baseTmp, tag);
    fs.mkdirSync(h, { recursive: true });
    homes.push(h);
    return h;
  };

  const result = {
    label: LABEL,
    timestamp: new Date().toISOString(),
    machine: {
      cpu: os.cpus()[0].model.trim(),
      threads: os.cpus().length,
      ramGB: r1(os.totalmem() / 1073741824),
      os: `${os.type()} ${os.release()} ${os.arch()}`,
      node: process.version,
      chrome: chromeVersion(),
    },
    config: { coldRuns: COLD_RUNS, warmRuns: WARM_RUNS, tabCount: TAB_COUNT, idleMs: IDLE_MS },
    startup: {},
    pageLoad: {},
    memory: {},
    cpu: {},
  };

  try {
    // ------------------------------------------------------------------
    // 1. Cold startup time (daemon + Chrome launch -> first ready page)
    // ------------------------------------------------------------------
    console.error(`[lean-bench] 1. Cold startup (${COLD_RUNS} runs)...`);
    const coldNode = [];
    const coldRust = [];
    const coldPhases = [];
    for (let i = 0; i < COLD_RUNS; i++) {
      const h = mkHome(`cold-node-${i}`);
      const r = await execCli(h, ['open', `${origin0}/tiny.html`], { rust: false, extraEnv: { SURF_DEBUG: '1' } });
      if (r.code !== 0) throw new Error(`cold-node failed: ${r.err || r.out}`);
      coldNode.push(r.ms);
      // Extract launch phase line from daemon.log
      try {
        const log = fs.readFileSync(path.join(h, 'daemon.log'), 'utf8');
        const m = /^launch\s+(.+)$/m.exec(log);
        if (m) coldPhases.push(m[1].trim());
      } catch {}
      await execCli(h, ['stop'], { rust: false });
      killHome(h);
      await sleep(250);
    }
    if (HAS_RUST) {
      for (let i = 0; i < COLD_RUNS; i++) {
        const h = mkHome(`cold-rust-${i}`);
        const r = await execCli(h, ['open', `${origin0}/tiny.html`], { rust: true });
        if (r.code !== 0) throw new Error(`cold-rust failed: ${r.err || r.out}`);
        coldRust.push(r.ms);
        await execCli(h, ['stop'], { rust: true });
        killHome(h);
        await sleep(250);
      }
    }
    result.startup = {
      coldNodeMs: { median: r1(median(coldNode)), runs: coldNode },
      coldRustMs: HAS_RUST ? { median: r1(median(coldRust)), runs: coldRust } : null,
      launchPhases: coldPhases,
    };

    // Use one dedicated home for warm page loads, memory scaling, idle CPU, and busy CPU.
    const H = mkHome('main');
    const cli = (args) => execCli(H, args, { rust: USE_RUST || HAS_RUST });

    // Boot cleanly on tiny.html
    const boot = await cli(['open', `${origin0}/tiny.html`]);
    if (boot.code !== 0) throw new Error(`main boot failed: ${boot.err || boot.out}`);
    await sleep(800);

    // ------------------------------------------------------------------
    // 2. Warm command latency & page load time on fixed set of pages
    // ------------------------------------------------------------------
    console.error(`[lean-bench] 2. Warm latency & page loads (${WARM_RUNS} runs each)...`);
    const warmUrl = [];
    for (let i = 0; i < WARM_RUNS; i++) {
      const r = await cli(['url']);
      if (r.code === 0) warmUrl.push(r.ms);
    }
    result.startup.warmUrlMs = { median: r1(median(warmUrl)), runs: warmUrl };

    const pages = [
      { id: 'tiny', url: `${origin0}/tiny.html` },
      { id: 'form', url: `${origin0}/form.html` },
      { id: 'heavy', url: `${origin0}/heavy.html` },
      { id: 'app', url: `${origin0}/app.html` },
    ];
    for (const p of pages) {
      const times = [];
      for (let i = 0; i < WARM_RUNS; i++) {
        const r = await cli(['open', `${p.url}?r=${i}`]);
        if (r.code !== 0) throw new Error(`open ${p.id} failed: ${r.err || r.out}`);
        times.push(r.ms);
      }
      result.pageLoad[p.id] = { medianMs: r1(median(times)), runs: times };
    }
    result.pageLoad.suiteTotalMedianMs = r1(
      pages.reduce((acc, p) => acc + result.pageLoad[p.id].medianMs, 0)
    );

    // ------------------------------------------------------------------
    // 3. Idle CPU & RAM (1 tab, tiny page)
    // ------------------------------------------------------------------
    console.error(`[lean-bench] 3. Single-tab RAM & idle CPU (${IDLE_MS}ms)...`);
    await cli(['open', `${origin0}/tiny.html`]);
    await sleep(1000); // settle post-navigation work
    const st1 = stateOf(H);
    const s1a = sampleProcs({ profileDir: st1.profileDir, rootPids: [st1.chromePid], daemonPid: st1.daemonPid });
    const tIdle1 = performance.now();
    await sleep(IDLE_MS);
    const idleWall1 = performance.now() - tIdle1;
    const s1b = sampleProcs({ profileDir: st1.profileDir, rootPids: [st1.chromePid], daemonPid: st1.daemonPid });
    result.memory.singleTabTiny = s1b.summary;
    result.cpu.idle1TabTiny = cpuDelta(s1a, s1b, idleWall1);

    // ------------------------------------------------------------------
    // 4. Busy CPU & wall time (fixed multi-step workload)
    // ------------------------------------------------------------------
    console.error(`[lean-bench] 4. Busy workload CPU...`);
    const stB = stateOf(H);
    const sb0 = sampleProcs({ profileDir: stB.profileDir, rootPids: [stB.chromePid], daemonPid: stB.daemonPid });
    const tBusy = performance.now();
    await cli(['open', `${origin0}/form.html`]);
    await cli(['snap']);
    await cli(['fill', '#name', 'Alice Bench']);
    await cli(['fill', '#email', 'alice@bench.local']);
    await cli(['fill', '#company', 'Surf Labs']);
    await cli(['click', '#bump']);
    await cli(['click', '#bump']);
    await cli(['open', `${origin0}/heavy.html`]);
    await cli(['snap']);
    await cli(['scroll', 'down', '500']);
    await cli(['open', `${origin0}/app.html`]);
    await cli(['snap']);
    await cli(['screenshot', path.join(baseTmp, 'busy.png')]);
    const busyWall = performance.now() - tBusy;
    const sb1 = sampleProcs({ profileDir: stB.profileDir, rootPids: [stB.chromePid], daemonPid: stB.daemonPid });
    result.cpu.busyWorkload = cpuDelta(sb0, sb1, busyWall);

    // ------------------------------------------------------------------
    // 5. Multi-tab RAM scaling (1 -> TAB_COUNT cross-origin app.html tabs)
    //    + Multi-tab idle CPU (background tabs active!)
    // ------------------------------------------------------------------
    console.error(`[lean-bench] 5. Multi-tab RAM (1..${TAB_COUNT} origins) & multi-tab idle CPU (${IDLE_MS}ms)...`);
    await cli(['open', `${cluster.origins[0]}/app.html`]);
    await sleep(1000);
    const tabSeries = [];
    const snapMem = (n) => {
      const st = stateOf(H);
      const sm = sampleProcs({ profileDir: st.profileDir, rootPids: [st.chromePid], daemonPid: st.daemonPid });
      tabSeries.push({ tabs: n, ...sm.summary });
      return sm;
    };
    snapMem(1);

    for (let i = 1; i < TAB_COUNT; i++) {
      const r = await cli(['tab', 'new', `${cluster.origins[i]}/app.html`]);
      if (r.code !== 0) throw new Error(`tab new ${i + 1} failed: ${r.err || r.out}`);
      await sleep(400);
      if (i + 1 === 2 || i + 1 === 4 || i + 1 === TAB_COUNT) {
        await sleep(800);
        snapMem(i + 1);
      }
    }

    // Wait a brief settle window, then measure multi-tab idle CPU over IDLE_MS.
    await sleep(1500);
    const stM = stateOf(H);
    const smA = sampleProcs({ profileDir: stM.profileDir, rootPids: [stM.chromePid], daemonPid: stM.daemonPid });
    const tIdleM = performance.now();
    await sleep(IDLE_MS);
    const idleWallM = performance.now() - tIdleM;
    const smB = sampleProcs({ profileDir: stM.profileDir, rootPids: [stM.chromePid], daemonPid: stM.daemonPid });

    const first = tabSeries[0];
    const last = smB.summary;
    const addedTabs = TAB_COUNT - 1;
    result.memory.multiTabSeries = tabSeries;
    result.memory.multiTabAfterIdle = last;
    result.memory.ramPerTab = {
      chromePwsMB: r2((last.chromePwsMB - first.chromePwsMB) / addedTabs),
      chromePrivMB: r2((last.chromePrivMB - first.chromePrivMB) / addedTabs),
      chromeWsMB: r2((last.chromeWsMB - first.chromeWsMB) / addedTabs),
      totalPwsMB: r2((last.totalPwsMB - first.totalPwsMB) / addedTabs),
      fromTabs: 1,
      toTabs: TAB_COUNT,
    };
    result.cpu.idleMultiTab = cpuDelta(smA, smB, idleWallM);

    // Verify tabs are still functional after idle (switch back to tab 1 and read title/URL)
    const sw = await cli(['tab', '1']);
    const t1Title = await cli(['title']);
    result.memory.tab1SwitchBackOk = sw.code === 0 && /App Origin 1/.test(t1Title.out);

    await cli(['stop']);
  } finally {
    for (const h of homes) killHome(h);
    await cluster.close();
    await sleep(300);
    try { fs.rmSync(baseTmp, { recursive: true, force: true }); } catch {}
  }

  const json = JSON.stringify(result, null, 2);
  if (OUT) {
    fs.mkdirSync(path.dirname(path.resolve(OUT)), { recursive: true });
    fs.writeFileSync(OUT, json + '\n');
  }
  process.stdout.write(json + '\n');
}

main().catch((e) => { console.error(e); process.exitCode = 1; });
