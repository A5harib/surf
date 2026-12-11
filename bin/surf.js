#!/usr/bin/env node
// Node client. bin/surf.exe (Rust) is the fast one; this is the fallback and the reference.
// No playwright import here: startup cost is what an agent pays per call.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DAEMON, NAME_RE, VALUE_FLAGS, parse, splitBatch, resolve, profileHome, readState, healthy, call, agentName } from '../src/client.js';

export { parse };

// Run as a sibling script with the raw argv, no daemon involved.
const LOCAL = { mcp: 'mcp.js', setup: 'agents.js', do: 'agents.js', profile: 'profiles.js', profiles: 'profiles.js' };

// Index of the first positional command word in raw argv, skipping leading flags and their values.
// Fixes `surf --profile mcp mcp` where raw.indexOf('mcp') would match the --profile value instead.
export function findCmdIndex(argv) {
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') return i + 1 < argv.length ? i + 1 : -1;
    if (a.startsWith('--') && a.length > 2) {
      if (a.includes('=')) continue;
      if (VALUE_FLAGS.has(a.slice(2)) && i + 1 < argv.length && !argv[i + 1].startsWith('--')) i++;
      continue;
    }
    return i;
  }
  return -1;
}

export function localArgv(cmd, raw) {
  const idx = findCmdIndex(raw);
  const rest = idx >= 0 ? raw.slice(idx + 1) : [];
  return LOCAL[cmd] === 'agents.js' ? [cmd, ...rest] : rest;
}

export function resolveEvalInput(cmd, args, flags, readStdin = () => fs.readFileSync(0, 'utf8')) {
  if (cmd !== 'eval' && cmd !== 'js') return args;
  if (flags.file !== undefined) {
    const filePath = typeof flags.file === 'string' ? flags.file : args.shift();
    if (!filePath) throw new Error('missing file path for --file. Example: surf eval --file script.js');
    delete flags.file;
    const abs = path.resolve(filePath);
    if (!fs.existsSync(abs)) throw new Error(`eval --file not found: ${abs}`);
    return [fs.readFileSync(abs, 'utf8')];
  }
  if (args.length === 1 && args[0] === '-') {
    return [readStdin()];
  }
  return args;
}

// In a batch each result is labelled with its command, so `ok` lines can be told apart.
function label(c) {
  const a = c.args[0] === undefined ? '' : ' ' + (c.args[0].length > 40 ? c.args[0].slice(0, 39) + '…' : c.args[0]);
  return `[${c.cmd}${a}]`;
}

function print(results, json, cmds) {
  if (json) { process.stdout.write(JSON.stringify(results.length === 1 ? results[0] : results) + '\n'); return; }
  const many = cmds.length > 1;
  results.forEach((r, i) => {
    const tag = many ? label(cmds[i]) : '';
    if (r.notice) process.stderr.write(`note: ${r.notice}\n`);
    if (r.ok) {
      const out = r.out === undefined || r.out === '' ? '' : typeof r.out === 'string' ? r.out : JSON.stringify(r.out, null, 2);
      if (many) process.stdout.write(out ? `${tag}${out.includes('\n') ? '\n' : ' '}${out}\n` : `${tag}\n`);
      else if (out) process.stdout.write(out + '\n');
    } else {
      process.stderr.write(`error: ${many ? tag + ' ' : ''}${r.error}\n`);
      // A lone word that is not a command may be a profile name the person has not created yet.
      const c = cmds[0];
      if (cmds.length === 1 && typeof r.error === 'string' && r.error.startsWith('unknown command "') && NAME_RE.test(c.cmd) && !c.args.length) {
        process.stderr.write(`to open a profile with that name, create it first: surf profile new ${c.cmd}\n`);
      }
    }
  });
}

