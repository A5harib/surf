#!/usr/bin/env node
// surf profile: Chrome-style profiles. Each one is its own browser with its own logins,
// cookies, saved passwords and daemon, so several can run side by side.
//   surf profile [list] | use <name> | new <name> [--from <name>] | rename <old> <new> | rm <name> --yes | path [name]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { base, CURRENT, NAME_RE, profileName, profileHome, resolve, readState, healthy, call } from './client.js';

const USAGE = `usage:
  surf profile                      list profiles, * marks the one in use
  surf profile use <name>           make <name> the default for every surf call
  surf profile new <name> [--from <name>]   create one, optionally copying logins from another
  surf profile rename <old> <new>
  surf profile rm <name> --yes      delete a profile and its saved logins
  surf profile path [name]          print where a profile lives
  surf --profile <name> <command>   use a profile for one command only
`;

// Chrome rebuilds these; copying them wastes time or carries another browser's locks.
const SKIP = new Set(['SingletonLock', 'SingletonCookie', 'SingletonSocket', 'lockfile', 'DevToolsActivePort',
  'Cache', 'Code Cache', 'GPUCache', 'GrShaderCache', 'ShaderCache', 'DawnCache', 'DawnGraphiteCache', 'DawnWebGPUCache',
  'Crashpad', 'component_crx_cache', 'BrowserMetrics', 'optimization_guide_model_store', 'Safe Browsing']);

function names() {
  let list = [];
  try {
    list = fs.readdirSync(path.join(base(), 'profiles'), { withFileTypes: true })
      .filter((d) => d.isDirectory() && NAME_RE.test(d.name)).map((d) => d.name).sort();
  } catch {}
  return ['default', ...list];
}

const exists = (n) => n === 'default' || fs.existsSync(profileHome(n));

// `surf <name>` opens a profile, so a profile may not be named like a command.
// Every command appears in help.txt as "surf <word>"; aliases are listed here.
function reserved() {
  let help = '';
  try { help = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'help.txt'), 'utf8'); } catch {}
  const words = new Set(['help', 'batch', 'goto', 'navigate', 'go', 'snapshot', 'shot', 'ss', 'js', 'key', 'dblclick', 'rightclick', 'headed', 'headless']);
  for (const m of help.matchAll(/\bsurf ([a-z][a-z-]*)/g)) words.add(m[1]);
  // Aliases written as "surf back | forward | reload" or "show / hide".
  for (const m of help.matchAll(/[|/]\s*([a-z]{3,})\b/g)) words.add(m[1]);
  return words;
}

function needNew(n) {
  need(n);
  if (reserved().has(n.toLowerCase())) throw new Error(`"${n}" is a surf command, so it can't be a profile name. Pick another, e.g. ${n}-profile`);
  return n;
}

async function running(n) {
  const st = readState(resolve(n));
  return !!st && await healthy(st);
}

function need(n, what = 'name') {
  if (!n) throw new Error(`missing ${what}.\n${USAGE}`);
  if (!NAME_RE.test(n)) throw new Error(`bad profile name "${n}". Use letters, digits, dot, dash or underscore (max 40).`);
  return n;
}

function inUse() {
  try { return profileName(); } catch { return 'default'; }
}

function setCurrent(n) {
  fs.mkdirSync(base(), { recursive: true });
  if (n === 'default') fs.rmSync(CURRENT(), { force: true });
  else fs.writeFileSync(CURRENT(), n + '\n');
}

function readCurrentFile() {
  try { return fs.readFileSync(CURRENT(), 'utf8').trim(); } catch { return ''; }
}

