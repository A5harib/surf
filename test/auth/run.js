// End-to-end test for sign-in support: blocker hints, OAuth popups, and surf handoff.
// Drives the real CLI (node bin/surf.js) against its own SURF_HOME and two local origins.
// The "person" in a handoff is a second CDP client attached to the visible Chrome.
//   node test/auth/run.js
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

process.env.SURF_OFFSCREEN = '1'; // visible Chrome windows open off screen, never on the user's desktop
import { chromium } from 'playwright-core';
import { startServer } from './serve.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const CLI = path.join(ROOT, 'bin', 'surf.js');
const HOME = path.join(os.tmpdir(), `surf-auth-test-${process.pid}`);
const ENV = { ...process.env, SURF_HOME: HOME, SURF_SESSION: '' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function surf(argv) {
  return new Promise((resolve) => {
    execFile(process.execPath, [CLI, ...argv, '--json'], { env: ENV, maxBuffer: 1 << 24, timeout: 180000 }, (err, stdout, stderr) => {
      let r;
      try { r = JSON.parse(stdout); } catch { r = { ok: false, error: `unparseable output: ${stdout.slice(0, 200)} ${stderr.slice(0, 200)}` }; }
      resolve({ ...r, end: Date.now() });
    });
  });
}
const split = (line) => (line.match(/"(?:[^"\\]|\\.)*"|\S+/g) || []).map((w) => (w.startsWith('"') ? JSON.parse(w) : w));
const S = (cmd) => surf(Array.isArray(cmd) ? cmd : split(cmd));

let pass = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); pass++; console.log(`  ok   ${name}`); }
  catch (e) { failed++; console.log(`  FAIL ${name}\n       ${String(e.message).split('\n').join('\n       ')}`); }
}
const must = (r, msg = '') => { if (!r.ok) throw new Error(`${msg} command failed: ${r.error}`); return r.out; };
const has = (s, sub, msg = '') => { if (!String(s).includes(sub)) throw new Error(`${msg} expected ${JSON.stringify(String(s).slice(0, 400))} to contain ${JSON.stringify(sub)}`); };
const lacks = (s, sub, msg = '') => { if (String(s).includes(sub)) throw new Error(`${msg} expected ${JSON.stringify(String(s).slice(0, 400))} NOT to contain ${JSON.stringify(sub)}`); };
const eq = (a, b, msg = '') => { if (a !== b) throw new Error(`${msg} expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`); };
const ev = async (js) => must(await S(['eval', js]));

// The person in a handoff: a second CDP client on the visible Chrome. The daemon swaps headless for a
// visible Chrome first, so the debugging port changes; keep reconnecting until the banner shows up.
async function bannerPage(ctx, part) {
  for (let i = 0; i < 30; i++) {
    for (const p of ctx.pages()) {
      if (!p.url().includes(part)) continue;
      const text = await p.evaluate(() => document.getElementById('__surf_handoff')?.shadowRoot?.textContent || '').catch(() => '');
      if (text) return { page: p, text };
    }
    await sleep(150);
  }
  throw new Error(`no handoff banner on a page containing ${part}`);
}
// The debugging port of the running Chrome: chrome.json (written by the daemon) or Chrome's own port file.
function chromePort() {
  try { const st = JSON.parse(fs.readFileSync(path.join(HOME, 'chrome.json'), 'utf8')); if (st.port) return st.port; } catch {}
  return fs.readFileSync(path.join(HOME, 'profile', 'DevToolsActivePort'), 'utf8').split('\n')[0];
}
async function atBanner(part, fn) {
  let last = new Error('no connection');
  for (let i = 0; i < 40; i++) {
    let b, found;
    try {
      const port = chromePort();
      b = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
      found = await bannerPage(b.contexts()[0], part);
    } catch (e) { last = e; await b?.close().catch(() => {}); await sleep(400); continue; }
    try { return await fn({ ...found, b }); } finally { await b.close().catch(() => {}); }
  }
  throw last;
}
const closeWindow = (b) => b.newBrowserCDPSession().then((cdp) => cdp.send('Browser.close')).catch(() => {});
const modeOf = async () => {
  const m = (must(await S('status')).match(/browser: ([^\n]+)/) || [])[1] || '';
  return /person/.test(m) ? 'person' : m;
};

const app = await startServer(), prov = await startServer();
const A = (p) => `${app.url}${p}`;
const OPENER = A(`/opener.html?prov=${encodeURIComponent(prov.url)}`);
console.log(`app ${app.url}, provider ${prov.url}, SURF_HOME ${HOME}\n`);

