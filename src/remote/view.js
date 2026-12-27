// Daemon side of remote mode: the live view of a tab, over a local WebSocket at /remote.
//
// Only the connector (src/remote/connector.js) talks to this, through the daemon's own port with the daemon
// token, so the same rules as every daemon request apply: loopback Host, no Origin header, x-surf-token.
// The connector has already checked the person's live token; it passes who they are in the query string.
//
// Chrome's screencast of the tab goes out as binary JPEG messages, one at a time: the page acks each frame
// after drawing it, and only the newest frame waits while one is in flight, so a slow phone gets fewer frames
// instead of a growing queue. Taps, keys, text and wheel turns come back as real input events on the same tab.
// Agents keep driving the browser meanwhile; nothing here goes through their command queue.
//
// A takeover is a handoff (src/commands/handoff.js) that a person finishes from the surf site. It holds the
// agent's tab until someone presses Hand back, or the handoff's own end condition fires.
//
// Nothing typed through here is logged or emitted: text, keys and URLs stay out of daemon.log and the event bus.
import crypto from 'node:crypto';
import { WebSocketServer } from 'ws';
import { capture } from '../shot.js';
import { emit } from '../events.js';
import { HOME } from '../paths.js';
import { readPairing, baseOf, profileOf, takeoverUrl } from './config.js';
import { apiKey, requestSig } from './sign.js';
import { homeData } from './home.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const race = (p, ms) => Promise.race([Promise.resolve(p).catch(() => undefined), sleep(ms).then(() => undefined)]);
const fire = (type, data) => { try { emit(type, data); } catch {} };

let S = null; // { session, agents, profile }
export function init(ctx) { S = ctx; }
const currentProfile = () => S?.profile || profileOf(HOME);

const wss = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024, perMessageDeflate: false });
const viewers = new Set();
export const viewerCount = () => viewers.size;
export const busy = () => viewers.size > 0 || takeovers.size > 0;

// ---- tab ids: stable for the life of the daemon ----------------------------------
const IDS = new WeakMap();
let nextId = 1;
export function tabId(p) {
  let id = IDS.get(p);
  if (!id) { id = String(nextId++); IDS.set(p, id); }
  return id;
}
const pages = () => { try { return S?.session?.context ? S.session.pages() : []; } catch { return []; } };
const byId = (id) => pages().find((p) => tabId(p) === String(id));
const TITLES = new WeakMap();
async function titleOf(p, ms = 300) {
  const t = await race(p.title(), ms);
  if (t) TITLES.set(p, t);
  return t || TITLES.get(p) || '';
}
// For lists that leave this computer (the site's dashboard): no query string or fragment, they can hold tokens.
export function shortUrl(u) {
  try { const x = new URL(u); return /^https?:$/.test(x.protocol) ? `${x.origin}${x.pathname}` : x.protocol === 'about:' ? u : `${x.protocol}`; } catch { return ''; }
}

function browserState() {
  const s = S?.session;
  if (!s) return 'down';
  if (s.personActive?.()) return 'person';
  if (s.launching) return 'starting';
  return s.alive?.() ? 'up' : 'down';
}

// ---- takeovers -----------------------------------------------------------------
export const takeovers = new Map(); // id -> { id, page, msg, agent, started, done, by, viewers, siteId, siteUrl, ready, resolveReady }

// Called by daemon.js when connector.js gets the site's takeover id back from POST /v1/device/takeover.
export function ackTakeover(id, siteId, url) {
  const t = takeovers.get(id);
  if (!t || !url) return false;
  t.siteId = siteId || t.siteId;
  t.siteUrl = url;
  t.resolveReady?.(url);
  return true;
}

// Fallback registration directly against the site when the daemon started <20s ago and the connector
// has not yet subscribed to this daemon's /events stream. POST /v1/device/takeover is idempotent on remoteId.
async function registerDirect(t, profile, title, url) {
  const pair = readPairing(baseOf(HOME));
  if (!pair) return null;
  const route = '/v1/device/takeover';
  const body = JSON.stringify({ op: 'start', id: t.id, profile, msg: t.msg, agent: t.agent || '', title: title || '', url: url || '' });
  const ts = Date.now();
  const r = await fetch(new URL(route, pair.site), {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-surf-device': pair.deviceId, 'x-surf-ts': String(ts), 'x-surf-sig': requestSig(apiKey(pair.deviceKey), { method: 'POST', path: route, ts, body }) },
    body,
    signal: AbortSignal.timeout(3000),
  });
  if (!r.ok) return null;
  const j = await r.json().catch(() => ({}));
  if (!j?.id) return null;
  const link = takeoverUrl(pair.site, pair.deviceId, profile, j.id);
  ackTakeover(t.id, j.id, link);
  return link;
}

