// One browser on all your computers. Every computer linked to a Google account holds the same logins; the account's
// copy lives behind the surf site (site/lib/sessions.js) and is the single source of truth. No database key is on
// this computer: requests are signed with the device key from remote.json, and the site hands out the key that
// decrypts the sessions, which stays in memory.
//
// When it runs (src/daemon.js): before the first browser command, before `surf show` opens the window, after that
// window closes, every few seconds while a headless browser is up, and before the browser stops. While the person's
// own window is open nothing can read or write its logins, so that window syncs when it closes.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { HOME } from './paths.js';
import { readPairing } from './remote/config.js';
import { apiKey, requestSig } from './remote/sign.js';
import { saveCookieCache } from './engine-http.js';
import { signedInSites } from './sites.js';
import { toItems, fromItems, travels, makeBase, originHash, merge, diff } from './merge.js';
import { baseOf, profileOf, cleanCookie, webOrigin, rootOf, withTimeout, cdpSend, injectCookies, onBlankOrigins, READ_LS, WRITE_LS, MAX_VALUE, MAX_ORIGIN, readJSON, writeJSON, seal, open, pack, unpack } from './sync.js';

const MAX_PAYLOAD = 4_000_000;
const MAX_ORIGINS = 60;     // localStorage origins read through a blank tab in one pass
const POLL_MS = 30_000;     // how often a running browser asks whether another computer changed something
const QUIET_PUSH_MS = 60_000; // analytics cookies change all the time: those changes wait this long
const BACKOFF_MS = 60_000;

const baseFile = (home) => path.join(path.resolve(home), 'account-base.json');
const sitesFile = (home) => path.join(baseOf(home), 'account-sites.json');

// -> the pairing, or null. SURF_SYNC_SITE (or "syncSite" in remote.json) points sessions at another copy of the site.
export function linked(home = HOME) {
  const p = readPairing(baseOf(home));
  return p && { ...p, site: process.env.SURF_SYNC_SITE || p.syncSite || p.site };
}

export async function call(pair, route, body = {}) {
  const p = `/v1/device/${route}`, text = JSON.stringify(body), ts = Date.now();
  let r;
  try {
    r = await fetch(new URL(p, pair.site), {
      method: 'POST', body: text, signal: AbortSignal.timeout(20000),
      headers: { 'content-type': 'application/json', 'x-surf-device': pair.deviceId, 'x-surf-ts': String(ts), 'x-surf-sig': requestSig(apiKey(pair.deviceKey), { method: 'POST', path: p, ts, body: text }) },
    });
  } catch (e) { throw new Error(`could not reach ${new URL(pair.site).host} (${e.cause?.code || e.name})`); }
  const j = await r.json().catch(() => ({}));
  if (r.ok) return j;
  const msg = r.status === 401 || r.status === 403 ? 'this computer is no longer linked to your Google account. Run "surf remote connect --force" to link it again'
    : r.status === 404 ? 'the surf site does not store sessions yet' : j.error || `the surf site said HTTP ${r.status}`;
  throw Object.assign(new Error(msg), { status: r.status });
}

const known = new Map(); // device id + site -> { key, account, email }
export async function account(pair) {
  const id = `${pair.deviceId} ${pair.site}`;
  if (!known.has(id)) {
    const a = await call(pair, 'account');
    if (!a.key || !a.account) throw new Error('the surf site does not store sessions yet');
    known.set(id, a);
  }
  return known.get(id);
}

async function fetchRow(pair, acc, profile, rev) {
  const r = await call(pair, 'session/get', { profile, known: rev || undefined });
  if (r.unchanged || !r.rev) return r;
  const snap = open(unpack(r.payload), acc.key), cookies = (snap.cookies || []).filter(travels);
  // Saved before Google logins stayed put: the next sync takes them out of the account's copy.
  return { ...r, snap: { ...snap, cookies }, trim: cookies.length !== (snap.cookies || []).length, payload: undefined };
}

// Site names and addresses per saved profile, so the home page does not download every profile each time.
function noteSites(home, acc, profile, rev, snap) {
  const f = sitesFile(home), c = readJSON(f);
  const all = c?.v === 2 && c.account === acc.account ? c.profiles : {};
  all[profile] = { rev, sites: signedInSites(snap.cookies || []).map((s) => ({ ...s, ...(snap.from?.[s.name] || {}) })) };
  try { writeJSON(f, { v: 2, account: acc.account, profiles: all }); } catch {}
  return all[profile].sites;
}

