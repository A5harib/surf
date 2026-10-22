// Every CLI verb. Each handler gets (session, args, flags) and returns a string
// (printed as-is) or an object (printed as JSON). Throw to report an error.
//
// Shape of an action: resolve target -> do it (with fallbacks) -> settle -> report.
// Settling is event driven (navigation, DOM quiet, in-flight XHR), never a fixed sleep.
import fs from 'node:fs';
import path from 'node:path';
import * as snap from './snapshot.js';
import { SHOTS, HOME, PROFILE } from './paths.js';

// Sibling modules are optional: a missing or broken one must not stop the daemon booting.
const optional = (f) => import(f).catch(() => ({}));
const { visionCommands } = await optional('./vision.js');
const { fastCommands, reapplyFastMode, fastReady } = await optional('./fast.js');

// @e3, e3, @f1e3 (element 3 inside frame 1)
const REF = /^@?(f\d+)?e\d+$/;
const NAV_CAP = 10000;
const RING = 200;
const DL_DIR = path.join(HOME, 'downloads');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Wait for p, but never longer than ms. Returns undefined on timeout, swallows late errors.
const race = (p, ms) => {
  let t;
  return Promise.race([Promise.resolve(p).catch(() => undefined), new Promise((r) => { t = setTimeout(r, ms); })]).finally(() => clearTimeout(t));
};
const until = async (cond, ms) => {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await sleep(10);
  return cond();
};
const timeout = (f) => (f.timeout ? Number(f.timeout) : 5000);
const sec = (ms) => `${Math.round(ms / 100) / 10}s`;
const oneLine = (m) => String(m?.message ?? m).split('\n')[0].replace(/^[A-Za-z]+\.[A-Za-z]+: /, '');
const clip = (s, n) => { s = String(s).replace(/\s+/g, ' '); return s.length > n ? s.slice(0, n - 1) + '…' : s; };

function normalizeUrl(u) {
  if (!u) throw new Error('missing url');
  if (/^[a-z][a-z0-9+.-]*:/i.test(u)) return u;
  if (/^(localhost|127\.|\d+\.\d+\.\d+\.\d+)/.test(u)) return 'http://' + u;
  return 'https://' + u;
}

// ---------------------------------------------------------------------------
// Per-page state. Pages can appear any time (popups), so every command starts by
// hooking whatever is new. WeakMaps mean closed pages are collected with their buffers.
// ---------------------------------------------------------------------------
const PAGES = new WeakMap();
const CONTEXTS = new WeakSet();
const events = []; // things worth telling the agent about: dialogs, downloads, new tabs
let dialogPolicy = null; // { action, text, keep } set by "surf dialog", used by the next confirm/prompt

const push = (arr, x) => { arr.push(x); if (arr.length > RING) arr.shift(); };
const note = (e) => { e.t = Date.now(); events.push(e); if (events.length > 50) events.shift(); };
// Dialogs and downloads can fire between commands, so they stay queued for the next
// action (up to a minute). New-tab events only count when made during that action.
function takeEvents(since) {
  const cut = Date.now() - 60000;
  const out = events.filter((e) => e.t > cut && (e.kind !== 'tab' || e.t >= since));
  events.length = 0;
  return out;
}
async function eventLines(list) {
  const out = [];
  for (const e of list) {
    if (e.kind === 'dialog') out.push(`dialog ${e.type} "${clip(e.message, 120)}" ${e.result}`);
    else if (e.kind === 'download') {
      await race(e.done, 20000);
      out.push(e.path ? `download -> ${e.path}` : e.error ? `download ${e.name} failed: ${e.error}` : `download ${e.name} started, still saving`);
    }
  }
  return out;
}

function safeName(n) {
  return path.basename(n || 'download').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_') || 'download';
}
function uniquePath(dir, name) {
  const ext = path.extname(name), base = path.basename(name, ext);
  let p = path.join(dir, name);
  for (let i = 1; fs.existsSync(p); i++) p = path.join(dir, `${base} (${i})${ext}`);
  return p;
}

function hookPage(page) {
  let st = PAGES.get(page);
  if (st) return st;
  st = { console: [], net: [], pending: new Set(), inflight: new Set(), navCount: 0, docLoads: 0, navPending: 0 };
  PAGES.set(page, st);
  const byReq = new Map();

  page.on('console', (m) => {
    const loc = m.location();
    const e = { type: m.type() === 'warning' ? 'warn' : m.type(), text: m.text(), at: loc.url ? `${loc.url.split('/').pop().split('?')[0]}:${loc.lineNumber + 1}` : '' };
    push(st.console, e);
    // Objects print as "JSHandle@object"; resolve them so the log is readable.
    if (e.text.includes('JSHandle@')) {
      Promise.all(m.args().map((a) => a.jsonValue().then((v) => (typeof v === 'string' ? v : JSON.stringify(v)), () => '?').finally(() => a.dispose().catch(() => {}))))
        .then((parts) => { e.text = parts.join(' '); }).catch(() => {});
    }
  });
  page.on('pageerror', (err) => push(st.console, { type: 'pageerror', text: clip(err?.message || err, 400), at: '' }));
  page.on('framenavigated', (fr) => { if (fr === page.mainFrame()) st.navCount++; });

  page.on('request', (r) => {
    const e = { m: r.method(), url: r.url(), type: r.resourceType(), t: Date.now(), status: '...', ms: null, nav: false };
    try { e.nav = r.isNavigationRequest() && r.frame() === page.mainFrame(); } catch {} // service worker requests have no frame
    if (e.nav) { st.navPending++; st.docLoads++; }
    if (e.type !== 'eventsource' && e.type !== 'websocket') st.pending.add(r);
    if (e.type === 'xhr' || e.type === 'fetch') st.inflight.add(r);
    byReq.set(r, e);
    push(st.net, e);
  });
  const endNav = (e) => { if (e?.nav) { e.nav = false; st.navPending = Math.max(0, st.navPending - 1); } };
  // A navigation counts as committing once headers arrive; we do not wait for the body.
  page.on('response', (resp) => { const e = byReq.get(resp.request()); if (e) { e.status = resp.status(); endNav(e); } });
  page.on('requestfinished', (r) => {
    const e = byReq.get(r);
    if (e) { e.ms = Date.now() - e.t; endNav(e); byReq.delete(r); }
    st.pending.delete(r); st.inflight.delete(r);
  });
  page.on('requestfailed', (r) => {
    const e = byReq.get(r);
    if (e) { e.status = 'ERR'; e.err = r.failure()?.errorText; e.ms = Date.now() - e.t; endNav(e); byReq.delete(r); }
    st.pending.delete(r); st.inflight.delete(r);
  });

  // An unanswered dialog freezes the page, so these must always resolve.
  // alert and beforeunload have one sane answer; only confirm and prompt obey the policy.
  page.on('dialog', async (d) => {
    const type = d.type();
    const pol = type === 'confirm' || type === 'prompt' ? dialogPolicy : null;
    if (pol && !pol.keep) dialogPolicy = null;
    const dismiss = pol?.action === 'dismiss';
    const ev = { kind: 'dialog', type, message: d.message(), result: dismiss ? 'dismissed' : 'accepted' };
    if (type === 'prompt' && !dismiss && pol?.text !== undefined) ev.result = `accepted with "${pol.text}"`;
    note(ev);
    try { if (dismiss) await d.dismiss(); else await d.accept(pol?.text); } catch {}
  });

  page.on('download', (dl) => {
    const ev = { kind: 'download', name: safeName(dl.suggestedFilename()), path: null, error: null };
    ev.done = (async () => {
      fs.mkdirSync(DL_DIR, { recursive: true });
      const dest = uniquePath(DL_DIR, ev.name);
      await dl.saveAs(dest);
      ev.path = dest;
    })().catch((e) => { ev.error = oneLine(e); });
    note(ev);
  });
  return st;
}

