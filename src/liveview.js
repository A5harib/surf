// Live view: the person works in the SAME headless tab, through a small window that shows it.
//
// The old handoff restarted Chrome with a window. That reloads every tab, and a page that keeps its state in the
// tab comes back empty (measured 2026-11-12: Indeed's apply form at /form/review-module is blank after a reload,
// so a person could never solve its CAPTCHA). Here nothing restarts and nothing reloads: Chrome's own screencast
// of the tab is streamed to a local page, and the person's mouse and keys are sent back as real input events.
// Other agents keep working meanwhile, since the browser never leaves headless.
//
// One HTTP server on 127.0.0.1, a random token in the URL, server-sent events out, small POSTs in. No dependency.
//
// Viewer modes (viewerMode below):
//   window  a small Chrome --app window opens on the person's desktop (the old default)
//   url     no window: the URL goes to viewer.json, the daemon's SSE bus (handoff-ready) and a desktop
//           notification, so a chat UI such as T3 Code can show or embed it. Default for agent sessions.
//   none    tests: server and viewer.json only, no window, no notification
//
// Surf's own Chrome may never load the viewer. A prompt-injected agent that could drive the tab to the
// viewer URL could press Done or type into the step meant for the person, so every request from surf's
// browser context to a live viewer origin is aborted while the viewer is up.
import { capture } from './shot.js';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';
import { findChrome } from './browser.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const optional = (f) => import(f).catch(() => ({}));
const { emit } = await optional('./events.js');
const fire = (type, data) => { try { emit?.(type, data); } catch {} };

export const BLOCKED_MSG = 'blocked: surf browser cannot navigate to its own liveview origin';

// Which viewer to use. --url-only and --window are the handoff's flags; SURF_VIEWER overrides the guess.
// SURF_VIEWER=none (the test mode) always wins. The guess: a terminal a person is watching gets a window,
// an agent or any non-TTY session gets a URL.
export function viewerMode({ window: win = false, urlOnly = false, env = process.env, tty = process.stdout.isTTY } = {}) {
  const v = String(env.SURF_VIEWER || '').toLowerCase();
  if (v === 'none') return 'none';
  if (urlOnly) return 'url';
  if (win || v === 'window') return 'window';
  if (v === 'url') return 'url';
  if (!tty || env.SURF_AGENT || env.T3_CODE || env.CLAUDECODE) return 'url';
  return 'window';
}

