// The fast action path.
//
// Idea: Playwright's click() and fill() spend their time on things an agent does not need on every call:
// a stability check over two animation frames (~30ms), scrollIntoViewIfNeeded, a hit-target retry loop,
// an Input epilogue, element handles that must be created and disposed (3 round trips) and then
// settle(), which always waits >= 50ms for the DOM to be quiet. agent-browser skips all of it.
//
// Here the whole decision is made in ONE page.evaluate (resolve ref or plain CSS, scroll into view if
// needed, hit-test the centre, check the element is enabled and not animating). If any check fails the
// caller falls back to the old Playwright path unchanged, so every existing error message and
// recovery (overlay retry, force click, js click) still works.
// Input then goes over a CDP session of our own: mouseMoved/mousePressed/mouseReleased are sent
// pipelined (CDP keeps order per session), fill is focus+select in page then Input.insertText.
//
// What replaces the 50ms settle:
//  * every action ends with ONE barrier evaluate. Renderer-side signals (Page.frameScheduledNavigation,
//    Page.frameRequestedNavigation, Page.navigatedWithinDocument) travel on the same pipe as the
//    evaluate result, so anything the click started synchronously is already counted when it returns.
//  * Target.targetCreated (browser session) is counted the same way: a popup is known to exist even
//    though Playwright's 'page' event is still ~20ms away.
//  * clicks with no navigation announced then wait one animation frame and a setTimeout(0), so timers and rAF
//    callbacks the click scheduled have started (a navigation, a popup, a fetch). A fetch the click started is
//    awaited before the reply: its response may navigate. A navigation is awaited to its commit and DOMContentLoaded.
//  * the rest (the DOM going quiet for 20ms, a new document's quiet window, fill's autocomplete fetch) runs after the
//    reply as the page's pending settle. commands.js makes the next command on that page wait for it.
//  * snap (and any read command) should call quiet() first: it is one evaluate and returns at once if
//    nothing mutated in the last 40ms, so a snapshot never shows a half-rendered result.

import { isoEval } from './iso.js';

const K = Symbol.for('surf.q');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const race = (p, ms) => { let t; return Promise.race([Promise.resolve(p).catch(() => undefined), new Promise((r) => { t = setTimeout(r, ms); })]).finally(() => clearTimeout(t)); };

// ---- in page ---------------------------------------------------------------------------------