const commands = {
  async list() {
    const cur = inUse();
    const all = names();
    const up = await Promise.all(all.map(running));
    const w = Math.max(...all.map((n) => n.length));
    const rows = all.map((n, i) => `${n === cur ? '*' : ' '} ${n.padEnd(w)}  ${up[i] ? 'running' : '       '}  ${profileHome(n)}`);
    const env = process.env.SURF_PROFILE || process.env.SURF_SESSION;
    if (env) rows.push(`(SURF_PROFILE=${env} is set in this shell, so it wins over "surf profile use")`);
    return rows.join('\n');
  },

  async use([n]) {
    need(n);
    if (!exists(n)) throw new Error(`no profile "${n}". Create it: surf profile new ${n}`);
    setCurrent(n);
    const env = process.env.SURF_PROFILE || process.env.SURF_SESSION;
    return `using ${n}` + (env && env !== n ? `\nnote: SURF_PROFILE=${env} is set in this shell and overrides it here` : '');
  },

  async new([n], f) {
    needNew(n);
    if (exists(n)) throw new Error(`profile "${n}" already exists`);
    const home = profileHome(n);
    if (f.from) {
      const src = need(f.from, '--from profile');
      if (!exists(src)) throw new Error(`no profile "${src}" to copy from`);
      // A running Chrome holds its databases open; a copy taken mid-write can come out corrupt.
      if (await running(src)) throw new Error(`profile "${src}" is running. Stop it first: surf --profile ${src} stop`);
      const from = path.join(profileHome(src), 'profile');
      fs.mkdirSync(home, { recursive: true });
      if (fs.existsSync(from)) fs.cpSync(from, path.join(home, 'profile'), { recursive: true, filter: (p) => !SKIP.has(path.basename(p)) });
      return `created ${n} with the logins of ${src}\nuse it: surf profile use ${n}   or once: surf --profile ${n} open <url>`;
    }
    fs.mkdirSync(home, { recursive: true });
    return `created ${n}. Sign in to sites with: surf --profile ${n} show\nuse it: surf profile use ${n}   or once: surf --profile ${n} open <url>`;
  },

  async rename([a, b]) {
    need(a, 'old name'); need(b, 'new name'); needNew(b);
    if (a === 'default' || b === 'default') throw new Error('the default profile cannot be renamed. Copy it instead: surf profile new <name> --from default');
    if (!exists(a)) throw new Error(`no profile "${a}"`);
    if (exists(b)) throw new Error(`profile "${b}" already exists`);
    if (await running(a)) throw new Error(`profile "${a}" is running. Stop it first: surf --profile ${a} stop`);
    fs.renameSync(profileHome(a), profileHome(b));
    if (readCurrentFile() === a) setCurrent(b);
    return `renamed ${a} -> ${b}`;
  },

  async rm([n], f) {
    need(n);
    if (n === 'default') throw new Error('the default profile cannot be removed');
    if (!exists(n)) throw new Error(`no profile "${n}"`);
    // Agents call this too; deleting someone's logins needs an explicit yes.
    if (!f.yes) throw new Error(`this deletes profile "${n}" and every login saved in it (${profileHome(n)}).\nRun again with --yes to confirm: surf profile rm ${n} --yes`);
    if (await running(n)) await call(resolve(n), [{ cmd: 'stop', args: [], flags: {} }]).catch(() => {});
    // Chrome can hold files for a moment after it exits.
    fs.rmSync(profileHome(n), { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
    if (readCurrentFile() === n) setCurrent('default');
    return `removed ${n}`;
  },

  async path([n]) {
    return profileHome(n ? need(n) : inUse());
  },
};

async function main() {
  const argv = process.argv.slice(2);
  const args = [], flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--from') flags.from = argv[++i];
    else if (a.startsWith('--')) flags[a.slice(2)] = true;
    else args.push(a);
  }
  const sub = args.shift() || 'list';
  if (sub === 'help' || flags.help) { process.stdout.write(USAGE); return; }
  const fn = { ls: 'list', switch: 'use', create: 'new', add: 'new', mv: 'rename', remove: 'rm', delete: 'rm' }[sub] || sub;
  if (!Object.hasOwn(commands, fn)) throw new Error(`unknown profile command "${sub}".\n${USAGE}`);
  console.log(await commands[fn](args, flags));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === fs.realpathSync(process.argv[1])) {
  main().catch((e) => { console.error(`error: ${e.message}`); process.exitCode = 1; });
}