function hookContext(s) {
  const ctx = s.context;
  if (!ctx) return;
  if (!CONTEXTS.has(ctx)) {
    CONTEXTS.add(ctx);
    ctx.on('page', (p) => { hookPage(p); note({ kind: 'tab', page: p }); s.current = p; });
    // A fresh context (Chrome relaunched) has lost the fast-mode blocklist.
    reapplyFastMode?.(ctx).catch(() => {});
  }
  for (const p of ctx.pages()) hookPage(p);
}

const pst = (page) => PAGES.get(page) || hookPage(page);
// Tabs are numbered from 1 everywhere an agent sees them.
const tabNo = (s, p) => s.pages().indexOf(p) + 1;

// ---------------------------------------------------------------------------
// Targets and errors
// ---------------------------------------------------------------------------
const live = []; // handles made during one command, disposed after it so a long-lived daemon does not pin DOM nodes

// "@e3" / "e3" / "@f1e3" -> the element from the last snapshot. Anything else is a
// Playwright selector: CSS, "text=Sign in", "role=button[name=Save]", xpath=...
async function target(s, t, f = {}) {
  if (!t) throw new Error('missing target. Pass a ref like @e3 or a selector.');
  const page = await s.page();
  let h;
  if (REF.test(t)) h = await snap.resolveRef(page, t);
  else {
    const T = timeout(f);
    const roleHint = /^role=/.test(t) && /name=[^"'\]]*\s/.test(t) ? ' Quote names with spaces: role=button[name="Sign in"]' : '';
    try { h = await page.locator(t).first().elementHandle({ timeout: T }); }
    catch (e) {
      if (!/Timeout/.test(e.message)) throw new Error(`invalid selector "${t}": ${oneLine(e)}.${/^role=/.test(t) ? ' Quote names with spaces: role=button[name="Sign in"]' : ''}`);
      const plain = /^[^#.\[\]>:=*@\/()]+$/.test(t);
      throw new Error(`no element matches "${t}" after ${sec(T)}.${roleHint}${plain ? ` For visible text use "text=${t}".` : ''} Try "surf find" or "surf snap".`);
    }
  }
  live.push(h);
  return h;
}

// Playwright errors carry a retry log; the last state it saw says what is really wrong.
function explain(e, what, ms) {
  const m = e?.message || String(e);
  const lines = m.split('\n').reverse();
  if (/not attached|detached|Target closed|has been closed/i.test(m) && !/Timeout/.test(m)) return new Error(`${what} is gone from the page. Run "surf snap" for fresh refs.`);
  const hit = lines.find((l) => /intercepts pointer events|element is not visible|element is not enabled|element is not stable|outside of the viewport|not editable|readonly/i.test(l));
  if (hit) {
    if (/intercepts/.test(hit)) return new Error(`${what} is covered by ${clip(hit.match(/<[^>]+>/)?.[0] || 'another element', 70)}. Close the overlay first.`);
    if (/not visible/.test(hit)) return new Error(`${what} matched but is hidden (display none, zero size, or off screen). Open whatever reveals it first.`);
    if (/not enabled/.test(hit)) return new Error(`${what} is disabled.`);
    if (/not stable/.test(hit)) return new Error(`${what} keeps moving (animation), could not click it.`);
    if (/outside of the viewport/.test(hit)) return new Error(`${what} is outside the viewport and would not scroll into view.`);
    return new Error(`${what} is not editable.`);
  }
  if (/Timeout/.test(m)) return new Error(`${what}: timed out after ${sec(ms)}.`);
  return new Error(oneLine(e));
}
const fail = (what, ms) => (e) => { throw explain(e, what, ms); };

// ---------------------------------------------------------------------------
// Settling: wait only as long as the page is actually busy.
// ---------------------------------------------------------------------------
// Resolves once the DOM has been silent for `quiet` ms, or after `cap` ms.
const QUIET = ([quiet, cap]) => new Promise((res) => {
  let t;
  const done = () => { mo.disconnect(); res(); };
  const mo = new MutationObserver(() => { clearTimeout(t); t = setTimeout(done, quiet); });
  mo.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
  t = setTimeout(done, quiet);
  setTimeout(done, cap);
});

async function settle(page, st, mark, quiet = 50, cap = 250) {
  const navigating = () => st.navCount !== mark || st.navPending > 0;
  const quietWait = (q, c) => race(page.evaluate(QUIET, [q, c]), c + 500);
  if (!navigating()) {
    await quietWait(quiet, cap); // a destroyed context here means a navigation began, handled below
    // A click that fires fetch() renders after the response, so wait for it, but only if one is in flight.
    if (st.inflight.size && !navigating()) {
      await until(() => !st.inflight.size || navigating(), 1500);
      if (!navigating()) await quietWait(quiet, cap);
    }
  }
  if (navigating()) {
    await until(() => st.navPending === 0, NAV_CAP);
    // readyState, not waitForLoadState: a page restored from the back/forward cache fires no lifecycle events.
    await race(page.waitForFunction(() => document.readyState !== 'loading', null, { timeout: NAV_CAP }), NAV_CAP + 500);
    await quietWait(40, 150); // SPA routes render just after DOMContentLoaded
  }
}

const snapOf = (page, f) => (f.diff && typeof snap.snapshotDiff === 'function' ? snap.snapshotDiff(page, f) : snap.snapshot(page, f));

// Run an action, settle, and say what happened in one short block.
async function act(s, f, fn) {
  let page = await s.page();
  const st = pst(page);
  const t0 = Date.now(), mark = st.navCount, docs = st.docLoads, before = page.url();
  const info = { notes: [], download: false };
  await fn(page, info);

  const popup = () => events.find((e) => e.kind === 'tab' && e.t >= t0 && e.page !== page && !e.page.isClosed())?.page;
  let np = popup();
  if (!np && !page.isClosed()) await settle(page, st, mark);
  np = np || popup();
  if (info.download) await until(() => events.some((e) => e.kind === 'download' && e.t >= t0), 2000);

  let status = 'ok';
  if (np) {
    await race(np.waitForLoadState('domcontentloaded', { timeout: NAV_CAP }), NAV_CAP);
    if (np.url() === 'about:blank') await race(np.waitForURL((u) => u.href !== 'about:blank', { waitUntil: 'commit', timeout: 1500 }), 1600);
    s.current = np;
    status = `opened new tab ${tabNo(s, np)} -> ${np.url()}`;
    page = np;
  } else if (page.isClosed()) {
    page = await s.page();
    status = `tab closed, now on tab ${tabNo(s, page)} -> ${page.url()}`;
  } else if (page.url() !== before || st.docLoads !== docs) status = `navigated -> ${page.url()}`; // pushState counts: the URL differs
  if (info.notes.length) status += ` (${info.notes.join(', ')})`;

  const head = [status, ...await eventLines(takeEvents(t0))].join('\n');
  if (!(f.snap || f.diff)) return head;
  return (head === 'ok' ? '' : head + '\n') + await snapOf(page, f);
}

// ---------------------------------------------------------------------------
// Clicking that survives real pages
// ---------------------------------------------------------------------------
// One in-page look at an element: is it there, shown, enabled, and is something on top of it?
const PROBE = (e) => {
  if (!e.isConnected) return { gone: true };
  const cs = getComputedStyle(e), r = e.getBoundingClientRect();
  const o = {
    hidden: cs.visibility === 'hidden' || (r.width === 0 && r.height === 0),
    disabled: !!(e.disabled || e.getAttribute('aria-disabled') === 'true' || e.closest('fieldset:disabled')),
    download: !!e.closest('a[download]'),
    covered: null,
  };
  const x = r.left + r.width / 2, y = r.top + r.height / 2;
  if (!o.hidden && x >= 0 && y >= 0 && x <= innerWidth && y <= innerHeight) {
    const root = e.getRootNode();
    const t = (root.elementFromPoint ? root : document).elementFromPoint(x, y);
    // An ancestor on top is fine (label around input, link around icon).
    if (t && t !== e && !e.contains(t) && !t.contains(e)) {
      o.covered = `<${t.tagName.toLowerCase()}${t.id ? '#' + t.id : ''}${typeof t.className === 'string' && t.className.trim() ? '.' + t.className.trim().split(/\s+/)[0] : ''}>`;
    }
  }
  return o;
};
const JS_CLICK = (e, { button, double }) => {
  e.scrollIntoView?.({ block: 'center', inline: 'center' });
  const fire = (type, init) => e.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, view: window, ...init }));
  if (button === 'right') return fire('contextmenu', { button: 2 });
  if (double) { e.click(); e.click(); return fire('dblclick', { detail: 2 }); }
  e.click();
};

