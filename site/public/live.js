// The live view: one tab of a profile on a paired computer, drawn from its screencast, driven by taps and keys.
//
// Coordinates: the remote page is meta.w x meta.h CSS pixels. The canvas is that size in CSS pixels and is shown
// with transform translate(ox, oy) scale(s) inside #stage. A point on screen maps to page pixel
// ((clientX - stage.left - ox) / s, (clientY - stage.top - oy) / s).
//
// Gestures: tap clicks. One finger drags the view while it is zoomed in, and scrolls the page once the view
// reaches its edge. Two fingers pinch to zoom around their midpoint. Fit resets the zoom.
const $ = (id) => document.getElementById(id);
const P = new URLSearchParams(location.search);
const deviceId = P.get('device') || '', profile = P.get('profile') || 'default', takeoverParam = P.get('takeover') || '';
// ?url= asks to open an address. Nothing loads until the person presses Open on the bar that shows it, so a
// crafted link cannot drive the logged-in browser on its own. A takeover link ignores it.
const openParam = takeoverParam ? null : P.get('url');
let openWant = null;

const stage = $('stage'), canvas = $('screen'), g = canvas.getContext('2d', { alpha: false });
let ws = null, refreshTimer = null, retryTimer = null, connecting = false, lastAuthAt = 0, retry = 0, ended = false, remoteTakeover = null, hello = null, browser = 'up';
let meta = { w: 0, h: 0 }, view = { s: 1, ox: 0, oy: 0 }, fit = 1, tabs = [], cur = null, deviceName = '';
let phoneLayout = localStorage.getItem('surf.layout') ? localStorage.getItem('surf.layout') === '1' : matchMedia('(max-width: 700px)').matches;

const send = (o) => { if (ws && ws.readyState === 1) ws.send(JSON.stringify(o)); };

// ---- cover, status ----
function cover(title, text = '', actions = []) {
  $('cover').hidden = !title;
  $('covertitle').textContent = title || '';
  $('covertext').textContent = text;
  const box = $('coveractions');
  box.textContent = '';
  for (const a of actions) {
    const el = document.createElement(a.href ? 'a' : 'button');
    el.className = 'btn' + (a.primary ? ' primary' : '');
    el.textContent = a.label;
    if (a.href) el.href = a.href; else el.onclick = a.onclick;
    box.append(el);
  }
}
const chip = (text, on) => { $('chip').textContent = text; $('chip').className = 'chip' + (on ? ' on' : ''); };

// ---- connection ----
async function token(refresh) {
  return api('live/token', refresh ? { deviceId, profile, refresh: true, remoteTakeover } : { deviceId, profile, takeover: takeoverParam || undefined });
}

function scheduleReconnect(title, why) {
  if (ended) return;
  clearTimeout(retryTimer);
  retry = Math.min(retry + 1, 6);
  const wait = Math.min(1000 * 2 ** (retry - 1), 15000);
  cover(title, `${why} Trying again in ${Math.round(wait / 1000)} s.`, [{ label: 'Try now', primary: true, onclick: () => { clearTimeout(retryTimer); retryTimer = null; connect(); } }, { label: 'Dashboard', href: '/' }]);
  retryTimer = setTimeout(() => { retryTimer = null; connect(); }, wait);
}

async function refreshLiveToken() {
  if (!ws || ws.readyState !== 1) return;
  try {
    const n = await token(true);
    send({ t: 'auth', token: n.token });
    lastAuthAt = Date.now();
  } catch (e) {
    if (e.status === 401) location.replace('/v1/auth/google?next=' + encodeURIComponent(location.pathname + location.search));
  }
}