// Called by the handoff when a paired connector is running. Returns what handoffLive needs from a view.
export async function startTakeover({ page, msg, agent, profile: wantProfile }) {
  const id = crypto.randomBytes(9).toString('base64url');
  let resolveReady;
  const ready = new Promise((r) => { resolveReady = r; });
  const profile = wantProfile || currentProfile();
  const title = await titleOf(page, 600);
  const pageUrl = shortUrl(page.url());
  const t = { id, page, msg, agent: agent || '', started: Date.now(), done: false, by: null, viewers: new Set(), siteId: null, siteUrl: null, ready, resolveReady };
  takeovers.set(id, t);
  fire('takeover-start', { id, msg, agent: t.agent, profile, title, url: pageUrl });
  return {
    get url() { return t.siteUrl || `takeover ${id} (open it from the surf site)`; },
    get siteUrl() { return t.siteUrl; },
    mode: 'remote',
    id,
    state: { get page() { return t.page; } },
    blocked: 0,
    async waitUrl(ms = 3500) {
      if (t.siteUrl) return t.siteUrl;
      // Fast path: connector already watches /events and acks within ~150-300ms.
      const fast = await race(t.ready, Math.min(600, ms));
      if (fast) return fast;
      if (t.done || !takeovers.has(id)) return t.siteUrl;
      // Cold daemon path: connector hasn't subscribed yet; register idempotently so we still return the link right away.
      const direct = registerDirect(t, profile, title, pageUrl).catch(() => null);
      return (await race(Promise.race([t.ready, direct.then((u) => u || t.ready)]), Math.max(200, ms - 600))) || t.siteUrl || null;
    },
    async show(p) { t.page = p; await Promise.all([...t.viewers].map((v) => v.attach(p).catch(() => {}))); },
    async tabs() { for (const v of t.viewers) v.sendTabs(true).catch(() => {}); },
    async front() { for (const v of t.viewers) v.front(); },
    get done() { return t.done; },
    get closed() { return false; },
    get doneReason() { return t.done ? `done: handed back${t.by ? ` by ${t.by}` : ''} after ${Math.round((Date.now() - t.started) / 1000)}s` : null; },
    async close(goodbye, reason) {
      if (!takeovers.has(id)) return;
      takeovers.delete(id);
      t.resolveReady?.(null);
      for (const v of t.viewers) v.takeoverEnded(goodbye, reason);
      fire('takeover-end', { id, reason: reason || 'ended', by: t.by || '', ms: Date.now() - t.started });
    },
  };
}

// ---- keys -------------------------------------------------------------------------
const KEYS = {
  Enter: [13, '\r'], Backspace: [8], Tab: [9], Escape: [27], Delete: [46], Space: [32, ' '],
  ArrowLeft: [37], ArrowUp: [38], ArrowRight: [39], ArrowDown: [40], Home: [36], End: [35], PageUp: [33], PageDown: [34],
};

export function normalizeUrl(input) {
  const s = String(input || '').trim().slice(0, 4000);
  if (!s) return null;
  if (/^[a-z][a-z0-9+.-]*:/i.test(s)) return /^(https?:\/\/|about:blank$)/i.test(s) ? s : null;
  if (/\s/.test(s) || !/\.[a-z]{2,}(?::\d+)?(\/|$)|^localhost(:\d+)?(\/|$)/i.test(s)) return `https://www.google.com/search?q=${encodeURIComponent(s)}`;
  return `https://${s}`;
}

const num = (v, lo, hi, d = 0) => { const n = Number(v); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d; };

// Adaptive streaming tiers: from bad 2G/3G ("saver") up to fast Wi-Fi ("high").
// Keep everyNthFrame=1 so single-frame paints (taps, keystrokes) are never skipped by Chrome;
// backpressure (inflight=1 + latest-frame overwrite) naturally caps FPS to what the link can carry.
// Keep dpr>=1 on saver so Page.startScreencast downscales fast motion frames via maxW/maxH while
// post-scroll settle stills (Page.captureScreenshot) render crisp pixels for readable text.
export const TIERS = [
  { name: 'saver', dpr: 1,   maxW: 300, maxH: 620,  deskW: 800,  deskH: 1100, quality: 22, deskQ: 34, settleQ: 58, deskSettleQ: 68, nth: 1, inflight: 1, settleMs: 700 },
  { name: 'low',   dpr: 1,   maxW: 360, maxH: 760,  deskW: 1024, deskH: 1360, quality: 30, deskQ: 46, settleQ: 64, deskSettleQ: 74, nth: 1, inflight: 1, settleMs: 550 },
  { name: 'med',   dpr: 1.5, maxW: 560, maxH: 1160, deskW: 1360, deskH: 1800, quality: 46, deskQ: 62, settleQ: 72, deskSettleQ: 80, nth: 1, inflight: 1, settleMs: 420 },
  { name: 'high',  dpr: 2,   maxW: 900, maxH: 1800, deskW: 1920, deskH: 2400, quality: 64, deskQ: 78, settleQ: 78, deskSettleQ: 86, nth: 1, inflight: 1, settleMs: 350 },
];

export function initialTier({ qMode, mobile, net, hasHints }) {
  if (qMode === 'saver') return 0;
  if (qMode === 'sharp') return 3;
  if (net === 'save' || net === 'slow-2g' || net === '2g') return 0;
  if (net === '3g') return 1;
  // Mobile in auto starts at tier 1 (fast ~15-25 KB first paint) and promotes to med/high on fast links.
  if (mobile) return 1;
  // Desktop starts crisp (high) and steps down only if real transfer congestion occurs.
  return 3;
}

