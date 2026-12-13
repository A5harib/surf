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
import { homeData } from './home.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const race = (p, ms) => Promise.race([Promise.resolve(p).catch(() => undefined), sleep(ms).then(() => undefined)]);
const fire = (type, data) => { try { emit(type, data); } catch {} };

let S = null; // { session, agents, profile }
export function init(ctx) { S = ctx; }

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
export const takeovers = new Map(); // id -> { id, page, msg, agent, started, done, by, viewers }

// Called by the handoff when a paired connector is running. Returns what handoffLive needs from a view.
export async function startTakeover({ page, msg, agent }) {
  const id = crypto.randomBytes(9).toString('base64url');
  const t = { id, page, msg, agent: agent || '', started: Date.now(), done: false, by: null, viewers: new Set() };
  takeovers.set(id, t);
  fire('takeover-start', { id, msg, agent: t.agent, profile: S?.profile || 'default', title: await titleOf(page, 600), url: shortUrl(page.url()) });
  return {
    url: `takeover ${id} (open it from the surf site)`,
    mode: 'remote',
    id,
    state: { get page() { return t.page; } },
    blocked: 0,
    async show(p) { t.page = p; await Promise.all([...t.viewers].map((v) => v.attach(p).catch(() => {}))); },
    async tabs() { for (const v of t.viewers) v.sendTabs(true).catch(() => {}); },
    async front() { for (const v of t.viewers) v.front(); },
    get done() { return t.done; },
    get closed() { return false; },
    get doneReason() { return t.done ? `done: handed back${t.by ? ` by ${t.by}` : ''} after ${Math.round((Date.now() - t.started) / 1000)}s` : null; },
    async close(goodbye, reason) {
      if (!takeovers.has(id)) return;
      takeovers.delete(id);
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

class Viewer {
  constructor(ws, { who, scope, takeover, tab }) {
    this.ws = ws;
    this.who = who || '';
    this.scope = scope;
    this.t = takeover ? takeovers.get(takeover) || null : null;
    this.wantTab = tab || null;
    this.page = null;
    this.cdp = null;
    this.latest = null;  // newest frame not yet sent: { buf, w, h }
    this.inflight = 0;
    this.meta = { w: 0, h: 0 };
    this.layout = null;   // { w, h, dpr } while the phone layout is on
    this.tabsSig = '';
    this.closed = false;
    this.offPage = null;
  }

  send(obj) { if (this.ws.readyState === 1) this.ws.send(JSON.stringify(obj)); }

  async start() {
    viewers.add(this);
    if (this.t) this.t.viewers.add(this);
    this.send({ t: 'hello', profile: S?.profile || 'default', who: this.who, scope: this.scope, takeover: this.t ? { id: this.t.id, msg: this.t.msg, agent: this.t.agent, since: this.t.started } : null });
    fire('remote-view', { action: 'open', scope: this.scope, takeover: this.t?.id || null });
    if (this.scope !== 'control') {
      await this.pickAndAttach();
      this.timer = setInterval(() => this.tick().catch(() => {}), 1000);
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
    const st = browserState();
    if (st !== this.lastState) { this.lastState = st; this.send({ t: 'state', browser: st }); }
    if (st !== 'up') { if (this.page) await this.detach(); return; }
    if (!this.page || this.page.isClosed() || !pages().includes(this.page)) await this.pickAndAttach();
    else this.front();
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

  async detach() {
    const c = this.cdp, p = this.page;
    this.cdp = null;
    this.page = null;
    this.offPage?.();
    this.offPage = null;
    if (!c) return;
    if (this.layout) await race(c.send('Emulation.clearDeviceMetricsOverride'), 800);
    await race(c.send('Page.stopScreencast'), 1000);
    await race(c.detach(), 1000);
    if (p && this.t?.page === p) {} // the takeover keeps its page
  }

  async attach(page) {
    await this.detach();
    if (this.closed) return;
    this.page = page;
    const c = this.cdp = await S.session.context.newCDPSession(page);
    c.on('Page.screencastFrame', (e) => {
      c.send('Page.screencastFrameAck', { sessionId: e.sessionId }).catch(() => {});
      if (this.cdp !== c) return;
      this.latest = { buf: Buffer.from(e.data, 'base64'), w: Math.round(e.metadata.deviceWidth), h: Math.round(e.metadata.deviceHeight) };
      this.pump();
    });
    // Headless Chrome paints only the front tab while anything is screencast.
    await c.send('Page.bringToFront').catch(() => {});
    if (this.layout) await this.applyLayout();
    await c.send('Page.startScreencast', { format: 'jpeg', quality: 62, maxWidth: 1600, maxHeight: 2400, everyNthFrame: 1 }).catch(() => {});
    // The screencast only speaks when the page paints: start from a still so the view is never empty.
    await this.still(c, page);
    const info = () => this.pageInfo().catch(() => {});
    const nav = (f) => { if (f === page.mainFrame()) info(); };
    page.on('framenavigated', nav); page.on('load', info);
    this.offPage = () => { page.off('framenavigated', nav); page.off('load', info); };
    await this.pageInfo();
    await this.sendTabs(true);
  }

  pump() {
    if (!this.latest || this.inflight >= 2 || this.ws.readyState !== 1 || this.ws.bufferedAmount > 4e6) return;
    const f = this.latest;
    this.latest = null;
    if (f.w !== this.meta.w || f.h !== this.meta.h) { this.meta = { w: f.w, h: f.h }; this.send({ t: 'meta', w: f.w, h: f.h }); }
    this.inflight++;
    this.ws.send(f.buf, { binary: true });
    clearTimeout(this.ackTimer);
    this.ackTimer = setTimeout(() => { this.inflight = 0; this.pump(); }, 4000); // a lost ack must not freeze the view
  }

  // One frame now, with the page's current size. The screencast only speaks when the page paints, so a
  // fresh view or a layout change on a still page would otherwise show nothing, or the old size.
  async still(c = this.cdp, page = this.page) {
    if (!c || !page) return;
    const vp = await race(page.evaluate(() => [innerWidth, innerHeight]), 800) || [this.meta.w || 1280, this.meta.h || 800];
    const shot = await capture(c, { format: 'jpeg', quality: 62 }).catch(() => null);
    if (shot && this.cdp === c && (!this.latest || this.latest.w !== vp[0])) { this.latest = { buf: Buffer.from(shot.data, 'base64'), w: vp[0], h: vp[1] }; this.pump(); }
  }

  async applyLayout() {
    const l = this.layout;
    if (!this.cdp) return;
    if (!l) await this.cdp.send('Emulation.clearDeviceMetricsOverride').catch(() => {});
    else await this.cdp.send('Emulation.setDeviceMetricsOverride', { width: l.w, height: l.h, deviceScaleFactor: l.dpr, mobile: true, screenWidth: l.w, screenHeight: l.h }).catch(() => {});
  }

  takeoverEnded(goodbye, reason) {
    this.send({ t: 'ended', msg: goodbye || 'This step has ended.', reason: reason || '' });
  }

  async input(d) {
    const c = this.cdp;
    if (!c) return;
    const mouse = (type, x, y, extra = {}) => c.send('Input.dispatchMouseEvent', { type, x, y, modifiers: 0, ...extra });
    if (d.t === 'tap') {
      const x = num(d.x, 0, 10000), y = num(d.y, 0, 10000);
      await mouse('mouseMoved', x, y, { button: 'none' });
      await mouse('mousePressed', x, y, { button: 'left', buttons: 1, clickCount: 1 });
      await mouse('mouseReleased', x, y, { button: 'left', buttons: 0, clickCount: 1 });
    } else if (d.t === 'mouse' && ['mousePressed', 'mouseReleased', 'mouseMoved'].includes(d.type)) {
      await mouse(d.type, num(d.x, 0, 10000), num(d.y, 0, 10000), { button: ['left', 'right', 'middle', 'none'].includes(d.button) ? d.button : 'none', buttons: num(d.buttons, 0, 7), clickCount: num(d.clickCount, 0, 3) });
    } else if (d.t === 'wheel') {
      await mouse('mouseWheel', num(d.x, 0, 10000), num(d.y, 0, 10000), { deltaX: num(d.dx, -5000, 5000), deltaY: num(d.dy, -5000, 5000) });
    } else if (d.t === 'key' && Object.hasOwn(KEYS, d.key)) {
      const [vk, text] = KEYS[d.key];
      const modifiers = d.shift ? 8 : 0;
      const base = { key: d.key === 'Space' ? ' ' : d.key, code: d.key, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers };
      await c.send('Input.dispatchKeyEvent', { type: text ? 'keyDown' : 'rawKeyDown', ...base, ...(text ? { text, unmodifiedText: text } : {}) });
      await c.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
    } else if (d.t === 'text' && typeof d.text === 'string' && d.text) {
      await c.send('Input.insertText', { text: d.text.slice(0, 5000) });
    }
  }

  async command(d) {
    const s = S.session;
    switch (d.t) {
      case 'ack': this.inflight = Math.max(0, this.inflight - 1); clearTimeout(this.ackTimer); this.pump(); return;
      case 'tap': case 'mouse': case 'wheel': case 'key': case 'text': return this.input(d);
      case 'nav': {
        const url = normalizeUrl(d.url);
        if (!url) return this.send({ t: 'err', msg: 'Only http and https addresses open here.' });
        await this.cdp?.send('Page.navigate', { url });
        return;
      }
      case 'back': case 'fwd': {
        const h = await this.cdp?.send('Page.getNavigationHistory');
        const e = h?.entries[h.currentIndex + (d.t === 'back' ? -1 : 1)];
        if (e) await this.cdp.send('Page.navigateToHistoryEntry', { entryId: e.id });
        return;
      }
      case 'reload': await this.cdp?.send('Page.reload', {}); return;
      // The start page the live view draws over a blank tab: frequent sites, recent pages, suggestions.
      case 'home': { const h = await homeData({ fresh: !!d.fresh }).catch(() => null); if (h) this.send({ t: 'home', ...h }); return; }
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
        this.layout = d.mobile ? { w: Math.round(num(d.w, 280, 1200, 390)), h: Math.round(num(d.h, 300, 2400, 700)), dpr: num(d.dpr, 1, 3, 2) } : null;
        await this.applyLayout();
        await this.still();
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
  const opts = {
    who: (u.searchParams.get('who') || '').slice(0, 120),
    scope: u.searchParams.get('scope') === 'control' ? 'control' : 'view',
    takeover: u.searchParams.get('takeover') || null,
    tab: u.searchParams.get('tab') || null,
  };
  wss.handleUpgrade(req, socket, head, (ws) => {
    const v = new Viewer(ws, opts);
    let chain = Promise.resolve();
    ws.on('message', (data, isBinary) => {
      if (isBinary) return;
      let d;
      try { d = JSON.parse(data.toString('utf8')); } catch { return; }
      if (!d || typeof d.t !== 'string') return;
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
