#!/usr/bin/env node
// Node client. bin/surf.exe (Rust) is the fast one; this is the fallback and the reference.
// No playwright import here: startup cost is what an agent pays per call.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DAEMON, parse, splitBatch, resolve, readState, healthy, call } from '../src/client.js';

export { parse };

function print(results, json) {
  if (json) { process.stdout.write(JSON.stringify(results.length === 1 ? results[0] : results) + '\n'); return; }
  for (const r of results) {
    if (r.notice) process.stderr.write(`note: ${r.notice}\n`);
    if (r.ok) { if (r.out !== undefined && r.out !== '') process.stdout.write((typeof r.out === 'string' ? r.out : JSON.stringify(r.out, null, 2)) + '\n'); }
    else process.stderr.write(`error: ${r.error}\n`);
  }
}

async function main() {
  const { args, flags } = parse(process.argv.slice(2));
  const cmd = args.shift();
  if (!cmd || cmd === 'help' || flags.help) {
    process.stdout.write(fs.readFileSync(path.join(path.dirname(DAEMON), 'help.txt'), 'utf8'));
    return;
  }
  const paths = resolve(flags.session);
  delete flags.session;

  // Local commands: run a sibling script with the raw argv, no daemon involved.
  const LOCAL = { mcp: 'mcp.js', setup: 'agents.js', do: 'agents.js' };
  if (LOCAL[cmd]) {
    const script = path.join(path.dirname(DAEMON), LOCAL[cmd]);
    if (!fs.existsSync(script)) throw new Error(`${script} not found`);
    const raw = process.argv.slice(2);
    const rest = raw.slice(raw.indexOf(cmd) + 1);
    const argv = cmd === 'mcp' ? rest : [cmd, ...rest];
    const child = spawn(process.execPath, [script, ...argv], { stdio: 'inherit', env: { ...process.env, SURF_HOME: paths.home, SURF_SESSION: '' } });
    await new Promise((r) => child.on('exit', (code) => { process.exitCode = code ?? 1; r(); }));
    return;
  }

  if (cmd === 'stop' && !readState(paths)) { console.log('not running'); return; }
  // status must not boot a browser just to report that none is running.
  if (cmd === 'status') {
    const st = readState(paths);
    if (!st || !await healthy(st)) { console.log(`browser: not running\nhome: ${paths.home}`); return; }
  }

  let cmds;
  if (cmd === 'batch') {
    const text = args.length ? args.join(' ') : fs.readFileSync(0, 'utf8');
    cmds = splitBatch(text);
    if (flags.continue) cmds.forEach((c) => (c.flags.continue = true));
  } else cmds = [{ cmd, args, flags }];

  const results = await call(paths, cmds);
  print(results, flags.json);
  if (results.some((r) => !r.ok)) process.exitCode = 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === fs.realpathSync(process.argv[1])) {
  main().catch((e) => { process.stderr.write(`error: ${e.message}\n`); process.exitCode = 1; });
}