// Decide the next quality tier from transfer excess over RTT (not raw latency) so fast links
// behind a 150-300ms tunnel stay sharp while congested 2G/3G links still adapt down quickly.
export function chooseTier({ tierIdx, qMode, lastFrameMs, excessMs, ewmaExcessMs, ewmaBps, fastStreak, dropped }) {
  if (qMode !== 'auto') return { target: tierIdx, fastStreak };

  const downTarget =
    dropped ? Math.max(0, tierIdx - 1)
    : (excessMs > 850 || lastFrameMs > 2200 || ewmaBps < 260_000) ? 0
    : (excessMs > 480 || ewmaBps < 550_000) ? 1
    : (excessMs > 240 || ewmaBps < 1_400_000) ? 2
    : 3;

  if (downTarget < tierIdx) {
    return { target: downTarget, fastStreak: 0 };
  }

  const canPromote =
    (tierIdx === 0 && excessMs < 420 && ewmaExcessMs < 420 && ewmaBps > 260_000) ||
    (tierIdx === 1 && excessMs < 240 && ewmaExcessMs < 240 && ewmaBps > 650_000) ||
    (tierIdx === 2 && excessMs < 140 && ewmaExcessMs < 130 && ewmaBps > 1_600_000);

  if (!dropped && canPromote) {
    const streak = fastStreak + 1;
    if (streak >= 2) {
      const upTarget = (tierIdx < 3 && ewmaExcessMs < 130 && ewmaBps > 1_600_000) ? 3
        : (tierIdx < 2 && ewmaExcessMs < 240 && ewmaBps > 650_000) ? 2
        : 1;
      return { target: Math.max(tierIdx, upTarget), fastStreak: streak };
    }
    return { target: tierIdx, fastStreak: streak };
  }

  return { target: tierIdx, fastStreak: 0 };
}

class Viewer {
  constructor(ws, { who, scope, takeover, tab, layout, qMode, webp, net, hasHints }) {
    this.ws = ws;
    this.who = who || '';
    this.scope = scope;
    this.t = takeover ? takeovers.get(takeover) || null : null;
    this.wantTab = tab || null;
    this.page = null;
    this.cdp = null;
    this.mainFrameId = null;
    this.latest = null;  // newest frame not yet sent: { buf, w, h, settle }
    this.inflight = 0;
    this.sentQueue = []; // FIFO of { sentAt, bytes, settle } for throughput/congestion estimation
    this.lastSentBuf = null;
    this.lastScreencastBuf = null;
    this.meta = { w: 0, h: 0 };
    this.qMode = ['auto', 'saver', 'sharp'].includes(qMode) ? qMode : 'auto';
    this.webp = !!webp;
    const isMob = !!(layout && layout.mobile);
    this.tierIdx = initialTier({ qMode: this.qMode, mobile: isMob, net, hasHints });
    this.clientDpr = layout ? layout.dpr : 2;
    this.layout = layout ? { mobile: isMob, w: layout.w, h: layout.h, dpr: this.effectiveDpr(layout.dpr, isMob) } : null;
    this.appliedDpr = null;
    this.screencastOn = false;
    this.loading = false;
    this.loadingTimer = null;
    this.ewmaFrameMs = 200;
    this.ewmaExcessMs = 70;
    this.ewmaRttMs = 120;
    this.ewmaBps = isMob ? 800_000 : 2_400_000;
    this.fastStreak = 0;
    this.lastTierChangeAt = 0;
    this.gen = 0;        // incremented on input/scroll/nav to cancel stale settle captures
    this.settleTimer = null;
    this.pendingWheel = null;
    this.wheelBusy = false;
    this.pendingMove = null;
    this.moveBusy = false;
    this.tabsSig = '';
    this.closed = false;
    this.offPage = null;
    this.tickN = 0;
  }

  tier() { return TIERS[this.tierIdx]; }
  isMobileLayout() { return !!(this.layout && this.layout.mobile); }
  effectiveDpr(want = this.clientDpr, mobile = this.isMobileLayout()) {
    const cap = mobile ? this.tier().dpr : Math.min(2, this.tier().dpr);
    return Math.min(num(want, 1, 3, 2), cap);
  }

  send(obj) { if (this.ws.readyState === 1) this.ws.send(JSON.stringify(obj)); }

  sendQuality() {
    this.send({ t: 'quality', tier: this.tier().name, mode: this.qMode, bps: Math.round(this.ewmaBps), rtt: Math.round(this.ewmaRttMs) });
  }

  async start() {
    viewers.add(this);
    if (this.t) this.t.viewers.add(this);
    this.send({ t: 'hello', profile: currentProfile(), who: this.who, scope: this.scope, tier: this.tier().name, mode: this.qMode, takeover: this.t ? { id: this.t.id, msg: this.t.msg, agent: this.t.agent, since: this.t.started } : null });
    fire('remote-view', { action: 'open', scope: this.scope, takeover: this.t?.id || null });
    if (this.scope !== 'control') {
      await this.pickAndAttach();
      this.timer = setInterval(() => this.tick().catch(() => {}), 2500);
    }
    this.send({ t: 'state', browser: browserState() });
  }

  async pickAndAttach() {
    if (browserState() !== 'up') { this.send({ t: 'state', browser: browserState() }); return; }
    const ps = pages();
    const p = (this.t && !this.t.page.isClosed() ? this.t.page : null)
      || (this.wantTab && byId(this.wantTab))
      || (S.session.current && !S.session.current.isClosed() ? S.session.current : null)
      || ps.at(-1);
    this.wantTab = null;
    if (p) await this.attach(p);
    else this.send({ t: 'state', browser: 'up', tabs: 0 });
  }

  async tick() {
    if (this.closed) return;
    this.tickN++;
    const st = browserState();
    if (st !== this.lastState) { this.lastState = st; this.send({ t: 'state', browser: st }); }
    if (st !== 'up') { if (this.page) await this.detach(); return; }
    if (!this.page || this.page.isClosed() || !pages().includes(this.page)) await this.pickAndAttach();
    else if (this.tickN % 2 === 0 || S.agents?.list?.().some((a) => a.running)) this.front();
    await this.sendTabs();
  }