async function clickEl(el, f, info, what, { button = 'left', double = false } = {}) {
  const T = timeout(f);
  const go = (o) => (double ? el.dblclick({ button, ...o }) : el.click({ button, ...o }));
  let p = await el.evaluate(PROBE).catch(() => ({ gone: true }));
  if (p.gone) throw new Error(`${what} is gone from the page. Run "surf snap" for fresh refs.`);
  if (p.download) info.download = true;
  // Loading overlays and fade-outs are usually gone within a beat.
  for (let i = 0; p.covered && i < 3; i++) { await sleep(80); p = await el.evaluate(PROBE).catch(() => p); }
  if (!p.covered) {
    try { return await go({ timeout: T }); }
    catch (e) {
      // Only the "something is in the way" family gets fallbacks. Hidden and disabled stay errors.
      if (!/intercepts pointer events|outside of the viewport|not stable/.test(e.message)) throw explain(e, what, T);
    }
  }
  // 1. scroll it into view and try again.
  await el.scrollIntoViewIfNeeded({ timeout: 1000 }).catch(() => {});
  const q = await el.evaluate(PROBE).catch(() => p);
  if (!q.covered) {
    try { await go({ timeout: 1500 }); info.notes.push('scrolled into view first'); return; } catch {}
    // 2. force skips Playwright's checks. Only sensible when nothing is on top, or the click lands on the overlay.
    try { await go({ timeout: 1500, force: true }); info.notes.push('force click'); return; } catch {}
  }
  // 3. dispatch the click from inside the page.
  await el.evaluate(JS_CLICK, { button, double }).catch(fail(what, T));
  info.notes.push(q.covered ? `js click, ${what} was covered by ${q.covered}` : 'js click');
}

// ---------------------------------------------------------------------------
// Filling
// ---------------------------------------------------------------------------
const KIND = (e) => {
  const tag = e.tagName.toLowerCase(), type = (e.type || '').toLowerCase();
  if (tag === 'select') return 'select';
  if (tag === 'textarea') return 'text';
  if (tag === 'input') {
    if (type === 'checkbox' || type === 'radio') return 'check';
    if (type === 'file') return 'file';
    if (['button', 'submit', 'reset', 'image'].includes(type)) return 'button';
    return 'text';
  }
  if (e.isContentEditable) return 'ce';
  const role = e.getAttribute('role');
  return role === 'combobox' || role === 'textbox' || role === 'searchbox' ? 'custom' : 'other';
};
const INNER = 'input:not([type=hidden]):not([type=checkbox]):not([type=radio]):not([type=file]):not([type=button]):not([type=submit]), textarea, select, [contenteditable=""], [contenteditable="true"]';

