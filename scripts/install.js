#!/usr/bin/env node
// One-shot install: deps, native client, `surf` on PATH, agent instructions.
// Safe to re-run; re-run after moving this folder or pulling client changes.
//   node scripts/install.js [--no-build] [--no-setup] [--bin <dir>]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WIN = process.platform === 'win32';
const argv = process.argv.slice(2);
const flag = (f) => argv.includes(f);
const bi = argv.indexOf('--bin');
const binDir = path.resolve(bi >= 0 && argv[bi + 1] ? argv[bi + 1] : process.env.SURF_BIN || path.join(os.homedir(), '.local', 'bin'));

const run = (cmd, args, cwd = ROOT) => spawnSync(cmd, args, { cwd, stdio: 'inherit', shell: WIN && !path.isAbsolute(cmd) }).status === 0;
const step = (s) => console.log(`\n> ${s}`);

step('dependencies');
if (fs.existsSync(path.join(ROOT, 'node_modules', 'playwright-core'))) console.log('ok, already installed');
else if (!run('npm', ['install', '--omit=dev'])) { console.error('npm install failed'); process.exit(1); }

step('native client');
const exe = path.join(ROOT, 'bin', WIN ? 'surf.exe' : 'surf');
const cargo = [path.join(os.homedir(), '.cargo', 'bin', WIN ? 'cargo.exe' : 'cargo'), 'cargo'].find((c) => spawnSync(c, ['--version'], { shell: WIN && c === 'cargo' }).status === 0);
if (flag('--no-build')) console.log('skipped (--no-build)');
else if (!cargo) console.log('cargo not found, using the Node client (about 10x slower per call). Install Rust from https://rustup.rs and re-run for the fast one.');
else if (run(cargo, ['build', '--release'], path.join(ROOT, 'client'))) {
  fs.copyFileSync(path.join(ROOT, 'client', 'target', 'release', WIN ? 'surf.exe' : 'surf'), exe);
  if (!WIN) fs.chmodSync(exe, 0o755);
  console.log(`built ${exe}`);
} else console.log('cargo build failed, using the Node client');

step(`put surf on PATH (${binDir})`);
fs.mkdirSync(binDir, { recursive: true });
const haveExe = fs.existsSync(exe);
const target = path.join(binDir, WIN ? (haveExe ? 'surf.exe' : 'surf.cmd') : 'surf');
for (const old of WIN ? ['surf.exe', 'surf.cmd'] : ['surf']) { try { fs.rmSync(path.join(binDir, old)); } catch {} }
if (WIN && haveExe) fs.copyFileSync(exe, target); // the exe finds src/daemon.js through the repo path baked in at build time
else if (WIN) fs.writeFileSync(target, `@node "${path.join(ROOT, 'bin', 'surf.js')}" %*\r\n`);
else { fs.chmodSync(path.join(ROOT, 'bin', 'surf.js'), 0o755); fs.symlinkSync(haveExe ? exe : path.join(ROOT, 'bin', 'surf.js'), target); }
console.log(`wrote ${target}`);
const onPath = (process.env.PATH || '').split(path.delimiter).some((p) => p && path.resolve(p).toLowerCase() === binDir.toLowerCase());
if (!onPath) console.log(WIN
  // Not setx: it truncates at 1024 chars and folds the system PATH into the user one.
  ? `${binDir} is not on PATH. Add it in PowerShell, then open a new terminal:\n  [Environment]::SetEnvironmentVariable('Path', [Environment]::GetEnvironmentVariable('Path','User') + ';${binDir}', 'User')`
  : `${binDir} is not on PATH. Add to your shell profile: export PATH="${binDir}:$PATH"`);

step('teach installed agents');
if (flag('--no-setup')) console.log('skipped (--no-setup)');
else run(process.execPath, [path.join(ROOT, 'src', 'agents.js'), 'setup']);

console.log('\ndone. Try: surf open example.com && surf snap');