  front() { this.cdp?.send('Page.bringToFront').catch(() => {}); }

  async sendTabs(force = false) {
    const ps = pages();
    const tabs = await Promise.all(ps.map(async (p) => ({ id: tabId(p), title: await titleOf(p), url: p.url(), agent: S.session.ownerOf?.(p) || '' })));
    const msg = { t: 'tabs', tabs, cur: this.page ? tabId(this.page) : null };
    const sig = JSON.stringify(msg);
    if (force || sig !== this.tabsSig) { this.tabsSig = sig; this.send(msg); }
  }

  async pageInfo() {
    const p = this.page, c = this.cdp;
    if (!p || !c) return;
    const h = await race(c.send('Page.getNavigationHistory'), 800);
    this.send({ t: 'page', id: tabId(p), url: p.url(), title: await titleOf(p, 500), back: !!h && h.currentIndex > 0, fwd: !!h && h.currentIndex < h.entries.length - 1 });
  }

  setLoading(on) {
    const next = !!on;
    clearTimeout(this.loadingTimer);
    this.loadingTimer = null;
    if (next) {
      this.loadingTimer = setTimeout(() => { this.loadingTimer = null; this.setLoading(false); }, 20000);
    }
    if (this.loading === next) return;
    this.loading = next;
    this.send({ t: 'loading', on: next });
  }

  async detach() {
    clearTimeout(this.settleTimer);
    this.settleTimer = null;
    this.setLoading(false);
    this.lastSentBuf = null;
    this.lastScreencastBuf = null;
    this.mainFrameId = null;
    this.pendingMove = null;
    const c = this.cdp, p = this.page;
    this.cdp = null;
    this.page = null;
    this.screencastOn = false;
    this.offPage?.();
    this.offPage = null;
    if (!c) return;
    if (this.layout) await race(c.send('Emulation.clearDeviceMetricsOverride'), 800);
    await race(c.send('Page.stopScreencast'), 1000);
    await race(c.detach(), 1000);
    if (p && this.t?.page === p) {} // the takeover keeps its page
  }

  screencastParams() {
    const t = this.tier();
    const mob = this.isMobileLayout();
    return {
      format: 'jpeg',
      quality: mob ? t.quality : t.deskQ,
      maxWidth: mob ? t.maxW : t.deskW,
      maxHeight: mob ? t.maxH : t.deskH,
      everyNthFrame: t.nth,
    };
  }

  async restartScreencast(c = this.cdp) {
    if (!c || this.cdp !== c) return;
    this.lastScreencastBuf = null;
    // CDP rejects Page.startScreencast with "Screencast is already active" unless stopped first.
    if (this.screencastOn) {
      await race(c.send('Page.stopScreencast'), 600);
      this.screencastOn = false;
    }
    if (this.cdp !== c || this.closed) return;
    const ok = await c.send('Page.startScreencast', this.screencastParams()).then(() => true, () => false);
    if (this.cdp === c) this.screencastOn = ok;
  }

  async attach(page) {
    await this.detach();
    if (this.closed) return;
    this.page = page;
    this.gen++;
    let gotFirst = false;
    const c = this.cdp = await S.session.context.newCDPSession(page);
    await c.send('Page.enable').catch(() => {});
    const tree = await race(c.send('Page.getFrameTree'), 500);
    if (this.cdp !== c || this.closed) return;
    this.mainFrameId = tree?.frameTree?.frame?.id || null;
    const isMain = (fid) => !fid || !this.mainFrameId || fid === this.mainFrameId;
    c.on('Page.frameRequestedNavigation', (e) => { if (this.cdp === c && isMain(e?.frameId)) this.setLoading(true); });
    c.on('Page.frameStartedLoading', (e) => { if (this.cdp === c && isMain(e?.frameId)) this.setLoading(true); });
    c.on('Page.frameStoppedLoading', (e) => { if (this.cdp === c && isMain(e?.frameId)) this.setLoading(false); });
    c.on('Page.screencastFrame', (e) => {
      c.send('Page.screencastFrameAck', { sessionId: e.sessionId }).catch(() => {});
      if (this.cdp !== c) return;
      gotFirst = true;
      const buf = Buffer.from(e.data, 'base64');
      // Compare against the last screencast JPEG (not lastSentBuf, which may be a WebP settle still)
      // so identical compositor ticks after a settle frame never overwrite crisp text with lower-res JPEG.
      if (this.lastScreencastBuf && buf.length === this.lastScreencastBuf.length && buf.equals(this.lastScreencastBuf)) return;
      this.lastScreencastBuf = buf;
      this.gen++;
      this.latest = { buf, w: Math.round(e.metadata.deviceWidth), h: Math.round(e.metadata.deviceHeight), settle: false };
      this.pump();
    });
    // Headless Chrome paints only the front tab while anything is screencast.
    await c.send('Page.bringToFront').catch(() => {});
    if (this.layout) await this.applyLayout();
    await this.restartScreencast(c);
    // Give screencast a brief moment to emit its scaled first frame (much smaller than captureScreenshot);
    // fall back to a still if the page is static and doesn't paint right away.
    for (let i = 0; i < 6 && !gotFirst && this.cdp === c && !this.closed; i++) await sleep(20);
    if (!gotFirst && this.cdp === c && !this.closed) await this.still(c, page, { settle: false });
    const info = () => { this.gen++; this.pageInfo().catch(() => {}); };
    const nav = (f) => { if (f === page.mainFrame()) info(); };
    const onLoad = () => { this.setLoading(false); info(); };
    page.on('framenavigated', nav); page.on('load', onLoad);
    this.offPage = () => { page.off('framenavigated', nav); page.off('load', onLoad); };
    await this.pageInfo();
    await this.sendTabs(true);
  }

