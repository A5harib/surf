// surf auth: which sites this profile is signed in to, and getting back in from chat.
//
//   auth [status] [--site d] [--verify]   cookie jar per site (one local CDP call, no network); --verify opens each
//                                         site's probe page in a background tab, one at a time, to ask the server
//   auth qr [out.png] [selector]          crop the QR code on the current page into a PNG for a phone to scan
//   auth login <site> [...]               the sign-in wizard (src/commands/login.js)
//   auth restore [--dry-run]              walk profile.json "sites" and say what each one needs
//
// Sites come from <home>/profile.json ("sites": ["github.com", { site, login, probe, out, cookies }]) plus the
// built-in list in src/sites.js. auth is a noBrowser command: it checks for a person's Chrome before touching the
// browser, so a profile that is in use reads "unknown" instead of failing.
import fs from 'node:fs';
import path from 'node:path';
import { HOME, SHOTS } from '../paths.js';
import * as fast from '../fastact.js';
import { capture } from '../shot.js';
import { authSites, siteEntry, cookieState, probeVerdict } from '../sites.js';
import { registry, hookContext, settled, pst, sleep, until, race, oneLine, shortUrl, NAV_CAP } from './shared.js';
import { restoreKept } from './handoff.js';

const optional = (f) => import(f).catch(() => ({}));
const { emit = () => {} } = await optional('../events.js');

export const PACE = 1500; // ms between two --verify probes: never a burst at a set of sites
const IN_USE = 'unknown (profile in use)';

// ---------------------------------------------------------------------------
// Helpers shared with src/commands/login.js
// ---------------------------------------------------------------------------
export function profileSites(home = HOME) {
  const file = path.join(home, 'profile.json');
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch { return []; }
  let cfg;
  try { cfg = JSON.parse(raw); } catch (e) { throw new Error(`invalid profile.json at ${file}: ${e.message}`); }
  return Array.isArray(cfg?.sites) ? cfg.sites : [];
}

// The entry for one site: profile.json's own entry wins over the built-in one.
export function entryFor(name) {
  const want = siteEntry(name);
  if (!want) throw new Error(`not a site: "${name}". Example: surf auth login github.com`);
  const mine = authSites(profileSites(), { builtins: false }).find((e) => e.site === want.site);
  if (!mine) return want;
  // A URL on the command line is where the person wants to sign in.
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(name) ? { ...mine, login: name } : mine;
}

export const personActive = (s) => !!(s.root || s).personActive?.();

// The prologue the dispatcher skips for noBrowser commands. false: a person has Chrome open, hands off.
export async function ready(s) {
  if (personActive(s)) return false;
  await s.ensure();
  hookContext(s);
  await restoreKept(s);
  await settled(s);
  return true;
}

// Every cookie in the profile in one local CDP call (Storage.getCookies on the browser target). No request leaves the machine.
export async function jar(s) {
  const root = s.root || s;
  const browser = root.browser || root.context?.browser?.();
  let cdp;
  try {
    cdp = await browser.newBrowserCDPSession();
    const { cookies } = await cdp.send('Storage.getCookies', {});
    return cookies;
  } catch {
    const ctx = root.context || s.context;
    return (await ctx.cookies()).map((c) => ({ ...c, session: !(c.expires > 0) }));
  } finally {
    if (cdp) cdp.detach().catch(() => {});
  }
}

const DAY = 86400000;
export function when(ms, now = Date.now()) {
  if (ms === null || ms === undefined) return '-';
  const d = new Date(ms).toISOString().slice(0, 10);
  const left = ms - now;
  if (left <= 0) return `${d} (past)`;
  return `${d} (${left < DAY ? `${Math.max(1, Math.round(left / 3600000))}h` : `${Math.round(left / DAY)}d`})`;
}
const expiresOf = (r) => (r.status === 'session-only' ? 'session' : when(r.expires));

export function table(head, rows) {
  const w = head.map((h, i) => Math.max(h.length, ...rows.map((r) => String(r[i]).length)));
  const line = (r) => r.map((c, i) => (i === r.length - 1 ? String(c) : String(c).padEnd(w[i]))).join('  ').trimEnd();
  return [line(head), ...rows.map(line)].join('\n');
}