async function connect() {
  if (ended || connecting) return;
  clearTimeout(retryTimer);
  retryTimer = null;
  connecting = true;
  chip('connecting');
  let t;
  try { t = await token(false); } catch (e) {
    connecting = false;
    if (e.status === 401) { location.replace('/v1/auth/google?next=' + encodeURIComponent(location.pathname + location.search)); return; }
    chip('offline');
    if (e.status === 404) {
      cover('Computer not paired', e.message, [{ label: 'Dashboard', href: '/', primary: true }]);
      return;
    }
    scheduleReconnect('Waiting for computer', e.message || 'Could not reach the computer.');
    return;
  }
  connecting = false;
  remoteTakeover = t.takeover;
  deviceName = t.device;
  if (takeoverParam && !t.takeover) {
    cover('This takeover has ended', 'The agent is not waiting on it any more. You can still open the browser from the dashboard.', [{ label: 'Dashboard', href: '/', primary: true }]);
    return;
  }
  ws = new WebSocket(wsUrl(t.url), ['surf.v1', 'tok.' + t.token]);
  ws.binaryType = 'blob';
  ws.onopen = () => {
    retry = 0;
    lastAuthAt = Date.now();
    chip('live', true);
    clearInterval(refreshTimer);
    refreshTimer = setInterval(refreshLiveToken, 45000);
    if (phoneLayout) sendLayout();
    if (openWant) { send({ t: 'newtab', url: openWant }); openWant = null; }
  };
  ws.onmessage = (e) => (typeof e.data === 'string' ? onText(JSON.parse(e.data)) : onFrame(e.data));
  ws.onclose = (e) => {
    clearInterval(refreshTimer);
    ws = null;
    if (ended) return;
    chip('offline');
    const why = e.code === 4401 ? 'Live token expired.' : e.code === 1001 ? 'The computer went offline.' : e.code === 1012 ? 'The browser on the computer went away.' : 'The connection dropped.';
    scheduleReconnect('Reconnecting', why);
  };
}

function wake() {
  if (ended || !deviceId) return;
  if (ws && ws.readyState === 1) {
    if (Date.now() - lastAuthAt > 30000) refreshLiveToken();
    return;
  }
  if (!ws && !connecting) { retry = 0; connect(); }
}
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') wake(); });
addEventListener('online', wake);

function onText(d) {
  if (d.t === 'hello') {
    hello = d;
    if (d.takeover) {
      $('banner').hidden = false;
      $('tmsg').textContent = d.takeover.msg;
      $('tmeta').textContent = `${deviceName} · ${d.profile}${d.takeover.agent ? ' · agent ' + d.takeover.agent : ''} · waiting since ${ago(d.takeover.since)}`;
    }
  } else if (d.t === 'state') {
    browser = d.browser;
    if (d.browser === 'up') { if (!meta.w) cover('Loading the page'); else cover(null); }
    else if (d.browser === 'starting') cover('Starting the browser');
    else if (d.browser === 'person') cover('A window is open on the computer', 'Someone opened the browser there with "surf show". Close that window on the computer to use the live view.');
    else cover('This browser is stopped', `The ${profile} profile is not running on ${deviceName}.`, [{ label: 'Start it', primary: true, onclick: () => send({ t: 'start' }) }, { label: 'Dashboard', href: '/' }]);
  } else if (d.t === 'meta') {
    const first = !meta.w || meta.w !== d.w;
    meta = { w: d.w, h: d.h };
    canvas.style.width = meta.w + 'px';
    canvas.style.height = meta.h + 'px';
    measure(first);
  } else if (d.t === 'page') {
    if (document.activeElement !== $('url')) $('url').value = d.url;
    $('back').disabled = !d.back;
    $('fwd').disabled = !d.fwd;
    document.title = (d.title || 'surf') + ' · live';
  } else if (d.t === 'tabs') {
    tabs = d.tabs; cur = d.cur;
    $('ntabs').textContent = tabs.length;
    if (!$('sheet').hidden) drawTabs();
  } else if (d.t === 'handedback') {
    finish('Handed back', 'The agent has the tab again and carries on from here.');
  } else if (d.t === 'ended') {
    finish('This step has ended', d.msg);
  } else if (d.t === 'err') toast(d.msg);
}

function finish(title, text) {
  ended = true;
  $('banner').hidden = true;
  cover(title, text, [{ label: 'Dashboard', href: '/', primary: true }, { label: 'Keep watching', onclick: () => { location.href = '/live.html?device=' + encodeURIComponent(deviceId) + '&profile=' + encodeURIComponent(profile); } }]);
  try { ws?.close(); } catch {}
}

let drawing = false, pending = null;
async function onFrame(blob) {
  if (drawing) { pending = blob; return; }
  drawing = true;
  try {
    const bmp = await createImageBitmap(blob);
    if (canvas.width !== bmp.width || canvas.height !== bmp.height) { canvas.width = bmp.width; canvas.height = bmp.height; }
    g.drawImage(bmp, 0, 0);
    bmp.close?.();
    if (browser === 'up' && !$('cover').hidden && !ended) cover(null);
  } catch {}
  send({ t: 'ack' });
  drawing = false;
  if (pending) { const b = pending; pending = null; onFrame(b); }
}

