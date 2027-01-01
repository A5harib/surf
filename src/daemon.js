// Long-lived process that owns the browser. Clients POST commands over TCP or local IPC
// (Named Pipe / Unix Domain Socket), and we run them against the shared Chrome with hard
// per-command deadlines, SSE observability, crash self-healing, and optional policy/sync/bundle hooks.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { HOME, STATE, LOCK } from './paths.js';
import { Session, PERSON_MSG } from './browser.js';
import { Agents, AGENT_RE } from './multi.js';
import { SPEC_HASH } from './spec.js';
import { pipePathFor, cleanupStaleSocket, removeSocket, isLocalIpc } from './ipc.js';
import { emit, handleEvents, closeAll as closeAllEvents } from './events.js';
import { scrubRedactedSecrets } from './onepassword.js';

const stamp = () => `[${new Date().toISOString()}]`;
const alive = (pid) => { if (!pid) return false; try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const readJSON = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const race = (p, ms) => {
  let t;
  return Promise.race([Promise.resolve(p).catch(() => undefined), new Promise((r) => { t = setTimeout(r, ms); })]).finally(() => clearTimeout(t));
};

const pkgVersion = (() => {
  try { return JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version || '0.0.0'; }
  catch { return '0.0.0'; }
})();

function profileNameFromHome(home) {
  const norm = path.resolve(home);
  const parent = path.basename(path.dirname(norm));
  if (parent === 'profiles' || parent === 'sessions') return path.basename(norm);
  return 'default';
}
const PROFILE_NAME = profileNameFromHome(HOME);

// ---- one daemon per home ----------------------------------------------------
// Two clients can start at once and both spawn us. The lock file is created with 'wx' (atomic),
// so exactly one wins; the loser exits quietly and its client keeps polling daemon.json.
function acquireLock() {
  fs.mkdirSync(HOME, { recursive: true, mode: 0o700 });
  for (let i = 0; i < 6; i++) {
    try {
      const fd = fs.openSync(LOCK, 'wx', 0o600);
      fs.writeSync(fd, String(process.pid));
      fs.closeSync(fd);
      return true;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
    }
    let txt, age;
    try { txt = fs.readFileSync(LOCK, 'utf8'); age = Date.now() - fs.statSync(LOCK).mtimeMs; } catch { continue; } // vanished: retry
    const pid = Number(txt);
    // Holder is alive and either still booting (young lock) or has published a daemon.json under its pid: respect it.
    // An old lock whose pid is alive but has no matching daemon.json is a recycled pid, not a daemon.
    if (alive(pid) && (age < 30000 || readJSON(STATE)?.pid === pid)) return false;
    if (!pid && age < 2000) return false; // winner between open and write
    try { if (fs.readFileSync(LOCK, 'utf8') === txt) fs.unlinkSync(LOCK); } catch {} // stale: remove only if unchanged
  }
  return false;
}

if (!acquireLock()) process.exit(0);

// ---- state ------------------------------------------------------------------

const token = crypto.randomBytes(16).toString('hex');
const tokenBuf = Buffer.from(token);
const setupNonce = crypto.randomBytes(16).toString('hex');
const session = new Session();
const started = Date.now();
const idleMin = process.env.SURF_IDLE_MINUTES !== undefined ? Number(process.env.SURF_IDLE_MINUTES) : 10;
const idleMs = idleMin > 0 ? idleMin * 60000 : 0;
const agentIdleMin = process.env.SURF_AGENT_IDLE_MINUTES !== undefined ? Number(process.env.SURF_AGENT_IDLE_MINUTES) : 5;
const debug = !!process.env.SURF_DEBUG;
const pipePath = pipePathFor(HOME);

// Each agent id gets its own tabs and lane; requests with no id share one lane, the old single queue.
const agents = new Agents(session, { idleMs: (agentIdleMin > 0 ? agentIdleMin : 5) * 60000, home: HOME });
session._agents = agents;

// Lazy companion modules: zero startup parse/allocation cost when unused.
const optional = (f) => import(f).catch(() => ({}));
const modCache = {};
const loadMod = (key, file) => (modCache[key] ||= optional(file));
const baseHomeOf = (h) => {
  const norm = path.resolve(h);
  const p = path.basename(path.dirname(norm));
  return (p === 'profiles' || p === 'sessions') ? path.dirname(path.dirname(norm)) : norm;
};
const BASE_HOME = baseHomeOf(HOME);
const hasPolicyFile = () => fs.existsSync(path.join(HOME, 'profile.json'));
// Linked to a Google account: this browser is the same one as on the person's other computers (src/account.js).
// A store the person set up by hand in the environment wins.
const ownStore = () => !!(process.env.SURF_SYNC_BACKEND || process.env.SURF_SYNC_SUPABASE_URL || process.env.SURF_SYNC_DIR || process.env.SURF_SYNC_URL);
const isLinked = () => !ownStore() && !process.env.SURF_NO_ACCOUNT && fs.existsSync(path.join(BASE_HOME, 'remote.json'));
const hasSyncConfig = () => isLinked() || !!(
  process.env.SURF_SYNC_BACKEND || process.env.SURF_SYNC_SUPABASE_URL || process.env.SURF_SYNC_DIR || process.env.SURF_SYNC_URL
  || fs.existsSync(path.join(HOME, 'sync.json'))
  || (BASE_HOME !== HOME && fs.existsSync(path.join(BASE_HOME, 'sync.json')))
);
const hasRemoteFile = () => fs.existsSync(path.join(BASE_HOME, 'remote.json')) || fs.existsSync(path.join(BASE_HOME, 'remote-run.json'));

let remoteViewMod = null;
let remoteCfgMod = null;
async function getRemoteView() {
  if (!remoteViewMod) {
    remoteViewMod = await loadMod('remoteView', './remote/view.js');
    remoteViewMod.init?.({ session, agents, profile: PROFILE_NAME });
  }
  return remoteViewMod;
}
async function getRemoteCfg() {
  if (!remoteCfgMod) remoteCfgMod = await loadMod('remoteCfg', './remote/config.js');
  return remoteCfgMod;
}
const remoteBusy = () => !!remoteViewMod?.busy?.();

// Always-ready: start Chrome NOW unless lazy or running in HTTP/Lightpanda-only engine mode.
let earlyLaunch = null;
const initEngine = (process.env.SURF_ENGINE || '').trim().toLowerCase();
if (!process.env.SURF_LAZY && initEngine !== 'http' && initEngine !== 'lightpanda') {
  earlyLaunch = session.ensure().catch((e) => console.log(stamp(), 'early launch failed:', e.message));
}
// Load commands.js in parallel with Chrome booting (saves ~65ms on cold start).
let cmdMod = null;
const cmdModP = import('./commands.js').then((m) => (cmdMod = m));
const getCommands = () => (cmdMod ? Promise.resolve(cmdMod) : cmdModP);

// Setup the person has not finished (src/onboard.js): said once per start, and in `surf status` every time.
let setupNote = null, onboard = null;
const onboardP = import('./onboard.js').then((m) => {
  if (!m.enabled(BASE_HOME)) return;
  onboard = m;
  m.countSession(BASE_HOME);
  setupNote = m.firstRun(BASE_HOME) || m.reminder(BASE_HOME);
}).catch((e) => console.log(stamp(), 'setup check failed:', e.message));

let lastActive = Date.now();
let inflight = 0;
let port = 0;
let pipeReady = false;
let down = null;
let didAutoPull = false;
let pushedOnClose = false;
let personSaved = false; // `surf hide` already saved what that window did

const guardedContexts = new WeakSet();
// While remote mode is on, surf's own Chrome may not load the surf site or the tunnel. Its profile is signed in to
// Google, so a prompt-injected agent could otherwise sign in to the site and press Hand back, or watch other tabs.
const remoteGuarded = new WeakSet();
let remoteOrigins = { at: 0, set: new Set() };
function remoteBlocked(url) {
  if (!remoteCfgMod) return false;
  if (Date.now() - remoteOrigins.at > 3000) {
    const set = new Set();
    try {
      const base = remoteCfgMod.baseOf(HOME);
      const site = remoteCfgMod.siteOrigin(base);
      if (site) set.add(site);
      const run = remoteCfgMod.readRun(base);
      if (run?.tunnel) set.add(new URL(run.tunnel).origin);
    } catch {}
    remoteOrigins = { at: Date.now(), set };
  }
  try { const u = url instanceof URL ? url : new URL(String(url)); return remoteOrigins.set.has(u.origin.replace(/^ws/, 'http')); } catch { return false; }
}
const watchedBrowsers = new WeakSet();

// Self-heal crash tracking: relaunch Chrome if >= threshold consecutive crashes occur in 60s.
const CRASH_THRESHOLD = Math.max(1, Number(process.env.SURF_CRASH_RELAUNCH) || 3);
const CRASH_WINDOW_MS = 60000;
let crashTimes = [];
let selfHealing = false;

function recordCrash(reason) {
  if (down || selfHealing) return;
  const now = Date.now();
  crashTimes = crashTimes.filter((t) => now - t <= CRASH_WINDOW_MS);
  crashTimes.push(now);
  if (crashTimes.length >= CRASH_THRESHOLD) {
    const count = crashTimes.length;
    crashTimes = [];
    selfHealing = true;
    const wasHeaded = !!session.headed;
    console.log(stamp(), `${count} errors in 60s (${reason}), relaunching Chrome`);
    emit('relaunch', { count, reason: String(reason), headed: wasHeaded });
    Promise.resolve()
      .then(() => session.relaunch(wasHeaded))
      .then(() => ensureContextHooks())
      .catch((err) => console.log(stamp(), 'self-heal relaunch failed:', err?.message || err))
      .finally(() => { selfHealing = false; });
  }
}

async function ensureContextHooks() {
  const ctx = session.context;
  if (ctx && !guardedContexts.has(ctx) && hasPolicyFile()) {
    const policyMod = await loadMod('policy', './policy.js');
    if (policyMod.installDomainGuard) {
      let shouldInstall = true;
      if (typeof policyMod.loadPolicy === 'function') {
        try {
          const pol = policyMod.loadPolicy(HOME);
          const allow = Array.isArray(pol?.allow_domains) && pol.allow_domains.length > 0;
          const deny = Array.isArray(pol?.deny_domains) && pol.deny_domains.length > 0;
          shouldInstall = allow || deny;
        } catch {
          shouldInstall = true;
        }
      }
      if (shouldInstall) {
        guardedContexts.add(ctx);
        try { await policyMod.installDomainGuard(ctx, HOME); } catch (e) {
          if (debug) console.log(stamp(), 'installDomainGuard failed:', e?.message || e);
        }
      }
    }
  }
  if (ctx && !remoteGuarded.has(ctx) && hasRemoteFile()) {
    const remoteCfg = await getRemoteCfg();
    if (remoteCfg.connectorFor?.(HOME)) {
      remoteGuarded.add(ctx);
      try { await ctx.route(remoteBlocked, (route) => { emit('remote-blocked', { url: route.request().url() }); return route.abort('blockedbyclient').catch(() => {}); }); } catch {}
    }
  }
  const b = session.browser;
  if (b && !watchedBrowsers.has(b)) {
    watchedBrowsers.add(b);
    b.on('disconnected', () => {
      if (!session.closing && !down) { modCache.account?.then((a) => a.markCrashed?.()); recordCrash('cdp disconnected'); }
    });
  }
}

// Never throws: with no internet the browser still works, and the change goes out at the next sync.
let accountErr = '';
async function accountSync(when, timeoutMs = 30000) {
  const { syncAccount } = await loadMod('account', './account.js');
  const run = syncAccount(session, { home: HOME, when });
  let timer;
  try {
    const r = await Promise.race([run, new Promise((_, rej) => { timer = setTimeout(() => rej(new Error(`took over ${timeoutMs / 1000} s`)), timeoutMs); })]);
    if (!r.skipped) console.log(stamp(), `sessions ${when}: ${r.saved ? 'saved, ' : ''}${r.changedHere} changed here, ${r.ms} ms`);
    accountErr = '';
    return r;
  } catch (e) {
    run.catch(() => {});
    if (e.message !== accountErr) console.log(stamp(), `sessions ${when} failed:`, e.message);
    if (e.message !== accountErr && /no longer linked/.test(e.message)) session.notice = e.message;
    accountErr = e.message;
    return null;
  } finally { clearTimeout(timer); }
}

let pullPromise = null;
async function safeAutoPull(when = 'open') {
  if (isLinked()) {
    if (didAutoPull && when === 'open') return;
    didAutoPull = true;
    await (pullPromise = accountSync(when));
    return;
  }
  if (didAutoPull) return;
  if (!hasSyncConfig()) { didAutoPull = true; return; }
  const syncMod = await loadMod('sync', './sync.js');
  if (!syncMod.autoPull) { didAutoPull = true; return; }
  if (!pullPromise) {
    pullPromise = (async () => {
      try {
        const res = await syncMod.autoPull(session, PROFILE_NAME, HOME);
        if (res && res.ok === false) {
          console.log(stamp(), 'autoPull failed:', res.error || 'unknown error');
          pullPromise = null;
          return;
        }
        didAutoPull = true;
      } catch (e) {
        console.log(stamp(), 'autoPull failed:', e?.message || e);
        pullPromise = null;
      }
    })();
  }
  await pullPromise;
}

async function safeAutoPush({ timeoutMs = 15000, ensureIfNeeded = false, when = 'stop' } = {}) {
  if (!hasSyncConfig()) return;
  if (isLinked()) { await accountSync(when, when === 'window' ? 60000 : timeoutMs); return; }
  const syncMod = await loadMod('sync', './sync.js');
  if (!syncMod.autoPush) return;
  if (syncMod.isConfigured && !syncMod.isConfigured(HOME)) return;
  try {
    if (ensureIfNeeded && !session.alive()) {
      await race(session.ensure(), 30000); // a cold Chrome start can pass 5 s; giving up early lost the save
    }
    const res = await race(syncMod.autoPush(session, PROFILE_NAME, HOME), timeoutMs);
    if (res === undefined) console.log(stamp(), `autoPush timed out after ${timeoutMs}ms`);
    else if (res && res.ok === false) console.log(stamp(), 'autoPush failed:', res.error || 'unknown error');
  } catch (e) {
    console.log(stamp(), 'autoPush failed:', e?.message || e);
  }
}

function writeState() {
  fs.writeFileSync(STATE, JSON.stringify({
    port,
    pipe: pipeReady ? pipePath : null,
    token,
    pid: process.pid,
    started,
    version: pkgVersion,
    spec_hash: SPEC_HASH,
  }), { mode: 0o600 });
}

// Teardown without exiting, so `stop` can answer after Chrome is really gone and the lock is free.
function teardown() {
  return (down ||= (async () => {
    emit('daemon-stop', { pid: process.pid });
    try { agents.flushTabs(); } catch {}
    if (!pushedOnClose) {
      pushedOnClose = true;
      await safeAutoPush();
    }
    try { (await loadMod('engine', './engine.js')).getEngine?.(HOME)?.stop?.(); } catch {}
    try { await session.close(); } catch {}
    try { closeAllEvents(); } catch {}
    try { ipcServer.close(); } catch {}
    try { tcpServer.close(); } catch {}
    removeSocket(pipePath);
    try { if (readJSON(STATE)?.pid === process.pid) fs.unlinkSync(STATE); } catch {}
    try { if (fs.readFileSync(LOCK, 'utf8') === String(process.pid)) fs.unlinkSync(LOCK); } catch {}
  })());
}

async function shutdown() {
  await teardown();
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
// A stray Playwright rejection must not take the browser's owner down with it.
process.on('uncaughtException', (e) => {
  console.log(stamp(), 'uncaught', e?.stack || e);
  recordCrash(`uncaughtException: ${e?.message || e}`);
});
process.on('unhandledRejection', (e) => {
  console.log(stamp(), 'unhandled', e?.stack || e);
  const msg = e?.message || String(e);
  if (/closed|disconnected|Connection terminated|Target closed|Protocol error|ECONNRESET/i.test(msg)) {
    recordCrash(`unhandledRejection: ${msg}`);
  }
});

// ---- command deadlines & recovery -------------------------------------------

const SLOW_CMDS = new Set(['show', 'headed', 'hide', 'headless', 'stop', 'done', 'sync']);
const SKIP_PULL_CMDS = new Set(['status', 'stop', 'done', 'sync', 'agents', 'kill-agent', 'engine', 'read', 'vault', 'homescreen']);

function commandDeadline(c) {
  const cmd = c.cmd;
  const raw = c.flags?.timeout;
  if (raw !== undefined && raw !== true && raw !== '') {
    const n = Number(raw);
    if (Number.isFinite(n) && n > 0) {
      if (cmd === 'handoff') return (n >= 10000 ? n : n * 1000) + 5000;
      if (cmd === 'eval' || cmd === 'js') return n;
      return n + 1500;
    }
  }
  const envDefault = Number(process.env.SURF_CMD_TIMEOUT_MS);
  if (cmd === 'handoff') return 600000;
  if (cmd === 'eval' || cmd === 'js') return envDefault > 0 ? envDefault : 30000;
  if (SLOW_CMDS.has(cmd)) return 60000;
  if (cmd === 'wait' && /^\d+$/.test(c.args?.[0] || '')) {
    const base = envDefault > 0 ? envDefault : 45000;
    return Math.max(base, Number(c.args[0]) + 5000);
  }
  return envDefault > 0 ? envDefault : 45000;
}

// Recover from a timed-out command: interrupt infinite JS via CDP Runtime.terminateExecution,
// and close/replace the tab if it remains unresponsive so Chrome and other agents stay healthy.
async function recoverTimedOut(s, c) {
  const page = s.current && !s.current.isClosed() ? s.current : null;
  const root = s.root || s;
  const ctx = root.context;
  if (!page || !ctx) return;

  const isEval = c.cmd === 'eval' || c.cmd === 'js';
  if (isEval) {
    await race((async () => {
      const cdp = await ctx.newCDPSession(page);
      try {
        await cdp.send('Runtime.terminateExecution');
      } finally {
        await cdp.detach().catch(() => {});
      }
    })(), 1500);
    await sleep(50);
  }

  // Probe whether the tab is responsive again.
  const ok = !page.isClosed() && (await race(page.evaluate(() => 1), 800)) === 1;
  if (ok) return;

  // Still unresponsive: open a replacement tab if needed, then close/blank the poisoned tab.
  try {
    const all = root.pages();
    let replacement = null;
    if (all.length <= 1 || s.agent) {
      replacement = await race(s.context.newPage(), 2000);
    }
    if (replacement) s.current = replacement;
    if (!page.isClosed()) {
      const closed = await race(page.close({ runBeforeUnload: false }).then(() => true), 1500);
      if (!closed) await race(page.goto('about:blank'), 1000);
    }
  } catch {}
}

// ---- running commands -------------------------------------------------------

// While a person has plain Chrome open nothing can drive it, so agent commands fail fast instead of fighting for the profile.
const PERSON_OK = new Set(['status', 'show', 'headed', 'hide', 'headless', 'stop', 'done', 'agents', 'kill-agent', 'engine', 'read', 'vault', 'homescreen']);
// Test seam (SURF_TEST_HOOKS=1): lets test/lifecycle reach session methods that no command exposes directly.
const hooks = process.env.SURF_TEST_HOOKS ? {
  _person: (a) => session.openForPerson(a).then(() => 'person'),
  _unperson: () => session.closePerson().then(() => 'headless'),
  _headed: () => session.relaunch(true).then(() => 'visible'), // CDP-attached visible window, what `handoff` uses
  _headless: () => session.relaunch(false).then(() => 'headless'),
} : {};

async function execOne(c, s) {
  const { run, ALIASES, NO_BROWSER } = await getCommands();
  const canon = ALIASES[c.cmd] || c.cmd;
  const needsBrowser = !NO_BROWSER.has(canon) && !hooks[c.cmd];

  if (needsBrowser) {
    await s.ensure();
    await ensureContextHooks();
    if (!didAutoPull && !SKIP_PULL_CMDS.has(c.cmd) && !SKIP_PULL_CMDS.has(canon)) {
      await safeAutoPull();
    }
  } else if (canon === 'show' && isLinked()) {
    if (!session.personActive()) await safeAutoPull('show');
  } else if (canon === 'show' && !didAutoPull && hasSyncConfig()) {
    const syncMod = await loadMod('sync', './sync.js');
    if (syncMod.isConfigured?.(HOME)) {
      // Pull synced sessions into the profile before opening Chrome for the person.
      await safeAutoPull();
    }
  }

  if (s.agent && needsBrowser) await s.page(); // an agent's first browser command opens its own tab

  if (hooks[c.cmd]) {
    const out = await hooks[c.cmd](c.args || []);
    await ensureContextHooks();
    return out;
  }

  const wasPerson = session.personActive();
  let out;
  try {
    out = await run(s, { cmd: c.cmd, args: c.args || [], flags: c.flags || {} });
  } catch (e) {
    // Chrome died under the command. If it really is gone, ensure() relaunches it, so try once more.
    if (!/closed|disconnected|Connection terminated/i.test(e?.message || '')) throw e;
    recordCrash(`command ${c.cmd}: ${e?.message || e}`);
    await sleep(150);
    if (session.alive()) throw e;
    out = await run(s, { cmd: c.cmd, args: c.args || [], flags: c.flags || {} });
  }
  await ensureContextHooks();
  if (canon === 'show' && session.personActive()) personSeen();
  if (canon === 'hide' && wasPerson) { personSaved = true; await safeAutoPush({ when: 'window' }); }
  return out;
}

async function execAll(cmds, s = session, opts = {}) {
  const results = [];
  let stopping = false;
  const runCtx = opts.runCtx;
  const capToken = opts.capToken || '';

  for (const c of cmds) {
    const t0 = Date.now();
    const deadlineMs = commandDeadline(c);
    let timer = null;
    let work = null;
    try {
      if (runCtx?.aborted) throw Object.assign(new Error(`agent "${s.agent || 'default'}" was killed`), { code: 'SURF_AGENT_KILLED' });

      // Optional policy guard before execution (only load policy.js when profile.json exists).
      if (hasPolicyFile()) {
        const policyMod = await loadMod('policy', './policy.js');
        if (policyMod.checkPolicy) {
          let currentUrl = '';
          try { if (s.current && !s.current.isClosed()) currentUrl = s.current.url(); } catch {}
          const pol = await policyMod.checkPolicy({
            home: HOME,
            agent: s.agent || '',
            cmd: c.cmd,
            args: c.args || [],
            flags: c.flags || {},
            capToken,
            currentUrl,
          });
          if (pol && pol.allowed === false) {
            throw new Error(pol.reason || pol.error || `command "${c.cmd}" blocked by policy`);
          }
          if (pol && pol.requireGate) {
            const approveMod = await loadMod('approve', './approve.js');
            if (approveMod.createGate) {
              const gateId = c.flags?.['gate-id'] || c.flags?.['approval-id'] || '';
              if (gateId && approveMod.consumeApproval) {
                await approveMod.consumeApproval({ home: HOME, id: String(gateId), cmd: c.cmd, target: (c.args || [])[0] || '' });
              } else {
                const g = await approveMod.createGate(s, {
                  level: pol.requireGate.level || 'confirm',
                  cmd: c.cmd,
                  target: (c.args || [])[0] || '',
                  note: `policy confirm_before (${pol.requireGate.rule || c.cmd})`,
                  home: HOME,
                });
                throw new Error(`approval required (${g.level}): gate ${g.id} created${g.shotPath ? ` (preview: ${g.shotPath})` : ''}. Approve then re-run with --gate-id ${g.id}`);
              }
            }
          }
        }
      }

      if (c.cmd === 'status' && session.launching) await session.launching.catch(() => {}); // let a startup adoption finish so status tells the truth
      if (!PERSON_OK.has(c.cmd) && !hooks[c.cmd] && session.personActive()) throw new Error(PERSON_MSG);

      if (c.cmd === 'done') {
        const { closed, others } = await agents.finish(s.agent || '');
        const keepReason = c.flags?.keep ? '--keep'
          : session.personActive() || session.headed ? 'visible window'
          : session.handoff ? 'handoff active'
          : remoteBusy() ? 'someone is using the remote live view'
          : others.length ? `active agents: ${others.join(', ')}`
          : inflight > 1 ? 'another command in flight'
          : null;
        if (!keepReason) {
          stopping = true;
          pushedOnClose = true;
          await safeAutoPush();
          const ms = Date.now() - t0;
          emit('command', { agent: s.agent || '', cmd: c.cmd, ok: true, ms });
          results.push({ ok: true, out: `${closed ? `closed ${closed} tab${closed === 1 ? '' : 's'}, ` : ''}no other agents active: stopped headless browser`, ms });
          break;
        }
        await safeAutoPush({ when: 'tick' });
        const ms = Date.now() - t0;
        emit('command', { agent: s.agent || '', cmd: c.cmd, ok: true, ms });
        results.push({ ok: true, out: `closed ${closed} tab${closed === 1 ? '' : 's'} (browser kept open: ${keepReason})`, ms });
        continue;
      }

      if (c.cmd === 'stop') {
        pushedOnClose = true;
        await safeAutoPush({ timeoutMs: c.flags?.force ? 2000 : 15000 });
      }
      if (c.cmd === 'handoff' && hasRemoteFile()) {
        await getRemoteView();
      }

      work = execOne(c, s);
      // Swallow late rejections if deadline/abort wins the race.
      work.catch(() => {});

      const timeoutPromise = new Promise((_, rej) => {
        timer = setTimeout(() => {
          rej(Object.assign(new Error(`command "${c.cmd}" timed out after ${deadlineMs}ms`), { code: 'SURF_TIMEOUT' }));
        }, deadlineMs);
        timer.unref?.();
      });

      const racers = [work, timeoutPromise];
      if (runCtx?.abortPromise) racers.push(runCtx.abortPromise);

      const out = await Promise.race(racers);
      clearTimeout(timer);
      timer = null;

      // Reset consecutive crash counter on healthy browser command completion.
      const cm = cmdMod || await getCommands();
      const canon = cm.ALIASES[c.cmd] || c.cmd;
      if (!cm.NO_BROWSER.has(canon)) crashTimes = [];

      const ms = Date.now() - t0;
      const safeOut = scrubRedactedSecrets(out);
      const r = { ok: true, out: safeOut, ms };
      await onboardP;
      const missing = onboard?.reminder(BASE_HOME);
      if (c.cmd === 'status' && missing && typeof r.out === 'string') r.out += `\n${missing}`;
      const notice = [session.takeNotice(), missing && c.cmd !== 'status' ? setupNote : ''].filter(Boolean).join('\n');
      if (c.cmd !== 'status') setupNote = null;
      if (notice) r.notice = scrubRedactedSecrets(notice); // clients may print this on stderr; kept out of `out` so scripts parsing it are unaffected
      results.push(r);
      emit('command', { agent: s.agent || '', cmd: c.cmd, ok: true, ms });
    } catch (e) {
      if (timer) { clearTimeout(timer); timer = null; }
      const ms = Date.now() - t0;
      const isTimeout = e?.code === 'SURF_TIMEOUT';
      if (isTimeout) {
        await recoverTimedOut(s, c);
        if (work && c.cmd !== 'eval' && c.cmd !== 'js') await race(work, 1500);
        emit('timeout', { agent: s.agent || '', cmd: c.cmd, ms });
      }
      let errMsg = scrubRedactedSecrets((e?.message || String(e)).split('\n')[0]);
      if (!c.flags?.['secret-file']) {
        const bundleMod = await loadMod('bundle', './bundle.js');
        if (bundleMod.writeBundle) {
          const b = await race(bundleMod.writeBundle(s, { cmd: c.cmd, args: c.args || [], error: errMsg, home: HOME }), 4000).catch(() => null);
          if (b) errMsg += ` [bundle: ${b}]`;
        }
      }
      results.push({ ok: false, error: errMsg, ms });
      emit('command', { agent: s.agent || '', cmd: c.cmd, ok: false, ms, error: errMsg });
      if (!c.flags?.continue) break;
    }
    if (c.cmd === 'stop') { stopping = true; break; }
  }
  if (stopping) await teardown();
  return { results, stopping };
}

// ---- http & ipc -------------------------------------------------------------

// A page in the user's browser can fire requests at 127.0.0.1. Browsers always send Origin on
// cross-origin POSTs and cannot set x-surf-token, and a rebinding attack arrives with a foreign Host.
// Requests over the local Named Pipe / Unix Domain Socket have no localAddress and skip Host check,
// while still enforcing no Origin header and a valid x-surf-token.
const HOST_OK = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i;
function allowed(req) {
  if (req.headers.origin !== undefined) return false;
  if (!isLocalIpc(req) && !HOST_OK.test(req.headers.host || '')) return false;
  const t = req.headers['x-surf-token'];
  if (typeof t !== 'string') return false;
  const b = Buffer.from(t);
  return b.length === tokenBuf.length && crypto.timingSafeEqual(b, tokenBuf);
}

const MAX_BODY = 32 * 1024 * 1024;

async function handleRequest(req, res) {
  const pathname = (req.url || '/').split('?')[0];
  if ((pathname === '/setup' || pathname === '/setup/icon.svg' || pathname.startsWith('/setup/api/')) && !isLocalIpc(req) && HOST_OK.test(req.headers.host || '')) {
    const hs = await loadMod('homescreen', './homescreen.js');
    if (hs.handleSetupRequest && await hs.handleSetupRequest(req, res, { nonce: setupNonce, home: HOME })) return;
  }
  if (!allowed(req)) { res.writeHead(403); res.end(); return; }

  if (pathname === '/health') {
    const body = JSON.stringify({
      ok: true,
      version: pkgVersion,
      spec_hash: SPEC_HASH,
      pid: process.pid,
      idle: !inflight && !agents.busy() && !agents.list().length && !session.headed && !session.person && !session.handoff && !remoteBusy(),
    });
    res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
    res.end(body);
    return;
  }

  if (pathname === '/remote/state') {
    const rv = await getRemoteView();
    const body = JSON.stringify(rv.summary ? await rv.summary() : { browser: 'unknown' });
    res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
    res.end(body);
    return;
  }

  if (pathname === '/remote/takeover-ack') {
    if (req.method !== 'POST') { res.writeHead(405); res.end(); return; }
    let b = '';
    for await (const c of req) { b += c; if (b.length > 16384) { res.writeHead(413); res.end(); return; } }
    let d = {};
    try { d = JSON.parse(b || '{}'); } catch {}
    const rv = await getRemoteView();
    const ok = !!rv.ackTakeover?.(d.id, d.siteId, d.url);
    const out = JSON.stringify({ ok });
    res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(out) });
    res.end(out);
    return;
  }

  if (pathname === '/events') {
    if (req.method !== 'GET') { res.writeHead(405); res.end(); return; }
    handleEvents(req, res);
    return;
  }

  if (req.method !== 'POST') { res.writeHead(405); res.end(); return; }
  const t0 = performance.now();
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) { res.writeHead(413); res.end(); req.destroy(); return; }
    chunks.push(chunk);
  }
  let cmds, agent;
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    cmds = body.cmds; agent = body.agent || '';
    if (!Array.isArray(cmds) || typeof agent !== 'string') throw 0;
  } catch { res.writeHead(400); res.end(); return; }

  const capToken = typeof req.headers['x-surf-cap-token'] === 'string' ? req.headers['x-surf-cap-token'] : '';

  inflight++;
  let done;
  try {
    await session.lifecycle?.onActive().catch(() => {});
    if (agent && !AGENT_RE.test(agent)) {
      done = { results: [{ ok: false, error: `bad agent id "${agent.slice(0, 50)}". Use letters, digits, dot, dash or underscore (max 40).`, ms: 0 }] };
    } else {
      const r = await agents.schedule(agent, cmds, (s, runCtx) => execAll(cmds, s, { capToken, runCtx }));
      done = r.refused ? { results: [{ ok: false, error: r.refused, ms: 0 }] } : r;
    }
  } finally {
    inflight--;
    lastActive = Date.now();
    if (!inflight && !agents.busy() && !remoteBusy() && !session.headed && !session.handoff && !down) {
      session.lifecycle?.scheduleIdlePause(400);
    }
  }

  const out = JSON.stringify({ results: done.results });
  res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(out) });
  res.end(out);
  if (debug) console.log(stamp(), `req${agent ? ` [${agent}]` : ''} ${cmds.map((c) => c.cmd).join(' ')} total ${(performance.now() - t0).toFixed(1)}ms run ${done.results.map((r) => r.ms).join('+')}ms`);
  if (done.stopping) setTimeout(() => process.exit(0), 20);
}