  scheduleSettle(overrideMs = null) {
    clearTimeout(this.settleTimer);
    this.settleTimer = null;
    const t = this.tier();
    const delay = overrideMs !== null ? overrideMs : t.settleMs;
    if (!delay || !this.cdp || this.closed) return;
    const genAt = this.gen;
    this.settleTimer = setTimeout(() => {
      this.settleTimer = null;
      if (this.closed || !this.cdp || genAt !== this.gen) return;
      if (this.inflight > 0 || this.latest) { this.scheduleSettle(delay); return; }
      this.still(this.cdp, this.page, { settle: true, genAt }).catch(() => {});
    }, delay);
  }

  pump() {
    const t = this.tier();
    if (!this.latest || this.inflight >= t.inflight || this.ws.readyState !== 1 || this.ws.bufferedAmount > 256 * 1024) return;
    const f = this.latest;
    this.latest = null;
    // Skip identical consecutive frames (e.g. idle page repaint or duplicate still).
    if (!f.settle && this.lastSentBuf && f.buf.length === this.lastSentBuf.length && f.buf.equals(this.lastSentBuf)) {
      return;
    }
    this.lastSentBuf = f.buf;
    if (f.w !== this.meta.w || f.h !== this.meta.h) { this.meta = { w: f.w, h: f.h }; this.send({ t: 'meta', w: f.w, h: f.h }); }
    this.inflight++;
    this.sentQueue.push({ sentAt: Date.now(), bytes: f.buf.length, settle: !!f.settle });
    if (this.sentQueue.length > 8) this.sentQueue.shift();
    this.ws.send(f.buf, { binary: true });
    if (!f.settle) this.scheduleSettle();
    clearTimeout(this.ackTimer);
    const stallMs = Math.min(12000, Math.max(4500, Math.round(this.ewmaFrameMs * 3.5)));
    this.ackTimer = setTimeout(() => {
      // Only release a lost-ack stall if the local socket isn't backed up; otherwise wait to avoid bufferbloat.
      if (this.ws.bufferedAmount > 64 * 1024) return;
      this.inflight = 0;
      this.sentQueue.length = 0;
      this.pump();
    }, stallMs);
  }

  onAck(d) {
    const item = this.sentQueue.shift();
    this.inflight = Math.max(0, this.inflight - 1);
    if (this.inflight === 0) clearTimeout(this.ackTimer);
    if (typeof d.rtt === 'number' && d.rtt >= 0 && d.rtt < 30000) {
      this.ewmaRttMs = this.ewmaRttMs * 0.65 + d.rtt * 0.35;
    }
    if (item) {
      const frameMs = Math.max(1, Date.now() - item.sentAt);
      const decodeMs = typeof d.decodeMs === 'number' && d.decodeMs >= 0 && d.decodeMs < 5000 ? d.decodeMs : 0;
      const excessMs = Math.max(0, frameMs - decodeMs - this.ewmaRttMs);
      this.ewmaFrameMs = this.ewmaFrameMs * 0.65 + frameMs * 0.35;
      this.ewmaExcessMs = this.ewmaExcessMs * 0.65 + excessMs * 0.35;
      // Only treat throughput samples as authoritative when the frame is large enough or genuinely delayed;
      // tiny login/white-page frames arriving within RTT would otherwise divide small bytes by jitter and
      // trap Auto in saver. When small frames arrive cleanly, let ewmaBps recover out of any prior drop.
      if (item.bytes >= 10_000 || excessMs >= 180) {
        const transferMs = Math.max(20, excessMs);
        const bps = (item.bytes * 8 * 1000) / transferMs;
        // Weight slow samples slightly faster so genuine 2G/3G congestion drops promptly.
        const alpha = bps < this.ewmaBps ? 0.5 : 0.35;
        this.ewmaBps = this.ewmaBps * (1 - alpha) + bps * alpha;
      } else if (excessMs < 140) {
        this.ewmaBps = Math.min(3_000_000, Math.max(this.ewmaBps, this.ewmaBps * 1.45 + 200_000));
      }
      this.adapt(frameMs, excessMs, false);
    }
    this.pump();
  }

  onDropped() {
    this.sentQueue.shift();
    this.inflight = Math.max(0, this.inflight - 1);
    if (this.inflight === 0) clearTimeout(this.ackTimer);
    this.ewmaBps = Math.min(this.ewmaBps * 0.5, 220_000);
    this.ewmaExcessMs = Math.max(this.ewmaExcessMs, 1200);
    this.adapt(2000, 1600, true);
    this.pump();
  }

