// Domain pacing and cooldown ledger, shared by every agent on one profile.
//
// One daemon serves one profile, and all its agents share this module, so the memory copy is the truth while it
// runs. It is also written to <home>/ledger.json so a cooldown survives a quick restart (surf stop, a crash).
//
// What it tracks, per domain (eTLD+1, so pk.indeed.com and indeed.com are one entry):
//   cooldown   until when nobody should touch the domain, who saw the wall and what kind it was.
//              kind "solving" is a hold: the agent that hit a wall is working on it (tick, handoff). The holder
//              is let through, everyone else is refused at once instead of walking into the same CAPTCHA.
//   actions    times of recent mutating actions (submit, post, fetch POST), for minGapMs and maxPerHour.
//
// Rules come from <home>/profile.json:
//   { "pacing": { "instagram.com": { "minGapMs": 60000, "maxPerHour": 15, "cooldownMs": 600000 } } }
// on top of the built-in defaults below. Only domains with a rule are paced; every domain gets a cooldown
// when a wall is recorded.
//
// Everything here is synchronous (small JSON, sync fs) so callers like captcha.cooling() stay sync.
// The events module is optional: if src/events.js exists, recordWall emits a "cooldown" event on it.
import fs from 'node:fs';
import path from 'node:path';
import { HOME } from './paths.js';

// Defined here, not imported: import() resolves paths against the file it is written in.
const optional = (f) => import(f).catch(() => ({}));
let eventsMod = null;
export function emitEvent(name, data) {
  (eventsMod ||= optional('./events.js'))
    .then((m) => m?.emit?.(name, data))
    .catch(() => {});
}

const HOUR = 3600000;
export const DEFAULT_COOLDOWN_MS = 10 * 60000;

// Sites known to punish bursts. Pacing applies to mutating actions only; cooldownMs is what a wall costs.
export const BUILTIN_PACING = {
  'instagram.com': { minGapMs: 15000, maxPerHour: 60, cooldownMs: 15 * 60000 },
  'facebook.com': { minGapMs: 10000, maxPerHour: 120, cooldownMs: 15 * 60000 },
  'threads.net': { minGapMs: 15000, maxPerHour: 60, cooldownMs: 15 * 60000 },
  'indeed.com': { minGapMs: 20000, maxPerHour: 60, cooldownMs: 15 * 60000 },
  'linkedin.com': { minGapMs: 15000, maxPerHour: 60, cooldownMs: 15 * 60000 },
  'x.com': { minGapMs: 10000, maxPerHour: 100, cooldownMs: 15 * 60000 },
  'reddit.com': { minGapMs: 15000, maxPerHour: 60, cooldownMs: 10 * 60000 },
};

// Two-label public suffixes common enough to matter. Not the whole PSL: a miss only merges a few subdomains.
const SUFFIX2 = new Set(['co.uk', 'org.uk', 'ac.uk', 'gov.uk', 'com.au', 'net.au', 'org.au', 'co.nz', 'co.jp', 'ne.jp', 'or.jp',
  'co.in', 'net.in', 'org.in', 'com.pk', 'net.pk', 'org.pk', 'edu.pk', 'gov.pk', 'com.br', 'com.mx', 'com.ar', 'com.tr', 'com.cn',
  'com.hk', 'com.sg', 'com.my', 'co.za', 'co.kr', 'com.tw', 'com.sa', 'com.eg', 'co.id', 'com.ng', 'com.ph', 'com.vn', 'com.ua',
  'github.io', 'herokuapp.com', 'vercel.app', 'netlify.app', 'pages.dev', 'web.app', 'firebaseapp.com']);

