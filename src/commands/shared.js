// Shared state and helpers for every command module in src/commands/.
// Per-page hooks (console, network, dialogs, downloads), targets, settling, wall hints and the
// command registry live here. Command modules import what they need; nothing here registers a command.
//
// Shape of an action: resolve target -> do it (with fallbacks) -> settle -> report.
// Settling is event driven (navigation, DOM quiet, in-flight XHR), never a fixed sleep.
import fs from 'node:fs';
import path from 'node:path';
import { AsyncLocalStorage } from 'node:async_hooks';
import * as snap from '../snapshot.js';
import * as fast from '../fastact.js';
import * as fedcm from '../fedcm.js';
import * as captcha from '../captcha.js';
import { isoEval } from '../iso.js';
import { driver } from '../browser.js';
import { HOME } from '../paths.js';

// Lazy hooks for optional feature modules: zero startup cost until a feature is activated.
const navLost = (e) => /Execution context was destroyed|most likely because of a navigation|page is navigating and changing the content/i.test(e?.message || '');
let netModP = null;
const getNet = () => (netModP ||= import('../net.js').catch(() => ({})));
const netHook = (page) => { getNet().then((m) => m.netHook?.(page)).catch(() => {}); };
const netReady = () => (globalThis.__surfNetLoaded ? getNet().then((m) => m.netReady?.()) : Promise.resolve());
const reapplyNet = (ctx) => (globalThis.__surfNetLoaded ? getNet().then((m) => m.reapplyNet?.(ctx)) : Promise.resolve());
const fastReady = () => (globalThis.__surfFastLoaded ? import('../fast.js').then((m) => m.fastReady?.()) : Promise.resolve());
const reapplyFastMode = (ctx) => (globalThis.__surfFastLoaded ? import('../fast.js').then((m) => m.reapplyFastMode?.(ctx)) : Promise.resolve());
const reapplyEmulation = (ctx) => (globalThis.__surfEmulateLoaded ? import('../emulate.js').then((m) => m.reapplyEmulation?.(ctx)) : Promise.resolve());

// Every command handler, merged by src/commands.js. Handlers that call another command (cookies -> cookie-set)
// look it up here at call time, so the order modules register in does not matter.
export const registry = {};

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
// Set by "surf dialog", used by the next confirm/prompt: { action, text, keep } or null.
export const dialogState = { policy: null };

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
    const pol = type === 'confirm' || type === 'prompt' ? dialogState.policy : null;
    if (pol && !pol.keep) dialogState.policy = null;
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