// Resolve + checks. mode 'click', 'check', 'uncheck' or 'fill'. Returns { fb } to fall back or { x, y, n0, ... } to go.
const PRE = ([id, sel, mode, text]) => {
  const K = Symbol.for('surf.q');
  let q = window[K];
  if (!q) { q = window[K] = { n: 0, t: 0 }; new MutationObserver(() => { q.n++; q.t = performance.now(); }).observe(document, { subtree: true, childList: true, attributes: true, characterData: true }); }
  let e;
  if (id) { const S = window[Symbol.for('surf.state')]; e = S && S.refs.get(id); }
  else { try { e = document.querySelector(sel); } catch { return { fb: 'selector' }; } }
  if (!e || !e.isConnected) return { fb: 'gone' };
  if (e.ownerDocument !== document) return { fb: 'frame' };
  if (e.disabled || e.closest('fieldset:disabled') || e.getAttribute('aria-disabled') === 'true') return { fb: 'disabled' };
  if (mode === 'check' || mode === 'uncheck') {
    // Only a real checkbox or radio; styled ones and role=checkbox go the Playwright way. Unchecking a radio is its error.
    if (e.tagName !== 'INPUT' || !/^(checkbox|radio)$/.test(e.type) || (e.type === 'radio' && mode === 'uncheck')) return { fb: 'kind' };
    if (e.checked === (mode === 'check')) return { noop: true };
  }
  const cs = getComputedStyle(e);
  if (cs.visibility === 'hidden' || cs.display === 'none') return { fb: 'hidden' };
  let r = e.getBoundingClientRect();
  if (r.width === 0 && r.height === 0) return { fb: 'hidden' };
  if (mode === 'fill') {
    if (e.isContentEditable) {
      const host = e.closest('[contenteditable]:not([contenteditable="false"])') || e;
      host.focus();
      const sel = getSelection(), range = document.createRange();
      range.selectNodeContents(host);
      sel.removeAllRanges();
      sel.addRange(range);
      return { ok: true, ce: true, n0: q.n, t0: performance.now() };
    }
    const type = (e.type || '').toLowerCase();
    const okType = e.tagName === 'TEXTAREA' || (e.tagName === 'INPUT' && ['', 'text', 'search', 'url', 'tel', 'password', 'email', 'number'].includes(type));
    if (!okType || e.readOnly) return { fb: 'kind' };
    if (!text || (e.tagName === 'INPUT' && /[\r\n]/.test(text)) || (type === 'number' && !/^[-+0-9.eE]*$/.test(text))) return { fb: 'text' };
    e.focus();
    if (document.activeElement !== e) return { fb: 'focus' };
    e.select();
    return { ok: true, n0: q.n, t0: performance.now() };
  }
  // Running animations/transitions on the element or an ancestor mean it may be moving: let Playwright wait for it.
  if (e.getAnimations) for (let n = e, i = 0; n && i < 8; n = n.parentElement, i++) if (n.getAnimations().some((a) => a.playState === 'running')) return { fb: 'animating' };
  if (r.top < 0 || r.left < 0 || r.bottom > innerHeight || r.right > innerWidth) { e.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' }); r = e.getBoundingClientRect(); }
  const x = Math.min(Math.max(r.left + r.width / 2, 1), innerWidth - 1), y = Math.min(Math.max(r.top + r.height / 2, 1), innerHeight - 1);
  let t = document.elementFromPoint(x, y);
  while (t && t.shadowRoot && t.shadowRoot.elementFromPoint) { const u = t.shadowRoot.elementFromPoint(x, y); if (!u || u === t) break; t = u; }
  if (!t || (t !== e && !e.contains(t) && !t.contains(e))) return { fb: 'covered' };
  return { x, y, w: r.width, h: r.height, n0: q.n, t0: performance.now(), download: !!e.closest('a[download]'), len: document.body ? document.body.textContent.length : 0 };
};

// After the action: when asked, wait until the DOM has been still for `quiet` ms, counted from the later of the last
// mutation and `since` (the action's own time in the page), so time the reply already spent counts. Returns whether the DOM moved.
// frame: first let one animation frame (or 16ms, rAF stalls in a background tab) and a setTimeout(0) pass, so
// follow-ups the action scheduled (a timer that navigates, a window.open in rAF) have started before we report.
const POST = async ([n0, quiet, cap, wait, frame, since = 0]) => {
  const q = window[Symbol.for('surf.q')];
  if (frame) { await new Promise((r) => { requestAnimationFrame(r); setTimeout(r, 16); }); await new Promise((r) => setTimeout(r, 0)); }
  if (!q) return { moved: true };
  if (wait) {
    const t0 = performance.now();
    if (since < 0) since = t0; // -1: the window starts now
    for (let left; (left = quiet - (performance.now() - Math.max(q.t, since))) > 0 && performance.now() - t0 < cap;) await new Promise((r) => setTimeout(r, left + 1));
  }
  return { moved: q.n !== n0 };
};

// Cheap read barrier: resolves at once when the DOM has been still for `still` ms.
const QUIET = async ([still, cap]) => {
  const q = window[Symbol.for('surf.q')];
  if (!q) return true;
  const t0 = performance.now();
  while (performance.now() - q.t < still && performance.now() - t0 < cap) await new Promise((r) => setTimeout(r, still - (performance.now() - q.t) + 1));
  return true;
};

// ---- per page / per browser state ------------------------------------------------------------

const PAGE = new WeakMap();   // page -> Promise<{ c, sig }>
const LAST = new WeakMap();   // page -> { url, at, docs, n0 } of the last action that went through begin()
const BROWSER = new WeakMap(); // browser -> Promise<{ n }>

export function hook(page) {
  let p = PAGE.get(page);
  if (p) return p;
  p = (async () => {
    const st = { c: await page.context().newCDPSession(page), sig: 0, dcl: 0 };
    st.c.on('Page.frameScheduledNavigation', (e) => { if (e.delay < 0.5) st.sig++; });
    st.c.on('Page.frameRequestedNavigation', () => { st.sig++; });
    st.c.on('Page.navigatedWithinDocument', () => { st.sig++; });
    st.c.on('Page.domContentEventFired', () => { st.dcl++; }); // main frame only: a new document is past parsing
    await st.c.send('Page.enable');
    return st;
  })();
  PAGE.set(page, p);
  p.catch(() => PAGE.delete(page));
  return p;
}

// A session that died (renderer crash): the next hook() makes a new one.
export function forget(page) { PAGE.delete(page); }

export function watchTargets(browser) {
  let p = BROWSER.get(browser);
  if (p) return p;
  p = (async () => {
    const st = { n: 0 };
    const b = await browser.newBrowserCDPSession();
    let armed = false;
    b.on('Target.targetCreated', (e) => { if (armed && e.targetInfo.type === 'page') st.n++; });
    await b.send('Target.setDiscoverTargets', { discover: true });
    await sleep(0);
    armed = true;
    return st;
  })();
  BROWSER.set(browser, p);
  p.catch(() => BROWSER.delete(browser));
  return p;
}

// Everything the caller must remember about "before the action".
export async function begin(page, nav) {
  const [h, tg] = await Promise.all([hook(page), watchTargets(page.context().browser())]);
  // The "before" of this action, for wait --change: a change the action caused before the wait started still counts.
  LAST.set(page, { url: page.url(), at: Date.now(), docs: nav ? nav.docLoads : undefined, n0: undefined });
  return { h, tg, sig: h.sig, dcl: h.dcl, targets: tg.n, pre: new Set(nav ? nav.inflight : []) };
}

// ---- careful input ---------------------------------------------------------------------------
//
// reCAPTCHA, hCaptcha and Turnstile score a visit by what the pointer and keyboard did on the page. The fast path
// is honest about being a machine: the pointer appears on the target and presses in the same millisecond, and text
// arrives with no key events. Measured 2026-11-12 on Indeed: four applications went through, then every submit got
// an "I'm not a robot" box that opened a picture puzzle, while the same profile scored 0.9 on a reCAPTCHA v3 page.
// So on a page that loads one of those scripts, input takes the slow road: the pointer travels to the target along
// a curve, rests, presses and holds; short text is typed key by key. Costs 150 to 400 ms per action, only there.
// SURF_INPUT=fast turns it off, SURF_INPUT=careful turns it on everywhere.
const rnd = (a, b) => a + Math.random() * (b - a);
const CAREFUL = new WeakMap(); // page -> { url, on, t }
const POINTER = new WeakMap(); // page -> { x, y } where the pointer was left
const SCORED = `!!document.querySelector('script[src*="recaptcha"],script[src*="hcaptcha.com"],script[src*="challenges.cloudflare.com"],iframe[src*="recaptcha"],iframe[src*="hcaptcha.com"],.grecaptcha-badge')`;
export async function careful(page) {
  const mode = process.env.SURF_INPUT;
  if (mode === 'fast') return false;
  if (mode === 'careful') return true;
  const url = page.url(), c = CAREFUL.get(page);
  if (c && c.url === url && (c.on || Date.now() - c.t < 3000)) return c.on;
  const on = !!(await race(isoEval(page, SCORED), 400));
  CAREFUL.set(page, { url, on, t: Date.now() });
  return on;
}
// Pointer travel from where it was to (x, y): an eased curve with a sideways bow, 8 to 16 real mouse events.
async function travel(page, c, x, y) {
  const from = POINTER.get(page) || { x: rnd(200, 900), y: rnd(150, 600) };
  const dist = Math.hypot(x - from.x, y - from.y);
  const steps = Math.round(Math.min(16, Math.max(8, dist / 45)));
  const bow = rnd(-0.12, 0.12) * dist, nx = -(y - from.y) / (dist || 1), ny = (x - from.x) / (dist || 1);
  for (let i = 1; i <= steps; i++) {
    const t = i / steps, e = t * t * (3 - 2 * t), k = Math.sin(Math.PI * t) * bow;
    await c.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: from.x + (x - from.x) * e + nx * k, y: from.y + (y - from.y) * e + ny * k });
    await sleep(rnd(6, 16));
  }
  POINTER.set(page, { x, y });
}

