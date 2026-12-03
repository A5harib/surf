// Per-profile policy, capability enforcement, scoped agent tokens, upload path allowlists,
// and top-level navigation domain guards.
// Reads <home>/profile.json with an mtime+size cache so warm checks cost ~0ms.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { CAPABILITY_OF, ALIASES, CAPABILITIES } from './spec.js';

// Page-origin capabilities implied by `eval` (since arbitrary JS in the page can do them).
// `upload` (local filesystem) and `admin` (browser/profile lifecycle) are NOT implied by `eval`.
const PAGE_ORIGIN_CAPS = new Set(['read', 'act', 'submit', 'cookies', 'net']);

// Fallback capability map for commands not yet merged into spec/*.json (e.g. parallel Phase 1b lanes).
const FALLBACK_CAPS = {
  fetch: 'net',
  list: 'read',
  has: 'read',
  auth: 'cookies',
  run: 'act',
  agents: 'read',
  'kill-agent': 'admin',
};

const HTTP_METHODS = /^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)$/i;

// mtime cache: resolvedHome -> { exists, mtimeMs, ctimeMs, size, config }
const CACHE = new Map();
// Contexts that already have a domain guard route installed.
const GUARDED_CTX = new WeakSet();

export function profileConfigPath(home) {
  return path.join(home, 'profile.json');
}

export function clearPolicyCache(home) {
  if (home) CACHE.delete(path.resolve(home));
  else CACHE.clear();
}

