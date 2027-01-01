// surf login <site> (also surf auth login <site>): sign in from chat, without a window.
//
// Opens the site's sign-in page in the agent's tab and says what it offers, one step at a time:
//   already logged in       -> says so
//   FedCM / Google One Tap  -> the numbered accounts and "surf fedcm <n>"
//   QR code                 -> a cropped PNG to show the user (src/commands/auth.js captureQr)
//   email + password form   -> fills and submits with --email and --secret-file, else prints the refs
//   one-time code           -> fills and submits with --otp, else prints the ref of the code box
//   CAPTCHA or passkey      -> surf handoff --url-only
// The password only ever comes from --secret-file and goes through "surf fill --secret-file", which never echoes it.
import fs from 'node:fs';
import path from 'node:path';
import * as snap from '../snapshot.js';
import * as fedcm from '../fedcm.js';
import { isoEval } from '../iso.js';
import { cookieState } from '../sites.js';
import { registry, BLOCKERS, sleep, race, shortUrl, oneLine } from './shared.js';
import { LOOK, entryFor, ready, personActive, jar, captureQr, qrLine } from './auth.js';
import { HOME } from '../paths.js';
import { lookupCredential, registerRedactedSecret } from '../onepassword.js';
import { target } from './shared.js';
import { scrub, readSecret } from './act.js';

