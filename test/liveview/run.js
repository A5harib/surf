// Live view in url mode: no OS window, the URL in viewer.json and on the SSE bus, input over HTTP,
// and surf's own Chrome refused at the viewer's origin. Runs liveview.start() in process against a
// headless Chrome of its own and a temp SURF_HOME, so it never touches home/.
//   node test/liveview/run.js
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

const HOME = path.join(os.tmpdir(), `surf-liveview-test-${process.pid}`);
fs.mkdirSync(HOME, { recursive: true });
process.env.SURF_HOME = HOME;
process.env.SURF_VIEWER = 'url';
process.env.SURF_NOTIFY = '0'; // no desktop balloons from a test

const { chromium } = await import('playwright-core');
const { findChrome } = await import('../../src/browser.js');
const liveview = await import('../../src/liveview.js');
const events = await import('../../src/events.js');

let pass = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); pass++; console.log(`  ok   ${name}`); }
  catch (e) { failed++; console.log(`  FAIL ${name}\n       ${String(e?.stack || e).split('\n').slice(0, 4).join('\n       ')}`); }
}
const eq = (a, b, msg = '') => { if (a !== b) throw new Error(`${msg} expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`); };
const ok = (v, msg) => { if (!v) throw new Error(msg); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const vfile = path.join(HOME, 'viewer.json');
const post = (url, p, body, headers = {}) => fetch(url.replace('/?t=', `${p}?t=`), { method: 'POST', body: JSON.stringify(body || {}), headers });

// A target page that records trusted clicks, so input through the viewer can be seen landing.
const site = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html' });
  res.end('<!doctype html><body style="margin:0"><button id="b" style="position:absolute;left:0;top:0;width:400px;height:200px">press</button><script>window.hits=[];document.getElementById("b").onclick=(e)=>hits.push(e.isTrusted)</script>');
});
await new Promise((r) => site.listen(0, '127.0.0.1', r));
const SITE = `http://127.0.0.1:${site.address().port}/`;

const browser = await chromium.launch({ executablePath: findChrome(), headless: true });
const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
const page = await ctx.newPage();
await page.goto(SITE);