// Select the contents of the editing host and focus it.
const CE_FOCUS = (e) => {
  const host = e.closest('[contenteditable]:not([contenteditable="false"])') || e;
  host.focus();
  const sel = getSelection(), r = document.createRange();
  r.selectNodeContents(host);
  sel.removeAllRanges(); sel.addRange(r);
};
// Focus without stealing the caret if it is already there; otherwise caret at the end (type appends).
const FOCUS_END = (e) => {
  const host = e.isContentEditable ? (e.closest('[contenteditable]:not([contenteditable="false"])') || e) : e;
  const was = document.activeElement === host;
  host.focus();
  if (!was) {
    try {
      if (typeof host.value === 'string' && host.setSelectionRange) host.setSelectionRange(host.value.length, host.value.length);
      else if (host.isContentEditable) { const r = document.createRange(); r.selectNodeContents(host); r.collapse(false); const s = getSelection(); s.removeAllRanges(); s.addRange(r); }
    } catch {} // email/number inputs refuse selection APIs
  }
  return host.contains(document.activeElement) || document.activeElement === host;
};

async function typeText(page, text, f) {
  if (!text) return;
  // Per-key typing is one CDP call per character; long blocks go in as a single paste-like insert.
  if (!f.delay && text.length > 300) await page.keyboard.insertText(text);
  else await page.keyboard.type(text, { delay: f.delay ? Number(f.delay) : 0 });
}

// Rich editors (Slack, Notion, ProseMirror) only react to real input events, so insertText it is.
// Enter would send the message in most of them, so line breaks go in as Shift+Enter.
async function editText(page, el, text) {
  await el.evaluate(CE_FOCUS);
  const lines = text.split('\n');
  if (!lines[0]) await page.keyboard.press('Delete');
  for (let i = 0; i < lines.length; i++) {
    if (i) await page.keyboard.press('Shift+Enter');
    if (lines[i]) await page.keyboard.insertText(lines[i]);
  }
}

async function selectOpt(page, el, vals, f, info, what) {
  const T = timeout(f);
  const opts = await el.evaluate((e) => (e.tagName === 'SELECT' ? [...e.options].map((o, i) => ({ i, v: o.value, l: o.text.trim() })) : null));
  if (!opts) {
    // Custom dropdown (React Select and friends): open it, click the option by its text.
    await clickEl(el, f, info, what);
    for (const v of vals) {
      const opt = page.getByRole('option', { name: v }).or(page.getByText(v, { exact: true })).first();
      await opt.click({ timeout: Math.min(T, 2000) }).catch(() => { throw new Error(`${what} is not a <select> and no option "${v}" showed up after opening it.`); });
    }
    info.notes.push('custom dropdown');
    return;
  }
  const picked = vals.map((w) => {
    const lw = w.toLowerCase();
    return opts.find((o) => o.v === w) || opts.find((o) => o.l === w) || opts.find((o) => o.l.toLowerCase() === lw)
      || opts.find((o) => o.l.toLowerCase().includes(lw)) || (/^\d+$/.test(w) ? opts[Number(w)] : undefined) || w;
  });
  const bad = picked.find((o) => typeof o === 'string');
  if (bad) throw new Error(`no option "${bad}" in ${what}. Options: ${opts.slice(0, 12).map((o) => `"${o.l}"`).join(', ')}${opts.length > 12 ? ', …' : ''}`);
  await el.selectOption(picked.map((o) => ({ index: o.i })), { timeout: T }).catch(fail(what, T));
  info.notes.push(`selected ${picked.map((o) => `"${o.l}"`).join(', ')}`);
}

// Returns the element that was actually filled (a wrapper may hand us its inner field).
async function fillEl(page, el, text, f, info, what) {
  const T = timeout(f);
  let kind = await el.evaluate(KIND);
  if (kind === 'other') { // a wrapper (label, div) around the real field
    const inner = (await el.evaluateHandle((e, sel) => e.querySelector(sel), INNER)).asElement();
    if (!inner) throw new Error(`${what} is not something you can type into. Use "surf find" or "surf snap" to pick an input, textarea, select or editor.`);
    live.push(inner);
    el = inner; kind = await el.evaluate(KIND);
  }
  if (kind === 'check') throw new Error(`${what} is a checkbox or radio. Use "surf check" / "surf uncheck", or click it.`);
  if (kind === 'file') throw new Error(`${what} is a file input. Use "surf upload".`);
  if (kind === 'button') throw new Error(`${what} is a button. Use "surf click".`);
  if (kind === 'select') await selectOpt(page, el, [text], f, info, what);
  else if (kind === 'text') await el.fill(text, { timeout: T }).catch(fail(what, T));
  else if (kind === 'ce') await editText(page, el, text);
  else { // custom combobox: focus it, replace whatever is there, type
    await clickEl(el, f, info, what);
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.press('Delete');
    await typeText(page, text, f);
  }
  return el;
}