// ---- actions -------------------------------------------------------------------------------

const isRef = /^@?(f\d+)?e\d+$/;
// Only plain refs and plain CSS take the fast path. Anything with a Playwright engine goes the old way.
const fastTarget = (t) => {
  if (!t) return null;
  if (isRef.test(t)) return /^@?f/.test(t) ? null : [t.replace(/^@/, ''), null];
  if (/^(text|role|xpath|css|id|data-testid|internal|nth|label|placeholder|alt|title)[:=]|^\/\/|>>|:has-text|:text|:visible|:nth-match|:right-of|:left-of|:above|:below|:near|:light|:is\(/i.test(t)) return null;
  return [null, t];
};

// kind: 'left' | 'right' | 'double' | 'hover' | 'check' | 'uncheck'. Returns { fb } (nothing was done, use the old
// path) or { done: true, ctx, n0, ... }. check/uncheck on a box already in that state does nothing ({ done, noop }).
export async function click(page, t, nav, kind = 'left') {
  const tgt = fastTarget(t);
  if (!tgt) return { fb: 'engine' };
  const ctx = await begin(page, nav);
  const box = kind === 'check' || kind === 'uncheck';
  const r = await page.evaluate(PRE, [tgt[0], tgt[1], box ? kind : 'click']);
  if (r.fb) return r;
  if (r.noop) return { done: true, noop: true };
  const last = LAST.get(page);
  if (last) { last.n0 = r.n0; last.len = r.len; }
  const c = ctx.h.c;
  let { x, y } = r;
  const slow = await careful(page);
  if (slow) { // not the dead centre, and the pointer has to get there
    x += rnd(-0.2, 0.2) * Math.min(r.w, 60); y += rnd(-0.2, 0.2) * Math.min(r.h, 30);
    await travel(page, c, x, y);
    await sleep(rnd(50, 140));
  }
  const ev = (type, button, buttons, clickCount) => c.send('Input.dispatchMouseEvent', { type, x, y, button, buttons, clickCount });
  if (slow && (kind === 'left' || box)) { // press, hold, release: a pipelined pair lands in the same millisecond
    await ev('mousePressed', 'left', 1, 1);
    await sleep(rnd(45, 110));
    await ev('mouseReleased', 'left', 0, 1);
    if (box && await page.evaluate(STATE_OF, [tgt[0], tgt[1]]).catch(() => null) !== (kind === 'check')) return { done: true, ctx, n0: r.n0, t0: r.t0, wait: true, unchanged: true };
    return { done: true, ctx, n0: r.n0, t0: r.t0, download: kind === 'left' && r.download, wait: true };
  }
  const seq = [c.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y })];
  if (kind === 'right') seq.push(ev('mousePressed', 'right', 2, 1), ev('mouseReleased', 'right', 0, 1));
  else if (kind !== 'hover') seq.push(ev('mousePressed', 'left', 1, 1), ev('mouseReleased', 'left', 0, 1));
  if (kind === 'double') seq.push(ev('mousePressed', 'left', 1, 2), ev('mouseReleased', 'left', 0, 2));
  await Promise.all(seq); // pipelined: CDP keeps order per session
  // A click that did not toggle the box (the page cancelled it) is an error, as with Playwright's check().
  if (box && await page.evaluate(STATE_OF, [tgt[0], tgt[1]]).catch(() => null) !== (kind === 'check')) return { done: true, ctx, n0: r.n0, t0: r.t0, wait: true, unchanged: true };
  return { done: true, ctx, n0: r.n0, t0: r.t0, download: kind === 'left' && r.download, wait: true };
}
const STATE_OF = ([id, sel]) => {
  const e = id ? window[Symbol.for('surf.state')]?.refs.get(id) : document.querySelector(sel);
  return e ? e.checked : null;
};

