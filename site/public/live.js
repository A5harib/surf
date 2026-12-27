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
let ws = null, refreshTimer = null, pingTimer = null, retryTimer = null, connecting = false, lastAuthAt = 0, lastRecvAt = 0, retry = 0, ended = false, remoteTakeover = null, hello = null, browser = 'up';
let meta = { w: 0, h: 0 }, view = { s: 1, ox: 0, oy: 0 }, fit = 1, tabs = [], cur = null, deviceName = '';
let phoneLayout = localStorage.getItem('surf.layout') ? localStorage.getItem('surf.layout') === '1' : matchMedia('(max-width: 700px)').matches;
let qualityMode = ['auto', 'saver', 'sharp'].includes(localStorage.getItem('surf.quality')) ? localStorage.getItem('surf.quality') : 'auto';
let currentTier = '', rttMs = 120, hasFrame = false, sentInitLayout = null, homeFetched = false;
const webpOk = (() => { try { const c = document.createElement('canvas'); return c.toDataURL('image/webp').startsWith('data:image/webp'); } catch { return false; } })();

const send = (o) => { if (ws && ws.readyState === 1) ws.send(JSON.stringify(o)); };

function netHint() {
  const nc = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
  if (!nc) return '';
  if (nc.saveData) return 'save';
  return String(nc.effectiveType || '');
}

function wsHints() {
  const r = stage.getBoundingClientRect();
  const w = Math.max(280, Math.round(r.width || innerWidth || 390));
  const h = Math.max(300, Math.round(r.height || (innerHeight - 100) || 700));
  const dpr = Math.min(2, Math.max(1, devicePixelRatio || 1));
  const p = { q: qualityMode, webp: webpOk ? '1' : '0' };
  const n = netHint();
  if (n) p.net = n;
  if (phoneLayout) {
    p.m = '1'; p.w = String(w); p.h = String(h); p.dpr = String(dpr);
    sentInitLayout = { m: true, w, h };
  } else if (w >= 900) {
    const dw = Math.min(1920, w), dh = Math.min(1200, Math.max(500, h));
    p.m = '0'; p.w = String(dw); p.h = String(dh); p.dpr = String(dpr);
    sentInitLayout = { m: false, w: dw, h: dh };
  } else {
    p.m = '0';
    sentInitLayout = { m: false, w: 0, h: 0 };
  }
  return p;
}

let loadTimer = null, loadDoneTimer = null;
function setLoadBar(on) {
  const el = $('loadbar');
  if (!el) return;
  clearTimeout(loadTimer);
  clearTimeout(loadDoneTimer);
  if (on) {
    el.classList.remove('done');
    el.classList.add('on');
    loadTimer = setTimeout(() => setLoadBar(false), 16000);
  } else if (el.classList.contains('on')) {
    el.classList.remove('on');
    el.classList.add('done');
    loadDoneTimer = setTimeout(() => el.classList.remove('done'), 260);
  } else {
    el.classList.remove('done');
  }
}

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
function showReconn(text) {
  const el = $('reconn');
  if (!el) return;
  el.hidden = !text;
  if (text) $('reconntext').textContent = text;
}
const TIER_LABEL = { saver: 'saver', low: 'low', med: 'med', high: 'HD' };
const chip = (text, on) => { $('chip').textContent = text; $('chip').className = 'chip' + (on ? ' on' : ''); };
const liveChip = () => chip(currentTier && TIER_LABEL[currentTier] ? `live · ${TIER_LABEL[currentTier]}` : 'live', true);

// ---- connection ----
async function token(refresh) {
  return api('live/token', refresh ? { deviceId, profile, refresh: true, remoteTakeover } : { deviceId, profile, takeover: takeoverParam || undefined }, { timeoutMs: 12000 });
}

function scheduleReconnect(title, why) {
  if (ended) return;
  clearTimeout(retryTimer);
  retry = Math.min(retry + 1, 6);
  const wait = Math.min(1000 * 2 ** (retry - 1), 15000);
  const tryNow = () => { clearTimeout(retryTimer); retryTimer = null; connect(); };
  if (hasFrame && browser === 'up') {
    cover(null);
    showReconn(`${why} Retrying in ${Math.round(wait / 1000)}s`);
    if ($('reconnnow')) $('reconnnow').onclick = tryNow;
  } else {
    showReconn(null);
    cover(title, `${why} Trying again in ${Math.round(wait / 1000)} s.`, [{ label: 'Try now', primary: true, onclick: tryNow }, { label: 'Dashboard', href: '/' }]);
  }
  retryTimer = setTimeout(() => { retryTimer = null; connect(); }, wait);
}

