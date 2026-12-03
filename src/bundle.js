// Automatic failure bundles for failed browser commands.
// Captures a fast JPEG screenshot, console/network error summary, wall verdict, and compact README
// under <home>/bundles/<YYYYMMDD-HHMMSS>-<cmd>-<rand4>/ so agents can diagnose failures without
// re-running commands. Always finishes within a strict <2.5s budget and auto-prunes beyond 30 bundles.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { HOME } from './paths.js';
import { capture } from './shot.js';
import * as fast from './fastact.js';
import { isoEval } from './iso.js';
import { getRecentErrors, BLOCKERS, LAST_HINT } from './commands/shared.js';

const optional = (f) => import(f).catch(() => ({}));
const eventsMod = await optional('./events.js');
const hintsMod = await optional('./hints.js');
const captchaMod = await optional('./captcha.js');

const DEFAULT_KEEP = 30;
const BUDGET_MS = 2400; // strict <2.5s cap so failed commands still return fast

// Commands that do not operate on a live page; never capture bundles for them.
const NON_BROWSER_CMDS = new Set([
  'status', 'stop', 'done', 'show', 'headed', 'hide', 'headless',
  'dialog', 'ext', 'extension', 'extensions', 'doctor', 'agents', 'kill-agent', 'sync',
]);

// Trivial input/policy/pacing/lifecycle errors that should not spam bundles on disk.
const TRIVIAL_ERR = /^(unknown command\b|missing\b|usage:|bad (agent|profile) (id|name)\b|policy refused\b|policy:|command ".*" blocked by policy|refused:.*(cooling down|pacing limit)|no active agent\b|another command is running\b|a visible Chrome window\b|agent ".*" was killed)/i;
const TRIVIAL_ANY = /\b(unknown command|missing url|policy refused|blocked by policy)\b|refused:.*cooling down/i;

const race = (p, ms) => {
  let t;
  return Promise.race([
    Promise.resolve(p).catch(() => undefined),
    new Promise((r) => { t = setTimeout(r, Math.max(1, ms)); t.unref?.(); }),
  ]).finally(() => clearTimeout(t));
};

const pad2 = (n) => String(n).padStart(2, '0');

function stampForDir(d) {
  return `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}-${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}`;
}

function safeCmd(cmd) {
  const s = String(cmd || 'cmd').toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24);
  return s || 'cmd';
}

function clip(s, n = 160) {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? t.slice(0, n - 1) + '…' : t;
}

function bundlesDir(home = HOME) {
  return path.join(path.resolve(home || HOME), 'bundles');
}

function bundlesDisabled() {
  const v = String(process.env.SURF_BUNDLES ?? '').trim().toLowerCase();
  return v === '0' || v === 'false' || v === 'off' || v === 'no';
}

function isTrivialError(cmd, error) {
  if (NON_BROWSER_CMDS.has(String(cmd || '').toLowerCase())) return true;
  const msg = String(error || '').trim();
  if (!msg) return false;
  return TRIVIAL_ERR.test(msg) || TRIVIAL_ANY.test(msg);
}

function activePage(s) {
  if (!s) return null;
  if (typeof s.url === 'function' && typeof s.isClosed === 'function') {
    return s.isClosed() ? null : s;
  }
  try {
    if (s.current && !s.current.isClosed()) return s.current;
  } catch {}
  try {
    const pages = typeof s.pages === 'function' ? s.pages() : [];
    for (let i = pages.length - 1; i >= 0; i--) {
      if (pages[i] && !pages[i].isClosed()) return pages[i];
    }
  } catch {}
  return null;
}

async function captureJpeg(page, budgetMs) {
  let cdp = null;
  let owned = false;
  try {
    const hooked = await race(fast.hook(page), Math.min(400, budgetMs));
    if (hooked?.c) {
      cdp = hooked.c;
    } else {
      cdp = await race(page.context().newCDPSession(page), Math.min(400, budgetMs));
      owned = Boolean(cdp);
    }
    if (!cdp) return null;
    const res = await race(
      capture(cdp, { format: 'jpeg', quality: 70, fromSurface: true, optimizeForSpeed: true }, 350),
      Math.max(100, budgetMs),
    );
    if (!res?.data) return null;
    return Buffer.from(res.data, 'base64');
  } catch {
    return null;
  } finally {
    if (owned && cdp) cdp.detach().catch(() => {});
  }
}