// Ports of the viewers running in this process. An origin is a viewer's when it is a loopback host on one of them.
const ACTIVE_PORTS = new Set();
export const activeOrigins = new Set();
const loopback = (h) => h === 'localhost' || h.endsWith('.localhost') || /^127\.\d+\.\d+\.\d+$/.test(h) || h === '0.0.0.0'
  || h === '[::1]' || h === '[::]' || /^\[::ffff:(7f[0-9a-f]{2}:[0-9a-f]{1,4}|127\.)/i.test(h);
export function isLiveviewOrigin(url) {
  if (!ACTIVE_PORTS.size) return false;
  let u;
  try { u = url instanceof URL ? url : new URL(String(url)); } catch { return false; }
  if (!/^(https?|wss?):$/.test(u.protocol)) return false;
  const port = u.port || (/^(https|wss):$/.test(u.protocol) ? '443' : '80');
  return ACTIVE_PORTS.has(port) && loopback(u.hostname.toLowerCase());
}

// Desktop notification, fire and forget. Text goes in through env or argv, never into a script string.
const clean = (t, n) => String(t ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, n);
export function notifyCommand(title, body, platform = process.platform) {
  title = clean(title, 64) || 'surf';
  body = clean(body, 240) || ' ';
  if (platform === 'win32') {
    const ps = 'Add-Type -AssemblyName System.Windows.Forms; Add-Type -AssemblyName System.Drawing; '
      + '$n = New-Object System.Windows.Forms.NotifyIcon; $n.Icon = [System.Drawing.SystemIcons]::Information; $n.Visible = $true; '
      + '$n.ShowBalloonTip(10000, $env:SURF_NOTIFY_TITLE, $env:SURF_NOTIFY_BODY, [System.Windows.Forms.ToolTipIcon]::Info); '
      + 'Start-Sleep -Seconds 10; $n.Dispose()';
    return { cmd: 'powershell.exe', args: ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass', '-Command', ps], env: { SURF_NOTIFY_TITLE: title, SURF_NOTIFY_BODY: body } };
  }
  if (platform === 'darwin') return { cmd: 'osascript', args: ['-e', 'on run argv', '-e', 'display notification (item 2 of argv) with title (item 1 of argv)', '-e', 'end run', title, body], env: {} };
  return { cmd: 'notify-send', args: ['--app-name=surf', '--', title, body], env: {} };
}
export function notifyEnabled({ notify = true, mode = 'url', env = process.env } = {}) {
  return notify !== false && mode !== 'none' && env.SURF_NOTIFY !== '0' && !env.SURF_OFFSCREEN && String(env.SURF_VIEWER || '').toLowerCase() !== 'none';
}
export function notify(title, body) {
  try {
    const c = notifyCommand(title, body);
    const p = spawn(c.cmd, c.args, { detached: true, stdio: 'ignore', windowsHide: true, env: { ...process.env, ...c.env } });
    p.on('error', () => {});
    p.unref();
    return true;
  } catch { return false; }
}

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
  if (d.end) { over = true; es.close(); const end = document.createElement('div'); end.id = 'end'; end.textContent = d.end; const br = document.createElement('br'); const note = document.createTextNode('You can close this tab.'); end.append(br, note); const w = document.getElementById('wrap'); w.textContent = ''; w.append(end); setTimeout(() => window.close(), 1200); }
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
// viewer: 'window' | 'url' | 'none' (default: viewerMode()). agent: the caller's id, for events. notify: false to stay quiet.
export async function start({ ctx, pages, first, msg, home, auto = false, viewer, agent = null, notify: wantNotify = true }) {
  const mode = ['window', 'url', 'none'].includes(viewer) ? viewer : viewerMode();
  const token = crypto.randomBytes(16).toString('hex');
  const st = { done: false, closed: false, seen: false, clients: new Set(), last: null, page: null, cdp: null, streaming: false, lastGone: 0, inputs: 0, blocked: 0, ended: false };
  const send = (obj) => { const line = `data: ${JSON.stringify(obj)}\n\n`; for (const r of st.clients) { try { r.write(line); } catch {} } };
  const tabsMsg = async () => { const ps = pages(); return { tabs: await Promise.all(ps.map((p) => p.title().catch(() => ''))), cur: Math.max(0, ps.indexOf(st.page)) }; };

  // Stop the screencast and wait for Chrome to say so before letting the session go.
  async function stopStream(c = st.cdp) {
    if (!c || !st.streaming) return;
    st.streaming = false;
    await Promise.race([c.send('Page.stopScreencast').catch(() => {}), sleep(1500)]);
  }

  async function startStream(page = st.page, c = st.cdp) {
    if (!page || !c || st.cdp !== c || st.streaming || st.ended || !st.clients.size) return;
    st.streaming = true;
    // Headless Chrome paints only the front tab once anything is screencast. Another agent's tab may be in front,
    // and then this one would send a single still and freeze.
    await c.send('Page.bringToFront').catch(() => {});
    const vp = await page.evaluate(() => [innerWidth, innerHeight]).catch(() => [1280, 800]);
    if (st.cdp !== c || st.ended || !st.clients.size) { st.streaming = false; return; }
    let got = false;
    const frame = (data) => { got = true; st.last = { f: data, w: vp[0], h: vp[1] }; send(st.last); };
    c._onFrame = frame;
    await c.send('Page.startScreencast', { format: 'jpeg', quality: 80, everyNthFrame: 1 }).catch(() => {});
    // The screencast only speaks when the page paints. Start from a still so the window is never empty.
    const shot = await capture(c, { format: 'jpeg', quality: 80 }).catch(() => null);
    if (shot && st.cdp === c && !got) frame(shot.data);
  }

  async function drop() {
    const c = st.cdp;
    if (!c) return;
    st.cdp = null;
    c._onFrame = null;
    await stopStream(c);
    await c.detach().catch(() => {});
  }

  async function show(page) {
    await drop();
    st.page = page;
    st.last = null;
    const c = st.cdp = await ctx.newCDPSession(page);
    c.on('Page.screencastFrame', (e) => {
      c.send('Page.screencastFrameAck', { sessionId: e.sessionId }).catch(() => {});
      if (st.cdp === c && c._onFrame) c._onFrame(e.data);
    });
    // Only run CDP screencast once a local browser actually opens the viewer, so a parallel remote viewer
    // or an unopened link pays zero screencast overhead and never fights over frames.
    if (st.clients.size) await startStream(page, c);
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
  const HOST_OK = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i;
  let origin = null;
  const server = http.createServer(async (req, res) => {
    if (!HOST_OK.test(req.headers.host || '')) { res.writeHead(403); return res.end(); }
    const u = new URL(req.url, 'http://x');
    if (u.searchParams.get('t') !== token) { res.writeHead(403); return res.end(); }
    // Input only from the viewer page itself (or a client that sends no Origin, like curl): a page elsewhere that
    // learned the token still cannot press Done.
    if (req.method === 'POST' && req.headers.origin && req.headers.origin !== origin) { res.writeHead(403); return res.end(); }
    if (u.pathname === '/') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }); return res.end(PAGE(msg, token, auto)); }
    if (u.pathname === '/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
      st.clients.add(res); st.seen = true; st.lastGone = 0;
      if (st.last) res.write(`data: ${JSON.stringify(st.last)}\n\n`);
      if (!st.streaming) startStream().catch(() => {});
      tabsMsg().then((t) => res.write(`data: ${JSON.stringify(t)}\n\n`)).catch(() => {});
      req.on('close', () => {
        st.clients.delete(res);
        if (!st.clients.size) {
          st.lastGone = Date.now();
          stopStream().catch(() => {});
        }
      });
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
  const port = String(server.address().port);
  origin = `http://127.0.0.1:${port}`;
  const url = `${origin}/?t=${token}`;

  // The guard goes up before the URL is shown anywhere.
  ACTIVE_PORTS.add(port); activeOrigins.add(origin);
  const guardMatch = (u) => isLiveviewOrigin(u);
  const guard = (route) => { st.blocked++; fire('liveview-blocked', { url: route.request().url(), agent, reason: BLOCKED_MSG }); return route.abort('blockedbyclient').catch(() => {}); };
  let guarded = false;
  try { await ctx.route(guardMatch, guard); guarded = true; } catch {}
  const unguard = async () => {
    ACTIVE_PORTS.delete(port); activeOrigins.delete(origin);
    if (guarded) { guarded = false; await ctx.unroute(guardMatch, guard).catch(() => {}); }
  };

  try { await show(first); } catch (e) { await unguard(); server.close(); throw e; }

  // The window: Chrome in app mode on a profile of its own, so it never fights the agent's browser for a lock.
  let win = null;
  if (mode === 'window') {
    try {
      const dir = path.join(home, 'viewer');
      fs.mkdirSync(dir, { recursive: true });
      const off = process.env.SURF_OFFSCREEN ? ['--window-position=-32000,-32000'] : [];
      win = spawn(findChrome(), [`--app=${url}`, `--user-data-dir=${dir}`, '--no-first-run', '--no-default-browser-check', '--window-size=1300,900', ...off], { detached: true, stdio: 'ignore' });
      win.on('error', () => { win = null; });
      win.unref();
    } catch { win = null; }
  }
  const vfile = path.join(home, 'viewer.json');
  try { fs.mkdirSync(home, { recursive: true }); fs.writeFileSync(vfile, JSON.stringify({ url, origin, pid: win?.pid || null, msg, agent, mode, t: Date.now() })); } catch {}
  fire('handoff-ready', { url, msg, agent, mode });
  if (mode !== 'window' && notifyEnabled({ notify: wantNotify, mode })) notify('surf needs you', `${msg}\nOpen ${url}`);

  return {
    url, origin, mode, state: st, show,
    get blocked() { return st.blocked; },
    // Another agent opening a tab takes the front, and a back tab stops painting. Cheap, so the handoff loop calls it every turn.
    front: () => (st.clients.size ? st.cdp?.send('Page.bringToFront').catch(() => {}) : undefined),
    // The window was open and has been gone for a moment (a reload reconnects within that moment).
    // In url mode a dropped stream proves nothing: a chat preview reloads, a person closes the tab and opens the
    // link again. There only the page's own "closed" beacon, Done or the timeout end the step.
    get closed() { return st.closed || (mode === 'window' && st.seen && !st.clients.size && st.lastGone && Date.now() - st.lastGone > 1500); },
    get done() { return st.done; },
    tabs: async () => send(await tabsMsg()),
    // goodbye: the line the viewer shows. reason: why the step ended, for the handoff-done event.
    async close(goodbye, reason) {
      if (st.ended) return;
      st.ended = true;
      send({ end: goodbye || 'Done.' });
      await drop();
      await sleep(st.clients.size ? 1500 : 0); // let the window read the goodbye and close itself
      for (const r of st.clients) { try { r.end(); } catch {} }
      server.close(); server.closeAllConnections?.();
      await unguard();
      if (win?.pid) { try { if (process.platform === 'win32') execFileSync('taskkill', ['/PID', String(win.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }); else process.kill(win.pid); } catch {} }
      // Another agent's handoff may have written its own viewer.json since; leave that one.
      try { if (JSON.parse(fs.readFileSync(vfile, 'utf8')).url === url) fs.unlinkSync(vfile); } catch {}
      fire('handoff-done', { reason: reason || (st.done ? 'done' : 'closed'), agent });
    },
  };
}