// In the page, isolated world: what kind of sign-in screen is showing. No refs, safe on bot-check pages.
export const LOOK = () => {
  const shown = (e) => {
    try { if (!e.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false; } catch {}
    const r = e.getBoundingClientRect();
    return r.width > 2 && r.height > 2;
  };
  const inputs = [...document.querySelectorAll('input')].filter(shown);
  const words = (e) => [e.name, e.id, e.autocomplete, e.placeholder, e.getAttribute('aria-label')].join(' ').toLowerCase();
  const otp = inputs.some((e) => e.autocomplete === 'one-time-code' || /otp|totp|2fa|mfa|verification.?code|one.?time|security.?code|auth.?code/.test(words(e)));
  const pw = inputs.some((e) => e.type === 'password');
  const id = inputs.some((e) => ['text', 'email', 'tel', ''].includes((e.getAttribute('type') || '').toLowerCase()) && (e.type === 'email' || /email|e-mail|user|login|phone|identifier|account/.test(words(e))));
  const top = [document.title, ...[...document.querySelectorAll('h1, h2, h3, button, [role=button], [role=heading]')].slice(0, 30).map((e) => e.innerText || '')].join(' | ');
  const passkey = /passkey|security key|use your (fingerprint|face)|windows hello|touch id|face id/i.test(top);
  const qr = /\bqr\b|scan (this|the) (qr )?code|scan with your phone|log in with (a )?qr/i.test(top + ' ' + (document.body?.innerText || '').slice(0, 2000));
  const alert = [...document.querySelectorAll('[role=alert], .error, .alert, [class*="error" i], [aria-live=assertive]')].filter(shown).map((e) => (e.innerText || '').trim()).filter(Boolean)[0] || '';
  return { pw, id, otp, passkey, qr, alert: alert.slice(0, 160), title: document.title, url: location.href };
};

// ---------------------------------------------------------------------------
// QR codes
// ---------------------------------------------------------------------------
// In the page: the most QR-like visible element (or the one the selector names), scrolled into view.
const QR_FIND = (sel) => {
  const box = (e) => {
    try { if (!e.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return null; } catch {}
    const r = e.getBoundingClientRect();
    return r.width >= 40 && r.height >= 40 ? r : null;
  };
  const tag = (e) => e.tagName.toLowerCase();
  const said = (e) => [e.id, typeof e.className === 'string' ? e.className : e.getAttribute('class'), e.getAttribute('aria-label'), e.getAttribute('alt'),
    e.getAttribute('title'), e.getAttribute('data-testid'), tag(e) === 'img' ? e.getAttribute('src') : ''].join(' ');
  const named = (e) => /qr|scan/i.test(said(e) || '');
  const nearName = (e) => { for (let n = e, i = 0; n && i < 4; n = n.parentElement, i++) if (named(n)) return true; return false; };
  let list;
  try {
    list = sel ? [...document.querySelectorAll(sel)]
      : [...document.querySelectorAll('canvas, img, svg, [data-ref], [aria-label*="QR" i], [alt*="QR" i], [title*="QR" i], [class*="qr" i], [id*="qr" i], [data-testid*="qr" i]')];
  } catch (e) { return { err: `invalid selector "${sel}"` }; }
  let best = null;
  for (const e of list) {
    if (tag(e) === 'svg' && e.parentElement?.closest('svg')) continue;
    const r = box(e);
    if (!r) continue;
    const square = r.width / r.height > 0.85 && r.width / r.height < 1.18;
    const graphic = ['canvas', 'img', 'svg'].includes(tag(e));
    const qrish = sel || e.hasAttribute('data-ref') || named(e) || (graphic && nearName(e)) || (tag(e) === 'canvas' && square);
    if (!qrish || (!sel && (!square || r.width < 80 || r.width > 640))) continue;
    let score = (sel ? 100 : 0) + (named(e) ? 10 : 0) + (graphic ? 5 : 0) + (e.hasAttribute('data-ref') ? 4 : 0) + (square ? 6 : 0) + (graphic && nearName(e) ? 3 : 0);
    // A wrapper and the drawing inside it both match: the drawing is the tighter crop.
    if (best && best.e.contains(e) && graphic) score += 2;
    if (!best || score > best.score || (score === best.score && r.width * r.height < best.area)) best = { e, score, area: r.width * r.height };
  }
  if (!best) return null;
  best.e.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
  const r = best.e.getBoundingClientRect();
  const e = best.e;
  return { x: r.left + scrollX, y: r.top + scrollY, width: r.width, height: r.height, what: `<${tag(e)}${e.id ? '#' + e.id : ''}>` };
};

// PNG width and height from the IHDR chunk.
export const pngSize = (buf) => ({ width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) });

// Crop the QR code on page into a PNG. -> { path, width, height, url, what } or null when there is none.
export async function captureQr(page, { out, selector, pad = 8, scale = 2 } = {}) {
  const r = await page.evaluate(QR_FIND, selector || null);
  if (r?.err) throw new Error(r.err);
  if (!r) return null;
  const x = Math.max(0, r.x - pad), y = Math.max(0, r.y - pad);
  const clip = { x, y, width: r.width + (r.x - x) + pad, height: r.height + (r.y - y) + pad, scale };
  const cdp = (await fast.hook(page)).c;
  const shot = await capture(cdp, { format: 'png', clip, captureBeyondViewport: true, fromSurface: true });
  const buf = Buffer.from(shot.data, 'base64');
  const file = path.resolve(out || path.join(SHOTS, `qr-${Date.now()}.png`));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, buf);
  return { path: file, ...pngSize(buf), url: page.url(), what: r.what };
}

