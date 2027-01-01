// The one browser an account shares across its computers. One row per surf profile, in Supabase, which only this
// server can reach: a computer calls the site signed with its device key and never holds a database key.
//
//   "u/<account>/<profile>"  the encrypted browser state. hash is the revision id.
//   "a/<account>"            the account's email, so a computer can show who it is linked to.
//
// A save names the revision it was built on. If another computer saved in between, nothing is written and the
// caller gets a conflict: it fetches, merges and tries again, so no computer ever overwrites another.
import { hmac, b64u } from './sign.js';

export const MAX_PAYLOAD = 4_000_000; // a Vercel function takes 4.5 MB
export const PROFILE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/;

const need = (n) => { const v = process.env[n]; if (!v) throw new Error(`${n} is not set`); return v; };
async function rest(method, query, { body, prefer } = {}) {
  const key = need('SESSIONS_SUPABASE_KEY');
  const r = await fetch(`${need('SESSIONS_SUPABASE_URL').replace(/\/+$/, '')}/rest/v1/surf_sessions?${query}`, {
    method,
    headers: { apikey: key, authorization: `Bearer ${key}`, accept: 'application/json', ...(body ? { 'content-type': 'application/json' } : {}), ...(prefer ? { prefer } : {}) },
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(12000),
  });
  if (r.status === 409) return null; // the row is already there
  if (!r.ok) throw new Error(`supabase HTTP ${r.status}: ${(await r.text()).slice(0, 200)}`);
  const text = await r.text();
  return text ? JSON.parse(text) : [];
}
const rowKey = (accountId, profile) => `u/${accountId}/${profile}`;
const eq = (v) => `eq.${encodeURIComponent(v)}`;

// Encrypts the account's rows. Derived, so the database alone opens nothing.
export const accountKey = (master, accountId) => b64u(hmac(master, `surf/account/${accountId}/sessions`));

export async function listSessions(accountId) {
  const prefix = rowKey(accountId, '');
  const rows = await rest('GET', `profile_name=like.${encodeURIComponent(prefix)}*&select=profile_name,hash,updated_at,updated_by&order=updated_at.desc`);
  // LIKE treats _ as a wildcard, so check the prefix for real.
  return rows.filter((r) => r.profile_name.startsWith(prefix)).map((r) => ({ profile: r.profile_name.slice(prefix.length), rev: r.hash, savedAt: r.updated_at, by: r.updated_by }));
}

// known: the revision the computer already has. Unchanged means no download.
export async function getSession(accountId, profile, known) {
  const at = `profile_name=${eq(rowKey(accountId, profile))}`;
  if (known) {
    const [m] = await rest('GET', `${at}&select=hash`);
    if (!m) return { rev: null };
    if (m.hash === known) return { rev: m.hash, unchanged: true };
  }
  const [r] = await rest('GET', `${at}&select=hash,updated_at,updated_by,payload_b64`);
  return r ? { rev: r.hash, savedAt: r.updated_at, by: r.updated_by, payload: r.payload_b64 } : { rev: null };
}

// -> true when saved, false when `base` is no longer the current revision.
export async function putSession(accountId, profile, { base, rev, payload, by, cookies }) {
  const row = { hash: rev, payload_b64: payload, cookie_count: cookies, updated_by: by, updated_at: new Date().toISOString() };
  const key = rowKey(accountId, profile);
  const done = base
    ? await rest('PATCH', `profile_name=${eq(key)}&hash=${eq(base)}&select=hash`, { body: row, prefer: 'return=representation' })
    : await rest('POST', 'select=hash', { body: { profile_name: key, origin_count: 0, ...row }, prefer: 'return=representation' });
  return !!done?.length;
}

export async function saveEmail(accountId, email) {
  await rest('POST', 'on_conflict=profile_name', { prefer: 'resolution=merge-duplicates,return=minimal', body: { profile_name: `a/${accountId}`, hash: '-', payload_b64: '', updated_by: email, updated_at: new Date().toISOString() } });
}
export async function emailOf(accountId) {
  const [r] = await rest('GET', `profile_name=${eq(`a/${accountId}`)}&select=updated_by`);
  return r?.updated_by || null;
}