export function hashToken(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

function readCachedConfig(home) {
  if (!home) return {};
  const key = path.resolve(home);
  const file = profileConfigPath(key);
  let st;
  try {
    st = fs.statSync(file);
  } catch (e) {
    if (e.code === 'ENOENT') {
      CACHE.set(key, { exists: false, mtimeMs: 0, ctimeMs: 0, size: 0, config: {} });
      return {};
    }
    throw e;
  }
  const hit = CACHE.get(key);
  if (hit && hit.exists && hit.mtimeMs === st.mtimeMs && hit.ctimeMs === st.ctimeMs && hit.size === st.size) {
    return hit.config;
  }
  const raw = fs.readFileSync(file, 'utf8');
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    throw new Error(`invalid profile.json at ${file}: ${e.message}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`invalid profile.json at ${file}: expected a JSON object`);
  }
  CACHE.set(key, { exists: true, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, size: st.size, config: parsed });
  return parsed;
}

export function loadProfileConfig(home) {
  const cfg = readCachedConfig(home);
  return structuredClone(cfg);
}

export function saveProfileConfig(home, cfg) {
  const key = path.resolve(home);
  const file = profileConfigPath(key);
  fs.mkdirSync(key, { recursive: true });
  const text = JSON.stringify(cfg, null, 2) + '\n';
  fs.writeFileSync(file, text, { mode: 0o600 });
  try {
    const st = fs.statSync(file);
    CACHE.set(key, { exists: true, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, size: st.size, config: structuredClone(cfg) });
  } catch {
    CACHE.delete(key);
  }
  return file;
}

export function loadPolicy(home) {
  const cfg = readCachedConfig(home);
  return cfg && typeof cfg.policy === 'object' && cfg.policy && !Array.isArray(cfg.policy) ? cfg.policy : {};
}

// ---- domain matching --------------------------------------------------------

export function extractHost(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  if (/^(about|data|blob|javascript|chrome|chrome-extension|devtools):/i.test(trimmed)) return null;
  if (/^file:/i.test(trimmed)) return '';
  let candidate = trimmed;
  if (candidate.startsWith('//')) {
    candidate = 'https:' + candidate;
  } else if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(candidate)) {
    // Relative paths like "/api/me" do not carry a host of their own.
    if (candidate.startsWith('/') || candidate.startsWith('.') || candidate.startsWith('?') || candidate.startsWith('#')) return null;
    candidate = 'https://' + candidate;
  }
  try {
    const u = new URL(candidate);
    return u.hostname.toLowerCase().replace(/\.$/, '');
  } catch {
    return null;
  }
}

export function matchDomain(host, pattern) {
  if (!host || !pattern) return false;
  const h = String(host).toLowerCase().replace(/\.$/, '');
  let p = String(pattern).trim().toLowerCase().replace(/\.$/, '');
  if (!p) return false;
  if (p === '*') return true;
  if (p.startsWith('*.')) p = p.slice(2);
  else if (p.startsWith('.')) p = p.slice(1);
  // Allow users to write a full URL in domain lists by accident.
  if (p.includes('://')) {
    const parsed = extractHost(p);
    if (!parsed) return false;
    p = parsed;
  }
  p = p.split('/')[0].split(':')[0];
  if (!p) return false;
  return h === p || h.endsWith('.' + p);
}

export function isDomainAllowed(rawUrl, rules) {
  if (!rules || typeof rules !== 'object') return { allowed: true };
  const allow = Array.isArray(rules.allow_domains) ? rules.allow_domains.filter(Boolean) : [];
  const deny = Array.isArray(rules.deny_domains) ? rules.deny_domains.filter(Boolean) : [];
  if (!allow.length && !deny.length) return { allowed: true };

  const host = extractHost(rawUrl);
  // Internal schemes (about:blank, data:, relative URLs) have host === null and are allowed.
  if (host === null) return { allowed: true };
  // file:// URLs have host === '' — block if allow_domains is restricted.
  if (host === '') {
    if (allow.length) return { allowed: false, host: rawUrl, reason: 'not in allow_domains' };
    return { allowed: true };
  }

  for (const pat of deny) {
    if (matchDomain(host, pat)) return { allowed: false, host, reason: `matches deny_domains "${pat}"` };
  }
  if (allow.length && !allow.some((pat) => matchDomain(host, pat))) {
    return { allowed: false, host, reason: 'not in allow_domains' };
  }
  return { allowed: true, host };
}

// ---- upload path allowlist --------------------------------------------------

function expandHome(p) {
  const s = String(p);
  if (s === '~') return os.homedir();
  if (s.startsWith('~/') || s.startsWith('~\\')) return path.join(os.homedir(), s.slice(2));
  return s;
}

// Resolve symlinks on the target or its nearest existing ancestor so `..` and symlink escapes are caught.
function resolveReal(p) {
  const abs = path.resolve(expandHome(p));
  try {
    return fs.realpathSync(abs);
  } catch {
    const tail = [];
    let cur = abs;
    while (true) {
      const parent = path.dirname(cur);
      if (parent === cur) return abs;
      tail.unshift(path.basename(cur));
      cur = parent;
      try {
        return path.join(fs.realpathSync(cur), ...tail);
      } catch {}
    }
  }
}

function isPathWithin(targetPath, allowedDir) {
  const realTarget = resolveReal(targetPath);
  const realDir = resolveReal(allowedDir);
  const norm = (x) => (process.platform === 'win32' ? x.toLowerCase() : x);
  const rel = path.relative(norm(realDir), norm(realTarget));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function checkUploadPaths(files, uploadDirs) {
  if (!Array.isArray(uploadDirs) || !uploadDirs.length) return;
  for (const f of files) {
    const ok = uploadDirs.some((dir) => isPathWithin(f, dir));
    if (!ok) throw new Error(`policy refused: upload path not allowed: ${f}`);
  }
}

// ---- capability & token checks ----------------------------------------------

export function resolveCapability(cmd) {
  if (!cmd) return null;
  const canon = ALIASES[cmd] || cmd;
  return CAPABILITY_OF.get(cmd) || CAPABILITY_OF.get(canon) || FALLBACK_CAPS[canon] || null;
}

function capabilityGranted(cap, allowedCaps) {
  if (!Array.isArray(allowedCaps)) return true;
  if (allowedCaps.includes('*')) return true;
  if (!cap) return false;
  if (allowedCaps.includes(cap)) return true;
  // `eval` is a superset of page-origin capabilities (read, act, submit, cookies, net).
  if (PAGE_ORIGIN_CAPS.has(cap) && allowedCaps.includes('eval')) return true;
  return false;
}

function lookupToken(tokens, capToken) {
  if (!tokens || typeof tokens !== 'object' || !capToken || typeof capToken !== 'string') return null;
  const hashBuf = Buffer.from(hashToken(capToken), 'utf8');
  for (const [key, entry] of Object.entries(tokens)) {
    const keyBuf = Buffer.from(key, 'utf8');
    if (keyBuf.length === hashBuf.length && crypto.timingSafeEqual(keyBuf, hashBuf)) {
      return entry;
    }
  }
  return null;
}

function urlForCommand(canonCmd, args = []) {
  if (canonCmd === 'open' || canonCmd === 'fetch') return args[0] || null;
  if (canonCmd === 'request') {
    if (args.length >= 2 && HTTP_METHODS.test(args[0])) return args[1];
    return args[0] || null;
  }
  if (canonCmd === 'tab' && args[0] === 'new' && args[1]) return args[1];
  return null;
}

// Check whether a command is allowed by the profile's policy (and optional scoped token).
// Throws Error("policy refused: ...") on violation; returns { ok: true, requireGate } on success.
export function checkPolicy({ home, agent = '', cmd, args = [], flags = {}, capToken, currentUrl } = {}) {
  const policy = loadPolicy(home);
  const canonCmd = ALIASES[cmd] || cmd;
  // gate set-pin modifies security policy and always requires admin capability.
  const cap = (canonCmd === 'gate' && String((args || [])[0] || '').toLowerCase() === 'set-pin')
    ? 'admin'
    : resolveCapability(cmd);

  // 1. Scoped token verification
  let tokenEntry = null;
  const hasCapToken = capToken !== undefined && capToken !== null && String(capToken).length > 0;
  if (hasCapToken) {
    tokenEntry = lookupToken(policy.tokens, String(capToken));
    if (!tokenEntry) {
      throw new Error('policy refused: missing or invalid scoped token');
    }
    if (Array.isArray(tokenEntry.agents) && tokenEntry.agents.length > 0) {
      if (!agent || !tokenEntry.agents.includes(agent)) {
        throw new Error(`policy refused: token not valid for agent "${agent || '(default)'}"`);
      }
    }
  } else if (policy.require_token) {
    throw new Error('policy refused: missing or invalid scoped token');
  }

  // 2. Capability enforcement (profile policy, then token policy)
  if (Array.isArray(policy.capabilities) && !capabilityGranted(cap, policy.capabilities)) {
    throw new Error(`policy refused: command "${cmd}" requires capability "${cap || 'unknown'}"`);
  }
  if (tokenEntry && Array.isArray(tokenEntry.capabilities) && !capabilityGranted(cap, tokenEntry.capabilities)) {
    throw new Error(`policy refused: token lacks capability "${cap || 'unknown'}" for command "${cmd}"`);
  }

  // 3. Upload directory allowlist enforcement (also covers --secret-file, permitting os.tmpdir() for secret delivery)
  if (canonCmd === 'upload') {
    const files = args.slice(1);
    if (files.length) {
      checkUploadPaths(files, policy.upload_dirs);
      if (tokenEntry && Array.isArray(tokenEntry.upload_dirs)) {
        checkUploadPaths(files, tokenEntry.upload_dirs);
      }
    }
  }
  const secretFile = flags && typeof flags['secret-file'] === 'string' ? flags['secret-file'] : '';
  if (secretFile) {
    if (Array.isArray(policy.upload_dirs) && policy.upload_dirs.length) {
      checkUploadPaths([secretFile], [...policy.upload_dirs, os.tmpdir()]);
    }
    if (tokenEntry && Array.isArray(tokenEntry.upload_dirs) && tokenEntry.upload_dirs.length) {
      checkUploadPaths([secretFile], [...tokenEntry.upload_dirs, os.tmpdir()]);
    }
  }

  // 4. Domain allow/deny enforcement on navigation/request URLs (and optional currentUrl)
  const targetUrl = urlForCommand(canonCmd, args);
  const urlsToCheck = [];
  if (targetUrl) urlsToCheck.push(targetUrl);
  if (currentUrl) urlsToCheck.push(currentUrl);
  for (const u of urlsToCheck) {
    const r1 = isDomainAllowed(u, policy);
    if (!r1.allowed) {
      throw new Error(`policy refused: domain "${r1.host || u}" not allowed (${r1.reason})`);
    }
    if (tokenEntry) {
      const r2 = isDomainAllowed(u, tokenEntry);
      if (!r2.allowed) {
        throw new Error(`policy refused: token does not allow domain "${r2.host || u}" (${r2.reason})`);
      }
    }
  }

  // 5. Confirmation gate matching
  let requireGate = null;
  if (Array.isArray(policy.confirm_before) && policy.confirm_before.length > 0) {
    const matched = policy.confirm_before.find((x) => x === cap || x === canonCmd || x === cmd);
    if (matched) {
      requireGate = { level: 'confirm', rule: matched, cmd: canonCmd, capability: cap };
    }
  }

  return { ok: true, requireGate };
}

// ---- top-level document domain guard ----------------------------------------

export async function installDomainGuard(ctx, home) {
  if (!ctx || typeof ctx.route !== 'function') return false;
  if (GUARDED_CTX.has(ctx)) return false;
  GUARDED_CTX.add(ctx);

  // Delegate to net.js if Lane L has exported installDocumentDomainGuard.
  try {
    const net = await import('./net.js');
    if (typeof net.installDocumentDomainGuard === 'function') {
      await net.installDocumentDomainGuard(ctx, {
        check: (url) => {
          const r = isDomainAllowed(url, loadPolicy(home));
          return r.allowed ? null : (r.reason || 'blocked by domain policy');
        },
      });
      return true;
    }
  } catch {}

  await ctx.route('**/*', async (route) => {
    const req = route.request();
    const isNav = typeof req.isNavigationRequest === 'function' ? req.isNavigationRequest() : false;
    const isDoc = typeof req.resourceType === 'function' ? req.resourceType() === 'document' : false;
    const isSubframe = typeof req.frame === 'function' ? !!req.frame()?.parentFrame?.() : false;
    if (!isNav || !isDoc || isSubframe) return route.continue();

    let policy;
    try {
      policy = loadPolicy(home);
    } catch {
      return route.abort('blockedbyclient');
    }
    const res = isDomainAllowed(req.url(), policy);
    if (!res.allowed) return route.abort('blockedbyclient');
    return route.continue();
  });
  return true;
}

// ---- token minting ----------------------------------------------------------

export function mintToken(home, opts = {}) {
  const token = 'surf_tok_' + crypto.randomBytes(24).toString('hex');
  const hash = hashToken(token);
  const cfg = loadProfileConfig(home);
  cfg.policy = cfg.policy && typeof cfg.policy === 'object' ? { ...cfg.policy } : {};
  cfg.policy.tokens = cfg.policy.tokens && typeof cfg.policy.tokens === 'object' ? { ...cfg.policy.tokens } : {};

  const allowDomains = opts.allowDomains ?? opts.allow_domains;
  const denyDomains = opts.denyDomains ?? opts.deny_domains;
  const uploadDirs = opts.uploadDirs ?? opts.upload_dirs;

  const entry = {
    label: opts.label || '',
    created: new Date().toISOString(),
  };
  if (Array.isArray(opts.agents) && opts.agents.length) entry.agents = [...opts.agents];
  if (Array.isArray(opts.capabilities) && opts.capabilities.length) {
    for (const c of opts.capabilities) {
      if (c !== '*' && !CAPABILITIES.includes(c)) {
        throw new Error(`unknown capability "${c}". Valid: ${CAPABILITIES.join(', ')}`);
      }
    }
    entry.capabilities = [...opts.capabilities];
  }
  if (Array.isArray(allowDomains) && allowDomains.length) entry.allow_domains = [...allowDomains];
  if (Array.isArray(denyDomains) && denyDomains.length) entry.deny_domains = [...denyDomains];
  if (Array.isArray(uploadDirs) && uploadDirs.length) entry.upload_dirs = [...uploadDirs];

  cfg.policy.tokens[hash] = entry;
  saveProfileConfig(home, cfg);
  return token;
}
