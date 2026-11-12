// Live view: the person works in the SAME headless tab, through a small window that shows it.
//
// The old handoff restarted Chrome with a window. That reloads every tab, and a page that keeps its state in the
// tab comes back empty (measured 2026-11-12: Indeed's apply form at /form/review-module is blank after a reload,
// so a person could never solve its CAPTCHA). Here nothing restarts and nothing reloads: Chrome's own screencast
// of the tab is streamed to a local page, and the person's mouse and keys are sent back as real input events.
// Other agents keep working meanwhile, since the browser never leaves headless.
//
// One HTTP server on 127.0.0.1, a random token in the URL, server-sent events out, small POSTs in. No dependency.
import { capture } from './shot.js';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';
import { findChrome } from './browser.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const PAGE = (msg, token, auto) => `<!doctype html><meta charset="utf-8"><title>surf needs you</title>
<style>
  html,body{margin:0;height:100%;background:#14161a;color:#e8eaed;font:14px/1.4 system-ui,Segoe UI,sans-serif;overflow:hidden}
  #bar{display:flex;gap:12px;align-items:center;padding:8px 12px;background:#1f6feb;color:#fff}
  #msg{flex:1;font-weight:600} #tabs button,#done{font:inherit;border:0;border-radius:6px;padding:5px 12px;cursor:pointer}
  #tabs button{background:#ffffff26;color:#fff;max-width:180px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  #tabs button.on{background:#fff;color:#1f6feb} #done{background:#fff;color:#1f6feb;font-weight:600}
  #wrap{height:calc(100% - 42px);display:flex;justify-content:center;align-items:flex-start;overflow:auto}
  #v{display:block;max-width:100%;outline:0;cursor:default} #end{padding:40px;font-size:18px;text-align:center}
</style>
<div id="bar"><span id="msg"></span><span id="tabs"></span><button id="done">${auto ? 'Close' : 'Done'}</button></div>
<div id="wrap"><img id="v" tabindex="0" draggable="false" alt=""></div>
<script>
const T = ${JSON.stringify(token)}, v = document.getElementById('v');
document.getElementById('msg').textContent = ${JSON.stringify('surf needs you: ' + msg)};
let size = { w: 1280, h: 800 }, chain = Promise.resolve(), over = false;
const post = (path, body) => { chain = chain.then(() => fetch(path + '?t=' + T, { method: 'POST', body: JSON.stringify(body || {}), keepalive: true }).catch(() => {})); };
const es = new EventSource('/events?t=' + T);
es.onmessage = (e) => {
  const d = JSON.parse(e.data);
  if (d.f) { v.src = 'data:image/jpeg;base64,' + d.f; if (d.w) size = { w: d.w, h: d.h }; }
  if (d.tabs) { const el = document.getElementById('tabs'); el.textContent = ''; if (d.tabs.length > 1) d.tabs.forEach((t, i) => { const b = document.createElement('button'); b.textContent = t || 'tab ' + (i + 1); b.className = i === d.cur ? 'on' : ''; b.onclick = () => post('/tab', { n: i }); el.append(b); }); }
  if (d.end) { over = true; es.close(); document.getElementById('wrap').innerHTML = '<div id="end">' + d.end + '<br>You can close this window.</div>'; setTimeout(() => window.close(), 1200); }
};
const mods = (e) => (e.altKey ? 1 : 0) | (e.ctrlKey ? 2 : 0) | (e.metaKey ? 4 : 0) | (e.shiftKey ? 8 : 0);
const at = (e) => { const r = v.getBoundingClientRect(); return { x: (e.clientX - r.left) * size.w / r.width, y: (e.clientY - r.top) * size.h / r.height }; };
const BTN = ['left', 'middle', 'right'];
let lastMove = 0, held = 0;
v.addEventListener('mousedown', (e) => { e.preventDefault(); v.focus(); held |= 1 << e.button; post('/input', { k: 'mouse', type: 'mousePressed', ...at(e), button: BTN[e.button], buttons: e.buttons, clickCount: e.detail || 1, modifiers: mods(e) }); });
addEventListener('mouseup', (e) => { if (!(held & (1 << e.button))) return; held &= ~(1 << e.button); post('/input', { k: 'mouse', type: 'mouseReleased', ...at(e), button: BTN[e.button], buttons: e.buttons, clickCount: e.detail || 1, modifiers: mods(e) }); });
addEventListener('mousemove', (e) => { if (e.target !== v && !held) return; const now = performance.now(); if (now - lastMove < 25) return; lastMove = now; post('/input', { k: 'mouse', type: 'mouseMoved', ...at(e), button: held ? 'left' : 'none', buttons: e.buttons, modifiers: mods(e) }); });
v.addEventListener('wheel', (e) => { e.preventDefault(); post('/input', { k: 'mouse', type: 'mouseWheel', ...at(e), deltaX: e.deltaX, deltaY: e.deltaY, modifiers: mods(e) }); }, { passive: false });
v.addEventListener('contextmenu', (e) => e.preventDefault());
const key = (type) => (e) => {
  if (over || e.target.tagName === 'BUTTON') return;
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'v') return; // let the paste event carry the text
  e.preventDefault();
  const text = type === 'keyDown' && !e.ctrlKey && !e.metaKey ? (e.key.length === 1 ? e.key : e.key === 'Enter' ? '\\r' : '') : '';
  post('/input', { k: 'key', type, key: e.key, code: e.code, vk: e.keyCode, text, modifiers: mods(e) });
};
addEventListener('keydown', key('keyDown')); addEventListener('keyup', key('keyUp'));
addEventListener('paste', (e) => { const t = e.clipboardData.getData('text'); if (t) { e.preventDefault(); post('/input', { k: 'text', text: t }); } });
document.getElementById('done').onclick = () => post('/done');
addEventListener('pagehide', () => { if (!over) navigator.sendBeacon('/closed?t=' + T); });
v.focus();
</script>`;

// ctx: the Playwright context. pages(): the tabs to offer. first: the tab to show. home: where the viewer keeps its own profile.
export async function start({ ctx, pages, first, msg, home, auto = false }) {
  const token = crypto.randomBytes(16).toString('hex');
  const st = { done: false, closed: false, seen: false, clients: new Set(), last: null, page: null, cdp: null, lastGone: 0, inputs: 0 };
  const send = (obj) => { const line = `data: ${JSON.stringify(obj)}\n\n`; for (const r of st.clients) { try { r.write(line); } catch {} } };
  const tabsMsg = async () => { const ps = pages(); return { tabs: await Promise.all(ps.map((p) => p.title().catch(() => ''))), cur: Math.max(0, ps.indexOf(st.page)) }; };

  // Stop the screencast and wait for Chrome to say so before letting the session go.
  async function drop() {
    const c = st.cdp;
    if (!c) return;
    st.cdp = null;
    await Promise.race([c.send('Page.stopScreencast').catch(() => {}), sleep(1500)]);
    await c.detach().catch(() => {});
  }

  async function show(page) {
    await drop();
    st.page = page;
    const c = st.cdp = await ctx.newCDPSession(page);
    // Headless Chrome paints only the front tab once anything is screencast. Another agent's tab may be in front,
    // and then this one would send a single still and freeze.
    await c.send('Page.bringToFront').catch(() => {});
    const vp = await page.evaluate(() => [innerWidth, innerHeight]).catch(() => [1280, 800]);
    let got = false;
    const frame = (data) => { got = true; st.last = { f: data, w: vp[0], h: vp[1] }; send(st.last); };
    c.on('Page.screencastFrame', (e) => { c.send('Page.screencastFrameAck', { sessionId: e.sessionId }).catch(() => {}); if (st.cdp === c) frame(e.data); });
    await c.send('Page.startScreencast', { format: 'jpeg', quality: 80, everyNthFrame: 1 }).catch(() => {});
    // The screencast only speaks when the page paints. Start from a still so the window is never empty.
    const shot = await capture(c, { format: 'jpeg', quality: 80 }).catch(() => null);
    if (shot && st.cdp === c && !got) frame(shot.data);
    send(await tabsMsg());
  }

  async function input(d) {
    const c = st.cdp;
    if (!c) return;
    st.inputs++;
    if (d.k === 'mouse') await c.send('Input.dispatchMouseEvent', { type: d.type, x: d.x, y: d.y, button: d.button || 'none', buttons: d.buttons || 0, clickCount: d.clickCount || 0, deltaX: d.deltaX || 0, deltaY: d.deltaY || 0, modifiers: d.modifiers || 0 });
    else if (d.k === 'key') await c.send('Input.dispatchKeyEvent', { type: d.type === 'keyUp' ? 'keyUp' : d.text ? 'keyDown' : 'rawKeyDown', key: d.key, code: d.code, windowsVirtualKeyCode: d.vk, nativeVirtualKeyCode: d.vk, text: d.text || undefined, modifiers: d.modifiers || 0 });
    else if (d.k === 'text') await c.send('Input.insertText', { text: String(d.text).slice(0, 20000) });
  }

  const body = (req) => new Promise((res) => { let b = ''; req.on('data', (c) => { b += c; if (b.length > 1e6) req.destroy(); }); req.on('end', () => { try { res(JSON.parse(b || '{}')); } catch { res({}); } }); });
  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://x');
    if (u.searchParams.get('t') !== token) { res.writeHead(403); return res.end(); }
    if (u.pathname === '/') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }); return res.end(PAGE(msg, token, auto)); }
    if (u.pathname === '/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
      st.clients.add(res); st.seen = true; st.lastGone = 0;
      if (st.last) res.write(`data: ${JSON.stringify(st.last)}\n\n`);
      tabsMsg().then((t) => res.write(`data: ${JSON.stringify(t)}\n\n`)).catch(() => {});
      req.on('close', () => { st.clients.delete(res); if (!st.clients.size) st.lastGone = Date.now(); });
      return;
    }
    if (req.method !== 'POST') { res.writeHead(404); return res.end(); }
    const d = await body(req);
    try {
      if (u.pathname === '/input') await input(d);
      else if (u.pathname === '/tab') { const p = pages()[d.n]; if (p && p !== st.page) await show(p); }
      else if (u.pathname === '/done') st.done = true;
      else if (u.pathname === '/closed') st.closed = true;
    } catch {}
    res.writeHead(204); res.end();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}/?t=${token}`;
  await show(first);

  // The window: Chrome in app mode on a profile of its own, so it never fights the agent's browser for a lock.
  let win = null;
  if (process.env.SURF_VIEWER !== 'none') {
    try {
      const dir = path.join(home, 'viewer');
      fs.mkdirSync(dir, { recursive: true });
      const off = process.env.SURF_OFFSCREEN ? ['--window-position=-32000,-32000'] : [];
      win = spawn(findChrome(), [`--app=${url}`, `--user-data-dir=${dir}`, '--no-first-run', '--no-default-browser-check', '--window-size=1300,900', ...off], { detached: true, stdio: 'ignore' });
      win.on('error', () => { win = null; });
      win.unref();
    } catch { win = null; }
  }
  try { fs.writeFileSync(path.join(home, 'viewer.json'), JSON.stringify({ url, pid: win?.pid || null, t: Date.now() })); } catch {}

  return {
    url, state: st, show,
    // Another agent opening a tab takes the front, and a back tab stops painting. Cheap, so the handoff loop calls it every turn.
    front: () => st.cdp?.send('Page.bringToFront').catch(() => {}),
    // The window was open and has been gone for a moment (a reload reconnects within that moment).
    get closed() { return st.closed || (st.seen && !st.clients.size && st.lastGone && Date.now() - st.lastGone > 1500); },
    get done() { return st.done; },
    tabs: async () => send(await tabsMsg()),
    async close(reason) {
      send({ end: reason || 'Done.' });
      await drop();
      await sleep(st.clients.size ? 1500 : 0); // let the window read the goodbye and close itself
      for (const r of st.clients) { try { r.end(); } catch {} }
      server.close(); server.closeAllConnections?.();
      if (win?.pid) { try { if (process.platform === 'win32') execFileSync('taskkill', ['/PID', String(win.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }); else process.kill(win.pid); } catch {} }
      try { fs.unlinkSync(path.join(home, 'viewer.json')); } catch {}
    },
  };
}
