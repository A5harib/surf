// Vault integration: Bitwarden (free, default), 1Password SDK/CLI, and local AES-256-GCM fallback.
// Includes Chrome Passwords.csv migration and RFC 6238 TOTP generation.
// Agents never call the password manager directly: Surf looks up domain credentials internally and fills forms.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { HOME } from './paths.js';

const PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WIN = process.platform === 'win32';

// ---- Daemon-wide secret redaction ------------------------------------------
// Every password or TOTP pasted by Surf from Bitwarden/1Password is registered here
// so no subsequent command (snap, html, text, eval, get value) can ever leak it back to an agent.
const REDACTED_SECRETS = new Set();

export function registerRedactedSecret(val) {
  const s = String(val || '');
  if (s.length >= 4) REDACTED_SECRETS.add(s);
}

export function scrubRedactedSecrets(value) {
  if (!REDACTED_SECRETS.size || value === null || value === undefined) return value;
  if (typeof value === 'string') {
    let out = value;
    for (const s of REDACTED_SECRETS) {
      if (out.includes(s)) out = out.split(s).join('[redacted]');
    }
    return out;
  }
  if (Array.isArray(value)) return value.map(scrubRedactedSecrets);
  if (typeof value === 'object') {
    const o = {};
    for (const [k, v] of Object.entries(value)) o[k] = scrubRedactedSecrets(v);
    return o;
  }
  return value;
}

const ALG = 'aes-256-gcm';
const DEFAULT_VAULT = 'SurfAgents';

const cfgPath = (home = HOME) => path.join(path.resolve(home), 'onepassword.json');
const localVaultPath = (home = HOME) => path.join(path.resolve(home), 'vault.enc.json');

function readJSON(f) {
  try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; }
}

