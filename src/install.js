// The second half of the one-file installer (client/src/package.rs unpacked surf and wrote <root>/current):
// PATH, the startup entry, icons, agent instructions, the sign-in page. Takes over from a git checkout install.
// It never touches browser profiles.
//   node install.js --root <dir> [--no-system] [--no-setup]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { REPO_HOME, osUserHome } from './paths.js';

const WIN = process.platform === 'win32';
const same = (a, b) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
const exists = (...p) => fs.existsSync(path.join(...p));
const isCheckoutBin = (d) => exists(d, 'surf.js') && exists(d, '..', 'src', 'daemon.js');

// The user PATH with surf's folder on it once and no git checkout of surf. Entries surf does not own stay as they are.
export function nextPath(userPath, bin, isOld = isCheckoutBin) {
  const keep = String(userPath || '').split(';').filter((p) => p.trim() && !same(p, bin) && !isOld(p));
  return [...keep, bin].join(';');
}

// A program that runs cannot be opened for writing.
const inUse = (exe) => { if (!fs.existsSync(exe)) return false; try { fs.closeSync(fs.openSync(exe, 'r+')); return false; } catch { return true; } };
// Folders of older versions. One that still runs stays until the next install: its code loads parts of itself late.
export function dropOld(root, keep) {
  const app = path.join(root, 'app');
  for (const n of fs.readdirSync(app)) {
    if (n === keep) continue;
    if (inUse(path.join(app, n, WIN ? 'node.exe' : 'node'))) continue;
    try { fs.rmSync(path.join(app, n), { recursive: true, force: true }); } catch {}
  }
  for (const n of fs.readdirSync(path.join(root, 'bin'))) if (/\.(old|new)-\d+$/.test(n)) { try { fs.rmSync(path.join(root, 'bin', n)); } catch {} }
}

const ps = (script) => spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', windowsHide: true });
const q = (s) => `'${String(s).replace(/'/g, "''")}'`;
const userVars = {
  getVar: (n) => ps(`[Environment]::GetEnvironmentVariable('${n}','User')`).stdout.trim(),
  setVar: (n, v) => ps(`[Environment]::SetEnvironmentVariable('${n}', ${v === null ? '$null' : q(v)}, 'User')`).status === 0,
};

// Where an older install ran from, when that was a git checkout: its home/ may hold the profiles.
function oldCheckout(daemon, link) {
  for (const src of [daemon && path.dirname(daemon), link]) {
    try { const r = path.resolve(fs.realpathSync(src), '..'); if (exists(r, 'package.json')) return r; } catch {}
  }
  return null;
}

// The client for shells that were opened before the PATH changed: they still run the copy an older install left here.
function takeOverLocalBin(root, exe) {
  const dir = path.join(os.homedir(), '.local', 'bin'), copy = path.join(dir, 'surf.exe'), link = path.join(dir, '..', 'src');
  if (fs.existsSync(copy)) {
    try { fs.copyFileSync(exe, copy); } catch { fs.renameSync(copy, `${copy}.old-${process.pid}`); fs.copyFileSync(exe, copy); }
    fs.writeFileSync(path.join(dir, 'surf.app'), root + '\n');
    for (const n of fs.readdirSync(dir)) if (/^surf\.exe\.old-\d+$/.test(n)) { try { fs.rmSync(path.join(dir, n)); } catch {} }
  }
  // A junction from scripts/install.js. rmdir takes the link, never what it points to.
  try { if (fs.lstatSync(link).isSymbolicLink() && exists(link, 'daemon.js')) fs.rmdirSync(link); } catch {}
}

// vars: the user's environment variables, replaced in tests.
export function system(root, app, exe, { getVar, setVar } = userVars) {
  const bin = path.dirname(exe);
  if (!WIN) {
    const dir = path.join(os.homedir(), '.local', 'bin'), to = path.join(dir, 'surf');
    fs.mkdirSync(dir, { recursive: true });
    fs.copyFileSync(exe, to + '.new'); fs.chmodSync(to + '.new', 0o755); fs.renameSync(to + '.new', to);
    fs.writeFileSync(path.join(dir, 'surf.app'), root + '\n');
    console.log(`surf is in ${dir}${(process.env.PATH || '').split(':').includes(dir) ? '' : `. Add it to your PATH: export PATH="${dir}:$PATH"`}`);
    return null;
  }
  const daemon = getVar('SURF_DAEMON'), link = path.join(os.homedir(), '.local', 'src');
  const old = oldCheckout(daemon, link);
  let home = process.env.SURF_HOME || getVar('SURF_HOME') || null;
  // An old checkout that kept its profiles inside the repo: keep using them, where they are.
  if (!home && old && !fs.existsSync(osUserHome()) && (exists(old, 'home', 'profiles') || exists(old, 'home', 'profile'))) {
    home = path.join(old, 'home');
    setVar('SURF_HOME', home);
    console.log(`your profiles stay in ${home}`);
  }
  const was = getVar('Path'), next = nextPath(was, bin);
  if (next !== was && !setVar('Path', next)) console.log(`could not change PATH. Add this folder yourself: ${bin}`);
  if (daemon) setVar('SURF_DAEMON', null);
  takeOverLocalBin(root, exe);
  spawnSync(process.execPath, [path.join(app, 'scripts', 'install-icon.mjs')], { stdio: 'ignore', windowsHide: true, env: { ...process.env, SURF_EXE: exe } });
  if (old) console.log(`surf no longer uses ${old}. Nothing in it was changed.`);
  return home;
}

async function main() {
  const argv = process.argv.slice(2), flag = (f) => argv.includes(f);
  const root = path.resolve(argv[argv.indexOf('--root') + 1]);
  const app = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const exe = path.join(root, 'bin', WIN ? 'surf.exe' : 'surf');
  const base = (!flag('--no-system') && system(root, app, exe)) || process.env.SURF_HOME || REPO_HOME;
  process.env.SURF_HOME = base;

  if (!flag('--no-system')) {
    const auto = await import('./remote/autostart.js');
    if (auto.statusAutostart().enabled) auto.enableAutostart(base);
    // The connector keeps running its old code until it restarts.
    const { readRun } = await import('./remote/config.js');
    if (readRun(base)) for (const c of ['stop', 'start']) spawnSync(process.execPath, [path.join(app, 'src', 'remote.js'), c], { stdio: 'ignore', windowsHide: true });
  }
  dropOld(root, path.basename(app));

  if (!flag('--no-setup')) {
    spawnSync(process.execPath, [path.join(app, 'src', 'agents.js'), 'setup'], { stdio: 'ignore', windowsHide: true, env: { ...process.env, PATH: path.dirname(exe) + path.delimiter + process.env.PATH } });
    const { afterInstall } = await import('./onboard.js');
    console.log(afterInstall(base));
  }
  console.log(`\nSurf ${path.basename(app)} is installed. Open a new terminal to use "surf", or click the Surf icon.`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === fs.realpathSync(process.argv[1])) {
  main().catch((e) => { console.error(`error: ${e.message}`); process.exitCode = 1; });
}