export async function fill(page, t, text, nav) {
  const tgt = fastTarget(t);
  if (!tgt) return { fb: 'engine' };
  const ctx = await begin(page, nav);
  const r = await page.evaluate(PRE, [tgt[0], tgt[1], 'fill', text]);
  if (r.fb) return r;
  if (r.ce) {
    const c = ctx.h.c;
    const lines = text.split('\n');
    if (!lines[0]) await page.keyboard.press('Delete');
    for (let i = 0; i < lines.length; i++) {
      if (i) await page.keyboard.press('Shift+Enter');
      if (lines[i]) await c.send('Input.insertText', { text: lines[i] });
    }
    return { done: true, ctx, n0: r.n0, t0: r.t0, wait: false };
  }
  // Short text on a scored page is typed, key by key. Long text goes in at once, as a paste would.
  if (text.length <= 120 && await careful(page)) {
    await sleep(rnd(60, 160));
    for (const ch of text) { await page.keyboard.type(ch); await sleep(rnd(22, 75)); }
  } else await ctx.h.c.send('Input.insertText', { text });
  return { done: true, ctx, n0: r.n0, t0: r.t0, wait: false };
}

// For actions that still go through Playwright (press, type, select): install the observer and take the "before"
// marks so finish() can replace the fixed 50ms settle. `wait` = give the page its quiet window afterwards.
export async function arm(page, nav, wait = true) {
  const ctx = await begin(page, nav);
  const n0 = await race(page.evaluate(() => {
    const K = Symbol.for('surf.q');
    if (!window[K]) { const q = window[K] = { n: 0, t: 0 }; new MutationObserver(() => { q.n++; q.t = performance.now(); }).observe(document, { subtree: true, childList: true, attributes: true, characterData: true }); }
    return [window[K].n, performance.now(), document.body ? document.body.textContent.length : 0];
  }), 2000);
  const last = LAST.get(page);
  if (last && n0) { last.n0 = n0[0]; last.len = n0[2]; }
  return { ctx, n0: n0 ? n0[0] : 0, t0: n0 ? n0[1] : 0, wait };
}

