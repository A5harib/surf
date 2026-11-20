// Every CLI verb. Each handler gets (session, args, flags) and returns a string
// (printed as-is) or an object (printed as JSON). Throw to report an error.
//
// Shape of an action: resolve target -> do it (with fallbacks) -> settle -> report.
// Settling is event driven (navigation, DOM quiet, in-flight XHR), never a fixed sleep.
import { capture as shotCapture } from './shot.js';
import fs from 'node:fs';
import path from 'node:path';
import { AsyncLocalStorage } from 'node:async_hooks';
import * as snap from './snapshot.js';
import * as fast from './fastact.js';
import * as sites from './sites.js';
import * as fedcm from './fedcm.js';
import * as captcha from './captcha.js';
import * as liveview from './liveview.js';
import { isoEval } from './iso.js';
import { driver } from './browser.js';
import { SHOTS, HOME, PROFILE } from './paths.js';

// Sibling modules are optional: a missing or broken one must not stop the daemon booting.
const optional = (f) => import(f).catch(() => ({}));
const { visionCommands } = await optional('./vision.js');
import { extCommands } from './extensions.js';
const { fastCommands, reapplyFastMode, fastReady } = await optional('./fast.js');
// Feature modules, each owns its file and exports one handler map.
const { netCommands, netHook, netReady, reapplyNet } = await optional('./net.js');
const { stateCommands } = await optional('./state.js');
const { emulateCommands, reapplyEmulation } = await optional('./emulate.js');
const { readCommands, navLost = (e) => /Execution context was destroyed|most likely because of a navigation|page is navigating and changing the content/i.test(e?.message || '') } = await optional('./reads.js');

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
// Long OAuth and tracking URLs bury the answer. Show about 100 characters; "surf url" prints the whole thing.
const URL_MAX = 100;
const shortUrl = (u, n = URL_MAX) => { u = String(u); return u.length > n ? u.slice(0, n - 1) + '…' : u; };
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
const TITLES = new WeakMap(); // page -> last title seen, for background tabs that answer slowly
const CONTEXTS = new WeakSet();
const events = []; // things worth telling the agent about: dialogs, downloads, new tabs
let dialogPolicy = null; // { action, text, keep } set by "surf dialog", used by the next confirm/prompt