let refreshFails = 0;
function scheduleRefresh(ms) {
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(() => refreshLiveToken(), ms);
}

async function refreshLiveToken() {
  if (!ws || ws.readyState !== 1) return;
  try {
    const n = await token(true);
    if (!ws || ws.readyState !== 1) return;
    send({ t: 'auth', token: n.token });
    lastAuthAt = Date.now();
    refreshFails = 0;
    scheduleRefresh(40000);
  } catch (e) {
    if (e.status === 401) { location.replace('/v1/auth/google?next=' + encodeURIComponent(location.pathname + location.search)); return; }
    refreshFails = Math.min(refreshFails + 1, 4);
    // Retry quickly before the 90s live token expires instead of letting one slow request drop the socket.
    scheduleRefresh(Math.min(12000, 3000 * refreshFails));
  }
}
window.__surfRefreshNow = () => refreshLiveToken();

function startHeartbeat(sock) {
  clearInterval(pingTimer);
  lastRecvAt = Date.now();
  pingTimer = setInterval(() => {
    if (ws !== sock || sock.readyState !== 1) { clearInterval(pingTimer); return; }
    if (Date.now() - lastRecvAt > 14000) {
      // Zombie / half-open cellular socket: force close so reconnect kicks in immediately.
      try { sock.close(4000, 'ping timeout'); } catch {}
      return;
    }
    send({ t: 'ping', ts: Date.now() });
  }, 6000);
}