// In page, after a navigation committed: wait for the document to leave 'loading' (DOMContentLoaded), then for the DOM to
// be still for `quiet` ms. Replaces waitForFunction (rAF polling, up to 16ms late) + a fixed 40ms quiet window.
const NAV_READY = ([quiet, cap]) => new Promise((res) => {
  const end = performance.now() + cap;
  const win = () => {
    const q = window[Symbol.for('surf.q')];
    let n = q ? q.n : 0;
    const tick = () => { if (!q || q.n === n || performance.now() > end) res(true); else { n = q.n; setTimeout(tick, quiet); } };
    setTimeout(tick, quiet);
  };
  if (document.readyState !== 'loading') win(); else document.addEventListener('DOMContentLoaded', win, { once: true });
  setTimeout(res, cap);
});

// Event driven version of the navigation branch of settle(): used for fast actions, and a drop-in for settle() itself.
export async function settleNav(page, nav, { cap = 10000, quiet = 20 } = {}) {
  for (let i = 0; i < 4; i++) {
    const m = nav.navCount;
    const end = Date.now() + cap;
    while (nav.navPending > 0 && Date.now() < end) await sleep(4);
    // Make sure the page has an observer: a fresh document has none yet.
    const r = await race(page.evaluate(([qt, c]) => {
      const K = Symbol.for('surf.q');
      if (!window[K]) { const q = window[K] = { n: 0, t: 0 }; new MutationObserver(() => { q.n++; q.t = performance.now(); }).observe(document, { subtree: true, childList: true, attributes: true, characterData: true }); }
      return true;
    }, [quiet, cap]), 2000);
    const r2 = r === undefined ? undefined : await race(page.evaluate(NAV_READY, [quiet, 300]), cap);
    if (r2 !== undefined && nav.navCount === m && nav.navPending === 0) return;
  }
}

