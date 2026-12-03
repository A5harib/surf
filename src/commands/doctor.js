// surf doctor: fast diagnostic report with crisp 1-line findings + 1-line fixes (and --json output).
// Checks daemon health & spec/version parity, Chrome binary & lockfile, disk/bundle usage,
// git home/ tracking leaks, shell/env/config/native-client freshness, cooldowns and recent bundles.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { HOME, REPO_HOME } from '../paths.js';
import { findChrome, chromeVersionOf } from '../browser.js';
import { pipePathFor, pipeListening } from '../ipc.js';
import { SPEC_HASH, loadSpec } from '../spec.js';
import { listBundles } from '../bundle.js';

const optional = (f) => import(f).catch(() => ({}));
const ledgerMod = await optional('../ledger.js');
const syncMod = await optional('../sync.js');
const policyMod = await optional('../policy.js');

export const noBrowser = ['doctor'];

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const WIN = process.platform === 'win32';
const PKG_VERSION = (() => {
  try { return JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')).version || '0.0.0'; }
  catch { return '0.0.0'; }
})();

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (e) { return e.code === 'EPERM'; }
}

function readJSON(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch { return null; }
}

function humanBytes(bytes) {
  if (!(bytes > 0)) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(0)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb.toFixed(mb < 10 ? 1 : 0)} MB`;
  return `${(mb / 1024).toFixed(2)} GB`;
}

function fmtMs(ms) {
  const s = Math.max(1, Math.ceil(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.ceil(s / 60);
  if (m < 60) return `${m}m`;
  return `${Math.floor(m / 60)}h${m % 60 ? ` ${m % 60}m` : ''}`;
}

function dirSize(root, maxEntries = 20000) {
  let total = 0;
  let seen = 0;
  const stack = [root];
  while (stack.length && seen < maxEntries) {
    const cur = stack.pop();
    let entries;
    try { entries = fs.readdirSync(cur, { withFileTypes: true }); }
    catch { continue; }
    for (const e of entries) {
      if (++seen > maxEntries) break;
      const p = path.join(cur, e.name);
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) {
        stack.push(p);
      } else if (e.isFile()) {
        try { total += fs.statSync(p).size; } catch {}
      }
    }
  }
  return total;
}

function probeHealth(opts, token, timeoutMs = 1000) {
  const t0 = performance.now();
  return new Promise((resolve) => {
    let settled = false;
    const done = (val) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };
    const headers = { 'x-surf-token': token || '' };
    if (opts.socketPath) headers.host = '127.0.0.1';
    const req = http.request({ ...opts, method: 'GET', path: '/health', headers, agent: false }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const ms = Math.round((performance.now() - t0) * 10) / 10;
        if (res.statusCode !== 200) { done({ ok: false, status: res.statusCode, ms }); return; }
        const body = Buffer.concat(chunks).toString('utf8').trim();
        if (body === 'ok') { done({ ok: true, ms, info: { ok: true } }); return; }
        try {
          const info = JSON.parse(body);
          done({ ok: Boolean(info && info.ok !== false), ms, info });
        } catch {
          done({ ok: false, ms, error: 'invalid /health json' });
        }
      });
      res.on('error', (e) => done({ ok: false, ms: Math.round((performance.now() - t0) * 10) / 10, error: e.code || e.message }));
    });
    req.setTimeout(timeoutMs, () => {
      req.destroy();
      done({ ok: false, ms: timeoutMs, error: 'timeout' });
    });
    req.on('error', (e) => done({ ok: false, ms: Math.round((performance.now() - t0) * 10) / 10, error: e.code || e.message }));
    if (!opts.socketPath) req.setNoDelay(true);
    req.end();
  });
}

function findChromeLock(profileDir) {
  for (const name of ['lockfile', 'SingletonLock']) {
    const p = path.join(profileDir, name);
    try {
      fs.lstatSync(p);
      return p;
    } catch {}
  }
  return null;
}

function checkGitHomeLeak() {
  if (!fs.existsSync(path.join(REPO_ROOT, '.git'))) {
    return { checked: false, trackedHomeFiles: 0 };
  }
  try {
    const out = execFileSync('git', ['-C', REPO_ROOT, 'ls-files', '--', 'home/'], {
      encoding: 'utf8',
      timeout: 2000,
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    });
    const files = out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    return { checked: true, trackedHomeFiles: files.length };
  } catch {
    return { checked: false, trackedHomeFiles: 0 };
  }
}

function newestMtime(paths) {
  let max = 0;
  let newestFile = null;
  for (const p of paths) {
    try {
      const st = fs.statSync(p);
      if (st.mtimeMs > max) { max = st.mtimeMs; newestFile = p; }
    } catch {}
  }
  return { mtimeMs: max, file: newestFile };
}

function checkNativeClient() {
  const exe = path.join(REPO_ROOT, 'bin', WIN ? 'surf.exe' : 'surf');
  const mainRs = path.join(REPO_ROOT, 'client', 'src', 'main.rs');
  const clientSrcDir = path.join(REPO_ROOT, 'client', 'src');
  const hasExe = fs.existsSync(exe);
  const hasSrc = fs.existsSync(mainRs);
  if (!hasExe) {
    return { exists: false, path: exe, hasSource: hasSrc, stale: false };
  }
  let exeMtime = 0;
  try { exeMtime = fs.statSync(exe).mtimeMs; } catch {}
  const srcFiles = [];
  if (hasSrc) srcFiles.push(mainRs);
  try {
    for (const f of fs.readdirSync(clientSrcDir)) {
      if (f.endsWith('.rs')) srcFiles.push(path.join(clientSrcDir, f));
    }
  } catch {}
  const newest = newestMtime(srcFiles);
  const stale = newest.mtimeMs > exeMtime + 1000;
  return {
    exists: true,
    path: exe,
    hasSource: hasSrc,
    stale,
    newestSource: newest.file ? path.relative(REPO_ROOT, newest.file) : null,
  };
}

function checkConfigFiles(home) {
  // sync.json status
  let sync = { configured: false, file: null, backend: null, missing: [] };
  if (typeof syncMod.loadConfig === 'function') {
    try {
      const c = syncMod.loadConfig(home);
      sync = {
        configured: Boolean(c?.configured),
        file: c?.file || null,
        backend: c?.backend || null,
        missing: Array.isArray(c?.missing) ? c.missing : [],
      };
    } catch {}
  } else {
    const f = path.join(home, 'sync.json');
    if (fs.existsSync(f)) {
      const j = readJSON(f);
      sync = { configured: Boolean(j && j.backend), file: f, backend: j?.backend || null, missing: [] };
    }
  }

  // profile.json status
  const profileFile = path.join(home, 'profile.json');
  let profile = { exists: fs.existsSync(profileFile), file: profileFile, valid: true, error: null, hasPolicy: false, hasPacing: false };
  if (profile.exists) {
    if (typeof policyMod.loadProfileConfig === 'function') {
      try {
        const cfg = policyMod.loadProfileConfig(home);
        profile.hasPolicy = Boolean(cfg?.policy && Object.keys(cfg.policy).length);
        profile.hasPacing = Boolean(cfg?.pacing && Object.keys(cfg.pacing).length);
      } catch (e) {
        profile.valid = false;
        profile.error = e?.message || String(e);
      }
    } else {
      const raw = readJSON(profileFile);
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        profile.valid = false;
        profile.error = 'invalid JSON object';
      } else {
        profile.hasPolicy = Boolean(raw.policy && Object.keys(raw.policy).length);
        profile.hasPacing = Boolean(raw.pacing && Object.keys(raw.pacing).length);
      }
    }
  }

  return { sync, profile };
}

export async function runDoctor(s = null, { home = HOME, fix = false } = {}) {
  const resolvedHome = path.resolve(home || HOME);
  const statePath = path.join(resolvedHome, 'daemon.json');
  const profileDir = path.join(resolvedHome, 'profile');
  const expectedPipe = pipePathFor(resolvedHome);
  const spec = loadSpec();

  const checks = [];
  let problems = 0;
  const ok = (id, message, details) => checks.push({ id, status: 'ok', message, ...(details ? { details } : {}) });
  const warn = (id, message, fixHint, details) => {
    problems++;
    checks.push({ id, status: 'warn', message, fix: fixHint, ...(details ? { details } : {}) });
  };
  const tip = (id, message, details) => checks.push({ id, status: 'tip', message, ...(details ? { details } : {}) });

  // 1. Daemon status, PID liveness, stale daemon.json, Named Pipe / TCP health, version / spec_hash
  const stateExists = fs.existsSync(statePath);
  const st = stateExists ? readJSON(statePath) : null;
  const daemonInfo = {
    running: false,
    pid: st?.pid ?? null,
    pidAlive: false,
    stale: false,
    pipe: st?.pipe ?? null,
    port: st?.port ?? null,
    pipeHealthy: false,
    tcpHealthy: false,
    healthMs: null,
    version: st?.version ?? null,
    expectedVersion: PKG_VERSION,
    specHash: st?.spec_hash ?? null,
    expectedSpecHash: SPEC_HASH,
  };

  if (!stateExists) {
    const orphanPipe = await pipeListening(expectedPipe, 200);
    if (orphanPipe) {
      warn(
        'daemon',
        `orphan listener on ${expectedPipe} without daemon.json`,
        'end the orphan node daemon.js process, then run surf again',
        daemonInfo,
      );
    } else {
      ok('daemon', `daemon not running (no daemon.json in ${resolvedHome})`, daemonInfo);
    }
  } else if (!st) {
    daemonInfo.stale = true;
    if (fix) {
      try { fs.unlinkSync(statePath); ok('daemon', `removed corrupt daemon.json at ${statePath}`, daemonInfo); }
      catch { warn('daemon', `daemon.json is unreadable (${statePath})`, `delete ${statePath}`, daemonInfo); }
    } else {
      warn('daemon', `daemon.json is unreadable (${statePath})`, `delete ${statePath} or run: surf doctor --fix`, daemonInfo);
    }
  } else {
    daemonInfo.pidAlive = pidAlive(st.pid);
    if (!daemonInfo.pidAlive) {
      daemonInfo.stale = true;
      if (fix) {
        try {
          fs.unlinkSync(statePath);
          ok('daemon', `removed stale daemon.json (dead pid ${st.pid})`, daemonInfo);
        } catch {
          warn('daemon', `stale daemon.json (pid ${st.pid} is dead)`, `delete ${statePath} or run: surf stop --force`, daemonInfo);
        }
      } else {
        warn('daemon', `stale daemon.json (pid ${st.pid} is not running)`, `run: surf doctor --fix  (or delete ${statePath})`, daemonInfo);
      }
    } else {
      const [pipeRes, tcpRes] = await Promise.all([
        st.pipe ? probeHealth({ socketPath: st.pipe }, st.token, 1000) : Promise.resolve(null),
        st.port ? probeHealth({ host: '127.0.0.1', port: st.port }, st.token, 1000) : Promise.resolve(null),
      ]);
      daemonInfo.pipeHealthy = Boolean(pipeRes?.ok);
      daemonInfo.tcpHealthy = Boolean(tcpRes?.ok);
      const best = pipeRes?.ok ? pipeRes : tcpRes?.ok ? tcpRes : null;
      daemonInfo.running = Boolean(best);
      daemonInfo.healthMs = best?.ms ?? null;
      if (best?.info) {
        daemonInfo.version = best.info.version ?? daemonInfo.version;
        daemonInfo.specHash = best.info.spec_hash ?? daemonInfo.specHash;
      }

      if (!best) {
        warn(
          'daemon',
          `daemon pid ${st.pid} is alive but /health failed (pipe: ${pipeRes ? pipeRes.error || 'fail' : 'none'}, tcp: ${tcpRes ? tcpRes.error || 'fail' : 'none'})`,
          'run: surf stop --force',
          daemonInfo,
        );
      } else {
        const transports = [
          daemonInfo.pipeHealthy ? `pipe ok (${pipeRes.ms}ms)` : st.pipe ? 'pipe failed' : 'no pipe',
          daemonInfo.tcpHealthy ? `tcp:${st.port} ok (${tcpRes.ms}ms)` : st.port ? `tcp:${st.port} failed` : 'no tcp',
        ].join(', ');
        ok('daemon', `daemon running pid ${st.pid} (${transports}, v${daemonInfo.version || '?'}, spec ${daemonInfo.specHash || '?'})`, daemonInfo);

        if (daemonInfo.specHash && SPEC_HASH && daemonInfo.specHash !== SPEC_HASH) {
          warn(
            'daemon-spec',
            `daemon spec_hash mismatch (running ${daemonInfo.specHash}, disk ${SPEC_HASH})`,
            'run: surf stop   (next command starts fresh code)',
          );
        }
        if (daemonInfo.version && daemonInfo.version !== PKG_VERSION) {
          warn(
            'daemon-version',
            `daemon version mismatch (running v${daemonInfo.version}, package v${PKG_VERSION})`,
            'run: surf stop   (next command starts fresh code)',
          );
        }
      }
    }
  }

  if (spec.problems.length) {
    warn('spec', `spec/ has ${spec.problems.length} issue(s): ${spec.problems[0]}`, 'run: node test/spec/run.js');
  }

  // 2. Chrome binary detection, version, and profile lockfile check
  let chromePath = null;
  let chromeVersion = null;
  let chromeErr = null;
  try {
    chromePath = findChrome();
    chromeVersion = chromeVersionOf();
  } catch (e) {
    chromeErr = e?.message || String(e);
  }
  const lockfile = findChromeLock(profileDir);
  const browserRunning = Boolean(s?.alive?.() || s?.root?.alive?.() || daemonInfo.running);
  const lockStale = Boolean(lockfile && !browserRunning);
  const chromeInfo = {
    found: Boolean(chromePath),
    path: chromePath,
    version: chromeVersion,
    lockfile,
    lockStale,
  };

  if (!chromePath) {
    warn('chrome', `Chrome not found (${chromeErr || 'missing binary'})`, 'Install Google Chrome or set SURF_CHROME to the binary path', chromeInfo);
  } else {
    ok('chrome', `Chrome ${chromeVersion || 'unknown version'} (${chromePath})`, chromeInfo);
  }

  if (lockStale) {
    warn('chrome-lock', `stale Chrome lockfile found with no running daemon (${lockfile})`, `close any Chrome using ${profileDir} or delete ${lockfile}`);
  } else if (lockfile) {
    ok('chrome-lock', `profile lockfile active (${path.basename(lockfile)})`);
  }

  // 3. Profile disk usage (home size) and bundle count
  const homeBytes = fs.existsSync(resolvedHome) ? dirSize(resolvedHome) : 0;
  const homeHuman = humanBytes(homeBytes);
  const allBundles = listBundles(resolvedHome, 1000);
  const bundleCount = allBundles.length;
  const diskInfo = { homeBytes, homeHuman, bundleCount };

  if (homeBytes > 2 * 1024 * 1024 * 1024) {
    warn('disk', `SURF_HOME is ${homeHuman} (${bundleCount} bundle${bundleCount === 1 ? '' : 's'})`, `stop surf and clear Cache dirs under ${profileDir}`, diskInfo);
  } else {
    ok('disk', `SURF_HOME size ${homeHuman}, ${bundleCount} failure bundle${bundleCount === 1 ? '' : 's'}`, diskInfo);
  }

  // 4. Git tracking leak check
  const gitInfo = checkGitHomeLeak();
  if (gitInfo.checked) {
    if (gitInfo.trackedHomeFiles > 0) {
      warn(
        'git-leak',
        `${gitInfo.trackedHomeFiles} file${gitInfo.trackedHomeFiles === 1 ? '' : 's'} under home/ tracked by git (risk of leaking cookies/logins)`,
        'run: git rm -r --cached home/ && echo "home/" >> .gitignore',
        gitInfo,
      );
    } else {
      ok('git-leak', 'home/ is not tracked by git', gitInfo);
    }
  } else {
    tip('git-leak', 'git leak check skipped (not a git checkout or git unavailable)', gitInfo);
  }

  // 5. Shell & environment diagnostics
  const isDefaultHome = path.resolve(REPO_HOME).toLowerCase() === resolvedHome.toLowerCase();
  const msystem = process.env.MSYSTEM || null;
  const msysNoPathconv = process.env.MSYS_NO_PATHCONV || null;
  const { sync, profile } = checkConfigFiles(resolvedHome);
  const nativeClient = checkNativeClient();
  const envInfo = {
    surfHome: resolvedHome,
    isDefaultHome,
    platform: process.platform,
    msystem,
    msysNoPathconv,
    sync,
    profile,
    nativeClient,
  };

  ok('surf-home', `SURF_HOME: ${resolvedHome}${isDefaultHome ? ' (repo default)' : ' (custom)'}`);

  if (sync.configured) {
    ok('sync', `sync.json configured (backend: ${sync.backend}${sync.file ? `, ${sync.file}` : ''})`, sync);
  } else if (sync.file) {
    warn('sync', `sync.json incomplete (${sync.missing.join('; ') || 'missing settings'})`, 'set missing fields in sync.json or SURF_SYNC_* env vars', sync);
  } else {
    ok('sync', 'sync.json: not configured (local-only profile)', sync);
  }

  if (profile.exists && !profile.valid) {
    warn('profile-json', `profile.json is invalid (${profile.error})`, `fix or remove ${profile.file}`, profile);
  } else if (profile.exists) {
    const parts = [profile.hasPolicy ? 'policy' : null, profile.hasPacing ? 'pacing' : null].filter(Boolean);
    ok('profile-json', `profile.json valid (${parts.length ? parts.join(' + ') : 'metadata only'})`, profile);
  } else {
    ok('profile-json', 'profile.json: none (default policy & built-in pacing)', profile);
  }

  if (nativeClient.exists) {
    if (nativeClient.stale) {
      warn(
        'native-client',
        `bin/${path.basename(nativeClient.path)} is older than ${nativeClient.newestSource || 'client/src/main.rs'}`,
        'rebuild native client: sh scripts/build-client.sh',
        nativeClient,
      );
    } else {
      ok('native-client', `bin/${path.basename(nativeClient.path)} is up to date vs client/src/main.rs`, nativeClient);
    }
  } else if (WIN && nativeClient.hasSource) {
    tip('native-client', 'bin/surf.exe not built (using Node fallback); build with: sh scripts/build-client.sh', nativeClient);
  }

  if (msystem) {
    if (msysNoPathconv) {
      ok('shell', `Git Bash (${msystem}) with MSYS_NO_PATHCONV=${msysNoPathconv}`);
    } else {
      tip('shell', `Git Bash (${msystem}) rewrites /paths; set MSYS_NO_PATHCONV=1 if URLs or paths get mangled`);
    }
  } else if (WIN) {
    tip('shell', 'PowerShell 5.1 strips quotes inside inline JS: use `surf eval --file script.js` or `Get-Content script.js | surf eval -`');
  }

  // 6. Active domain cooldowns and recent failure bundles
  let cooldowns = [];
  try {
    const summary = ledgerMod.ledgerSummary?.({ home: resolvedHome });
    if (Array.isArray(summary?.cooldowns)) {
      cooldowns = summary.cooldowns.map((c) => ({
        domain: c.domain,
        kind: c.kind,
        agent: c.agent || '',
        leftMs: c.leftMs,
        until: c.until,
        ...(c.reason ? { reason: c.reason } : {}),
      }));
    }
  } catch {}

  if (cooldowns.length) {
    const preview = cooldowns.slice(0, 3).map((c) => `${c.domain} (${fmtMs(c.leftMs)} left, ${c.kind})`).join(', ');
    tip('cooldowns', `active domain cooldowns (${cooldowns.length}): ${preview}`, { cooldowns });
  } else {
    ok('cooldowns', 'domain cooldowns: none');
  }

  const recentBundles = allBundles.slice(0, 3).map((b) => ({
    name: b.name,
    ts: b.ts,
    cmd: b.cmd,
    error: b.error,
    url: b.url,
    path: b.path,
  }));

  if (recentBundles.length) {
    tip('bundles', `recent failure bundles (${bundleCount} total, showing ${recentBundles.length}):`, { recentBundles });
  } else {
    ok('bundles', 'recent failure bundles: none');
  }

  return {
    ok: problems === 0,
    problems,
    home: resolvedHome,
    checks,
    daemon: daemonInfo,
    chrome: chromeInfo,
    disk: diskInfo,
    git: gitInfo,
    env: envInfo,
    cooldowns,
    recentBundles,
  };
}

export function formatDoctorReport(report) {
  const lines = [];
  for (const c of report.checks) {
    if (c.status === 'ok') {
      lines.push(`ok    ${c.message}`);
    } else if (c.status === 'warn') {
      lines.push(`FIX   ${c.message}`);
      if (c.fix) lines.push(`      -> ${c.fix}`);
    } else {
      lines.push(`tip   ${c.message}`);
    }
  }
  if (report.recentBundles.length) {
    for (const b of report.recentBundles) {
      const err = b.error ? ` - ${b.error.slice(0, 90)}` : '';
      lines.push(`      ${b.name}  [${b.cmd || 'cmd'}]${err}`);
      lines.push(`        ${b.path}`);
    }
  }
  lines.push('');
  lines.push(report.problems === 0
    ? 'doctor: all checks passed (0 problems)'
    : `doctor: ${report.problems} problem${report.problems === 1 ? '' : 's'} found`);
  return lines.join('\n');
}

export const commands = {
  async doctor(s, _args = [], flags = {}) {
    const report = await runDoctor(s, { home: HOME, fix: Boolean(flags?.fix) });
    if (flags?.json) return report;
    return formatDoctorReport(report);
  },
};