try {
  await test('viewerMode: flags, SURF_VIEWER and the agent/TTY guess', async () => {
    const m = (o, env, tty = true) => liveview.viewerMode({ ...o, env, tty });
    eq(m({}, {}, true), 'window', 'a terminal with no agent env:');
    eq(m({}, {}, false), 'url', 'non-TTY:');
    eq(m({}, { CLAUDECODE: '1' }), 'url', 'CLAUDECODE:');
    eq(m({}, { T3_CODE: '1' }), 'url', 'T3_CODE:');
    eq(m({}, { SURF_AGENT: 'x' }), 'url', 'SURF_AGENT:');
    eq(m({ window: true }, { CLAUDECODE: '1' }, false), 'window', 'explicit window:');
    eq(m({}, { SURF_VIEWER: 'window' }, false), 'window', 'SURF_VIEWER=window:');
    eq(m({ urlOnly: true }, { SURF_VIEWER: 'window' }), 'url', '--url-only beats SURF_VIEWER=window:');
    eq(m({ window: true, urlOnly: true }, { SURF_VIEWER: 'none' }), 'none', 'SURF_VIEWER=none always wins:');
  });

  await test('notifications: off in tests and with --no-notify, text passed as data not script', async () => {
    eq(liveview.notifyEnabled({ env: {} }), true);
    eq(liveview.notifyEnabled({ env: { SURF_NOTIFY: '0' } }), false, 'SURF_NOTIFY=0:');
    eq(liveview.notifyEnabled({ env: { SURF_OFFSCREEN: '1' } }), false, 'SURF_OFFSCREEN:');
    eq(liveview.notifyEnabled({ env: { SURF_VIEWER: 'none' } }), false, 'SURF_VIEWER=none:');
    eq(liveview.notifyEnabled({ env: {}, notify: false }), false, '--no-notify:');
    const evil = "x'; Remove-Item C:\\ -Recurse; '";
    const w = liveview.notifyCommand('t', evil, 'win32');
    ok(!w.args.join(' ').includes('Remove-Item'), 'message leaked into the PowerShell script');
    eq(w.env.SURF_NOTIFY_BODY, evil);
    const mac = liveview.notifyCommand('t', 'b', 'darwin'); eq(mac.cmd, 'osascript'); eq(mac.args.at(-1), 'b');
    const lin = liveview.notifyCommand('t', '-b', 'linux'); eq(lin.cmd, 'notify-send'); ok(lin.args.indexOf('--') < lin.args.indexOf('-b'), 'notify-send body not after --');
  });

  const before = events.recent(500).length;
  const view = await liveview.start({ ctx, pages: () => ctx.pages(), first: page, msg: 'press the button', home: HOME, agent: 'tester' });

  await test('url mode: server up, viewer.json has the url, no viewer Chrome', async () => {
    eq(view.mode, 'url');
    const v = JSON.parse(fs.readFileSync(vfile, 'utf8'));
    eq(v.url, view.url); eq(v.origin, view.origin); eq(v.mode, 'url'); eq(v.agent, 'tester'); eq(v.msg, 'press the button');
    eq(v.pid, null, 'a viewer process was spawned:');
    ok(!fs.existsSync(path.join(HOME, 'viewer')), 'the viewer Chrome profile dir was created');
    const html = await (await fetch(view.url)).text();
    ok(html.includes('surf needs you: press the button'), 'viewer page missing the message');
    eq((await fetch(view.url.replace(/t=\w+/, 't=wrong'))).status, 403, 'wrong token:');
  });

  await test('handoff-ready went out on the SSE bus', async () => {
    const ready = events.recent(500).slice(before).filter((e) => e.type === 'handoff-ready');
    eq(ready.length, 1);
    eq(ready[0].url, view.url); eq(ready[0].agent, 'tester'); eq(ready[0].mode, 'url'); eq(ready[0].msg, 'press the button');
  });

  await test('/input lands as a trusted click, a cross-origin POST is refused, /done ends it', async () => {
    for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) {
      eq((await post(view.url, '/input', { k: 'mouse', type, x: 100, y: 100, button: type === 'mouseMoved' ? 'none' : 'left', buttons: type === 'mousePressed' ? 1 : 0, clickCount: 1 })).status, 204);
    }
    await sleep(200);
    eq(JSON.stringify(await page.evaluate(() => window.hits)), '[true]', 'click through the viewer:');
    eq((await post(view.url, '/done', {}, { origin: 'https://evil.example' })).status, 403, 'cross-origin /done:');
    eq(view.done, false, 'a cross-origin POST pressed Done');
    eq((await post(view.url, '/done')).status, 204);
    eq(view.done, true);
  });

  await test('surf\'s own Chrome cannot load its liveview origin, an outside client can', async () => {
    ok(liveview.isLiveviewOrigin(view.url) && liveview.activeOrigins.has(view.origin), 'origin not registered');
    const port = new URL(view.url).port;
    for (const u of [view.url, `http://localhost:${port}/?t=x`, `http://127.0.0.1:${port}/done`, `http://2130706433:${port}/`]) {
      ok(liveview.isLiveviewOrigin(u), `isLiveviewOrigin missed ${u}`);
      let err = null;
      await page.goto(u, { timeout: 5000 }).catch((e) => { err = e; });
      ok(err && /ERR_BLOCKED_BY_CLIENT/.test(err.message), `goto ${u} was not blocked: ${err?.message || 'loaded ' + page.url()}`);
    }
    ok(!liveview.isLiveviewOrigin(SITE), 'an unrelated loopback port counted as the viewer');
    // A page's own fetch and a popup are the same context, so they are refused too.
    // (A refused navigation commits Chrome's error page a beat later, so let it settle first.)
    for (let i = 0; i < 5; i++) { await sleep(200); if (await page.goto(SITE).then(() => true, () => false)) break; }
    const r = await page.evaluate((u) => fetch(u.replace('/?t=', '/done?t='), { method: 'POST' }).then((x) => 'status ' + x.status, (e) => 'refused ' + e.name), view.url);
    ok(r.startsWith('refused'), `in-page fetch to the viewer got through: ${r}`);
    const pop = await ctx.newPage();
    let err = null;
    await pop.goto(view.url, { timeout: 5000 }).catch((e) => { err = e; });
    ok(err, 'a new tab loaded the viewer'); await pop.close();
    ok(view.blocked >= 6, `blocked counter ${view.blocked}`);
    eq((await fetch(view.url)).status, 200, 'Node fetch (outside surf) was refused:');
  });

  await test('close: handoff-done event, viewer.json gone, server down, guard lifted', async () => {
    const url = view.url;
    await view.close('bye', 'done: the person pressed Done');
    ok(!fs.existsSync(vfile), 'viewer.json left behind');
    let down = false;
    await fetch(url).catch(() => { down = true; });
    ok(down, 'server still answering');
    ok(!liveview.isLiveviewOrigin(url) && !liveview.activeOrigins.size, 'origin still registered');
    const done = events.recent(500).slice(before).filter((e) => e.type === 'handoff-done');
    eq(done.length, 1); eq(done[0].reason, 'done: the person pressed Done'); eq(done[0].agent, 'tester');
    await view.close('again'); // idempotent
    eq(events.recent(500).slice(before).filter((e) => e.type === 'handoff-done').length, 1, 'second close emitted again:');
    // The route is gone: a fresh server on any port loads fine in surf's Chrome.
    await page.goto(SITE); eq(await page.evaluate(() => document.getElementById('b')?.textContent), 'press');
  });

  await test('SURF_VIEWER=none still works the old way (server and viewer.json, no window)', async () => {
    process.env.SURF_VIEWER = 'none';
    const v2 = await liveview.start({ ctx, pages: () => ctx.pages(), first: page, msg: 'm', home: HOME });
    try {
      eq(v2.mode, 'none'); eq(JSON.parse(fs.readFileSync(vfile, 'utf8')).pid, null);
      eq((await fetch(v2.url)).status, 200);
    } finally { await v2.close(); process.env.SURF_VIEWER = 'url'; }
    ok(!fs.existsSync(vfile), 'viewer.json left behind');
  });
} finally {
  await browser.close().catch(() => {});
  site.close();
  fs.rmSync(HOME, { recursive: true, force: true });
}

console.log(`\n${pass} passed, ${failed} failed`);
process.exitCode = failed ? 1 : 0;