const push = (arr, x) => { arr.push(x); if (arr.length > RING) arr.shift(); };
const note = (e) => { e.t = Date.now(); events.push(e); if (events.length > 50) events.shift(); };
// Dialogs and downloads can fire between commands, so they stay queued for the next
// action (up to a minute). New-tab events only count when made during that action.
// With several agents (src/multi.js) each one only takes events from its own tabs.
const mine = (s, e) => !e.page || !s?.owns || s.owns(e.page);
function takeEvents(since, s) {
  const cut = Date.now() - 60000;
  const out = events.filter((e) => e.t > cut && mine(s, e) && (e.kind !== 'tab' || e.t >= since));
  for (let i = events.length - 1; i >= 0; i--) if (events[i].t <= cut || mine(s, events[i])) events.splice(i, 1);
  return out;
}
async function eventLines(list, s) {
  const out = [];
  for (const e of list) {
    if (e.kind === 'popupclosed' && !e.shown && s) { e.shown = true; out.push(backLine(s, e)); }
    else if (e.kind === 'dialog') out.push(`dialog ${e.type} "${clip(e.message, 120)}" ${e.result}`);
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

// The stealth driver never sends Runtime.enable, so console.log calls and page errors do not stream in.
// Chrome keeps them per page and replays them when Runtime is enabled, so `surf console` enables it for the
// few milliseconds of the read and turns it off again. Messages from before the last navigation are gone.
async function pullConsole(page, st) {
  if (!driver.stealth) return;
  let cdp;
  try {
    cdp = await page.context().newCDPSession(page);
    const got = [];
    cdp.on('Runtime.consoleAPICalled', (e) => got.push(e));
    cdp.on('Runtime.exceptionThrown', (e) => got.push({ ...e, err: e.exceptionDetails }));
    await cdp.send('Runtime.enable');
    const mark = st.conMark || 0;
    for (const e of got) {
      if (!(e.timestamp > mark)) continue;
      st.conMark = Math.max(st.conMark || 0, e.timestamp);
      if (e.err) {
        const d = e.err.exception?.description || e.err.text || '';
        push(st.console, { type: 'pageerror', text: clip(d.split('\n')[0].replace(/^(Uncaught )?(\w*Error: )?/, ''), 400), at: '' });
        continue;
      }
      const parts = [];
      for (const a of e.args || []) {
        if ('value' in a) parts.push(typeof a.value === 'string' ? a.value : JSON.stringify(a.value));
        else if (a.objectId && a.type === 'object' && a.subtype !== 'error') {
          const r = await cdp.send('Runtime.callFunctionOn', { objectId: a.objectId, returnByValue: true, functionDeclaration: 'function(){try{return JSON.stringify(this)}catch(e){return String(this)}}' }).catch(() => null);
          parts.push(r?.result?.value ?? a.description ?? '?');
        } else parts.push((a.description || a.unserializableValue || String(a.type)).split('\n')[0]);
      }
      const fr = e.stackTrace?.callFrames?.[0];
      const type = e.type === 'warning' ? 'warn' : e.type;
      push(st.console, { type, text: parts.join(' '), at: fr?.url ? `${fr.url.split('/').pop().split('?')[0]}:${fr.lineNumber + 1}` : '' });
    }
    await cdp.send('Runtime.disable').catch(() => {});
  } catch {} finally { await cdp?.detach().catch(() => {}); }
}

function hookPage(page) {
  let st = PAGES.get(page);
  if (st) return st;
  st = { console: [], net: [], pending: new Set(), inflight: new Set(), navCount: 0, docLoads: 0, navPending: 0 };
  PAGES.set(page, st);
  fast.hook(page).catch(() => {}); // own CDP session for the fast action path, ready before the first click
  try { netHook?.(page); } catch {} // response ring and HAR (src/net.js)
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
    const ev = { kind: 'dialog', page, type, message: d.message(), result: dismiss ? 'dismissed' : 'accepted' };
    if (type === 'prompt' && !dismiss && pol?.text !== undefined) ev.result = `accepted with "${pol.text}"`;
    note(ev);
    try { if (dismiss) await d.dismiss(); else await d.accept(pol?.text); } catch {}
  });

  page.on('download', (dl) => {
    const ev = { kind: 'download', page, name: safeName(dl.suggestedFilename()), path: null, error: null };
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
  s = s.root || s; // context-wide hooks belong to the whole session, not to one agent's view
  const ctx = s.context;
  if (!ctx) return;
  if (!CONTEXTS.has(ctx)) {
    CONTEXTS.add(ctx);
    ctx.on('page', (p) => { hookPage(p); note({ kind: 'tab', page: p }); watchPopup(s, p); s.current = p; });
    // A fresh context (Chrome relaunched) has lost the fast-mode blocklist.
    reapplyFastMode?.(ctx).catch(() => {});
    reapplyEmulation?.(ctx).catch(() => {});
    reapplyNet?.(ctx).catch(() => {});
  }
  for (const p of ctx.pages()) { hookPage(p); watchPopup(s, p); }
}

// ---------------------------------------------------------------------------
// Popups (OAuth "Sign in with Google", payment windows). A popup becomes the current tab when it
// opens. When it closes, the current tab goes back to the page that opened it and the next
// result says so.
// ---------------------------------------------------------------------------
const OPENER = new WeakMap();      // popup page -> page that opened it
const QUIET_CLOSE = new WeakSet(); // tabs the agent closed itself: nothing to announce
const WATCHED = new WeakSet();

function watchPopup(s, p) {
  if (WATCHED.has(p)) return;
  WATCHED.add(p);
  p.opener().then((o) => { if (o && !OPENER.has(p)) OPENER.set(p, o); }, () => {});
  p.once('close', () => {
    const op = OPENER.get(p);
    if (!op || QUIET_CLOSE.has(p)) return;
    const back = !op.isClosed() ? op : s.pages().filter((x) => x !== p).pop();
    if (!back) return;
    if (s.current === p || !s.current || s.current.isClosed()) s.current = back;
    note({ kind: 'popupclosed', page: p, back });
  });
}

function backLine(s, e) {
  const back = e.back && !e.back.isClosed() ? e.back : s.current;
  return back ? `popup closed, back to tab ${tabNo(s, back)} -> ${shortUrl(back.url())}` : 'popup closed';
}

const pst = (page) => PAGES.get(page) || hookPage(page);
// Tabs are numbered from 1 everywhere an agent sees them.
const tabNo = (s, p) => s.pages().indexOf(p) + 1;

// ---------------------------------------------------------------------------
// Targets and errors
// ---------------------------------------------------------------------------
// Handles made during one command, disposed after it so a long-lived daemon does not pin DOM nodes.
// Per run, so one agent finishing never disposes another agent's handles.
const liveRun = new AsyncLocalStorage();
const live = { push: (...h) => liveRun.getStore()?.push(...h) };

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

async function settle(page, st, mark, quiet = 50, cap = 250, ignore = new Set()) {
  // Requests already hanging before the action (ad beacons, long polls) are not what this action is waiting for.
  const fresh = () => [...st.inflight].some((r) => !ignore.has(r));
  const navigating = () => st.navCount !== mark || st.navPending > 0;
  const quietWait = (q, c) => race(page.evaluate(QUIET, [q, c]), c + 500);
  if (!navigating()) {
    await quietWait(quiet, cap); // a destroyed context here means a navigation began, handled below
    // A click that fires fetch() renders after the response, so wait for it, but only if one is in flight.
    if (fresh() && !navigating()) {
      await until(() => !fresh() || navigating(), 1500);
      if (!navigating()) await quietWait(quiet, cap);
    }
  }
  // In page: DOMContentLoaded (or already past it, as after a back/forward cache restore), then 20ms of DOM quiet.
  if (navigating()) await fast.settleNav(page, st, { cap: NAV_CAP });
}

// Deferred settles. An action replies once it knows what happened (navigated, new tab, dialog) and leaves the
// rest of its settle (DOM quiet windows) running. The next command on that page waits for it first, so reads
// stay as correct as before and the agent's think time hides the wait.
const PENDING = new WeakMap(); // page -> Promise of the settle still running
function defer(page, p) {
  if (!p || !page) return;
  const all = race(Promise.all([PENDING.get(page), p]), NAV_CAP + 2000).then(() => { if (PENDING.get(page) === all) PENDING.delete(page); });
  PENDING.set(page, all);
}
async function settled(s) {
  const ps = s.pages().map((p) => PENDING.get(p)).filter(Boolean);
  if (ps.length) await Promise.all(ps);
}

// A page that redirects or reloads itself after load destroys the context under a read. Wait for the new document
// (settleNav is event driven, no fixed sleep) and run the read again, up to twice. Nothing is added when nothing navigates.
// again: false for code that may itself have caused the navigation (an eval that clicks), which must not run twice.
async function survive(s, what, fn, again = true) {
  for (let i = 0; i < 3; i++) {
    // A read that lands between two documents can come back empty without throwing, so a navigation during it counts too.
    const page = again ? await s.page().catch(() => null) : null;
    const st = page && pst(page), mark = st?.navCount;
    try {
      const out = await fn();
      if (!st || i === 2 || (st.navCount === mark && st.navPending === 0)) return out;
      await fast.settleNav(page, st, { cap: 5000 }).catch(() => {});
    } catch (e) {
      if (!navLost(e)) throw e;
      const page = await s.page().catch(() => null);
      if (page) await fast.settleNav(page, pst(page), { cap: 5000 }).catch(() => {});
      if (!again) break;
    }
  }
  const at = s.current && !s.current.isClosed() ? ' It is now at ' + shortUrl(s.current.url()) + '.' : '';
  throw new Error(again
    ? `the page kept navigating while "${what}" ran, so it could not read a stable page.${at} Wait with "surf wait --load" or "surf wait --url ...", then run it again.`
    : `the page navigated while "${what}" ran.${at} The script may have run already, so surf did not repeat it.`);
}
// Reads that can lose their context to a navigation. Actions are not here: repeating a click is not safe.
const READS = new Set(['snap', 'text', 'html', 'find', 'links', 'eval', 'get', 'is', 'count', 'title', 'url']);
// An eval that does something to the page (click, submit, location change, history) is not repeated.
const EFFECT = /\.\s*(click|submit|requestSubmit|dispatchEvent|reload)\s*\(|\blocation\b|\bhistory\s*\.|\.\s*href\s*=[^=]|\bwindow\.name\s*=|sendBeacon/;

// After a page opens: DOMContentLoaded has fired, but a single-page app is often still showing "loading" and
// fetching its first data. Give fetch/XHR that started with the page a moment to land, then let the DOM go quiet.
// Costs one short quiet window on a static page; a page that never settles is released after ~2s.
// A document with nothing that can run (no script, frame, plugin, inline handler or meta refresh) is done changing
// once parsed, so it skips the quiet window. Returns that first look (READY) when it still holds, for title and walls.
async function usable(page, st) {
  if (page.isClosed()) return null;
  const fresh = () => st.inflight.size > 0;
  const pre = await race(isoEval(page, `(${READY})(${BLOCKERS})`), 900);
  if (pre?.still && !pre.splash && !fresh()) return pre;
  await race(page.evaluate(QUIET, [60, 400]), 900);
  if (fresh()) {
    // Pages that already rendered real content (Meta SPAs with continuous telemetry beacons) do not need
    // a full 1.8s + 0.5s wait; empty/loading shells still get the full window.
    const rich = !pre?.splash && ((pre?.textLen ?? 0) >= 200 || (await race(isoEval(page, '((document.body && document.body.innerText) || "").trim().length'), 200)) >= 200);
    await until(() => !fresh(), rich ? 500 : 1800);
    await race(page.evaluate(QUIET, rich ? [40, 200] : [80, 500]), rich ? 400 : 1000);
  }
  // A loading splash (Gmail's "If you're having trouble loading...", "Just a moment...") is not the page yet.
  // Wait for it to change, up to 8s; a page that stays on it is returned as is.
  for (let end = Date.now() + 8000; Date.now() < end && !page.isClosed();) {
    if (!await race(page.evaluate(SPLASH), 500)) break;
    await sleep(200);
  }
  return null;
}
// In page, right after DOMContentLoaded: can anything still change this document, is it a splash, title, walls.
const READY = (blockers) => {
  const t = (document.body && document.body.innerText) || '';
  return {
    still: !document.querySelector('script, iframe, frame, object, embed, meta[http-equiv="refresh" i], [onload], [onpageshow], [onerror], [onfocus], [onanimationend], [ontransitionend]'),
    splash: t.trim().length < 400 && /\bloading\b|please wait|just a moment|checking your browser/i.test(t),
    textLen: t.trim().length,
    title: document.title,
    b: blockers(),
  };
};
const SPLASH = () => {
  const t = (document.body && document.body.innerText) || '';
  return t.trim().length < 400 && /\bloading\b|please wait|just a moment|checking your browser/i.test(t);
};

// Used by click --snap: a dialog or menu often opens a beat after the click (a timer, an animation, a fetch).
// Wait up to `first` ms for the DOM to move at all; once it does, wait for it to go quiet again (capped).
const LATE = ([first, quiet, cap]) => new Promise((res) => {
  let t, started = false;
  const t0 = performance.now();
  const done = () => { mo.disconnect(); res(started); };
  const mo = new MutationObserver(() => { started = true; clearTimeout(t); t = setTimeout(done, performance.now() - t0 > cap ? 0 : quiet); });
  mo.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
  t = setTimeout(done, first);
  setTimeout(done, cap);
});

const snapOf = (page, f) => (f.diff && typeof snap.snapshotDiff === 'function' ? snap.snapshotDiff(page, f) : snap.snapshot(page, f));

// Run an action, settle, and say what happened in one short block.
async function act(s, f, fn) {
 
  let page = await s.page();
  const st = pst(page);
  const t0 = Date.now(), mark = st.navCount, docs = st.docLoads, before = page.url();
  st.lastActAt = t0;
  const info = { notes: [], download: false, fast: null, idle: false }; // idle: the action did nothing, no settle
  const hanging = new Set(st.inflight);
  await fn(page, info);

  const popup = () => events.find((e) => e.kind === 'tab' && e.t >= t0 && e.page !== page && !e.page.isClosed() && (mine(s, e) || (s.ownerOf && !s.ownerOf(e.page))))?.page;
  let np = popup(), rest = null, look;
  const origin = page;
  if (!np && !page.isClosed()) {
    if (info.fast) { // fast path: one barrier, navigation commit and a click's own fetch; the quiet windows run after the reply (src/fastact.js)
      const a = await fast.finish(page, st, { navCount: mark, docLoads: docs }, info.fast, { skip: () => events.some((e) => e.kind === 'download' && e.t >= t0) });
      rest = a.rest;
      if (a.look !== undefined) look = { b: a.look };
      if (a.popup && !popup()) await until(popup, 2000); // a new tab exists; Playwright's 'page' event is a few ms behind
    } else if (!info.idle) await settle(page, st, mark, 50, 250, hanging);
  }
  // A snapshot in this reply must see the settled page.
  if (rest && (f.snap || f.diff)) { await rest; rest = null; }
  defer(origin, rest);
  np = np || popup();
  if (info.download) await until(() => events.some((e) => e.kind === 'download' && e.t >= t0), 2000);

  let status = 'ok';
  if (np) {
    if (!OPENER.has(np)) OPENER.set(np, page);
    await race(np.waitForLoadState('domcontentloaded', { timeout: NAV_CAP }), NAV_CAP);
    if (np.url() === 'about:blank') await race(np.waitForURL((u) => u.href !== 'about:blank', { waitUntil: 'commit', timeout: 1500 }), 1600);
    s.current = np;
    status = `opened new tab ${tabNo(s, np)} -> ${shortUrl(np.url())}`;
    page = np;
  } else if (page.isClosed()) {
    const ev = events.find((e) => e.kind === 'popupclosed' && e.page === page);
    page = await s.page();
    if (ev) { ev.shown = true; status = backLine(s, ev); }
    else status = `tab closed, now on tab ${tabNo(s, page)} -> ${shortUrl(page.url())}`;
  } else if (page.url() !== before || st.docLoads !== docs) status = `navigated -> ${shortUrl(page.url())}`; // pushState counts: the URL differs
  if (info.notes.length) status += ` (${info.notes.join(', ')})`;

  // The snapshot is the answer to "what did that do?", so give a late dialog or menu a moment to show up.
  if ((f.snap || f.diff) && status.startsWith('ok') && !page.isClosed()) await race(page.evaluate(LATE, [450, 120, 1500]), 2200);

  const head = [status, ...await eventLines(takeEvents(t0, s), s)].join('\n');
  const hint = await hintFor(page, s, page === origin && status.startsWith('ok') ? look : undefined);
  if (!(f.snap || f.diff)) return hint ? `${head}\n${hint}` : head;
  return (head === 'ok' ? '' : head + '\n') + await snapOf(page, f) + (hint ? `\n${hint}` : '');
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

// The nearest ancestor (or the element itself) that a person could actually click: shown, not tiny.
const CLICK_HOST = (e) => {
  for (let n = e; n && n !== document.body; n = n.parentElement) {
    const r = n.getBoundingClientRect();
    if (r.width >= 10 && r.height >= 10 && getComputedStyle(n).opacity !== '0') return n;
  }
  return e;
};

async function selectOpt(page, el, vals, f, info, what) {
  const T = timeout(f);
  const opts = await el.evaluate((e) => (e.tagName === 'SELECT' ? [...e.options].map((o, i) => ({ i, v: o.value, l: o.text.trim() })) : null));
  if (!opts) {
    // Custom dropdown (React Select and friends): open it, click the option by its text. Searchable ones
    // show nothing until you type, so if the option is not there, type the text and look again.
    // React Select hides its real input (2px wide, opacity 0), so click the visible control around it.
    const host = (await el.evaluateHandle(CLICK_HOST)).asElement() || el;
    if (host !== el) live.push(host);
    await clickEl(host, f, info, what);
    const optFor = (v) => page.getByRole('option', { name: v }).or(page.getByText(v, { exact: true })).first();
    const pick = (v, ms) => optFor(v).click({ timeout: ms }).then(() => true, () => false);
    for (const v of vals) {
      if (await pick(v, 1200)) continue;
      // Only type when the focus is inside this control; never into some other field on the page.
      if (await host.evaluate((h) => h.contains(document.activeElement) && document.activeElement !== h.ownerDocument.body).catch(() => false)) await page.keyboard.type(v);
      if (await pick(v, 2000)) continue;
      await clickEl(host, f, info, what).catch(() => {}); // the menu may have closed on its own
      if (await pick(v, 1500)) continue;
      const shown = await page.getByRole('option').allInnerTexts().catch(() => []);
      throw new Error(`${what} is not a <select> and no option "${v}" showed up after opening it.${shown.length ? ` Options shown: ${shown.slice(0, 8).map((o) => `"${clip(o, 30)}"`).join(', ')}` : ''}`);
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
// Scrolling. One self-contained function in the page: it picks the scrolling element (the page is
// document.scrollingElement; a target means its nearest scrollable ancestor; a page with nothing to scroll
// falls back to the panel under the viewport center), so page and panel scrolls share one code path.
// Without mode it only measures the element the last scroll used.
// ---------------------------------------------------------------------------
const SCROLL_RUN = async ({ el, axis, mode, px, sign }) => {
  const K = Symbol.for('surf.q'), S = Symbol.for('surf.scroller');
  let q = window[K];
  if (!q) { q = window[K] = { n: 0, t: 0 }; new MutationObserver(() => { q.n++; q.t = performance.now(); }).observe(document, { subtree: true, childList: true, attributes: true, characterData: true }); }
  const x = axis === 'x';
  const root = document.scrollingElement || document.documentElement;
  const on = (n) => { const ov = x ? getComputedStyle(n).overflowX : getComputedStyle(n).overflowY; return /auto|scroll|overlay/.test(ov) && (x ? n.scrollWidth > n.clientWidth : n.scrollHeight > n.clientHeight); };
  const up = (n) => { for (; n && n !== document.body && n !== document.documentElement; n = n.parentElement) if (on(n)) return n; return null; };
  const measure = (e) => ({
    pos: Math.round(x ? e.scrollLeft : e.scrollTop),
    max: Math.max(0, Math.round(x ? e.scrollWidth - e.clientWidth : e.scrollHeight - e.clientHeight)),
    view: x ? e.clientWidth : e.clientHeight,
    d: e === root ? 'page' : `${e.tagName.toLowerCase()}${e.id ? '#' + e.id : ''}`,
  });
  if (!mode) { const e = window[S] && window[S].isConnected ? window[S] : root; return { m1: measure(e) }; }
  let e = el ? up(el) : root;
  if (!e) return { none: true };
  let m0 = measure(e);
  if (!el && m0.max === 0) { // apps with overflow:hidden on the body scroll an inner panel
    const c = up(document.elementFromPoint(innerWidth / 2, innerHeight / 2));
    if (c) { e = c; m0 = measure(e); }
  }
  window[S] = e;
  const n0 = q.n;
  const max = x ? e.scrollWidth - e.clientWidth : e.scrollHeight - e.clientHeight;
  const to = mode === 'start' ? 0 : mode === 'end' ? max : m0.pos + (px ?? Math.round(m0.view * 0.8) * sign);
  e.scrollTo({ [x ? 'left' : 'top']: Math.max(0, Math.min(max, to)), behavior: 'instant' }); // instant: scroll-behavior:smooth would animate
  // Scroll events and IntersectionObserver callbacks run with the next frame (16ms cap: rAF stalls in a background tab).
  await new Promise((r) => { requestAnimationFrame(r); setTimeout(r, 16); });
  await new Promise((r) => setTimeout(r, 0));
  return { m0, m1: measure(e), moved: q.n !== n0 };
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

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------
async function brief(page, pre) {
  return `${(pre ? pre.title : await page.title()) || '(untitled)'}\n${shortUrl(page.url())}`;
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

// ---------------------------------------------------------------------------
// Blockers: CAPTCHA, bot checks, one-time codes, login and sign-up forms. One cheap look inside
// the page after open and after actions, so the agent learns about a wall in the same reply.
// Always run through isoEval, never page.evaluate: Cloudflare fails a challenge when the page's own
// world is asked for its markers (src/iso.js).
// ---------------------------------------------------------------------------
const BLOCKERS = () => {
  const shown = (e) => {
    try { if (!e.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true, opacityProperty: true, visibilityProperty: true })) return false; } catch {}
    const r = e.getBoundingClientRect();
    return r.width >= 20 && r.height >= 20;
  };
  // hcaptcha before recaptcha: an hCaptcha src carries recaptchacompat=off.
  const KIND = [[/hcaptcha/i, 'hcaptcha'], [/recaptcha/i, 'recaptcha'], [/challenges\.cloudflare\.com|turnstile|cloudflare security challenge/i, 'turnstile'],
    [/arkoselabs|funcaptcha|arkose/i, 'arkose'], [/geetest/i, 'geetest'], [/captcha-delivery|datadome/i, 'datadome']];
  const kindOf = (s) => (KIND.find(([re]) => re.test(s)) || [])[1];
  // A widget that already holds its answer (ticked by surf or by a person) is not a wall any more.
  const TOKEN = { recaptcha: '[name="g-recaptcha-response"]', hcaptcha: '[name="h-captcha-response"]', turnstile: '[name="cf-turnstile-response"]' };
  // The invisible badge widget keeps a token of its own on pages that also show a box (Indeed's review page):
  // that one says nothing about the box.
  const solved = (k) => !!TOKEN[k] && [...document.querySelectorAll(TOKEN[k])].some((e) => (e.value || '').length > 20 && !e.closest('.grecaptcha-badge'));
  for (const fr of document.querySelectorAll('iframe')) {
    const src = fr.getAttribute('src') || '';
    const k = kindOf(src) || kindOf(fr.title || '') || (fr.hasAttribute('data-hcaptcha-widget-id') ? 'hcaptcha' : '');
    // An invisible widget that escalates to an image challenge keeps size=invisible in its src (claude.ai login), so only small ones are skipped.
    const fr2 = fr.getBoundingClientRect(), big = fr2.width >= 200 && fr2.height >= 200;
    if (!k || solved(k) || (/size=invisible/.test(src) && !big) || fr.closest('.grecaptcha-badge') || !shown(fr)) continue;
    return { kind: 'captcha', detail: k, key: `captcha ${k}` };
  }
  for (const [sel, k] of [['.g-recaptcha:not([data-size=invisible])', 'recaptcha'], ['.h-captcha:not([data-size=invisible])', 'hcaptcha'], ['.cf-turnstile', 'turnstile'], ['#px-captcha', 'perimeterx'], ['.geetest_holder', 'geetest'], ['#FunCaptcha, [id^=arkose]', 'arkose']]) {
    const e = document.querySelector(sel);
    if (e && shown(e) && !solved(k)) return { kind: 'captcha', detail: k, key: `captcha ${k}` };
  }
  // A widget container is on the page but its iframe has not rendered yet: worth one more look shortly.
  const waiting = !!document.querySelector('.g-recaptcha:not([data-size=invisible]), .h-captcha:not([data-size=invisible]), .cf-turnstile, [data-sitekey]:not([data-size=invisible])');
  const title = document.title || '';
  if (/^(just a moment|attention required|checking your browser|one more step)/i.test(title) || document.querySelector('#challenge-running, #challenge-stage, #cf-challenge-running, form#challenge-form, .cf-browser-verification') || (document.querySelector('[id^=cf-chl]') && !solved('turnstile'))) {
    return { kind: 'bot', detail: 'cloudflare', key: 'bot cloudflare' };
  }
  const heads = [title, ...[...document.querySelectorAll('h1, h2, [role=heading]')].slice(0, 4).map((h) => h.innerText || '')].join(' | ');
  if (/verify(ing)? (that )?you('| a)re (a )?(human|not a robot)|are you a robot|not a robot|prove you.re human|human verification/i.test(heads)) return { kind: 'bot', detail: 'verify you are human', key: 'bot human' };
  // "Check the box to continue" pages (Amazon /checkpoint/continue and friends): a plain checkbox or button, no CAPTCHA widget.
  const BOX = /check the box|tick the box|select the box|click the box|box to continue|i('| a)m (a )?human|confirm you('| a)re (a )?human|continue shopping/i;
  const cpUrl = /\/(checkpoint|captcha|challenge|robot-?check|bot-?check|human-?check)(\/|$|\?)/i.test(location.pathname + location.search);
  const bodyTop = ((document.body && document.body.innerText) || '').slice(0, 500);
  if (/check the box|tick the box|select the box|click the box|box to continue/i.test(heads) || (cpUrl && BOX.test(bodyTop))) {
    return { kind: 'bot', detail: 'checkbox checkpoint', key: 'bot checkbox' };
  }
  const otp = document.querySelector('input[autocomplete="one-time-code"], input[name*="otp" i], input[name*="totp" i], input[name*="2fa" i], input[name*="mfa" i], input[id*="otp" i], input[name*="verification_code" i], input[name*="verificationcode" i]');
  if (otp && shown(otp)) return { kind: 'otp', key: 'otp' };
  const pws = [...document.querySelectorAll('input[type=password]')].filter(shown);
  if (pws.length) {
    const ac = pws.map((p) => (p.autocomplete || '') + (p.name || '') + (p.id || '')).join(' ').toLowerCase();
    if (pws.length > 1 && /current|old/.test(ac) && !/(create|register|signup|sign-up)/i.test(heads)) return null; // change-password page
    const signup = pws.length > 1 || /new-password/.test(ac) || /sign ?up|register|create (an |your )?account|join /i.test(heads);
    return { kind: signup ? 'signup' : 'login', key: signup ? 'signup' : 'login', waiting };
  }
  return waiting ? { kind: null, key: '', waiting } : null;
};

const HINT = {
  captcha: (d) => `hint: CAPTCHA detected (${d}). Ask the user, then run: surf handoff "solve the captcha"`,
  bot: (d) => d === 'checkbox checkpoint'
    ? 'hint: checkpoint page ("check the box to continue"). Run "surf snap" and click the box or button once. If the same checkpoint comes back, the site thinks this is a bot: ask the user, then run: surf handoff "tick the box and continue"'
    : `hint: bot check detected (${d}). It sometimes clears by itself, so try "surf wait 4000" once. If it stays, ask the user, then run: surf handoff "complete the check"`,
  otp: () => 'hint: a verification code is requested. Ask the user for the code, or run: surf handoff "enter the code"',
  login: () => 'hint: login page. If the user has an account here, run: surf handoff "sign in", or ask them for the login to use',
  signup: () => 'hint: sign-up form. Use details the user gave you. If a CAPTCHA or email code comes up, run: surf handoff "finish the sign-up"',
};
const LAST_HINT = new WeakMap(); // page -> key of the blocker last reported, so a wall is announced once, not on every click

// Wall hint plus any FedCM sign-in dialog nobody has been told about (src/fedcm.js).
// pre: a BLOCKERS result this command already took (usable's first look), which saves the round trip.
// remind: snap and wait pass it. A CAPTCHA that is still unpassed is then said again, in one short line: an agent
// that threw away the reply carrying the first hint (>/dev/null, grep) must not be left looking at a silent box.
async function hintFor(page, s, pre, remind = false) {
  const fed = s ? await fedcm.lines([page, ...s.pages()].filter((p) => p && !p.isClosed())) : [];
  return [...fed, await wallHint(page, pre, remind)].filter(Boolean).join('\n');
}

async function wallHint(page, pre, remind = false) {
  if (!page || page.isClosed()) return '';
  const kept = KEPT.get(page);
  if (kept) { KEPT.delete(page); if (kept.run && kept.run === liveRun.getStore()) return kept.text; }
  let r = pre && 'b' in pre ? pre.b : await race(isoEval(page, `(${BLOCKERS})()`), remind ? 1500 : 300);
  for (let i = 0; i < 6 && r?.waiting && r.kind !== 'captcha' && !page.isClosed(); i++) { // widget still loading
    await sleep(250);
    const again = await race(isoEval(page, `(${BLOCKERS})()`), 300);
    if (again === undefined) break;
    r = again;
  }
  if (r && !r.kind) r = null;
  if (r === undefined) return ''; // mid-navigation or slow: say nothing, keep what we reported before
  const key = r?.key || '';
  if (key === (LAST_HINT.get(page) || '')) {
    if (!remind || !r || !captcha.kindOf(r)) return '';
    return `hint: the ${r.detail} check is still on this page and not passed. Run: surf handoff "solve the captcha" (a person finishes it in a live view of this tab, nothing reloads), then press the final button yourself.`;
  }
  LAST_HINT.set(page, key);
  if (!r) return '';
  // A box to tick (Turnstile, reCAPTCHA, hCaptcha): surf ticks it. Only a picture puzzle or a refusal reaches the person.
  const kind = captcha.kindOf(r);
  if (!kind) return HINT[r.kind](r.detail);
  const cool = captcha.cooling(page);
  if (cool) return keep(page, `hint: ${r.detail} check on this page. surf's tick was refused on this site a few minutes ago, so it is not ticking again for ${cool} min. Run: surf handoff "solve the captcha" (a person finishes it in a live view of this tab, nothing reloads), or save this for later.`);
  const c = await captcha.clear(page, kind).catch((e) => ({ ok: false, tried: false, why: oneLine(e) }));
  if (c.ok) {
    LAST_HINT.set(page, '');
    if (!c.navigated) return keep(page, `note: ${c.how}. Carry on.`);
    await fast.settleNav(page, pst(page), { cap: NAV_CAP }).catch(() => {});
    const now = await race(page.evaluate(() => [document.title, location.href]), 1500);
    return keep(page, `note: ${c.how}. The page is now: ${now ? `${now[0]} ${now[1]}` : page.url()}`);
  }
  const hint = HINT[r.kind](r.detail);
  if (!c.tried) return hint;
  const tail = /puzzle/.test(c.why) ? 'Ask the user, then run: surf handoff "solve the captcha"'
    : 'The site is rate limiting this network or account, so do not retry in a loop: each failed try makes the block last longer. Slow down, work on something else for about 10 min, then open the page again. If it must be now, ask the user, then run: surf handoff "complete the check"';
  return keep(page, `hint: ${r.kind === 'bot' ? 'bot check' : 'CAPTCHA'} detected (${r.detail}). surf ticked the box but ${c.why}. ${tail}`);
}
// A check that navigates the page makes the command read the page again (survive), and the second look finds no
// wall. Keep what the first look learned so the same command still reports it.
const KEPT = new WeakMap();
const keep = (page, text) => { KEPT.set(page, { text, run: liveRun.getStore() }); return text; };

// ---------------------------------------------------------------------------
// Handoff: a person does one step in a visible window, then the agent carries on.
// ---------------------------------------------------------------------------
const restorable = (u) => /^(https?|file|ftp):/i.test(u);

// In page: every form control that differs from its default, plus scroll. Hidden fields are skipped
// except the CAPTCHA answer fields, so a solved CAPTCHA can ride along to the next page load.
const FORM_CAPTURE = () => {
  const out = [];
  [...document.querySelectorAll('input,select,textarea')].forEach((e, i) => {
    if (out.length >= 300) return;
    const type = (e.type || '').toLowerCase();
    if (['button', 'submit', 'reset', 'image', 'file'].includes(type)) return;
    if (type === 'hidden' && !/^(g-recaptcha-response|h-captcha-response|cf-turnstile-response)$/.test(e.name)) return;
    const hiddenAnswer = type === 'hidden';
    const rec = { i, id: e.id || '', name: e.name || '', type: e.tagName === 'SELECT' ? 'select' : type, value: String(e.value ?? '').slice(0, 5000) };
    if (type === 'checkbox' || type === 'radio') { if (e.checked !== e.defaultChecked) out.push({ ...rec, checked: e.checked }); }
    else if (e.tagName === 'SELECT') { if ([...e.options].some((o) => o.selected !== o.defaultSelected)) out.push(rec); }
    else if (hiddenAnswer ? e.value : e.value !== e.defaultValue) out.push(rec); // a hidden input's default follows its value
  });
  return { f: out, y: Math.round(scrollY) };
};
// In page: put captured values back. Returns what it could not place yet (the page may still be rendering).
const FORM_APPLY = ({ f, y }) => {
  const els = [...document.querySelectorAll('input,select,textarea')];
  const left = [];
  const kind = (e) => (e.tagName === 'SELECT' ? 'select' : (e.type || '').toLowerCase());
  const fire = (e) => { e.dispatchEvent(new Event('input', { bubbles: true })); e.dispatchEvent(new Event('change', { bubbles: true })); };
  const setValue = (e, v) => {
    const proto = e.tagName === 'SELECT' ? HTMLSelectElement.prototype : e.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(e, v); // the native setter, so React-style inputs notice
  };
  for (const r of f) {
    const same = (e) => e && kind(e) === r.type && (e.id || '') === r.id && (e.name || '') === r.name && (r.checked === undefined || e.value === r.value);
    const e = same(els[r.i]) ? els[r.i] : els.find(same);
    if (!e) { left.push(r); continue; }
    if (r.checked !== undefined) { if (e.checked !== r.checked) { e.checked = r.checked; fire(e); } }
    else if (e.value !== r.value) { setValue(e, r.value); fire(e); }
  }
  if (y && !left.length) scrollTo(0, y);
  return left.length ? { f: left, y } : null;
};
// In page, once per poll: keep the banner up, look for text, and (every second or so) read the form values.
const TICK = (banner, capture, arg) => {
  if (arg.banner && !window.__surfBannerOff && window.top === window && !document.getElementById('__surf_handoff') && document.documentElement) banner(arg.banner);
  const body = document.body;
  return { vis: document.visibilityState === 'visible', hit: arg.text ? !!body && body.innerText.toLowerCase().includes(arg.text) : false, cap: arg.cap ? capture() : null };
};
// DOM calls only (no innerHTML, no <style>), so strict CSP and Trusted Types sites cannot block it.
const BANNER = (msg) => {
  const host = document.createElement('div');
  host.id = '__surf_handoff';
  host.setAttribute('style', 'all:initial;position:fixed;top:10px;left:50%;transform:translateX(-50%);z-index:2147483647;max-width:min(680px,92vw)');
  const root = host.attachShadow({ mode: 'open' });
  const bar = document.createElement('div');
  bar.setAttribute('style', 'font:600 14px/1.35 system-ui,Segoe UI,sans-serif;color:#fff;background:#1f2937;border:2px solid #facc15;border-radius:10px;padding:9px 12px;box-shadow:0 4px 18px rgba(0,0,0,.35);display:flex;gap:10px;align-items:center');
  const t = document.createElement('span');
  t.textContent = 'surf needs you: ' + msg;
  const x = document.createElement('button');
  x.textContent = '×';
  x.setAttribute('style', 'all:unset;cursor:pointer;font:700 18px/1 system-ui,sans-serif;color:#facc15;padding:0 4px');
  x.onclick = () => { host.remove(); window.__surfBannerOff = true; };
  bar.append(t, x);
  root.append(bar);
  document.documentElement.append(host);
};
const inPage = (page, arg) => race(page.evaluate(`(${TICK})(${BANNER},${FORM_CAPTURE},${JSON.stringify(arg)})`), 800);

// Glob like Playwright's: ** crosses slashes, * stays inside one segment. A plain word matches anywhere in the URL.
function globTest(g) {
  if (!/[*?]/.test(g) && !/^[a-z][a-z0-9+.-]*:/i.test(g)) return (u) => u.includes(g);
  const re = new RegExp('^' + g.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*/g, '\0').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]').replace(/\0/g, '.*') + '$');
  return (u) => re.test(u) || re.test(u.split(/[?#]/)[0]);
}

// Stable CSS path for an element, so a "--gone @e3" target survives the window being reopened.
const CSS_PATH = (e) => {
  if (e.id && document.querySelectorAll('#' + CSS.escape(e.id)).length === 1) return '#' + CSS.escape(e.id);
  const parts = [];
  for (let n = e; n && n.nodeType === 1 && n !== document.documentElement; n = n.parentElement) {
    if (n.id && document.querySelectorAll('#' + CSS.escape(n.id)).length === 1) { parts.unshift('#' + CSS.escape(n.id)); break; }
    const same = n.parentElement ? [...n.parentElement.children].filter((c) => c.tagName === n.tagName) : [n];
    parts.unshift(n.tagName.toLowerCase() + (same.length > 1 ? `:nth-of-type(${same.indexOf(n) + 1})` : ''));
  }
  return parts.join(' > ');
};

// Chrome drops session cookies (the ones with no expiry date) whenever it quits, and most logins are
// exactly that. So every headless/visible swap carries the cookie jar across by hand. While a window is
// visible a timer keeps a fresh copy, for the case where the person closes it and Chrome takes the jar with it.
const KEEP = { cookies: null, timer: null };
function keepStart(s, cookies) {
  KEEP.cookies = cookies;
  if (KEEP.timer) return;
  KEEP.timer = setInterval(async () => {
    if (!s.headed || !s.context) return;
    try { KEEP.cookies = await s.context.cookies(); } catch {}
  }, 1000);
  KEEP.timer.unref();
}
function keepStop() { clearInterval(KEEP.timer); KEEP.timer = null; KEEP.cookies = null; }

async function addCookies(ctx, cookies) {
  if (!cookies?.length) return;
  try { await ctx.addCookies(cookies); } catch { for (const c of cookies) await ctx.addCookies([c]).catch(() => {}); }
}

// The person closed the window: Chrome came back headless without the session cookies. Put them back and reload.
async function restoreKept(s) {
  if (!KEEP.cookies || s.headed || !s.context) return;
  const old = KEEP.cookies;
  keepStop();
  // Only what Chrome did not bring back itself: a newer cookie of the same name must not be overwritten by an older copy.
  const key = (c) => `${c.name}|${c.domain}|${c.path}`;
  const have = new Set((await race(s.context.cookies(), 1500) || []).map(key));
  const jar = old.filter((c) => !have.has(key(c)));
  await addCookies(s.context, jar);
  if (jar.some((c) => !(c.expires > 0))) await Promise.all(s.pages().filter((p) => restorable(p.url())).map((p) => race(p.reload({ waitUntil: 'domcontentloaded', timeout: 8000 }), 8500)));
}

// Everything needed to rebuild the window: tabs, the one in front, form values, cookies.
async function capture(s) {
  const pages = s.pages();
  const tabs = await Promise.all(pages.map(async (p) => {
    const url = p.url();
    const st = restorable(url) ? await inPage(p, { cap: true }) : null;
    return { url, vis: !!st?.vis, form: st?.cap || null };
  }));
  let cur = tabs.findIndex((t) => t.vis);
  if (cur < 0) cur = Math.max(0, pages.indexOf(s.current));
  const cookies = (await race(s.context.cookies(), 1500)) || [];
  return { tabs, cur, cookies };
}

async function reopen(s, st, headed) {
  const list = st.tabs.map((t, i) => ({ ...t, i })).filter((t) => restorable(t.url));
  if (!list.length) return;
  const pages = [s.context.pages()[0]];
  while (pages.length < list.length) pages.push(await s.context.newPage());
  await Promise.all(pages.map(async (p, k) => {
    await p.goto(list[k].url, { waitUntil: 'domcontentloaded', timeout: 8000 }).catch(() => {});
    let form = list[k].form;
    for (let tries = 0; form && (form.f.length || form.y) && tries < 8; tries++) {
      const left = await race(p.evaluate(FORM_APPLY, form), 1000);
      if (!left) break; // placed everything, or the page is gone
      form = left;
      await sleep(250);
    }
  }));
  const at = Math.max(0, list.findIndex((t) => t.i === st.cur));
  s.current = pages[at];
  if (headed) await s.current.bringToFront().catch(() => {});
}

// Swap headless <-> visible on the same profile with tabs, form values and session cookies intact.
// st may be a second old when the window is already gone.
async function swapMode(s, headed, st) {
  if (s.launching) await s.launching.catch(() => {});
  const job = (async () => {
    await s.close();
    await s.launch(headed, [], 0);
    await addCookies(s.context, st.cookies);
    await reopen(s, st, headed);
  })();
  s.launching = job.finally(() => { s.launching = null; });
  await s.launching;
  hookContext(s);
  if (headed) keepStart(s, st.cookies); else keepStop();
}

// popup-closed lines nobody has been told about yet, for commands that do not go through act()
function popupLines(s) {
  const cut = Date.now() - 60000, out = [];
  for (const e of events) if (e.kind === 'popupclosed' && !e.shown && e.t > cut && mine(s, e)) { e.shown = true; out.push(backLine(s, e)); }
  return out;
}

// handoff [message] [--url glob] [--text str] [--gone target] [--timeout seconds]
// The live handoff: src/liveview.js shows the current tab, this loop watches for the end.
// With no --url, --text or --gone, a CAPTCHA that was on the page when the handoff began ends it by being passed.
async function handoffLive(s, o) {
  const page = await s.page();
  const explicit = !!(o.urlOk || o.textLow || o.goneSel);
  let kind = null;
  if (!explicit) {
    const b = await race(isoEval(page, `(${BLOCKERS})()`), 800);
    kind = b?.kind === 'captcha' && ['recaptcha', 'hcaptcha', 'turnstile'].includes(b.detail) ? b.detail : b?.kind === 'bot' && b.detail === 'cloudflare' ? 'turnstile' : null;
  }
  const auto = explicit || !!kind;
  const note = auto ? ' This window closes by itself when you are done.' : ' Press Done when you are finished.';
  const view = await liveview.start({ ctx: s.context, pages: () => s.pages(), first: page, msg: o.msg + '.' + note, home: HOME, auto });
  const deadline = Date.now() + o.limit * 1000;
  let reason = null, seenGone = false, nTabs = s.pages().length, passes = 0;
  try {
    for (;;) {
      if (!s.alive() || !s.context) { reason = 'browser closed'; break; }
      const pages = s.pages();
      if (pages.length !== nTabs) { // a popup (OAuth, a new tab): show it, and come back when it closes
        const nTabs0 = nTabs;
        nTabs = pages.length;
        const want = pages.length > nTabs0 || !pages.includes(view.state.page) ? pages.at(-1) : null;
        if (want && want !== view.state.page) await view.show(want).catch(() => {});
        else await view.tabs().catch(() => {});
      }
      const hitUrl = o.urlOk && pages.find((p) => o.urlOk(p.url()));
      if (hitUrl) { reason = `done: url matched -> ${hitUrl.url()}`; break; }
      if (o.textLow && (await Promise.all(pages.map((p) => race(isoEval(p, `!!document.body && document.body.innerText.toLowerCase().includes(${JSON.stringify(o.textLow)})`), 800)))).some(Boolean)) { reason = `done: text appeared "${o.wantText}"`; break; }
      if (o.goneSel) {
        const here = (await Promise.all(pages.map((p) => race(p.locator(o.goneSel).first().isVisible(), 800)))).some(Boolean);
        if (here) seenGone = true;
        else if (seenGone) { reason = `done: ${o.wantGone} disappeared`; break; }
      }
      if (kind && !page.isClosed()) {
        // Passed: the widget holds its answer, or the wall is gone (a Cloudflare page moves on). Two looks, so a reload in between does not count.
        const ok = await captcha.passed(page, kind) || (await race(isoEval(page, `(${BLOCKERS})()`), 800)) === null;
        passes = ok ? passes + 1 : 0;
        if (passes >= 2) { reason = `done: the ${kind} check was passed`; break; }
      }
      await view.front?.();
      if (view.done) { reason = 'done: the person pressed Done'; break; }
      if (view.closed) { reason = 'done: window closed'; break; }
      if (Date.now() >= deadline) { reason = `timeout after ${Math.round(o.limit)}s`; break; }
      await sleep(250);
    }
  } finally {
    await view.close(/^done/.test(reason || '') ? 'Thanks, surf has it from here.' : 'This step has ended.').catch(() => {});
  }
  LAST_HINT.set(page, '');
  const cur = s.current && !s.current.isClosed() ? s.current : s.pages().at(-1);
  return `${reason}
same tab, nothing was reloaded: tab ${tabNo(s, cur)} of ${s.pages().length} -> ${cur.url()}`;
}

async function handoffRun(s, args, f) {
  const val = (v) => (typeof v === 'string' && v ? v : null);
  const wantUrl = val(f.url), wantText = val(f.text), wantGone = val(f.gone);
  let limit = val(f.timeout) ? Number(f.timeout) : 600;
  if (!(limit > 0)) throw new Error('--timeout is in seconds, for example --timeout 300');
  if (limit >= 10000) limit /= 1000; // someone passed milliseconds
  const urlOk = wantUrl ? globTest(wantUrl) : null;
  const textLow = wantText ? wantText.toLowerCase() : null;
  const doneBy = [wantUrl && `url ${wantUrl}`, wantText && `text "${wantText}"`, wantGone && `${wantGone} gone`].filter(Boolean);
  const msg = (args.join(' ') || 'finish this step') + (doneBy.length ? '. This window hides by itself when you are done.' : '. Close this window when you are done.');

  // A ref only lives in this page, so turn it into a selector that still works after the window is reopened.
  let goneSel = wantGone;
  if (wantGone && REF.test(wantGone)) {
    const h = await target(s, wantGone, f);
    goneSel = await h.evaluate(CSS_PATH);
  }

  const wasHeaded = s.headed;
  // Headless: the person works in the same tab through a live view, nothing restarts or reloads.
  // --window (or SURF_HANDOFF=window) is the old way, a real Chrome window: needed for passkeys, the password
  // manager and file pickers, which a view of the tab cannot show.
  if (!wasHeaded && !f.window && process.env.SURF_HANDOFF !== 'window') return handoffLive(s, { msg: args.join(' ') || 'finish this step', urlOk, wantUrl, textLow, wantText, goneSel, wantGone, limit });
  const google = s.pages().some((p) => p.url().startsWith('https://accounts.google.com/'));
  let st = await capture(s);
  if (!wasHeaded) await swapMode(s, true, st);
  else hookContext(s);
  const t0 = Date.now(), deadline = t0 + limit * 1000;
  let reason = null, seenGone = false, lastCap = 0;
  try {
    for (;;) {
      if (!s.alive() || !s.context || !s.context.pages().length) { reason = 'done: window closed'; break; }
      const pages = s.pages();
      const due = Date.now() - lastCap >= 1000;
      const ticks = await Promise.all(pages.map((p) => inPage(p, { banner: msg, text: textLow, cap: due })));
      if (!s.alive() || !s.context) { reason = 'done: window closed'; break; }
      if (due) {
        lastCap = Date.now();
        const cookies = (await race(s.context.cookies(), 1500)) || st.cookies;
        const tabs = pages.map((p, i) => ({ url: p.url(), vis: !!ticks[i]?.vis, form: ticks[i]?.cap || null }));
        let cur = tabs.findIndex((t) => t.vis);
        if (cur < 0) cur = Math.max(0, pages.indexOf(s.current));
        st = { tabs, cur, cookies };
        keepStart(s, cookies);
      }
      const hitUrl = urlOk && pages.find((p) => urlOk(p.url()));
      if (hitUrl) { reason = `done: url matched -> ${hitUrl.url()}`; break; }
      if (textLow && ticks.some((t) => t?.hit)) { reason = `done: text appeared "${wantText}"`; break; }
      if (goneSel) {
        const here = (await Promise.all(pages.map((p) => race(p.locator(goneSel).first().isVisible(), 800)))).some(Boolean);
        if (here) seenGone = true;
        else if (seenGone) { reason = `done: ${wantGone} disappeared`; break; }
      }
      if (Date.now() >= deadline) { reason = `timeout after ${Math.round(limit)}s`; break; }
      await sleep(250);
    }
  } finally {}

  // Back to where we were. A window the person closed has no more state to read; use the last poll.
  const open = s.alive() && s.context?.pages().length;
  if (open) st = await capture(s);
  if (!wasHeaded || !open) {
    await swapMode(s, false, st);
    const n = s.pages().length;
    return `${reason}\nback to headless, tab ${tabNo(s, s.current)} of ${n} -> ${s.current.url()}${google ? '\nnote: Google refuses sign-in while surf is attached to the window. For Google accounts use "surf show" instead.' : ''}`;
  }
  await race(Promise.all(s.pages().map((p) => p.evaluate(() => document.getElementById('__surf_handoff')?.remove()))), 800);
  return `${reason}\nwindow left open (it was open before), tab ${tabNo(s, s.current)} -> ${s.current.url()}`;
}

// While this runs, other clients queue behind it in the daemon (they wait, no error). s.handoff tells
// anything that wants to know that a person is busy.
async function handoff(s, args, f) {
  s.handoff = { since: Date.now() };
  try { return await handoffRun(s, args, f); } finally { s.handoff = null; }
}

export const commands = {
  async open(s, [url], f) {
    const t0 = Date.now();
    const page = f.new ? await (await s.page(), s.context.newPage()) : await s.page();
    s.current = page;
    pst(page).lastActAt = t0;
    await fastReady?.(); // a blocklist for this page may still be installing
    await netReady?.().catch(() => {}); // and request routes (src/net.js)
    try {
      await page.goto(normalizeUrl(url), { waitUntil: f.wait || 'domcontentloaded', timeout: f.timeout ? Number(f.timeout) : 30000 });
    } catch (e) {
      // A URL that is a file download aborts the navigation by design.
      if (/interrupted by another navigation/.test(e.message)) {
        // A client redirect (location.replace, meta refresh, a bot check) cut in before the load finished. Follow it.
        await fast.settleNav(page, pst(page), { cap: NAV_CAP }).catch(() => {});
      } else if (/Download is starting/.test(e.message)) {
        await until(() => events.some((x) => x.kind === 'download' && x.t >= t0), 2000);
      } else throw new Error(oneLine(e));
    }
    // The page may redirect again while we look at it (a client redirect, a bot check that reloads itself). If a
    // navigation started or finished meanwhile, wait for that document and report where the page landed, not where it began.
    return survive(s, 'open', async () => {
      const st = pst(page);
      for (let i = 0; ; i++) {
        const mark = st.navCount, docs = st.docLoads;
        // docLoads counts a document request the moment it starts; navCount only moves at the commit, and
        // navPending drops when the headers arrive. Between those two the page is still the old one.
        const moved = () => st.navCount !== mark || st.navPending > 0 || st.docLoads !== docs;
        const follow = async () => {
          await until(() => st.navCount !== mark || (st.navPending === 0 && st.docLoads === docs), 1500);
          if (st.docLoads !== docs) await until(() => st.navCount !== mark, 1000);
          await fast.settleNav(page, st, { cap: NAV_CAP });
        };
        const pre = await usable(page, st);
        if (moved() && i < 3) { await follow(); continue; }
        const extra = await eventLines(takeEvents(t0, s), s);
        const body = f.snap || f.diff ? await snapOf(page, f) : await brief(page, pre);
        if (moved() && i < 3) { await follow(); continue; }
        return [body, ...extra, await hintFor(page, s, pre)].filter(Boolean).join('\n');
      }
    });
  },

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

  async click(s, [t], f) {
    return act(s, f, async (page, info) => {
      // Left, right or double click on a ref or CSS selector: one evaluate plus CDP mouse events. Anything unusual (covered,
      // animating, hidden, inside a frame, a Playwright selector engine) returns { fb } and takes the Playwright path below, unchanged.
      const kind = f.double ? (!f.button || f.button === 'left' ? 'double' : null) : !f.button || f.button === 'left' ? 'left' : f.button === 'right' ? 'right' : null;
      if (kind) {
        const r = await fast.click(page, t, pst(page), kind);
        if (r.done) { info.fast = r; if (r.download) info.download = true; return; }
      }
      const el = await target(s, t, f);
      await clickEl(el, f, info, t, { button: f.button || 'left', double: !!f.double });
    });
  },

  // fill replaces the value: input, textarea, select, combobox, contenteditable editor.
  async fill(s, [t, ...text], f) {
    return act(s, f, async (page, info) => {
      const r = await fast.fill(page, t, text.join(' '), pst(page)); // text input or textarea: focus and select in page, then Input.insertText
      if (r.done) {
        info.fast = r;
        if (f.enter) { await page.keyboard.press('Enter'); r.wait = true; }
        return;
      }
      const el = await target(s, t, f);
      const used = await fillEl(page, el, text.join(' '), f, info, t);
      if (f.enter) await used.press('Enter', { timeout: timeout(f) }).catch(fail(t, timeout(f)));
    });
  },

  // type "text" -> into the focused element; type @e3 "text" -> focus that first. Appends at the caret.
  async type(s, args, f) {
    return act(s, f, async (page, info) => {
      info.fast = await fast.arm(page, pst(page), !!f.enter);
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
      info.fast = await fast.arm(page, pst(page), true); // Enter and Space can submit, toggle or navigate
      if (t) { const el = await target(s, t, f); if (!await el.evaluate(FOCUS_END)) await clickEl(el, f, info, t); }
      await page.keyboard.press(key);
    });
  },

  async select(s, [t, ...vals], f) {
    if (!vals.length) throw new Error('missing option. Example: surf select #country "Pakistan"');
    return act(s, f, async (page, info) => { info.fast = await fast.arm(page, pst(page), true); return selectOpt(page, await target(s, t, f), vals, f, info, t); });
  },

  async check(s, [t], f) { return toggle(s, t, f, true); },
  async uncheck(s, [t], f) { return toggle(s, t, f, false); },

  async hover(s, [t], f) {
    return act(s, f, async (page, info) => {
      const r = await fast.click(page, t, pst(page), 'hover'); // one evaluate and a mouseMoved, else Playwright's hover
      if (r.done) { info.fast = r; return; }
      const T = timeout(f);
      await (await target(s, t, f)).hover({ timeout: T }).catch(fail(t, T));
    });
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
      const st = pst(page);
      info.fast = await fast.arm(page, st, true);
      const el = await target(s, t, f);
      const isFileInput = await el.evaluate((e) => e.tagName === 'INPUT' && e.type === 'file');
      const ownerFrame = await el.ownerFrame().catch(() => null);
      const inMain = !ownerFrame || ownerFrame === page.mainFrame();
      // Local Chrome over connectOverCDP: Playwright's setInputFiles base64-encodes files over WS
      // (caps at 50 MB and times out at 30 s on 30+ MB videos). Direct CDP DOM.setFileInputFiles
      // passes local paths straight to Chrome in ~10 ms with no size cap.
      if (isFileInput) {
        if (inMain) {
          const cdp = (await fast.hook(page)).c;
          const sym = '__surf_up_' + Math.random().toString(36).slice(2);
          let objId;
          try {
            await el.evaluate((e, k) => { window[Symbol.for(k)] = e; }, sym);
            const r = await cdp.send('Runtime.evaluate', { expression: `window[Symbol.for(${JSON.stringify(sym)})]`, returnByValue: false });
            objId = r?.result?.objectId;
            if (!objId) throw new Error('no objectId');
            await cdp.send('DOM.setFileInputFiles', { objectId: objId, files: abs });
            return;
          } catch (e) {
            if (/file not found/i.test(e?.message || '')) throw e;
            // Fallback to Playwright for unusual contexts
          } finally {
            await el.evaluate((_, k) => { delete window[Symbol.for(k)]; }, sym).catch(() => {});
            if (objId) cdp.send('Runtime.releaseObject', { objectId: objId }).catch(() => {});
          }
        }
        await el.setInputFiles(abs);
      } else { // a styled button that opens the chooser
        if (inMain) {
          const cdp = (await fast.hook(page)).c;
          const T = timeout(f);
          let timer, onOpen;
          await cdp.send('Page.setInterceptFileChooserDialog', { enabled: true });
          try {
            const opened = new Promise((resolve, reject) => {
              onOpen = (ev) => { clearTimeout(timer); cdp.off('Page.fileChooserOpened', onOpen); resolve(ev); };
              timer = setTimeout(() => { cdp.off('Page.fileChooserOpened', onOpen); reject(new Error(`file chooser did not open after ${sec(T)}`)); }, T);
              cdp.on('Page.fileChooserOpened', onOpen);
            });
            opened.catch(() => {});
            const clickNow = async () => {
              const fr = await fast.click(page, t, st, 'left');
              if (!fr.done) await clickEl(el, f, info, t);
            };
            const [ev] = await Promise.all([opened, clickNow()]);
            if (ev?.backendNodeId) {
              await cdp.send('DOM.setFileInputFiles', { backendNodeId: ev.backendNodeId, files: abs });
              return;
            }
          } finally {
            clearTimeout(timer);
            if (onOpen) cdp.off('Page.fileChooserOpened', onOpen);
            await cdp.send('Page.setInterceptFileChooserDialog', { enabled: false }).catch(() => {});
          }
        }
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
    const mode = dir === 'top' ? 'start' : dir === 'bottom' ? 'end' : 'by';
    const sign = dir === 'up' || dir === 'left' ? -1 : 1;
    const px = args[1] ? Number(args[1]) * sign : null;
    const mark = st.navCount, hanging = new Set(st.inflight);
    // One evaluate: pick the scroller, measure, scroll, give scroll handlers and lazy loaders one frame, measure again.
    const el = t ? await target(s, t, f) : null;
    const r = await page.evaluate(SCROLL_RUN, { el, axis, mode, px, sign }).catch(fail(t || 'page', T));
    if (r.none) throw new Error(`${t} is not scrollable and has no scrollable parent. Point at the list or panel itself.`);
    const m0 = r.m0;
    // What the scroll set off: a fetch for more rows, a render, or (rarely) a navigation. The reply reports growth, so
    // wait for those here. Nothing moved: the quiet window runs after the reply, before the next command reads the page.
    const fresh = () => [...st.inflight].some((q) => !hanging.has(q));
    const busy = st.navCount !== mark || st.navPending > 0 || fresh() || r.moved;
    if (busy) await settle(page, st, mark, 40, 250, hanging);
    else if (f.snap || f.diff) await fast.quietAfter(page);
    else defer(page, fast.quietAfter(page));
    const measure = async () => (await page.evaluate(SCROLL_RUN, { axis })).m1;
    let m1 = busy ? await measure() : r.m1;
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
    const cdp = (await fast.hook(page)).c; // the page's own session: no attach and detach per shot
    const cap = async (clip, beyond) => Buffer.from((await shotCapture(cdp, {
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
      // No clip means no extra work for Chrome: the plain viewport case is the fast path, one call.
      if (!f.full && scale === 1) { fs.writeFileSync(file, await cap(undefined, false)); return file; }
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
      fs.writeFileSync(file, await cap({ x: vv.pageX, y: vv.pageY, width: vv.clientWidth, height: vv.clientHeight, scale }, false));
      return file;
    } catch (e) {
      if (/Target closed|Session closed|detached/i.test(e.message)) fast.forget(page);
      throw e;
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
    if (r.v === undefined && r.body && !/\breturn\b/.test(code)) return 'undefined (a statement body needs "return" to give a value)';
    return fmt(r.v);
  },

  // wait 500 | wait <target> | --text "Done" | --url "**/x" | --load [state] | --gone <target> | --idle | --fn "<js expression>"
  // The tab we were waiting on may be an OAuth popup that closes: retry once on wherever the session landed.
  async wait(s, args, f) {
    let out;
    try { out = await waitOnce(s, args, f); } catch (e) {
      if (!/has been closed|Target closed|Target page/i.test(e.message)) throw e;
      await sleep(80);
      out = await waitOnce(s, args, f);
    }
    // A box that arrived while we waited (Indeed draws its reCAPTCHA after "Preparing review") is seen here.
    const page = s.current && !s.current.isClosed() ? s.current : null;
    const hint = page && typeof out === 'string' ? await hintFor(page, s, undefined, true).catch(() => '') : '';
    return hint ? `${out}\n${hint}` : out;
  },

  // Playwright's goBack never resolves when Chrome restores the page from its back/forward
  // cache (no lifecycle events fire), so drive history from the page and watch for the commit.
  async back(s) { return history(s, -1); },
  async forward(s) { return history(s, 1); },
  // Like open: settle on DOMContentLoaded. A page whose load event never fires (a hung image or ad) must not time out.
  async reload(s, a, f) {
    const p = await s.page();
    await p.reload({ waitUntil: f.wait || 'domcontentloaded', timeout: f.timeout ? Number(f.timeout) : 30000 });
    return brief(p, await usable(p, pst(p)));
  },
  async url(s) { return (await s.page()).url(); },
  async title(s) { return (await s.page()).title(); },

  // fedcm [n|dismiss|continue]: answer Chrome's FedCM sign-in dialog ("Sign in with Google" account chooser).
  async fedcm(s, [arg], f) {
    const page = await fedcm.find([s.current, ...s.pages()].filter((p) => p && !p.isClosed()));
    if (!arg) return page ? fedcm.describe(fedcm.dialogOf(page)) : 'no FedCM dialog open';
    if (!page) throw new Error('no FedCM dialog open. It shows up after open or an action as a "fedcm:" line.');
    s.current = page;
    let said;
    const out = await act(s, f, async () => { said = await fedcm.answer(page, String(arg)); });
    return out === 'ok' ? said : `${said}\n${out}`;
  },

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
    if (a === 'set' && commands['cookie-set']) return commands['cookie-set'](s, [b, ...more].filter((x) => x !== undefined), f);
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
    if (sub && commands[sub]) return commands[sub](s, a.slice(1), f);
    const page = await s.page();
    const sess = !!(f['session-storage'] || f.ss);
    const { origin, rows } = await page.evaluate((sess) => {
      const st = sess ? sessionStorage : localStorage;
      return { origin: location.origin, rows: Object.keys(st).map((k) => [k, st.getItem(k)]) };
    }, sess);
    const head = `${sess ? 'sessionStorage' : 'localStorage'} for ${origin} (${rows.length})`;
    return [head, ...rows.map(([k, v]) => `${clip(k, 60)} = ${clip(v, 120)}`)].join('\n');
  },

  // Tabs are numbered from 1.
  // An agent (--agent) sees only its own tabs; --all lists every tab with its owner.
  async tabs(s, a, f = {}) {
    await s.ensure();
    const all = f.all && s.ownerOf;
    const rows = await Promise.all((all ? (s.root || s).pages() : s.pages()).map(async (p, i) => {
      // A busy background tab can be slow to answer: wait a little longer, then fall back to the last title we saw.
      const t = await race(p.title().catch(() => ''), p === s.current ? 400 : 1200);
      if (t) TITLES.set(p, t);
      const title = t || TITLES.get(p) || '';
      return `${p === s.current ? '*' : ' '} ${i + 1}  ${clip(title || '(untitled)', 80)}  ${shortUrl(p.url())}${all ? `  [${s.ownerOf(p) || 'no agent'}]` : ''}`;
    }));
    if (!rows.length) rows.push('no tabs');
    return [...rows, ...popupLines(s)].join('\n');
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
      if (b) await netReady?.().catch(() => {});
      if (b) await s.current.goto(normalizeUrl(b), { waitUntil: 'domcontentloaded' });
      return commands.tabs(s);
    }
    if (a === 'close') {
      const before = s.pages();
      const p = b !== undefined ? pick(b) : s.current;
      const i = before.indexOf(p), wasCurrent = p === s.current;
      QUIET_CLOSE.add(p);
      await p.close({ runBeforeUnload: false });
      const rest = s.pages();
      // Choose the neighbour ourselves; s.page() would wait on a slow tab or relaunch.
      if (!rest.length) s.current = await s.context.newPage();
      else if (wasCurrent) s.current = rest[Math.min(Math.max(i, 0), rest.length - 1)];
      const now = s.current;
      return `closed tab ${i + 1}, now on tab ${tabNo(s, now)} -> ${shortUrl(now.url())}`;
    }
    const p = pick(a);
    s.current = p;
    await p.bringToFront();
    return brief(p);
  },

  // Open the same profile in a normal visible window, so a person can sign in.
  // Uses plain Chrome with no debugging port when the session can (Google refuses sign-in while CDP is attached).
  async show(s) {
    if (s.mode === 'person' || (s.headed && s.browser?.isConnected())) return 'already visible';
    if (typeof s.openForPerson === 'function') {
      // Nothing can read the jar once Chrome runs without a debugging port, so keep a copy for the way back.
      if (s.browser?.isConnected()) keepStart(s, (await race(s.context.cookies(), 1500)) || []);
      await s.openForPerson();
    } else if (s.browser?.isConnected()) await swapMode(s, true, await capture(s)); // keeps tabs, form values and session cookies
    else await s.relaunch(true);
    return 'visible window open on the surf profile. Sign in to anything, then run "surf hide" or just close the window.';
  },

  async hide(s) {
    if (s.mode === 'person' && typeof s.closePerson === 'function') {
      await s.closePerson();
      await restoreKept(s);
      return 'headless';
    }
    if (!s.headed) return 'already headless';
    if (s.browser?.isConnected()) await swapMode(s, false, await capture(s));
    else await s.relaunch(false);
    return 'headless';
  },

  // For CAPTCHAs, 2FA codes, email links and anything else only a person can do.
  async handoff(s, args, f) { return handoff(s, args, f); },

  async status(s) {
    const i = typeof s.info === 'function' ? s.info() : { label: s.browser?.isConnected() ? (s.headed ? 'visible' : 'headless') : 'not started', tabs: s.pages().length };
    const up = i.mode === 'headless' || i.mode === 'visible';
    return [
      `browser: ${i.label}`,
      up ? `tabs: ${i.tabs}` : null,
      up && s.current ? `current: ${s.current.url()}` : null,
      i.pid ? `chrome pid: ${i.pid}, up ${i.uptimeSec}s${i.reattached ? ', reattached after a daemon restart' : ''}` : null,
      i.port ? `cdp port: ${i.port}` : null,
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
Object.assign(commands, visionCommands, fastCommands, netCommands, stateCommands, emulateCommands, readCommands, extCommands);

async function waitOnce(s, [what], f) {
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
    } else if (f.fn) { // a JS expression, polled every 25ms until truthy (returns at once if it already is)
      const expr = f.fn === true ? what : f.fn;
      if (!expr || expr === true) throw new Error('missing expression. Example: surf wait --fn "document.querySelectorAll(\'li\').length > 10"');
      try {
        await page.waitForFunction(expr, null, { timeout: to, polling: 25 });
      } catch (e) {
        if (!/EvalError|Content Security Policy|unsafe-eval/i.test(e?.message || '')) lost(e, `--fn ${clip(expr, 60)} to be truthy`);
        // Strict CSP sites (Facebook, Threads, GitHub) forbid new Function() inside waitForFunction.
        // Fall back to polling via CDP Runtime.evaluate, which bypasses page CSP.
        const cdp = (await fast.hook(page)).c;
        const src = expr.replace(/;\s*$/, '');
        const end = Date.now() + to;
        let ok = false;
        while (Date.now() < end) {
          if (page.isClosed()) throw new Error('Target closed');
          const r = await cdp.send('Runtime.evaluate', { expression: `Boolean((${src}))`, returnByValue: true, awaitPromise: true }).catch(() => null);
          if (r?.exceptionDetails) throw new Error(oneLine(r.exceptionDetails.exception?.description || r.exceptionDetails.text));
          if (r?.result?.value) { ok = true; break; }
          await sleep(50);
        }
        if (!ok) throw new Error(`timed out after ${sec(to)} waiting for --fn ${clip(expr, 60)} to be truthy`);
      }
    } else if (f.idle || load === 'networkidle') await idle(st, to);
    else if (f.text) await page.getByText(f.text).first().waitFor({ timeout: to }).catch((e) => lost(e, `text "${f.text}"`));
    else if (f.url) await page.waitForURL(f.url, { timeout: to }).catch((e) => lost(e, `url ${f.url}`));
    else if (load) await page.waitForLoadState(load === true ? 'load' : load, { timeout: to }).catch((e) => lost(e, `load state ${load}`));
    else if (what && /^\d+$/.test(what)) await Promise.all([sleep(Number(what)), settled(s)]); // a pending settle runs inside the wait
    else if (what && REF.test(what)) {
      const h = await target(s, what, { timeout: to });
      await h.waitForElementState('visible', { timeout: to }).catch((e) => lost(e, `${what} to show`));
    } else if (what) await page.locator(what).first().waitFor({ state: 'visible', timeout: to }).catch((e) => lost(e, `"${what}" to show`));
    else await page.waitForLoadState('load', { timeout: to }).catch((e) => lost(e, 'page load'));
    const extra = popupLines(s);
    return f.snap || f.diff ? [...extra, await snapOf(page, f)].join('\n') : ['ok', ...extra].join('\n');
  }

async function toggle(s, t, f, on) {
  return act(s, f, async (page, info) => {
    const T = timeout(f);
    // A visible, uncovered checkbox or radio: the fast click. Styled ones and role=checkbox go through Playwright below.
    const r = await fast.click(page, t, pst(page), on ? 'check' : 'uncheck');
    if (r.done) {
      if (r.unchanged) throw new Error(`${t}: clicking it did not change its state (the page may block it).`);
      if (r.noop) info.idle = true; else info.fast = r;
      return;
    }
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
  // Reply at the commit and DOMContentLoaded (or a back/forward cache restore); the quiet window runs as the pending settle.
  await fast.navCommit(page, st, mark);
  defer(page, fast.settleNav(page, st).catch(() => {}));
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
  const n = st.pending.size;
  const hosts = [...new Set([...st.pending].map((r) => { try { return new URL(r.url()).host; } catch { return ''; } }).filter(Boolean))].slice(0, 3);
  throw new Error(`network not quiet after ${sec(to)}: ${n} request${n === 1 ? '' : 's'} still pending${hosts.length ? ` (${hosts.join(', ')})` : ''}. Busy pages with ads, polling or streams never go quiet, and the page may still be usable. Try "surf snap", or wait for something specific: surf wait --text "..." or surf wait <selector>.`);
}

const ALIASES = { extension: 'ext', extensions: 'ext', goto: 'open', navigate: 'open', go: 'open', snapshot: 'snap', shot: 'screenshot', ss: 'screenshot', js: 'eval', key: 'press', dblclick: 'click', rightclick: 'click', headed: 'show', headless: 'hide', logs: 'console', cookie: 'cookies', link: 'links' };
// These must not launch a browser just to answer.
const NO_BROWSER = new Set(['status', 'stop', 'show', 'hide', 'dialog', 'ext']);

export async function run(s, { cmd, args, flags }) {
  const name = ALIASES[cmd] || cmd;
  if (cmd === 'dblclick') flags.double = true;
  if (cmd === 'rightclick') flags.button = 'right';
  const fn = Object.hasOwn(commands, name) ? commands[name] : null;
  if (!fn) throw new Error(`unknown command "${cmd}". Run "surf help".`);
  if (!NO_BROWSER.has(name)) { await s.ensure(); hookContext(s); await restoreKept(s); if (!(name === 'wait' && /^\d+$/.test(args[0] || '') && !['gone', 'idle', 'text', 'url', 'load', 'fn'].some((k) => flags[k]))) await settled(s); }
  const handles = [];
  try {
    const go = () => fn(s, args, flags);
    const what = name === 'eval' ? 'eval' : name;
    return await liveRun.run(handles, READS.has(name) ? () => survive(s, what, go, !(name === 'eval' && EFFECT.test(args.join(' ')))) : go);
  } finally {
    for (const h of handles) h.dispose().catch(() => {});
  }
}