// After a page opens: DOMContentLoaded has fired, but a single-page app is often still showing "loading" and
// fetching its first data. Give fetch/XHR that started with the page a moment to land, then let the DOM go quiet.
// Costs one short quiet window on a static page; a page that never settles is released after ~2s.
// A document with nothing that can run (no script, frame, plugin, inline handler or meta refresh) is done changing
// once parsed, so it skips the quiet window. Returns that first look (READY) when it still holds, for title and walls.
async function usable(page, st) {
  if (page.isClosed()) return null;
  const fresh = () => st.inflight.size > 0;
  const pre = await race(isoEval(page, `(${READY})(${BLOCKERS})`), 900);
  if (pre && !pre.splash && !fresh() && (pre.still || (pre.hasContent && (!pre.extScript || pre.complete)))) return pre;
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
  if (page.isClosed()) return null;
  return (await race(isoEval(page, `(${READY})(${BLOCKERS})`), 500)) || pre;
}
// In page, right after DOMContentLoaded: can anything still change this document, is it a splash, title, walls.
const READY = (blockers) => {
  const t = (document.body && document.body.innerText) || '';
  const trimmed = t.trim();
  return {
    still: !document.querySelector('script, iframe, frame, object, embed, meta[http-equiv="refresh" i], [onload], [onpageshow], [onerror], [onfocus], [onanimationend], [ontransitionend]'),
    complete: document.readyState === 'complete',
    extScript: !!document.querySelector('script[src][async], script[src][defer]'),
    hasContent: trimmed.length >= 20 || !!document.querySelector('form, input, button, main, article, table, h1, h2, a[href]'),
    splash: trimmed.length < 400 && /\bloading\b|please wait|just a moment|checking your browser/i.test(trimmed),
    textLen: trimmed.length,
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
// With --quiet, only return output when something notable happened (navigation, new tab, dialog, download).
async function act(s, f, fn) {
  const quiet = !!f.quiet;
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
  // Quiet mode: only return output when something notable happened (not just "ok").
  if (quiet && head === 'ok' && !hint && !(f.snap || f.diff)) return '';
  if (!(f.snap || f.diff)) return hint ? `${head}\n${hint}` : head;
  return (head === 'ok' ? '' : head + '\n') + await snapOf(page, f) + (hint ? `\n${hint}` : '');
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------
async function brief(page, pre) {
  return `${(pre ? pre.title : await page.title()) || '(untitled)'}\n${shortUrl(page.url())}`;
}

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
  captcha: (d) => `hint: CAPTCHA detected (${d}). Run: surf handoff start "solve the captcha", send the returned link to the user, then run: surf handoff wait`,
  bot: (d) => d === 'checkbox checkpoint'
    ? 'hint: checkpoint page ("check the box to continue"). Run "surf snap" and click the box or button once. If the same checkpoint comes back, the site thinks this is a bot: run surf handoff start "tick the box and continue", send the link to the user, then run surf handoff wait'
    : `hint: bot check detected (${d}). It sometimes clears by itself, so try "surf wait 4000" once. If it stays, run: surf handoff start "complete the check", send the link to the user, then run: surf handoff wait`,
  otp: () => 'hint: a verification code is requested. Ask the user for the code, or run: surf handoff start "enter the code", send them the link, then run: surf handoff wait',
  login: () => 'hint: login page. If the user has an account here, run: surf handoff start "sign in", send them the link, then run: surf handoff wait (or ask for the login)',
  signup: () => 'hint: sign-up form. Use details the user gave you. If a CAPTCHA or email code comes up, run: surf handoff start "finish the sign-up", send them the link, then run: surf handoff wait',
};
const LAST_HINT = new WeakMap(); // page -> key of the blocker last reported, so a wall is announced once, not on every click

// Wall hint plus any FedCM sign-in dialog nobody has been told about (src/fedcm.js).
// pre: a BLOCKERS result this command already took (usable's first look), which saves the round trip.
// remind: snap and wait pass it. A CAPTCHA that is still unpassed is then said again, in one short line: an agent
// that threw away the reply carrying the first hint (>/dev/null, grep) must not be left looking at a silent box.
async function hintFor(page, s, pre, remind = false) {
  const fed = s ? await fedcm.lines([page, ...s.pages()].filter((p) => p && !p.isClosed())) : [];
  return [...fed, await wallHint(page, pre, remind, s?.agent)].filter(Boolean).join('\n');
}

async function wallHint(page, pre, remind = false, agent = '') {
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
    return `hint: the ${r.detail} check is still on this page and not passed. Run: surf handoff start "solve the captcha", send the returned link to the user, then run: surf handoff wait (nothing reloads), and press the final button yourself.`;
  }
  LAST_HINT.set(page, key);
  if (!r) return '';
  // A box to tick (Turnstile, reCAPTCHA, hCaptcha): surf ticks it. Only a picture puzzle or a refusal reaches the person.
  const kind = captcha.kindOf(r);
  if (!kind) return HINT[r.kind](r.detail);
  const cool = captcha.cooling(page, agent);
  if (cool) {
    const why = captcha.coolingWhy?.(page, agent);
    return keep(page, `hint: ${r.detail} check on this page. ${why ? why : `surf's tick was refused on this site a few minutes ago`}, so it is not ticking again for ${cool} min. Run: surf handoff start "solve the captcha", send the returned link to the user, then run: surf handoff wait (nothing reloads), or save this for later.`);
  }
  const c = await captcha.clear(page, kind, { agent }).catch((e) => ({ ok: false, tried: false, why: oneLine(e) }));
  if (c.ok) {
    LAST_HINT.set(page, '');
    if (!c.navigated) return keep(page, `note: ${c.how}. Carry on.`);
    await fast.settleNav(page, pst(page), { cap: NAV_CAP }).catch(() => {});
    const now = await race(page.evaluate(() => [document.title, location.href]), 1500);
    return keep(page, `note: ${c.how}. The page is now: ${now ? `${now[0]} ${now[1]}` : page.url()}`);
  }
  const hint = HINT[r.kind](r.detail);
  if (!c.tried) return hint;
  const tail = /puzzle/.test(c.why) ? 'Run: surf handoff start "solve the captcha", send the returned link to the user, then run: surf handoff wait'
    : 'The site is rate limiting this network or account, so do not retry in a loop: each failed try makes the block last longer. Slow down, work on something else for about 10 min, then open the page again. If it must be now, run: surf handoff start "complete the check", send the returned link to the user, then run: surf handoff wait';
  return keep(page, `hint: ${r.kind === 'bot' ? 'bot check' : 'CAPTCHA'} detected (${r.detail}). surf ticked the box but ${c.why}. ${tail}`);
}
// A check that navigates the page makes the command read the page again (survive), and the second look finds no
// wall. Keep what the first look learned so the same command still reports it.
const KEPT = new WeakMap();
const keep = (page, text) => { KEPT.set(page, { text, run: liveRun.getStore() }); return text; };

// popup-closed lines nobody has been told about yet, for commands that do not go through act()
function popupLines(s) {
  const cut = Date.now() - 60000, out = [];
  for (const e of events) if (e.kind === 'popupclosed' && !e.shown && e.t > cut && mine(s, e)) { e.shown = true; out.push(backLine(s, e)); }
  return out;
}

// ---------------------------------------------------------------------------
// Read-only views for other modules (failure bundles, diagnostics). They never change what commands see.
// ---------------------------------------------------------------------------
// The page's hook state: { console, net, pending, inflight, navCount, docLoads, navPending, ... }. Hooks the page if new.
const getPageState = (page) => (page ? pst(page) : null);

// The last n console errors and failed or 4xx/5xx requests of a page, as copies.
// pull: also replay console messages the stealth driver did not stream (what "surf console" does).
async function getRecentErrors(page, n = 20, { pull = true } = {}) {
  if (!page || page.isClosed()) return { console: [], network: [] };
  const st = pst(page);
  if (pull) await pullConsole(page, st).catch(() => {});
  const bad = (r) => r.status === 'ERR' || (typeof r.status === 'number' && r.status >= 400);
  return {
    console: st.console.filter((e) => e.type === 'error' || e.type === 'pageerror').slice(-n).map((e) => ({ ...e })),
    network: st.net.filter(bad).slice(-n).map(({ m, url, type, status, ms, err, t }) => ({ m, url, type, status, ms, err, t })),
  };
}

export {
  // optional module hooks
  fastReady, netReady, navLost,
  // constants and small helpers
  REF, NAV_CAP, RING, DL_DIR, sleep, race, until, timeout, sec, oneLine, URL_MAX, shortUrl, clip, normalizeUrl,
  // per-page state and events
  PAGES, TITLES, CONTEXTS, events, push, note, mine, takeEvents, eventLines, safeName, uniquePath, pullConsole,
  hookPage, hookContext, OPENER, QUIET_CLOSE, WATCHED, watchPopup, backLine, pst, tabNo,
  // targets and errors
  liveRun, live, target, explain, fail,
  // settling
  QUIET, settle, PENDING, defer, settled, survive, usable, READY, SPLASH, LATE, snapOf, act, brief,
  // walls and hints
  BLOCKERS, HINT, LAST_HINT, hintFor, wallHint, KEPT, keep, popupLines,
  // read-only views
  getPageState, getRecentErrors,
};