// ---- view transform ----
function measure(reset) {
  const r = stage.getBoundingClientRect();
  if (!meta.w || !r.width) return;
  fit = r.width / meta.w;
  if (reset || view.s < fit) view = { s: fit, ox: 0, oy: 0 };
  clampView();
  apply();
}
function bounds() {
  const r = stage.getBoundingClientRect(), W = meta.w * view.s, H = meta.h * view.s;
  return { r, W, H, minX: Math.min(0, r.width - W), maxX: W <= r.width ? (r.width - W) / 2 : 0, minY: Math.min(0, r.height - H), maxY: 0 };
}
function clampView() {
  const b = bounds();
  if (b.W <= b.r.width) view.ox = b.maxX; else view.ox = Math.min(b.maxX, Math.max(b.minX, view.ox));
  view.oy = Math.min(b.maxY, Math.max(b.minY, view.oy));
}
const apply = () => { canvas.style.transform = `translate(${view.ox}px, ${view.oy}px) scale(${view.s})`; };
function toPage(cx, cy) {
  const r = stage.getBoundingClientRect();
  return { x: (cx - r.left - view.ox) / view.s, y: (cy - r.top - view.oy) / view.s };
}

// A drag: the view moves first; what is left over scrolls the page.
let scrollAcc = { dx: 0, dy: 0 }, scrollAt = null, scrollTimer = null;
function pan(dx, dy, at) {
  const b = bounds();
  const nx = Math.min(b.W <= b.r.width ? b.maxX : b.maxX, Math.max(b.W <= b.r.width ? b.maxX : b.minX, view.ox + dx));
  const ny = Math.min(b.maxY, Math.max(b.minY, view.oy + dy));
  const restX = view.ox + dx - nx, restY = view.oy + dy - ny;
  view.ox = nx; view.oy = ny;
  apply();
  if (restX || restY) {
    scrollAcc.dx -= restX / view.s;
    scrollAcc.dy -= restY / view.s;
    scrollAt = at;
    if (!scrollTimer) scrollTimer = setTimeout(flushScroll, 33);
  }
}
function flushScroll() {
  scrollTimer = null;
  if (!scrollAcc.dx && !scrollAcc.dy) return;
  const p = toPage(scrollAt.x, scrollAt.y);
  send({ t: 'wheel', x: Math.max(0, Math.min(meta.w - 1, p.x)), y: Math.max(0, Math.min(meta.h - 1, p.y)), dx: Math.round(scrollAcc.dx), dy: Math.round(scrollAcc.dy) });
  scrollAcc = { dx: 0, dy: 0 };
}

function ripple(cx, cy) {
  const r = stage.getBoundingClientRect(), el = document.createElement('div');
  el.className = 'ripple';
  el.style.left = cx - r.left + 'px';
  el.style.top = cy - r.top + 'px';
  stage.append(el);
  setTimeout(() => el.remove(), 500);
}