  adapt(lastFrameMs, excessMs, dropped) {
    if (this.qMode !== 'auto') return;
    const now = Date.now();
    const next = chooseTier({
      tierIdx: this.tierIdx,
      qMode: this.qMode,
      lastFrameMs,
      excessMs,
      ewmaExcessMs: this.ewmaExcessMs,
      ewmaBps: this.ewmaBps,
      fastStreak: this.fastStreak,
      dropped,
    });
    this.fastStreak = next.fastStreak;
    const target = next.target;
    const cooldown = target < this.tierIdx ? 900 : (target === 3 && this.ewmaBps > 2_800_000 ? 700 : 1600);
    if (target !== this.tierIdx && (dropped || now - this.lastTierChangeAt >= cooldown)) {
      this.setTier(target);
    }
  }

  async setTier(nextIdx, { forceStill = false } = {}) {
    const idx = Math.max(0, Math.min(TIERS.length - 1, nextIdx));
    const changed = idx !== this.tierIdx;
    this.tierIdx = idx;
    this.lastTierChangeAt = Date.now();
    this.fastStreak = 0;
    if (!changed && !forceStill) return;
    this.sendQuality();
    if (!this.cdp) return;
    if (this.layout) {
      const wantDpr = this.effectiveDpr(this.clientDpr, this.layout.mobile);
      if (wantDpr !== this.layout.dpr) {
        this.layout = { ...this.layout, dpr: wantDpr };
        await this.applyLayout();
      }
    }
    await this.restartScreencast();
    if (forceStill || idx > 0) await this.still(this.cdp, this.page, { settle: true });
  }

  // One frame now, with the page's current size. Uses JPEG for low-quality fast stills and WebP for crisp settle frames.
  async still(c = this.cdp, page = this.page, { settle = false, genAt = null } = {}) {
    if (!c || !page) return;
    const t = this.tier();
    const mob = this.isMobileLayout();
    const vp = this.layout ? [this.layout.w, this.layout.h] : (await race(page.evaluate(() => [innerWidth, innerHeight]), 800) || [this.meta.w || 1280, this.meta.h || 800]);
    const quality = settle ? (mob ? t.settleQ : t.deskSettleQ) : (mob ? t.quality : t.deskQ);
    const format = this.webp && quality >= 50 ? 'webp' : 'jpeg';
    const shot = await capture(c, { format, quality }).catch(() => null);
    if (!shot || this.cdp !== c) return;
    if (genAt !== null && genAt !== this.gen) return; // user interacted while settle was capturing
    if (!settle && this.latest && this.latest.w === vp[0]) return;
    this.latest = { buf: Buffer.from(shot.data, 'base64'), w: vp[0], h: vp[1], settle };
    this.pump();
  }

  async applyLayout() {
    const l = this.layout;
    if (!this.cdp) return;
    if (!l) {
      this.appliedDpr = null;
      await this.cdp.send('Emulation.clearDeviceMetricsOverride').catch(() => {});
    } else {
      this.appliedDpr = l.dpr;
      await this.cdp.send('Emulation.setDeviceMetricsOverride', { width: l.w, height: l.h, deviceScaleFactor: l.dpr, mobile: !!l.mobile, screenWidth: l.w, screenHeight: l.h }).catch(() => {});
    }
  }

  takeoverEnded(goodbye, reason) {
    this.send({ t: 'ended', msg: goodbye || 'This step has ended.', reason: reason || '' });
  }