async function detectWallVerdict(page, agent, budgetMs) {
  try {
    if (typeof hintsMod.wallVerdict === 'function') {
      const v = await race(hintsMod.wallVerdict(page, { agent }), budgetMs);
      if (v !== undefined) return v;
    }
    const blocker = await race(isoEval(page, `(${BLOCKERS})()`), Math.min(400, budgetMs));
    const coolWhy = typeof captchaMod.coolingWhy === 'function' ? captchaMod.coolingWhy(page, agent) : '';
    const lastKey = LAST_HINT.get(page) || '';

    if (blocker && blocker.kind) {
      const captchaKind = typeof captchaMod.kindOf === 'function' ? captchaMod.kindOf(blocker) : null;
      return {
        kind: blocker.kind,
        detail: blocker.detail || '',
        key: blocker.key || blocker.kind,
        ...(captchaKind ? { captchaKind } : {}),
        ...(coolWhy ? { cooling: coolWhy } : {}),
      };
    }
    if (coolWhy) {
      return { kind: 'cooldown', detail: coolWhy, key: 'cooldown' };
    }
    if (lastKey) {
      return { kind: 'recent', detail: lastKey, key: lastKey };
    }
    return null;
  } catch {
    return null;
  }
}

function formatWallLine(w) {
  if (!w) return 'none';
  if (typeof w === 'string') return clip(w, 120);
  const base = w.detail ? `${w.kind} (${w.detail})` : w.kind || 'detected';
  return clip(w.cooling ? `${base}; ${w.cooling}` : base, 140);
}

function formatConsoleLine(list) {
  if (!list.length) return '0 errors';
  const last = list[list.length - 1];
  const loc = last.at ? ` (${last.at})` : '';
  return `${list.length} error${list.length === 1 ? '' : 's'} | latest: ${clip(`${last.type || 'error'}: ${last.text || ''}${loc}`, 120)}`;
}

function formatNetworkLine(list) {
  if (!list.length) return '0 failures';
  const last = list[list.length - 1];
  const st = last.status === 'ERR' ? `ERR ${last.err || ''}`.trim() : String(last.status);
  return `${list.length} failure${list.length === 1 ? '' : 's'} | latest: ${clip(`${st} ${last.m || ''} ${last.url || ''}`, 120)}`;
}

function buildReadme(summary, shotPath) {
  const argsText = summary.args.length ? ' ' + summary.args.join(' ') : '';
  const agentTag = summary.agent ? ` (agent: ${summary.agent})` : '';
  const lines = [
    'Surf Failure Bundle',
    `Time:    ${summary.ts}`,
    `Command: ${clip(`${summary.cmd}${argsText}${agentTag}`, 140)}`,
    `Error:   ${clip(summary.error, 160)}`,
    `URL:     ${clip(summary.url || '(none)', 160)}`,
    `Title:   ${clip(summary.title || '(untitled)', 140)}`,
    `Wall:    ${formatWallLine(summary.wallVerdict)}`,
    `Console: ${formatConsoleLine(summary.consoleErrors)}`,
    `Network: ${formatNetworkLine(summary.networkFailures)}`,
    `Shot:    ${shotPath || '(unavailable)'}`,
  ];
  return lines.join('\n') + '\n';
}

function readBundleEntry(dirPath, name) {
  const summaryPath = path.join(dirPath, 'summary.json');
  const shotPath = path.join(dirPath, 'shot.jpg');
  const readmePath = path.join(dirPath, 'README.txt');
  let st = null;
  try { st = fs.statSync(dirPath); } catch { return null; }
  let sum = null;
  try { sum = JSON.parse(fs.readFileSync(summaryPath, 'utf8')); } catch {}
  const tsMs = sum?.ts ? Date.parse(sum.ts) : NaN;
  const sortKey = Number.isFinite(tsMs) ? tsMs : st.mtimeMs;
  return {
    name,
    path: dirPath,
    ts: sum?.ts || new Date(st.mtimeMs).toISOString(),
    sortKey,
    cmd: sum?.cmd || '',
    args: Array.isArray(sum?.args) ? sum.args : [],
    error: sum?.error || '',
    agent: sum?.agent || '',
    url: sum?.url || '',
    title: sum?.title || '',
    wallVerdict: sum?.wallVerdict ?? null,
    consoleErrors: Array.isArray(sum?.consoleErrors) ? sum.consoleErrors.length : 0,
    networkFailures: Array.isArray(sum?.networkFailures) ? sum.networkFailures.length : 0,
    hasShot: fs.existsSync(shotPath),
    summaryPath: fs.existsSync(summaryPath) ? summaryPath : null,
    shotPath: fs.existsSync(shotPath) ? shotPath : null,
    readmePath: fs.existsSync(readmePath) ? readmePath : null,
  };
}

