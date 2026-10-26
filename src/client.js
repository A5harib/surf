// Client side of surf: find the daemon, start it if needed, send it commands.
// Shared by bin/surf.js and src/mcp.js. No playwright import here, startup cost
// is what an agent pays per call.
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const DAEMON = path.join(path.dirname(fileURLToPath(import.meta.url)), 'daemon.js');
// Flags that take a value. Must stay in sync with VALUE_FLAGS in client/src/main.rs.
// A value flag only consumes the next word if that word is not itself a --flag,
// so `wait --load --timeout 5` reads as load=true, timeout=5.
const VALUE_FLAGS = new Set(['profile', 'session', 'out', 'timeout', 'wait', 'frame', 'button', 'max', 'delay', 'type', 'quality', 'url', 'text', 'el', 'gone', 'load', 'filter', 'scale', 'max-height', 'agent', 'accuracy', 'origin', 'status', 'body', 'body-file', 'header', 'headers', 'method', 'data', 'domain', 'path', 'expires', 'samesite'])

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
export const base = () => process.env.SURF_HOME || path.join(os.homedir(), '.surf');
export const CURRENT = () => path.join(base(), 'current');

function readCurrent() {
  try { return fs.readFileSync(CURRENT(), 'utf8').trim(); } catch { return ''; }
}

// --profile/--session, then SURF_PROFILE/SURF_SESSION, then `surf profile use`, then "default".
export function profileName(flag) {
  if (flag === true) throw new Error('--profile needs a name, e.g. --profile work');
  const n = flag || process.env.SURF_PROFILE || process.env.SURF_SESSION || readCurrent() || 'default';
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

export function readState(paths) {
  try { return JSON.parse(fs.readFileSync(paths.state, 'utf8')); } catch { return null; }
}

// node:http, not fetch: fetch pulls in undici on first use, which costs tens of ms per call.
// agent:false so no keep-alive socket holds the process open after the reply.
function request(st, method, url, body) {
  return new Promise((resolve, reject) => {
    const headers = { 'x-surf-token': st.token };
    if (body) Object.assign(headers, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
    const req = http.request({ host: '127.0.0.1', port: st.port, method, path: url, headers, agent: false }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.setNoDelay(true);
    req.end(body);
  });
}

export async function healthy(st) {
  try { return (await request(st, 'GET', '/health')).status === 200; } catch { return false; }
}

// Returns {port, token, pid} for a running daemon, spawning one if needed.
export async function ensureDaemon(paths, opts = {}) {
  let st = readState(paths);
  if (st && await healthy(st)) return st;
  fs.mkdirSync(paths.home, { recursive: true });
  const log = fs.openSync(paths.log, 'a');
  const child = spawn(process.execPath, [DAEMON], {
    detached: true, stdio: ['ignore', log, log], windowsHide: true, env: { ...daemonEnv(paths), ...(opts.lazy ? { SURF_LAZY: '1' } : {}) },
  });
  child.unref();
  fs.closeSync(log);
  for (let i = 0; i < 300; i++) {
    await sleep(50);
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

// Warm path is one request. Only a refused connection or a stale token (the request never ran)
// falls back to the slow path of probing and spawning; any other failure is real and is thrown.
export async function call(paths, cmds, agent = agentName()) {
  const st = readState(paths);
  if (st) {
    try { return await send(st, cmds, agent); } catch (e) {
      if (e.code !== 'ECONNREFUSED' && e.status !== 403) throw e;
    }
  }
  // `show` replaces the browser with a plain one, so a fresh daemon should not boot headless Chrome first.
  return send(await ensureDaemon(paths, { lazy: cmds[0]?.cmd === 'show' }), cmds, agent);
}
