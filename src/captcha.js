// Checkbox checks: Cloudflare Turnstile ("Verify you are human"), reCAPTCHA v2 and hCaptcha ("I'm not a robot").
//
// Measured on 2026-11-12 (Chrome 155, Windows, Pakistan IP): Cloudflare's check often passes with no click, and
// when it wants one, a single ordinary mouse click on the box is enough. It failed for surf because surf's own
// wall check asked the page's world for the token field (see src/iso.js), and because an early version of this
// file clicked while the widget still said "Verifying...". On a signed-in profile the reCAPTCHA v2 box also
// passes with one click. docs/research/captcha-fix.md has the measurements.
//
// What this does not do: picture puzzles, sliders, audio, solving services. If the box escalates to one of
// those, clear() says so and the caller prints the handoff hint as before.
// SURF_CAPTCHA=off turns the whole thing off.

import { isoEval } from './iso.js';

// The shared ledger (src/ledger.js) makes a wall one agent hits visible to every agent on the profile. It is
// optional: without it, the per-process COOL map below still keeps this daemon from re-ticking a refused box.
const optional = (f) => import(f).catch(() => ({}));
const ledger = await optional('./ledger.js');
const { emitEvent = () => {} } = ledger;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rnd = (a, b) => a + Math.random() * (b - a);
const race = (p, ms) => { let t; return Promise.race([Promise.resolve(p).catch(() => undefined), new Promise((r) => { t = setTimeout(r, ms); })]).finally(() => clearTimeout(t)); };

const FRAME = {
  turnstile: (u) => /challenges\.cloudflare\.com/.test(u),
  recaptcha: (u) => /\/recaptcha\/(api2|enterprise)\/anchor/.test(u) && !/size=invisible/.test(u),
  hcaptcha: (u) => /hcaptcha\.com/.test(u) && /frame=checkbox/.test(u),
};
// The picture puzzle each one can escalate to.
const PUZZLE = {
  recaptcha: (u) => /\/recaptcha\/(api2|enterprise)\/bframe/.test(u),
  hcaptcha: (u) => /hcaptcha\.com/.test(u) && /frame=challenge/.test(u),
};
const BOX_IN_FRAME = { recaptcha: '#recaptcha-anchor', hcaptcha: '#checkbox' };
const NAME = { turnstile: 'Cloudflare "Verify you are human"', recaptcha: 'reCAPTCHA "I\'m not a robot"', hcaptcha: 'hCaptcha "I am human"' };

// In page: has the widget produced its answer? Token fields are how the site itself reads the result.
// Runs in an isolated world: asking the page's own world for this field fails a Cloudflare challenge (src/iso.js).
const TOKEN = (kind) => {
  const sel = { turnstile: '[name="cf-turnstile-response"]', recaptcha: '[name="g-recaptcha-response"]', hcaptcha: '[name="h-captcha-response"]' }[kind];
  const tok = [...document.querySelectorAll(sel)].some((e) => (e.value || '').length > 20 && !e.closest('.grecaptcha-badge')); // the badge widget's token is not the box's
  return { tok, title: document.title || '', wall: /^(just a moment|attention required|checking your browser|one more step)/i.test(document.title || '') };
};

export const kindOf = (r) => {
  if (process.env.SURF_CAPTCHA === 'off' || !r) return null;
  if (r.kind === 'captcha' && FRAME[r.detail]) return r.detail;
  if (r.kind === 'bot' && r.detail === 'cloudflare') return 'turnstile';
  return null;
};

async function boxOf(frame) {
  try {
    const el = await frame.frameElement();
    const b = await el.boundingBox();
    return b && b.width >= 100 && b.height >= 40 ? { el, b } : null;
  } catch { return null; }
}

const frames = (page, test) => page.frames().filter((f) => { try { return test(f.url()); } catch { return false; } });

// A visible picture puzzle: its frame is on screen and large. reCAPTCHA parks a hidden one far above the page.
async function puzzleUp(page, kind) {
  if (!PUZZLE[kind]) return false;
  for (const f of frames(page, PUZZLE[kind])) {
    try {
      const el = await f.frameElement();
      const b = await el.boundingBox();
      if (b && b.height >= 200 && b.width >= 200 && b.y > -b.height && await el.isVisible()) return true;
    } catch {}
  }
  return false;
}

async function ticked(frame, kind) {
  if (!BOX_IN_FRAME[kind]) return false;
  return (await race(frame.locator(BOX_IN_FRAME[kind]).getAttribute('aria-checked'), 800)) === 'true';
}