  async input(d) {
    const c = this.cdp;
    if (!c) return;
    this.gen++;
    clearTimeout(this.settleTimer);
    if (d.t !== 'mouse' || d.type !== 'mouseMoved') this.pendingMove = null;
    const mouse = (type, x, y, extra = {}) => c.send('Input.dispatchMouseEvent', { type, x, y, modifiers: 0, ...extra });
    let quickSettle = false;
    if (d.t === 'tap') {
      const x = num(d.x, 0, 10000), y = num(d.y, 0, 10000);
      // Pipeline all three events over the ordered CDP session to save two IPC round-trips per tap.
      await Promise.all([
        mouse('mouseMoved', x, y, { button: 'none' }),
        mouse('mousePressed', x, y, { button: 'left', buttons: 1, clickCount: 1 }),
        mouse('mouseReleased', x, y, { button: 'left', buttons: 0, clickCount: 1 }),
      ]);
      if (d.id !== undefined) this.send({ t: 'ack_in', id: d.id });
      quickSettle = true;
    } else if (d.t === 'mouse' && ['mousePressed', 'mouseReleased', 'mouseMoved'].includes(d.type)) {
      await mouse(d.type, num(d.x, 0, 10000), num(d.y, 0, 10000), { button: ['left', 'right', 'middle', 'none'].includes(d.button) ? d.button : 'none', buttons: num(d.buttons, 0, 7), clickCount: num(d.clickCount, 0, 3) });
      if (d.type === 'mouseReleased') {
        if (d.id !== undefined) this.send({ t: 'ack_in', id: d.id });
        quickSettle = true;
      }
    } else if (d.t === 'wheel') {
      await mouse('mouseWheel', num(d.x, 0, 10000), num(d.y, 0, 10000), { deltaX: num(d.dx, -5000, 5000), deltaY: num(d.dy, -5000, 5000) });
    } else if (d.t === 'key' && Object.hasOwn(KEYS, d.key)) {
      const [vk, text] = KEYS[d.key];
      const modifiers = d.shift ? 8 : 0;
      const base = { key: d.key === 'Space' ? ' ' : d.key, code: d.key, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers };
      await Promise.all([
        c.send('Input.dispatchKeyEvent', { type: text ? 'keyDown' : 'rawKeyDown', ...base, ...(text ? { text, unmodifiedText: text } : {}) }),
        c.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base }),
      ]);
      quickSettle = true;
    } else if (d.t === 'text' && typeof d.text === 'string' && d.text) {
      await c.send('Input.insertText', { text: d.text.slice(0, 5000) });
      quickSettle = true;
    }
    this.scheduleSettle(quickSettle ? Math.min(this.tier().settleMs || 260, 260) : null);
  }

  queueMove(d) {
    // Coalesce hover-only mouse moves out-of-band so moving the cursor never queues behind or delays clicks.
    this.pendingMove = { x: num(d.x, 0, 10000), y: num(d.y, 0, 10000) };
    if (this.moveBusy) return;
    this.moveBusy = true;
    (async () => {
      while (this.pendingMove && !this.closed) {
        const m = this.pendingMove;
        this.pendingMove = null;
        if (this.cdp) {
          await this.cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: m.x, y: m.y, button: 'none', buttons: 0, modifiers: 0 }).catch(() => {});
        }
      }
      this.moveBusy = false;
    })();
  }

  queueWheel(d) {
    // Coalesce rapid wheel deltas so slow links never build a deep CDP scroll queue.
    const dx = num(d.dx, -5000, 5000), dy = num(d.dy, -5000, 5000);
    if (this.pendingWheel) {
      this.pendingWheel.dx = num(this.pendingWheel.dx + dx, -5000, 5000);
      this.pendingWheel.dy = num(this.pendingWheel.dy + dy, -5000, 5000);
      this.pendingWheel.x = d.x;
      this.pendingWheel.y = d.y;
    } else {
      this.pendingWheel = { t: 'wheel', x: d.x, y: d.y, dx, dy };
    }
    if (this.wheelBusy) return;
    this.wheelBusy = true;
    (async () => {
      while (this.pendingWheel && !this.closed) {
        const w = this.pendingWheel;
        this.pendingWheel = null;
        await this.input(w).catch(() => {});
      }
      this.wheelBusy = false;
    })();
  }

  async command(d) {
    const s = S.session;
    switch (d.t) {
      case 'tap': case 'mouse': case 'key': case 'text': return this.input(d);
      case 'nav': {
        const url = normalizeUrl(d.url);
        if (!url) return this.send({ t: 'err', msg: 'Only http and https addresses open here.' });
        this.gen++;
        this.setLoading(true);
        await this.cdp?.send('Page.navigate', { url });
        return;
      }
      case 'back': case 'fwd': {
        const h = await this.cdp?.send('Page.getNavigationHistory');
        const e = h?.entries[h.currentIndex + (d.t === 'back' ? -1 : 1)];
        if (e) { this.gen++; this.setLoading(true); await this.cdp.send('Page.navigateToHistoryEntry', { entryId: e.id }); }
        return;
      }
      case 'reload': this.gen++; this.setLoading(true); await this.cdp?.send('Page.reload', {}); return;
      case 'tab': { const p = byId(d.id); if (p && p !== this.page) { if (this.t) this.t.page = p; await this.attach(p); } return; }
      case 'newtab': {
        if (browserState() !== 'up') return;
        const prev = s.current;
        const p = await s.context.newPage();
        if (prev && !prev.isClosed()) s.current = prev; // a tab the person opens must not become an agent's current tab
        const url = d.url ? normalizeUrl(d.url) : null;
        if (url) p.goto(url, { waitUntil: 'commit', timeout: 30000 }).catch(() => {});
        if (this.t) this.t.page = p;
        await this.attach(p);
        return;
      }
      case 'closetab': {
        const p = byId(d.id);
        if (!p || pages().length < 2) return this.send({ t: 'err', msg: 'The last tab stays open.' });
        if (this.t && p === this.t.page) return this.send({ t: 'err', msg: 'Hand back first: this is the tab the agent is waiting on.' });
        await p.close({ runBeforeUnload: false }).catch(() => {});
        if (p === this.page) await this.pickAndAttach();
        return;
      }
      case 'layout': {
        if (d.mobile) {
          this.clientDpr = num(d.dpr, 1, 3, 2);
          const next = { mobile: true, w: Math.round(num(d.w, 280, 1200, 390)), h: Math.round(num(d.h, 300, 2400, 700)), dpr: this.effectiveDpr(this.clientDpr, true) };
          if (this.layout && this.layout.mobile && this.layout.w === next.w && this.layout.h === next.h && this.layout.dpr === next.dpr) return;
          this.layout = next;
        } else if (Number(d.w) >= 900) {
          this.clientDpr = num(d.dpr, 1, 3, 2);
          const next = { mobile: false, w: Math.round(num(d.w, 900, 1920, 1280)), h: Math.round(num(d.h, 500, 1200, 800)), dpr: this.effectiveDpr(this.clientDpr, false) };
          if (this.layout && !this.layout.mobile && this.layout.w === next.w && this.layout.h === next.h && this.layout.dpr === next.dpr) return;
          this.layout = next;
        } else {
          if (!this.layout) return;
          this.layout = null;
        }
        await this.applyLayout();
        await this.restartScreencast();
        await this.still(this.cdp, this.page, { settle: false });
        return;
      }
      case 'start': if (browserState() === 'down') { this.send({ t: 'state', browser: 'starting' }); await s.ensure(); await this.pickAndAttach(); } return;
      case 'handback': {
        if (!this.t || this.t.done) return;
        this.t.done = true;
        this.t.by = this.who || 'someone on the surf site';
        this.send({ t: 'handedback' });
        return;
      }
      default: return;
    }
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.timer);
    clearTimeout(this.ackTimer);
    clearTimeout(this.settleTimer);
    clearTimeout(this.loadingTimer);
    viewers.delete(this);
    this.t?.viewers.delete(this);
    await this.detach();
    fire('remote-view', { action: 'close', scope: this.scope, takeover: this.t?.id || null });
  }
}