async function connect() {
  if (ended || connecting) return;
  clearTimeout(retryTimer);
  retryTimer = null;
  connecting = true;
  chip('connecting');
  if (hasFrame && browser === 'up') showReconn('Connecting...');
  let t;
  try { t = await token(false); } catch (e) {
    connecting = false;
    if (e.status === 401) { location.replace('/v1/auth/google?next=' + encodeURIComponent(location.pathname + location.search)); return; }
    chip('offline');
    if (e.status === 404) {
      showReconn(null);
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
    showReconn(null);
    cover('This takeover has ended', 'The agent is not waiting on it any more. You can still open the browser from the dashboard.', [{ label: 'Dashboard', href: '/', primary: true }]);
    return;
  }
  const sock = ws = new WebSocket(wsUrl(t.url, wsHints()), ['surf.v1', 'tok.' + t.token]);
  sock.binaryType = 'blob';
  sock.onopen = () => {
    if (ws !== sock) return;
    retry = 0;
    refreshFails = 0;
    lastAuthAt = Date.now();
    lastRecvAt = Date.now();
    showReconn(null);
    liveChip();
    scheduleRefresh(40000);
    startHeartbeat(sock);
    // Calibrate tunnel RTT right away instead of waiting 6s for the first heartbeat tick.
    send({ t: 'ping', ts: Date.now() });
    if (openWant) { send({ t: 'newtab', url: openWant }); openWant = null; }
  };
  sock.onmessage = (e) => {
    if (ws !== sock) return;
    lastRecvAt = Date.now();
    if (typeof e.data === 'string') onText(JSON.parse(e.data));
    else onFrame(e.data);
  };
  sock.onclose = (e) => {
    if (ws !== sock) return;
    clearTimeout(refreshTimer);
    clearInterval(pingTimer);
    setLoadBar(false);
    ws = null;
    if (ended) return;
    chip('offline');
    const why = e.code === 4401 ? 'Live token expired.' : e.code === 4000 ? 'Connection stalled.' : e.code === 1001 ? 'The computer went offline.' : e.code === 1012 ? 'The browser on the computer went away.' : 'The connection dropped.';
    scheduleReconnect('Reconnecting', why);
  };
}

function wake() {
  if (ended || !deviceId) return;
  if (ws && ws.readyState === 1) {
    if (Date.now() - lastRecvAt > 12000) send({ t: 'ping', ts: Date.now() });
    if (Date.now() - lastAuthAt > 30000) refreshLiveToken();
    return;
  }
  if (!ws && !connecting) { retry = 0; connect(); }
}
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') wake(); });
addEventListener('online', wake);

function onText(d) {
  if (d.t === 'pong') {
    if (typeof d.ts === 'number' && d.ts > 0) {
      const sample = Math.max(1, Date.now() - d.ts);
      rttMs = Math.round(rttMs * 0.6 + sample * 0.4);
      send({ t: 'net', rtt: rttMs });
    }
    return;
  }
  if (d.t === 'quality') {
    if (d.tier) currentTier = d.tier;
    if (ws && ws.readyState === 1) liveChip();
    return;
  }
  if (d.t === 'loading') {
    setLoadBar(!!d.on);
    return;
  }
  if (d.t === 'ack_in') {
    onClickAck(d.id);
    return;
  }
  if (d.t === 'hello') {
    hello = d;
    if (d.tier) { currentTier = d.tier; liveChip(); }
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
    else { showReconn(null); cover('This browser is stopped', `The ${profile} profile is not running on ${deviceName}.`, [{ label: 'Start it', primary: true, onclick: () => send({ t: 'start' }) }, { label: 'Dashboard', href: '/' }]); }
    updateHome();
  } else if (d.t === 'meta') {
    const first = !meta.w || meta.w !== d.w;
    meta = { w: d.w, h: d.h };
    canvas.style.width = meta.w + 'px';
    canvas.style.height = meta.h + 'px';
    measure(first);
  } else if (d.t === 'page') {
    pageUrl = d.url;
    if (document.activeElement !== $('url')) $('url').value = isBlank(d.url) ? '' : d.url;
    $('back').disabled = !d.back;
    $('fwd').disabled = !d.fwd;
    document.title = (isBlank(d.url) ? 'New tab' : d.title || 'surf') + ' · live';
    updateHome();
  } else if (d.t === 'tabs') {
    tabs = d.tabs; cur = d.cur;
    $('ntabs').textContent = tabs.length;
    if (!$('sheet').hidden) drawTabs();
    if (!$('home').hidden) drawOpenTabs();
  } else if (d.t === 'home') {
    homeFetched = true;
    if (!d.unchanged) {
      const mergedIcons = { ...(homeData?.icons || {}), ...(d.icons || {}) };
      homeData = { ...d, icons: mergedIcons };
      saveHomeCache();
    }
    drawFav();
    if (!$('home').hidden) drawHome();
  } else if (d.t === 'handedback') {
    finish('Handed back', 'The agent has the tab again and carries on from here.');
  } else if (d.t === 'ended') {
    finish('This step has ended', d.msg);
  } else if (d.t === 'err') toast(d.msg);
}

function finish(title, text) {
  ended = true;
  setLoadBar(false);
  showReconn(null);
  $('banner').hidden = true;
  cover(title, text, [{ label: 'Dashboard', href: '/', primary: true }, { label: 'Keep watching', onclick: () => { location.href = '/live.html?device=' + encodeURIComponent(deviceId) + '&profile=' + encodeURIComponent(profile); } }]);
  try { ws?.close(); } catch {}
}

let drawing = false, pending = null;
async function onFrame(blob) {
  if (drawing) { pending = blob; return; }
  drawing = true;
  const t0 = performance.now();
  try {
    const bmp = await createImageBitmap(blob);
    if (canvas.width !== bmp.width || canvas.height !== bmp.height) { canvas.width = bmp.width; canvas.height = bmp.height; }
    g.drawImage(bmp, 0, 0);
    bmp.close?.();
    hasFrame = true;
    if (pendingClick && (pendingClick.acked || performance.now() - pendingClick.at > 40)) doneClickMark(pendingClick.el);
    if (browser === 'up' && !$('cover').hidden && !ended) cover(null);
  } catch {}
  send({ t: 'ack', decodeMs: Math.round(performance.now() - t0), rtt: rttMs });
  drawing = false;
  if (pending) { const b = pending; pending = null; onFrame(b); }
}

// ---- view transform ----
function measure(reset) {
  const r = stage.getBoundingClientRect();
  if (!meta.w || !r.width || !r.height) return;
  const byW = r.width / meta.w;
  const byH = meta.h ? r.height / meta.h : byW;
  // On wide desktop screens, avoid upscaling past 1x or pushing the bottom of the page off-screen.
  fit = !phoneLayout && r.width >= 900 ? Math.min(1, byW, byH) : byW;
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
    // Adapt wheel batching to network RTT so bad internet gets smooth jumps instead of 30 tiny repaints/sec.
    const delay = Math.min(110, Math.max(33, Math.round(rttMs * 0.35)));
    if (!scrollTimer) scrollTimer = setTimeout(flushScroll, delay);
  }
}
function flushScroll() {
  scrollTimer = null;
  if (!scrollAcc.dx && !scrollAcc.dy) return;
  const p = toPage(scrollAt.x, scrollAt.y);
  send({ t: 'wheel', x: Math.max(0, Math.min(meta.w - 1, p.x)), y: Math.max(0, Math.min(meta.h - 1, p.y)), dx: Math.round(scrollAcc.dx), dy: Math.round(scrollAcc.dy) });
  scrollAcc = { dx: 0, dy: 0 };
}