// ---------------------------------------------------------------------------
// Scrolling. Everything below takes the scrolling element itself (the page is
// document.scrollingElement), so page and panel scrolls share one code path.
// ---------------------------------------------------------------------------
const SCROLLABLE = (e, axis) => {
  const on = (n) => { const ov = axis === 'x' ? getComputedStyle(n).overflowX : getComputedStyle(n).overflowY; return /auto|scroll|overlay/.test(ov) && (axis === 'x' ? n.scrollWidth > n.clientWidth : n.scrollHeight > n.clientHeight); };
  for (let n = e; n && n !== document.body && n !== document.documentElement; n = n.parentElement) if (on(n)) return n;
  return null;
};
// Apps with overflow:hidden on the body scroll an inner panel; find the one under the viewport center.
const CENTER_SCROLLABLE = (axis) => {
  const on = (n) => { const ov = axis === 'x' ? getComputedStyle(n).overflowX : getComputedStyle(n).overflowY; return /auto|scroll|overlay/.test(ov) && (axis === 'x' ? n.scrollWidth > n.clientWidth : n.scrollHeight > n.clientHeight); };
  for (let n = document.elementFromPoint(innerWidth / 2, innerHeight / 2); n && n !== document.body && n !== document.documentElement; n = n.parentElement) if (on(n)) return n;
  return null;
};
const PAGE_SCROLLER = () => document.scrollingElement || document.documentElement;
const MEASURE = (e, axis) => {
  const x = axis === 'x';
  const page = e === (document.scrollingElement || document.documentElement);
  return {
    pos: Math.round(x ? e.scrollLeft : e.scrollTop),
    max: Math.max(0, Math.round(x ? e.scrollWidth - e.clientWidth : e.scrollHeight - e.clientHeight)),
    view: x ? e.clientWidth : e.clientHeight,
    d: page ? 'page' : `${e.tagName.toLowerCase()}${e.id ? '#' + e.id : ''}`,
  };
};
const SCROLL_TO = (e, { axis, mode, px }) => {
  const x = axis === 'x';
  const max = x ? e.scrollWidth - e.clientWidth : e.scrollHeight - e.clientHeight;
  const cur = x ? e.scrollLeft : e.scrollTop;
  const to = mode === 'start' ? 0 : mode === 'end' ? max : cur + px;
  e.scrollTo({ [x ? 'left' : 'top']: Math.max(0, Math.min(max, to)), behavior: 'instant' }); // instant: scroll-behavior:smooth would animate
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
  if (typeof v === 'string') return v;
  const j = JSON.stringify(v);
  if (j === undefined) return 'undefined';
  return j.length <= 200 ? j : JSON.stringify(v, null, 2);
};

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------
async function brief(page) {
  return `${await page.title() || '(untitled)'}\n${page.url()}`;
}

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