async function main() {
  const { args, flags } = parse(process.argv.slice(2));
  let cmd = args.shift();
  if (cmd === 'help' || flags.help) {
    process.stdout.write(fs.readFileSync(path.join(path.dirname(DAEMON), 'help.txt'), 'utf8'));
    return;
  }
  // Bare `surf` opens the browser for the person; `surf <profile>` opens that profile.
  // profiles.js refuses names that are commands, so this never shadows one.
  if (!cmd) cmd = 'show';
  else if (!args.length && flags.profile === undefined && flags.session === undefined && !LOCAL[cmd]
    && NAME_RE.test(cmd) && fs.existsSync(profileHome(cmd))) { flags.profile = cmd; cmd = 'show'; }
  const pick = flags.profile ?? flags.session;
  const paths = resolve(pick);
  delete flags.profile;
  delete flags.session;

  if (LOCAL[cmd]) {
    const script = path.join(path.dirname(DAEMON), LOCAL[cmd]);
    if (!fs.existsSync(script)) throw new Error(`${script} not found`);
    const argv = localArgv(cmd, process.argv.slice(2));
    // Keep SURF_HOME as the base dir (profiles live under it); pass an explicit --profile down by name.
    const env = pick ? { ...process.env, SURF_PROFILE: paths.name, SURF_SESSION: '' } : process.env;
    const child = spawn(process.execPath, [script, ...argv], { stdio: 'inherit', env });
    await new Promise((r) => child.on('exit', (code) => { process.exitCode = code ?? 1; r(); }));
    return;
  }

  // `surf do --agent codex` (local) means something else; only daemon commands take an agent id.
  const agent = agentName(flags.agent);
  delete flags.agent;

  if (cmd === 'stop' || cmd === 'done') {
    const st = readState(paths);
    if (!st || !await healthy(st)) { print([{ ok: true, out: 'not running', ms: 0 }], flags.json, [{ cmd, args, flags }]); return; }
  }
  // status must not boot a browser just to report that none is running.
  if (cmd === 'status') {
    const st = readState(paths);
    if (!st || !await healthy(st)) {
      const out = `browser: not running\nprofile: ${paths.name}\nhome: ${paths.home}`;
      print([{ ok: true, out, ms: 0 }], flags.json, [{ cmd, args, flags }]);
      return;
    }
  }

  let cmds;
  let snapAtEnd = false;
  // `surf act` is shorthand for `surf batch --snap-at-end`: runs actions quietly, returns final snapshot.
  // This is the token-efficient mode similar to T3 Code's browser_run.
  if (cmd === 'act') {
    const text = args.length ? args.join(' ') : fs.readFileSync(0, 'utf8');
    cmds = splitBatch(text);
    cmds.forEach((c) => (c.flags.quiet = true));
    if (flags.continue) cmds.forEach((c) => (c.flags.continue = true));
    // Add snap at end unless --no-snap is passed
    if (!flags['no-snap']) cmds.push({ cmd: 'snap', args: [], flags: {} });
    snapAtEnd = true;
  } else if (cmd === 'batch') {
    const text = args.length ? args.join(' ') : fs.readFileSync(0, 'utf8');
    cmds = splitBatch(text);
    if (flags.continue) cmds.forEach((c) => (c.flags.continue = true));
    // --snap-at-end: run all commands quietly, snap at the end. Reduces token overhead.
    if (flags['snap-at-end']) {
      snapAtEnd = true;
      cmds.forEach((c) => (c.flags.quiet = true));
      cmds.push({ cmd: 'snap', args: [], flags: {} });
    }
  } else {
    const finalArgs = resolveEvalInput(cmd, args, flags);
    cmds = [{ cmd, args: finalArgs, flags }];
  }

  const results = await call(paths, cmds, agent);
  // With --snap-at-end, only print the final snapshot (or errors).
  if (snapAtEnd) {
    const errors = results.filter((r) => !r.ok);
    const snap = results[results.length - 1];
    if (errors.length) {
      print(errors, flags.json, cmds.slice(0, errors.length));
      process.exitCode = 1;
    } else {
      print([snap], flags.json, [cmds[cmds.length - 1]]);
    }
  } else {
    print(results, flags.json, cmds);
    if (results.some((r) => !r.ok)) process.exitCode = 1;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === fs.realpathSync(process.argv[1])) {
  main().catch((e) => { process.stderr.write(`error: ${e.message}\n`); process.exitCode = 1; });
}