const round1 = (n) => Math.round(n * 10) / 10;
let clickSeq = 0, pendingClick = null;

function createClickMark(cx, cy) {
  const r = stage.getBoundingClientRect(), el = document.createElement('div');
  el.className = 'click-mark down';
  el.style.left = cx - r.left + 'px';
  el.style.top = cy - r.top + 'px';
  stage.append(el);
  return el;
}

function doneClickMark(el) {
  if (!el) return;
  if (pendingClick && pendingClick.el === el) {
    clearTimeout(pendingClick.timer);
    pendingClick = null;
  }
  el.classList.remove('down', 'wait');
  el.classList.add('done');
  setTimeout(() => el.remove(), 240);
}

function waitClickMark(el, id) {
  if (pendingClick) doneClickMark(pendingClick.el);
  el.classList.remove('down', 'done');
  el.classList.add('wait');
  pendingClick = { id, el, acked: false, at: performance.now(), timer: setTimeout(() => doneClickMark(el), 1800) };
}

function onClickAck(id) {
  if (!pendingClick || pendingClick.id !== id) return;
  pendingClick.acked = true;
  pendingClick.el.classList.add('acked');
  clearTimeout(pendingClick.timer);
  // If the click hit static background and paints no new frame, settle cleanly instead of spinning.
  const el = pendingClick.el;
  pendingClick.timer = setTimeout(() => doneClickMark(el), 280);
}

// ---- pointer gestures ----
// Desktop mouse sends real hover, press, drag, release, and multi-click immediately.
// Touch/pen keeps 1-finger pan/scroll + fling, 2-finger pinch-zoom, and tap.
const BTN_NAME = ['left', 'middle', 'right'];
const pts = new Map();
let one = null, pinch = null, wasPinch = false, fling = null;
let mouseDown = null, lastHoverAt = 0, lastDragAt = 0, lastMouseClick = { x: 0, y: 0, at: 0, n: 0 };

stage.addEventListener('pointerdown', (e) => {
  if (!$('cover').hidden || !$('home').hidden) return;
  if (e.pointerType === 'mouse') {
    const p = toPage(e.clientX, e.clientY);
    if (p.x < 0 || p.y < 0 || p.x >= meta.w || p.y >= meta.h) return;
    stage.setPointerCapture(e.pointerId);
    const button = BTN_NAME[e.button] || 'left';
    const now = performance.now();
    const sameSpot = button === 'left' && now - lastMouseClick.at < 420 && Math.hypot(e.clientX - lastMouseClick.x, e.clientY - lastMouseClick.y) < 8;
    const clickCount = sameSpot ? Math.min(3, lastMouseClick.n + 1) : 1;
    if (button === 'left') lastMouseClick = { x: e.clientX, y: e.clientY, at: now, n: clickCount };
    const mark = button === 'left' ? createClickMark(e.clientX, e.clientY) : null;
    mouseDown = { id: e.pointerId, x0: e.clientX, y0: e.clientY, button, clickCount, moved: false, mark };
    send({ t: 'mouse', type: 'mousePressed', x: round1(p.x), y: round1(p.y), button, buttons: e.buttons || (1 << e.button), clickCount });
    return;
  }
  stage.setPointerCapture(e.pointerId);
  cancelAnimationFrame(fling);
  pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
  if (pts.size === 1) {
    const mark = createClickMark(e.clientX, e.clientY);
    one = { x0: e.clientX, y0: e.clientY, x: e.clientX, y: e.clientY, t0: performance.now(), moved: false, v: { x: 0, y: 0 }, tl: performance.now(), mark };
    wasPinch = false;
  }
  if (pts.size === 2) {
    if (one?.mark) { one.mark.remove(); one.mark = null; }
    const [a, b] = [...pts.values()];
    pinch = { d: Math.hypot(a.x - b.x, a.y - b.y) || 1, mx: (a.x + b.x) / 2, my: (a.y + b.y) / 2, s: view.s, ox: view.ox, oy: view.oy };
    wasPinch = true;
  }
});