// After a fast action: the barrier, then whatever the action set in motion.
// `nav` is the page's hook state from commands.js (navCount, navPending, docLoads, inflight).
// Returns { popup, rest }. popup = a new tab target exists (the caller waits for Playwright's 'page' event).
// The reply waits only for what it reports: a navigation's commit and DOMContentLoaded, and for clicks a fetch/XHR
// the action started (it may end in a redirect). `rest` is the remaining settle (DOM quiet windows, a new page going
// still, fill's autocomplete fetch); commands.js makes the next command on this page wait for it, so a snap never
// sees a half-rendered result, and the agent gets its answer one settle earlier.
// look: source of a function run in the page right after the barrier (commands.js passes its wall check), returned
// as `look` when no navigation followed, so the reply needs no extra round trip for it.
export async function finish(page, nav, marks, a, { quiet = 20, cap = 250, skip = () => false, look = null } = {}) {
  const mark = marks.navCount, docs = marks.docLoads;
  const barrier = (frame) => race(look ? page.evaluate(`(${POST})(${JSON.stringify([a.n0, quiet, cap, false, frame])}).then((r) => (r.look = (${look})(), r))`) : page.evaluate(POST, [a.n0, quiet, cap, false, frame]), 600);
  let r = await barrier(false);
  const last = LAST.get(page);
  if (last && a.n0 !== undefined) last.n0 = a.n0;
  // No navigation announced yet: give timers and rAF the action scheduled one frame to start theirs.
  if (a.wait && r !== undefined && a.ctx.h.sig === a.ctx.sig) r = await barrier(true);
  const popup = a.ctx.tg.n !== a.ctx.targets;
  const committed = async () => {
    // The renderer announced a navigation. Playwright's request/response events lag it, and a response arriving
    // clears navPending before the commit, which would let a settle return on the old URL. Wait for the commit
    // (framenavigated), or for the signal to turn out to be a download / same-URL no-op.
    const end = Date.now() + 1000;
    let idle = 0; // the request finished but nothing committed: a download or a 204
    while (nav.navCount === mark && !skip() && Date.now() < end) {
      if (nav.docLoads !== docs && nav.navPending === 0) { idle ||= Date.now(); if (Date.now() - idle > 150) break; } else idle = 0;
      await sleep(5);
    }
  };
  if (a.ctx.h.sig !== a.ctx.sig) await committed();
  const navigating = () => nav.navCount !== mark || nav.navPending > 0;
  const mine = () => [...nav.inflight].some((q) => !a.ctx.pre.has(q));
  // fetch/XHR a click started: wait for it here, the response may navigate or open the next step.
  if (a.wait && r !== undefined && !navigating() && mine()) {
    const end = Date.now() + 1500;
    while (mine() && !navigating() && Date.now() < end) await sleep(5);
    if (a.ctx.h.sig !== a.ctx.sig) await committed();
  }
  let rest;
  if (r === undefined || navigating()) {
    await navCommit(page, nav, mark, () => a.ctx.h.dcl !== a.ctx.dcl);
    rest = settleNav(page, nav);
  } else rest = (async () => {
    if (a.wait) await race(page.evaluate(POST, [a.n0, quiet, cap, true, false, a.t0]), cap + 600);
    if (mine()) { // fill's autocomplete, or a fetch fired from a timer
      const end = Date.now() + 1500;
      while (mine() && !navigating() && Date.now() < end) await sleep(5);
      if (navigating()) return settleNav(page, nav);
      await race(page.evaluate(POST, [a.n0, quiet, cap, true, false, -1]), cap + 600);
    }
    if (navigating()) await settleNav(page, nav);
  })();
  const still = r !== undefined && nav.navCount === mark && !navigating();
  // moved: the DOM changed before the reply (undefined when the barrier did not answer, e.g. mid-navigation).
  return { popup, rest: rest.catch(() => {}), look: still && look ? r.look : undefined, moved: r === undefined ? undefined : !!r.moved, navigated: !still };
}