// -> { email, name, sites: [{ name, url, as: [{ profile, by, at, savedAt }] }], profiles: [name] }, newest save first.
// by and at: the computer a login first came from, and when.
export async function accountView(home = HOME) {
  const pair = linked(home);
  if (!pair) return { linked: false, profiles: [], sites: [] };
  const acc = await account(pair);
  const { sessions } = await call(pair, 'sessions');
  const c = readJSON(sitesFile(home)), cache = c?.v === 2 && c.account === acc.account ? c.profiles : {};
  const lists = new Map();
  for (let i = 0; i < sessions.length; i += 4) {
    await Promise.all(sessions.slice(i, i + 4).map(async (s) => {
      if (cache[s.profile]?.rev === s.rev) { lists.set(s.profile, cache[s.profile].sites); return; }
      const row = await fetchRow(pair, acc, s.profile);
      if (row.snap) lists.set(s.profile, noteSites(home, acc, s.profile, row.rev, row.snap));
    }));
  }
  const sites = new Map();
  for (const s of sessions) for (const x of lists.get(s.profile) || []) {
    if (x.until && x.until < Date.now()) continue;
    if (!sites.has(x.name)) sites.set(x.name, { name: x.name, url: x.url, as: [] });
    sites.get(x.name).as.push({ profile: s.profile, by: x.by || null, at: x.at || null, savedAt: s.savedAt });
  }
  return { linked: true, email: acc.email, name: pair.name, profiles: sessions.map((s) => s.profile), sites: [...sites.values()] };
}

// ---- reading and writing this browser ----------------------------------------------------------

// Origins whose localStorage was written since `since`: Chrome's store logs one META record per write.
export function touchedOrigins(home, since) {
  const dir = path.join(path.resolve(home), 'profile', 'Default', 'Local Storage', 'leveldb');
  const out = new Set();
  try {
    const files = fs.readdirSync(dir).filter((n) => /\.(log|ldb)$/.test(n)).map((n) => path.join(dir, n)).filter((f) => fs.statSync(f).mtimeMs >= since).sort((a, b) => (b.endsWith('.log') ? 1 : 0) - (a.endsWith('.log') ? 1 : 0));
    for (const f of files) for (const m of fs.readFileSync(f).toString('latin1').matchAll(/META:(https?:\/\/[\w.:[\]-]+)(?!\^)/g)) if (webOrigin(m[1]) === m[1]) out.add(m[1]);
  } catch {}
  return [...out];
}

// Too big to carry: left alone on both sides.
function split(items) {
  const keep = {}, skip = [];
  let total = 0;
  for (const k of Object.keys(items || {}).sort()) {
    const n = k.length + items[k].length;
    if (items[k].length > MAX_VALUE || total + n > MAX_ORIGIN) { skip.push(k); continue; }
    total += n; keep[k] = items[k];
  }
  return { keep, skip };
}
const isOwn = (o) => /^http:\/\/127\.0\.0\.1:\d+$/.test(o) && globalThis.__surfSetupUrl?.startsWith(o);

async function readCookies(session) {
  const { cookies = [] } = await cdpSend(session, 'Storage.getCookies', {});
  const t = Date.now() / 1000;
  return cookies.map((c) => cleanCookie(c, t)).filter(Boolean);
}
// extra: origins to read through a blank tab. -> { origins: { origin: items } } for the ones that could be read.
async function readStorage(session, extra = []) {
  const origins = {}, big = new Set();
  const take = (o, items) => { const s = split(items); origins[o] = s.keep; for (const k of s.skip) big.add(`${o}\n${k}`); };
  const seen = new Set();
  await Promise.all((rootOf(session).pages?.() || []).filter((p) => !p.isClosed()).map(async (p) => {
    const o = webOrigin(p.url());
    if (!o || seen.has(o) || isOwn(o)) return;
    seen.add(o);
    const items = await withTimeout(p.evaluate(READ_LS), 1500).catch(() => null);
    if (items) take(o, items);
  }));
  await onBlankOrigins(session, extra.filter((o) => !origins[o] && !isOwn(o)).slice(0, MAX_ORIGINS), async (page, o) => take(o, await page.evaluate(READ_LS)));
  return { origins, big };
}

