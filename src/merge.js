// The three-way merge behind the shared browser (src/account.js). Pure functions, no browser, no network.
//
// Every computer on an account holds the same cookies and localStorage. A computer remembers what it held at its
// last sync (the base, hashes only), so it can tell what changed here from what changed elsewhere. A removal is a
// change like any other: signing out on one computer signs out all of them.
import crypto from 'node:crypto';
import { partSite } from './sync.js';
import { signedInSites } from './sites.js';

export const cookieId = (c) => `c\n${c.domain}\n${c.path}\n${c.name}\n${partSite(c.partitionKey)}`;
export const lsId = (origin, key) => `l\n${origin}\n${key}`;
// Expiry counts by the day: a site that slides it by a second on every request has not changed anything.
const cookieValue = (c) => JSON.stringify([c.value, c.httpOnly ? 1 : 0, c.secure ? 1 : 0, c.sameSite || '', c.expires ? Math.floor(c.expires / 86400) : 0]);

const SECOND = /^(co|com|net|org|gov|edu|ac)$/;
export function siteOf(host) {
  const h = String(host).replace(/^\./, '').toLowerCase();
  if (!h.includes('.') || /^[\d.]+$/.test(h)) return h;
  const p = h.split('.');
  return p.slice(p.at(-1).length === 2 && SECOND.test(p.at(-2)) ? -3 : -2).join('.');
}
// Google's own login (Gmail, YouTube, Drive) stays on the computer that made it. Copied to a second computer it was
// refused there and then ended on the first one too (2027-01-01). Sites entered with "Sign in with Google" hold
// their own login and travel like any other.
export const staysHere = (site) => /^(google|youtube)\.[a-z.]+$/.test(site);
export const travels = (c) => !staysHere(siteOf(c.domain));

const hostOf = (origin) => { try { return new URL(origin).hostname; } catch { return origin; } };

// { cookies, origins } -> Map(id -> { v, kind, site, origin?, exp, cookie | key + value })
export function toItems({ cookies = [], origins = {} } = {}, nowSec = Date.now() / 1000) {
  const m = new Map();
  for (const c of cookies) {
    if ((c.expires && c.expires < nowSec) || !travels(c)) continue;
    m.set(cookieId(c), { v: cookieValue(c), kind: 'c', site: siteOf(c.domain), exp: c.expires || 0, cookie: c });
  }
  for (const [o, kv] of Object.entries(origins)) if (!staysHere(siteOf(hostOf(o)))) for (const [k, value] of Object.entries(kv || {})) m.set(lsId(o, k), { v: value, kind: 'l', site: siteOf(hostOf(o)), origin: o, exp: 0, key: k, value });
  return m;
}
export function fromItems(items) {
  const cookies = [], origins = {};
  for (const it of items.values()) {
    if (it.kind === 'c') cookies.push(it.cookie);
    else (origins[it.origin] ||= {})[it.key] = it.value;
  }
  return { cookies, origins };
}

const hasher = (key) => (s) => crypto.createHmac('sha256', key).update(s).digest('base64url').slice(0, 20);

// What this computer holds now, as hashes: { hash(id): [hash(value), expires, kind, hash(site or origin)] }.
// Entries nobody could read this time (a page that is not open) keep their old record.
export function makeBase(key, local, { old = {}, unread = () => false } = {}) {
  const h = hasher(key), out = {};
  for (const [id, e] of Object.entries(old)) if (e[2] === 'l' && unread(e[3])) out[id] = e;
  for (const [id, it] of local) out[h(id)] = [h(it.v), it.exp, it.kind, h(it.kind === 'c' ? it.site : it.origin)];
  return out;
}
export const originHash = (key, origin) => hasher(key)(origin);

// Cookies that vanish in bulk were lost (a damaged profile, a crash before Chrome wrote them), not signed out of.
// -> (entry) => true when its absence here must not count as a removal.
function lossGuard(missing, all, unclean) {
  if (unclean) return () => true;
  const sites = (l) => new Set(l.map((e) => e[3])).size;
  const c = all.filter((e) => e[2] === 'c'), mc = missing.filter((e) => e[2] === 'c');
  if (c.length >= 10 && mc.length > c.length * 0.8 && sites(mc) >= 3) return () => true;
  // Chrome can drop every cookie without an expiry at a restart and keep the rest.
  const s = c.filter((e) => !e[1]), ms = mc.filter((e) => !e[1]);
  const dropped = s.length >= 3 && ms.length === s.length && sites(ms) >= 3;
  const l = all.filter((e) => e[2] === 'l'), ml = missing.filter((e) => e[2] === 'l');
  const wiped = l.length >= 10 && ml.length === l.length && sites(ml) >= 3;
  return (e) => (e[2] === 'c' ? dropped && !e[1] : wiped);
}

