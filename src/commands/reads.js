// Reads: snap, find, links, text, html, eval, console, network, cookies, storage, list, has.
// get, is and count live in src/reads.js, with the in-page halves of list and has.
import fs from 'node:fs';
import path from 'node:path';
import * as snap from '../snapshot.js';
import * as fast from '../fastact.js';
import * as sites from '../sites.js';
import { listElements, hasCheck } from '../reads.js';
import { registry, sleep, oneLine, clip, pst, pullConsole, target, hintFor, popupLines } from './shared.js';

export const commands = {
  async snap(s, [sel], f) {
    const page = await s.page();
    await fast.quiet(page); // one evaluate; returns at once unless the DOM changed in the last 40ms
    const out = await snap.snapshot(page, { ...f, selector: sel });
    const notes = popupLines(s), hint = await hintFor(page, s, undefined, true);
    return typeof out === 'string' && (notes.length || hint) ? [...notes, out, hint].filter(Boolean).join('\n') : out;
  },

  async text(s, [sel], f) {
    const page = await s.page();
    if (sel) return (await target(s, sel, f)).innerText();
    const site = f.dom ? null : await sites.siteText(page, f); // canvas apps (Google Docs) read through their export
    if (typeof site === 'string') return site;
    const out = await snap.pageText(page, f);
    return site ? `${site.note}\n${out}` : out;
  },

  async html(s, [sel], f) {
    const page = await s.page();
    const html = sel ? await (await target(s, sel, f)).evaluate((e) => e.outerHTML) : await page.content();
    if (f.out) { fs.writeFileSync(f.out, html); return `${f.out} (${html.length} chars)`; }
    return html;
  },

  // find <query>: where is the thing I want to click or fill?
  async find(s, args, f) {
    const page = await s.page();
    const st = pst(page);
    const q = args.join(' ');
    if (!q) throw new Error('missing query. Example: surf find "sign in"');
    if (typeof snap.find === 'function') {
      // Right after open or a click the element may render a moment later: retry up to 1.5s if recent, else one quick recheck.
      let r = await snap.find(page, q, f);
      const miss = (x) => typeof x === 'string' && x.startsWith('no interactive element matches');
      const retryMs = (Date.now() - (st.lastActAt || 0) < 3500) ? 1500 : 200;
      for (let end = Date.now() + retryMs; miss(r) && Date.now() < end && !page.isClosed();) {
        await sleep(Math.min(200, retryMs));
        r = await snap.find(page, q, f).catch(() => r);
      }
      return typeof r === 'string' ? r : JSON.stringify(r, null, 2);
    }
    const hits = await page.evaluate(FIND, q);
    if (!hits.length) return `no match for "${q}". Try a shorter word, or "surf snap".`;
    return hits.map((h, i) => `${i + 1}. ${h.role} "${h.text}" (${h.via})${h.disabled ? ' [disabled]' : ''}  ->  ${h.sel}`).join('\n');
  },

  // links [filter]: every link as "text -> url"
  async links(s, args, f) {
    const page = await s.page();
    const filter = args.join(' ');
    if (typeof snap.links === 'function') {
      const r = await snap.links(page, { ...f, filter });
      return typeof r === 'string' ? r : JSON.stringify(r, null, 2);
    }
    const lq = filter.toLowerCase();
    const seen = new Set();
    const rows = (await page.evaluate(LINKS)).filter((l) => {
      const key = l.text + '\0' + l.href;
      if (seen.has(key) || /^javascript:/i.test(l.href)) return false;
      seen.add(key);
      return !lq || l.text.toLowerCase().includes(lq) || l.href.toLowerCase().includes(lq);
    });
    if (!rows.length) return filter ? `no links match "${filter}"` : '(no links)';
    const max = f.max ? Number(f.max) : 200;
    return [...rows.slice(0, max).map((l) => `${clip(l.text || '(no text)', 80)} -> ${l.href}`), ...(rows.length > max ? [`… ${rows.length - max} more, narrow with a filter`] : [])].join('\n');
  },

  // list <selector> [--attr href,src] [--max N] [--json]: one crisp line per match, no eval needed.
  async list(s, args, f) {
    const page = await s.page();
    await fast.quiet(page);
    return listElements(page, args.join(' '), f);
  },

  // has <text|selector> [--selector] [--quiet] [--timeout ms]: "yes", or the error "not found: ..." (exit 1).
  async has(s, args, f) {
    const page = await s.page();
    await fast.quiet(page);
    return hasCheck(page, args.join(' '), f);
  },

  async eval(s, args, f) {
    const page = await s.page();
    // eval --file <path>: the client usually reads the file itself; this covers callers that send the flag through.
    if (f.file !== undefined && f.file !== false) {
      const p = typeof f.file === 'string' ? f.file : args.shift();
      if (!p) throw new Error('missing file path for --file. Example: surf eval --file script.js');
      const abs = path.resolve(p);
      if (!fs.existsSync(abs)) throw new Error(`eval --file not found: ${abs}`);
      args = [fs.readFileSync(abs, 'utf8')];
    }
    const code = args.join(' ');
    if (!code.trim()) throw new Error('missing code. Example: surf eval document.title');
    let r = await page.evaluate(EVAL, code).catch((e) => { throw new Error(oneLine(e)); });
    if (r.csp) { // the page's CSP forbids new Function; let CDP compile it instead
      const src = code.replace(/;\s*$/, '');
      r = await page.evaluate(`(async () => (${src}\n))()`).then((v) => ({ v }), (e) => {
        if (!/SyntaxError/.test(e.message)) throw new Error(oneLine(e));
        return page.evaluate(`(async () => { ${code}\n })()`).then((v) => ({ v, body: true }), (e2) => { throw new Error(oneLine(e2)); });
      });
    }
    if (r.v === undefined && r.body && !/\breturn\b/.test(code)) return 'undefined (a statement body needs "return" to give a value)';
    return fmt(r.v);
  },

  // console [--clear] [--max N]
  async console(s, a, f) {
    const page = await s.page();
    const st = pst(page);
    await pullConsole(page, st);
    if (f.clear) { const n = st.console.length; st.console.length = 0; return `cleared ${n} messages`; }
    const rows = st.console.slice(-(f.max ? Number(f.max) : 50));
    return rows.length ? rows.map((r) => `[${r.type}] ${clip(r.text, 300)}${r.at ? `  (${r.at})` : ''}`).join('\n') : '(no console messages)';
  },

  // network [--clear] [--filter str] [--max N]
  async network(s, [arg], f) {
    const st = pst(await s.page());
    if (f.clear) { const n = st.net.length; st.net.length = 0; return `cleared ${n} requests`; }
    const filter = (f.filter === true ? arg : f.filter)?.toLowerCase();
    const line = (r) => `${r.m.padEnd(4)} ${String(r.status).padEnd(4)} ${r.type.padEnd(10)} ${r.ms === null ? '   ...' : String(r.ms).padStart(5) + 'ms'}  ${clip(r.url, 140)}${r.err ? `  ${r.err}` : ''}`;
    const rows = st.net.map(line).filter((l) => !filter || l.toLowerCase().includes(filter)).slice(-(f.max ? Number(f.max) : 50));
    return rows.length ? rows.join('\n') : '(no requests)';
  },

  // cookies [get|clear] [domain] | cookies set ... (src/state.js)
  async cookies(s, [a, b, ...more], f) {
    if (a === 'set' && registry['cookie-set']) return registry['cookie-set'](s, [b, ...more].filter((x) => x !== undefined), f);
    const page = await s.page();
    let mode = a, domain = b;
    if (a && a !== 'get' && a !== 'clear') { mode = 'get'; domain = a; }
    if (mode === 'clear') {
      const n = (await s.context.cookies()).length;
      await s.context.clearCookies(domain ? { domain: new RegExp(escapeRe(domain)) } : undefined);
      return `cleared ${n - (await s.context.cookies()).length} cookies${domain ? ` matching ${domain}` : ''}`;
    }
    // No domain: what this page would send. A domain: every stored cookie that contains it.
    const all = domain ? (await s.context.cookies()).filter((c) => c.domain.includes(domain)) : await s.context.cookies(page.url());
    return all.length ? all.map(fmtCookie).join('\n') : '(no cookies)';
  },

  // storage [--session-storage|--ss]: localStorage (or sessionStorage) of the current origin.
  // storage set|rm|clear ... go to src/state.js. Not --session: the client takes that one for the surf session.
  async storage(s, a, f) {
    const sub = { set: 'storage-set', rm: 'storage-rm', clear: 'storage-clear' }[a[0]];
    if (sub && registry[sub]) return registry[sub](s, a.slice(1), f);
    const page = await s.page();
    const sess = !!(f['session-storage'] || f.ss);
    const { origin, rows } = await page.evaluate((sess) => {
      const st = sess ? sessionStorage : localStorage;
      return { origin: location.origin, rows: Object.keys(st).map((k) => [k, st.getItem(k)]) };
    }, sess);
    const head = `${sess ? 'sessionStorage' : 'localStorage'} for ${origin} (${rows.length})`;
    return [head, ...rows.map(([k, v]) => `${clip(k, 60)} = ${clip(v, 120)}`)].join('\n');
  },
};