// "https://pk.indeed.com/jobs" -> "indeed.com". Accepts a URL, a host or a bare domain. IPs and localhost stay whole.
export function domainOf(x) {
  let host = String(x || '').trim().toLowerCase();
  if (!host) return '';
  if (/^[a-z][a-z0-9+.-]*:\/\//.test(host)) { try { host = new URL(host).hostname; } catch { return ''; } }
  else host = host.split(/[/?#]/)[0].replace(/:\d+$/, '');
  host = host.replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!host) return '';
  if (/^\d+(\.\d+){3}$/.test(host) || host.includes(':') || !host.includes('.')) return host;
  const parts = host.split('.');
  const n = SUFFIX2.has(parts.slice(-2).join('.')) ? 3 : 2;
  return parts.slice(-n).join('.');
}

export const fmtMs = (ms) => {
  const s = Math.max(1, Math.ceil(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.ceil(s / 60);
  if (m < 60) return `${m}m`;
  return `${Math.floor(m / 60)}h${m % 60 ? ` ${m % 60}m` : ''}`;
};
const who = (agent) => (agent ? `agent ${agent}` : 'the caller without an agent id');

// ---- state per home ---------------------------------------------------------------------------------------

const STORE = new Map(); // home -> { file, mtime, data: { domains: { [d]: { cooldown, actions } } }, rules, rulesMtime }

function homeOf(o) { return path.resolve(o?.home || HOME); }

function store(home) {
  let s = STORE.get(home);
  if (!s) { s = { file: path.join(home, 'ledger.json'), mtime: -1, data: { domains: {} }, rules: {}, rulesMtime: -2 }; STORE.set(home, s); }
  // Another process (a second daemon on the same home after a restart) may have written it: pick that up.
  let m = -1;
  try { m = fs.statSync(s.file).mtimeMs; } catch {}
  if (m !== s.mtime) {
    s.mtime = m;
    if (m >= 0) {
      try {
        const d = JSON.parse(fs.readFileSync(s.file, 'utf8'));
        if (d && d.domains && typeof d.domains === 'object') s.data = { domains: d.domains };
      } catch {}
    }
  }
  return s;
}

function save(s) {
  prune(s);
  try {
    fs.mkdirSync(path.dirname(s.file), { recursive: true });
    const tmp = `${s.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, saved: new Date().toISOString(), domains: s.data.domains }, null, 1));
    fs.renameSync(tmp, s.file);
    s.mtime = fs.statSync(s.file).mtimeMs;
  } catch {} // a read-only home loses persistence, not the ledger
}

function prune(s, now = Date.now()) {
  for (const [d, e] of Object.entries(s.data.domains)) {
    if (e.cooldown && e.cooldown.until <= now) delete e.cooldown;
    if (e.actions) { e.actions = e.actions.filter((a) => now - a.t < HOUR).slice(-500); if (!e.actions.length) delete e.actions; }
    if (!e.cooldown && !e.actions) delete s.data.domains[d];
  }
}

const entry = (s, d) => (s.data.domains[d] ||= {});

// Rules: built-ins, then profile.json "pacing" on top (per field). Re-read when profile.json changes.
export function rulesFor(domain, o = {}) {
  const home = homeOf(o), s = store(home);
  const f = path.join(home, 'profile.json');
  let m = -1;
  try { m = fs.statSync(f).mtimeMs; } catch {}
  if (m !== s.rulesMtime) {
    s.rulesMtime = m;
    s.rules = {};
    if (m >= 0) {
      try {
        const p = JSON.parse(fs.readFileSync(f, 'utf8'))?.pacing;
        if (p && typeof p === 'object') for (const [k, v] of Object.entries(p)) if (v && typeof v === 'object') s.rules[domainOf(k)] = v;
      } catch {}
    }
  }
  const d = domainOf(domain);
  const r = { ...(BUILTIN_PACING[d] || {}), ...(s.rules[d] || {}) };
  return Object.keys(r).length ? r : null;
}

// ---- agent of a page ------------------------------------------------------------------------------------

// captcha.js only has a page. Commands that hold the session register it, so a page maps back to its agent.
let resolver = null;
export function trackSession(s) {
  const root = s?.root || s;
  if (root && typeof root.ownerOf === 'function') resolver = (p) => root.ownerOf(p);
}
export function agentOfPage(page) {
  try { return resolver ? resolver(page) || '' : ''; } catch { return ''; }
}

// ---- the API ----------------------------------------------------------------------------------------------

// -> { ok: true } or { ok: false, retryInMs, reason, by, kind }
// kind "read" checks cooldowns only. kind "mutate" also checks the domain's pacing rule.
export function checkDomain(domain, { kind = 'read', agent = '', home } = {}) {
  const d = domainOf(domain);
  if (!d) return { ok: true };
  const s = store(homeOf({ home })), now = Date.now();
  const e = s.data.domains[d];
  const cd = e?.cooldown;
  if (cd && cd.until > now && !(cd.kind === 'solving' && cd.agent === agent)) {
    const left = cd.until - now;
    const what = cd.kind === 'solving'
      ? `${who(cd.agent)} is on a wall there right now`
      : `wall seen by ${who(cd.agent)}${cd.kind && cd.kind !== 'wall' ? `: ${cd.kind}` : ''}`;
    return { ok: false, retryInMs: left, by: cd.agent, kind: cd.kind, reason: `refused: ${d} cooling down ${fmtMs(left)} (${what})` };
  }
  if (kind === 'mutate') {
    const r = rulesFor(d, { home });
    const acts = (e?.actions || []).filter((a) => now - a.t < HOUR);
    if (r && acts.length) {
      const last = acts[acts.length - 1].t;
      if (r.minGapMs > 0 && now - last < r.minGapMs) {
        const left = r.minGapMs - (now - last);
        return { ok: false, retryInMs: left, kind: 'pacing', reason: `refused: ${d} pacing limit (next submit in ${fmtMs(left)})` };
      }
      if (r.maxPerHour > 0 && acts.length >= r.maxPerHour) {
        const left = acts[acts.length - r.maxPerHour].t + HOUR - now;
        return { ok: false, retryInMs: left, kind: 'pacing', reason: `refused: ${d} pacing limit (${acts.length} submits in the last hour, max ${r.maxPerHour}; next in ${fmtMs(left)})` };
      }
    }
  }
  return { ok: true };
}

// A mutating action happened (submit, post, fetch POST). Reads are not recorded.
export function recordAction(domain, { kind = 'mutate', agent = '', home } = {}) {
  const d = domainOf(domain);
  if (!d || kind !== 'mutate') return;
  const s = store(homeOf({ home }));
  (entry(s, d).actions ||= []).push({ t: Date.now(), agent });
  save(s);
}

// A wall (CAPTCHA refusal, 429, checkpoint, action block). Sets a cooldown every agent on the profile sees.
// A longer cooldown already in place is kept. kind "solving" is the holder's lock (see holdWall).
export function recordWall(domain, { agent = '', kind = 'wall', cooldownMs, home, reason } = {}) {
  const d = domainOf(domain);
  if (!d) return null;
  const s = store(homeOf({ home })), now = Date.now();
  const ms = Number(cooldownMs) > 0 ? Number(cooldownMs) : rulesFor(d, { home })?.cooldownMs || DEFAULT_COOLDOWN_MS;
  const e = entry(s, d), until = now + ms;
  const old = e.cooldown && e.cooldown.until > now ? e.cooldown : null;
  // A real wall always replaces a hold. A hold never shortens or replaces a real wall.
  if (old && old.kind !== 'solving' && (kind === 'solving' || old.until >= until)) return { domain: d, ...old };
  e.cooldown = { until, agent, kind, at: now, ...(reason ? { reason: String(reason).slice(0, 200) } : {}) };
  save(s);
  emitEvent('cooldown', { domain: d, agent, kind, cooldownMs: ms, until });
  return { domain: d, ...e.cooldown };
}

// The agent that hit a wall holds the domain while it works on it: it is let through, siblings are refused.
export const holdWall = (domain, { agent = '', ms = 60000, home } = {}) => recordWall(domain, { agent, kind: 'solving', cooldownMs: ms, home });
// Drop the hold (the wall passed). Leaves a real cooldown alone.
export function releaseWall(domain, { agent = '', home } = {}) {
  const d = domainOf(domain);
  const s = store(homeOf({ home }));
  const cd = s.data.domains[d]?.cooldown;
  if (cd && cd.kind === 'solving' && cd.agent === agent) { delete s.data.domains[d].cooldown; save(s); return true; }
  return false;
}

export function clearCooldown(domain, { home } = {}) {
  const d = domainOf(domain);
  const s = store(homeOf({ home }));
  const had = !!s.data.domains[d]?.cooldown;
  if (had) { delete s.data.domains[d].cooldown; save(s); }
  return had;
}

// For surf agents / surf doctor / surf fetch --ledger.
// -> { file, cooldowns: [{ domain, agent, kind, until, leftMs, reason }], pacing: [{ domain, rule, lastHour, lastAt, nextInMs }] }
export function ledgerSummary({ home } = {}) {
  const s = store(homeOf({ home })), now = Date.now();
  prune(s, now);
  const cooldowns = [], pacing = [];
  for (const [d, e] of Object.entries(s.data.domains)) {
    if (e.cooldown) cooldowns.push({ domain: d, agent: e.cooldown.agent || '', kind: e.cooldown.kind, until: e.cooldown.until, leftMs: e.cooldown.until - now, ...(e.cooldown.reason ? { reason: e.cooldown.reason } : {}) });
    if (e.actions?.length) {
      const rule = rulesFor(d, { home });
      const lastAt = e.actions[e.actions.length - 1].t;
      const c = checkDomain(d, { kind: 'mutate', agent: '\0', home });
      pacing.push({ domain: d, rule, lastHour: e.actions.length, lastAt, nextInMs: !c.ok && c.kind === 'pacing' ? c.retryInMs : 0 });
    }
  }
  cooldowns.sort((a, b) => b.leftMs - a.leftMs);
  return { file: s.file, cooldowns, pacing };
}

export function ledgerText(o = {}) {
  const l = ledgerSummary(o);
  const lines = [];
  lines.push(l.cooldowns.length ? `cooldowns (${l.cooldowns.length}):` : 'cooldowns: none');
  for (const c of l.cooldowns) lines.push(`  ${c.domain}  ${fmtMs(c.leftMs)} left  ${c.kind}  by ${c.agent || '(no agent id)'}${c.reason ? `  ${c.reason}` : ''}`);
  if (l.pacing.length) {
    lines.push(`paced actions in the last hour:`);
    for (const p of l.pacing) lines.push(`  ${p.domain}  ${p.lastHour} action${p.lastHour === 1 ? '' : 's'}, last ${fmtMs(Date.now() - p.lastAt)} ago${p.rule ? `  rule gap ${p.rule.minGapMs ? fmtMs(p.rule.minGapMs) : '-'} max ${p.rule.maxPerHour || '-'}/h` : ''}${p.nextInMs ? `  next in ${fmtMs(p.nextInMs)}` : ''}`);
  }
  lines.push(`file: ${l.file}`);
  return lines.join('\n');
}

// Tests only: forget the memory copies so the next call reads the file again.
export function _reset() { STORE.clear(); resolver = null; }
