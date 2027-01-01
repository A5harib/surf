// Already run on 2027-01-01, do not run again: on a tie joinSites now keeps its first argument, the older row here.
// One time: merge the rows of the old per-profile and per-device store into this computer's Google account.
// The old rows are only read. Needs SURF_SYNC_SUPABASE_URL, _KEY and _PASSPHRASE of the old store in the environment:
//   doppler run -p html -c dev_surf -- node scripts/migrate-sessions.mjs [--write]
import crypto from 'node:crypto';
import { linked, account, call } from '../src/account.js';
import { open, unpack, pack, seal } from '../src/sync.js';
import { toItems, fromItems, joinSites } from '../src/merge.js';
import { signedInSites } from '../src/sites.js';
import { base } from '../src/client.js';

const { SURF_SYNC_SUPABASE_URL: URL_, SURF_SYNC_SUPABASE_KEY: KEY, SURF_SYNC_PASSPHRASE: PASS } = process.env;
if (!URL_ || !KEY || !PASS) throw new Error('the old store\'s settings are not in the environment');
const r = await fetch(`${URL_.replace(/\/+$/, '')}/rest/v1/surf_sessions?select=profile_name,updated_at,updated_by,payload_b64&order=updated_at.desc`, { headers: { apikey: KEY, authorization: `Bearer ${KEY}` } });
if (!r.ok) throw new Error(`database HTTP ${r.status}`);
const groups = new Map();
for (const row of await r.json()) {
  const [profile, device] = row.profile_name.split('@');
  if (!profile || /^[ua]\//.test(profile) || !row.payload_b64) continue; // account rows and device cards
  let snap; try { snap = open(unpack(row.payload_b64), PASS); } catch { console.log(`skip ${row.profile_name}: cannot be read`); continue; }
  const items = toItems(snap);
  if (!items.size) { console.log(`skip ${row.profile_name}: empty`); continue; }
  const by = device || String(row.updated_by || '').replace(/^surf@/, '') || null;
  const g = groups.get(profile) || { items: null, from: {}, rows: [] };
  for (const s of signedInSites(snap.cookies || [])) { const at = Date.parse(row.updated_at); if (!g.from[s.name] || at < g.from[s.name].at) g.from[s.name] = { by, at }; }
  // Newest first: each older row only adds sites the newer ones are not signed in to.
  g.items = g.items ? joinSites(items, g.items) : items;
  g.rows.push(row.profile_name);
  groups.set(profile, g);
}
const pair = linked(base()), acc = await account(pair);
const have = new Set((await call(pair, 'sessions')).sessions.map((s) => s.profile));
for (const [profile, g] of groups) {
  const state = fromItems(g.items), names = signedInSites(state.cookies).map((s) => s.name);
  const payload = pack(seal({ v: 1, ...state, tabs: [], from: Object.fromEntries(names.map((n) => [n, g.from[n]])) }, acc.key, profile));
  console.log(`${profile}: ${names.join(', ') || 'no logins'} | ${state.cookies.length} cookies, ${(payload.length / 1e6).toFixed(2)} MB, from ${g.rows.join(' ')}${have.has(profile) ? ' | already in the account, left alone' : ''}`);
  if (!process.argv.includes('--write') || have.has(profile)) continue;
  await call(pair, 'session/put', { profile, rev: crypto.randomBytes(16).toString('hex'), payload, cookies: state.cookies.length });
  const back = await call(pair, 'session/get', { profile });
  console.log(open(unpack(back.payload), acc.key).cookies.length === state.cookies.length ? '  saved and read back' : '  SAVED BUT DOES NOT MATCH');
}