function writeJSON(f, obj) {
  fs.mkdirSync(path.dirname(f), { recursive: true, mode: 0o700 });
  const tmp = `${f}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, f);
}

// ---- RFC 6238 TOTP generator (zero deps) -----------------------------------

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
function base32Decode(str) {
  const clean = String(str || '').toUpperCase().replace(/[^A-Z2-7]/g, '');
  let bits = 0, val = 0;
  const out = [];
  for (const ch of clean) {
    val = (val << 5) | B32.indexOf(ch);
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      out.push((val >>> bits) & 0xff);
    }
  }
  return Buffer.from(out);
}

export function generateTotp(secretOrUri, nowMs = Date.now()) {
  if (!secretOrUri) return null;
  let secret = secretOrUri;
  let period = 30;
  let digits = 6;
  if (/^otpauth:\/\//i.test(secretOrUri)) {
    try {
      const u = new URL(secretOrUri);
      secret = u.searchParams.get('secret') || '';
      period = Number(u.searchParams.get('period')) || 30;
      digits = Number(u.searchParams.get('digits')) || 6;
    } catch { return null; }
  }
  const key = base32Decode(secret);
  if (!key.length) return null;
  const counter = Math.floor(nowMs / 1000 / period);
  const buf = Buffer.alloc(8);
  buf.writeUInt32BE(Math.floor(counter / 0x100000000), 0);
  buf.writeUInt32BE(counter >>> 0, 4);
  const hmac = crypto.createHmac('sha1', key).update(buf).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const code = ((hmac[offset] & 0x7f) << 24) | ((hmac[offset + 1] & 0xff) << 16) | ((hmac[offset + 2] & 0xff) << 8) | (hmac[offset + 3] & 0xff);
  return String(code % (10 ** digits)).padStart(digits, '0');
}

// ---- config ----------------------------------------------------------------

export function loadVaultConfig(home = HOME) {
  const raw = readJSON(cfgPath(home)) || {};
  const tokenEnv = raw.tokenEnv || 'OP_SERVICE_ACCOUNT_TOKEN';
  const token = process.env[tokenEnv] || raw.token || '';
  const bwSession = process.env.BW_SESSION || raw.bwSession || '';
  const mode = raw.mode || (bwSession ? 'bitwarden' : token ? 'sdk' : null);
  const configured = !!(raw.configured || bwSession || token || mode === 'local');
  return {
    configured,
    mode: mode || 'unconfigured',
    vault: raw.vault || process.env.SURF_OP_VAULT || DEFAULT_VAULT,
    email: raw.email || process.env.SURF_EMAIL || '',
    tokenEnv,
    hasToken: !!(token || bwSession),
    token,
    bwSession,
    syncPassphraseItem: raw.syncPassphraseItem || 'surf-sync-master-key',
    importedCount: raw.importedCount || 0,
    updatedAt: raw.updatedAt || null,
    file: cfgPath(home),
  };
}

export function isVaultConfigured(home = HOME) {
  return loadVaultConfig(home).configured;
}

export function configureVault(opts = {}, home = HOME) {
  const cur = readJSON(cfgPath(home)) || {};
  const hasBw = !!(opts.bwSession || process.env.BW_SESSION);
  const hasOp = !!(opts.token || process.env[opts.tokenEnv || cur.tokenEnv || 'OP_SERVICE_ACCOUNT_TOKEN']);
  const next = {
    ...cur,
    configured: true,
    mode: opts.mode || (hasBw ? 'bitwarden' : hasOp ? 'sdk' : 'local'),
    vault: opts.vault || cur.vault || DEFAULT_VAULT,
    email: opts.email !== undefined ? String(opts.email).trim() : (cur.email || ''),
    tokenEnv: opts.tokenEnv || cur.tokenEnv || 'OP_SERVICE_ACCOUNT_TOKEN',
    updatedAt: new Date().toISOString(),
  };
  if (opts.token) next.token = String(opts.token).trim();
  if (opts.bwSession) next.bwSession = String(opts.bwSession).trim();
  if (opts.syncPassphraseItem) next.syncPassphraseItem = String(opts.syncPassphraseItem).trim();
  writeJSON(cfgPath(home), next);
  return loadVaultConfig(home);
}

// ---- local encrypted vault (AES-256-GCM) -----------------------------------

function localKey(home) {
  const seed = process.env.SURF_VAULT_KEY || process.env.OP_SERVICE_ACCOUNT_TOKEN || `surf-local-vault:${path.resolve(home)}`;
  return crypto.createHash('sha256').update(seed).digest();
}

function readLocalItems(home = HOME) {
  const env = readJSON(localVaultPath(home));
  if (!env?.ct) return [];
  try {
    const d = crypto.createDecipheriv(ALG, localKey(home), Buffer.from(env.iv, 'base64'));
    d.setAuthTag(Buffer.from(env.tag, 'base64'));
    const plain = Buffer.concat([d.update(Buffer.from(env.ct, 'base64')), d.final()]).toString('utf8');
    const parsed = JSON.parse(plain);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function writeLocalItems(items, home = HOME) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv(ALG, localKey(home), iv);
  const ct = Buffer.concat([c.update(Buffer.from(JSON.stringify(items), 'utf8')), c.final()]);
  writeJSON(localVaultPath(home), {
    v: 1,
    alg: ALG,
    iv: iv.toString('base64'),
    tag: c.getAuthTag().toString('base64'),
    ct: ct.toString('base64'),
    count: items.length,
    updatedAt: new Date().toISOString(),
  });
}

// ---- domain matching -------------------------------------------------------

export function normalizeDomain(input) {
  let s = String(input || '').trim().toLowerCase();
  if (!s) return '';
  if (/^https?:\/\//.test(s)) {
    try { s = new URL(s).hostname.toLowerCase(); } catch {}
  } else {
    s = s.split('/')[0].split(':')[0];
  }
  return s.replace(/^www\./, '');
}

function itemMatchesDomain(item, domain) {
  const target = normalizeDomain(domain);
  if (!target) return false;
  const urls = [item.url, ...(item.urls || [])].filter(Boolean).map(normalizeDomain);
  const title = normalizeDomain(item.title || item.name || '');
  return urls.some((u) => u === target || u.endsWith(`.${target}`) || target.endsWith(`.${u}`)) || title === target;
}

// ---- 1Password SDK client (lazy loaded) ------------------------------------

const sdkClients = new Map();
async function getSdkClient(cfg) {
  if (!cfg.token) return null;
  if (sdkClients.has(cfg.token)) return sdkClients.get(cfg.token);
  let sdk;
  try {
    sdk = await import('@1password/sdk');
  } catch {
    return null;
  }
  const client = await sdk.createClient({
    auth: cfg.token,
    integrationName: 'surf-cli',
    integrationVersion: '0.1.0',
  });
  sdkClients.set(cfg.token, client);
  return client;
}

async function resolveVaultId(client, vaultName) {
  const vaults = await client.vaults.list();
  const list = Array.isArray(vaults) ? vaults : [...vaults];
  const hit = list.find((v) => v.title?.toLowerCase() === vaultName.toLowerCase() || v.id === vaultName);
  return hit ? hit.id : (list[0]?.id || null);
}

// ---- Bitwarden CLI (`bw`) helper -------------------------------------------
// Resolves bundled @bitwarden/cli inside surf's own node_modules first so `bw` ships with surf.
export function findBwBinary(home = HOME) {
  const names = WIN ? ['bw.exe', 'bw.cmd', 'bw'] : ['bw'];
  const candidates = [
    path.join(PKG_ROOT, 'bin'),
    path.join(PKG_ROOT, 'node_modules', '.bin'),
    path.join(path.resolve(home), 'bin'),
  ];
  for (const dir of candidates) {
    for (const n of names) {
      const p = path.join(dir, n);
      if (fs.existsSync(p)) return p;
    }
  }
  return 'bw';
}

function runBw(args, { bwSession = '', timeout = 8000 } = {}) {
  const bin = findBwBinary();
  const env = bwSession ? { ...process.env, BW_SESSION: bwSession } : process.env;
  const isCmd = WIN && /\.cmd$/i.test(bin);
  return execFileSync(isCmd ? 'cmd.exe' : bin, isCmd ? ['/d', '/s', '/c', bin, ...args] : args, {
    encoding: 'utf8',
    timeout,
    windowsHide: true,
    env,
  });
}

export function bwCliAvailable() {
  const bin = findBwBinary();
  if (bin !== 'bw' && fs.existsSync(bin)) return true;
  try {
    runBw(['--version'], { timeout: 6000 });
    return true;
  } catch {
    return false;
  }
}

export function detectBitwardenCli(bwSession = '') {
  try {
    const out = runBw(['status'], { bwSession, timeout: 4000 });
    const st = JSON.parse(out || '{}');
    return {
      installed: true,
      binary: findBwBinary(),
      status: st.status || 'unauthenticated',
      unlocked: st.status === 'unlocked',
      email: st.userEmail || '',
    };
  } catch {
    return { installed: false, binary: null, status: 'missing', unlocked: false, email: '' };
  }
}

function bwCliLookup(domain, bwSession = '') {
  try {
    const target = normalizeDomain(domain);
    const out = runBw(['list', 'items', '--search', target], { bwSession, timeout: 8000 });
    const list = JSON.parse(out || '[]');
    const hit = list.find((i) => i.type === 1 && itemMatchesDomain({
      title: i.name,
      urls: (i.login?.uris || []).map((u) => u.uri),
    }, domain));
    if (!hit?.login) return null;
    return {
      source: 'bitwarden',
      id: hit.id,
      title: hit.name,
      url: hit.login.uris?.[0]?.uri || domain,
      username: hit.login.username || '',
      password: hit.login.password || '',
      totp: hit.login.totp ? generateTotp(hit.login.totp) : null,
    };
  } catch {
    return null;
  }
}

function bwCliSave(clean, bwSession = '') {
  try {
    const payload = JSON.stringify({
      type: 1,
      name: clean.title,
      notes: clean.note || null,
      login: {
        uris: clean.url ? [{ match: null, uri: clean.url }] : [],
        username: clean.username,
        password: clean.password,
        totp: clean.totpSecret || null,
      },
    });
    const encoded = Buffer.from(payload, 'utf8').toString('base64');
    runBw(['create', 'item', encoded], { bwSession, timeout: 8000 });
    return true;
  } catch {
    return false;
  }
}

// ---- 1Password CLI (`op`) helper -------------------------------------------

function opCliAvailable() {
  try {
    execFileSync('op', ['--version'], { stdio: 'ignore', timeout: 2000, windowsHide: true });
    return true;
  } catch {
    return false;
  }
}

function opCliLookup(domain, vaultName) {
  try {
    const out = execFileSync('op', ['item', 'list', '--vault', vaultName, '--categories', 'Login', '--format', 'json'], {
      encoding: 'utf8',
      timeout: 8000,
      windowsHide: true,
    });
    const list = JSON.parse(out || '[]');
    const hit = list.find((i) => itemMatchesDomain({
      title: i.title,
      urls: (i.urls || []).map((u) => u.href || u),
    }, domain));
    if (!hit) return null;
    const full = JSON.parse(execFileSync('op', ['item', 'get', hit.id, '--vault', vaultName, '--format', 'json'], {
      encoding: 'utf8',
      timeout: 8000,
      windowsHide: true,
    }));
    const field = (id) => (full.fields || []).find((f) => f.id === id || f.purpose === id.toUpperCase())?.value || '';
    const totpField = (full.fields || []).find((f) => f.type === 'OTP');
    return {
      source: 'op-cli',
      id: full.id,
      title: full.title,
      url: hit.urls?.[0]?.href || domain,
      username: field('username'),
      password: field('password'),
      totp: totpField?.totp || generateTotp(totpField?.value) || null,
    };
  } catch {
    return null;
  }
}

// ---- public vault API ------------------------------------------------------

export async function lookupCredential(domain, home = HOME) {
  const cfg = loadVaultConfig(home);
  if (!cfg.configured) return null;

  // 1. Bitwarden CLI (free, default).
  if (cfg.mode === 'bitwarden' && bwCliAvailable()) {
    const hit = bwCliLookup(domain, cfg.bwSession);
    if (hit) return hit;
  }

  // 2. Try @1password/sdk if token is available.
  if (cfg.mode === 'sdk' && cfg.token) {
    try {
      const client = await getSdkClient(cfg);
      if (client) {
        const vaultId = await resolveVaultId(client, cfg.vault);
        if (vaultId) {
          const items = await client.items.list(vaultId);
          const list = Array.isArray(items) ? items : [...items];
          const hit = list.find((i) => itemMatchesDomain({
            title: i.title,
            urls: (i.websites || []).map((w) => w.url),
          }, domain));
          if (hit) {
            const full = await client.items.get(vaultId, hit.id);
            const f = (id) => (full.fields || []).find((x) => x.id === id || x.title?.toLowerCase() === id)?.value || '';
            const otp = (full.fields || []).find((x) => x.fieldType === 'Totp' || x.id === 'totp');
            return {
              source: '1password-sdk',
              id: full.id,
              title: full.title,
              url: full.websites?.[0]?.url || domain,
              username: f('username'),
              password: f('password'),
              totp: otp?.details?.content?.code || generateTotp(otp?.value) || null,
            };
          }
        }
      }
    } catch {}
  }

  // 2. Try `op` CLI if mode is cli.
  if (cfg.mode === 'cli' && opCliAvailable()) {
    const hit = opCliLookup(domain, cfg.vault);
    if (hit) return hit;
  }

  // 3. Fallback to local encrypted vault (fast, ~1ms, also caches Chrome CSV imports).
  const items = readLocalItems(home);
  const hit = items.find((i) => itemMatchesDomain(i, domain));
  if (!hit) return null;
  return {
    source: cfg.mode === 'sdk' ? '1password-cache' : 'local-vault',
    id: hit.id,
    title: hit.title || hit.name || domain,
    url: hit.url || domain,
    username: hit.username || '',
    password: hit.password || '',
    totp: hit.totpSecret ? generateTotp(hit.totpSecret) : null,
  };
}

export async function saveCredential(entry, home = HOME) {
  const cfg = loadVaultConfig(home);
  const clean = {
    id: entry.id || crypto.randomUUID(),
    title: String(entry.title || entry.name || normalizeDomain(entry.url) || 'Login').trim(),
    url: String(entry.url || '').trim(),
    username: String(entry.username || '').trim(),
    password: String(entry.password || ''),
    note: String(entry.note || '').trim(),
    totpSecret: String(entry.totpSecret || '').trim(),
    updatedAt: new Date().toISOString(),
  };

  let pushedTo1Password = false;
  if (cfg.mode === 'bitwarden' && bwCliAvailable()) {
    pushedTo1Password = bwCliSave(clean, cfg.bwSession);
  } else if (cfg.mode === 'sdk' && cfg.token) {
    try {
      const client = await getSdkClient(cfg);
      if (client) {
        const vaultId = await resolveVaultId(client, cfg.vault);
        if (vaultId) {
          await client.items.create({
            title: clean.title,
            category: 'Login',
            vaultId,
            websites: clean.url ? [{ url: clean.url, label: 'website', autofillBehavior: 'AnywhereOnWebsite' }] : [],
            fields: [
              { id: 'username', title: 'username', fieldType: 'Text', value: clean.username },
              { id: 'password', title: 'password', fieldType: 'Concealed', value: clean.password },
              ...(clean.totpSecret ? [{ id: 'totp', title: 'one-time password', fieldType: 'Totp', value: clean.totpSecret }] : []),
            ],
            notes: clean.note || undefined,
          });
          pushedTo1Password = true;
        }
      }
    } catch {}
  }

  // Always mirror in the encrypted local vault so lookups stay instant and offline-capable.
  const items = readLocalItems(home);
  const dom = normalizeDomain(clean.url || clean.title);
  const idx = items.findIndex((i) => normalizeDomain(i.url || i.title) === dom && i.username === clean.username);
  if (idx >= 0) items[idx] = { ...items[idx], ...clean, id: items[idx].id };
  else items.push(clean);
  writeLocalItems(items, home);

  return { ok: true, id: clean.id, pushedTo1Password, count: items.length };
}

// Retrieve or generate a stable sync passphrase from 1Password / local vault.
export async function getSyncPassphrase(home = HOME) {
  const cfg = loadVaultConfig(home);
  if (!cfg.configured) return null;
  const hit = await lookupCredential(cfg.syncPassphraseItem, home);
  if (hit?.password) return hit.password;
  const generated = crypto.randomBytes(24).toString('base64url');
  await saveCredential({
    title: cfg.syncPassphraseItem,
    url: `https://${cfg.syncPassphraseItem}.local`,
    username: cfg.email || 'surf-sync',
    password: generated,
    note: 'Master encryption key for surf encrypted CDP session sync.',
  }, home);
  return generated;
}