stage.addEventListener('pointermove', (e) => {
  if (e.pointerType === 'mouse') {
    if (!$('cover').hidden || !$('home').hidden || !meta.w) return;
    const p = toPage(e.clientX, e.clientY);
    const now = performance.now();
    if (mouseDown && mouseDown.id === e.pointerId) {
      if (!mouseDown.moved && Math.hypot(e.clientX - mouseDown.x0, e.clientY - mouseDown.y0) > 6) {
        mouseDown.moved = true;
        if (mouseDown.mark) { mouseDown.mark.remove(); mouseDown.mark = null; }
      }
      if (now - lastDragAt >= 30) {
        lastDragAt = now;
        const cx = Math.max(0, Math.min(meta.w - 1, p.x)), cy = Math.max(0, Math.min(meta.h - 1, p.y));
        send({ t: 'mouse', type: 'mouseMoved', x: round1(cx), y: round1(cy), button: mouseDown.button, buttons: e.buttons });
      }
      return;
    }
    if (p.x >= 0 && p.y >= 0 && p.x < meta.w && p.y < meta.h && now - lastHoverAt >= 60) {
      lastHoverAt = now;
      send({ t: 'mouse', type: 'mouseMoved', x: round1(p.x), y: round1(p.y), button: 'none', buttons: 0 });
    }
    return;
  }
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
  if (!one.moved && Math.hypot(e.clientX - one.x0, e.clientY - one.y0) > 10) {
    one.moved = true;
    if (one.mark) { one.mark.remove(); one.mark = null; }
  }
  if (one.moved) {
    pan(dx, dy, { x: e.clientX, y: e.clientY });
    const dt = Math.max(1, now - one.tl);
    one.v = { x: 0.7 * (dx / dt) + 0.3 * one.v.x, y: 0.7 * (dy / dt) + 0.3 * one.v.y };
  }
  one.x = e.clientX; one.y = e.clientY; one.tl = now;
});

const up = (e) => {
  if (e.pointerType === 'mouse') {
    if (!mouseDown || mouseDown.id !== e.pointerId) return;
    const md = mouseDown;
    mouseDown = null;
    const p = toPage(e.clientX, e.clientY);
    const cx = Math.max(0, Math.min(meta.w - 1, p.x)), cy = Math.max(0, Math.min(meta.h - 1, p.y));
    const cid = ++clickSeq;
    send({ t: 'mouse', type: 'mouseReleased', id: cid, x: round1(cx), y: round1(cy), button: md.button, buttons: e.buttons, clickCount: md.clickCount });
    if (md.mark) {
      if (!md.moved && e.type === 'pointerup') { waitClickMark(md.mark, cid); kbReset(); }
      else md.mark.remove();
    } else if (!md.moved && e.type === 'pointerup') {
      kbReset();
    }
    return;
  }
  if (!pts.has(e.pointerId)) return;
  pts.delete(e.pointerId);
  if (pts.size < 2) pinch = null;
  if (pts.size > 0) return;
  if (one && !wasPinch) {
    if (e.type === 'pointerup' && !one.moved && performance.now() - one.t0 < 1000) {
      const p = toPage(one.x0, one.y0);
      if (p.x >= 0 && p.y >= 0 && p.x < meta.w && p.y < meta.h) {
        const cid = ++clickSeq;
        send({ t: 'tap', id: cid, x: round1(p.x), y: round1(p.y) });
        waitClickMark(one.mark || createClickMark(one.x0, one.y0), cid);
        kbReset();
      } else if (one.mark) {
        one.mark.remove();
      }
    } else {
      if (one.mark) one.mark.remove();
      if (one.moved && Math.hypot(one.v.x, one.v.y) > 0.35) {
        let v = { ...one.v }, at = { x: one.x, y: one.y };
        const step = () => { v = { x: v.x * 0.93, y: v.y * 0.93 }; pan(v.x * 16, v.y * 16, at); if (Math.hypot(v.x, v.y) > 0.05) fling = requestAnimationFrame(step); };
        fling = requestAnimationFrame(step);
      }
    }
  } else if (one?.mark) {
    one.mark.remove();
  }
  one = null;
};
stage.addEventListener('pointerup', up);
stage.addEventListener('pointercancel', up);
stage.addEventListener('wheel', (e) => { if (!$('home').hidden) return; e.preventDefault(); const p = toPage(e.clientX, e.clientY); send({ t: 'wheel', x: p.x, y: p.y, dx: e.deltaX, dy: e.deltaY }); }, { passive: false });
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
  if (e.target === kb || e.target.tagName === 'INPUT' || ended || !$('home').hidden) return;
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  if (e.key.length === 1) { e.preventDefault(); send({ t: 'text', text: e.key }); }
  else if (['Enter', 'Backspace', 'Tab', 'Escape', 'Delete', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown'].includes(e.key)) { e.preventDefault(); send({ t: 'key', key: e.key, shift: e.shiftKey }); }
});