export const qrLine = (q) => `qr ready: ${q.path}\n${q.width}x${q.height} px, cropped from ${q.what} on ${shortUrl(q.url)}. Show it to the user to scan with their phone; run "surf auth qr" again if it expires.`;

// ---------------------------------------------------------------------------
// --verify: one background tab per site, one site at a time
// ---------------------------------------------------------------------------
export async function verifyOne(s, entry, cookie) {
  const target = entry.probe || entry.login;
  const root = s.root || s;
  const page = await (root.context || s.context).newPage();
  try {
    await page.goto(target, { waitUntil: 'domcontentloaded', timeout: 20000 }).catch((e) => { if (!/interrupted by another navigation/.test(e.message)) throw e; });
    const st = pst(page);
    await fast.settleNav(page, st, { cap: NAV_CAP }).catch(() => {});
    // Single-page apps bounce to their login route after a fetch: give the URL a moment to settle.
    let last = page.url();
    for (const t = Date.now(); Date.now() - t < 2500;) {
      await sleep(250);
      if (page.url() === last && st.navPending === 0) break;
      last = page.url();
    }
    const { isoEval } = await import('../iso.js');
    const look = (await race(isoEval(page, `(${LOOK})()`), 3000)) || {};
    const finalUrl = page.url();
    const probeIsLogin = !entry.probe;
    let server = probeVerdict(entry, finalUrl, { passwordForm: !!look.pw });
    if (probeIsLogin && server === 'logged-out' && !look.pw && !look.id) server = 'unknown';
    if (probeIsLogin && server === 'logged-in' && finalUrl.split('#')[0] === target.split('#')[0] && !(cookie && cookie.status === 'likely-in')) server = 'unknown';
    if (server === 'logged-out') emit('login-expired', { site: entry.site, cookies: cookie?.status || null, url: finalUrl });
    return { site: entry.site, server, url: finalUrl };
  } catch (e) {
    return { site: entry.site, server: 'error', url: oneLine(e) };
  } finally {
    await page.close({ runBeforeUnload: false }).catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// Subcommands
// ---------------------------------------------------------------------------
async function status(s, args, f) {
  const want = f.site || args[0];
  const entries = want ? [entryFor(want)] : authSites(profileSites());
  if (personActive(s)) {
    return table(['site', 'status', 'cookies', 'expires'], entries.map((e) => [e.site, IN_USE, '-', '-']))
      + '\nChrome is open for the person, so the cookie jar cannot be read. Run it again after "surf hide" or once the window is closed.';
  }
  await ready(s);
  const t0 = Date.now();
  const cookies = await jar(s);
  const ms = Date.now() - t0;
  const rows = entries.map((e) => cookieState(e, cookies));
  const head = `auth status: ${rows.length} site${rows.length === 1 ? '' : 's'}, cookie jar read in ${ms} ms, no network`;
  if (!f.verify) {
    const tbl = table(['site', 'status', 'cookies', 'expires'], rows.map((r) => [r.site, r.status, r.cookies, expiresOf(r)]));
    const tail = rows.some((r) => r.status !== 'missing') ? '\ncookies say what the browser holds, not what the server accepts: --verify asks each site.' : '';
    return `${head}\n${tbl}${tail}`;
  }
  // --verify: configured sites, or the one asked for. Built-ins nobody configured are not probed: no surprise traffic.
  const probe = want ? entries : entries.filter((e) => e.configured);
  if (!probe.length) return `${head}\nno sites to verify: pass --site <domain>, or list them in ${path.join(HOME, 'profile.json')} as "sites": [...]`;
  const out = [];
  for (let i = 0; i < probe.length; i++) {
    if (i) await sleep(PACE);
    const cookie = rows.find((r) => r.site === probe[i].site);
    out.push({ cookie, ...await verifyOne(s, probe[i], cookie) });
  }
  const bad = out.filter((r) => r.server === 'logged-out');
  const tbl = table(['site', 'cookies', 'server', 'landed'], out.map((r) => [r.site, r.cookie.status, r.server, shortUrl(r.url, 80)]));
  const fix = bad.length ? `\n${bad.length} signed out: ${bad.map((r) => `surf auth login ${r.site}`).join(', ')}` : '';
  return `auth verify: ${out.length} site${out.length === 1 ? '' : 's'} probed, ${PACE / 1000}s apart\n${tbl}${fix}`;
}

async function qr(s, args, f) {
  if (personActive(s)) throw new Error('Chrome is open for the person: the QR code is on their screen already.');
  await ready(s);
  let out = null, selector = f.el || null;
  for (const a of args) { if (/\.png$/i.test(a)) out = a; else selector = a; }
  const page = await s.page();
  const q = await captureQr(page, { out, selector });
  if (!q) throw new Error(`no QR code found on ${shortUrl(page.url())}. Pass a selector: surf auth qr [out.png] "<selector>", or "surf screenshot" the page.`);
  return qrLine(q);
}

// What each signed-out site needs, as commands to run.
export function nextStep(e) {
  if (e.site === 'google.com') return `surf auth login google.com   (Google often refuses automated sign-in: if it does, surf handoff --url-only "sign in to Google")`;
  return `surf auth login ${e.site}   (says whether it wants a password, a code, a QR scan or a FedCM pick)`;
}

async function restore(s, args, f) {
  const sites = authSites(profileSites(), { builtins: false });
  if (!sites.length) return `no sites to restore: add them to ${path.join(HOME, 'profile.json')} as "sites": ["github.com", "x.com"]`;
  if (personActive(s)) return `auth restore: ${IN_USE}. Close the person's Chrome window or run "surf hide", then try again.`;
  await ready(s);
  const cookies = await jar(s);
  const rows = sites.map((e) => ({ e, c: cookieState(e, cookies) }));
  const dry = !!f['dry-run'];
  const lines = [];
  let ok = 0, todo = 0;
  for (let i = 0; i < rows.length; i++) {
    const { e, c } = rows[i];
    let server = null;
    if (!dry && c.status !== 'missing' && c.status !== 'expired') {
      if (i) await sleep(PACE);
      server = (await verifyOne(s, e, c)).server;
    }
    const signedIn = server ? server === 'logged-in' : c.status === 'likely-in' || c.status === 'session-only';
    if (signedIn) { ok++; lines.push(`skip  ${e.site}  ${c.status}${c.expires ? `, expires ${when(c.expires)}` : ''}${server ? ', server says logged-in' : ''}`); continue; }
    todo++;
    lines.push(`todo  ${e.site}  ${server === 'logged-out' ? 'signed out on the server' : c.status}  ->  ${nextStep(e)}`);
  }
  const mode = dry ? 'dry run: cookies only, nothing opened' : 'cookies, then a probe for sites that look signed in';
  const head = `auth restore: ${rows.length} site${rows.length === 1 ? '' : 's'} in profile.json, ${ok} signed in, ${todo} to do (${mode})`;
  const tail = todo ? '\nRun the todo lines one at a time. For a password: --email <address> --secret-file <path> (never paste it in chat). For a code: --otp <code>.' : '';
  return `${head}\n${lines.join('\n')}${tail}`;
}

const USAGE = 'usage: surf auth status [--site <domain>] [--verify] | surf auth qr [out.png] [selector] | surf auth login <site> [--email e] [--secret-file path] [--otp code] | surf auth restore [--dry-run]';

export const commands = {
  async auth(s, [sub = 'status', ...rest], f) {
    if (sub === 'status' || sub === 'check') return status(s, rest, f);
    if (sub === 'qr') return qr(s, rest, f);
    if (sub === 'restore') return restore(s, rest, f);
    if (sub === 'login') {
      if (!registry.login) throw new Error('login is not available (src/commands/login.js did not load)');
      return registry.login(s, rest, f);
    }
    if (sub === 'help') return USAGE;
    // surf auth github.com -> status for that site
    if (/\./.test(sub)) return status(s, [sub], f);
    throw new Error(`unknown auth subcommand "${sub}". ${USAGE}`);
  },
};

// Read the profile lock first, launch only if needed.
export const noBrowser = ['auth'];