function EDIT_LS({ set, remove }) {
  for (const k of remove) localStorage.removeItem(k);
  for (const [k, v] of Object.entries(set)) { try { localStorage.setItem(k, v); } catch {} }
}

// blank: may open a tab to reach origins nobody has open. Without it those wait for the next full sync.
async function applyDiff(session, d, { blank }) {
  const gone = d.remove.filter((i) => i.kind === 'c').map(({ cookie: c }) => ({ ...c, expires: 1 }));
  if (gone.length) {
    await cdpSend(session, 'Storage.setCookies', { cookies: gone }).catch(async () => {
      for (const c of gone) await cdpSend(session, 'Storage.setCookies', { cookies: [c] }).catch(() => {});
    });
  }
  const fresh = d.set.filter((i) => i.kind === 'c').map((i) => i.cookie);
  if (fresh.length) await injectCookies(session, fresh);
  const by = new Map(), edit = (o) => { if (!by.has(o)) by.set(o, { set: {}, remove: [] }); return by.get(o); };
  for (const i of d.set) if (i.kind === 'l') edit(i.origin).set[i.key] = i.value;
  for (const i of d.remove) if (i.kind === 'l') edit(i.origin).remove.push(i.key);
  const rest = new Set(by.keys()), written = new Set();
  await Promise.all((rootOf(session).pages?.() || []).filter((p) => !p.isClosed()).map(async (p) => {
    const o = webOrigin(p.url());
    if (!rest.has(o)) return;
    rest.delete(o);
    await withTimeout(p.evaluate(EDIT_LS, by.get(o)), 3000).then(() => written.add(o), () => rest.add(o));
  }));
  if (blank) await onBlankOrigins(session, [...rest], async (page, o) => { await page.evaluate(EDIT_LS, by.get(o)); written.add(o); });
  return { by, written, sites: new Set([...d.set, ...d.remove].filter((i) => i.kind === 'c').map((i) => i.site)) };
}

// ---- sync ------------------------------------------------------------------------------------------

const alive = (s) => !!rootOf(s)?.browser?.isConnected?.();
// Same daemon, no crash since: a cookie that is gone was removed on purpose.
let crashed = false;
export const markCrashed = () => { crashed = true; };
const RUN = `${process.pid}-${Date.now()}`;

const mem = { remote: null, cookies: '', storage: '', pollAt: 0, pushAt: 0, failAt: 0 };
let chain = Promise.resolve();

// when: 'open'   before the first command          'show'   before the person's window opens
//       'window' after that window closed          'tick'   while the browser is up
//       'stop'   before the browser stops          'manual' surf sync
export function syncAccount(session, opts = {}) {
  const run = chain.then(() => syncOnce(session, opts));
  chain = run.catch(() => {});
  return run;
}

