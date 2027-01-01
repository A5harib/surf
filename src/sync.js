// Encrypted session sync: cookies plus localStorage, pushed to and pulled from one remote row per profile.
// Backends: Supabase (PostgREST), a local folder, or a plain HTTP store. Zero npm dependencies.
//
// Daemon hooks (never throw, cheap when there is nothing to do):
//   isConfigured(home)                       -> boolean, one or two small file reads
//   autoPull(session, profileName, home)     -> { ok, skipped?, pulled?, cookies?, ms, reason?, error? }
//   autoPush(session, profileName, home)     -> { ok, skipped?, pushed?, cookies?, ms, reason?, error? }
// CLI and tests:
//   pushSync(session, { profile, home, force }), pullSync(session, { profile, home, force })
//   syncStatus({ profile, home }), configureSync({ home, ...settings })
//
// Two modes, set by "mode" in sync.json or SURF_SYNC_MODE:
//   shared (default)  one row per profile name; every computer pushes to it and pulls from it, last one wins.
//   device            one row per profile per computer, "<profile>@<host>". A computer only ever writes its own rows,
//                     so no device overwrites another. Nothing is pulled on its own: the home page lists every
//                     device's sessions (listSessions) and opens the one the person picks (pullFrom).
//                     "@<host>" rows hold the encrypted device card: computer model and account email.
//
// Speed: the scrypt key is derived once per daemon and cached. A push exports (~3-5 ms), hashes, and stops
// there when the hash matches the last push. A pull asks for the remote hash only (~80 bytes) and stops there
// when it matches the last pull. Within SURF_SYNC_TTL seconds of the last check, autoPull does no I/O at all.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { HOME } from './paths.js';
import { saveCookieCache } from './engine-http.js';
import { loadVaultConfig } from './onepassword.js';
import { signedInSites } from './sites.js';

const VERSION = 1;
const ALG = 'aes-256-gcm';
const KDF = 'scrypt';
const SCRYPT = { N: 1 << 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const AAD = Buffer.from('surf-sync-v1');
const DEFAULT_TABLE = 'surf_sessions';
const DEFAULT_TTL = 30;
const MAX_VALUE = 512 * 1024;        // one localStorage value bigger than this is skipped
const MAX_ORIGIN = 2 * 1024 * 1024;  // per-origin localStorage budget
const BACKENDS = ['supabase', 'local', 'http'];

const now = () => Date.now();
const since = (t0) => Math.round((performance.now() - t0) * 10) / 10;
const sha256 = (x) => crypto.createHash('sha256').update(x).digest();
const readJSON = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };

// Small JSON files read on every hook call (sync.json, sync-state.json): parsed once, then re-read only
// when the mtime or size changes. A stat is far cheaper than an open on Windows, where a fresh file gets scanned.
const FILES = new Map();
function cachedJSON(f) {
  const st = fs.statSync(f, { throwIfNoEntry: false });
  if (!st) { FILES.delete(f); return null; }
  const hit = FILES.get(f);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.value;
  const value = readJSON(f);
  FILES.set(f, { mtimeMs: st.mtimeMs, size: st.size, value });
  return value;
}