// ---- bars ----
$('urlform').onsubmit = (e) => { e.preventDefault(); setLoadBar(true); send({ t: 'nav', url: $('url').value }); $('url').blur(); };
$('url').addEventListener('focus', () => $('url').select());
$('back').onclick = () => { setLoadBar(true); send({ t: 'back' }); };
$('fwd').onclick = () => { setLoadBar(true); send({ t: 'fwd' }); };
$('reload').onclick = () => { setLoadBar(true); send({ t: 'reload' }); };
$('fit').onclick = () => measure(true);
$('handback').onclick = () => { $('handback').disabled = true; send({ t: 'handback' }); };

function sendLayout() {
  const r = stage.getBoundingClientRect();
  const w = Math.round(r.width), h = Math.round(r.height);
  if (!w || !h) return;
  const dpr = Math.min(2, Math.max(1, devicePixelRatio || 1));
  if (phoneLayout) {
    if (sentInitLayout && sentInitLayout.m && sentInitLayout.w === w && sentInitLayout.h === h && meta.w === w) return;
    sentInitLayout = { m: true, w, h };
    send({ t: 'layout', mobile: true, w, h, dpr });
  } else if (w >= 900) {
    const dw = Math.min(1920, w), dh = Math.min(1200, Math.max(500, h));
    if (sentInitLayout && !sentInitLayout.m && sentInitLayout.w === dw && sentInitLayout.h === dh && meta.w === dw && meta.h === dh) return;
    sentInitLayout = { m: false, w: dw, h: dh };
    send({ t: 'layout', mobile: false, w: dw, h: dh, dpr });
  } else {
    if (sentInitLayout && !sentInitLayout.m && sentInitLayout.w === 0) return;
    sentInitLayout = { m: false, w: 0, h: 0 };
    send({ t: 'layout', mobile: false });
  }
}
function layoutButton() { $('layout').classList.toggle('on', phoneLayout); }
$('layout').onclick = () => { phoneLayout = !phoneLayout; localStorage.setItem('surf.layout', phoneLayout ? '1' : '0'); layoutButton(); sendLayout(); };
layoutButton();

const QUALITY_ORDER = ['auto', 'saver', 'sharp'];
const QUALITY_LABEL = { auto: 'Auto', saver: 'Data saver', sharp: 'Sharp' };
function qualityButton() {
  const b = $('quality');
  if (!b) return;
  b.textContent = QUALITY_LABEL[qualityMode] || 'Auto';
  b.classList.toggle('on', qualityMode !== 'auto');
}
if ($('quality')) {
  $('quality').onclick = () => {
    qualityMode = QUALITY_ORDER[(QUALITY_ORDER.indexOf(qualityMode) + 1) % QUALITY_ORDER.length];
    localStorage.setItem('surf.quality', qualityMode);
    qualityButton();
    send({ t: 'quality', mode: qualityMode });
  };
  qualityButton();
}
let resizeT = null;
new ResizeObserver(() => { clearTimeout(resizeT); resizeT = setTimeout(() => { measure(false); sendLayout(); }, 250); }).observe(stage);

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
$('newtab').onclick = () => { send({ t: 'newtab' }); $('sheet').hidden = true; }; // a blank tab: the start page shows over it

