// Client side of surf: find the daemon, start it if needed, send it commands.
// Shared by bin/surf.js and src/mcp.js. No playwright import here, startup cost
// is what an agent pays per call.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resolveHome } from './paths.js';

export const DAEMON = path.join(path.dirname(fileURLToPath(import.meta.url)), 'daemon.js');
const VALUE_FLAGS = new Set(['session', 'out', 'timeout', 'wait', 'frame', 'button', 'max', 'delay', 'type', 'quality', 'url', 'text', 'el']);

export function parse(argv) {
  const args = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') { args.push(...argv.slice(i + 1)); break; }
    if (a.startsWith('--') && a.length > 2) {
      const eq = a.indexOf('=');
      if (eq > 0) flags[a.slice(2, eq)] = a.slice(eq + 1);
      else if (VALUE_FLAGS.has(a.slice(2)) && i + 1 < argv.length) flags[a.slice(2)] = argv[++i];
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

// Where this session's daemon state and log live.
export function resolve(session) {
  const home = resolveHome(session);
  return { home, state: path.join(home, 'daemon.json'), log: path.join(home, 'daemon.log') };
}

export function readState(paths) {
  try { return JSON.parse(fs.readFileSync(paths.state, 'utf8')); } catch { return null; }
}

export async function healthy(st) {
  try {
    const r = await fetch(`http://127.0.0.1:${st.port}/health`, { headers: { 'x-surf-token': st.token } });
    return r.ok;
  } catch { return false; }
}

// Returns {port, token, pid} for a running daemon, spawning one if needed.
export async function ensureDaemon(paths) {
  let st = readState(paths);
  if (st && await healthy(st)) return st;
  fs.mkdirSync(paths.home, { recursive: true });
  try { fs.unlinkSync(paths.state); } catch {}
  const log = fs.openSync(paths.log, 'a');
  const child = spawn(process.execPath, [DAEMON], {
    detached: true, stdio: ['ignore', log, log], windowsHide: true, env: { ...process.env, SURF_HOME: paths.home, SURF_SESSION: '' },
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

// cmds: [{cmd, args, flags}]. Returns [{ok, out, error, ms}].
// fetch sets Host to 127.0.0.1:<port> itself and sends no Origin header.
export async function send(st, cmds) {
  const r = await fetch(`http://127.0.0.1:${st.port}/run`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-surf-token': st.token },
    body: JSON.stringify({ cmds }),
  });
  if (!r.ok) throw new Error(`daemon refused the request (HTTP ${r.status})`);
  return (await r.json()).results;
}
