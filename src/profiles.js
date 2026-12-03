#!/usr/bin/env node
// surf profile: Chrome-style profiles. Each one is its own browser with its own logins,
// cookies, saved passwords and daemon, so several can run side by side.
//   surf profile [list] | use <name> | new <name> [--from <name>] [--owner <user>] [--tags a,b]
//                | info [name] | policy [name] [...] | token [name] [...]
//                | rename <old> <new> | rm <name> --yes | path [name]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { base, CURRENT, NAME_RE, profileName, profileHome, resolve, readState, healthy, call } from './client.js';
import { RESERVED_NAMES, CAPABILITIES } from './spec.js';
import { loadProfileConfig, saveProfileConfig, mintToken } from './policy.js';

const USAGE = `usage:
  surf profile                      list profiles, * marks the one in use
  surf profile use <name>           make <name> the default for every surf call
  surf profile new <name> [--from <name>] [--owner <user>] [--tags a,b]
                                    create a profile, optionally copying logins or saving metadata
  surf profile info [name]          show profile metadata, policy rules, and running state
  surf profile policy [name] [--allow-domains a,b] [--deny-domains x,y] [--capabilities read,act] [--upload-dirs d1,d2] [--confirm-before submit] [--require-token on|off]
                                    view or update per-profile policy guardrails
  surf profile token [name] [--label x] [--agents a,b] [--capabilities read,act] [--allow-domains d] [--deny-domains d]
                                    mint a scoped agent token (printed once; only SHA-256 hash stored)
  surf profile rename <old> <new>
  surf profile rm <name> --yes      delete a profile and its saved logins
  surf profile path [name]          print where a profile lives
  surf --profile <name> <command>   use a profile for one command only
`;

// Chrome rebuilds these; copying them wastes time or carries another browser's locks.
const SKIP = new Set(['SingletonLock', 'SingletonCookie', 'SingletonSocket', 'lockfile', 'DevToolsActivePort',
  'Cache', 'Code Cache', 'GPUCache', 'GrShaderCache', 'ShaderCache', 'DawnCache', 'DawnGraphiteCache', 'DawnWebGPUCache',
  'Crashpad', 'component_crx_cache', 'BrowserMetrics', 'optimization_guide_model_store', 'Safe Browsing']);

const PROFILE_VALUE_FLAGS = new Set([
  'from', 'owner', 'tags',
  'allow-domains', 'deny-domains', 'capabilities', 'upload-dirs', 'confirm-before', 'require-token',
  'label', 'agents',
]);