// A navigation is under way: wait for it to commit and for the new document to leave 'loading'. What the reply
// needs (the final URL, a title, a first look for walls); the quiet window after it is settleNav, run deferred.
// dcl(): DOMContentLoaded fired since the action (CDP event, no evaluate that has to wait for the new context).
export async function navCommit(page, nav, mark, dcl = () => false, cap = 10000) {
  const end = Date.now() + cap;
  while (nav.navPending > 0 && nav.navCount === mark && Date.now() < end) await sleep(4);
  while (nav.navPending > 0 && Date.now() < end) await sleep(4);
  if (dcl() && nav.navCount !== mark && nav.navPending === 0) return;
  for (let i = 0; i < 3 && Date.now() < end; i++) {
    const m = nav.navCount;
    let over = false;
    const ev = race(page.evaluate(() => document.readyState !== 'loading' || new Promise((r) => document.addEventListener('DOMContentLoaded', () => r(true), { once: true }))), Math.max(1, end - Date.now()));
    const seen = (async () => { while (!over && !dcl() && Date.now() < end) await sleep(3); return dcl() || undefined; })();
    const ok = await Promise.race([ev, seen]).finally(() => { over = true; });
    if (ok !== undefined && nav.navCount === m && nav.navPending === 0) return;
    while (nav.navPending > 0 && Date.now() < end) await sleep(4);
  }
}

// The deferred part of a settle without an action: one quiet window (scroll, after the reply).
export function quietAfter(page, quiet = 20, cap = 250) {
  return race(page.evaluate(POST, [0, quiet, cap, true, false]), cap + 600);
}

// Before a read (snap, text, find ...): do not return a half-rendered DOM.
export async function quiet(page, still = 40, cap = 400) {
  await race(page.evaluate(QUIET, [still, cap]), cap + 500);
}

// ---- wait --change ---------------------------------------------------------------------------
//
// A cheap fingerprint of the page: url, length of the body text, the mutation counter and how many controls there are.
// One evaluate, no layout (textContent, not innerText), so it can be polled every 50ms on a large page.
const FP = () => {
  const K = Symbol.for('surf.q');
  if (!window[K]) { const q = window[K] = { n: 0, t: 0 }; new MutationObserver(() => { q.n++; q.t = performance.now(); }).observe(document, { subtree: true, childList: true, attributes: true, characterData: true }); }
  const b = document.body;
  return {
    url: location.href,
    len: b ? b.textContent.length : 0,
    n: window[K].n,
    t: performance.now() - window[K].t,
    ia: b ? b.querySelectorAll('a[href],button,input:not([type=hidden]),select,textarea,[role=button],[role=link],[role=tab],[role=menuitem],[role=checkbox],[contenteditable=""],[contenteditable=true]').length : 0,
  };
};

export async function fingerprint(page) { return race(page.evaluate(FP), 1500); }

// The last action's "before" on this page, if it is recent and nothing slower ran since. Used once.
export function lastAction(page, sinceMs = 30000) {
  const l = LAST.get(page);
  if (!l || Date.now() - l.at > sinceMs) return null;
  return l;
}

const shortU = (u) => { try { const x = new URL(u); return (x.host + x.pathname + x.search).replace(/\/$/, '') || u; } catch { return u; } };
const signed = (n) => (n > 0 ? '+' + n : String(n));

