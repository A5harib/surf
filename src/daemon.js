// Long-lived process that owns the browser. Clients POST commands, we run them
// one at a time against the shared Chrome. Keeping Chrome and the CDP connection
// warm is the whole speed story: each command is a few CDP round trips, not a launch.
import http from 'node:http';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { HOME, STATE, LOCK } from './paths.js';
import { Session, PERSON_MSG } from './browser.js';
import { run } from './commands.js';
import { Agents, AGENT_RE } from './multi.js';

const stamp = () => `[${new Date().toISOString()}]`;
const alive = (pid) => { if (!pid) return false; try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const readJSON = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };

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
const session = new Session();
const started = Date.now();
const idleMin = process.env.SURF_IDLE_MINUTES !== undefined ? Number(process.env.SURF_IDLE_MINUTES) : 10;
const idleMs = idleMin > 0 ? idleMin * 60000 : 0;
const agentIdleMin = process.env.SURF_AGENT_IDLE_MINUTES !== undefined ? Number(process.env.SURF_AGENT_IDLE_MINUTES) : 5;
const debug = !!process.env.SURF_DEBUG;
// Each agent id gets its own tabs and lane; requests with no id share one lane, the old single queue.
const agents = new Agents(session, { idleMs: (agentIdleMin > 0 ? agentIdleMin : 5) * 60000 });
let lastActive = Date.now();
let inflight = 0;
let port = 0;
let down = null;

function writeState() {
  fs.writeFileSync(STATE, JSON.stringify({ port, token, pid: process.pid, started }), { mode: 0o600 });
}