try {
  // ---- blocker hints -------------------------------------------------------
  const openAt = async (page) => must(await S(['open', A(page)]));
  await test('recaptcha iframe -> CAPTCHA hint with the handoff command', async () => {
    const out = await openAt('/recaptcha.html');
    has(out, 'hint: CAPTCHA detected (recaptcha)'); has(out, 'surf handoff');
  });
  await test('hcaptcha div, turnstile iframe', async () => {
    has(await openAt('/hcaptcha.html'), 'CAPTCHA detected (hcaptcha)');
    has(await openAt('/turnstile.html'), 'CAPTCHA detected (turnstile)');
  });
  await test('invisible hcaptcha escalated to a visible challenge -> hcaptcha hint', async () => has(await openAt('/hcaptcha-escalated.html'), 'CAPTCHA detected (hcaptcha)'));
  await test('cloudflare interstitial -> bot check hint', async () => has(await openAt('/cloudflare.html'), 'bot check detected (cloudflare)'));
  await test('one-time code field', async () => has(await openAt('/otp.html'), 'verification code'));
  await test('one password field -> login page hint', async () => has(await openAt('/login.html'), 'hint: login page'));
  await test('two password fields -> sign-up hint', async () => has(await openAt('/signup.html'), 'hint: sign-up form'));
  await test('plain page and invisible reCAPTCHA badge give no hint', async () => {
    lacks(await openAt('/plain.html'), 'hint:');
    lacks(await openAt('/badge.html'), 'hint:');
  });
  // ---- boxes surf ticks itself (needs the network: real widgets on the vendors' own test keys) ----
  const L = (page) => A(page).replace('127.0.0.1', 'localhost'); // the test keys accept localhost
  const token = async (name) => Number(must(await S(['eval', `return (document.querySelector('[name="${name}"]')?.value || '').length`])));
  await test('Turnstile box is ticked, no hint, the form holds its answer', async () => {
    const out = must(await S(['open', L('/turnstile-live.html')]));
    has(out, 'note: ticked the Cloudflare'); lacks(out, 'hint:');
    if (!(await token('cf-turnstile-response') > 20)) throw new Error('no Turnstile token');
    lacks(must(await S('snap')), 'note:', 'a ticked box is reported once');
  });
  await test('reCAPTCHA box is ticked', async () => {
    const out = must(await S(['open', L('/recaptcha-live.html')]));
    has(out, 'note: ticked the reCAPTCHA'); lacks(out, 'hint:');
    if (!(await token('g-recaptcha-response') > 20)) throw new Error('no reCAPTCHA token');
  });
  await test('hCaptcha box is ticked', async () => {
    const out = must(await S(['open', L('/hcaptcha-live.html')]));
    has(out, 'note: ticked the hCaptcha'); lacks(out, 'hint:');
    if (!(await token('h-captcha-response') > 20)) throw new Error('no hCaptcha token');
  });
  await test("the wall check never asks the page's own world about CAPTCHA markers", async () => {
    must(await S(['open', A('/trap.html')]));
    must(await S('click #b')); must(await S('snap')); must(await S('text'));
    let r = must(await S(['eval', 'return window.trapped']));
    while (typeof r === 'string' && r) r = JSON.parse(r);
    if (r.length) throw new Error(`the page saw surf ask for: ${r.join(' , ')}`);
  });
  await test('a cross-origin iframe and its worker see the same full client hints as the page', async () => {
    must(await S(['open', A(`/oopif.html?p=${app.port}`)]));
    must(await S('wait 1500'));
    let r = must(await S(['eval', 'return { top: window.top_, child: window.child }']));
    while (typeof r === 'string') r = JSON.parse(r);
    const full = (h) => JSON.stringify([h.brands, h.fullVersionList, h.platformVersion]);
    if (!r.child) throw new Error('the iframe never reported');
    if (!r.top.h.fullVersionList.length || !r.top.h.platformVersion) throw new Error('top page has empty hints');
    eq(full(r.child.h), full(r.top.h)); eq(full(r.child.w.h), full(r.top.h));
    eq(r.child.h.architecture, 'x86'); eq(r.child.ua, r.top.ua);
    lacks(r.child.ua, 'Headless');
  });
  // ---- careful input on pages that load a CAPTCHA scoring script ----
  const recOf = async () => { let r = must(await S(['eval', 'return window.rec'])); while (typeof r === 'string') r = JSON.parse(r); return r; };
  await test('scored page: the pointer travels, the press is held, text is typed with key events', async () => {
    must(await S(['open', A('/scored.html?scored=1')]));
    must(await S(['fill', '#name', 'Asharib']));
    must(await S(['click', '#go']));
    const r = await recOf();
    if (r.movesBeforeDown < 6) throw new Error(`only ${r.movesBeforeDown} mouse moves before the press`);
    if (r.hold < 30) throw new Error(`press held ${r.hold}ms`);
    eq(r.keydowns, 7); eq(r.keyups, 7); eq(r.clicks, 1); eq(r.trusted, true);
    eq(must(await S(['eval', 'return document.querySelector("#name").value'])).replace(/"/g, ''), 'Asharib');
  });
  await test('plain page: the fast path is unchanged (one move, no key events)', async () => {
    must(await S(['open', A('/scored.html')]));
    must(await S(['fill', '#name', 'Asharib']));
    must(await S(['click', '#go']));
    const r = await recOf();
    eq(r.movesBeforeDown, 1); eq(r.keydowns, 0); eq(r.clicks, 1);
  });
  await test('a hint shows once per wall, not on every action', async () => {
    has(await openAt('/recaptcha.html'), 'hint:');
    lacks(must(await S('snap')), 'hint:');
    lacks(must(await S(['fill', 'input[name=email]', 'a@b.co'])), 'hint:');
  });
  await test('a hint follows an action that lands on a wall', async () => {
    await openAt('/plain.html');
    must(await S(['eval', 'document.getElementById("b").onclick = () => { location.href = "/login.html"; }; 1']));
    has(must(await S('click #b')), 'hint: login page');
  });

  // ---- OAuth popups --------------------------------------------------------
  await test('popup that finishes on its own: back to the opener, result says so', async () => {
    must(await S(['open', OPENER]));
    const click = must(await S('click #auto'));
    const wait = must(await S(['wait', '--text', 'Signed in as ana', '--timeout', '8000']));
    const both = click + '\n' + wait;
    has(both, 'popup closed, back to tab 1 -> '); has(both, '/opener.html');
    eq(must(await S('tabs')).split('\n').length, 1, 'tab count');
    has(must(await S('url')), '/opener.html');
    eq(await ev('document.getElementById("status").textContent'), 'Signed in as ana');
  });
  await test('popup you click through: follows the popup, then returns on close', async () => {
    must(await S(['open', OPENER]));
    const opened = must(await S('click #manual'));
    if (!/^opened new tab 2 -> .*auth\.html\?mode=manual/.test(opened)) throw new Error(`unexpected: ${opened}`);
    has(must(await S('url')), '/auth.html');
    const closed = must(await S('click #approve'));
    has(closed, 'popup closed, back to tab 1 -> '); has(closed, '/opener.html');
    has(must(await S('url')), '/opener.html');
    eq(await ev('document.getElementById("status").textContent'), 'Signed in as ana');
  });
  await test('closing a popup yourself with tab close stays quiet', async () => {
    must(await S(['open', OPENER]));
    must(await S('click #manual'));
    must(await S('tab close 2'));
    await sleep(200);
    lacks(must(await S(['wait', '300'])), 'popup closed');
  });

  // ---- handoff -------------------------------------------------------------
  const prepWall = async () => {
    must(await S(['open', A('/wall.html')]));
    must(await S('fill #name Ana')); must(await S('select #plan B')); must(await S('check #agree'));
  };
  await test('handoff --url: banner, form and cookies carried, person submits, back to headless', async () => {
    await prepWall();
    eq(await modeOf(), 'headless');
    const t0 = Date.now();
    const h = S(['handoff', 'solve the captcha', '--url', '**/done', '--timeout', '90']);
    const seen = await atBanner('/wall.html', async ({ page, text }) => {
      const v = await page.evaluate(() => ({ name: document.getElementById('name').value, plan: document.getElementById('plan').value, agree: document.getElementById('agree').checked }));
      await page.evaluate(() => { document.cookie = 'byperson=1; path=/'; });
      await page.click('button[type=submit]');
      return { text, v };
    });
    has(seen.text, 'surf needs you: solve the captcha');
    eq(JSON.stringify(seen.v), JSON.stringify({ name: 'Ana', plan: 'b', agree: true }), 'form values in the visible window');
    const out = must(await h);
    has(out, 'done: url matched -> '); has(out, '/done'); has(out, 'back to headless');
    console.log(`       handoff took ${Date.now() - t0}ms`);
    eq(await modeOf(), 'headless');
    const jar = must(await S('cookies'));
    for (const c of ['wallsess=w1', 'solved=yes', 'byperson=1']) has(jar, c, 'session cookie after handoff');
    has(must(await S('url')), '/done');
  });
  await test('handoff: person closes the window, tabs, form values and session cookies come back', async () => {
    await prepWall();
    const h = S(['handoff', 'type the code', '--timeout', '90']);
    await atBanner('/wall.html', async ({ page, b }) => {
      await page.fill('#name', 'Ana Two');
      await page.evaluate(() => { document.getElementById('tok').value = 'captcha-token'; document.cookie = 'byperson2=1; path=/'; });
      await sleep(1600); // let the daemon poll see it
      await closeWindow(b);
    });
    const out = must(await h);
    has(out, 'done: window closed'); has(out, 'back to headless');
    eq(await modeOf(), 'headless');
    eq(await ev('document.getElementById("name").value'), 'Ana Two');
    eq(await ev('document.getElementById("tok").value'), 'captcha-token');
    const jar = must(await S('cookies'));
    for (const c of ['wallsess=w1', 'jar=cookie1', 'byperson2=1']) has(jar, c, 'session cookie after window close');
  });
  await test('handoff --text, and other clients wait instead of failing', async () => {
    await prepWall();
    const h = S(['handoff', 'read the page', '--text', 'Verified OK', '--timeout', '90']);
    let urlRes;
    const w = (async () => { await sleep(2500); urlRes = await S('url'); })(); // arrives mid-handoff
    await atBanner('/wall.html', async ({ page }) => {
      await sleep(4500);
      await page.evaluate(() => document.body.append('Verified OK'));
    });
    const hr = await h; await w;
    has(must(hr), 'done: text appeared "Verified OK"');
    has(must(urlRes), '/wall.html');
    if (urlRes.end < hr.end - 150) throw new Error(`url answered ${hr.end - urlRes.end}ms before the handoff ended`);
  });
  await test('handoff --gone selector', async () => {
    await prepWall();
    const h = S(['handoff', 'dismiss the widget', '--gone', '#widget', '--timeout', '90']);
    await atBanner('/wall.html', async ({ page }) => {
      await sleep(1000);
      await page.evaluate(() => document.getElementById('widget').remove());
    });
    has(must(await h), 'done: #widget disappeared');
    eq(await modeOf(), 'headless');
  });
  await test('handoff --gone with a ref', async () => {
    await prepWall();
    const snap = must(await S('snap'));
    const m = /@(e\d+)\b[^\n]*Continue/.exec(snap);
    if (!m) throw new Error(`no ref for the Continue button in\n${snap}`);
    const h = S(['handoff', 'press the button', '--gone', '@' + m[1], '--timeout', '90']);
    await atBanner('/wall.html', async ({ page }) => {
      await sleep(800);
      await page.evaluate(() => document.querySelector('button[type=submit]').remove());
    });
    has(must(await h), 'disappeared');
  });
  await test('handoff timeout reports and returns to headless', async () => {
    await prepWall();
    const out = must(await S(['handoff', 'nobody home', '--timeout', '3']));
    has(out, 'timeout after 3s'); has(out, 'back to headless');
    eq(await modeOf(), 'headless');
    eq(await ev('document.getElementById("name").value'), 'Ana');
  });

  // ---- show / hide (plain Chrome for a person) -----------------------------
  await test('show then hide: session cookies and the page come back', async () => {
    await prepWall();
    must(await S('show'));
    eq(await modeOf(), 'person');
    must(await S('hide'));
    eq(await modeOf(), 'headless');
    has(must(await S('cookies')), 'wallsess=w1');
    has(must(await S('url')), '/wall.html');
  });
  await test('window closed after show: next command is headless and session cookies are back', async () => {
    await prepWall();
    must(await S('show'));
    const pid = (must(await S('status')).match(/chrome pid: (\d+)/) || [])[1];
    if (!pid) throw new Error('no chrome pid in status');
    await new Promise((r) => execFile('powershell', ['-NoProfile', '-Command', `(Get-Process -Id ${pid}).CloseMainWindow()`], () => r())); // click the window's X
    for (let i = 0; i < 40 && (await modeOf()) === 'person'; i++) await sleep(500);
    has(must(await S('cookies')), 'wallsess=w1');
    eq(await modeOf(), 'headless');
  });
} finally {
  await S('stop');
  await app.close(); await prov.close();
}
console.log(`\n${pass} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