async function syncOnce(session, { home = HOME, when = 'manual' } = {}) {
  const started = Date.now(), t0 = performance.now(), ms = () => Math.round(performance.now() - t0);
  const pair = linked(home);
  if (!pair) return { ok: true, skipped: true, reason: 'not linked' };
  const profile = profileOf(home), tick = when === 'tick';
  const graceful = when === 'show' || when === 'stop'; // Chrome is closed properly right after
  let base = readJSON(baseFile(home));
  const hk = base?.hk || crypto.randomBytes(16).toString('hex'); // only this computer compares these hashes
  const closeClean = () => { if (graceful && base && base.run) { base.run = null; writeJSON(baseFile(home), base); } };

  let local = null, poll = true, same = false;
  if (tick) {
    if (!alive(session) || Date.now() - mem.failAt < BACKOFF_MS) return { ok: true, skipped: true };
    const ck = JSON.stringify(await readCookies(session));
    const st = JSON.stringify((await readStorage(session)).origins);
    poll = Date.now() - mem.pollAt > POLL_MS;
    same = ck === mem.cookies && st === mem.storage;
    if (same && !poll) return { ok: true, skipped: true, reason: 'nothing changed' };
  }
  try {
    const acc = await account(pair);
    // Linked to another Google account now: what the old account brought in leaves, it is saved there.
    const moved = base && base.account !== acc.account;
    if (!alive(session)) {
      if (when === 'stop') return { ok: true, skipped: true, reason: 'the browser is not running' };
      const row = base && !moved && !tick ? await fetchRow(pair, acc, profile, base.rev) : null;
      if (when === 'show' && row?.unchanged) return { ok: true, skipped: true, reason: 'nothing changed', ms: ms() };
      await session.ensure();
      if (row?.snap) mem.remote = row;
    }

    const extra = new Set();
    if (!tick) {
      const have = mem.remote?.account === acc.account ? mem.remote : null;
      const r = await fetchRow(pair, acc, profile, have?.rev);
      if (!r.unchanged) { r.account = acc.account; mem.remote = r.rev ? r : null; }
      mem.pollAt = Date.now();
      poll = !mem.remote;
      for (const o of changedOrigins(base, hk, toItems(mem.remote?.snap))) extra.add(o);
      for (const o of touchedOrigins(home, base && !moved ? base.fullAt || 0 : 0)) extra.add(o);
    }
    const read = async () => {
      const cookies = await readCookies(session);
      const s = await readStorage(session, tick ? [] : [...extra]);
      const hashes = new Set(Object.keys(s.origins).map((o) => originHash(hk, o)));
      return { cookies, ...s, items: toItems({ cookies, origins: s.origins }), unread: (h) => !hashes.has(h) };
    };
    local = await read();
    if (moved) {
      const was = new Set(Object.keys(base.items)), mine = makeBase(hk, local.items);
      const ids = [...local.items.keys()], hs = Object.keys(mine);
      const drop = ids.filter((_, i) => was.has(hs[i])).map((id) => local.items.get(id));
      await applyDiff(session, { set: [], remove: drop }, { blank: true });
      base = null;
      local = await read();
    }
    const unclean = !!base && !!base.run && (base.run !== RUN || crashed);

    let row = null, merged, pushed = false;
    for (let i = 0; ; i++) {
      const have = mem.remote && mem.remote.account === acc.account ? mem.remote : null;
      if (have && !poll) row = have; // the save below is refused if this is out of date
      else {
        row = await fetchRow(pair, acc, profile, have?.rev);
        mem.pollAt = Date.now();
        if (row.unchanged) { row = have; if (same) return { ok: true, skipped: true, reason: 'nothing changed' }; }
        else { row.account = acc.account; mem.remote = row.rev ? row : null; }
      }
      const remote = toItems(row.snap);
      // No row yet: this computer starts the account's copy.
      const m = merge({ key: hk, base: row.rev ? base?.items : null, local: local.items, remote, unread: local.unread, unclean });
      merged = m.merged;
      for (const b of local.big) merged.delete(`l\n${b}`);
      const tabs = when === 'window' ? session.personLast : null;
      const out = { v: 1, ...fromItems(merged), tabs: tabs || row.snap?.tabs || [], from: {} };
      const tabsNew = !!tabs && JSON.stringify(tabs) !== JSON.stringify(row.snap?.tabs || []);
      for (const s of signedInSites(out.cookies)) out.from[s.name] = row.snap?.from?.[s.name] || { by: pair.name, at: Date.now() };
      if (!m.push && !tabsNew && !row.trim) break;
      if (tick && !loginChange(remote, merged) && Date.now() - mem.pushAt < QUIET_PUSH_MS) return { ok: true, skipped: true, reason: 'small change, waiting' };
      const payload = pack(seal(out, acc.key, profile)), rev = crypto.randomBytes(16).toString('hex');
      if (payload.length > MAX_PAYLOAD) throw new Error(`this profile's sessions are too big to save (${(payload.length / 1e6).toFixed(1)} MB of 4)`);
      try {
        await call(pair, 'session/put', { profile, base: row.rev || undefined, rev, payload, cookies: out.cookies.length });
      } catch (e) {
        if (e.status === 409 && i < 5) { mem.remote = null; continue; } // another computer saved first: merge again on top of it
        throw e;
      }
      mem.remote = row = { rev, snap: out, account: acc.account };
      mem.pushAt = Date.now();
      pushed = true;
      break;
    }

    const d = diff(local.items, merged);
    // An origin nobody could read or write here is not part of this computer's record yet.
    d.set = d.set.filter((i) => i.kind === 'c' || (!local.big.has(`${i.origin}\n${i.key}`) && !(tick && local.unread(originHash(hk, i.origin)))));
    let sites = new Set(), now = local;
    if (d.set.length || d.remove.length) {
      const a = await applyDiff(session, d, { blank: !tick });
      sites = a.sites;
      const cookies = await readCookies(session), origins = { ...local.origins };
      for (const o of a.written) { const e = a.by.get(o), kv = { ...origins[o], ...e.set }; for (const k of e.remove) delete kv[k]; origins[o] = kv; }
      const hashes = new Set(Object.keys(origins).map((o) => originHash(hk, o)));
      now = { cookies, origins, items: toItems({ cookies, origins }), unread: (h) => !hashes.has(h) };
    }
    crashed = false;
    const prevTabs = base?.tabs || [];
    base = { account: acc.account, hk, rev: row.rev || null, at: Date.now(), fullAt: tick ? base?.fullAt || 0 : started, run: graceful ? null : RUN, tabs: when === 'show' || when === 'window' ? row.snap?.tabs || [] : prevTabs, origins: [...new Set([...(base?.origins || []), ...Object.keys(now.origins)])], items: makeBase(hk, now.items, { old: base?.items, unread: now.unread }) };
    writeJSON(baseFile(home), base);
    saveCookieCache(now.cookies, home);
    mem.failAt = 0;
    mem.cookies = JSON.stringify(now.cookies);
    if (tick) mem.storage = JSON.stringify(now.origins);
    if (row.snap) noteSites(home, acc, profile, row.rev, row.snap);

    const remoteTabs = row.snap?.tabs || [];
    if (when === 'show' && JSON.stringify(remoteTabs) !== JSON.stringify(prevTabs)) {
      const open = session.lifecycle?.allUrls?.() || [];
      session.personTabs = [...new Set([...remoteTabs, ...open.filter((u) => !prevTabs.includes(u))])];
    }
    // Pages that loaded before the logins arrived still look signed out.
    if (when === 'open' && sites.size) {
      await Promise.all(rootOf(session).pages().filter((p) => { const o = webOrigin(p.url()); return o && [...sites].some((s) => new URL(o).hostname === s || new URL(o).hostname.endsWith(`.${s}`)); })
        .map((p) => withTimeout(p.reload({ waitUntil: 'domcontentloaded', timeout: 8000 }), 8000).catch(() => {})));
    }
    return { ok: true, profile, ...(pushed ? { saved: true } : {}), changedHere: d.set.length + d.remove.length, cookies: now.cookies.length, sites: signedInSites(now.cookies).length, ms: ms() };
  } catch (e) {
    mem.failAt = Date.now();
    closeClean();
    throw e;
  }
}