// ---- start page and frequent sites ----
// A blank tab (about:blank, Chrome's new tab page) gets a start page drawn here instead of an empty canvas:
// search, open tabs, recent pages and suggestions from the profile's own Chrome history (src/remote/home.js).
// The bar under the address bar stays on every page: the profile's Chrome bookmarks bar, or its most visited
// sites while it has no bookmarks. A link opens in the current tab; a folder opens a sheet of its links.
let pageUrl = null, homeData = null, homeAll = false;
const HOME_KEY = `surf.home.${deviceId}.${profile}`;
function loadHomeCache() {
  try {
    const raw = localStorage.getItem(HOME_KEY);
    if (!raw) return;
    const j = JSON.parse(raw);
    if (j && typeof j === 'object') { homeData = j; drawFav(); }
  } catch {}
}
function saveHomeCache() {
  try {
    if (!homeData) return;
    localStorage.setItem(HOME_KEY, JSON.stringify({ bookmarks: homeData.bookmarks || [], top: homeData.top || [], recent: (homeData.recent || []).slice(0, 30), suggest: homeData.suggest || [], icons: homeData.icons || {}, hash: homeData.hash || '' }));
  } catch {}
}
function requestHome(fresh = false) {
  if (!ws || ws.readyState !== 1) return;
  send({ t: 'home', fresh, hash: fresh ? '' : (homeData?.hash || ''), haveIcons: Object.keys(homeData?.icons || {}).slice(0, 60) });
}
loadHomeCache();
const isBlank = (u) => !u || u === 'about:blank' || /^chrome:\/\/(newtab|new-tab-page)|^chrome-search:/i.test(u);
const go = (url) => { $('home').classList.add('busy'); setLoadBar(true); send({ t: 'nav', url }); setTimeout(() => $('home').classList.remove('busy'), 4000); };

function icon(host, big) {
  const src = homeData?.icons?.[host];
  if (src) return `<img class="ico${big ? ' big' : ''}" src="${esc(src)}" alt="">`;
  let n = 0;
  for (const c of host) n = (n * 31 + c.charCodeAt(0)) >>> 0;
  return `<span class="ico letter${big ? ' big' : ''}" style="background:hsl(${n % 360} 55% 68%)">${esc((host.replace(/^www\./, '')[0] || '?').toUpperCase())}</span>`;
}

const FOLDER = '<svg class="ico folder" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><path d="M3 6h7l2 2h9v11H3z"/></svg>';
const usesBookmarks = () => !!homeData?.bookmarks?.length;

function drawFav() {
  const bar = $('fav'), marks = usesBookmarks();
  const items = marks ? homeData.bookmarks : homeData?.top || [];
  bar.textContent = '';
  bar.setAttribute('aria-label', marks ? 'Bookmarks' : 'Frequently visited');
  for (const t of items) {
    const b = document.createElement('button');
    b.title = t.folder ? `${t.name} (${t.items.length})` : `${t.name} · ${t.host}`;
    b.innerHTML = `${t.folder ? FOLDER : icon(t.host)}<span>${esc(t.name)}</span>`;
    b.onclick = () => (t.folder ? openFolder(t) : go(t.url));
    bar.append(b);
  }
  bar.hidden = !items.length;
}

function openFolder(f) {
  $('bmtitle').textContent = f.name;
  const box = $('bmlist');
  box.textContent = '';
  for (const l of f.items) {
    const b = row(l.url, l.name, l.host);
    b.onclick = () => { $('bmsheet').hidden = true; go(l.url); };
    box.append(b);
  }
  $('bmsheet').hidden = false;
}
$('bmsheet').onclick = (e) => { if (e.target.id === 'bmsheet') $('bmsheet').hidden = true; };

function updateHome() {
  const show = browser === 'up' && !ended && pageUrl !== null && isBlank(pageUrl);
  const el = $('home');
  if (show === !el.hidden) return;
  el.hidden = !show;
  el.classList.remove('busy');
  if (!show) return;
  $('hq').value = '';
  drawHome();
  requestHome(false); // only fetch start-page history/bookmarks when a blank tab is actually open
  if (matchMedia('(pointer: fine)').matches) $('hq').focus({ preventScroll: true });
}

function row(url, title, host, extra = '') {
  const b = document.createElement('button');
  b.className = 'hrow';
  b.innerHTML = `${icon(host)}<div class="grow"><div class="t">${esc(title || hostOf(url))}</div><div class="h">${esc(hostOf(url))}</div></div>${extra}`;
  return b;
}

function drawOpenTabs() {
  const box = $('htabs').querySelector('.hlist'), open = tabs.filter((t) => t.id !== cur && !isBlank(t.url));
  box.textContent = '';
  for (const t of open.slice(0, 8)) {
    let host = '';
    try { host = new URL(t.url).host.replace(/^www\./, ''); } catch {}
    const b = row(t.url, t.title, host, t.agent ? `<span class="when">agent ${esc(t.agent)}</span>` : '');
    b.onclick = () => send({ t: 'tab', id: t.id });
    box.append(b);
  }
  $('htabs').hidden = !open.length;
}