// Teardown without exiting, so `stop` can answer after Chrome is really gone and the lock is free.
function teardown() {
  return (down ||= (async () => {
    try { await session.close(); } catch {}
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
process.on('uncaughtException', (e) => console.log(stamp(), 'uncaught', e?.stack || e));
process.on('unhandledRejection', (e) => console.log(stamp(), 'unhandled', e?.stack || e));

// ---- running commands -------------------------------------------------------

// While a person has plain Chrome open nothing can drive it, so agent commands fail fast instead of fighting for the profile.
const PERSON_OK = new Set(['status', 'show', 'headed', 'hide', 'headless', 'stop', 'done']);
// Test seam (SURF_TEST_HOOKS=1): lets test/lifecycle reach session methods that no command exposes directly.
const hooks = process.env.SURF_TEST_HOOKS ? {
  _person: (a) => session.openForPerson(a).then(() => 'person'),
  _unperson: () => session.closePerson().then(() => 'headless'),
  _headed: () => session.relaunch(true).then(() => 'visible'), // CDP-attached visible window, what `handoff` uses
  _headless: () => session.relaunch(false).then(() => 'headless'),
} : {};

async function execAll(cmds, s = session) {
  const results = [];
  let stopping = false;
  for (const c of cmds) {
    const t0 = Date.now();
    try {
      if (c.cmd === 'status' && session.launching) await session.launching.catch(() => {}); // let a startup adoption finish so status tells the truth
      if (!PERSON_OK.has(c.cmd) && !hooks[c.cmd] && session.personActive()) throw new Error(PERSON_MSG);
      if (c.cmd === 'done') {
        const { closed, others } = await agents.finish(s.agent || '');
        const keepReason = c.flags?.keep ? '--keep'
          : session.personActive() || session.headed ? 'visible window'
          : session.handoff ? 'handoff active'
          : others.length ? `active agents: ${others.join(', ')}`
          : inflight > 1 ? 'another command in flight'
          : null;
        if (!keepReason) {
          stopping = true;
          results.push({ ok: true, out: `${closed ? `closed ${closed} tab${closed === 1 ? '' : 's'}, ` : ''}no other agents active: stopped headless browser`, ms: Date.now() - t0 });
          break;
        }
        results.push({ ok: true, out: `closed ${closed} tab${closed === 1 ? '' : 's'} (browser kept open: ${keepReason})`, ms: Date.now() - t0 });
        continue;
      }
      if (s.agent && c.cmd !== 'status' && c.cmd !== 'dialog') await s.page(); // an agent's first command opens its own tab
      let out;
      if (hooks[c.cmd]) out = await hooks[c.cmd](c.args || []);
      else try { out = await run(s, { cmd: c.cmd, args: c.args || [], flags: c.flags || {} }); } catch (e) {
        // Chrome died under the command. If it really is gone, ensure() relaunches it, so try once more.
        if (!/closed|disconnected|Connection terminated/i.test(e?.message || '')) throw e;
        await new Promise((r) => setTimeout(r, 150));
        if (session.alive()) throw e;
        out = await run(s, { cmd: c.cmd, args: c.args || [], flags: c.flags || {} });
      }
      const r = { ok: true, out, ms: Date.now() - t0 };
      const notice = session.takeNotice();
      if (notice) r.notice = notice; // clients may print this on stderr; kept out of `out` so scripts parsing it are unaffected
      results.push(r);
    } catch (e) {
      results.push({ ok: false, error: (e?.message || String(e)).split('\n')[0], ms: Date.now() - t0 });
      if (!c.flags?.continue) break;
    }
    if (c.cmd === 'stop') { stopping = true; break; }
  }
  if (stopping) await teardown();
  return { results, stopping };
}

// ---- http -------------------------------------------------------------------

// A page in the user's browser can fire requests at 127.0.0.1. Browsers always send Origin on
// cross-origin POSTs and cannot set x-surf-token, and a rebinding attack arrives with a foreign Host.
const HOST_OK = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i;
function allowed(req) {
  if (req.headers.origin !== undefined) return false;
  if (!HOST_OK.test(req.headers.host || '')) return false;
  const t = req.headers['x-surf-token'];
  if (typeof t !== 'string') return false;
  const b = Buffer.from(t);
  return b.length === tokenBuf.length && crypto.timingSafeEqual(b, tokenBuf);
}

const MAX_BODY = 32 * 1024 * 1024;

const server = http.createServer(async (req, res) => {
  if (!allowed(req)) { res.writeHead(403); res.end(); return; }
  if (req.url === '/health') { res.end('ok'); return; }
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
  inflight++;
  let done;
  try {
    if (agent && !AGENT_RE.test(agent)) done = { results: [{ ok: false, error: `bad agent id "${agent.slice(0, 50)}". Use letters, digits, dot, dash or underscore (max 40).`, ms: 0 }] };
    else {
      const r = await agents.schedule(agent, cmds, (s) => execAll(cmds, s));
      done = r.refused ? { results: [{ ok: false, error: r.refused, ms: 0 }] } : r;
    }
  } finally { inflight--; lastActive = Date.now(); }
  const out = JSON.stringify({ results: done.results });
  res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(out) });
  res.end(out);
  if (debug) console.log(stamp(), `req${agent ? ` [${agent}]` : ''} ${cmds.map((c) => c.cmd).join(' ')} total ${(performance.now() - t0).toFixed(1)}ms run ${done.results.map((r) => r.ms).join('+')}ms`);
  if (done.stopping) setTimeout(() => process.exit(0), 20);
});
server.on('connection', (s) => s.setNoDelay(true)); // small request/response pairs: Nagle would add tens of ms on localhost

server.listen(0, '127.0.0.1', () => {
  port = server.address().port;
  writeState();
  console.log(`${stamp()} surf daemon ${process.pid} on ${port}`);
  // Always-ready: start Chrome now, in parallel with the client's first request, instead of when it lands.
  if (!process.env.SURF_LAZY) session.ensure().catch((e) => console.log(stamp(), 'early launch failed:', e.message));
});

// Keep daemon.json honest (a racing client may unlink it just after we wrote it) and enforce idle shutdown.
// Idle never fires while a visible window is open: that is a person using it.
setInterval(() => {
  const st = readJSON(STATE);
  if (down) return; // tearing down: do not resurrect daemon.json
  if (port && (!st || st.pid !== process.pid)) { try { writeState(); } catch {} }
  if (idleMs && !inflight && !session.headed && !session.person && !session.handoff && !agents.busy() && Date.now() - lastActive >= idleMs) {
    console.log(stamp(), `idle for ${Math.round(idleMs / 60000)} min, shutting down`);
    shutdown();
  }
}, 1000);