// From the daemon's HTTP server 'upgrade' event, after its own token check.
export function upgrade(req, socket, head) {
  if (!S) { socket.destroy(); return; }
  const u = new URL(req.url, 'http://x');
  const sp = u.searchParams;
  const mobile = sp.get('m') === '1';
  const deskW = !mobile && sp.get('m') === '0' ? Number(sp.get('w')) : 0;
  const layout = mobile ? {
    mobile: true,
    w: Math.round(num(sp.get('w'), 280, 1200, 390)),
    h: Math.round(num(sp.get('h'), 300, 2400, 700)),
    dpr: num(sp.get('dpr'), 1, 3, 2),
  } : (deskW >= 900 ? {
    mobile: false,
    w: Math.round(num(sp.get('w'), 900, 1920, 1280)),
    h: Math.round(num(sp.get('h'), 500, 1200, 800)),
    dpr: num(sp.get('dpr'), 1, 3, 2),
  } : null);
  const opts = {
    who: (sp.get('who') || '').slice(0, 120),
    scope: sp.get('scope') === 'control' ? 'control' : 'view',
    takeover: sp.get('takeover') || null,
    tab: sp.get('tab') || null,
    layout,
    qMode: sp.get('q') || 'auto',
    webp: sp.get('webp') === '1',
    net: (sp.get('net') || '').slice(0, 16),
    hasHints: sp.has('q') || sp.has('m') || sp.has('webp'),
  };
  wss.handleUpgrade(req, socket, head, (ws) => {
    const v = new Viewer(ws, opts);
    let chain = Promise.resolve();
    ws.on('message', (data, isBinary) => {
      if (isBinary) return;
      let d;
      try { d = JSON.parse(data.toString('utf8')); } catch { return; }
      if (!d || typeof d.t !== 'string') return;
      // Priority control messages bypass the serial input chain so acks, pings and quality switches never stall.
      if (d.t === 'ack') { v.onAck(d); return; }
      if (d.t === 'dropped') { v.onDropped(); return; }
      if (d.t === 'ping') { v.send({ t: 'pong', ts: d.ts || 0 }); return; }
      if (d.t === 'quality') {
        const m = ['auto', 'saver', 'sharp'].includes(d.mode) ? d.mode : 'auto';
        v.qMode = m;
        const target = m === 'saver' ? 0 : m === 'sharp' ? 3 : v.tierIdx;
        v.setTier(target, { forceStill: true }).catch(() => {});
        return;
      }
      if (d.t === 'net' && typeof d.rtt === 'number') {
        v.ewmaRttMs = v.ewmaRttMs * 0.6 + Math.min(30000, Math.max(0, d.rtt)) * 0.4;
        return;
      }
      // Wheel and hover-only mouse moves coalesce out-of-band so scrolling and hover never stall clicks.
      if (d.t === 'wheel') { v.queueWheel(d); return; }
      if (d.t === 'mouse' && d.type === 'mouseMoved' && !d.buttons) { v.queueMove(d); return; }
      // Start-page data runs off the input chain so SQLite reads never delay taps or typing.
      if (d.t === 'home') {
        homeData({
          fresh: !!d.fresh,
          icons: d.icons !== false,
          haveIcons: Array.isArray(d.haveIcons) ? d.haveIcons.slice(0, 80) : [],
          hash: typeof d.hash === 'string' ? d.hash.slice(0, 32) : '',
        }).then((h) => { if (h && !v.closed) v.send({ t: 'home', ...h }); }).catch(() => {});
        return;
      }
      // In order, one at a time: a tap must land before the text typed after it.
      chain = chain.then(() => v.command(d)).catch((e) => v.send({ t: 'err', msg: String(e?.message || e).split('\n')[0].slice(0, 200) }));
    });
    ws.on('close', () => { chain.finally(() => v.close()); });
    ws.on('error', () => {});
    v.start().catch((e) => v.send({ t: 'err', msg: String(e?.message || e).split('\n')[0].slice(0, 200) }));
  });
}

// For the connector's heartbeat: what this profile's browser is doing. Never launches Chrome.
export async function summary() {
  const st = browserState();
  const ps = st === 'up' ? pages() : [];
  const tabs = await Promise.all(ps.slice(0, 30).map(async (p) => ({ id: tabId(p), title: (await titleOf(p)).slice(0, 120), url: shortUrl(p.url()).slice(0, 200), agent: S.session.ownerOf?.(p) || '' })));
  let agents = [];
  try { agents = (S.agents?.list() || []).map((a) => ({ id: a.id, running: a.running, cmd: a.cmd, runningMs: a.runningMs, tabs: a.tabCount, lastUsed: a.lastUsed })); } catch {}
  return {
    browser: st,
    tabs,
    agents,
    handoff: !!S?.session?.handoff,
    viewers: viewers.size,
    takeovers: [...takeovers.values()].map((t) => ({ id: t.id, msg: t.msg.slice(0, 200), agent: t.agent, since: t.started, url: t.page.isClosed() ? '' : shortUrl(t.page.url()) })),
  };
}