function writeJSON(f, obj, mode = 0o600) {
  fs.mkdirSync(path.dirname(f), { recursive: true });
  const tmp = `${f}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', { mode });
  fs.renameSync(tmp, f);
}

// ---- homes, profiles, config --------------------------------------------------------------

// "default" lives at the base dir; named profiles at <base>/profiles/<name>, sessions at <base>/sessions/<name>.
export function profileOf(home = HOME) {
  const h = path.resolve(home);
  return ['profiles', 'sessions'].includes(path.basename(path.dirname(h))) ? path.basename(h) : 'default';
}
export function baseOf(home) {
  const h = path.resolve(home);
  return ['profiles', 'sessions'].includes(path.basename(path.dirname(h))) ? path.dirname(path.dirname(h)) : h;
}

// Order: env vars, then <home>/sync.json, then <base>/sync.json. Env wins so a CI job can point anywhere.
export function loadConfig(home = HOME) {
  const h = path.resolve(home);
  const files = [path.join(h, 'sync.json'), path.join(baseOf(h), 'sync.json')];
  let file = null, raw = {}, fromBase = false;
  for (let i = 0; i < files.length; i++) { const j = cachedJSON(files[i]); if (j) { file = files[i]; raw = j; fromBase = i === 1 && files[0] !== files[1]; break; } }
  const c = {
    backend: raw.backend,
    url: raw.url || raw.supabaseUrl,
    key: raw.key || raw.supabaseKey,
    table: raw.table,
    dir: raw.dir,
    token: raw.token,
    passphrase: raw.passphrase,
    mode: raw.mode,
    ttl: raw.ttl,
    name: fromBase ? undefined : raw.name,
  };
  const e = process.env;
  if (e.SURF_SYNC_SUPABASE_URL) { c.url = e.SURF_SYNC_SUPABASE_URL; if (!e.SURF_SYNC_BACKEND) c.backend = 'supabase'; }
  if (e.SURF_SYNC_SUPABASE_KEY) c.key = e.SURF_SYNC_SUPABASE_KEY;
  if (e.SURF_SYNC_URL) { c.url = e.SURF_SYNC_URL; if (!e.SURF_SYNC_BACKEND && !e.SURF_SYNC_SUPABASE_URL) c.backend = undefined; }
  if (e.SURF_SYNC_DIR) { c.dir = e.SURF_SYNC_DIR; if (!e.SURF_SYNC_BACKEND && !e.SURF_SYNC_URL && !e.SURF_SYNC_SUPABASE_URL) c.backend = 'local'; }
  if (e.SURF_SYNC_TOKEN) c.token = e.SURF_SYNC_TOKEN;
  if (e.SURF_SYNC_TABLE) c.table = e.SURF_SYNC_TABLE;
  if (e.SURF_SYNC_PASSPHRASE) c.passphrase = e.SURF_SYNC_PASSPHRASE;
  if (e.SURF_SYNC_TTL !== undefined && e.SURF_SYNC_TTL !== '') c.ttl = e.SURF_SYNC_TTL;
  if (e.SURF_SYNC_BACKEND) c.backend = e.SURF_SYNC_BACKEND;
  c.mode = (e.SURF_SYNC_MODE || c.mode) === 'device' ? 'device' : 'shared';

  // file:// URLs are the local backend.
  if (c.url && /^file:/i.test(c.url) && (!c.backend || c.backend === 'local' || c.backend === 'file')) {
    try { c.dir = c.dir || decodeURIComponent(new URL(c.url).pathname).replace(/^\/([A-Za-z]:)/, '$1'); } catch {}
    c.backend = 'local';
  }
  if (c.backend === 'file') c.backend = 'local';
  if (!c.backend) c.backend = c.dir ? 'local' : c.url ? (/supabase\.(co|in)\b/i.test(c.url) || c.key ? 'supabase' : 'http') : undefined;
  c.table = c.table || DEFAULT_TABLE;
  c.ttl = c.ttl === undefined || c.ttl === null || c.ttl === '' || Number.isNaN(Number(c.ttl)) ? DEFAULT_TTL : Math.max(0, Number(c.ttl));
  if (c.dir) c.dir = path.resolve(baseOf(h), c.dir);

  const missing = [];
  if (!c.backend) missing.push('a backend (SURF_SYNC_BACKEND, SURF_SYNC_SUPABASE_URL, SURF_SYNC_DIR or SURF_SYNC_URL)');
  else if (!BACKENDS.includes(c.backend)) missing.push(`a known backend ("${c.backend}" is not one of ${BACKENDS.join(', ')})`);
  else if (c.backend === 'supabase') { if (!c.url) missing.push('the Supabase URL (SURF_SYNC_SUPABASE_URL)'); if (!c.key) missing.push('the Supabase key (SURF_SYNC_SUPABASE_KEY)'); }
  else if (c.backend === 'local' && !c.dir) missing.push('a folder (SURF_SYNC_DIR)');
  else if (c.backend === 'http' && !c.url) missing.push('a URL (SURF_SYNC_URL)');
  if (!c.passphrase) missing.push('a passphrase (SURF_SYNC_PASSPHRASE)');
  c.missing = missing;
  c.configured = missing.length === 0;
  c.file = file;
  c.target = c.backend === 'local' ? `local:${c.dir}` : c.backend === 'supabase' ? `supabase:${String(c.url).replace(/\/+$/, '')}/${c.table}` : `${c.backend}:${c.url}`;
  return c;
}

export function isConfigured(home = HOME) {
  try { return loadConfig(home).configured; } catch { return false; }
}

const notConfigured = (c) => `sync is not set up: missing ${c.missing.join(', ')}. Run "surf sync setup --backend supabase|local ..." or set the SURF_SYNC_* env vars.`;

// sync-state.json is per home. A different backend or target starts from a clean slate.
const statePath = (home) => path.join(path.resolve(home), 'sync-state.json');
function readSyncState(home, target) {
  const s = cachedJSON(statePath(home));
  return s && s.target === target ? { ...s } : { target };
}
function writeSyncState(home, s) {
  const f = statePath(home);
  try {
    writeJSON(f, s);
    const st = fs.statSync(f); // our own write: cache it so the next hook call does not reopen the file
    FILES.set(f, { mtimeMs: st.mtimeMs, size: st.size, value: s });
  } catch {}
}

// ---- crypto ------------------------------------------------------------------------------

// Salt is deterministic per profile name, so the same passphrase on two machines derives the same key
// without a round trip. It also travels in every envelope, which is what decryption uses.
export const saltFor = (profile) => sha256(`surf-sync-salt-v1:${profile}`).subarray(0, 16);

// scrypt costs ~50-100 ms, so it runs once per (passphrase, salt) per process.
const KEYS = new Map();
function keysFor(passphrase, salt) {
  const id = sha256(Buffer.concat([Buffer.from(String(passphrase)), Buffer.from([0]), salt])).toString('hex');
  let k = KEYS.get(id);
  if (!k) {
    const master = crypto.scryptSync(String(passphrase), salt, 32, SCRYPT);
    k = {
      enc: Buffer.from(crypto.hkdfSync('sha256', master, salt, 'surf-sync enc', 32)),
      mac: Buffer.from(crypto.hkdfSync('sha256', master, salt, 'surf-sync mac', 32)),
    };
    KEYS.set(id, k);
  }
  return k;
}
export const keyCacheSize = () => KEYS.size;

export function seal(obj, passphrase, profile) {
  const salt = saltFor(profile);
  const { enc } = keysFor(passphrase, salt);
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv(ALG, enc, iv);
  c.setAAD(AAD);
  const ct = Buffer.concat([c.update(zlib.gzipSync(Buffer.from(JSON.stringify(obj)), { level: 6 })), c.final()]);
  return { v: VERSION, alg: ALG, kdf: KDF, salt, iv, tag: c.getAuthTag(), ct };
}

export function open(env, passphrase) {
  if (env.v !== VERSION || env.alg !== ALG || env.kdf !== KDF) throw new Error(`unsupported vault format (v=${env.v}, ${env.alg}, ${env.kdf}). Update surf on this machine.`);
  const { enc } = keysFor(passphrase, env.salt);
  let plain;
  try {
    const d = crypto.createDecipheriv(ALG, enc, env.iv);
    d.setAAD(AAD);
    d.setAuthTag(env.tag);
    plain = Buffer.concat([d.update(env.ct), d.final()]);
  } catch {
    throw new Error('cannot decrypt the synced session: wrong passphrase, or the vault is corrupted (AES-GCM auth check failed). Check SURF_SYNC_PASSPHRASE matches the machine that pushed it.');
  }
  return JSON.parse(zlib.gunzipSync(plain).toString('utf8'));
}

// Compact wire form: base64 of [v:1][salt:16][iv:12][tag:16][ciphertext]. alg and kdf are implied by v=1.
export function pack(env) {
  return Buffer.concat([Buffer.from([env.v]), env.salt, env.iv, env.tag, env.ct]).toString('base64');
}
export function unpack(str) {
  const s = String(str || '').trim();
  if (s.startsWith('{')) { // JSON envelope with base64 fields, accepted for hand-made vaults
    const j = JSON.parse(s);
    const b = (x) => Buffer.from(x, 'base64');
    return { v: j.v, alg: j.alg, kdf: j.kdf, salt: b(j.salt), iv: b(j.iv), tag: b(j.tag), ct: b(j.ct) };
  }
  const buf = Buffer.from(s, 'base64');
  if (buf.length < 1 + 16 + 12 + 16 || buf[0] !== VERSION) throw new Error('the synced payload is not a surf vault (bad header). Was it written by another tool?');
  return { v: buf[0], alg: ALG, kdf: KDF, salt: buf.subarray(1, 17), iv: buf.subarray(17, 29), tag: buf.subarray(29, 45), ct: buf.subarray(45) };
}

// ---- snapshot: cookies + localStorage -------------------------------------------------------

const SAME_SITE = new Set(['Strict', 'Lax', 'None']);
const PRIORITY = new Set(['Low', 'Medium', 'High']);

// A cookie as Storage.setCookies takes it. Drops what Chrome rejects or computes itself (size, session, sameParty).
function cleanCookie(c, t) {
  if (!c || !c.name || c.value === undefined || c.value === null || c.value === '') return null;
  const expires = !c.session && Number(c.expires) > 0 ? Number(c.expires) : 0;
  if (expires && expires < t) return null; // already expired
  const o = { name: String(c.name), value: String(c.value), domain: String(c.domain || ''), path: c.path || '/' };
  if (!o.domain) return null;
  if (c.secure) o.secure = true;
  if (c.httpOnly) o.httpOnly = true;
  if (SAME_SITE.has(c.sameSite)) o.sameSite = c.sameSite;
  if (expires) o.expires = expires;
  if (PRIORITY.has(c.priority) && c.priority !== 'Medium') o.priority = c.priority;
  if (c.sourceScheme && c.sourceScheme !== 'Unset') o.sourceScheme = c.sourceScheme;
  if (Number.isInteger(c.sourcePort) && c.sourcePort > 0) o.sourcePort = c.sourcePort;
  if (c.partitionKey) o.partitionKey = c.partitionKey;
  return o;
}

const partSite = (p) => (p && typeof p === 'object' ? `${p.topLevelSite}|${p.hasCrossSiteAncestor ? 1 : 0}` : p || '');
const cookieSort = (a, b) => (a.domain < b.domain ? -1 : a.domain > b.domain ? 1 : a.path < b.path ? -1 : a.path > b.path ? 1 : a.name < b.name ? -1 : a.name > b.name ? 1 : partSite(a.partitionKey) < partSite(b.partitionKey) ? -1 : 1);

// The hash covers what a person would call "the session changed". Expiry is bucketed to the day so a site
// that slides its cookie expiry by a second on every request does not force a push each time.
function canonical(snap) {
  const cs = snap.cookies.map((c) => [c.domain, c.path, c.name, c.value, c.httpOnly ? 1 : 0, c.secure ? 1 : 0, c.sameSite || '', partSite(c.partitionKey), c.expires ? Math.floor(c.expires / 86400) : 0]);
  const os_ = Object.keys(snap.origins).sort().map((o) => [o, Object.keys(snap.origins[o]).sort().map((k) => [k, snap.origins[o][k]])]);
  return JSON.stringify([cs, os_]);
}

// Keyed hash (HMAC-SHA-256 with a key derived from the passphrase): deterministic across machines, and it
// leaks nothing about cookie values to whoever can read the remote row.
function hashOf(snap, passphrase, profile) {
  const { mac } = keysFor(passphrase, saltFor(profile));
  return crypto.createHmac('sha256', mac).update(canonical(snap)).digest('hex');
}

const rootOf = (s) => (s && s.root) || s;
// Surf's own home page carries a per-daemon key in its URL, so it means nothing anywhere else.
export const isHomeUrl = (u) => /^http:\/\/127\.0\.0\.1:\d+\/setup\?/i.test(String(u));
const webOrigin = (u) => { try { const x = new URL(u); return /^https?:$/.test(x.protocol) && x.hostname ? x.origin : null; } catch { return null; } };
const withTimeout = (p, ms) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), ms).unref?.())]);

// One browser-level CDP session per Chrome connection, reused for every export and import.
const CDPS = new WeakMap();
async function browserCdp(session) {
  const b = rootOf(session).browser;
  if (!b || !b.isConnected()) throw new Error('the browser is not running');
  let p = CDPS.get(b);
  if (!p) { p = b.newBrowserCDPSession(); CDPS.set(b, p); p.catch(() => CDPS.delete(b)); }
  return p;
}
async function cdpSend(session, method, params) {
  try { return await (await browserCdp(session)).send(method, params); } catch (e) {
    if (!/closed|detached|Target/i.test(e.message)) throw e;
    CDPS.delete(rootOf(session).browser); // stale session: one fresh retry
    return (await browserCdp(session)).send(method, params);
  }
}

function READ_LS() {
  const o = {};
  for (let i = 0; i < localStorage.length; i++) { const k = localStorage.key(i); o[k] = localStorage.getItem(k); }
  return o;
}
function WRITE_LS(items) {
  let n = 0;
  for (const [k, v] of Object.entries(items)) { try { localStorage.setItem(k, v); n++; } catch {} }
  return n;
}

function trimStorage(items) {
  if (!items || typeof items !== 'object') return null;
  const out = {};
  let total = 0;
  for (const k of Object.keys(items).sort()) {
    const v = items[k];
    if (typeof v !== 'string' || v.length > MAX_VALUE) continue;
    total += k.length + v.length;
    if (total > MAX_ORIGIN) break;
    out[k] = v;
  }
  return Object.keys(out).length ? out : null;
}

// Extra origins from profile.json "sites": strings ("x.com", "https://x.com") or objects with url/origin/domain.
function siteOrigins(home) {
  const sites = readJSON(path.join(path.resolve(home), 'profile.json'))?.sites;
  const list = Array.isArray(sites) ? sites : sites && typeof sites === 'object' ? Object.values(sites) : [];
  const out = new Set();
  for (const s of list) {
    const raw = typeof s === 'string' ? s : s && (s.origin || s.url || s.domain);
    if (!raw) continue;
    const o = webOrigin(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
    if (o) out.add(o);
  }
  return [...out];
}

// A throwaway tab whose requests are answered locally with a blank page, so the real site is never
// contacted. Lets us read or write localStorage for an origin no tab is on.
async function onBlankOrigins(session, origins, fn) {
  if (!origins.length) return;
  const root = rootOf(session);
  const keepRoot = root.current;
  const page = await root.context.newPage();
  let cdp = null;
  try {
    try {
      cdp = await root.context.newCDPSession(page);
      await cdp.send('Network.setBypassServiceWorker', { bypass: true });
    } catch {}
    await page.route('**/*', (r) => r.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><title>surf sync</title>' }));
    for (const o of origins) {
      try {
        await page.goto(`${o}/__surf_sync__`, { waitUntil: 'domcontentloaded', timeout: 10000 });
        await fn(page, o);
      } catch {}
    }
  } finally {
    await cdp?.detach().catch(() => {});
    await page.close({ runBeforeUnload: false }).catch(() => {});
    if (keepRoot && !keepRoot.isClosed()) root.current = keepRoot;
  }
}

// known: origins from the last pushed or pulled snapshot. Their tabs may be closed now, and leaving them
// out would drop their localStorage from the remote copy, so they are read through a blank tab.
export async function exportSnapshot(session, home = HOME, known = []) {
  const t = now() / 1000;
  const [{ cookies = [] }, origins] = await Promise.all([
    cdpSend(session, 'Storage.getCookies', {}),
    (async () => {
      const root = rootOf(session);
      const byOrigin = {};
      const pages = (root.pages?.() || []).filter((p) => !p.isClosed());
      await Promise.all(pages.map(async (p) => {
        const o = webOrigin(p.url());
        if (!o || byOrigin[o] !== undefined) return;
        byOrigin[o] = null; // claim before the await so two tabs on one origin read it once
        byOrigin[o] = trimStorage(await withTimeout(p.evaluate(READ_LS), 1500).catch(() => null));
      }));
      const extra = [...new Set([...known.filter((o) => webOrigin(o) === o), ...siteOrigins(home)])].filter((o) => byOrigin[o] === undefined).sort();
      await onBlankOrigins(session, extra, async (page, o) => { byOrigin[o] = trimStorage(await page.evaluate(READ_LS)); });
      for (const o of Object.keys(byOrigin)) if (!byOrigin[o]) delete byOrigin[o];
      return byOrigin;
    })(),
  ]);
  const clean = cookies.map((c) => cleanCookie(c, t)).filter(Boolean).sort(cookieSort);
  const sorted = {};
  for (const o of Object.keys(origins).sort()) sorted[o] = origins[o];
  const root = rootOf(session);
  const openTabs = (root.pages?.() || []).filter((p) => !p.isClosed()).map((p) => p.url()).filter((u) => /^https?:\/\//i.test(u) && !isHomeUrl(u));
  saveCookieCache(clean, home);
  return { v: 1, cookies: clean, origins: sorted, ...(openTabs.length ? { tabs: [...new Set(openTabs)].slice(0, 12) } : {}) };
}

// Fields an older or newer Chrome may refuse. Used only when a cookie fails as-is.
function stripCookie(c) {
  const o = { ...c };
  delete o.sourcePort; delete o.sourceScheme; delete o.priority;
  if (typeof o.partitionKey === 'string') o.partitionKey = { topLevelSite: o.partitionKey, hasCrossSiteAncestor: false };
  return o;
}

// One Storage.setCookies call for the whole jar. A single bad cookie fails that call, so on failure
// every cookie is retried on its own, then once more without the optional fields.
async function injectCookies(session, cookies) {
  const list = cookies.map((c) => cleanCookie(c, now() / 1000)).filter(Boolean);
  if (!list.length) return { set: 0, failed: [] };
  try {
    await cdpSend(session, 'Storage.setCookies', { cookies: list });
    return { set: list.length, failed: [] };
  } catch {}
  const failed = [];
  const res = await Promise.all(list.map(async (c) => {
    try { await cdpSend(session, 'Storage.setCookies', { cookies: [c] }); return 1; } catch {}
    try { await cdpSend(session, 'Storage.setCookies', { cookies: [stripCookie(c)] }); return 1; } catch (e) {
      failed.push(`${c.name}@${c.domain}: ${String(e.message).split('\n')[0]}`);
      return 0;
    }
  }));
  return { set: res.reduce((a, b) => a + b, 0), failed };
}

async function restoreStorage(session, origins) {
  const want = Object.keys(origins || {}).filter((o) => webOrigin(o) === o);
  if (!want.length) return { origins: 0, keys: 0 };
  const root = rootOf(session);
  let keys = 0, done = 0;
  const open = new Map();
  for (const p of root.pages?.() || []) { const o = webOrigin(p.url()); if (o && !open.has(o) && !p.isClosed()) open.set(o, p); }
  const rest = [];
  await Promise.all(want.map(async (o) => {
    const p = open.get(o);
    if (!p) { rest.push(o); return; }
    const n = await withTimeout(p.evaluate(WRITE_LS, origins[o]), 3000).catch(() => null);
    if (n === null) rest.push(o); else { keys += n; done++; }
  }));
  await onBlankOrigins(session, rest.sort(), async (page, o) => { keys += await page.evaluate(WRITE_LS, origins[o]); done++; });
  return { origins: done, keys };
}

// ---- transport ---------------------------------------------------------------------------

// Keep-alive agents: the daemon lives for minutes, so the second request skips TCP and TLS setup.
const AGENTS = { 'http:': new http.Agent({ keepAlive: true, maxSockets: 4 }), 'https:': new https.Agent({ keepAlive: true, maxSockets: 4 }) };

function request(method, url, { headers = {}, body, timeout = 15000 } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const mod = u.protocol === 'https:' ? https : http;
    const data = body === undefined ? null : Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
    const req = mod.request(u, { method, agent: AGENTS[u.protocol], headers: { ...headers, ...(data ? { 'content-length': data.length } : {}) } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
      res.on('error', reject);
    });
    req.setTimeout(timeout, () => req.destroy(new Error(`${method} ${u.host} timed out after ${timeout} ms`)));
    req.on('error', (e) => reject(new Error(`${method} ${u.origin}${u.pathname}: ${e.message}`)));
    if (data) req.write(data);
    req.end();
  });
}

function httpFail(what, r) {
  let msg = r.body.toString('utf8').slice(0, 300);
  try { const j = JSON.parse(msg); msg = [j.message, j.hint, j.code].filter(Boolean).join(' | ') || msg; } catch {}
  const hint = r.status === 401 || r.status === 403 ? ' Check the key/token.'
    : /PGRST205|42P01|does not exist|Could not find the table/i.test(msg) ? ' Create the table with docs/supabase-sync.sql.' : '';
  return new Error(`${what} failed: HTTP ${r.status}${msg ? ` (${msg})` : ''}.${hint}`);
}

const updatedBy = () => `surf@${deviceId()}`;

function supabaseBackend(c, name) {
  const root = `${String(c.url).replace(/\/+$/, '')}/rest/v1/${encodeURIComponent(c.table)}`;
  const auth = { apikey: c.key, authorization: `Bearer ${c.key}` };
  const row = (select) => `${root}?profile_name=eq.${encodeURIComponent(name)}&select=${select}`;
  const one = async (select, what) => {
    const r = await request('GET', row(select), { headers: { ...auth, accept: 'application/json' } });
    if (r.status < 200 || r.status >= 300) throw httpFail(`supabase ${what}`, r);
    const rows = JSON.parse(r.body.toString('utf8') || '[]');
    return Array.isArray(rows) && rows[0] ? rows[0] : null;
  };
  return {
    async meta() {
      const x = await one('hash,updated_at,cookie_count', 'hash check');
      return x && { hash: x.hash, updatedAt: x.updated_at, cookies: x.cookie_count };
    },
    async get() {
      const x = await one('hash,updated_at,cookie_count,payload_b64', 'download');
      return x && { hash: x.hash, updatedAt: x.updated_at, cookies: x.cookie_count, payload: x.payload_b64 };
    },
    async put({ hash, payload, cookies, origins }) {
      const updatedAt = new Date().toISOString();
      const r = await request('POST', `${root}?on_conflict=profile_name`, {
        headers: { ...auth, 'content-type': 'application/json', prefer: 'resolution=merge-duplicates,return=minimal' },
        body: { profile_name: name, hash, cookie_count: cookies, origin_count: origins, payload_b64: payload, updated_at: updatedAt, updated_by: updatedBy() },
      });
      if (r.status < 200 || r.status >= 300) throw httpFail('supabase upload', r);
      return { updatedAt };
    },
    async list() {
      const get = async (query) => {
        const r = await request('GET', `${root}?${query}`, { headers: { ...auth, accept: 'application/json' } });
        if (r.status < 200 || r.status >= 300) throw httpFail('supabase list', r);
        return JSON.parse(r.body.toString('utf8') || '[]');
      };
      const [rows, cards] = await Promise.all([
        get('select=profile_name,hash,cookie_count,updated_at,updated_by'),
        get('profile_name=like.@*&select=profile_name,payload_b64'),
      ]);
      const payloads = new Map(cards.map((x) => [x.profile_name, x.payload_b64]));
      return rows.map((x) => ({ key: x.profile_name, hash: x.hash, cookies: x.cookie_count, updatedAt: x.updated_at, updatedBy: x.updated_by, payload: payloads.get(x.profile_name) }));
    },
  };
}

function localBackend(c, name) {
  const meta = path.join(c.dir, `${name}.meta.json`);
  const vault = path.join(c.dir, `${name}.vault`);
  return {
    async meta() {
      const m = readJSON(meta);
      return m && { hash: m.hash, updatedAt: m.updated_at, cookies: m.cookie_count };
    },
    async get() {
      const m = readJSON(meta);
      if (!m) return null;
      return { hash: m.hash, updatedAt: m.updated_at, cookies: m.cookie_count, payload: fs.readFileSync(vault, 'utf8') };
    },
    async put({ hash, payload, cookies, origins }) {
      fs.mkdirSync(c.dir, { recursive: true });
      const updatedAt = new Date().toISOString();
      const tmp = `${vault}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, payload, { mode: 0o600 });
      fs.renameSync(tmp, vault); // vault first, then meta: a reader never sees a hash without its payload
      writeJSON(meta, { profile_name: name, hash, cookie_count: cookies, origin_count: origins, updated_at: updatedAt, updated_by: updatedBy() });
      return { updatedAt };
    },
    async list() {
      let files = [];
      try { files = fs.readdirSync(c.dir).filter((f) => f.endsWith('.meta.json')); } catch {}
      return files.map((f) => {
        const key = f.slice(0, -'.meta.json'.length);
        const m = readJSON(path.join(c.dir, f)) || {};
        let payload;
        if (key.startsWith('@')) { try { payload = fs.readFileSync(path.join(c.dir, `${key}.vault`), 'utf8'); } catch {} }
        return { key, hash: m.hash, cookies: m.cookie_count, updatedAt: m.updated_at, updatedBy: m.updated_by, payload };
      });
    },
  };
}

