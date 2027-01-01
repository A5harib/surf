// A person in the loop, and the browser itself: show, hide, handoff, fedcm, status, stop.
// done is handled by src/daemon.js before a command reaches the dispatcher.
import * as fedcm from '../fedcm.js';
import * as captcha from '../captcha.js';
import * as liveview from '../liveview.js';
import * as remoteView from '../remote/view.js';
import { connectorFor } from '../remote/config.js';
import { isoEval } from '../iso.js';
import { HOME, PROFILE } from '../paths.js';
import { REF, sleep, race, tabNo, hookContext, target, act, BLOCKERS, LAST_HINT } from './shared.js';

export const commands = {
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

  // Open the same profile in a normal visible window, so a person can sign in.
  // Uses plain Chrome with no debugging port when the session can (Google refuses sign-in while CDP is attached).
  // A URL opens in that window too, also when it is already open. --home (the Surf desktop and taskbar icon) opens
  // the home page: your devices and the sites each is signed in to.
  async show(s, args = [], f = {}) {
    const extra = [...args.filter((a) => /^https?:\/\//i.test(a)), ...(f.home && globalThis.__surfSetupUrl ? [globalThis.__surfSetupUrl] : [])];
    if (s.mode === 'person' && extra.length) { await s.openForPerson(extra); return 'opened in the window already on screen'; }
    if (s.mode === 'person' || (s.headed && s.browser?.isConnected())) return 'already visible';
    if (typeof s.openForPerson === 'function') {
      // Nothing can read the jar once Chrome runs without a debugging port, so keep a copy for the way back.
      if (s.browser?.isConnected()) keepStart(s, (await race(s.context.cookies(), 1500)) || []);
      await s.openForPerson(extra);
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
    await cancelAllHandoffs();
    return 'stopped';
  },
};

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

// Active live handoffs keyed by agent id ('' for the default lane). Supports both blocking `surf handoff "msg"`
// and two-step `surf handoff start "msg"` -> agent sends link -> `surf handoff wait`.
const ACTIVE_HANDOFFS = new Map();
const FINISHED_HANDOFFS = new Map(); // agentKey -> { out, at } so `wait` still gets the result if user finished fast

function syncHandoffState(root) {
  if (!root) return;
  if (ACTIVE_HANDOFFS.size > 0) {
    let since = Infinity;
    for (const j of ACTIVE_HANDOFFS.values()) since = Math.min(since, j.since);
    root.handoff = { since };
  } else {
    root.handoff = null;
  }
}

async function cancelHandoffJob(key) {
  const job = ACTIVE_HANDOFFS.get(key);
  if (!job) return false;
  job.cancelled = true;
  await race(job.done, 3000);
  FINISHED_HANDOFFS.delete(key);
  return true;
}

async function cancelAllHandoffs() {
  await Promise.all([...ACTIVE_HANDOFFS.keys()].map((k) => cancelHandoffJob(k)));
}

// Start a live handoff and return its handle immediately (before the watch loop finishes).
// Local liveview ALWAYS starts so the user always has a fast, clickable localhost link in their desktop browser.
// When a paired remote connector is running (unless --local or --url-only), a remote takeover starts in parallel,
// so finishing from either the local browser or the phone ends the handoff cleanly.
async function startLiveHandoff(s, o) {
  const key = s.agent || '';
  const root = s.root || s;
  if (ACTIVE_HANDOFFS.has(key)) await cancelHandoffJob(key);
  FINISHED_HANDOFFS.delete(key);

  const page = await s.page();
  const explicit = !!(o.urlOk || o.textLow || o.goneSel);
  let kind = null;
  if (!explicit) {
    const b = await race(isoEval(page, `(${BLOCKERS})()`), 800);
    kind = b?.kind === 'captcha' && ['recaptcha', 'hcaptcha', 'turnstile'].includes(b.detail) ? b.detail : b?.kind === 'bot' && b.detail === 'cloudflare' ? 'turnstile' : null;
  }
  const auto = explicit || !!kind;
  const note = auto ? ' This tab closes by itself when you are done.' : ' Press Done when you are finished.';

  const remoteRun = !o.local && !o.urlOnly && connectorFor(HOME);
  const wantWindow = o.async ? !!o.open : (!o.urlOnly && !process.env.SURF_VIEWER);
  const viewer = liveview.viewerMode({ window: wantWindow, urlOnly: o.urlOnly || (o.async && !o.open) });
  const localView = await liveview.start({
    ctx: s.context,
    pages: () => s.pages(),
    first: page,
    msg: o.msg + '.' + note,
    home: HOME,
    auto,
    viewer,
    agent: s.agent || null,
    notify: !o.noNotify && !o.async,
  });
  let remoteViewObj = null, remoteUrl = null;
  if (remoteRun) {
    try {
      remoteViewObj = await remoteView.startTakeover({ page, msg: o.msg, agent: s.agent || null });
      if (o.async) remoteUrl = await remoteViewObj.waitUrl(3500);
    } catch {}
  }

  const job = {
    key,
    root,
    msg: o.msg,
    since: Date.now(),
    deadline: Date.now() + o.limit * 1000,
    limit: o.limit,
    get url() { return remoteViewObj?.siteUrl || remoteUrl || localView.url; },
    localUrl: localView.url,
    mode: remoteUrl ? 'remote' : localView.mode,
    remoteSite: remoteRun?.site || null,
    remoteId: remoteViewObj?.id || null,
    cancelled: false,
    done: null,
  };
  ACTIVE_HANDOFFS.set(key, job);
  syncHandoffState(root);

  job.done = (async () => {
    let reason = null, seenGone = false, nTabs = s.pages().length, passes = 0;
    try {
      for (;;) {
        if (job.cancelled) { reason = 'cancelled'; break; }
        if (!s.alive() || !s.context) { reason = 'browser closed'; break; }
        const pages = s.pages();
        if (pages.length !== nTabs) { // a popup (OAuth, a new tab): show it, and come back when it closes
          const nTabs0 = nTabs;
          nTabs = pages.length;
          const want = pages.length > nTabs0 || !pages.includes(localView.state.page) ? pages.at(-1) : null;
          if (want && want !== localView.state.page) {
            await localView.show(want).catch(() => {});
            await remoteViewObj?.show(want).catch(() => {});
          } else {
            await localView.tabs().catch(() => {});
            await remoteViewObj?.tabs().catch(() => {});
          }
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
        await localView.front?.();
        await remoteViewObj?.front?.();
        if (remoteViewObj?.done) { reason = remoteViewObj.doneReason || 'done: handed back'; break; }
        if (localView.done) { reason = 'done: the person pressed Done'; break; }
        if (localView.closed) { reason = 'done: window closed'; break; }
        if (Date.now() >= job.deadline) { reason = `timeout after ${Math.round(job.limit)}s`; break; }
        await sleep(250);
      }
    } finally {
      const bye = /^done/.test(reason || '') ? 'Thanks, surf has it from here.' : 'This step has ended.';
      await Promise.all([
        localView.close(bye, reason || 'error').catch(() => {}),
        remoteViewObj?.close(bye, reason || 'error').catch(() => {}),
      ]);
      if (ACTIVE_HANDOFFS.get(key) === job) ACTIVE_HANDOFFS.delete(key);
      syncHandoffState(root);
    }
    LAST_HINT.set(page, '');
    const cur = s.current && !s.current.isClosed() ? s.current : s.pages().at(-1);
    const out = [
      reason,
      cur ? `same tab, nothing was reloaded: tab ${tabNo(s, cur)} of ${s.pages().length} -> ${cur.url()}` : null,
      `liveview: ${localView.url} (${localView.mode}, closed)`,
      remoteViewObj ? `takeover: ${remoteViewObj.id} on the surf site (closed)` : null,
      localView.blocked ? `${liveview.BLOCKED_MSG} (${localView.blocked} request${localView.blocked > 1 ? 's' : ''} refused)` : null,
    ].filter(Boolean).join('\n');
    if (o.async && !job.cancelled) {
      FINISHED_HANDOFFS.set(key, { out, at: Date.now() });
      // Prune stale unread finished results so they never accumulate.
      for (const [k, v] of FINISHED_HANDOFFS) if (Date.now() - v.at > 5 * 60_000) FINISHED_HANDOFFS.delete(k);
    }
    return out;
  })();

  return job;
}

// handoff [message] [--url glob] [--text str] [--gone target] [--timeout seconds] [--url-only] [--local] [--no-notify]
// The live handoff: src/liveview.js shows the current tab, this loop watches for the end.
// With no --url, --text or --gone, a CAPTCHA that was on the page when the handoff began ends it by being passed.
async function handoffLive(s, o) {
  const job = await startLiveHandoff(s, o);
  if (o.async) {
    return [
      'handoff ready: give this link to the user, then run `surf handoff wait`',
      `url: ${job.url}`,
    ].join('\n');
  }
  return job.done;
}

async function handoffRun(s, args, f) {
  const key = s.agent || '';
  const sub = args[0];

  // Subcommands: `surf handoff url|status`, `surf handoff cancel|stop`, `surf handoff wait`, `surf handoff start [msg]`
  if ((sub === 'url' || sub === 'status') && args.length === 1) {
    const job = ACTIVE_HANDOFFS.get(key) || (!key && ACTIVE_HANDOFFS.size === 1 ? [...ACTIVE_HANDOFFS.values()][0] : null);
    if (!job) return 'no active handoff';
    return [
      `handoff active: ${job.msg}`,
      `url: ${job.url}`,
    ].join('\n');
  }
  if ((sub === 'cancel' || sub === 'stop') && args.length === 1) {
    const ok = await cancelHandoffJob(key) || (!key && ACTIVE_HANDOFFS.size === 1 && await cancelHandoffJob([...ACTIVE_HANDOFFS.keys()][0]));
    return ok ? 'handoff cancelled' : 'no active handoff';
  }
  if (sub === 'wait' && args.length === 1) {
    const fin = FINISHED_HANDOFFS.get(key);
    if (fin) { FINISHED_HANDOFFS.delete(key); return fin.out; }
    const job = ACTIVE_HANDOFFS.get(key);
    if (!job) throw new Error('no active handoff. Start one with: surf handoff start "what the user should do"');
    const val = (v) => (typeof v === 'string' && v ? v : null);
    if (val(f.timeout)) {
      let lim = Number(f.timeout);
      if (!(lim > 0)) throw new Error('--timeout is in seconds, for example --timeout 300');
      if (lim >= 10000) lim /= 1000;
      job.limit = lim;
      job.deadline = Date.now() + lim * 1000;
    }
    const out = await job.done;
    FINISHED_HANDOFFS.delete(key);
    return out;
  }

  const isStart = sub === 'start';
  const msgArgs = isStart ? args.slice(1) : args;

  const val = (v) => (typeof v === 'string' && v ? v : null);
  const wantUrl = val(f.url), wantText = val(f.text), wantGone = val(f.gone);
  let limit = val(f.timeout) ? Number(f.timeout) : 600;
  if (!(limit > 0)) throw new Error('--timeout is in seconds, for example --timeout 300');
  if (limit >= 10000) limit /= 1000; // someone passed milliseconds
  const urlOk = wantUrl ? globTest(wantUrl) : null;
  const textLow = wantText ? wantText.toLowerCase() : null;
  const doneBy = [wantUrl && `url ${wantUrl}`, wantText && `text "${wantText}"`, wantGone && `${wantGone} gone`].filter(Boolean);
  const msg = (msgArgs.join(' ') || 'finish this step') + (doneBy.length ? '. This window hides by itself when you are done.' : '. Close this window when you are done.');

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
  // `handoff start` (or --no-wait): always the live view, returns the clickable link immediately so an agent
  // can paste it in chat and then call `surf handoff wait`.
  // --url-only: live view without opening a local Chrome window.
  const asyncStart = isStart || !!f['no-wait'];
  const urlOnly = !!f['url-only'] && !f.window;
  if (asyncStart || urlOnly || (!wasHeaded && !f.window && process.env.SURF_HANDOFF !== 'window')) {
    return handoffLive(s, {
      msg: msgArgs.join(' ') || 'finish this step',
      urlOk, wantUrl, textLow, wantText, goneSel, wantGone, limit,
      urlOnly,
      async: asyncStart,
      open: !!f.open,
      local: !!f.local,
      noNotify: !!f['no-notify'] || f.notify === false,
    });
  }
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

// While a window handoff runs, s.handoff tells anything that wants to know that a person is busy.
// Live handoffs manage s.handoff via ACTIVE_HANDOFFS so concurrent and two-step (`start` + `wait`) handoffs work cleanly.
async function handoff(s, args, f) {
  const root = s.root || s;
  const sub = args[0];
  const isLiveSub = (sub === 'start' || sub === 'wait' || sub === 'url' || sub === 'status' || sub === 'cancel' || sub === 'stop');
  const isLive = isLiveSub || !!f['no-wait'] || (!!f['url-only'] && !f.window) || (!s.headed && !f.window && process.env.SURF_HANDOFF !== 'window');
  if (isLive) return handoffRun(s, args, f);
  root.handoff = { since: Date.now() };
  try { return await handoffRun(s, args, f); } finally { syncHandoffState(root); }
}

export { restorable, FORM_CAPTURE, FORM_APPLY, globTest, CSS_PATH, keepStart, keepStop, restoreKept, capture, reopen, swapMode, handoff, cancelAllHandoffs };
