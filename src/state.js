// Logins and site data, portable:
//
//   state save <file> / state load <file>   cookies plus localStorage, Playwright storageState JSON
//   cookie-set / cookie-rm                  write one cookie, delete cookies by name
//   storage-set / storage-rm / storage-clear  localStorage (or --session-storage) of the current tab
//
// The read forms (cookies, storage) stay in commands.js.
//
// File format is what Playwright's context.storageState() writes, so a file from either
// side loads in the other: { cookies: [...], origins: [{ origin, localStorage: [{ name, value }] }] }.
// With --session-storage, each origin also gets "sessionStorage" in the same shape (Playwright ignores it).
import fs from 'node:fs';
import path from 'node:path';

const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
const one = (e) => String(e?.message ?? e).split('\n')[0].replace(/^[A-Za-z]+\.[A-Za-z]+: /, '');
const race = (p, ms) => {
  let t;
  return Promise.race([Promise.resolve(p).catch(() => undefined), new Promise((r) => { t = setTimeout(r, ms); })]).finally(() => clearTimeout(t));
};
// --session is taken by the client (it picks the surf session), so sessionStorage gets its own flag.
const ss = (f) => !!(f['session-storage'] || f.ss);
const web = (u) => /^https?:/i.test(u || '');
const originOf = (u) => { try { return new URL(u).origin; } catch { return null; } };

// Same rule as net.js: "--domain x.com" arrives as domain=true plus a stray "x.com" at the end of args.
function takeValues(args, f, names, min = 0) {
  const want = Object.keys(f).filter((k) => names.includes(k) && f[k] === true);
  if (want.length && want.length > args.length - min) throw new Error(`--${want[want.length - 1]} needs a value, for example --${want[want.length - 1]}=VALUE`);
  const pos = args.slice(0, args.length - want.length);
  const extra = args.slice(args.length - want.length);
  const out = { ...f };
  want.forEach((k, i) => { out[k] = extra[i]; });
  return { pos, f: out };
}

const ctxOf = (s) => (s.root || s).context;

// The tab the command works on, which must show a real web page.
async function webPage(s, what) {
  const page = await s.page();
  if (!web(page.url())) throw new Error(`${what} needs a web page, this tab is on ${page.url() || 'nothing'}. Run "surf open <url>" on the site first.`);
  return page;
}

// ---- storage on one page -----------------------------------------------------

function STORE_OP({ op, sess, key, value, items }) {
  const st = sess ? sessionStorage : localStorage;
  if (op === 'set') st.setItem(key, value);
  else if (op === 'rm') { const had = st.getItem(key) !== null; st.removeItem(key); return had; }
  else if (op === 'clear') { const n = st.length; st.clear(); return n; }
  else if (op === 'dump') return Object.keys(st).map((k) => ({ name: k, value: st.getItem(k) }));
  else if (op === 'load') { for (const { name, value } of items) st.setItem(name, value); return items.length; }
  return st.length;
}

// ---- expiry ---------------------------------------------------------------------

// 3600 (seconds from now), 1767225600 (unix time), 30d / 12h / 15m, or a date.
function parseExpires(v) {
  const s = String(v).trim();
  const now = Date.now() / 1000;
  let m;
  if (/^\d+$/.test(s)) { const n = Number(s); return n > 1e9 ? n : now + n; }
  if ((m = /^(\d+)\s*([smhd])$/i.exec(s))) return now + Number(m[1]) * { s: 1, m: 60, h: 3600, d: 86400 }[m[2].toLowerCase()];
  const t = Date.parse(s);
  if (Number.isNaN(t)) throw new Error(`--expires "${v}" is not a time. Use seconds from now (3600), 30d, 12h, a unix time, or a date like 2027-01-01.`);
  return t / 1000;
}

const SAMESITE = { strict: 'Strict', lax: 'Lax', none: 'None' };

// ---- state file -----------------------------------------------------------------

