// Network features an agent needs on top of `surf network`:
//
//   route / unroute / routes   mock or block requests (CDP Fetch, own session per page)
//   body                       response body of a recent request
//   har start|stop             record traffic to a HAR 1.2 file
//   request                    HTTP call that shares the browser's cookies (context.request)
//
// Routes use CDP Fetch.enable with one urlPattern per route, so Chrome pauses only
// requests that can match; the rest of the traffic never goes through Node. src/fast.js
// keeps its own CDP session with its own Fetch patterns (by resource type). Fetch
// interception is per session in Chrome, so the two do not see or undo each other.
//
// Everything here is context-wide (like fast mode): routes and the HAR follow new tabs.
// If Chrome relaunches (surf show / hide), a cheap watcher rebinds to the new context.
//
// Hooks commands.js and browser.js may call (all optional):
//   netHook(page)        record responses from the first request of every page
//   netReady()           resolves once routes are installed on every known page
//   reapplyNet(context)  rebind after Chrome relaunched
//
// Also exported: installDocumentDomainGuard(ctx, rules), which checks top-level document navigations
// (typed URLs, clicks, redirects, location changes) against domain allow/deny rules and the shared
// cooldown ledger (src/ledger.js). It pauses only main-frame documents, so it costs nothing per subresource.
import fs from 'node:fs';
import path from 'node:path';
globalThis.__surfNetLoaded = true;

// Defined here, not imported: import() resolves paths against the file it is written in.
const optional = (f) => import(f).catch(() => ({}));
const ledger = await optional('./ledger.js');

const RING = 300;          // recorded responses per page
const BODY_MAX = 4000;     // default characters of body printed
const HAR_BODY_MAX = 1 << 20;

const st = {
  root: null,              // the real Session (not an agent view)
  ctx: null,               // context we are bound to
  pageHandler: null,
  routes: [],              // { id, glob, re, method, status, headers, body (Buffer), type, abort, hits }
  nextId: 1,
  fetch: new Map(),        // Page -> { cdp, ready: Promise }
  pending: new Set(),
  har: null,               // { t0, entries: [], bodies }
  watcher: null,
};
const RESP = new WeakMap(); // Page -> [{ resp, t }]
const HOOKED = new WeakSet();

const clip = (s, n) => (s.length > n ? s.slice(0, n - 1) + '…' : s);
const one = (e) => String(e?.message ?? e).split('\n')[0].replace(/^[A-Za-z]+\.[A-Za-z]+: /, '');
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
const bytes = (n) => (n < 1024 ? `${n}B` : n < 1 << 20 ? `${(n / 1024).toFixed(1)}KB` : `${(n / 1048576).toFixed(1)}MB`);

// The client only gives a value to a few known flags (--out, --type, --url, --max...).
// For the rest, "--status 404" arrives as status=true plus a stray "404" in args.
// Positionals come first, so the stray words at the end belong, in order, to the
// value flags that came through as `true`. "--status=404" always works.
export function takeValues(args, f, names, min = 0) {
  const want = Object.keys(f).filter((k) => names.includes(k) && f[k] === true);
  if (want.length && want.length > args.length - min) throw new Error(`--${want[want.length - 1]} needs a value, for example --${want[want.length - 1]}=VALUE`);
  const pos = args.slice(0, args.length - want.length);
  const extra = args.slice(args.length - want.length);
  const out = { ...f };
  want.forEach((k, i) => { out[k] = extra[i]; });
  return { pos, f: out };
}

// ---- binding to the browser context ---------------------------------------

function realCtx(s) {
  const root = s.root || s;
  st.root = root;
  ledger.trackSession?.(root); // lets captcha.js map a page back to its agent
  return root.context;
}