// ---------------------------------------------------------------------------
// Eval
// ---------------------------------------------------------------------------
// Expression first ("document.title", "(()=>{return 5})()", trailing ; allowed), then a statement
// body ("const a = 1; return a"). Decided by compiling, never by guessing from the text.
const EVAL = async (code) => {
  const src = code.replace(/;\s*$/, '');
  let fn, body = false;
  try { fn = new Function('return (' + src + '\n)'); }
  catch (e) {
    if (e instanceof EvalError) return { csp: true };
    try { fn = new (Object.getPrototypeOf(async function () {}).constructor)(code); body = true; }
    catch (e2) { if (e2 instanceof EvalError) return { csp: true }; throw e2; }
  }
  let v = await fn();
  if (v instanceof Element) v = v.outerHTML.slice(0, 500);
  return { v, body };
};
const fmt = (v) => {
  if (typeof v === 'string') return v === '' ? '""' : v; // an empty string must not print as nothing
  const j = JSON.stringify(v);
  if (j === undefined) return 'undefined';
  return j.length <= 200 ? j : JSON.stringify(v, null, 2);
};

const fmtCookie = (c) => `${c.name}=${clip(c.value, 60)}  ${c.domain}${c.path}${c.httpOnly ? ' httpOnly' : ''}${c.secure ? ' secure' : ''}${c.sameSite && c.sameSite !== 'None' ? ' ' + c.sameSite : ''}  ${c.expires > 0 ? 'expires ' + new Date(c.expires * 1000).toISOString().slice(0, 10) : 'session'}`;
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Fallback for "find" when snapshot.js has none: scan the DOM for the query in every
// place a person would read a label, and hand back a selector that resolves to exactly that element.
const FIND = (q) => {
  const lq = q.toLowerCase();
  const cssPath = (e) => {
    if (e.id && document.querySelectorAll('#' + CSS.escape(e.id)).length === 1) return '#' + CSS.escape(e.id);
    const parts = [];
    for (let n = e; n && n.nodeType === 1 && n !== document.documentElement; n = n.parentElement) {
      if (n.id && document.querySelectorAll('#' + CSS.escape(n.id)).length === 1) { parts.unshift('#' + CSS.escape(n.id)); break; }
      const same = n.parentElement ? [...n.parentElement.children].filter((c) => c.tagName === n.tagName) : [n];
      parts.unshift(n.tagName.toLowerCase() + (same.length > 1 ? `:nth-of-type(${same.indexOf(n) + 1})` : ''));
    }
    return parts.join(' > ');
  };
  const out = [];
  const seen = new Set();
  const NAMED = /^(A|BUTTON|SUMMARY|LABEL|H\d|LI|TD|TH)$/;
  for (const e of document.querySelectorAll('a,button,input,select,textarea,summary,[role],[onclick],[contenteditable],label,h1,h2,h3,h4,h5,h6,li,td,th,p,span,div,img')) {
    if (out.length >= 12) break;
    const r = e.getBoundingClientRect();
    if (!r.width && !r.height) continue;
    const own = [...e.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent).join(' ');
    const label = e.labels ? [...e.labels].map((l) => l.innerText).join(' ') : '';
    const fields = [['text', NAMED.test(e.tagName) || e.getAttribute('role') ? e.innerText : own], ['label', label], ['aria-label', e.getAttribute('aria-label')], ['placeholder', e.getAttribute('placeholder')], ['title', e.getAttribute('title')], ['alt', e.getAttribute('alt')], ['value', /^(submit|button)$/.test(e.type) ? e.value : ''], ['name', e.getAttribute('name')]];
    const hit = fields.find(([, v]) => v && String(v).toLowerCase().includes(lq));
    if (!hit) continue;
    const key = cssPath(e);
    if (seen.has(key)) continue;
    seen.add(key);
    const role = e.getAttribute('role') || ({ A: 'link', BUTTON: 'button', SELECT: 'combobox', TEXTAREA: 'textbox' }[e.tagName]) || (e.tagName === 'INPUT' ? e.type : e.tagName.toLowerCase());
    out.push({ role, via: hit[0], text: String(hit[1]).replace(/\s+/g, ' ').trim().slice(0, 70), sel: key, disabled: !!e.disabled });
  }
  return out;
};

const LINKS = () => [...document.querySelectorAll('a[href]')].map((a) => ({ text: (a.innerText || a.getAttribute('aria-label') || a.title || a.querySelector('img[alt]')?.alt || '').replace(/\s+/g, ' ').trim(), href: a.href }));

export { EVAL, fmt, fmtCookie, escapeRe, FIND, LINKS };