// ---- pointer gestures ----
const pts = new Map();
let one = null, pinch = null, wasPinch = false, fling = null;
stage.addEventListener('pointerdown', (e) => {
  if (!$('cover').hidden) return;
  stage.setPointerCapture(e.pointerId);
  cancelAnimationFrame(fling);
  pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
  if (pts.size === 1) { one = { x0: e.clientX, y0: e.clientY, x: e.clientX, y: e.clientY, t0: performance.now(), moved: false, v: { x: 0, y: 0 }, tl: performance.now() }; wasPinch = false; }
  if (pts.size === 2) {
    const [a, b] = [...pts.values()];
    pinch = { d: Math.hypot(a.x - b.x, a.y - b.y) || 1, mx: (a.x + b.x) / 2, my: (a.y + b.y) / 2, s: view.s, ox: view.ox, oy: view.oy };
    wasPinch = true;
  }
});
stage.addEventListener('pointermove', (e) => {
  if (!pts.has(e.pointerId)) return;
  pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
  if (pts.size >= 2 && pinch) {
    const [a, b] = [...pts.values()];
    const r = stage.getBoundingClientRect();
    const d = Math.hypot(a.x - b.x, a.y - b.y) || 1, mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2;
    const s = Math.min(fit * 6, Math.max(fit, pinch.s * d / pinch.d));
    // The page point under the first midpoint stays under the fingers.
    const px = (pinch.mx - r.left - pinch.ox) / pinch.s, py = (pinch.my - r.top - pinch.oy) / pinch.s;
    view = { s, ox: mx - r.left - px * s, oy: my - r.top - py * s };
    clampView();
    apply();
    return;
  }
  if (!one || wasPinch) return;
  const dx = e.clientX - one.x, dy = e.clientY - one.y, now = performance.now();
  if (!one.moved && Math.hypot(e.clientX - one.x0, e.clientY - one.y0) > 8) one.moved = true;
  if (one.moved) {
    pan(dx, dy, { x: e.clientX, y: e.clientY });
    const dt = Math.max(1, now - one.tl);
    one.v = { x: 0.7 * (dx / dt) + 0.3 * one.v.x, y: 0.7 * (dy / dt) + 0.3 * one.v.y };
  }
  one.x = e.clientX; one.y = e.clientY; one.tl = now;
});
const up = (e) => {
  if (!pts.has(e.pointerId)) return;
  pts.delete(e.pointerId);
  if (pts.size < 2) pinch = null;
  if (pts.size > 0) return;
  if (one && !wasPinch) {
    if (!one.moved && performance.now() - one.t0 < 800) {
      const p = toPage(one.x0, one.y0);
      if (p.x >= 0 && p.y >= 0 && p.x < meta.w && p.y < meta.h) { send({ t: 'tap', x: Math.round(p.x * 10) / 10, y: Math.round(p.y * 10) / 10 }); ripple(one.x0, one.y0); kbReset(); }
    } else if (one.moved && Math.hypot(one.v.x, one.v.y) > 0.35) {
      let v = { ...one.v }, at = { x: one.x, y: one.y };
      const step = () => { v = { x: v.x * 0.93, y: v.y * 0.93 }; pan(v.x * 16, v.y * 16, at); if (Math.hypot(v.x, v.y) > 0.05) fling = requestAnimationFrame(step); };
      fling = requestAnimationFrame(step);
    }
  }
  one = null;
};
stage.addEventListener('pointerup', up);
stage.addEventListener('pointercancel', up);
stage.addEventListener('wheel', (e) => { e.preventDefault(); const p = toPage(e.clientX, e.clientY); send({ t: 'wheel', x: p.x, y: p.y, dx: e.deltaX, dy: e.deltaY }); }, { passive: false });
stage.addEventListener('contextmenu', (e) => e.preventDefault());