export const commands = {
  async open(s, [url], f) {
    const t0 = Date.now();
    const page = f.new ? await (await s.page(), s.context.newPage()) : await s.page();
    s.current = page;
    await fastReady?.(); // a blocklist for this page may still be installing
    try {
      await page.goto(normalizeUrl(url), { waitUntil: f.wait || 'domcontentloaded', timeout: f.timeout ? Number(f.timeout) : 30000 });
    } catch (e) {
      // A URL that is a file download aborts the navigation by design.
      if (!/Download is starting/.test(e.message)) throw new Error(oneLine(e));
      await until(() => events.some((x) => x.kind === 'download' && x.t >= t0), 2000);
    }
    const extra = await eventLines(takeEvents(t0));
    const body = f.snap || f.diff ? await snapOf(page, f) : await brief(page);
    return [body, ...extra].join('\n');
  },

  async snap(s, [sel], f) {
    const page = await s.page();
    return snap.snapshot(page, { ...f, selector: sel });
  },

  async text(s, [sel], f) {
    const page = await s.page();
    if (sel) return (await target(s, sel, f)).innerText();
    return snap.pageText(page, f);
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
    const q = args.join(' ');
    if (!q) throw new Error('missing query. Example: surf find "sign in"');
    if (typeof snap.find === 'function') {
      const r = await snap.find(page, q, f);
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

  async click(s, [t], f) {
    return act(s, f, async (page, info) => {
      const el = await target(s, t, f);
      await clickEl(el, f, info, t, { button: f.button || 'left', double: !!f.double });
    });
  },

  // fill replaces the value: input, textarea, select, combobox, contenteditable editor.
  async fill(s, [t, ...text], f) {
    return act(s, f, async (page, info) => {
      const el = await target(s, t, f);
      const used = await fillEl(page, el, text.join(' '), f, info, t);
      if (f.enter) await used.press('Enter', { timeout: timeout(f) }).catch(fail(t, timeout(f)));
    });
  },

  // type "text" -> into the focused element; type @e3 "text" -> focus that first. Appends at the caret.
  async type(s, args, f) {
    return act(s, f, async (page, info) => {
      let text = args.join(' ');
      if (args.length > 1 && (REF.test(args[0]) || f.into)) {
        const el = await target(s, args[0], f);
        if (!await el.evaluate(FOCUS_END)) await clickEl(el, f, info, args[0]);
        text = args.slice(1).join(' ');
      } else if (!await page.evaluate(() => document.activeElement && document.activeElement !== document.body)) info.notes.push('nothing was focused');
      if (f.clear) { await page.keyboard.press('ControlOrMeta+a'); await page.keyboard.press('Backspace'); }
      await typeText(page, text, f);
      if (f.enter) await page.keyboard.press('Enter');
    });
  },

  async press(s, [key, t], f) {
    if (!key) throw new Error('missing key. Examples: Enter, Tab, Control+a, ArrowDown');
    return act(s, f, async (page, info) => {
      if (t) { const el = await target(s, t, f); if (!await el.evaluate(FOCUS_END)) await clickEl(el, f, info, t); }
      await page.keyboard.press(key);
    });
  },

  async select(s, [t, ...vals], f) {
    if (!vals.length) throw new Error('missing option. Example: surf select #country "Pakistan"');
    return act(s, f, async (page, info) => selectOpt(page, await target(s, t, f), vals, f, info, t));
  },

  async check(s, [t], f) { return toggle(s, t, f, true); },
  async uncheck(s, [t], f) { return toggle(s, t, f, false); },

  async hover(s, [t], f) {
    return act(s, f, async () => { const T = timeout(f); await (await target(s, t, f)).hover({ timeout: T }).catch(fail(t, T)); });
  },

  async focus(s, [t], f) {
    return act(s, f, async (page, info) => {
      const el = await target(s, t, f);
      await el.focus().catch(() => {});
      if (!await el.evaluate((e) => e === document.activeElement || e.contains(document.activeElement))) info.notes.push(`${t} is not focusable`);
    });
  },

  // drag <from> <to>: real mouse moves, so both HTML5 drag-and-drop and pointer-event sliders work.
  async drag(s, [a, b], f) {
    if (!a || !b) throw new Error('usage: surf drag <from> <to>');
    return act(s, f, async (page) => {
      const from = await target(s, a, f), to = await target(s, b, f);
      await from.scrollIntoViewIfNeeded({ timeout: timeout(f) }).catch(fail(a, timeout(f)));
      const p1 = await from.boundingBox(), p2 = await to.boundingBox();
      if (!p1) throw new Error(`${a} is hidden, cannot drag it.`);
      if (!p2) throw new Error(`${b} is hidden, cannot drop on it.`);
      await page.mouse.move(p1.x + p1.width / 2, p1.y + p1.height / 2);
      await page.mouse.down();
      await page.mouse.move(p1.x + p1.width / 2 + 5, p1.y + p1.height / 2 + 5, { steps: 2 }); // starts the drag
      await page.mouse.move(p2.x + p2.width / 2, p2.y + p2.height / 2, { steps: 8 });
      await page.mouse.up();
    });
  },

  async upload(s, [t, ...files], f) {
    if (!files.length) throw new Error('missing file. Example: surf upload "input[type=file]" ./photo.png');
    const abs = files.map((p) => path.resolve(p));
    for (const p of abs) if (!fs.existsSync(p)) throw new Error(`file not found: ${p}`);
    return act(s, f, async (page, info) => {
      const el = await target(s, t, f);
      if (await el.evaluate((e) => e.tagName === 'INPUT' && e.type === 'file')) await el.setInputFiles(abs);
      else { // a styled button that opens the chooser
        const [chooser] = await Promise.all([page.waitForEvent('filechooser', { timeout: timeout(f) }), clickEl(el, f, info, t)]);
        await chooser.setFiles(abs);
      }
    });
  },

  // scroll [down|up|left|right|top|bottom] [px]    the page
  // scroll @e5 [down|up|top|bottom] [px]           inside a scrollable element (or its scrollable parent)
  // scroll @e5                                     bring it into view
  async scroll(s, args, f) {
    const page = await s.page();
    const st = pst(page);
    const DIRS = ['down', 'up', 'left', 'right', 'top', 'bottom'];
    args = [...args];
    const t = args.length && !DIRS.includes(args[0]) ? args.shift() : null;
    const dir = args[0] || (t ? null : 'down');
    const T = timeout(f);

    if (t && !dir) {
      const el = await target(s, t, f);
      await el.scrollIntoViewIfNeeded({ timeout: T }).catch(fail(t, T));
      return `${t} in view`;
    }
    const axis = dir === 'left' || dir === 'right' ? 'x' : 'y';
    let el;
    if (t) {
      el = (await (await target(s, t, f)).evaluateHandle(SCROLLABLE, axis)).asElement();
      if (!el) throw new Error(`${t} is not scrollable and has no scrollable parent. Point at the list or panel itself.`);
    } else el = (await page.evaluateHandle(PAGE_SCROLLER)).asElement();
    live.push(el);
    const measure = () => el.evaluate(MEASURE, axis);
    let m0 = await measure();
    if (!t && m0.max === 0) {
      const c = (await page.evaluateHandle(CENTER_SCROLLABLE, axis)).asElement();
      if (c) { el = c; live.push(c); m0 = await measure(); }
    }
    const px = (args[1] ? Number(args[1]) : Math.round(m0.view * 0.8)) * (dir === 'up' || dir === 'left' ? -1 : 1);
    const mode = dir === 'top' ? 'start' : dir === 'bottom' ? 'end' : 'by';
    const mark = st.navCount;
    await el.evaluate(SCROLL_TO, { axis, mode, px });
    await settle(page, st, mark, 60, 250);
    let m1 = await measure();
    const forward = dir === 'down' || dir === 'right' || dir === 'bottom';
    // At the end, lazy loaders need a moment to fetch. A short window that exits early once the content grows.
    if (forward && m1.pos >= m1.max - 1) for (let i = 0; i < 5 && m1.max <= m0.max; i++) { await sleep(100); m1 = await measure(); }
    const grew = m1.max > m0.max;
    const pct = m1.max ? Math.round((m1.pos / m1.max) * 100) : 100;
    let out = `${m1.d === 'page' ? 'page' : `${t || 'scroll area'} (${m1.d})`}: ${m1.pos}/${m1.max}px (${pct}%)`;
    out += m1.pos === m0.pos ? ', did not move' : `, moved ${Math.abs(m1.pos - m0.pos)}px`;
    if (grew) out += `, content grew ${m0.max} -> ${m1.max}px (more loaded, keep going)`;
    else if (forward && m1.pos >= m1.max - 1) out += ', end reached, no new content';
    else if (!forward && m1.pos <= 0) out += ', at the start';
    return f.snap || f.diff ? `${out}\n${await snapOf(page, f)}` : out;
  },

  // screenshot [file] [--full] [--max-height N] [--el target] [--scale 0.5] [--jpeg]
  // Straight CDP capture: Playwright's page.screenshot waits on fonts, animations and
  // stability checks, which cost 1 to 5 seconds on real pages.
  async screenshot(s, args, f) {
    const page = await s.page();
    // The Node client does not know these take values, so "--scale 0.5" arrives as a bare 0.5.
    let out;
    for (const a of args) {
      const k = ['scale', 'max-height'].find((k) => f[k] === true);
      if (k && /^[\d.]+$/.test(a)) f[k] = a; else out = a;
    }
    fs.mkdirSync(SHOTS, { recursive: true });
    const type = f.jpeg || (out && /\.jpe?g$/i.test(out)) ? 'jpeg' : 'png';
    const ext = type === 'jpeg' ? 'jpg' : 'png';
    const scale = Math.min(1, Math.max(0.1, Number(f.scale) || 1));
    const file = path.resolve(out || path.join(SHOTS, `shot-${Date.now()}.${ext}`));
    const quality = type === 'jpeg' ? (f.quality ? Number(f.quality) : 70) : undefined;
    const cdp = await page.context().newCDPSession(page);
    const cap = async (clip, beyond) => Buffer.from((await cdp.send('Page.captureScreenshot', {
      format: type, quality, clip, captureBeyondViewport: beyond, fromSurface: true, optimizeForSpeed: true,
    })).data, 'base64');
    try {
      if (f.el) {
        const el = await target(s, f.el, f);
        await el.scrollIntoViewIfNeeded({ timeout: timeout(f) }).catch(fail(f.el, timeout(f)));
        const r = await el.evaluate((e) => { const b = e.getBoundingClientRect(); return { x: b.left + scrollX, y: b.top + scrollY, width: b.width, height: b.height }; });
        if (r.width < 1 || r.height < 1) throw new Error(`${f.el} is hidden, nothing to capture.`);
        fs.writeFileSync(file, await cap({ ...r, scale }, true));
        return file;
      }
      const m = await cdp.send('Page.getLayoutMetrics');
      if (f.full) {
        const { width, height } = m.cssContentSize;
        const maxH = f['max-height'] ? Number(f['max-height']) : 0;
        if (maxH >= 200 && height > maxH) {
          const n = Math.ceil(height / maxH);
          const base = file.replace(/\.[^.\\/]+$/, '');
          const files = [];
          for (let i = 0; i < n; i++) {
            const y = i * maxH, p = `${base}-${i + 1}.${ext}`;
            fs.writeFileSync(p, await cap({ x: 0, y, width, height: Math.min(maxH, height - y), scale }, true));
            files.push(p);
          }
          return `${n} images of up to ${maxH}px, page is ${Math.round(height)}px tall\n${files.join('\n')}`;
        }
        fs.writeFileSync(file, await cap({ x: 0, y: 0, width, height, scale }, true));
        return height > 8000 && !maxH ? `${file}\npage is ${Math.round(height)}px tall, one image is hard to read. Use --max-height 4000 to split it.` : file;
      }
      const vv = m.cssVisualViewport;
      // No clip means no extra work for Chrome: the plain viewport case is the fast path.
      fs.writeFileSync(file, await cap(scale === 1 ? undefined : { x: vv.pageX, y: vv.pageY, width: vv.clientWidth, height: vv.clientHeight, scale }, false));
      return file;
    } finally {
      await cdp.detach().catch(() => {});
    }
  },

  async pdf(s, [out], f) {
    if (s.headed) throw new Error('pdf only works in headless mode. Run "surf hide" first.');
    const page = await s.page();
    fs.mkdirSync(SHOTS, { recursive: true });
    const file = path.resolve(out || path.join(SHOTS, `page-${Date.now()}.pdf`));
    await page.pdf({ path: file, printBackground: true });
    return file;
  },

  async viewport(s, [w, h], f) {
    const page = await s.page();
    const presets = { mobile: [390, 844], tablet: [820, 1180], desktop: [1280, 900] };
    if (w in presets) [w, h] = presets[w];
    if (!w) {
      const v = page.viewportSize() || await page.evaluate(() => ({ width: innerWidth, height: innerHeight }));
      return `${v.width}x${v.height}`;
    }
    if (!(Number(w) > 0 && Number(h) > 0)) throw new Error('usage: surf viewport <width> <height> | mobile | tablet | desktop');
    await page.setViewportSize({ width: Number(w), height: Number(h) });
    return `viewport ${w}x${h}`;
  },

  async eval(s, args, f) {
    const page = await s.page();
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
    if (r.v === undefined && r.body) return 'undefined (a statement body needs "return" to give a value)';
    return fmt(r.v);
  },

  // wait 500 | wait <target> | --text "Done" | --url "**/x" | --load [state] | --gone <target> | --idle
  async wait(s, [what], f) {
    const page = await s.page();
    const st = pst(page);
    const to = f.timeout ? Number(f.timeout) : 15000;
    // The Node client only knows some flags take a value; accept "--gone x" and "--gone=x" alike.
    const gone = f.gone === true ? what : f.gone;
    const load = f.load === true && /^(load|domcontentloaded|networkidle)$/.test(what || '') ? what : f.load;
    const lost = (e, desc) => { throw /Timeout/.test(e.message) ? new Error(`timed out after ${sec(to)} waiting for ${desc}`) : new Error(oneLine(e)); };
    if (gone) {
      if (REF.test(gone)) {
        const h = await snap.resolveRef(page, gone).catch(() => null); // already gone counts
        if (h) await page.waitForFunction((e) => !e.isConnected || !e.checkVisibility(), h, { timeout: to }).catch((e) => lost(e, `${gone} to disappear`));
      } else await page.locator(gone).first().waitFor({ state: 'hidden', timeout: to }).catch((e) => lost(e, `"${gone}" to disappear`));
    } else if (f.idle || load === 'networkidle') await idle(st, to);
    else if (f.text) await page.getByText(f.text).first().waitFor({ timeout: to }).catch((e) => lost(e, `text "${f.text}"`));
    else if (f.url) await page.waitForURL(f.url, { timeout: to }).catch((e) => lost(e, `url ${f.url}`));
    else if (load) await page.waitForLoadState(load === true ? 'load' : load, { timeout: to }).catch((e) => lost(e, `load state ${load}`));
    else if (what && /^\d+$/.test(what)) await sleep(Number(what));
    else if (what && REF.test(what)) {
      const h = await target(s, what, { timeout: to });
      await h.waitForElementState('visible', { timeout: to }).catch((e) => lost(e, `${what} to show`));
    } else if (what) await page.locator(what).first().waitFor({ state: 'visible', timeout: to }).catch((e) => lost(e, `"${what}" to show`));
    else await page.waitForLoadState('load', { timeout: to }).catch((e) => lost(e, 'page load'));
    return f.snap || f.diff ? snapOf(page, f) : 'ok';
  },

  // Playwright's goBack never resolves when Chrome restores the page from its back/forward
  // cache (no lifecycle events fire), so drive history from the page and watch for the commit.
  async back(s) { return history(s, -1); },
  async forward(s) { return history(s, 1); },
  async reload(s, a, f) { const p = await s.page(); await p.reload({ timeout: 30000 }); return brief(p); },
  async url(s) { return (await s.page()).url(); },
  async title(s) { return (await s.page()).title(); },

  // dialog accept|dismiss [text]: answer for the next confirm or prompt. Default is accept.
  async dialog(s, [action, ...text], f) {
    const say = () => `next confirm/prompt: ${dialogPolicy.action}${dialogPolicy.text !== undefined ? ` "${dialogPolicy.text}"` : ''}${dialogPolicy.keep ? ' (every time)' : ''}`;
    if (!action) return dialogPolicy ? say() : 'next confirm/prompt: accept (default)';
    if (action === 'reset') { dialogPolicy = null; return 'dialogs: accept (default)'; }
    if (action !== 'accept' && action !== 'dismiss') throw new Error('usage: surf dialog accept|dismiss [prompt text] [--keep]');
    dialogPolicy = { action, text: text.length ? text.join(' ') : undefined, keep: !!f.keep };
    return say();
  },

  // console [--clear] [--max N]
  async console(s, a, f) {
    const st = pst(await s.page());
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

  // cookies [get|clear] [domain]
  async cookies(s, [a, b], f) {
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

  // storage [--session]: localStorage (or sessionStorage) of the current origin
  async storage(s, a, f) {
    const page = await s.page();
    const { origin, rows } = await page.evaluate((sess) => {
      const st = sess ? sessionStorage : localStorage;
      return { origin: location.origin, rows: Object.keys(st).map((k) => [k, st.getItem(k)]) };
    }, !!f.session);
    const head = `${f.session ? 'sessionStorage' : 'localStorage'} for ${origin} (${rows.length})`;
    return [head, ...rows.map(([k, v]) => `${clip(k, 60)} = ${clip(v, 120)}`)].join('\n');
  },

  // Tabs are numbered from 1.
  async tabs(s) {
    await s.ensure();
    const rows = await Promise.all(s.pages().map(async (p, i) => {
      const title = await race(p.title().catch(() => ''), 300); // a hung background tab must not hang the list
      return `${p === s.current ? '*' : ' '} ${i + 1}  ${title || '(untitled)'}  ${p.url()}`;
    }));
    return rows.join('\n');
  },

  // tab <n> | tab new [url] | tab close [n]
  async tab(s, [a, b], f) {
    await s.ensure();
    const pick = (n) => {
      const p = s.pages()[Number(n) - 1];
      if (!p) throw new Error(`no tab ${n}. Tabs are numbered from 1, run "surf tabs".`);
      return p;
    };
    if (a === 'new') {
      s.current = await s.context.newPage();
      if (b) await s.current.goto(normalizeUrl(b), { waitUntil: 'domcontentloaded' });
      return commands.tabs(s);
    }
    if (a === 'close') {
      const before = s.pages();
      const p = b !== undefined ? pick(b) : s.current;
      const i = before.indexOf(p), wasCurrent = p === s.current;
      await p.close({ runBeforeUnload: false });
      const rest = s.pages();
      // Choose the neighbour ourselves; s.page() would wait on a slow tab or relaunch.
      if (!rest.length) s.current = await s.context.newPage();
      else if (wasCurrent) s.current = rest[Math.min(Math.max(i, 0), rest.length - 1)];
      return commands.tabs(s);
    }
    const p = pick(a);
    s.current = p;
    await p.bringToFront();
    return brief(p);
  },

  // Open the same profile in a normal visible window, so a person can sign in.
  async show(s) {
    if (s.headed && s.browser?.isConnected()) return 'already visible';
    await s.relaunch(true);
    return 'visible window open on the surf profile. Sign in to anything, then run "surf hide" or just close the window.';
  },

  async hide(s) {
    if (!s.headed) return 'already headless';
    await s.relaunch(false);
    return 'headless';
  },

  async status(s) {
    const up = !!s.browser?.isConnected();
    return [
      `browser: ${up ? (s.headed ? 'visible' : 'headless') : 'not started'}`,
      up ? `tabs: ${s.pages().length}` : null,
      up && s.current ? `current: ${s.current.url()}` : null,
      `home: ${HOME}`,
      `profile: ${PROFILE}`,
      `daemon pid: ${process.pid}`,
    ].filter(Boolean).join('\n');
  },

  async stop(s) {
    return 'stopped';
  },
};

// Vision (marks, clickxy, at) and fast mode (fast) live in their own modules.
Object.assign(commands, visionCommands, fastCommands);

async function toggle(s, t, f, on) {
  return act(s, f, async (page, info) => {
    const T = timeout(f);
    const el = await target(s, t, f);
    try { await (on ? el.check({ timeout: T }) : el.uncheck({ timeout: T })); }
    catch (e) {
      // Styled checkboxes hide the real input behind a label. Click it from inside the page.
      const isBox = await el.evaluate((x) => x.tagName === 'INPUT' && /checkbox|radio/.test(x.type)).catch(() => false);
      if (!isBox || !/not visible|intercepts|outside/.test(e.message)) throw explain(e, t, T);
      await el.evaluate((x, want) => { if (x.checked !== want) x.click(); }, on);
      info.notes.push('js click, input is hidden behind a custom control');
    }
  });
}

async function history(s, delta) {
  const page = await s.page();
  const st = pst(page);
  const mark = st.navCount, before = page.url();
  await page.evaluate((d) => history.go(d), delta).catch(() => {});
  if (!await until(() => st.navCount !== mark || page.url() !== before, 2500)) return `${delta < 0 ? 'no earlier' : 'no later'} page in history`;
  await settle(page, st, mark);
  return brief(page);
}

async function idle(st, to) {
  const end = Date.now() + to;
  let since = Date.now();
  while (Date.now() < end) {
    if (st.pending.size || st.navPending) since = Date.now();
    else if (Date.now() - since >= 400) return;
    await sleep(25);
  }
  throw new Error(`network still busy after ${sec(to)} (${st.pending.size} requests pending)`);
}

const ALIASES = { goto: 'open', navigate: 'open', go: 'open', snapshot: 'snap', shot: 'screenshot', ss: 'screenshot', js: 'eval', key: 'press', dblclick: 'click', rightclick: 'click', headed: 'show', headless: 'hide', logs: 'console', cookie: 'cookies', link: 'links' };
// These must not launch a browser just to answer.
const NO_BROWSER = new Set(['status', 'stop', 'show', 'hide', 'dialog']);

export async function run(s, { cmd, args, flags }) {
  const name = ALIASES[cmd] || cmd;
  if (cmd === 'dblclick') flags.double = true;
  if (cmd === 'rightclick') flags.button = 'right';
  const fn = Object.hasOwn(commands, name) ? commands[name] : null;
  if (!fn) throw new Error(`unknown command "${cmd}". Run "surf help".`);
  if (!NO_BROWSER.has(name)) { await s.ensure(); hookContext(s); }
  try {
    return await fn(s, args, flags);
  } finally {
    for (const h of live.splice(0)) h.dispose().catch(() => {});
  }
}