// Wait until the page actually changes: the url, a new document, or the DOM moving materially (text length or the
// number of controls changes, or a burst of mutations). Then let it settle (DOM quiet, the requests it started) and say
// what changed. nav: the page's hook state (navCount, docLoads, navPending, inflight). Throws on timeout.
// opts: timeout (ms), fresh (ignore the last action's baseline), quiet (ms of DOM silence to call it settled).
export async function waitChange(page, nav, { timeout = 15000, fresh = false, quiet = 150, burst = 25 } = {}) {
  const end = Date.now() + timeout;
  const docs0 = nav ? nav.docLoads : 0, navs0 = nav ? nav.navCount : 0;
  let last = fresh ? null : lastAction(page);
  // A slower action (the Playwright path) ran after the one we know about: its "before" is not ours.
  if (last && nav && nav.lastActAt && nav.lastActAt > last.at + 50) last = null;
  LAST.delete(page); // one wait per action; the next one starts from now
  // Requests hanging before the wait (long polls, beacons) are not what brings the change.
  const hanging = new Set(nav ? nav.inflight : []);
  const settleAfter = async () => {
    // Requests started since are likely the rest of the change (a list that renders in two steps): up to 3s.
    const busy = () => nav && [...nav.inflight].some((q) => !hanging.has(q));
    for (const stop = Math.min(end, Date.now() + 3000); busy() && Date.now() < stop;) await sleep(25);
    if (nav && (nav.navPending > 0 || nav.navCount !== navs0)) await settleNav(page, nav, { cap: Math.max(1000, end - Date.now()) }).catch(() => {});
    await race(page.evaluate(QUIET, [quiet, 2000]), 2600);
  };
  const navLine = async () => { await settleAfter(); return `changed: url -> ${shortU(page.url())}`; };

  // 1. Something the last action did may have landed already (a navigation, a re-render after its fetch).
  if (last) {
    if (page.url() !== last.url) return navLine();
    if (last.docs !== undefined && nav && nav.docLoads !== last.docs) { await settleAfter(); return `changed: new document (${shortU(page.url())})`; }
  }
  let base = await fingerprint(page);
  if (base === undefined) { // mid-navigation: the context is being replaced
    if (nav) await settleNav(page, nav, { cap: Math.max(1000, end - Date.now()) }).catch(() => {});
    return navLine();
  }
  if (last && last.n0 !== undefined && base.n >= last.n0 && (base.n - last.n0 >= burst || (base.n !== last.n0 && last.len !== undefined && base.len !== last.len))) {
    await settleAfter();
    const now = (await fingerprint(page)) || base;
    const bits = [`+${now.n - last.n0} mutations`];
    if (last.len !== undefined && now.len !== last.len) bits.push(`text ${signed(now.len - last.len)} chars`);
    return `changed: dom (${bits.join(', ')} since the last action)`;
  }

  // 2. Poll the fingerprint until it moves.
  for (;;) {
    if (page.isClosed()) throw new Error('the tab closed while waiting for a change');
    if (nav && (nav.docLoads !== docs0 || nav.navCount !== navs0) && page.url() !== base.url) return navLine();
    const fp = await fingerprint(page);
    if (fp === undefined) { // context destroyed: a navigation is under way
      if (nav) await settleNav(page, nav, { cap: Math.max(1000, end - Date.now()) }).catch(() => {});
      if (page.url() !== base.url) return navLine();
      base = (await fingerprint(page)) || base;
      if (nav && nav.docLoads !== docs0) { await settleAfter(); return `changed: new document (${shortU(page.url())})`; }
    } else {
      if (fp.url !== base.url) return navLine();
      if (fp.n < base.n) { await settleAfter(); return `changed: new document (${shortU(page.url())})`; } // counter restarted
      const material = fp.n !== base.n && (fp.len !== base.len || fp.ia !== base.ia || fp.n - base.n >= burst);
      if (material) {
        await settleAfter();
        const now = (await fingerprint(page)) || fp;
        if (now.url !== base.url) return `changed: url -> ${shortU(now.url)}`;
        const bits = [`+${now.n - base.n} mutations`];
        if (now.len !== base.len) bits.push(`text ${signed(now.len - base.len)} chars`);
        if (now.ia !== base.ia) bits.push(`${signed(now.ia - base.ia)} controls`);
        return `changed: dom (${bits.join(', ')})`;
      }
    }
    if (Date.now() >= end) break;
    await sleep(50);
  }
  const pend = nav ? nav.inflight.size : 0;
  throw new Error(`no change after ${Math.round(timeout / 100) / 10}s: url, text and controls stayed the same${pend ? ` (${pend} request${pend === 1 ? '' : 's'} still in flight)` : ''}. Check with "surf snap", or wait for something specific: surf wait --text "..." or surf wait <selector>.`);
}

export const _internals = { PRE, POST, QUIET, fastTarget, NAV_READY, FP };