function httpBackend(c, name) {
  const url = `${String(c.url).replace(/\/+$/, '')}/${encodeURIComponent(name)}.vault`;
  const auth = c.token ? { authorization: `Bearer ${c.token}` } : {};
  const hashOfRes = (r) => r.headers['x-surf-hash'] || String(r.headers.etag || '').replace(/^W\//, '').replace(/"/g, '') || null;
  const metaOf = (r) => ({ hash: hashOfRes(r), updatedAt: r.headers['x-surf-updated-at'] || r.headers['last-modified'] || null, cookies: Number(r.headers['x-surf-cookie-count']) || undefined });
  return {
    async meta() {
      const r = await request('HEAD', url, { headers: auth });
      if (r.status === 404) return null;
      if (r.status < 200 || r.status >= 300) throw httpFail('http hash check', r);
      return metaOf(r);
    },
    async get() {
      const r = await request('GET', url, { headers: auth });
      if (r.status === 404) return null;
      if (r.status < 200 || r.status >= 300) throw httpFail('http download', r);
      return { ...metaOf(r), payload: r.body.toString('utf8') };
    },
    async put({ hash, payload, cookies, origins }) {
      const updatedAt = new Date().toISOString();
      const r = await request('PUT', url, {
        headers: { ...auth, 'content-type': 'text/plain', 'x-surf-hash': hash, 'x-surf-cookie-count': String(cookies), 'x-surf-origin-count': String(origins), 'x-surf-updated-at': updatedAt, 'x-surf-updated-by': updatedBy() },
        body: payload,
      });
      if (r.status < 200 || r.status >= 300) throw httpFail('http upload', r);
      return { updatedAt };
    },
  };
}

function backendFor(c, name) {
  if (c.backend === 'supabase') return supabaseBackend(c, name);
  if (c.backend === 'local') return localBackend(c, name);
  if (c.backend === 'http') return httpBackend(c, name);
  throw new Error(`unknown sync backend "${c.backend}"`);
}

// ---- push / pull / status ------------------------------------------------------------------

// This computer's name in row keys. SURF_SYNC_DEVICE lets a test act as two computers.
export const deviceId = () => (process.env.SURF_SYNC_DEVICE || os.hostname()).replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 60);
const rowName = (cfg, profile) => cfg.name || (cfg.mode === 'device' ? `${profile}@${deviceId()}` : profile);