function readState(file) {
  const abs = path.resolve(file);
  if (!fs.existsSync(abs)) throw new Error(`no file ${abs}. Save one first: surf state save ${file}`);
  let j;
  try { j = JSON.parse(fs.readFileSync(abs, 'utf8')); } catch (e) { throw new Error(`${abs} is not JSON (${one(e)}). Use a file written by "surf state save" or Playwright storageState().`); }
  if (!j || typeof j !== 'object' || (!Array.isArray(j.cookies) && !Array.isArray(j.origins))) {
    throw new Error(`${abs} is not a storage state file. It needs {"cookies": [...], "origins": [...]}, as written by "surf state save" or Playwright storageState().`);
  }
  return { abs, cookies: j.cookies || [], origins: j.origins || [] };
}

// Cookies from a file: keep the fields Playwright's addCookies takes.
function cleanCookie(c) {
  const out = { name: String(c.name), value: String(c.value ?? ''), domain: c.domain, path: c.path || '/' };
  if (c.expires !== undefined && c.expires !== null && c.expires > 0) out.expires = Number(c.expires);
  if (c.httpOnly) out.httpOnly = true;
  if (c.secure) out.secure = true;
  if (c.sameSite && SAMESITE[String(c.sameSite).toLowerCase()]) out.sameSite = SAMESITE[String(c.sameSite).toLowerCase()];
  if (!out.domain && c.url) { delete out.domain; delete out.path; out.url = c.url; }
  return out;
}

async function addCookies(ctx, list) {
  try { await ctx.addCookies(list); return { ok: list.length, bad: [] }; } catch {}
  const bad = [];
  for (const c of list) await ctx.addCookies([c]).catch((e) => bad.push(`${c.name} (${one(e)})`));
  return { ok: list.length - bad.length, bad };
}