function bind(s) {
  const ctx = realCtx(s);
  if (!ctx) throw new Error('no browser. Run "surf open <url>" first.');
  if (ctx !== st.ctx) rebind(ctx);
  for (const p of ctx.pages()) onPage(p);
  if (!st.watcher) {
    // Chrome relaunch (show/hide, crash) gives a new context. Rebind if there is anything to carry over.
    st.watcher = setInterval(() => {
      const c = st.root?.context;
      if (c && c !== st.ctx && (st.routes.length || st.har)) rebind(c);
    }, 500);
    st.watcher.unref();
  }
  return ctx;
}

function rebind(ctx) {
  if (st.ctx && st.pageHandler) { try { st.ctx.off('page', st.pageHandler); } catch {} }
  st.fetch.clear();
  st.ctx = ctx;
  st.pageHandler = (p) => onPage(p);
  ctx.on('page', st.pageHandler);
  for (const p of ctx.pages()) onPage(p);
}

export async function reapplyNet(ctx) {
  if (!ctx) return;
  if (ctx !== st.ctx) rebind(ctx);
  await netReady();
}

export async function netReady() {
  while (st.pending.size) await Promise.all([...st.pending]);
}

function track(p) {
  st.pending.add(p);
  p.catch(() => {}).finally(() => st.pending.delete(p));
  return p;
}

function onPage(page) {
  netHook(page);
  if (st.routes.length) track(syncFetch(page));
}

// Record responses (for `body`) and HAR entries. Cheap: one listener per event.
export function netHook(page) {
  if (HOOKED.has(page)) return;
  HOOKED.add(page);
  const ring = [];
  RESP.set(page, ring);
  page.on('request', (r) => { if (st.har) harStart(page, r); });
  page.on('response', (resp) => {
    ring.push({ resp, t: Date.now() });
    if (ring.length > RING) ring.shift();
    if (st.har) harResponse(resp);
  });
  page.on('requestfinished', (r) => { if (st.har) harEnd(r, null); });
  page.on('requestfailed', (r) => { if (st.har) harEnd(r, r.failure()?.errorText || 'failed'); });
}

// ---- routes ----------------------------------------------------------------

const ESC = (s) => s.replace(/[.+^${}()|[\]\\?]/g, '\\$&');

// Playwright style globs: ** any characters, * anything but "/". `?` is a literal
// (query strings). No wildcard at all means "URL contains this".
function globRe(glob) {
  if (!/\*/.test(glob)) return new RegExp(ESC(glob).replace(/\*/g, ''));
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') { re += '.*'; i++; if (glob[i + 1] === '/') { re += '/?'; i++; } }
      else re += '[^/]*';
    } else re += ESC(c);
  }
  return new RegExp(`^${re}$`);
}

// CDP urlPattern: * any characters, ? one character, backslash escapes. Looser than
// the glob on purpose; the exact check happens in requestPaused.
function cdpPattern(glob) {
  const esc = glob.replace(/[\\?]/g, '\\$&').replace(/\*+/g, '*');
  return /\*/.test(glob) ? esc : `*${esc}*`;
}

const findRoute = (url, method) => {
  for (let i = st.routes.length - 1; i >= 0; i--) { // newest route wins, like Playwright
    const r = st.routes[i];
    if (r.method && r.method !== method && !(method === 'OPTIONS')) continue;
    if (r.re.test(url)) return r;
  }
  return null;
};

async function syncFetch(page) {
  if (page.isClosed()) return;
  if (!st.routes.length && !st.fetch.has(page)) return;
  let e = st.fetch.get(page);
  if (!e) {
    e = { cdp: null };
    st.fetch.set(page, e);
    e.ready = (async () => {
      const cdp = await st.ctx.newCDPSession(page);
      e.cdp = cdp;
      cdp.on('Fetch.requestPaused', (ev) => paused(cdp, ev).catch(() => {}));
      page.once('close', () => st.fetch.delete(page));
    })();
  }
  await e.ready;
  const cdp = e.cdp;
  if (!st.routes.length) {
    await cdp.send('Fetch.disable').catch(() => {});
    await cdp.send('Network.setBypassServiceWorker', { bypass: false }).catch(() => {});
    return;
  }
  // A service worker would answer the request before Fetch sees it, so mocks would silently not apply.
  await cdp.send('Network.setBypassServiceWorker', { bypass: true }).catch(() => {});
  const patterns = [...new Set(st.routes.map((r) => cdpPattern(r.glob)))].map((urlPattern) => ({ urlPattern, requestStage: 'Request' }));
  await cdp.send('Fetch.enable', { patterns });
}