function setup(opts = {}) {
  const home = path.resolve(opts.home || HOME);
  const cfg = loadConfig(home);
  if (!cfg.configured) throw new Error(notConfigured(cfg));
  const name = rowName(cfg, opts.profile || profileOf(home));
  return { home, cfg, name, state: readSyncState(home, cfg.target), backend: backendFor(cfg, name) };
}

const alive = (session) => !!rootOf(session)?.browser?.isConnected?.();

export async function pushSync(session, opts = {}) {
  const t0 = performance.now();
  const { home, cfg, name, state, backend } = setup(opts);
  if (!alive(session)) {
    if (typeof session?.ensure !== 'function') throw new Error('the browser is not running, nothing to push');
    await session.ensure();
  }
  const snap = await exportSnapshot(session, home, (state.knownOrigins || []).slice(0, 25));
  const tExport = since(t0);
  const hash = hashOf(snap, cfg.passphrase, name);
  const cookies = snap.cookies.length, origins = Object.keys(snap.origins).length;
  if (!opts.force && hash === state.lastPushedHash) {
    return { ok: true, skipped: true, reason: 'unchanged since last push', profile: name, backend: cfg.backend, hash, cookies, origins, ms: since(t0) };
  }
  const t1 = performance.now();
  const payload = pack(seal(snap, cfg.passphrase, name));
  const tSeal = since(t1);
  const t2 = performance.now();
  const res = await backend.put({ hash, payload, cookies, origins });
  const tUpload = since(t2);
  if (cfg.mode === 'device') await putDeviceCard(home, cfg).catch(() => {}); // a nicer label, never worth failing a save
  const at = now();
  writeSyncState(home, { ...state, target: cfg.target, knownOrigins: Object.keys(snap.origins), lastPushedHash: hash, lastPulledHash: hash, lastPushAt: at, lastCheckAt: at, remoteUpdatedAt: res.updatedAt });
  return { ok: true, pushed: true, profile: name, backend: cfg.backend, hash, cookies, origins, bytes: payload.length, ms: since(t0), timings: { export: tExport, seal: tSeal, upload: tUpload } };
}

