// Client side of surf: find the daemon, start it if needed, send it commands.
// Shared by bin/surf.js and src/mcp.js. No playwright import here, startup cost
// is what an agent pays per call.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { REPO_HOME } from './paths.js';
import { VALUE_FLAGS as SPEC_VALUE_FLAGS, SPEC_HASH } from './spec.js';

// Set only in an installed copy (scripts/package.mjs): a checkout keeps the same version from edit to edit.
const VERSION = (() => { try { const p = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')); return p.packaged ? p.version : null; } catch { return null; } })();
export const DAEMON = path.join(path.dirname(fileURLToPath(import.meta.url)), 'daemon.js');
// Flags that take a value, from spec/*.json (valueFlags). Must stay in sync with VALUE_FLAGS in client/src/main.rs.
// A value flag only consumes the next word if that word is not itself a --flag,
// so `wait --load --timeout 5` reads as load=true, timeout=5.
// The list below is the fallback for a missing or broken spec dir (src/ copied without spec/).
export const VALUE_FLAGS = SPEC_VALUE_FLAGS.size ? SPEC_VALUE_FLAGS : new Set(['accuracy', 'agent', 'attr', 'backend', 'body', 'body-file', 'button', 'data', 'delay', 'dir', 'domain', 'el', 'email', 'engine', 'expires', 'file', 'filter', 'frame', 'gate-id', 'gone', 'grep', 'header', 'headers', 'hide', 'level', 'load', 'max', 'max-height', 'method', 'mode', 'name', 'note', 'origin', 'otp', 'out', 'passphrase', 'path', 'port', 'profile', 'public-url', 'quality', 'reason', 'samesite', 'scale', 'secret-file', 'session', 'site', 'status', 'table', 'text', 'timeout', 'token', 'token-env', 'ttl', 'tunnel', 'type', 'url', 'var', 'vault', 'wait', 'within']);

export function parse(argv) {
  const args = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') { args.push(...argv.slice(i + 1)); break; }
    if (a.startsWith('--') && a.length > 2) {
      const eq = a.indexOf('=');
      if (eq > 0) flags[a.slice(2, eq)] = a.slice(eq + 1);
      else if (VALUE_FLAGS.has(a.slice(2)) && i + 1 < argv.length && !argv[i + 1].startsWith('--')) flags[a.slice(2)] = argv[++i];
      else flags[a.slice(2)] = true;
    } else args.push(a);
  }
  return { args, flags };
}

// "open x.com ;; click e3" or one command per line.
export function splitBatch(text) {
  return text.split(/\n|;;/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#')).map((l) => {
    const words = l.match(/"(?:[^"\\]|\\.)*"|'[^']*'|\S+/g) || [];
    const unq = words.map((w) => /^".*"$/.test(w) ? JSON.parse(w) : /^'.*'$/.test(w) ? w.slice(1, -1) : w);
    const { args, flags } = parse(unq.slice(1));
    return { cmd: unq[0], args, flags };
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- profiles -------------------------------------------------------------
// A profile is a whole browser: its own Chrome user-data-dir, logins, saved passwords and daemon.
// "default" lives at the base dir itself, the rest under <base>/profiles/<name>.
export const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/; // also keeps names from escaping the base dir
export const base = () => process.env.SURF_HOME || REPO_HOME;
export const CURRENT = () => path.join(base(), 'current');

function readCurrent() {
  try { return fs.readFileSync(CURRENT(), 'utf8').trim(); } catch { return ''; }
}

// Walk upward from cwd looking for a `.surf` file with `profile=<name>` (ignoring `#` comments).
export function findProjectProfile(cwd = process.cwd()) {
  let dir = path.resolve(cwd);
  while (true) {
    const candidate = path.join(dir, '.surf');
    try {
      if (fs.statSync(candidate).isFile()) {
        const text = fs.readFileSync(candidate, 'utf8');
        for (const rawLine of text.split(/\r?\n/)) {
          const line = rawLine.replace(/#.*$/, '').trim();
          if (!line) continue;
          const m = line.match(/^profile\s*=\s*(\S+)$/i);
          if (m) return m[1];
        }
      }
    } catch {}
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return '';
}

// --profile/--session, then SURF_PROFILE/SURF_SESSION, then upward `.surf`, then `surf profile use`, then "default".
export function profileName(flag, cwd = process.cwd()) {
  if (flag === true) throw new Error('--profile needs a name, e.g. --profile work');
  const n = flag || process.env.SURF_PROFILE || process.env.SURF_SESSION || findProjectProfile(cwd) || readCurrent() || 'default';
  if (!NAME_RE.test(n)) throw new Error(`bad profile name "${n}". Use letters, digits, dot, dash or underscore (max 40).`);
  return n;
}

// --agent, then SURF_AGENT. Empty means no id: the old shared current tab.
export function agentName(flag) {
  if (flag === true) throw new Error('--agent needs a name, e.g. --agent research');
  const n = flag || process.env.SURF_AGENT || '';
  if (n && !NAME_RE.test(n)) throw new Error(`bad agent name "${n}". Use letters, digits, dot, dash or underscore (max 40).`);
  return n;
}

export const profileHome = (name) => (name === 'default' ? base() : path.join(base(), 'profiles', name));

// Where this profile's daemon state and log live.
export function resolve(flag) {
  const name = profileName(flag);
  const home = profileHome(name);
  return { name, home, state: path.join(home, 'daemon.json'), log: path.join(home, 'daemon.log') };
}

// The daemon only reads SURF_HOME; clear the selectors so it cannot re-resolve to a different dir.
export const daemonEnv = (paths) => ({ ...process.env, SURF_HOME: paths.home, SURF_SESSION: '', SURF_PROFILE: '' });

// Named Pipe (Windows) or Unix Domain Socket path for a profile home.
// Must match Lane D (src/ipc.js) and Lane R (client/src/main.rs).
export function pipePath(home) {
  if (process.platform === 'win32') {
    const h = crypto.createHash('sha256').update(path.resolve(home).toLowerCase()).digest('hex').slice(0, 16);
    return `\\\\.\\pipe\\surf-${h}`;
  }
  return path.join(home, 'daemon.sock');
}

export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

export function readState(paths) {
  try { return JSON.parse(fs.readFileSync(paths.state, 'utf8')); } catch { return null; }
}

function rawRequest(opts, body) {
  return new Promise((resolve, reject) => {
    const req = http.request(opts, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
      res.on('error', reject);
    });
    req.on('error', reject);
    if (!opts.socketPath) req.setNoDelay(true);
    req.end(body);
  });
}

// node:http, not fetch: fetch pulls in undici on first use, which costs tens of ms per call.
// agent:false so no keep-alive socket holds the process open after the reply.
async function request(st, method, url, body) {
  const headers = { 'x-surf-token': st.token };
  if (process.env.SURF_CAP_TOKEN) headers['x-surf-cap-token'] = process.env.SURF_CAP_TOKEN;
  if (body) Object.assign(headers, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });

  if (st.pipe) {
    try {
      return await rawRequest({ socketPath: st.pipe, method, path: url, headers: { host: '127.0.0.1', ...headers }, agent: false }, body);
    } catch (e) {
      if (!st.port || (e.code !== 'ENOENT' && e.code !== 'ECONNREFUSED')) throw e;
    }
  }
  return rawRequest({ host: '127.0.0.1', port: st.port, method, path: url, headers, agent: false }, body);
}

export async function healthy(st) {
  if (!st) return false;
  if (st.pid != null && !pidAlive(st.pid)) return false;
  let r;
  try { r = await request(st, 'GET', '/health'); } catch { return false; }
  if (r.status !== 200) return false;
  const text = (r.body || '').trim();
  if (text === 'ok') return true;
  let info;
  try { info = JSON.parse(text); } catch { return false; }
  if (!info || info.ok === false) return false;
  // VERSION: an update put a new version in place while this one kept running.
  if (((SPEC_HASH && info.spec_hash && info.spec_hash !== SPEC_HASH) || (VERSION && info.version !== VERSION)) && info.idle === true) {
    await send(st, [{ cmd: 'stop', args: [], flags: {} }]).catch(() => {});
    if (st.pid != null) {
      for (let i = 0; i < 20 && pidAlive(st.pid); i++) await sleep(25);
    }
    return false;
  }
  return true;
}

// Returns {port, pipe?, token, pid} for a running daemon, spawning one if needed.
export async function ensureDaemon(paths, opts = {}) {
  let st = readState(paths);
  if (st && await healthy(st)) return st;
  fs.mkdirSync(paths.home, { recursive: true });
  const log = fs.openSync(paths.log, 'a');
  const child = spawn(process.execPath, ['--max-semi-space-size=2', DAEMON], {
    detached: true, stdio: ['ignore', log, log], windowsHide: true, env: { ...daemonEnv(paths), ...(opts.lazy ? { SURF_LAZY: '1' } : {}) },
  });
  child.unref();
  fs.closeSync(log);
  for (let i = 0; i < 1500; i++) {
    await sleep(10);
    st = readState(paths);
    if (st && await healthy(st)) return st;
  }
  throw new Error(`daemon did not start within 15s, see ${paths.log}`);
}

// cmds: [{cmd, args, flags}]. Returns [{ok, out, error, ms, notice?}].
// Host is 127.0.0.1:<port> and there is no Origin header, which the daemon requires.
// agent: the caller's id (--agent / SURF_AGENT). Each id gets its own tabs; none means the shared lane.
export async function send(st, cmds, agent) {
  const r = await request(st, 'POST', '/run', JSON.stringify(agent ? { cmds, agent } : { cmds }));
  if (r.status !== 200) throw Object.assign(new Error(`daemon refused the request (HTTP ${r.status})`), { status: r.status });
  try { return JSON.parse(r.body).results; } catch { throw new Error('daemon sent a malformed reply, see daemon.log'); }
}

// Warm path is one request. Only a dead PID, refused connection, missing pipe, or stale token
// (the request never ran) falls back to the slow path of probing and spawning; any other failure is real and is thrown.
export async function call(paths, cmds, agent = agentName()) {
  const st = readState(paths);
  if (st && (st.pid == null || pidAlive(st.pid))) {
    try { return await send(st, cmds, agent); } catch (e) {
      if (e.code !== 'ECONNREFUSED' && e.code !== 'ENOENT' && e.code !== 'EPIPE' && e.status !== 403) throw e;
    }
  }
  // `show` replaces the browser with a plain one, so a fresh daemon should not boot headless Chrome first.
  return send(await ensureDaemon(paths, { lazy: cmds[0]?.cmd === 'show' }), cmds, agent);
}