let bwCountCache = { at: 0, count: null };
export function bwItemCount(bwSession = '') {
  if (bwCountCache.count !== null && Date.now() - bwCountCache.at < 30000) return bwCountCache.count;
  try {
    const out = runBw(['list', 'items'], { bwSession, timeout: 10000 });
    const list = JSON.parse(out || '[]');
    const n = Array.isArray(list) ? list.filter((i) => i.type === 1).length : 0;
    bwCountCache = { at: Date.now(), count: n };
    return n;
  } catch {
    return null;
  }
}

export async function vaultStatus(home = HOME) {
  const cfg = loadVaultConfig(home);
  const localItems = readLocalItems(home);
  const bwInstalled = bwCliAvailable();
  let items = localItems.length;
  if (cfg.configured && cfg.mode === 'bitwarden' && bwInstalled && cfg.bwSession) {
    const n = bwItemCount(cfg.bwSession);
    if (n !== null) items = n;
  }
  let sdkInstalled = false;
  try { await import('@1password/sdk'); sdkInstalled = true; } catch {}
  return {
    configured: cfg.configured,
    mode: cfg.mode,
    vault: cfg.vault,
    email: cfg.email || null,
    hasToken: cfg.hasToken,
    tokenEnv: cfg.tokenEnv,
    bwCliInstalled: bwInstalled,
    sdkInstalled,
    opCliInstalled: opCliAvailable(),
    items,
    importedCount: cfg.importedCount,
    updatedAt: cfg.updatedAt,
  };
}