// Origins this computer has storage for that the account's copy no longer matches: they have to be opened to fix that.
function changedOrigins(base, hk, remote) {
  if (!base?.origins) return [];
  const by = new Map(), sig = (o) => { if (!by.has(o)) by.set(o, [[], []]); return by.get(o); };
  for (const [id, e] of Object.entries(base.items)) if (e[2] === 'l') sig(e[3])[0].push(id + e[0]);
  const theirs = makeBase(hk, remote);
  for (const [id, e] of Object.entries(theirs)) if (e[2] === 'l') sig(e[3])[1].push(id + e[0]);
  return base.origins.filter((o) => { const s = by.get(originHash(hk, o)); return s && s[0].sort().join() !== s[1].sort().join(); });
}

// A login or a logout, as opposed to a counter that ticked: some server-set cookie or stored key came or went.
function loginChange(remote, merged) {
  const big = (i) => i.kind === 'l' || i.cookie.httpOnly;
  for (const [id, i] of merged) if (!remote.has(id) && big(i)) return true;
  for (const [id, i] of remote) if (!merged.has(id) && big(i)) return true;
  return false;
}

export async function accountStatus(home = HOME) {
  const pair = linked(home), b = readJSON(baseFile(home)), profile = profileOf(home);
  const out = { linked: !!pair, computer: pair?.name, site: pair?.site, profile, lastSync: b?.at ? new Date(b.at).toISOString() : null };
  if (!pair) return out;
  try {
    const acc = await account(pair);
    const r = await call(pair, 'session/get', { profile, known: b?.rev || undefined });
    Object.assign(out, { account: acc.email, upToDate: !!r.rev && !!r.unchanged });
  } catch (e) { out.error = e.message; }
  return out;
}