const tcpServer = http.createServer(handleRequest);
// WebSocket upgrades: only /remote, the live view socket for the local connector. Same check as every request.
tcpServer.on('upgrade', async (req, socket, head) => {
  if (!allowed(req) || (req.url || '').split('?')[0] !== '/remote') {
    socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    return;
  }
  const rv = await getRemoteView();
  if (!rv.upgrade) {
    socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    return;
  }
  lastActive = Date.now();
  await session.lifecycle?.onActive().catch(() => {});
  rv.upgrade(req, socket, head);
});
tcpServer.on('connection', (s) => s.setNoDelay(true)); // small request/response pairs: Nagle would add tens of ms on localhost

const ipcServer = http.createServer(handleRequest);
ipcServer.on('connection', (s) => { s._surfIpc = true; });

await cleanupStaleSocket(pipePath);

const tcpReady = new Promise((resolve, reject) => {
  tcpServer.once('error', reject);
  tcpServer.listen(0, '127.0.0.1', () => {
    port = tcpServer.address().port;
    resolve();
  });
});

const ipcReady = new Promise((resolve) => {
  ipcServer.once('error', (e) => {
    console.log(stamp(), `ipc listen failed (${pipePath}):`, e.message);
    resolve(false);
  });
  ipcServer.listen(pipePath, () => {
    pipeReady = true;
    if (process.platform !== 'win32') { try { fs.chmodSync(pipePath, 0o600); } catch {} }
    resolve(true);
  });
});