async function syncAll() {
  // A tab closing mid-way must not fail the command.
  await Promise.all(st.ctx.pages().map((p) => track(syncFetch(p)).catch(() => {})));
}

async function paused(cdp, ev) {
  const { requestId, request } = ev;
  const r = findRoute(request.url, request.method);
  if (!r) return cdp.send('Fetch.continueRequest', { requestId });
  r.hits++;
  if (r.abort) return cdp.send('Fetch.failRequest', { requestId, errorReason: 'Failed' });
  const h = Object.fromEntries(Object.entries(request.headers || {}).map(([k, v]) => [k.toLowerCase(), v]));
  const headers = { ...r.headers };
  const lower = new Set(Object.keys(headers).map((k) => k.toLowerCase()));
  // A mocked cross-origin API must still pass CORS, or the page's fetch() throws.
  if (h.origin && !lower.has('access-control-allow-origin')) {
    headers['access-control-allow-origin'] = h.origin;
    headers['access-control-allow-credentials'] = 'true';
    headers.vary = 'Origin';
    const custom = Object.keys(r.headers).join(', ');
    if (custom && !lower.has('access-control-expose-headers')) headers['access-control-expose-headers'] = custom;
  }
  if (request.method === 'OPTIONS' && h['access-control-request-method']) {
    headers['access-control-allow-methods'] = h['access-control-request-method'];
    if (h['access-control-request-headers']) headers['access-control-allow-headers'] = h['access-control-request-headers'];
    return cdp.send('Fetch.fulfillRequest', { requestId, responseCode: 204, responseHeaders: hdrList(headers), body: '' });
  }
  if (!lower.has('content-type')) headers['content-type'] = r.type;
  return cdp.send('Fetch.fulfillRequest', { requestId, responseCode: r.status, responseHeaders: hdrList(headers), body: r.body.toString('base64') });
}

const hdrList = (o) => Object.entries(o).map(([name, value]) => ({ name, value: String(value) }));

function parseHeaders(f) {
  const out = {};
  if (f.header !== undefined) {
    for (const line of String(f.header).split(/\n|\s*;;\s*/)) {
      if (!line.trim()) continue;
      const i = line.indexOf(':');
      if (i < 1) throw new Error(`bad --header "${line}". Use --header "Name: value", or --headers '{"Name":"value"}' for several.`);
      out[line.slice(0, i).trim()] = line.slice(i + 1).trim();
    }
  }
  if (f.headers !== undefined) {
    let o;
    try { o = JSON.parse(f.headers); } catch { o = null; }
    if (!o || typeof o !== 'object' || Array.isArray(o)) throw new Error(`--headers must be a JSON object, for example --headers '{"X-Test":"1"}'`);
    Object.assign(out, o);
  }
  return out;
}

