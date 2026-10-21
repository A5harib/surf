#!/usr/bin/env node
// Thin client. No playwright import here: startup cost is what an agent pays per call.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resolveHome } from '../src/paths.js';

const DAEMON = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'daemon.js');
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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let HOME, STATE, LOG;
function setHome(session) {
  HOME = resolveHome(session);
  STATE = path.join(HOME, 'daemon.json');
  LOG = path.join(HOME, 'daemon.log');
}

function readState() {
  try { return JSON.parse(fs.readFileSync(STATE, 'utf8')); } catch { return null; }
}

async function healthy(st) {
  try {
    const r = await fetch(`http://127.0.0.1:${st.port}/health`, { headers: { 'x-surf-token': st.token } });
    return r.ok;
  } catch { return false; }
}

async function ensureDaemon() {
  let st = readState();
  if (st && await healthy(st)) return st;
  fs.mkdirSync(HOME, { recursive: true });
  try { fs.unlinkSync(STATE); } catch {}
  const log = fs.openSync(LOG, 'a');
  const child = spawn(process.execPath, [DAEMON], {
    detached: true, stdio: ['ignore', log, log], windowsHide: true, env: { ...process.env, SURF_HOME: HOME, SURF_SESSION: '' },
  });
  child.unref();
  for (let i = 0; i < 300; i++) {
    await sleep(50);
    st = readState();
    if (st && await healthy(st)) return st;
  }
  throw new Error(`daemon did not start within 15s, see ${LOG}`);
}

async function send(st, cmds) {
  const r = await fetch(`http://127.0.0.1:${st.port}/run`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-surf-token': st.token },
    body: JSON.stringify({ cmds }),
  });
  return r.json();
}

function print(results, json) {
  if (json) { process.stdout.write(JSON.stringify(results.length === 1 ? results[0] : results) + '\n'); return; }
  for (const r of results) {
    if (r.ok) { if (r.out !== undefined && r.out !== '') process.stdout.write((typeof r.out === 'string' ? r.out : JSON.stringify(r.out, null, 2)) + '\n'); }
    else process.stderr.write(`error: ${r.error}\n`);
  }
}

// "open x.com ;; click e3" or one command per line on stdin.
function splitBatch(text) {
  return text.split(/\n|;;/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#')).map((l) => {
    const words = l.match(/"(?:[^"\\]|\\.)*"|'[^']*'|\S+/g) || [];
    const unq = words.map((w) => /^".*"$/.test(w) ? JSON.parse(w) : /^'.*'$/.test(w) ? w.slice(1, -1) : w);
    const { args, flags } = parse(unq.slice(1));
    return { cmd: unq[0], args, flags };
  });
}

async function main() {
  const { args, flags } = parse(process.argv.slice(2));
  const cmd = args.shift();
  if (!cmd || cmd === 'help' || flags.help) {
    process.stdout.write(fs.readFileSync(path.join(path.dirname(DAEMON), 'help.txt'), 'utf8'));
    return;
  }
  setHome(flags.session);
  delete flags.session;

  // Local commands: run a sibling script with the raw argv, no daemon involved.
  const LOCAL = { mcp: 'mcp.js', setup: 'agents.js', do: 'agents.js' };
  if (LOCAL[cmd]) {
    const script = path.join(path.dirname(DAEMON), LOCAL[cmd]);
    if (!fs.existsSync(script)) throw new Error(`${script} not found`);
    const raw = process.argv.slice(2);
    const rest = raw.slice(raw.indexOf(cmd) + 1);
    const argv = cmd === 'mcp' ? rest : [cmd, ...rest];
    const child = spawn(process.execPath, [script, ...argv], { stdio: 'inherit', env: { ...process.env, SURF_HOME: HOME, SURF_SESSION: '' } });
    await new Promise((r) => child.on('exit', (code) => { process.exitCode = code ?? 1; r(); }));
    return;
  }

  if (cmd === 'stop' && !readState()) { console.log('not running'); return; }

  let cmds;
  if (cmd === 'batch') {
    const text = args.length ? args.join(' ') : fs.readFileSync(0, 'utf8');
    cmds = splitBatch(text);
    if (flags.continue) cmds.forEach((c) => (c.flags.continue = true));
  } else cmds = [{ cmd, args, flags }];

  const st = await ensureDaemon();
  const { results } = await send(st, cmds);
  print(results, flags.json);
  if (results.some((r) => !r.ok)) process.exitCode = 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === fs.realpathSync(process.argv[1])) {
  main().catch((e) => { process.stderr.write(`error: ${e.message}\n`); process.exitCode = 1; });
}