function readAllBundleDirs(home = HOME) {
  const root = bundlesDir(home);
  let entries;
  try { entries = fs.readdirSync(root, { withFileTypes: true }); }
  catch { return []; }
  const list = [];
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const item = readBundleEntry(path.join(root, e.name), e.name);
    if (item) list.push(item);
  }
  // Newest first: sort by timestamp desc, then name desc as deterministic tiebreaker.
  list.sort((a, b) => (b.sortKey - a.sortKey) || b.name.localeCompare(a.name));
  return list;
}

// List up to `n` most recent failure bundles (newest first).
export function listBundles(home = HOME, n = 10) {
  const limit = Math.max(0, Number(n) || 0);
  if (!limit) return [];
  return readAllBundleDirs(home).slice(0, limit).map(({ sortKey, ...rest }) => rest);
}

// Remove oldest bundle directories when count exceeds `keep`. Returns number removed.
export function pruneBundles(home = HOME, keep = DEFAULT_KEEP) {
  const cap = Math.max(0, Number(keep) || 0);
  const all = readAllBundleDirs(home);
  if (all.length <= cap) return 0;
  const stale = all.slice(cap);
  let removed = 0;
  for (const b of stale) {
    try {
      fs.rmSync(b.path, { recursive: true, force: true });
      removed++;
    } catch {}
  }
  return removed;
}

// Capture an automatic failure bundle for a failed command.
// Called by src/daemon.js as: writeBundle(s, { cmd, args, error, home }) -> string | null
export async function writeBundle(s, { cmd = '', args = [], error = '', home = HOME } = {}) {
  try {
    if (bundlesDisabled()) return null;
    if (isTrivialError(cmd, error)) return null;

    const page = activePage(s);
    if (!page) return null;

    const deadline = Date.now() + BUDGET_MS;
    const left = () => Math.max(50, deadline - Date.now());
    const agent = typeof s?.agent === 'string' ? s.agent : '';
    const errStr = String(error || '');

    let url = '';
    try { url = page.url() || ''; } catch {}

    // Run screenshot, title, console/network errors, and wall verdict in parallel under the strict budget.
    const [shotBuf, title, recentErrs, wallVerdict] = await Promise.all([
      captureJpeg(page, Math.min(1800, left())),
      race(page.title(), Math.min(400, left())).then((t) => (typeof t === 'string' ? t : '')),
      race(getRecentErrors(page, 20, { pull: true }), Math.min(900, left())),
      detectWallVerdict(page, agent, Math.min(500, left())),
    ]);

    const now = new Date();
    const root = bundlesDir(home);
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });

    const rand4 = crypto.randomBytes(2).toString('hex');
    const dirName = `${stampForDir(now)}-${safeCmd(cmd)}-${rand4}`;
    const bundleDir = path.join(root, dirName);
    fs.mkdirSync(bundleDir, { recursive: true, mode: 0o700 });

    const shotFile = path.join(bundleDir, 'shot.jpg');
    let shotWritten = false;
    if (shotBuf && shotBuf.length > 0) {
      try {
        fs.writeFileSync(shotFile, shotBuf);
        shotWritten = true;
      } catch {}
    }

    const consoleErrors = Array.isArray(recentErrs?.console) ? recentErrs.console : [];
    const networkFailures = Array.isArray(recentErrs?.network) ? recentErrs.network : [];

    const summary = {
      ts: now.toISOString(),
      cmd: String(cmd || ''),
      args: Array.isArray(args) ? args.map(String) : [],
      error: errStr,
      agent,
      url,
      title,
      wallVerdict,
      consoleErrors,
      networkFailures,
    };

    fs.writeFileSync(path.join(bundleDir, 'summary.json'), JSON.stringify(summary, null, 2) + '\n', { mode: 0o600 });
    fs.writeFileSync(path.join(bundleDir, 'README.txt'), buildReadme(summary, shotWritten ? shotFile : null), { mode: 0o600 });

    pruneBundles(home, DEFAULT_KEEP);

    eventsMod.emit?.('failure-bundle', {
      path: bundleDir,
      cmd: summary.cmd,
      agent: summary.agent,
      url: summary.url,
      error: summary.error,
      consoleErrors: consoleErrors.length,
      networkFailures: networkFailures.length,
      wallVerdict: summary.wallVerdict,
    });

    return bundleDir;
  } catch {
    return null;
  }
}