// Write localStorage for an origin no tab is on: a throwaway tab whose request to that
// origin is answered locally with a blank page, so the real site is never contacted.
async function loadOrigin(s, ctx, origin, items) {
  const root = s.root || s;
  const keepRoot = root.current, keepView = s.current;
  const page = await ctx.newPage();
  try {
    await page.route('**/*', (r) => r.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><title>surf state</title>' }));
    await page.goto(origin + '/', { waitUntil: 'domcontentloaded', timeout: 10000 });
    await page.evaluate(STORE_OP, { op: 'load', sess: false, items });
  } finally {
    await page.close({ runBeforeUnload: false }).catch(() => {});
    // Opening a tab makes it current; put the agent back where it was.
    if (keepRoot && !keepRoot.isClosed()) root.current = keepRoot;
    if (s !== root && keepView && !keepView.isClosed()) s.current = keepView;
  }
}

// ---- commands -----------------------------------------------------------------

export const stateCommands = {
  // state save <file> [--all] [--session-storage] | state load <file>
  async state(s, args, flags) {
    const { pos: [op, file], f } = takeValues(args, flags, ['out']);
    const target = file || (f.out !== true && f.out);
    if (op !== 'save' && op !== 'load') throw new Error('usage: surf state save <file.json> [--all] [--session-storage] | surf state load <file.json>');
    if (!target) throw new Error(`usage: surf state ${op} <file.json>`);
    await s.ensure?.();
    const ctx = ctxOf(s);
    if (op === 'save') {
      const pages = s.pages().filter((p) => web(p.url()));
      if (!pages.length && !f.all) throw new Error('no web page is open, so there is nothing to save. Open the site first (surf open <url>), or pass --all to save every cookie in this profile.');
      const urls = [...new Set(pages.map((p) => p.url()))];
      const cookies = f.all ? await ctx.cookies() : await ctx.cookies(urls);
      const byOrigin = new Map();
      for (const p of pages) {
        const o = originOf(p.url());
        if (byOrigin.has(o)) continue;
        const ls = await race(p.evaluate(STORE_OP, { op: 'dump', sess: false }), 2000);
        if (!ls) continue; // busy or crashed tab: skip rather than hang
        const entry = { origin: o, localStorage: ls };
        if (ss(f)) entry.sessionStorage = (await race(p.evaluate(STORE_OP, { op: 'dump', sess: true }), 2000)) || [];
        byOrigin.set(o, entry);
      }
      const origins = [...byOrigin.values()];
      const abs = path.resolve(target);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, JSON.stringify({ cookies, origins }, null, 2), { mode: 0o600 });
      const keys = origins.reduce((n, o) => n + o.localStorage.length, 0);
      return `saved ${plural(cookies.length, 'cookie')} and ${plural(keys, 'localStorage key')} for ${origins.map((o) => o.origin).join(', ') || 'no origin'} to ${abs}. `
        + 'It holds login sessions: keep it private, never commit or share it.';
    }
    const st = readState(target);
    const res = await addCookies(ctx, st.cookies.map(cleanCookie));
    let keys = 0, sess = 0;
    const done = [];
    for (const o of st.origins) {
      const origin = originOf(o.origin);
      if (!origin) continue;
      const items = (o.localStorage || []).filter((x) => x && x.name !== undefined).map((x) => ({ name: String(x.name), value: String(x.value ?? '') }));
      const open = s.pages().filter((p) => originOf(p.url()) === origin);
      try {
        if (open.length) await open[0].evaluate(STORE_OP, { op: 'load', sess: false, items });
        else if (items.length) await loadOrigin(s, ctx, origin, items);
      } catch (e) { throw new Error(`could not write localStorage for ${origin}: ${one(e)}`); }
      // sessionStorage lives in one tab; only tabs already on that origin can take it.
      const ss = (o.sessionStorage || []).map((x) => ({ name: String(x.name), value: String(x.value ?? '') }));
      if (ss.length) for (const p of open) { await race(p.evaluate(STORE_OP, { op: 'load', sess: true, items: ss }), 2000); sess += ss.length; }
      keys += items.length;
      done.push(origin);
    }
    const bad = res.bad.length ? ` Skipped ${plural(res.bad.length, 'cookie')}: ${res.bad.slice(0, 3).join('; ')}${res.bad.length > 3 ? '…' : ''}.` : '';
    return `loaded ${plural(res.ok, 'cookie')} and ${plural(keys, 'localStorage key')}${sess ? ` (+${sess} sessionStorage)` : ''}${done.length ? ` for ${done.join(', ')}` : ''} from ${st.abs}.${bad} Reload open tabs to use them: surf reload`;
  },

  // cookie-set <name> <value> | <name=value>  [--url u | --domain d] [--path /] [--expires 30d] [--httponly] [--secure] [--samesite Lax]
  async ['cookie-set'](s, args, flags) {
    const { pos, f } = takeValues(args, flags, ['domain', 'path', 'expires', 'samesite'], 1);
    let [name, value] = pos;
    if (pos.length === 1 && name.includes('=')) { const i = name.indexOf('='); value = name.slice(i + 1); name = name.slice(0, i); }
    if (!name || value === undefined || pos.length > 2) throw new Error('usage: surf cookie-set <name> <value> [--domain example.com] [--path /] [--expires 30d] [--httponly] [--secure] [--samesite Lax]. Quote values with spaces.');
    const ctx = ctxOf(s);
    const c = { name, value };
    let check;
    if (f.domain && f.domain !== true) {
      c.domain = String(f.domain);
      c.path = f.path && f.path !== true ? String(f.path) : '/';
      check = `http${f.secure ? 's' : ''}://${c.domain.replace(/^\./, '')}${c.path}`;
    } else {
      let url = f.url && f.url !== true ? String(f.url) : null;
      if (!url) url = (await webPage(s, 'cookie-set without --domain or --url')).url();
      if (!web(url)) url = 'https://' + url;
      const u = new URL(url);
      c.url = `${u.origin}${f.path && f.path !== true ? String(f.path) : '/'}`;
      check = c.url;
    }
    if (f.expires !== undefined) c.expires = parseExpires(f.expires);
    if (f.httponly) c.httpOnly = true;
    if (f.secure) c.secure = true;
    if (f.samesite !== undefined) {
      const v = SAMESITE[String(f.samesite).toLowerCase()];
      if (!v) throw new Error(`--samesite must be Strict, Lax or None, got "${f.samesite}"`);
      if (v === 'None' && !c.secure) throw new Error('--samesite None needs --secure (Chrome drops SameSite=None cookies that are not Secure)');
      c.sameSite = v;
    }
    try { await ctx.addCookies([c]); }
    catch (e) { throw new Error(`Chrome rejected the cookie: ${one(e)}. Give --url https://site/ or --domain site.com.`); }
    const got = (await ctx.cookies(check)).find((x) => x.name === name);
    if (!got && !c.secure) throw new Error(`Chrome did not keep cookie ${name}. A cookie on an http page cannot be --secure, and --domain must match the site.`);
    const where = got ? `${got.domain}${got.path}` : c.domain || c.url;
    const exp = c.expires ? `expires ${new Date(c.expires * 1000).toISOString().slice(0, 16).replace('T', ' ')}` : 'session';
    return `set cookie ${name} on ${where}, ${exp}${c.httpOnly ? ', httpOnly' : ''}${c.secure ? ', secure' : ''}${c.sameSite ? ', ' + c.sameSite : ''}. Reload to send it: surf reload`;
  },

  // cookie-rm <name> [--domain d]
  async ['cookie-rm'](s, args, flags) {
    const { pos: [name], f } = takeValues(args, flags, ['domain', 'path'], 1);
    if (!name) throw new Error('usage: surf cookie-rm <name> [--domain example.com]. To remove every cookie: surf cookies clear');
    const ctx = ctxOf(s);
    const match = (c) => c.name === name && (!f.domain || c.domain.includes(String(f.domain))) && (!f.path || c.path === f.path);
    const before = (await ctx.cookies()).filter(match);
    if (!before.length) throw new Error(`no cookie named ${name}${f.domain ? ` on ${f.domain}` : ''}. "surf cookies" lists this page's cookies.`);
    for (const c of before) await ctx.clearCookies({ name: c.name, domain: c.domain, path: c.path });
    return `removed ${plural(before.length, 'cookie')} named ${name} (${[...new Set(before.map((c) => c.domain))].join(', ')})`;
  },

  // storage-set <key> <value> [--session-storage]
  async ['storage-set'](s, args, f) {
    const [key, ...rest] = args;
    if (!key || !rest.length) throw new Error('usage: surf storage-set <key> <value> [--session-storage]. Quote JSON values.');
    const value = rest.join(' ');
    const page = await webPage(s, 'storage-set');
    await page.evaluate(STORE_OP, { op: 'set', sess: ss(f), key, value });
    const len = value.length;
    return `${ss(f) ? 'sessionStorage' : 'localStorage'} ${key} set (${len} char${len === 1 ? '' : 's'}) for ${originOf(page.url())}. Reload if the page reads it on load: surf reload`;
  },

  // storage-rm <key> [--session-storage]
  async ['storage-rm'](s, [key], f) {
    if (!key) throw new Error('usage: surf storage-rm <key> [--session-storage]. "surf storage" lists the keys.');
    const page = await webPage(s, 'storage-rm');
    const had = await page.evaluate(STORE_OP, { op: 'rm', sess: ss(f), key });
    const kind = ss(f) ? 'sessionStorage' : 'localStorage';
    if (!had) throw new Error(`no ${kind} key "${key}" on ${originOf(page.url())}. ${ss(f) ? 'surf eval "Object.keys(sessionStorage)"' : '"surf storage"'} lists the keys.`);
    return `removed ${kind} ${key} from ${originOf(page.url())}`;
  },

  // storage-clear [--session-storage]
  async ['storage-clear'](s, a, f) {
    const page = await webPage(s, 'storage-clear');
    const n = await page.evaluate(STORE_OP, { op: 'clear', sess: ss(f) });
    return `cleared ${plural(n, ss(f) ? 'sessionStorage key' : 'localStorage key')} from ${originOf(page.url())}`;
  },
};