// ---- typing ----
// The phone keyboard types into a hidden textarea. Each change is diffed against what was already sent, so
// autocorrect and word suggestions turn into backspaces plus new text, the way they would on the page.
const kb = $('kb'), SENTINEL = ' ';
let typed = '';
function kbReset() { kb.value = SENTINEL; typed = ''; try { kb.setSelectionRange(1, 1); } catch {} }
kbReset();
function typeText(s) {
  const parts = s.split('\n');
  parts.forEach((part, i) => { if (part) send({ t: 'text', text: part }); if (i < parts.length - 1) send({ t: 'key', key: 'Enter' }); });
}
kb.addEventListener('input', () => {
  const v = kb.value;
  let now;
  if (!v.startsWith(SENTINEL)) { for (let i = 0; i <= typed.length; i++) send({ t: 'key', key: 'Backspace' }); now = v; typed = ''; }
  else now = v.slice(SENTINEL.length);
  let i = 0;
  while (i < now.length && i < typed.length && now[i] === typed[i]) i++;
  for (let k = typed.length; k > i; k--) send({ t: 'key', key: 'Backspace' });
  if (now.length > i) typeText(now.slice(i));
  typed = now;
  if (/\n/.test(now) || now.length > 80 || !v.startsWith(SENTINEL)) kbReset();
});
kb.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { e.preventDefault(); send({ t: 'key', key: 'Enter' }); kbReset(); }
  else if (e.key === 'Tab') { e.preventDefault(); send({ t: 'key', key: 'Tab', shift: e.shiftKey }); kbReset(); }
  else if (e.key === 'Escape') { e.preventDefault(); send({ t: 'key', key: 'Escape' }); }
  else if (['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key)) { e.preventDefault(); send({ t: 'key', key: e.key }); }
});
$('kbbtn').onclick = () => { kbReset(); kb.focus({ preventScroll: true }); };
document.querySelectorAll('[data-key]').forEach((b) => { b.onclick = () => { send({ t: 'key', key: b.dataset.key }); if (b.dataset.key !== 'Backspace') kbReset(); }; });
$('paste').onclick = async () => {
  try { const t = await navigator.clipboard.readText(); if (t) send({ t: 'text', text: t.slice(0, 5000) }); else toast('The clipboard is empty.'); }
  catch { toast('This browser did not allow reading the clipboard.'); }
};
// A physical keyboard (a desktop browser, or a phone with one attached) when the textarea is not focused.
addEventListener('keydown', (e) => {
  if (e.target === kb || e.target.tagName === 'INPUT' || ended) return;
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  if (e.key.length === 1) { e.preventDefault(); send({ t: 'text', text: e.key }); }
  else if (['Enter', 'Backspace', 'Tab', 'Escape', 'Delete', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown'].includes(e.key)) { e.preventDefault(); send({ t: 'key', key: e.key, shift: e.shiftKey }); }
});

// ---- bars ----
$('urlform').onsubmit = (e) => { e.preventDefault(); send({ t: 'nav', url: $('url').value }); $('url').blur(); };
$('url').addEventListener('focus', () => $('url').select());
$('back').onclick = () => send({ t: 'back' });
$('fwd').onclick = () => send({ t: 'fwd' });
$('reload').onclick = () => send({ t: 'reload' });
$('fit').onclick = () => measure(true);
$('handback').onclick = () => { $('handback').disabled = true; send({ t: 'handback' }); };

function sendLayout() {
  const r = stage.getBoundingClientRect();
  if (phoneLayout) send({ t: 'layout', mobile: true, w: Math.round(r.width), h: Math.round(r.height), dpr: Math.min(2, devicePixelRatio || 1) });
  else send({ t: 'layout', mobile: false });
}
function layoutButton() { $('layout').classList.toggle('on', phoneLayout); }
$('layout').onclick = () => { phoneLayout = !phoneLayout; localStorage.setItem('surf.layout', phoneLayout ? '1' : '0'); layoutButton(); sendLayout(); };
layoutButton();
let resizeT = null;
new ResizeObserver(() => { clearTimeout(resizeT); resizeT = setTimeout(() => { measure(false); if (phoneLayout) sendLayout(); }, 250); }).observe(stage);

function drawTabs() {
  const box = $('tablist');
  box.textContent = '';
  for (const t of tabs) {
    const row = document.createElement('div');
    row.className = 'tabrow' + (t.id === cur ? ' cur' : '');
    row.innerHTML = `<div class="grow"><div class="t">${esc(t.title || '(untitled)')}</div><div class="h">${esc(hostOf(t.url))}${t.agent ? ' · agent ' + esc(t.agent) : ''}</div></div>`;
    row.querySelector('.grow').onclick = () => { send({ t: 'tab', id: t.id }); $('sheet').hidden = true; };
    if (tabs.length > 1) {
      const x = document.createElement('button');
      x.className = 'btn small';
      x.textContent = 'Close';
      x.onclick = () => send({ t: 'closetab', id: t.id });
      row.append(x);
    }
    box.append(row);
  }
}
$('tabsbtn').onclick = () => { drawTabs(); $('sheet').hidden = false; };
$('closesheet').onclick = () => { $('sheet').hidden = true; };
$('sheet').onclick = (e) => { if (e.target.id === 'sheet') $('sheet').hidden = true; };
$('newtab').onclick = () => { const u = prompt('Open which address?', 'https://'); if (u !== null) { send({ t: 'newtab', url: u === 'https://' ? '' : u }); $('sheet').hidden = true; } };

function dropOpenParam() {
  const q = new URLSearchParams(location.search);
  q.delete('url');
  history.replaceState(null, '', location.pathname + '?' + q.toString());
  $('openbar').hidden = true;
}
if (openParam !== null) {
  const u = safeOpenUrl(openParam);
  if (!u) { toast('That link\'s address was not opened. Only http and https addresses open here.', 6000); dropOpenParam(); }
  else {
    $('openhost').textContent = new URL(u).host;
    $('openfull').textContent = u;
    $('openbar').hidden = false;
    $('opencancel').onclick = dropOpenParam;
    $('opengo').onclick = () => { dropOpenParam(); if (ws && ws.readyState === 1) send({ t: 'newtab', url: u }); else openWant = u; };
  }
}

if (!deviceId) cover('No computer chosen', '', [{ label: 'Dashboard', href: '/', primary: true }]);
else connect();