async function applySnapshot(session, snap, home, opts = {}) {
  const ck = await injectCookies(session, snap.cookies || []);
  saveCookieCache(snap.cookies || [], home);
  const ls = await restoreStorage(session, snap.origins || {});
  let restoredTabs = 0;
  if (Array.isArray(snap.tabs) && snap.tabs.length && opts.restoreTabs !== false) {
    const root = rootOf(session);
    const live = (root.pages?.() || []).filter((p) => !p.isClosed());
    const hasRealTabs = live.some((p) => /^https?:\/\//i.test(p.url()));
    if (!hasRealTabs && root.context) {
      for (let idx = 0; idx < snap.tabs.length; idx++) {
        const u = snap.tabs[idx];
        const p = idx === 0 && live[0] ? live[0] : await root.context.newPage();
        await p.goto(u, { waitUntil: 'domcontentloaded', timeout: 8000 }).catch(() => {});
        restoredTabs++;
      }
    }
  }
  return { ck, ls, restoredTabs };
}

export async function pullSync(session, opts = {}) {
  const t0 = performance.now();
  const { home, cfg, name, state, backend } = setup(opts);
  // Nothing pulled yet (or --force): skip the hash check and fetch the row in one request.
  let meta = null;
  if (!opts.force && state.lastPulledHash) {
    meta = await backend.meta();
    const at = now();
    if (!meta) { writeSyncState(home, { ...state, lastCheckAt: at }); return { ok: true, skipped: true, reason: 'nothing pushed yet', profile: name, backend: cfg.backend, ms: since(t0) }; }
    if (meta.hash === state.lastPulledHash) {
      writeSyncState(home, { ...state, lastCheckAt: at, remoteUpdatedAt: meta.updatedAt });
      return { ok: true, skipped: true, reason: 'unchanged since last pull', profile: name, backend: cfg.backend, hash: meta.hash, cookies: meta.cookies, ms: since(t0) };
    }
  }
  const tCheck = since(t0);
  const t1 = performance.now();
  const row = await backend.get();
  const tDownload = since(t1);
  if (!row || !row.payload) {
    writeSyncState(home, { ...state, lastCheckAt: now() });
    return { ok: true, skipped: true, reason: 'nothing pushed yet', profile: name, backend: cfg.backend, ms: since(t0) };
  }
  const t2 = performance.now();
  const snap = open(unpack(row.payload), cfg.passphrase);
  const tOpen = since(t2);
  if (!alive(session)) {
    if (typeof session?.ensure !== 'function') throw new Error('the browser is not running, nowhere to put the session');
    await session.ensure();
  }
  const t3 = performance.now();
  const { ck, ls, restoredTabs } = await applySnapshot(session, snap, home, opts);
  const tInject = since(t3);
  const at = now();
  const knownOrigins = [...new Set([...(state.knownOrigins || []), ...Object.keys(snap.origins || {})])].sort();
  writeSyncState(home, { ...state, target: cfg.target, knownOrigins, lastPulledHash: row.hash, lastPushedHash: row.hash, lastPullAt: at, lastCheckAt: at, remoteUpdatedAt: row.updatedAt });
  const out = { ok: true, pulled: true, profile: name, backend: cfg.backend, hash: row.hash, cookies: ck.set, origins: ls.origins, storageKeys: ls.keys, ...(restoredTabs ? { restoredTabs } : {}), remoteUpdatedAt: row.updatedAt, bytes: row.payload.length, ms: since(t0), timings: { check: tCheck, download: tDownload, decrypt: tOpen, inject: tInject } };
  if (ck.failed.length) out.cookiesFailed = ck.failed;
  return out;
}

// ---- every device's sessions -----------------------------------------------------------------

// What a person calls this computer. Hostnames like DESKTOP-4F2K9 say nothing, the model name does.
let model;
function deviceModel() {
  if (model !== undefined) return model;
  model = '';
  try {
    if (process.platform === 'win32') {
      const out = execFileSync('reg', ['query', 'HKLM\\HARDWARE\\DESCRIPTION\\System\\BIOS', '/v', 'SystemProductName'], { encoding: 'utf8', timeout: 3000, windowsHide: true });
      model = (/REG_SZ\s+(.+)/.exec(out)?.[1] || '').trim();
    } else if (process.platform === 'darwin') model = execFileSync('sysctl', ['-n', 'hw.model'], { encoding: 'utf8', timeout: 3000 }).trim();
  } catch {}
  return model;
}

// Written only when something on it changed, so a normal save stays one request.
const CARDS = new Map();
async function putDeviceCard(home, cfg) {
  const key = `@${deviceId()}`;
  const account = loadVaultConfig(home).email || '';
  const card = { v: 1, model: deviceModel(), platform: process.platform, ...(account ? { account } : {}) };
  const hash = sha256(JSON.stringify(card)).toString('hex');
  if (CARDS.get(cfg.target + key) === hash) return;
  const backend = backendFor(cfg, key);
  const cur = await backend.get();
  if (cur?.payload) {
    try {
      const old = open(unpack(cur.payload), cfg.passphrase);
      if (!card.account && old.account) card.account = old.account; // a profile with no Bitwarden keeps the email another one set
      if (JSON.stringify(old) === JSON.stringify(card)) { CARDS.set(cfg.target + key, hash); return; }
    } catch {}
  }
  await backend.put({ hash, payload: pack(seal(card, cfg.passphrase, key)), cookies: 0, origins: 0 });
  CARDS.set(cfg.target + key, hash);
}

// Which sites each saved session is signed in to. That is inside the encrypted payload, so a row is downloaded and
// opened once per save and the answer (site names and expiry, never a cookie) is kept in session-sites.json.
async function sitesOf(rows, cfg, home) {
  const file = path.join(baseOf(home), 'session-sites.json');
  const old = readJSON(file) || {};
  const next = {};
  let changed = Object.keys(old).length !== rows.length;
  const queue = [...rows];
  await Promise.all(Array.from({ length: 4 }, async () => {
    for (let r; (r = queue.shift());) {
      if (old[r.key]?.hash === r.hash && old[r.key].v === SITES_V) { next[r.key] = old[r.key]; continue; }
      changed = true;
      try {
        const row = await backendFor(cfg, r.key).get();
        next[r.key] = { v: SITES_V, hash: row.hash, sites: signedInSites(open(unpack(row.payload), cfg.passphrase).cookies || []) };
      } catch {} // another passphrase, or gone meanwhile: listed without sites, tried again next time
    }
  }));
  if (changed) { try { writeJSON(file, next); } catch {} }
  return (key) => (next[key]?.sites || []).filter((s) => s.until === null || s.until > now());
}
const SITES_V = 1; // raise when signedInSites learns a new site, so old answers are worked out again

export async function listSessions(home = HOME) {
  const cfg = loadConfig(home);
  if (!cfg.configured) return { configured: false, thisDevice: deviceId(), devices: [] };
  const backend = backendFor(cfg, '');
  if (!backend.list) return { configured: true, thisDevice: deviceId(), devices: [] };
  const devices = new Map();
  const dev = (id) => {
    if (!devices.has(id)) devices.set(id, { id, name: id, account: '', current: id === deviceId(), lastSaved: null, sessions: [] });
    return devices.get(id);
  };
  const rows = await backend.list();
  const sites = await sitesOf(rows.filter((r) => r.cookies && !r.key.startsWith('@')), cfg, home);
  for (const r of rows) {
    const at = r.key.indexOf('@');
    const id = at >= 0 ? r.key.slice(at + 1) : String(r.updatedBy || '').replace(/^surf@/, '') || 'unknown';
    if (at === 0) {
      const d = dev(id);
      try { const c = open(unpack(r.payload), cfg.passphrase); d.name = c.model || id; d.account = c.account || ''; } catch {}
      continue;
    }
    if (!r.cookies) continue; // an empty browser has nothing to open
    const d = dev(id);
    const profile = at > 0 ? r.key.slice(0, at) : r.key;
    const had = d.sessions.find((s) => s.profile === profile); // a computer that moved from shared to device mode has both
    if (had && Date.parse(had.savedAt) >= Date.parse(r.updatedAt)) continue;
    if (had) d.sessions.splice(d.sessions.indexOf(had), 1);
    d.sessions.push({ key: r.key, profile, savedAt: r.updatedAt, sites: sites(r.key) });
  }
  const newest = (a, b) => Date.parse(b || 0) - Date.parse(a || 0);
  for (const d of devices.values()) { d.sessions.sort((a, b) => newest(a.savedAt, b.savedAt)); d.lastSaved = d.sessions[0]?.savedAt || null; }
  return { configured: true, thisDevice: deviceId(), devices: [...devices.values()].filter((d) => d.current || d.sessions.length).sort((a, b) => b.current - a.current || newest(a.lastSaved, b.lastSaved)) };
}

// Load one saved session, from any device, into this profile. Skipped when this profile already holds that exact save.
export async function pullFrom(session, key, opts = {}) {
  const t0 = performance.now();
  const { home, cfg, state } = setup(opts);
  const backend = backendFor(cfg, key);
  if (!opts.force && state.source === key && state.sourceHash) {
    const meta = await backend.meta();
    if (meta?.hash === state.sourceHash) return { ok: true, skipped: true, reason: 'already up to date', from: key, ms: since(t0) };
  }
  const row = await backend.get();
  if (!row?.payload) throw new Error(`no saved session called "${key}"`);
  const snap = open(unpack(row.payload), cfg.passphrase);
  if (!alive(session)) await session.ensure();
  const { ck, ls, restoredTabs } = await applySnapshot(session, snap, home, opts);
  const knownOrigins = [...new Set([...(state.knownOrigins || []), ...Object.keys(snap.origins || {})])].sort();
  writeSyncState(home, { ...state, target: cfg.target, knownOrigins, source: key, sourceHash: row.hash, lastPullAt: now() });
  return { ok: true, pulled: true, from: key, cookies: ck.set, origins: ls.origins, restoredTabs, ...(ck.failed.length ? { cookiesFailed: ck.failed } : {}), ms: since(t0) };
}

// Which saved session a local profile was opened from, if any.
export const sourceOf = (home) => readJSON(statePath(home))?.source || null;

export async function autoPull(session, profileName, home = HOME) {
  const t0 = performance.now();
  try {
    const cfg = loadConfig(home);
    if (!cfg.configured) return { ok: true, skipped: true, reason: 'unconfigured', ms: 0 };
    // Another device's logins only arrive when the person opens them from the home page.
    if (cfg.mode === 'device') return { ok: true, skipped: true, reason: 'device mode', ms: since(t0) };
    const st = readSyncState(home, cfg.target);
    if (cfg.ttl > 0 && st.lastCheckAt && now() - st.lastCheckAt < cfg.ttl * 1000) return { ok: true, skipped: true, reason: 'ttl', ms: since(t0) };
    return await pullSync(session, { profile: profileName, home });
  } catch (e) {
    return { ok: false, error: e?.message || String(e), ms: since(t0) };
  }
}

export async function autoPush(session, profileName, home = HOME) {
  const t0 = performance.now();
  try {
    const cfg = loadConfig(home);
    if (!cfg.configured) return { ok: true, skipped: true, reason: 'unconfigured', ms: 0 };
    if (!alive(session)) return { ok: true, skipped: true, reason: 'browser not running', ms: since(t0) };
    return await pushSync(session, { profile: profileName, home });
  } catch (e) {
    return { ok: false, error: e?.message || String(e), ms: since(t0) };
  }
}

const mask = (s) => (s ? `${String(s).slice(0, 4)}…(${String(s).length})` : undefined);
const ago = (t) => (t ? `${Math.round((now() - t) / 1000)}s ago` : 'never');

export async function syncStatus(opts = {}) {
  const t0 = performance.now();
  const home = path.resolve(opts.home || HOME);
  const cfg = loadConfig(home);
  const name = rowName(cfg, opts.profile || profileOf(home));
  const st = readSyncState(home, cfg.target);
  const out = {
    configured: cfg.configured,
    profile: name,
    backend: cfg.backend || null,
    mode: cfg.mode,
    target: cfg.backend === 'local' ? cfg.dir : cfg.backend === 'supabase' ? `${cfg.url} table ${cfg.table}` : cfg.url || null,
    config: cfg.file || (cfg.backend ? 'env' : null),
    key: cfg.backend === 'supabase' ? mask(cfg.key) : undefined,
    passphrase: cfg.passphrase ? 'set' : 'missing',
    ttl: cfg.ttl,
    lastPush: ago(st.lastPushAt),
    lastPull: ago(st.lastPullAt),
    lastPushedHash: st.lastPushedHash?.slice(0, 12) || null,
    lastPulledHash: st.lastPulledHash?.slice(0, 12) || null,
  };
  if (!cfg.configured) { out.missing = cfg.missing; out.hint = notConfigured(cfg); }
  else if (!opts.offline) {
    try {
      const m = await backendFor(cfg, name).meta();
      out.remote = m ? { hash: m.hash?.slice(0, 12), updatedAt: m.updatedAt, cookies: m.cookies } : null;
      out.inSync = !!m && m.hash === st.lastPulledHash && m.hash === st.lastPushedHash;
    } catch (e) { out.remoteError = e.message; }
  }
  out.ms = since(t0);
  return out;
}

// Writes <home>/sync.json (mode 0600), merged over what is there. --scope base writes <base>/sync.json,
// which every profile under that base falls back to.
export function configureSync(opts = {}) {
  const home = path.resolve(opts.home || HOME);
  const file = path.join(opts.scope === 'base' ? baseOf(home) : home, 'sync.json');
  const cur = readJSON(file) || {};
  const next = { ...cur };
  for (const k of ['backend', 'url', 'key', 'table', 'dir', 'token', 'passphrase', 'ttl', 'name', 'mode']) {
    if (opts[k] !== undefined && opts[k] !== true && opts[k] !== '') next[k] = k === 'ttl' ? Number(opts[k]) : String(opts[k]);
  }
  if (next.backend === 'file') next.backend = 'local';
  if (next.backend && !BACKENDS.includes(next.backend)) throw new Error(`unknown backend "${next.backend}". Use one of: ${BACKENDS.join(', ')}`);
  if (next.dir) next.dir = path.resolve(next.dir);
  writeJSON(file, next);
  const cfg = loadConfig(home);
  return {
    ok: true,
    wrote: file,
    configured: cfg.configured,
    backend: cfg.backend || null,
    ...(cfg.configured ? {} : { missing: cfg.missing }),
    ...(cfg.backend === 'supabase' ? { table: cfg.table, sql: 'docs/supabase-sync.sql creates the table' } : {}),
  };
}
