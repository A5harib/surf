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

step(WIN ? 'put surf on PATH' : `put surf on PATH (${binDir})`);
const haveExe = fs.existsSync(exe);
if (WIN) {
  // Windows: put this repo's bin/ on the user PATH, so rebuilds take effect without copying.
  // surf.cmd covers machines without the native client (cmd and PowerShell pick .exe first).
  const repoBin = path.join(ROOT, 'bin');
  fs.writeFileSync(path.join(repoBin, 'surf.cmd'), '@node "%~dp0surf.js" %*\r\n');
  // Terminals and editors keep the PATH they started with, so a new PATH entry only shows up
  // after a restart. ~/.local/bin is often on PATH already: a copy there works right away,
  // and scripts/build-client.sh keeps it current.
  const onPathNow = (process.env.PATH || '').split(path.delimiter).some((p) => p && path.resolve(p).toLowerCase() === binDir.toLowerCase());
  const ps = (script) => spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8' });
  if (haveExe && onPathNow) {
    fs.copyFileSync(exe, path.join(binDir, 'surf.exe'));
    fs.rmSync(path.join(binDir, 'surf.app'), { force: true }); // it pointed this copy at the one-file install
    // The client finds the daemon at <exe dir>/../src. Without it, the copy falls back to the folder
    // it was compiled in (another machine's path for the committed build). A junction <binDir>/../src
    // -> this checkout's src works at once in every shell. SURF_DAEMON is the fallback, but only
    // shells started after it is set see it (the Claude app's terminals keep the app's old env).
    const link = path.join(binDir, '..', 'src');
    let linked = false;
    try {
      const st = fs.lstatSync(link, { throwIfNoEntry: false });
      if (st?.isSymbolicLink()) fs.rmSync(link); // our junction from an earlier install, maybe to an old folder
      if (!fs.existsSync(link)) { fs.symlinkSync(path.join(ROOT, 'src'), link, 'junction'); linked = true; }
    } catch {}
    const daemon = path.join(ROOT, 'src', 'daemon.js');
    const r = ps(`[Environment]::SetEnvironmentVariable('SURF_DAEMON', '${daemon.replace(/'/g, "''")}', 'User')`);
    console.log(`copied surf.exe to ${binDir} (already on PATH)${linked ? `, linked ${link} -> ${path.join(ROOT, 'src')}` : `, ${link} is taken, so open terminals need a restart`}${r.status === 0 ? `, set SURF_DAEMON` : ''}`);
  }
  try { fs.rmSync(path.join(binDir, 'surf.cmd')); } catch {}
  // Not setx: it truncates at 1024 chars and folds the system PATH into the user one.
  const userPath = ps("[Environment]::GetEnvironmentVariable('Path','User')").stdout.trim();
  const has = userPath.split(';').some((p) => p && path.resolve(p).toLowerCase() === repoBin.toLowerCase());
  if (has) console.log(`ok, ${repoBin} is already on your user PATH`);
  else {
    const next = (userPath ? userPath.replace(/;+$/, '') + ';' : '') + repoBin;
    const r = ps(`[Environment]::SetEnvironmentVariable('Path', '${next.replace(/'/g, "''")}', 'User')`);
    console.log(r.status === 0 ? `added ${repoBin} to your user PATH. Open a new terminal (restart VS Code) to use "surf".` : `could not update PATH: ${r.stderr}`);
  }
} else {
  fs.mkdirSync(binDir, { recursive: true });
  const target = path.join(binDir, 'surf');
  try { fs.rmSync(target); } catch {}
  fs.chmodSync(path.join(ROOT, 'bin', 'surf.js'), 0o755);
  fs.symlinkSync(haveExe ? exe : path.join(ROOT, 'bin', 'surf.js'), target);
  console.log(`linked ${target}`);
  const onPath = (process.env.PATH || '').split(path.delimiter).some((p) => p && path.resolve(p) === binDir);
  if (!onPath) console.log(`${binDir} is not on PATH. Add to your shell profile: export PATH="${binDir}:$PATH"`);
}

step('teach installed agents');
if (flag('--no-setup')) console.log('skipped (--no-setup)');
else run(process.execPath, [path.join(ROOT, 'src', 'agents.js'), 'setup']);

step('sign in to Surf');
if (flag('--no-setup')) console.log('skipped (--no-setup)');
else {
  const { afterInstall } = await import('../src/onboard.js');
  const { REPO_HOME } = await import('../src/paths.js');
  console.log(afterInstall(process.env.SURF_HOME || REPO_HOME));
}

console.log('\ndone. Try: surf (opens your browser), surf <profile>, surf open example.com, surf snap');
