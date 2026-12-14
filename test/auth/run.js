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
  await test('a box on a form page is ticked even when an invisible badge widget already holds a token', async () => {
    const out = must(await S(['open', L('/recaptcha-badge-live.html')]));
    has(out, 'note: ticked the reCAPTCHA'); lacks(out, 'hint:');
  });
  await test('a box that arrives after the page loaded is ticked on the next wait', async () => {
    lacks(must(await S(['open', L('/recaptcha-late-live.html')])), 'note:');
    has(must(await S('wait 3500')), 'note: ticked the reCAPTCHA');
    if (!(await token('g-recaptcha-response') > 20)) throw new Error('no reCAPTCHA token');
    lacks(must(await S('snap')), 'hint:');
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
    lacks(must(await S(['fill', 'input[name=email]', 'a@b.co'])), 'hint:');
    lacks(must(await S(['click', 'h1'])), 'hint:');
  });
  await test('snap and wait say an unpassed CAPTCHA again, in one line with the handoff command', async () => {
    await openAt('/recaptcha.html');
    for (const cmd of ['snap', 'wait 100']) { const out = must(await S(cmd)); has(out, 'hint: the recaptcha check is still on this page'); has(out, 'surf handoff'); }
    await openAt('/plain.html');
    lacks(must(await S('snap')), 'hint:');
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

  // ---- live handoff: the person works in the same headless tab, nothing reloads ----
  // The person here is plain HTTP against the viewer, the same calls its page makes.
  const viewer = async () => { for (let i = 0; i < 60; i++) { try { return JSON.parse(fs.readFileSync(path.join(HOME, 'viewer.json'), 'utf8')); } catch { await sleep(200); } } throw new Error('no viewer.json'); };
  const vpost = (v, p, body) => fetch(v.url.replace('/?t=', `${p}?t=`), { method: 'POST', body: JSON.stringify(body || {}) });
  const firstFrame = async (v) => {
    const r = await fetch(v.url.replace('/?t=', '/events?t='));
    const rd = r.body.getReader(); let buf = '';
    for (let t = Date.now(); Date.now() - t < 8000;) {
      const { value, done } = await rd.read(); if (done) break;
      buf += Buffer.from(value).toString();
      const m = buf.match(/data: (\{"f":"[^\n]+)\n/);
      if (m) { rd.cancel().catch(() => {}); return JSON.parse(m[1]); }
    }
    throw new Error('the viewer sent no frame');
  };
  const vclick = async (v, x, y) => { for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) await vpost(v, '/input', { k: 'mouse', type, x, y, button: type === 'mouseMoved' ? 'none' : 'left', buttons: type === 'mousePressed' ? 1 : 0, clickCount: 1 }); };
  const pidOf = async () => (must(await S('status')).match(/chrome pid: (\d+)/) || [])[1];
  await test('live handoff: a page that loses its state on reload keeps it, the person clicks and types through the view', async () => {
    must(await S(['open', A('/volatile.html')]));
    const draft = must(await S(['eval', 'return window.draft'])), pid = await pidOf();
    const h = S(['handoff', 'press Verify', '--text', 'Verified OK', '--timeout', '60']);
    const v = await viewer();
    has(await (await fetch(v.url)).text(), 'surf needs you: press Verify');
    eq((await fetch(v.url.replace(/t=\w+/, 't=wrong'))).status, 403);
    const fr = await firstFrame(v);
    if (!fr.f.startsWith('/9j/') || fr.w !== 1280) throw new Error(`bad first frame: ${fr.f.slice(0, 10)} ${fr.w}`);
    await vclick(v, 250, 120); // the input
    for (const ch of 'hi') { await vpost(v, '/input', { k: 'key', type: 'keyDown', key: ch, code: 'Key' + ch.toUpperCase(), vk: ch.toUpperCase().charCodeAt(0), text: ch }); await vpost(v, '/input', { k: 'key', type: 'keyUp', key: ch, code: 'Key' + ch.toUpperCase(), vk: ch.toUpperCase().charCodeAt(0) }); }
    await vpost(v, '/input', { k: 'text', text: ' there' }); // a paste
    await vclick(v, 200, 230); // Verify
    const out = must(await h);
    has(out, 'done: text appeared "Verified OK"'); has(out, 'nothing was reloaded');
    eq(must(await S(['eval', 'return window.draft'])), draft, 'the tab was reloaded:');
    has(must(await S('text')), 'Verified OK for hi there');
    eq(must(await S(['eval', 'return window.trusted.join()'])).replace(/"/g, ''), 'true');
    eq(await pidOf(), pid, 'Chrome was restarted:'); eq(await modeOf(), 'headless');
    if (fs.existsSync(path.join(HOME, 'viewer.json'))) throw new Error('viewer.json left behind');
  });
  await test('live handoff: Done button, then closing the window, then timeout', async () => {
    must(await S(['open', A('/volatile.html')]));
    let h = S(['handoff', 'look around', '--timeout', '60']);
    await vpost(await viewer(), '/done');
    has(must(await h), 'done: the person pressed Done');
    h = S(['handoff', 'look around', '--timeout', '60']);
    await sleep(600); await vpost(await viewer(), '/closed');
    has(must(await h), 'done: window closed');
    has(must(await S(['handoff', 'nobody home', '--timeout', '2'])), 'timeout after 2s');
    eq(await modeOf(), 'headless');
  });
  await test('handoff start / url / wait / cancel: returns clickable link right away and finishes cleanly', async () => {
    must(await S(['open', A('/volatile.html')]));
    const started = must(await S(['handoff', 'start', 'press Verify', '--text', 'Verified OK', '--timeout', '60']));
    const m = /url:\s+(http:\/\/127\.0\.0\.1:\d+\/\?t=[0-9a-f]+)/.exec(started);
    if (!m) throw new Error(`missing url in handoff start output:\n${started}`);
    const url = m[1];
    // `handoff url` reports the active link non-blockingly
    has(must(await S(['handoff', 'url'])), url);
    // User clicks Verify via the local link BEFORE `handoff wait` is even called
    const fr = await firstFrame({ url });
    if (!fr.f.startsWith('/9j/')) throw new Error(`bad frame from start url: ${fr.f.slice(0, 10)}`);
    await vclick({ url }, 200, 230);
    // `handoff wait` returns the completed result
    const out = must(await S(['handoff', 'wait', '--timeout', '30']));
    has(out, 'done: text appeared "Verified OK"');
    has(out, 'nothing was reloaded');
    // Start + cancel cleans up immediately
    const s2 = must(await S(['handoff', 'start', 'cancel me', '--timeout', '60']));
    has(s2, 'url: http://127.0.0.1:');
    has(must(await S(['handoff', 'cancel'])), 'handoff cancelled');
    has(must(await S(['handoff', 'url'])), 'no active handoff');
  });
  await test('screenshots answer for every agent after a live handoff (the screencast leaves a back tab unpainted)', async () => {
    // A second agent's tab is in front, so the first agent's tab is a back tab when its handoff ends.
    const other = (argv) => new Promise((res) => execFile(process.execPath, [CLI, ...argv, '--json'], { env: { ...ENV, SURF_AGENT: 'other' }, timeout: 60000 }, (e, so) => { try { res(JSON.parse(so)); } catch { res({ ok: false, error: String(e || so).slice(0, 200) }); } }));
    must(await S(['open', A('/volatile.html')]));
    must(await other(['open', A('/wall.html')]));
    has(must(await S(['handoff', 'nobody home', '--timeout', '2'])), 'timeout after 2s');
    for (const [who, run] of [['first', S], ['other', other], ['first', S]]) {
      const t = Date.now(), file = path.join(os.tmpdir(), `surf-after-handoff-${who}.png`);
      must(await Promise.race([run(['screenshot', file]), sleep(10000).then(() => ({ ok: false, error: `screenshot for the ${who} agent hung` }))]));
      if (fs.statSync(file).size < 2000) throw new Error(`screenshot for the ${who} agent is empty`);
    }
    must(await other(['tab', 'close']));
  });
  await test('live handoff starts while another agent is mid-command, and that agent keeps working during it', async () => {
    const as = (id) => (argv) => new Promise((res) => execFile(process.execPath, [CLI, ...argv, '--json'], { env: { ...ENV, SURF_AGENT: id }, timeout: 90000 }, (e, so) => { try { res({ ...JSON.parse(so), end: Date.now() }); } catch { res({ ok: false, error: String(e || so).slice(0, 300) }); } }));
    const me = as('applier'), busy = as('scanner');
    must(await me(['open', A('/volatile.html')]));
    must(await busy(['open', A('/plain.html')]));
    const long = busy(['wait', '4000']); // the scanner is mid-command for the next four seconds
    await sleep(500);
    const t0 = Date.now(), h = me(['handoff', 'press Verify', '--text', 'Verified OK', '--timeout', '60']);
    const v = await viewer();
    if (Date.now() - t0 > 3000) throw new Error('the handoff waited for the other agent');
    eq(must(await busy(['eval', 'return 6*7'])).trim(), '42', 'the other agent during the handoff:');
    must(await busy(['open', A('/login.html')])); // a new tab of another agent must not freeze the view
    await sleep(600);
    await vclick(v, 200, 230);
    const out = must(await h);
    has(out, 'done: text appeared "Verified OK"');
    must(await long); must(await busy(['tab', 'close'])); must(await me(['tab', 'close']));
  });
  await test('live handoff --gone, and other commands wait for it', async () => {
    must(await S(['open', A('/volatile.html')]));
    const h = S(['handoff', 'make it go', '--gone', '#go', '--timeout', '60']);
    const v = await viewer();
    let urlRes; const w = (async () => { await sleep(1200); urlRes = await S('url'); })();
    await sleep(2000);
    await vpost(v, '/input', { k: 'text', text: 'x' }); // harmless input, proves the view still takes it
    const cdp = await chromium.connectOverCDP(`http://127.0.0.1:${chromePort()}`); // the page removes its own button
    await cdp.contexts()[0].pages().find((p) => p.url().includes('volatile')).evaluate(() => document.getElementById('go').remove());
    await cdp.close();
    const hr = await h; await w;
    has(must(hr), 'done: #go disappeared');
    if (urlRes.end < hr.end - 150) throw new Error('url answered before the handoff ended');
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
    const h = S(['handoff', '--window', 'solve the captcha', '--url', '**/done', '--timeout', '90']);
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
    const h = S(['handoff', '--window', 'type the code', '--timeout', '90']);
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
    const h = S(['handoff', '--window', 'read the page', '--text', 'Verified OK', '--timeout', '90']);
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
    const h = S(['handoff', '--window', 'dismiss the widget', '--gone', '#widget', '--timeout', '90']);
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
    const h = S(['handoff', '--window', 'press the button', '--gone', '@' + m[1], '--timeout', '90']);
    await atBanner('/wall.html', async ({ page }) => {
      await sleep(800);
      await page.evaluate(() => document.querySelector('button[type=submit]').remove());
    });
    has(must(await h), 'disappeared');
  });
  await test('handoff timeout reports and returns to headless', async () => {
    await prepWall();
    const out = must(await S(['handoff', '--window', 'nobody home', '--timeout', '3']));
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