const TYPES = { '.json': 'application/json', '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8', '.txt': 'text/plain; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.xml': 'application/xml', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.csv': 'text/csv' };

const looksJson = (t) => { const x = t.trim(); if (!/^[[{]/.test(x)) return false; try { JSON.parse(x); return true; } catch { return false; } };

function readFile(p, flag) {
  const abs = path.resolve(p);
  if (!fs.existsSync(abs)) throw new Error(`${flag} file not found: ${abs}. Give an absolute path; relative paths resolve from the daemon's folder.`);
  return fs.readFileSync(abs);
}

const VAL_ROUTE = ['status', 'body', 'body-file', 'header', 'headers', 'method', 'type'];

function describe(r) {
  const what = r.abort ? 'abort' : `${r.status} ${r.type.split(';')[0]} ${bytes(r.body.length)}`;
  return `${r.id}  ${r.method ? r.method + ' ' : ''}${r.glob}  -> ${what}  hits ${r.hits}`;
}

function routeList() {
  if (!st.routes.length) return 'no routes. Add one: surf route "**/api/*" --body \'{"ok":true}\'';
  return [`routes (${st.routes.length}):`, ...st.routes.map((r) => '  ' + describe(r))].join('\n');
}

// ---- response bodies -------------------------------------------------------

const TEXTY = /^(text\/|application\/(json|.*\+json|javascript|ecmascript|xml|.*\+xml|x-www-form-urlencoded|graphql)|image\/svg)/i;

function findResponse(s, part) {
  const cur = s.current && !s.current.isClosed() ? s.current : null;
  const pages = [cur, ...(s.pages ? s.pages() : [])].filter((p, i, a) => p && a.indexOf(p) === i);
  for (const p of pages) {
    const ring = RESP.get(p) || [];
    for (let i = ring.length - 1; i >= 0; i--) if (ring[i].resp.url().includes(part)) return ring[i].resp;
  }
  return null;
}

async function bodyText(buf, type, max) {
  if (!TEXTY.test(type || '') && buf.includes(0)) return `(binary, ${bytes(buf.length)}. Save it with --out file)`;
  const t = buf.toString('utf8');
  return t.length > max ? `${t.slice(0, max)}\n… (${t.length - max} more characters. Use --max N or --out file)` : t;
}

function save(out, buf) {
  const abs = path.resolve(out);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, buf);
  return abs;
}

// ---- HAR -------------------------------------------------------------------

const HAR_REQ = new WeakMap(); // Request -> entry

function harStart(page, r) {
  const e = { req: r, page, t: Date.now(), tResp: null, tEnd: null, resp: null, err: null };
  HAR_REQ.set(r, e);
  st.har.entries.push(e);
}
function harResponse(resp) {
  const e = HAR_REQ.get(resp.request());
  if (e) { e.resp = resp; e.tResp = Date.now(); }
}
function harEnd(r, err) {
  const e = HAR_REQ.get(r);
  if (e) { e.tEnd = Date.now(); e.err = err; }
}

const nv = (o) => Object.entries(o || {}).map(([name, value]) => ({ name, value: String(value) }));

async function harEntry(e, bodies) {
  const r = e.req;
  const [reqH, respH] = await Promise.all([
    r.allHeaders().catch(() => r.headers()),
    e.resp ? e.resp.allHeaders().catch(() => e.resp.headers()) : null,
  ]);
  let qs = [];
  try { qs = [...new URL(r.url()).searchParams].map(([name, value]) => ({ name, value })); } catch {}
  const post = r.postData();
  const mime = respH?.['content-type'] || '';
  const content = { size: 0, mimeType: mime };
  if (e.resp && bodies) {
    const buf = await e.resp.body().catch(() => null);
    if (buf) {
      content.size = buf.length;
      if (buf.length <= HAR_BODY_MAX) {
        if (TEXTY.test(mime)) content.text = buf.toString('utf8');
        else { content.text = buf.toString('base64'); content.encoding = 'base64'; }
      } else content.comment = 'body over 1MB, not stored';
    }
  }
  const end = e.tEnd || e.tResp || e.t;
  const wait = e.tResp ? e.tResp - e.t : end - e.t;
  return {
    startedDateTime: new Date(e.t).toISOString(),
    time: end - e.t,
    request: {
      method: r.method(), url: r.url(), httpVersion: 'HTTP/1.1', cookies: [], headers: nv(reqH), queryString: qs,
      ...(post != null ? { postData: { mimeType: reqH['content-type'] || '', text: post } } : {}),
      headersSize: -1, bodySize: post != null ? Buffer.byteLength(post) : 0,
    },
    response: e.resp ? {
      status: e.resp.status(), statusText: e.resp.statusText(), httpVersion: 'HTTP/1.1', cookies: [], headers: nv(respH),
      content, redirectURL: respH?.location || '', headersSize: -1, bodySize: content.size || -1,
    } : { status: 0, statusText: '', httpVersion: '', cookies: [], headers: [], content, redirectURL: '', headersSize: -1, bodySize: -1, _error: e.err || 'no response' },
    cache: {},
    timings: { send: 0, wait, receive: e.tResp ? end - e.tResp : 0 },
    _resourceType: r.resourceType(),
  };
}

// ---- document domain guard ----------------------------------------------------------------------------------

// installDocumentDomainGuard(ctx, { allowDomains, denyDomains, ledger, agentOf, check, onBlock, mode })
//   allowDomains  [domain]  when non-empty, only these (and their subdomains) may load as a top-level page
//   denyDomains   [domain]  never these (and their subdomains); deny wins over allow
//   ledger        true      also refuse domains the shared ledger has cooling down for this page's agent
//   agentOf       (page) => agent id, for the ledger check (default: the page's owner, if known)
//   check         (url, page) => reason string to block, or falsy. Runs after the rules.
//   onBlock       ({ url, domain, reason, page }) => void
//   mode          'fail' (default): the navigation fails with net::ERR_BLOCKED_BY_CLIENT (an error page)
//                 'stay': it fails with net::ERR_ABORTED, which Chrome drops silently: the tab stays put
// -> { blocked: [{ url, domain, reason, t }], update(rules), remove() }
// One guard per context: installing again updates the rules of the existing one.
// Only http(s) top-level documents are checked. Frames, subresources and about:/data:/blob: pages pass.
// Each page gets its own CDP session with a Fetch pattern on Document requests, separate from routes and
// fast mode (Fetch interception is per session), so mocks and blocklists keep working unchanged.
const GUARDS = new WeakMap(); // ctx -> guard

const hostIn = (host, list) => list.some((d) => { d = String(d).toLowerCase().replace(/^\*\./, '').replace(/^\./, ''); return host === d || host.endsWith('.' + d); });

export function guardVerdict(url, rules = {}) {
  let u;
  try { u = new URL(url); } catch { return null; }
  if (!/^https?:$/.test(u.protocol)) return null;
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const domain = ledger.domainOf ? ledger.domainOf(host) : host;
  const deny = rules.denyDomains || [], allow = rules.allowDomains || [];
  if (deny.length && hostIn(host, deny)) return { domain, reason: `blocked: ${host} is on the deny list` };
  if (allow.length && !hostIn(host, allow)) return { domain, reason: `blocked: ${host} is not on the allow list (${allow.join(', ')})` };
  return { domain, reason: null };
}

export async function installDocumentDomainGuard(ctx, rules = {}) {
  if (!ctx) throw new Error('installDocumentDomainGuard needs a browser context');
  const old = GUARDS.get(ctx);
  if (old) { old.update(rules); return old; }
  const g = { rules: { ...rules }, blocked: [], sessions: new Map(), removed: false };
  const decide = async (url, page) => {
    const v = guardVerdict(url, g.rules);
    if (!v) return null;
    if (v.reason) return v;
    if (g.rules.ledger && ledger.checkDomain) {
      const agent = g.rules.agentOf ? g.rules.agentOf(page) : ledger.agentOfPage?.(page) || '';
      const r = ledger.checkDomain(v.domain, { kind: 'read', agent });
      if (!r.ok) return { domain: v.domain, reason: r.reason };
    }
    if (g.rules.check) {
      const why = await Promise.resolve(g.rules.check(url, page)).catch(() => null);
      if (why) return { domain: v.domain, reason: String(why) };
    }
    return null;
  };
  const attach = async (page) => {
    if (g.removed || page.isClosed() || g.sessions.has(page)) return;
    const e = { cdp: null, main: null };
    g.sessions.set(page, e);
    page.once('close', () => g.sessions.delete(page));
    try {
      const cdp = await ctx.newCDPSession(page);
      e.cdp = cdp;
      const tree = await cdp.send('Page.getFrameTree').catch(() => null);
      e.main = tree?.frameTree?.frame?.id || null;
      cdp.on('Fetch.requestPaused', async (ev) => {
        const go = () => cdp.send('Fetch.continueRequest', { requestId: ev.requestId }).catch(() => {});
        try {
          // The main frame's id is the page's; read it again if it was not known yet.
          if (!e.main) e.main = (await cdp.send('Page.getFrameTree').catch(() => null))?.frameTree?.frame?.id || null;
          if (g.removed || ev.resourceType !== 'Document' || (e.main && ev.frameId !== e.main)) return go();
          const v = await decide(ev.request.url, page);
          if (!v) return go();
          const hit = { url: ev.request.url, domain: v.domain, reason: v.reason, t: Date.now() };
          g.blocked.push(hit);
          if (g.blocked.length > 100) g.blocked.shift();
          try { g.rules.onBlock?.({ ...hit, page }); } catch {}
          return cdp.send('Fetch.failRequest', { requestId: ev.requestId, errorReason: g.rules.mode === 'stay' ? 'Aborted' : 'BlockedByClient' }).catch(go);
        } catch { return go(); }
      });
      await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*', resourceType: 'Document', requestStage: 'Request' }] });
    } catch { g.sessions.delete(page); }
  };
  g.onPage = (p) => { attach(p).catch(() => {}); };
  ctx.on('page', g.onPage);
  await Promise.all(ctx.pages().map((p) => attach(p).catch(() => {})));
  g.update = (r = {}) => { Object.assign(g.rules, r); };
  g.remove = async () => {
    g.removed = true;
    try { ctx.off('page', g.onPage); } catch {}
    GUARDS.delete(ctx);
    await Promise.all([...g.sessions.values()].map(async (e) => { await e.cdp?.send('Fetch.disable').catch(() => {}); await e.cdp?.detach().catch(() => {}); }));
    g.sessions.clear();
  };
  const api = { get blocked() { return g.blocked; }, get rules() { return g.rules; }, update: g.update, remove: g.remove };
  GUARDS.set(ctx, api);
  return api;
}

// ---- commands ----------------------------------------------------------------

const METHODS = /^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)$/i;

export const netCommands = {
  // route <url-glob> [--status N] [--body text | --body-file path] [--type mime] [--header "K: v"] [--headers json] [--method M] [--abort]
  // route (no args) lists routes
  async route(s, args, flags) {
    const { pos, f } = takeValues(args, flags, VAL_ROUTE, Object.keys(flags).length ? 1 : 0);
    bind(s);
    const [glob] = pos;
    if (!glob && Object.keys(flags).length) throw new Error('route needs a URL pattern, then a value after each flag: surf route "**/api/*" --status=404');
    if (!glob) return routeList();
    if (pos.length > 1) throw new Error(`route takes one URL pattern, got ${pos.length} words. Quote the pattern and pass values as --status=404 --body='...'.`);
    if (f.body !== undefined && f['body-file'] !== undefined) throw new Error('give --body or --body-file, not both');
    const status = f.status === undefined ? 200 : Number(f.status);
    if (!Number.isInteger(status) || status < 100 || status > 599) throw new Error(`--status must be an HTTP status from 100 to 599, got "${f.status}"`);
    let body = Buffer.alloc(0), type = f.type;
    if (f['body-file'] !== undefined) {
      body = readFile(f['body-file'], '--body-file');
      type ||= TYPES[path.extname(f['body-file']).toLowerCase()] || 'application/octet-stream';
    } else if (f.body !== undefined) {
      const t = f.body === true ? '' : String(f.body);
      body = Buffer.from(t);
      type ||= looksJson(t) ? 'application/json' : /^\s*</.test(t) ? 'text/html; charset=utf-8' : 'text/plain; charset=utf-8';
    }
    type ||= 'text/plain; charset=utf-8';
    const r = {
      id: st.nextId++, glob, re: globRe(glob), method: f.method ? String(f.method).toUpperCase() : null,
      status, headers: parseHeaders(f), body, type, abort: !!f.abort, hits: 0,
    };
    // Same pattern again replaces the old route instead of stacking.
    st.routes = st.routes.filter((x) => !(x.glob === glob && x.method === r.method));
    st.routes.push(r);
    await syncAll();
    const tabs = st.ctx.pages().length;
    return `route ${describe(r).replace(/\s+hits 0$/, '')} on ${plural(tabs, 'tab')} and new ones. Applies to new requests; reload to mock what already loaded.`;
  },

  routes(s) { bind(s); return routeList(); },

  // unroute [pattern|id]   no argument removes every route
  async unroute(s, [what]) {
    bind(s);
    const before = st.routes.length;
    if (what === undefined || what === 'all') st.routes = [];
    else {
      st.routes = st.routes.filter((r) => r.glob !== what && String(r.id) !== String(what));
      if (st.routes.length === before) throw new Error(`no route "${what}". ${routeList()}`);
    }
    await syncAll();
    const n = before - st.routes.length;
    return `removed ${plural(n, 'route')}, ${st.routes.length} left`;
  },

  // body <url part> [--out file] [--max N]
  async body(s, [part], f) {
    bind(s);
    if (!part) throw new Error('usage: surf body <part of the url>. Run "surf network" to see recent requests.');
    const resp = findResponse(s, part);
    if (!resp) {
      throw (new Error(`no recorded response with "${part}" in its url. surf records responses from a tab once a network command has run in it; run "surf reload", then "surf body ${part}" again. "surf network --filter ${part}" lists what loaded.`));
    }
    const type = resp.headers()['content-type'] || '';
    const head = `${resp.status()} ${resp.request().method()} ${clip(resp.url(), 140)}  ${type.split(';')[0] || 'no content-type'}`;
    if (resp.status() >= 300 && resp.status() < 400) return `${head}\n(redirect to ${resp.headers().location || '?'}, no body)`;
    let buf;
    try { buf = await resp.body(); }
    catch (e) { throw new Error(`body of ${clip(resp.url(), 100)} is gone (${one(e)}). Chrome keeps bodies only for a while; reload and run "surf body ${part}" right after.`); }
    if (f.out && f.out !== true) return `${head}\nsaved ${bytes(buf.length)} to ${save(f.out, buf)}`;
    const max = f.max ? Number(f.max) : BODY_MAX;
    return `${head}  ${bytes(buf.length)}\n${await bodyText(buf, type, max)}`;
  },

  // har start [--nobodies] | har stop <file> | har (status)
  async har(s, args, flags) {
    const { pos: [op, file], f } = takeValues(args, flags, ['out']);
    bind(s);
    if (!op || op === 'status') return st.har ? `har: recording, ${plural(st.har.entries.length, 'request')} so far. Stop with: surf har stop <file.har>` : 'har: off. Start with: surf har start';
    if (op === 'start') {
      if (st.har) return `har: already recording (${plural(st.har.entries.length, 'request')}). Stop with: surf har stop <file.har>`;
      st.har = { t0: Date.now(), entries: [], bodies: !f.nobodies };
      return `har: recording every tab${st.har.bodies ? ', text and media bodies up to 1MB each' : ', no bodies'}. Stop with: surf har stop <file.har>`;
    }
    if (op === 'stop') {
      const out = file || (f.out !== true && f.out);
      if (!st.har) throw new Error('har is not recording. Start with: surf har start');
      if (!out) throw new Error('usage: surf har stop <file.har>');
      const rec = st.har;
      st.har = null;
      const entries = await Promise.all(rec.entries.map((e) => harEntry(e, rec.bodies).catch(() => null)));
      const log = {
        log: {
          version: '1.2', creator: { name: 'surf', version: '0.1' }, pages: [],
          entries: entries.filter(Boolean).sort((a, b) => a.startedDateTime.localeCompare(b.startedDateTime)),
        },
      };
      const abs = save(out, JSON.stringify(log, null, 1));
      const failed = log.log.entries.filter((x) => !x.response.status).length;
      return `har: saved ${plural(log.log.entries.length, 'request')}${failed ? ` (${failed} failed)` : ''} over ${Math.round((Date.now() - rec.t0) / 100) / 10}s to ${abs}. It may hold cookies and tokens: keep it private.`;
    }
    throw new Error(`unknown har action "${op}". Use: surf har start | surf har stop <file.har>`);
  },

  // request [method] <url> [--data body | --data @file] [--header "K: v"] [--headers json] [--type mime] [--out file] [--max N]
  async request(s, args, flags) {
    const { pos, f } = takeValues(args, flags, ['data', 'header', 'headers', 'method'], 1);
    const ctx = bind(s);
    let method = f.method ? String(f.method) : 'GET', url;
    if (pos.length >= 2 && METHODS.test(pos[0])) [method, url] = pos;
    else [url] = pos;
    if (!url || pos.length > 2) throw new Error('usage: surf request [GET|POST|PUT|PATCH|DELETE] <url> [--data body] [--header "Name: value"]. Quote JSON bodies.');
    method = method.toUpperCase();
    // Relative URLs resolve against the current tab, so "surf request /api/me" works on the site you are on.
    const cur = s.current && !s.current.isClosed() ? s.current : (await s.page());
    if (!/^[a-z][a-z0-9+.-]*:/i.test(url)) {
      const base = cur?.url();
      if (url.startsWith('/') && base && /^https?:/.test(base)) url = new URL(url, base).href;
      else url = (/^(localhost|127\.|\d+\.\d+\.\d+\.\d+)/.test(url) ? 'http://' : 'https://') + url;
    }
    const headers = parseHeaders(f);
    let data;
    if (f.data !== undefined && f.data !== true) {
      const d = String(f.data);
      data = d.startsWith('@') ? readFile(d.slice(1), '--data') : d;
      const hasType = Object.keys(headers).some((k) => k.toLowerCase() === 'content-type');
      if (!hasType) headers['content-type'] = f.type || (typeof data === 'string' && looksJson(data) ? 'application/json' : 'application/x-www-form-urlencoded');
    }
    const t0 = Date.now();
    let resp;
    try {
      resp = await ctx.request.fetch(url, { method, headers, data, failOnStatusCode: false, timeout: f.timeout ? Number(f.timeout) : 30000, maxRedirects: 20 });
    } catch (e) {
      throw new Error(`${method} ${url} failed: ${one(e)}. Check the URL, or that the site is reachable from this machine.`);
    }
    const ms = Date.now() - t0;
    const h = resp.headers();
    const buf = await resp.body().catch(() => Buffer.alloc(0));
    const type = h['content-type'] || '';
    const sum = [
      type && `content-type: ${type}`,
      `${bytes(buf.length)}`,
      h.location && `location: ${h.location}`,
      h['set-cookie'] && `set-cookie: ${h['set-cookie'].split('\n').map((c) => c.split('=')[0]).join(', ')}`,
    ].filter(Boolean).join('  ');
    const head = `${resp.status()} ${resp.statusText()}  ${method} ${clip(resp.url(), 140)}  ${ms}ms\n${sum}`;
    await resp.dispose().catch(() => {});
    if (f.out && f.out !== true) return `${head}\nsaved ${bytes(buf.length)} to ${save(f.out, buf)}`;
    if (method === 'HEAD' || !buf.length) return head;
    return `${head}\n${await bodyText(buf, type, f.max ? Number(f.max) : BODY_MAX)}`;
  },
};