// A computer joining for the first time has no base. Mixing two logins of one site, cookie by cookie, would break
// both, so each site comes whole from one side: the signed-in one, of two signed-in ones the one used last
// (sites push a login's expiry forward as it is used), else the one with more server-set cookies. Both sides can also
// hold the very same login (they share a server-set cookie): then the one used last, and on a tie this computer, whose
// cookies are live while the account's copy may be older.
export function joinSites(local, remote) {
  const score = (items) => {
    const by = new Map();
    for (const it of items.values()) if (it.kind === 'c') { const l = by.get(it.site) || []; l.push(it.cookie); by.set(it.site, l); }
    return new Map([...by].map(([s, l]) => {
      const own = l.filter((c) => c.httpOnly);
      return [s, signedInSites(l).length ? [1, Math.floor(Math.max(0, ...own.map((c) => c.expires || 0)) / 86400)] : [0, own.length]];
    }));
  };
  const L = score(local), R = score(remote), rSites = new Set([...remote.values()].map((i) => i.site)), out = new Map();
  const newer = (a, b) => a[0] > b[0] || (a[0] === b[0] && a[1] > b[1]);
  const own = (items) => new Map([...items].filter(([, i]) => i.kind === 'c' && i.cookie.httpOnly && i.cookie.value));
  const Lo = own(local), until = (m, site) => Math.floor(Math.max(0, ...[...m.values()].filter((i) => i.site === site).map((i) => i.exp)) / 86400);
  const Ro = own(remote), shared = new Set([...Lo].filter(([id, i]) => Ro.get(id)?.cookie.value === i.cookie.value).map(([, i]) => i.site));
  const mine = (site) => {
    if (!rSites.has(site)) return true;
    if (shared.has(site)) return until(Lo, site) >= until(Ro, site);
    const l = L.get(site) || [0, 0], r = R.get(site) || [0, 0];
    return newer(l, r) || (l[0] === 1 && r[0] === 1 && l[1] === r[1]);
  };
  for (const [id, it] of local) if (mine(it.site)) out.set(id, it);
  for (const [id, it] of remote) if (!mine(it.site)) out.set(id, it);
  return out;
}

// local, remote: Map from toItems. base: from makeBase, or null on a first join.
// unread(originHash): this origin's localStorage was not read, so nothing is known about it here.
// unclean: the browser did not shut down properly since the base was taken.
// -> { merged, push } push: the account's copy has to change.
export function merge({ key, base, local, remote, unread = () => false, unclean = false, nowSec = Date.now() / 1000 }) {
  let merged;
  if (!base) merged = joinSites(local, remote);
  else {
    const h = hasher(key);
    const L = new Map([...local].map(([id, it]) => [h(id), [id, it]])), R = new Map([...remote].map(([id, it]) => [h(id), [id, it]]));
    const expired = (e) => e[1] && e[1] < nowSec;
    const missing = Object.entries(base).filter(([k, e]) => !L.has(k) && !expired(e) && !(e[2] === 'l' && unread(e[3]))).map(([, e]) => e);
    const lost = lossGuard(missing, Object.values(base).filter((e) => !(e[2] === 'l' && unread(e[3]))), unclean);
    merged = new Map();
    for (const k of new Set([...L.keys(), ...R.keys(), ...Object.keys(base)])) {
      const l = L.get(k), r = R.get(k), b = base[k];
      const lh = l && h(l[1].v), rh = r && h(r[1].v);
      const hidden = !l && ((r?.[1].kind === 'l' && unread(h(r[1].origin))) || (b?.[2] === 'l' && unread(b[3])));
      const lChanged = !hidden && (l ? lh !== b?.[0] : !!b && !expired(b) && !lost(b));
      const rChanged = r ? rh !== b?.[0] : !!b && !expired(b);
      // Changed in both places: a removal wins (a sign-out must hold), otherwise the computer in use.
      const take = !lChanged ? r : !rChanged ? l : l && r ? l : undefined;
      if (take) merged.set(take[0], take[1]);
    }
  }
  const push = merged.size !== remote.size || [...merged].some(([id, it]) => remote.get(id)?.v !== it.v);
  return { merged, push };
}

// What has to change in this browser to become `merged`.
export function diff(local, merged) {
  const set = [], remove = [];
  for (const [id, it] of merged) if (local.get(id)?.v !== it.v) set.push(it);
  for (const [id, it] of local) if (!merged.has(id)) remove.push(it);
  return { set, remove };
}