// Is the Turnstile widget asking for a click right now? It spends its first seconds on "Verifying..." and
// often passes with no click at all. A click during that phase fails the check: measured 2026-11-12 on
// scrapingcourse.com/cloudflare-challenge, which passes untouched in 4 to 10 s and failed every time surf
// clicked at 3.7 s. The box sits in a closed shadow root, so the page cannot see it, but the frame's
// accessibility tree can: it lists a "Verify you are human" checkbox only once the widget wants the click.
// Returns true, false, or null when the tree could not be read.
async function asksClick(page, frame) {
  let cdp;
  try {
    cdp = await race(page.context().newCDPSession(frame), 1500);
    if (!cdp) return null;
    const r = await race(cdp.send('Accessibility.getFullAXTree'), 1500);
    if (!r?.nodes) return null;
    return r.nodes.some((n) => !n.ignored && n.role?.value === 'checkbox' && !n.properties?.some((q) => q.name === 'checked' && q.value?.value === 'true'));
  } catch { return null; } finally { cdp?.detach().catch(() => {}); }
}

// Move like a hand would (a short curve of real mouse events), then press and release.
async function tick(page, x, y) {
  const m = page.mouse;
  await m.move(x + rnd(-160, -60), y + rnd(50, 130), { steps: 4 });
  await sleep(rnd(40, 110));
  await m.move(x + rnd(-14, 14), y + rnd(-10, 10), { steps: Math.round(rnd(8, 14)) });
  await sleep(rnd(30, 90));
  await m.move(x, y, { steps: 3 });
  await sleep(rnd(70, 180));
  await m.down();
  await sleep(rnd(50, 120));
  await m.up();
}

// A host that refused a ticked box is cooling down: more clicks there only make its bot score worse.
// The ledger holds this for every agent on the profile (and across a restart); COOL is the fallback without it.
const COOL = new Map(); // host -> time of the refusal
const COOL_MS = 10 * 60 * 1000;
const HOLD_MS = 3 * 60 * 1000; // a wall surf could not tick goes to a person: siblings stay off it meanwhile
const hostOf = (page) => { try { const u = page.url(); return ledger.domainOf ? ledger.domainOf(u) : new URL(u).hostname.split('.').slice(-2).join('.'); } catch { return ''; } };
const agentFor = (page, agent) => agent ?? ledger.agentOfPage?.(page) ?? '';

// Why surf should not touch this page's wall now, or '' when it may. agent: who is asking (defaults to the page's owner).
// The agent working on the wall itself (a hold) is let through; everyone else is refused while it lasts.
export function coolingWhy(page, agent) {
  const d = hostOf(page);
  if (!d) return '';
  if (ledger.checkDomain) {
    const r = ledger.checkDomain(d, { kind: 'read', agent: agentFor(page, agent) });
    if (!r.ok) return r.reason;
  }
  const t = COOL.get(d);
  return t && Date.now() - t < COOL_MS ? `refused: ${d} cooling down ${Math.ceil((COOL_MS - (Date.now() - t)) / 60000)}m (surf's tick was refused there)` : '';
}
// Minutes left on the cooldown for this page's site, 0 when it may be ticked. Sync, as shared.js calls it.
export const cooling = (page, agent) => {
  const d = hostOf(page);
  if (!d) return 0;
  if (ledger.checkDomain) {
    const r = ledger.checkDomain(d, { kind: 'read', agent: agentFor(page, agent) });
    if (!r.ok) return Math.max(1, Math.ceil(r.retryInMs / 60000));
  }
  const t = COOL.get(d);
  return t && Date.now() - t < COOL_MS ? Math.ceil((COOL_MS - (Date.now() - t)) / 60000) : 0;
};

// Try to pass the check. Returns { ok: true, how } or { ok: false, why, tried }.
// `tried` says whether surf clicked anything, so the caller can word its hint.
// agent: who hit the wall (defaults to the page's owner). While this runs, that agent holds the domain in the
// ledger: its own commands go on, sibling agents asking about the same domain are refused at once, and agents on
// other domains never notice. A refusal turns the hold into a cooldown for everyone.
export async function clear(page, kind, { cap = 30000, wall = false, agent } = {}) {
  const t0 = Date.now(), left = () => cap - (Date.now() - t0);
  const domain = hostOf(page), who = agentFor(page, agent);
  let url = '';
  try { url = page.url(); } catch {}
  emitEvent('wall', { domain, agent: who, kind, url, wall });
  ledger.holdWall?.(domain, { agent: who, ms: cap + 15000 });
  const r = await clearInner(page, kind, { cap, wall, t0, left });
  if (r.ok) ledger.releaseWall?.(domain, { agent: who });
  else if (r.tried) {
    COOL.set(domain, Date.now());
    ledger.recordWall?.(domain, { agent: who, kind: `captcha ${kind}`, cooldownMs: COOL_MS, reason: r.why });
  } else ledger.holdWall?.(domain, { agent: who, ms: HOLD_MS }); // a person takes over: keep siblings off it a while
  emitEvent('wall', { domain, agent: who, kind, url, wall, done: true, ok: r.ok, why: r.why || r.how });
  return r;
}