// In the page's main world, after a snapshot: the refs of the sign-in controls.
const REFS = () => {
  const S = window[Symbol.for('surf.state')];
  if (!S) return {};
  const shown = (e) => {
    try { if (!e.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false; } catch {}
    const r = e.getBoundingClientRect();
    return r.width > 2 && r.height > 2;
  };
  const words = (e) => [e.name, e.id, e.autocomplete, e.placeholder, e.getAttribute('aria-label'), e.labels?.[0]?.innerText].join(' ').toLowerCase();
  const out = {}, buttons = [];
  for (const [id, e] of S.refs) {
    if (!e.isConnected || !shown(e)) continue;
    if (e.tagName === 'INPUT') {
      const t = (e.getAttribute('type') || 'text').toLowerCase(), w = words(e);
      if (t === 'password') { out.password ??= id; out.form ??= e.form; continue; }
      if (['submit', 'button', 'image'].includes(t)) { buttons.push([id, e]); continue; }
      if (!['text', 'email', 'tel', 'number', 'search'].includes(t)) continue;
      if (e.autocomplete === 'one-time-code' || /otp|totp|2fa|mfa|verification.?code|one.?time|security.?code|auth.?code|\bcode\b|\bpin\b/.test(w)) { out.otp ??= id; out.form ??= e.form; continue; }
      if (t === 'email' || /email|e-mail|user|login|phone|identifier|account/.test(w)) { out.id ??= id; out.form ??= e.form; }
    } else if (e.tagName === 'BUTTON' || e.getAttribute('role') === 'button') buttons.push([id, e]);
  }
  const GO = /^(log ?in|sign ?in|continue|next|submit|verify|confirm|go|done|enter)\b/i;
  const NOT = /sign ?up|register|create|forgot|reset|google|apple|facebook|microsoft|github|passkey|qr/i;
  const label = (e) => (e.innerText || e.value || e.getAttribute('aria-label') || '').trim();
  const ok = buttons.filter(([, e]) => !e.disabled && !NOT.test(label(e)));
  const pick = ok.find(([, e]) => out.form && e.form === out.form && (e.type === 'submit' || GO.test(label(e))))
    || ok.find(([, e]) => out.form && e.form === out.form)
    || ok.find(([, e]) => GO.test(label(e)));
  if (pick) out.submit = pick[0];
  delete out.form;
  for (const k of Object.keys(out)) out[k] = '@' + out[k];
  return out;
};

// One look at the page: walls, FedCM, form refs, QR, signed in or not.
async function inspect(s, page, entry) {
  const wall = await race(isoEval(page, `(${BLOCKERS})()`), 1500);
  const look = (await race(isoEval(page, `(${LOOK})()`), 2000)) || { url: page.url(), title: '' };
  const fed = fedcm.accountsOf(page);
  await snap.snapshot(page, {}).catch(() => {});
  const refs = (await race(page.evaluate(REFS), 2000)) || {};
  let cookie = null;
  try { cookie = cookieState(entry, await jar(s)); } catch {}
  return { wall, look, fed, refs, cookie, url: page.url() };
}

const where = (i) => `${i.look.title || '(untitled)'} ${shortUrl(i.url, 90)}`;
const handoff = (why) => `${why}\nThis needs the person: run surf handoff --url-only "${why.split(':')[0]}" and send them the link it prints.`;
const signedOut = (i, entry) => !!(i.refs.password || i.refs.id || i.refs.otp || i.look.pw || i.look.otp || entry.out?.test(i.url));
const looksIn = (i, entry) => !signedOut(i, entry) && !!i.cookie && (i.cookie.status === 'likely-in' || i.cookie.status === 'session-only');

async function submit(s, i, last) {
  if (i.refs.submit) await registry.click(s, [i.refs.submit], {});
  else await registry.press(s, ['Enter', last], {});
}

// Wait for the page to move on after a submit: a navigation, a new step, or an error message.
async function after(s, page, entry, before) {
  let i;
  for (const t = Date.now(); Date.now() - t < 6000;) {
    await sleep(300);
    i = await inspect(s, page, entry);
    const same = i.url === before.url && JSON.stringify(i.refs) === JSON.stringify(before.refs) && !i.look.alert;
    if (!same) break;
  }
  return i;
}

export async function loginFlow(s, site, f) {
  if (!site) throw new Error('usage: surf login <site|url> [--email <address>] [--secret-file <path>] [--otp <code>]');
  const entry = entryFor(site);
  if (personActive(s)) return `${entry.site}: unknown (profile in use). Chrome is open for the person, who can sign in there directly.`;
  await ready(s);
  // Fail on a bad secret file now, before anything is typed into the page.
  let secret = f['secret-file'] !== undefined ? readSecret(f['secret-file']) : null;
  let email = f.email ? String(f.email) : '';
  let otpCode = f.otp ? String(f.otp) : '';
  let vaultSource = null;
  let tempSecretFile = null;

  // Seamless 1Password integration: if no explicit secret-file was given, check Surf's 1Password vault automatically.
  if (secret === null) {
    const cred = await lookupCredential(entry.site, HOME).catch(() => null);
    if (cred) {
      vaultSource = cred.source;
      if (!email && cred.username) email = cred.username;
      if (cred.password) {
        secret = cred.password;
        registerRedactedSecret(cred.password);
        tempSecretFile = path.join(HOME, `.op-secret-${process.pid}-${Date.now()}.tmp`);
        fs.mkdirSync(HOME, { recursive: true, mode: 0o700 });
        fs.writeFileSync(tempSecretFile, cred.password, { mode: 0o600 });
      }
      if (!otpCode && cred.totp) {
        otpCode = cred.totp;
        registerRedactedSecret(cred.totp);
      }
    }
  }
  const secretFilePath = f['secret-file'] !== undefined ? f['secret-file'] : tempSecretFile;
  const cleanupTemp = () => { if (tempSecretFile) { try { fs.unlinkSync(tempSecretFile); } catch {} tempSecretFile = null; } };
  try {
  const page = await s.page();
  const opened = await registry.open(s, [entry.login], {});
  const head = `login ${entry.site}: ${String(opened).split('\n').slice(0, 2).join(' ')}${vaultSource ? ` [vault: ${vaultSource}]` : ''}`;
  const done = { id: false, pw: false, otp: false };
  const steps = [];
  let i = await inspect(s, page, entry);
  for (let round = 0; round < 5; round++) {
    const say = (msg) => [head, ...steps, msg].join('\n');
    // 1. walls first: nothing typed into a page that is asking whether we are human.
    if (i.wall?.kind === 'captcha' || i.wall?.kind === 'bot') return say(handoff(`${i.wall.kind === 'captcha' ? 'CAPTCHA' : 'bot check'}: ${i.wall.detail} on ${where(i)}`));
    if (looksIn(i, entry)) return say(steps.length ? `signed in: ${where(i)}` : `already logged in: ${where(i)} (cookies ${i.cookie.status})`);
    if (i.fed && i.fed.type !== 'Error') {
      if (i.fed.accounts.length) return say(`fedcm available: ${i.fed.line}\nRun "surf fedcm <n>" with the account the user picks (ask if unsure), then "surf auth status --site ${entry.site} --verify".`);
      return say(`fedcm: ${i.fed.title || 'sign-in dialog'} (${i.fed.type}). "surf fedcm continue" opens the provider's sign-in, "surf fedcm dismiss" closes it.`);
    }
    // 2. a one-time code
    if (i.refs.otp || i.look.otp) {
      if (otpCode && !done.otp && i.refs.otp) {
        done.otp = true;
        await registry.fill(s, [i.refs.otp, otpCode], {});
        await submit(s, i, i.refs.otp);
        steps.push(`filled the code into ${i.refs.otp}${vaultSource && !f.otp ? ' from 1Password TOTP' : ''} and submitted`);
        i = await after(s, page, entry, i);
        continue;
      }
      if (done.otp) return say(`the code was not accepted${i.look.alert ? `: "${i.look.alert}"` : ''}. Ask the user for a fresh one: surf login ${entry.site} --otp <code>`);
      return say(`otp requested: input=${i.refs.otp || '(no ref, run surf snap)'}${i.refs.submit ? ` submit=${i.refs.submit}` : ''}\nAsk the user for the code (or read it from their Gmail tab), then: surf login ${entry.site} --otp <code>`);
    }
    // 3. a password form (email and password together, or the password step of a two-step flow)
    if (i.refs.password) {
      if (secret !== null && !done.pw) {
        if (i.refs.id && email && !done.id) { done.id = true; await registry.fill(s, [i.refs.id, email], {}); steps.push(`filled the email into ${i.refs.id}${vaultSource && !f.email ? ' from 1Password' : ''}`); }
        done.pw = true;
        await registry.fill(s, [i.refs.password], { 'secret-file': secretFilePath });
        await target(s, i.refs.password, {}).then((el) => el.evaluate((e) => e.setAttribute('data-surf-redacted', '1'))).catch(() => {});
        steps.push(`filled the password into ${i.refs.password}${vaultSource ? ` from ${vaultSource} (redacted)` : ' from the secret file'}`);
        await submit(s, i, i.refs.password);
        steps.push(`submitted${i.refs.submit ? ` with ${i.refs.submit}` : ' with Enter'}`);
        i = await after(s, page, entry, i);
        continue;
      }
      if (done.pw) return say(scrub(`still on the sign-in form after submitting${i.look.alert ? `: "${i.look.alert}"` : ''}. Check the email and password with the user. ${where(i)}`, secret));
      const refs = [i.refs.id && `email=${i.refs.id}`, `password=${i.refs.password}`, i.refs.submit && `submit=${i.refs.submit}`].filter(Boolean).join(' ');
      const qrToo = i.look.qr ? '\nA QR sign-in is also offered: surf auth qr' : '';
      return say(`login form: ${refs}\nWrite the password to a file the agent never prints, then: surf login ${entry.site} --email <address> --secret-file <path> [--delete-after]${qrToo}`);
    }
    // 4. identifier first (Google, Microsoft, many SSO pages): the email, then the password on the next screen
    if (i.refs.id) {
      if (email && !done.id) {
        done.id = true;
        await registry.fill(s, [i.refs.id, email], {});
        await submit(s, i, i.refs.id);
        steps.push(`filled the email into ${i.refs.id}${vaultSource && !f.email ? ' from 1Password' : ''} and went on`);
        i = await after(s, page, entry, i);
        continue;
      }
      if (done.id) return say(`the email step did not move on${i.look.alert ? `: "${i.look.alert}"` : ''}. ${where(i)}`);
      return say(`login form (email first): email=${i.refs.id}${i.refs.submit ? ` next=${i.refs.submit}` : ''}\nRun: surf login ${entry.site} --email <address> --secret-file <path>`);
    }
    // 5. a QR code to scan
    const q = await captureQr(page).catch(() => null);
    if (q && (i.look.qr || /qr/i.test(q.what))) return say(qrLine(q));
    if (i.look.passkey) return say(handoff(`passkey: ${where(i)} asks for a passkey or security key`));
    if (q) return say(`no sign-in form, but a square code-like image is on the page:\n${qrLine(q)}`);
    if (!signedOut(i, entry) && steps.length) return say(`signed in: ${where(i)}`);
    return say(`no sign-in form found on ${where(i)}. Run "surf snap" to see the page; if it shows a sign-in button, click it and run surf login ${entry.site} again.`);
  }
  return [head, ...steps, `stopped after ${steps.length} steps on ${where(i)}. Run "surf snap" to see where it is.`].join('\n');
  } finally {
    cleanupTemp();
  }
}

export const commands = {
  async login(s, [site, ...rest], f) {
    try {
      return await loginFlow(s, site, f);
    } catch (e) {
      // The secret goes through fill --secret-file, which scrubs; a thrown error from anywhere else gets the same treatment.
      let secret = null;
      try { if (f['secret-file'] !== undefined) secret = readSecret(f['secret-file']); } catch {}
      throw new Error(scrub(oneLine(e), secret));
    } finally {
      if (f['delete-after'] && typeof f['secret-file'] === 'string') { try { fs.unlinkSync(path.resolve(f['secret-file'])); } catch {} }
    }
  },
};

export const noBrowser = ['login'];
