// Site adapters: pages whose real content is not in the DOM.
//
// Google Docs, Sheets and Slides draw text on a canvas, so the DOM walk in
// snapshot.js finds almost nothing. Each has an export URL that returns the
// content as plain text, and fetching it from the page sends the same cookies.
//
// Contract used by commands.js:
//   exportFor(url)          -> { app, url, format } | null   pure, no browser
//   siteText(page, opts)    -> string        the export, ready to print
//                           |  { note }      adapter matched but the export failed: print note + DOM text
//                           |  null          no adapter for this page

const GOOGLE = /^https:\/\/docs\.google\.com(\/(?:document|spreadsheets|presentation)(?:\/u\/\d+)?\/d\/([\w-]{20,}))(?:[/?#]|$)/;

export function exportFor(raw) {
  let u;
  try { u = new URL(raw); } catch { return null; }
  const m = GOOGLE.exec(u.origin + u.pathname + u.search + u.hash);
  if (!m) return null;
  const base = u.origin + m[1];
  if (m[1].startsWith('/document')) return { app: 'Google Docs', url: base + '/export?format=txt', format: 'txt' };
  if (m[1].startsWith('/presentation')) return { app: 'Google Slides', url: base + '/export/txt', format: 'txt' };
  // Sheets: export the tab on screen. The gid is in the hash (#gid=123) or the query.
  const gid = /[#&?]gid=(\d+)/.exec(u.hash)?.[1] || u.searchParams.get('gid') || '0';
  return { app: 'Google Sheets', url: base + `/export?format=csv&gid=${gid}`, format: 'csv' };
}

// Runs in the page, so the request carries the signed-in user's cookies.
// Not credentials:'include': the export redirects to a googleusercontent.com URL
// that carries its own token, and a credentialed cross-origin redirect fails CORS.
async function fetchText(url) {
  try {
    const r = await fetch(url, { credentials: 'same-origin' });
    return { status: r.status, type: r.headers.get('content-type') || '', body: await r.text() };
  } catch (e) {
    return { status: 0, type: '', body: '', error: String(e && e.message || e) };
  }
}

export async function siteText(page, opts = {}) {
  const ex = exportFor(page.url());
  if (!ex) return null;
  const title = (await page.title().catch(() => '')) || '(untitled)';
  const head = `# ${title}\nurl: ${page.url()}`;
  const r = await page.evaluate(fetchText, ex.url).catch((e) => ({ status: 0, body: '', error: e.message }));
  // A sign-in page or error page comes back as HTML; plain text or CSV is the real export.
  if (r.status !== 200 || /text\/html/i.test(r.type)) {
    return { note: `(${ex.app} export failed: ${r.error || 'status ' + r.status}${/text\/html/i.test(r.type) ? ', got html' : ''}. Showing the page text, which may be empty.)` };
  }
  const body = r.body.replace(/^﻿/, '').replace(/\r\n?/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  const max = opts.max ? Number(opts.max) : 40000;
  const cut = body.length > max;
  const note = `(${ex.app} draws text on a canvas, so this is its ${ex.format} export. "surf text --dom" reads the page instead.)`;
  return `${head}\n${note}\n\n${cut ? body.slice(0, max) + `\n… truncated at ${max} chars. Use --max N.` : body || '(the export is empty)'}`;
}

// ---------------------------------------------------------------------------
// Sign-in metadata for `surf auth` and `surf login` (src/commands/auth.js, src/commands/login.js).
// Pure data and pure functions: no browser, no network.
//
//   site       registrable domain the cookies live under (a cookie for .www.x.com counts for x.com)
//   cookies    names of the cookies that only exist while signed in. Any one present means "probably in".
//   login      the sign-in page
//   probe      a page that needs a session; with --verify surf opens it and looks where it lands
//   out        final URL pattern that means "signed out" (the probe bounced to a login or auth wall)
// ---------------------------------------------------------------------------
export const AUTH_SITES = [
  { site: 'instagram.com', cookies: ['sessionid', 'ds_user_id'], login: 'https://www.instagram.com/accounts/login/', probe: 'https://www.instagram.com/accounts/edit/', out: /\/accounts\/login|\/challenge\// },
  { site: 'facebook.com', cookies: ['c_user', 'xs'], login: 'https://www.facebook.com/login/', probe: 'https://www.facebook.com/settings', out: /\/login|\/checkpoint\// },
  { site: 'x.com', cookies: ['auth_token', 'twid'], login: 'https://x.com/i/flow/login', probe: 'https://x.com/settings/account', out: /\/i\/flow\/login|\/login|\/logout/ },
  { site: 'linkedin.com', cookies: ['li_at'], login: 'https://www.linkedin.com/login', probe: 'https://www.linkedin.com/feed/', out: /\/login|\/authwall|\/uas\/login|\/checkpoint\// },
  { site: 'indeed.com', cookies: ['SOCK', 'SHOE'], login: 'https://secure.indeed.com/auth', probe: 'https://myjobs.indeed.com/', out: /secure\.indeed\.com\/(auth|account\/login)/ },
  { site: 'google.com', cookies: ['SID', '__Secure-1PSID', '__Secure-3PSID'], login: 'https://accounts.google.com/', probe: 'https://myaccount.google.com/', out: /accounts\.google\.com\/(v3\/)?(signin|ServiceLogin|InteractiveLogin)/ },
  { site: 'github.com', cookies: ['user_session', 'dotcom_user'], login: 'https://github.com/login', probe: 'https://github.com/settings/profile', out: /github\.com\/(login|session)/ },
  { site: 'shopify.com', cookies: ['_identity_session', '_merchant_essential'], login: 'https://accounts.shopify.com/lookup', probe: 'https://accounts.shopify.com/accounts', out: /accounts\.shopify\.com\/(lookup|login|select)/ },
];

// Names that usually mark a session on a site surf has no entry for. Analytics and consent cookies are not sessions.
const SESSIONISH = /sess|auth|token|login|logged|^sid$|_sid$|^uid$|user_?id|jwt|remember/i;
const NOT_SESSION = /^(_ga|_gid|_gat|_fbp|_fbc|_gcl|__utm|_hj|_clck|_clsk|_uet|ajs_|amplitude|optimizely|_pin|_tt|__cf|cf_|_cfuvid|consent|cookie_?consent|euconsent|OptanonConsent|NID$|AEC$|1P_JAR)/i;

const hostOf = (s) => {
  const raw = String(s || '').trim();
  try { return new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`).hostname.replace(/^www\./, '').toLowerCase(); } catch { return raw.toLowerCase(); }
};

// Built-in entry for a domain or URL (www. and subdomains fold into the registrable site), else null.
export function siteRule(name) {
  const h = hostOf(name);
  return AUTH_SITES.find((r) => h === r.site || h.endsWith('.' + r.site)) || null;
}

// One site entry from profile.json "sites" (a string or an object), merged over the built-in rule.
// Object form: { site, login, probe, out (regex source), cookies: [names] }.
export function siteEntry(raw) {
  const o = typeof raw === 'string' ? { site: raw } : { ...(raw || {}) };
  const url = /^[a-z][a-z0-9+.-]*:\/\//i.test(o.site || '') ? o.site : null;
  const site = hostOf(o.site || o.login || o.probe || '');
  if (!site) return null;
  const base = siteRule(site) || {};
  const out = o.out ? (o.out instanceof RegExp ? o.out : new RegExp(o.out, 'i')) : base.out || /\/(login|log-in|signin|sign-in|auth)(\/|\?|$)/i;
  return {
    site,
    cookies: Array.isArray(o.cookies) && o.cookies.length ? o.cookies : base.cookies || null,
    login: o.login || base.login || (url ? url : `https://${site}/login`),
    probe: o.probe || base.probe || null,
    out,
    builtin: !!base.site && !o.login && !o.probe,
  };
}

// The sites `surf auth status` reports: profile.json first, then the built-ins it does not already list.
export function authSites(profileSites = [], { builtins = true } = {}) {
  const out = [], seen = new Set();
  for (const raw of Array.isArray(profileSites) ? profileSites : []) {
    const e = siteEntry(raw);
    if (e && !seen.has(e.site)) { seen.add(e.site); out.push({ ...e, configured: true }); }
  }
  if (builtins) for (const r of AUTH_SITES) if (!seen.has(r.site)) { seen.add(r.site); out.push({ ...siteEntry(r.site), configured: false }); }
  return out;
}

const cookieHost = (d) => String(d || '').replace(/^\./, '').toLowerCase();
export const cookieOn = (c, site) => { const d = cookieHost(c.domain); return d === site || d.endsWith('.' + site); };

// What the cookie jar says about one site. cookies: CDP Network.Cookie objects ({ name, domain, expires (s, -1 = session), session }).
// -> { site, status: 'likely-in' | 'session-only' | 'expired' | 'missing', cookies, auth: [names], expires: ms | null }
export function cookieState(entry, cookies, now = Date.now()) {
  const mine = cookies.filter((c) => cookieOn(c, entry.site));
  const isAuth = entry.cookies ? (c) => entry.cookies.includes(c.name) : (c) => SESSIONISH.test(c.name) && !NOT_SESSION.test(c.name);
  const auth = mine.filter((c) => isAuth(c) && c.value !== '' && c.value !== 'deleted');
  const exp = (c) => (c.session || !(c.expires > 0) ? null : c.expires * 1000);
  const live = auth.filter((c) => exp(c) === null || exp(c) > now);
  const lasting = live.map(exp).filter((t) => t !== null);
  let status;
  if (!auth.length) status = 'missing';
  else if (!live.length) status = 'expired';
  else if (lasting.length) status = 'likely-in';
  else status = 'session-only';
  const until = lasting.length ? Math.min(...lasting) : auth.length && !live.length ? Math.max(...auth.map(exp).filter(Boolean)) : null;
  return { site: entry.site, status, cookies: mine.length, auth: [...new Set(auth.map((c) => c.name))], expires: until };
}

// Where a --verify probe landed: signed out when the URL matches the site's out pattern or a password form shows.
export function probeVerdict(entry, finalUrl, { passwordForm = false } = {}) {
  if (entry.out && entry.out.test(finalUrl)) return 'logged-out';
  if (passwordForm) return 'logged-out';
  return 'logged-in';
}

// ---------------------------------------------------------------------------
// The home page's list: which sites a saved session is signed in to, by name, in the order they are shown.
// `on` is a cookie that exists only while signed in. Cookies that visitors get too (Medium's sid, Product Hunt's
// session, GitHub's dotcom_user, which outlives the login) are left out: a missing site is better than a wrong one.
// ---------------------------------------------------------------------------
const HOME_SITES = [
  ['Instagram', 'instagram.com', 'https://www.instagram.com/', 'sessionid'],
  ['YouTube', 'youtube.com', 'https://www.youtube.com/', 'LOGIN_INFO'],
  ['Gmail', 'google.com', 'https://mail.google.com/', '__Secure-1PSID'],
  ['X', 'x.com', 'https://x.com/home', 'auth_token'],
  ['Facebook', 'facebook.com', 'https://www.facebook.com/', 'c_user'],
  ['Threads', 'threads.com', 'https://www.threads.com/', 'sessionid'],
  ['TikTok', 'tiktok.com', 'https://www.tiktok.com/', 'sessionid'],
  ['LinkedIn', 'linkedin.com', 'https://www.linkedin.com/feed/', 'li_at'],
  ['Reddit', 'reddit.com', 'https://www.reddit.com/', 'reddit_session'],
  ['Pinterest', 'pinterest.com', 'https://www.pinterest.com/', '_auth'],
  ['GitHub', 'github.com', 'https://github.com/', 'user_session'],
  ['Claude', 'claude.ai', 'https://claude.ai/', 'sessionKey'],
  ['ChatGPT', 'chatgpt.com', 'https://chatgpt.com/', '__Secure-next-auth.session-token'],
  ['Indeed', 'indeed.com', 'https://www.indeed.com/', 'SOCK'],
  ['Amazon', 'amazon.com', 'https://www.amazon.com/', 'at-main'],
  ['Spotify', 'spotify.com', 'https://open.spotify.com/', 'sp_dc'],
  ['Twitch', 'twitch.tv', 'https://www.twitch.tv/', 'auth-token'],
  ['Notion', 'notion.so', 'https://www.notion.so/', 'token_v2'],
  ['Vercel', 'vercel.com', 'https://vercel.com/dashboard', 'authorization'],
  ['Figma', 'figma.com', 'https://www.figma.com/files', '__Host-figma.authn'],
];
export const siteRank = (name) => { const i = HOME_SITES.findIndex(([n]) => n === name); return i < 0 ? HOME_SITES.length : i; };
// Login libraries whose cookie only exists after a sign-in, so any site using one can be listed by its domain.
const LOGIN_LIB = /^(__Secure-|__Host-)?(next-auth|authjs|better-auth)\.session[-_]token(\.0)?$|^sb-.+-auth-token(\.0)?$/;

// cookies: cleaned snapshot cookies (expires in seconds, absent for a session cookie).
// -> [{ name, url, until }], until in ms or null. No cookie value is in there.
export function signedInSites(cookies) {
  const found = new Map();
  const add = (name, url, c) => {
    const until = c.expires > 0 ? c.expires * 1000 : null;
    const cur = found.get(name);
    if (!cur) found.set(name, { name, url, until });
    else if (cur.until !== null && (until === null || until > cur.until)) cur.until = until;
  };
  for (const [name, site, url, on] of HOME_SITES) for (const c of cookies) if (c.value && (c.name === on || c.name === `${on}.0`) && cookieOn(c, site)) add(name, url, c);
  for (const c of cookies) {
    const host = cookieHost(c.domain).replace(/^www\./, '');
    if (!c.value || !LOGIN_LIB.test(c.name) || !host.includes('.') || /^[\d.]+$/.test(host) || HOME_SITES.some(([, site]) => cookieOn(c, site))) continue;
    add(host, `https://${host}/`, c);
  }
  return [...found.values()];
}