// ---- Chrome Passwords CSV parser & importer --------------------------------
// Chrome exports CSV with header: name,url,username,password[,note]
export function parseChromeCsv(csvText) {
  const text = String(csvText || '').replace(/^\uFEFF/, '');
  const rows = [];
  let row = [], field = '', inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; }
        else inQuotes = false;
      } else field += ch;
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field); field = '';
    } else if (ch === '\r') {
      continue;
    } else if (ch === '\n') {
      row.push(field); field = '';
      if (row.some((c) => c.length > 0)) rows.push(row);
      row = [];
    } else {
      field += ch;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    if (row.some((c) => c.length > 0)) rows.push(row);
  }
  if (rows.length < 2) return [];
  const header = rows[0].map((h) => h.trim().toLowerCase());
  const idx = (names) => header.findIndex((h) => names.includes(h));
  const iName = idx(['name', 'title']);
  const iUrl = idx(['url', 'website', 'origin']);
  const iUser = idx(['username', 'email', 'login']);
  const iPass = idx(['password']);
  const iNote = idx(['note', 'notes']);
  if (iPass < 0) throw new Error('CSV does not look like a Chrome passwords export (missing "password" column).');

  const out = [];
  const seen = new Set();
  for (const r of rows.slice(1)) {
    const url = (iUrl >= 0 ? r[iUrl] : '') || '';
    const username = (iUser >= 0 ? r[iUser] : '') || '';
    const password = r[iPass] || '';
    if (!password || (!url && !username)) continue;
    const key = `${normalizeDomain(url)}|${username}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      title: (iName >= 0 ? r[iName] : '') || normalizeDomain(url) || 'Chrome Login',
      url,
      username,
      password,
      note: (iNote >= 0 ? r[iNote] : '') || 'Imported from Chrome',
    });
  }
  return out;
}

export async function importChromeCsv(csvOrPath, { home = HOME, isRawCsv = false } = {}) {
  const t0 = performance.now();
  const csvText = isRawCsv ? String(csvOrPath) : fs.readFileSync(path.resolve(csvOrPath), 'utf8');
  const entries = parseChromeCsv(csvText);
  if (!entries.length) return { ok: true, imported: 0, pushedTo1Password: 0, ms: Math.round(performance.now() - t0) };

  const cfg = loadVaultConfig(home);
  if (!cfg.configured) configureVault({ mode: 'local' }, home);

  let pushedTo1Password = 0;
  for (const e of entries) {
    const res = await saveCredential(e, home);
    if (res.pushedTo1Password) pushedTo1Password++;
  }

  // Record import count in config.
  const cur = readJSON(cfgPath(home)) || {};
  cur.importedCount = (cur.importedCount || 0) + entries.length;
  cur.updatedAt = new Date().toISOString();
  writeJSON(cfgPath(home), cur);

  return {
    ok: true,
    imported: entries.length,
    pushedTo1Password,
    totalInVault: readLocalItems(home).length,
    ms: Math.round((performance.now() - t0) * 10) / 10,
  };
}