await Promise.all([tcpReady, ipcReady]);
globalThis.__surfSetupUrl = `http://127.0.0.1:${port}/setup?k=${setupNonce}`;
writeState();
emit('daemon-start', { pid: process.pid, port, pipe: pipeReady ? pipePath : null, version: pkgVersion, spec_hash: SPEC_HASH });
console.log(`${stamp()} surf daemon ${process.pid} on ${port}${pipeReady ? ` (${pipePath})` : ''}`);

// Wire context hooks once the early Chrome launch finishes.
if (earlyLaunch) {
  earlyLaunch.then(() => ensureContextHooks()).catch(() => {});
}

// Track person-mode window closing so we can trigger optional autoPush after `surf show` closes.
let wasPerson = false;
function personSeen() { wasPerson = true; } // a window open for less than one check still counts

// Keep daemon.json honest (a racing client may unlink it just after we wrote it) and enforce idle shutdown.
// Idle never fires while a visible window is open: that is a person using it.
const watchdogMs = idleMs > 0 && idleMs < 15000 ? Math.max(500, Math.floor(idleMs / 3)) : 5000;
setInterval(() => {
  if (down) return; // tearing down: do not resurrect daemon.json
  const personNow = session.personActive();
  if (personNow) personSeen();
  else if (wasPerson) {
    wasPerson = false;
    if (personSaved) { personSaved = false; return; }
    lastActive = Date.now(); // stay up long enough to save
    Promise.resolve(session.personExit).catch(() => {}).then(() => safeAutoPush({ ensureIfNeeded: true, when: 'window' }));
  }
  const st = readJSON(STATE);
  if (port && (!st || st.pid !== process.pid)) { try { writeState(); } catch {} }
  if (remoteBusy()) lastActive = Date.now();
  if (idleMs && !inflight && !session.headed && !session.person && !session.handoff && !agents.busy() && Date.now() - lastActive >= idleMs) {
    console.log(stamp(), `idle for ${Math.round(idleMs / 60000)} min, shutting down`);
    shutdown();
  }
}, watchdogMs).unref();

// While the browser is up, a login or logout here reaches the other computers, and theirs reach this one.
let ticking = false;
setInterval(async () => {
  if (ticking || down || wasPerson || !didAutoPull || !isLinked() || session.launching || session.personActive() || !session.alive()) return;
  ticking = true;
  try { await accountSync('tick'); } finally { ticking = false; }
}, Number(process.env.SURF_ACCOUNT_TICK_MS) || 5000).unref();