const dayLabel = (ts) => {
  const d = new Date(ts), today = new Date(); today.setHours(0, 0, 0, 0);
  const diff = Math.round((today - new Date(d).setHours(0, 0, 0, 0)) / 86400000);
  return diff <= 0 ? 'Today' : diff === 1 ? 'Yesterday' : d.toLocaleDateString(undefined, { weekday: 'long', month: 'short', day: 'numeric' });
};
const clock = (ts) => new Date(ts).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });

function drawHome() {
  drawOpenTabs();
  const recent = homeData?.recent || [], shown = recent.slice(0, homeAll ? 60 : 12);
  const box = $('hrecent').querySelector('.hlist');
  box.textContent = '';
  let day = '';
  for (const r of shown) {
    const label = dayLabel(r.ts);
    if (label !== day) { day = label; const h = document.createElement('div'); h.className = 'hday'; h.textContent = label; box.append(h); }
    const b = row(r.url, r.title, r.host, `<span class="when">${esc(clock(r.ts))}</span>`);
    b.onclick = () => go(r.url);
    box.append(b);
  }
  $('hrecent').hidden = !shown.length;
  $('hmore').hidden = homeAll || recent.length <= shown.length;
  // Frequent sites get tiles here when the bar above holds bookmarks instead of them.
  const top = usesBookmarks() ? (homeData?.top || []).slice(0, 8) : [];
  tiles($('htop'), top);
  tiles($('hsuggest'), homeData?.suggest || []);
  drawMatches();
}

function tiles(sec, list) {
  const box = sec.querySelector('.tiles');
  box.textContent = '';
  for (const t of list) {
    const b = document.createElement('button');
    b.className = 'tile';
    b.title = t.host;
    b.innerHTML = `${icon(t.host, true)}<span>${esc(t.name)}</span>`;
    b.onclick = () => go(t.url);
    box.append(b);
  }
  sec.hidden = !list.length;
}

// Typing in the start page's box: a search row first, then pages from history and frequent sites that match.
function drawMatches() {
  const q = $('hq').value.trim().toLowerCase(), box = $('hmatch');
  box.hidden = !q;
  $('hbody').hidden = !!q;
  if (!q) return;
  box.textContent = '';
  const first = document.createElement('button');
  first.className = 'hrow';
  const looksUrl = /^\S+\.[a-z]{2,}(\/\S*)?$|^localhost/i.test(q);
  first.innerHTML = `<span class="ico letter" style="background:var(--amber)"><svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round">${looksUrl ? '<path d="M7 17L17 7M9 7h8v8"/>' : '<circle cx="10.5" cy="10.5" r="6"/><path d="M15 15l5 5"/>'}</svg></span><div class="grow"><div class="t">${esc(looksUrl ? 'Open ' + $('hq').value.trim() : 'Search Google for "' + $('hq').value.trim() + '"')}</div></div>`;
  first.onclick = () => go($('hq').value.trim());
  box.append(first);
  const marks = (homeData?.bookmarks || []).flatMap((b) => (b.folder ? b.items : [b]));
  const pool = [...marks.map((m) => ({ url: m.url, title: m.name, host: m.host })), ...(homeData?.top || []).map((t) => ({ url: t.url, title: t.name, host: t.host })), ...(homeData?.recent || [])];
  const seen = new Set();
  for (const r of pool) {
    if (seen.size >= 8) break;
    if (seen.has(r.url) || !(r.title || '').toLowerCase().includes(q) && !r.url.toLowerCase().includes(q)) continue;
    seen.add(r.url);
    const b = row(r.url, r.title, r.host);
    b.onclick = () => go(r.url);
    box.append(b);
  }
}
$('hq').addEventListener('input', drawMatches);
$('hsearch').onsubmit = (e) => { e.preventDefault(); const v = $('hq').value.trim(); if (v) { $('hq').blur(); go(v); } };
$('hmore').onclick = () => { homeAll = true; drawHome(); };
setInterval(() => { if (ws && ws.readyState === 1 && document.visibilityState === 'visible' && !$('home').hidden) requestHome(false); }, 5 * 60000);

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