async function clearInner(page, kind, { cap, wall, t0, left }) {
  const dbg = (...a) => { if (process.env.SURF_DEBUG) console.log('captcha', ((Date.now() - t0) / 1000).toFixed(1), ...a); };
  // wall: the whole page is the check (a Cloudflare interstitial), so passing it means the page moves on.
  const interstitial = wall || (await race(isoEval(page, `(${TOKEN})(${JSON.stringify(kind)})`), 800))?.wall || false;
  let clear2 = 0; // an interstitial counts as passed when two looks in a row find a real page
  const done = async () => {
    const s = await race(isoEval(page, `(${TOKEN})(${JSON.stringify(kind)})`), 800);
    if (!s) { clear2 = 0; return false; } // navigating: look again
    if (s.tok) return true;
    if (!interstitial) return false;
    // The challenge page has other titles on the way in ("Security Check"), so its widget frame must be gone too.
    clear2 = !s.wall && !frames(page, FRAME[kind]).length ? clear2 + 1 : 0;
    return clear2 >= 2;
  };
  const fail = (why, tried) => ({ ok: false, tried, why });
  let clicks = 0, frame = null, seenAt = 0, asking = 0, lastAsk;
  const clicked = new WeakSet(); // one click per widget: a second one unticks it, reopens a puzzle or fails the check
  // A Cloudflare interstitial draws its box a second or two in, and sometimes passes with no click at all.
  // The others are either in the frame list at once or they are not the real widget.
  const findFor = interstitial ? 12000 : 2500;
  while (left() > 0 && !page.isClosed()) {
    if (await done()) return { ok: true, how: clicks ? `ticked the ${NAME[kind]} box` : `the ${NAME[kind]} check passed by itself`, navigated: interstitial };
    if (frame && await ticked(frame, kind)) return { ok: true, how: `ticked the ${NAME[kind]} box` };
    if (clicks && await puzzleUp(page, kind)) {
      await sleep(700); // a puzzle frame flashes by on a pass too
      if (await ticked(frame, kind) || await done()) continue;
      if (await puzzleUp(page, kind)) return fail('it asked for a picture puzzle', true);
    }
    let hit = null;
    for (const f of frames(page, FRAME[kind])) { const b = await boxOf(f); if (b) { hit = { f, ...b }; break; } }
    if (!hit) {
      if (!clicks && Date.now() - t0 > findFor) return fail('no box to tick', false);
      await sleep(250);
      continue;
    }
    if (hit.f !== frame) { frame = hit.f; seenAt = Date.now(); asking = 0; dbg('box', JSON.stringify(hit.b)); }
    // Cloudflare answers a refused click by reloading the page with a new box. One more try, then stop:
    // a third click would only teach it that this network is a bot.
    if (!clicked.has(frame) && clicks >= 2) return fail('Cloudflare refused it twice', true);
    let ready = Date.now() - seenAt > 400;
    if (ready && kind === 'turnstile' && !clicked.has(frame)) {
      const asks = await asksClick(page, frame);
      // Wants the click on two looks in a row, so a box that is just being drawn is not hit mid-change.
      // If the tree cannot be read at all, fall back to waiting well past the "Verifying..." phase.
      asking = asks ? asking + 1 : 0;
      ready = asks === null ? Date.now() - seenAt > 9000 : asking >= 2;
      if (asks !== lastAsk) { lastAsk = asks; dbg('asks for a click:', asks); }
    }
    if (!clicked.has(frame) && ready) {
      await hit.el.scrollIntoViewIfNeeded({ timeout: 1500 }).catch(() => {});
      let x, y;
      const inner = BOX_IN_FRAME[kind] && await race(frame.locator(BOX_IN_FRAME[kind]).boundingBox(), 1500);
      if (inner) { x = inner.x + inner.width / 2 + rnd(-3, 3); y = inner.y + inner.height / 2 + rnd(-3, 3); }
      else {
        const b = (await boxOf(frame))?.b || hit.b; // Turnstile keeps its box in a closed shadow root: it sits at the left, mid height
        x = b.x + Math.min(22, b.width * 0.1) + rnd(-3, 3); y = b.y + b.height / 2 + rnd(-3, 3);
      }
      try { await tick(page, x, y); } catch { return fail('the click failed', clicks > 0); }
      clicked.add(frame); clicks++;
      dbg('click', clicks, Math.round(x), Math.round(y));
    }
    await sleep(400);
  }
  return fail(clicks ? 'the check did not pass' : 'no box to tick', clicks > 0);
}

// Has the person (or surf) passed the check on this page? Used by the live handoff to end by itself.
export async function passed(page, kind) {
  const s = await race(isoEval(page, `(${TOKEN})(${JSON.stringify(kind)})`), 800);
  if (s?.tok) return true;
  for (const f of frames(page, FRAME[kind])) if (await ticked(f, kind)) return true;
  return false;
}