const FALLBACK_RESERVED = new Set([
  'help', 'batch', 'profile', 'profiles', 'mcp', 'setup', 'do',
  'open', 'goto', 'navigate', 'go', 'back', 'forward', 'reload', 'url', 'title', 'tabs', 'tab',
  'snap', 'snapshot', 'find', 'links', 'link', 'text', 'html', 'eval', 'js', 'get', 'is', 'count',
  'console', 'logs', 'network', 'cookies', 'cookie', 'storage',
  'click', 'dblclick', 'rightclick', 'clickxy', 'at', 'fill', 'type', 'press', 'key',
  'select', 'check', 'uncheck', 'hover', 'focus', 'drag', 'upload', 'scroll',
  'screenshot', 'shot', 'ss', 'marks', 'pdf', 'viewport',
  'wait', 'dialog', 'show', 'headed', 'hide', 'headless', 'handoff', 'fedcm', 'status', 'stop', 'done',
]);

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
// Uses RESERVED_NAMES from spec/*.json with a hardcoded fallback if spec/ is missing.
export function reserved() {
  if (RESERVED_NAMES && RESERVED_NAMES.size) return RESERVED_NAMES;
  return FALLBACK_RESERVED;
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

function parseCsv(v) {
  if (v === undefined || v === true) return null;
  const s = String(v).trim();
  if (!s || s === 'none' || s === 'clear') return [];
  return s.split(',').map((x) => x.trim()).filter(Boolean);
}

function parseBoolToggle(v, flagName) {
  const s = String(v).trim().toLowerCase();
  if (s === 'on' || s === 'true' || s === '1') return true;
  if (s === 'off' || s === 'false' || s === '0') return false;
  throw new Error(`--${flagName} must be "on" or "off", got "${v}"`);
}

function validateCapabilities(list) {
  for (const c of list) {
    if (c !== '*' && !CAPABILITIES.includes(c)) {
      throw new Error(`unknown capability "${c}". Valid: ${CAPABILITIES.join(', ')}`);
    }
  }
}

function formatPolicyLines(pol) {
  if (!pol || !Object.keys(pol).length) return ['  (default: unrestricted)'];
  const lines = [];
  if (Array.isArray(pol.capabilities)) lines.push(`  capabilities: ${pol.capabilities.join(', ') || '(none)'}`);
  if (Array.isArray(pol.allow_domains) && pol.allow_domains.length) lines.push(`  allow_domains: ${pol.allow_domains.join(', ')}`);
  if (Array.isArray(pol.deny_domains) && pol.deny_domains.length) lines.push(`  deny_domains: ${pol.deny_domains.join(', ')}`);
  if (Array.isArray(pol.upload_dirs) && pol.upload_dirs.length) lines.push(`  upload_dirs: ${pol.upload_dirs.join(', ')}`);
  if (Array.isArray(pol.confirm_before) && pol.confirm_before.length) lines.push(`  confirm_before: ${pol.confirm_before.join(', ')}`);
  if (pol.require_token) lines.push('  require_token: on');
  const tokens = pol.tokens && typeof pol.tokens === 'object' ? Object.values(pol.tokens) : [];
  if (tokens.length) {
    const labels = tokens.map((t) => t.label || '(unlabeled)').join(', ');
    lines.push(`  tokens: ${tokens.length} (${labels})`);
  }
  return lines.length ? lines : ['  (default: unrestricted)'];
}

function readMetaSafe(home) {
  try { return loadProfileConfig(home); } catch { return {}; }
}

export const commands = {
  async list() {
    const cur = inUse();
    const all = names();
    const up = await Promise.all(all.map(running));
    const w = Math.max(...all.map((n) => n.length));
    const rows = all.map((n, i) => {
      const home = profileHome(n);
      const cfg = readMetaSafe(home);
      const meta = [];
      if (cfg.owner) meta.push(`owner=${cfg.owner}`);
      if (Array.isArray(cfg.tags) && cfg.tags.length) meta.push(`tags=${cfg.tags.join(',')}`);
      const suffix = meta.length ? `  [${meta.join(' ')}]` : '';
      return `${n === cur ? '*' : ' '} ${n.padEnd(w)}  ${up[i] ? 'running' : '       '}  ${home}${suffix}`;
    });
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

  async new([n], f = {}) {
    needNew(n);
    if (exists(n)) throw new Error(`profile "${n}" already exists`);
    const home = profileHome(n);
    let msg;
    if (f.from) {
      const src = need(f.from, '--from profile');
      if (!exists(src)) throw new Error(`no profile "${src}" to copy from`);
      // A running Chrome holds its databases open; a copy taken mid-write can come out corrupt.
      if (await running(src)) throw new Error(`profile "${src}" is running. Stop it first: surf --profile ${src} stop`);
      const from = path.join(profileHome(src), 'profile');
      fs.mkdirSync(home, { recursive: true });
      if (fs.existsSync(from)) fs.cpSync(from, path.join(home, 'profile'), { recursive: true, filter: (p) => !SKIP.has(path.basename(p)) });
      msg = `created ${n} with the logins of ${src}\nuse it: surf profile use ${n}   or once: surf --profile ${n} open <url>`;
    } else {
      fs.mkdirSync(home, { recursive: true });
      msg = `created ${n}. Sign in to sites with: surf --profile ${n} show\nuse it: surf profile use ${n}   or once: surf --profile ${n} open <url>`;
    }
    const meta = {};
    if (f.owner && f.owner !== true) meta.owner = String(f.owner);
    const tags = parseCsv(f.tags);
    if (tags && tags.length) meta.tags = tags;
    if (Object.keys(meta).length) saveProfileConfig(home, meta);
    return msg;
  },

  async info([n], f = {}) {
    const target = n ? need(n) : inUse();
    if (!exists(target)) throw new Error(`no profile "${target}"`);
    const home = profileHome(target);
    const cfg = loadProfileConfig(home);
    const up = await running(target);
    if (f.json) {
      return JSON.stringify({ name: target, running: up, home, ...cfg }, null, 2);
    }
    const lines = [
      `profile: ${target}`,
      `status: ${up ? 'running' : 'stopped'}`,
      `home: ${home}`,
    ];
    if (cfg.owner) lines.push(`owner: ${cfg.owner}`);
    if (Array.isArray(cfg.tags) && cfg.tags.length) lines.push(`tags: ${cfg.tags.join(', ')}`);
    if (Array.isArray(cfg.sites) && cfg.sites.length) lines.push(`sites: ${cfg.sites.join(', ')}`);
    lines.push('policy:');
    lines.push(...formatPolicyLines(cfg.policy));
    return lines.join('\n');
  },

  async policy([n], f = {}) {
    const target = n ? need(n) : inUse();
    if (!exists(target)) throw new Error(`no profile "${target}"`);
    const home = profileHome(target);
    const cfg = loadProfileConfig(home);
    const pol = cfg.policy && typeof cfg.policy === 'object' ? { ...cfg.policy } : {};
    let changed = false;

    if (f['allow-domains'] !== undefined) {
      pol.allow_domains = parseCsv(f['allow-domains']) || [];
      changed = true;
    }
    if (f['deny-domains'] !== undefined) {
      pol.deny_domains = parseCsv(f['deny-domains']) || [];
      changed = true;
    }
    if (f.capabilities !== undefined) {
      const caps = parseCsv(f.capabilities);
      if (caps && caps.length) {
        validateCapabilities(caps);
        pol.capabilities = caps;
      } else {
        delete pol.capabilities;
      }
      changed = true;
    }
    if (f['upload-dirs'] !== undefined) {
      pol.upload_dirs = parseCsv(f['upload-dirs']) || [];
      changed = true;
    }
    if (f['confirm-before'] !== undefined) {
      pol.confirm_before = parseCsv(f['confirm-before']) || [];
      changed = true;
    }
    if (f['require-token'] !== undefined) {
      pol.require_token = f['require-token'] === true ? true : parseBoolToggle(f['require-token'], 'require-token');
      changed = true;
    }

    if (changed) {
      cfg.policy = pol;
      saveProfileConfig(home, cfg);
    }
    if (f.json) return JSON.stringify({ profile: target, policy: pol }, null, 2);
    return `${changed ? 'updated' : 'current'} policy for ${target}:\n${formatPolicyLines(pol).join('\n')}`;
  },

  async token([n], f = {}) {
    const target = n ? need(n) : inUse();
    if (!exists(target)) throw new Error(`no profile "${target}"`);
    const home = profileHome(target);
    const agents = parseCsv(f.agents) || undefined;
    const capabilities = parseCsv(f.capabilities) || undefined;
    if (capabilities && capabilities.length) validateCapabilities(capabilities);
    const allowDomains = parseCsv(f['allow-domains']) || undefined;
    const denyDomains = parseCsv(f['deny-domains']) || undefined;
    const label = f.label && f.label !== true ? String(f.label) : '';
    const tok = mintToken(home, { label, agents, capabilities, allowDomains, denyDomains });
    if (f.json) {
      return JSON.stringify({ profile: target, token: tok, label, agents, capabilities, allow_domains: allowDomains, deny_domains: denyDomains }, null, 2);
    }
    const scope = [
      label && `label=${label}`,
      agents?.length && `agents=${agents.join(',')}`,
      capabilities?.length && `capabilities=${capabilities.join(',')}`,
      allowDomains?.length && `allow_domains=${allowDomains.join(',')}`,
      denyDomains?.length && `deny_domains=${denyDomains.join(',')}`,
    ].filter(Boolean).join('  ');
    return `token: ${tok}\nprofile: ${target}${scope ? `\nscope: ${scope}` : ''}\nnote: save this token now; only its SHA-256 hash is stored in profile.json`;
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

  async rm([n], f = {}) {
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

export function parseProfileArgs(argv) {
  const args = [], flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') { args.push(...argv.slice(i + 1)); break; }
    if (a.startsWith('--') && a.length > 2) {
      const eq = a.indexOf('=');
      if (eq > 0) {
        flags[a.slice(2, eq)] = a.slice(eq + 1);
      } else {
        const name = a.slice(2);
        if (PROFILE_VALUE_FLAGS.has(name) && i + 1 < argv.length && !argv[i + 1].startsWith('--')) flags[name] = argv[++i];
        else flags[name] = true;
      }
    } else {
      args.push(a);
    }
  }
  return { args, flags };
}

async function main() {
  const { args, flags } = parseProfileArgs(process.argv.slice(2));
  const sub = args.shift() || 'list';
  if (sub === 'help' || flags.help) { process.stdout.write(USAGE); return; }
  const fn = { ls: 'list', switch: 'use', create: 'new', add: 'new', mv: 'rename', remove: 'rm', delete: 'rm' }[sub] || sub;
  if (!Object.hasOwn(commands, fn)) throw new Error(`unknown profile command "${sub}".\n${USAGE}`);
  console.log(await commands[fn](args, flags));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === fs.realpathSync(process.argv[1])) {
  main().catch((e) => { console.error(`error: ${e.message}`); process.exitCode = 1; });
}
