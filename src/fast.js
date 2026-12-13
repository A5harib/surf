// Fast-load mode: skip ads, trackers, fonts, media (and optionally images) so pages
// reach a usable DOM sooner. Agents read the DOM, not the pixels.
//
// Mechanism: CDP Network.setBlockedURLs, applied per page. Chrome matches the URL
// patterns inside the browser, so blocked requests never travel through Node. That
// beat context.route('**/*') in test/fast/results.md because route() pays a
// protocol round trip for every request, blocked or not. Fonts, media and images have
// no reliable URL signature, so those alone go through Fetch.enable, filtered by
// resource type, which only pauses requests of that type and not the rest of the traffic.
//
// Modes:
//   off   nothing blocked (default)
//   lite  ad/tracker/analytics hosts, fonts, video/streaming media
//   text  lite plus every image. Stylesheets are kept on purpose: without CSS,
//         display:none menus and modals become visible and the snapshot lists
//         elements a human could never see (see test/fast/results.md).

export const MODES = ['off', 'lite', 'text'];
globalThis.__surfFastLoaded = true;

// Registrable domains. Each one blocks the domain and all subdomains.
export const BLOCK_HOSTS = [
  // Google ads and measurement (not accounts.google.com, not google.com/recaptcha)
  'doubleclick.net', 'googlesyndication.com', 'googleadservices.com', 'googletagservices.com',
  'googletagmanager.com', 'google-analytics.com', 'adservice.google.com',
  // Meta, TikTok, Snap, X, LinkedIn, Pinterest, Reddit, Microsoft ad pixels
  'analytics.tiktok.com', 'sc-static.net', 'tr.snapchat.com', 'ads-twitter.com',
  'analytics.twitter.com', 'px.ads.linkedin.com', 'snap.licdn.com', 'ct.pinterest.com',
  'alb.reddit.com', 'bat.bing.com', 'clarity.ms', 'mc.yandex.ru',
  // Product analytics and session replay
  'hotjar.com', 'hotjar.io', 'segment.com', 'segment.io', 'mixpanel.com', 'mxpnl.com',
  'amplitude.com', 'heapanalytics.com', 'fullstory.com', 'logrocket.com', 'mouseflow.com',
  'luckyorange.com', 'crazyegg.com', 'smartlook.com', 'optimizely.com', 'quantserve.com',
  'scorecardresearch.com', 'chartbeat.com', 'chartbeat.net', 'newrelic.com', 'nr-data.net',
  'js.hs-analytics.net', 'track.hubspot.com', 'imrworldwide.com', 'comscore.com',
  // Ad networks, exchanges, retargeting
  'criteo.com', 'criteo.net', 'taboola.com', 'outbrain.com', 'adnxs.com', 'amazon-adsystem.com',
  'pubmatic.com', 'rubiconproject.com', 'openx.net', 'casalemedia.com', 'indexww.com',
  'adsrvr.org', 'demdex.net', 'krxd.net', 'bluekai.com', 'everesttech.net', 'moatads.com',
  'doubleverify.com', 'adsafeprotected.com', 'bidswitch.net', '33across.com', 'sharethrough.com',
  'teads.tv', 'smartadserver.com', 'adform.net', 'gumgum.com', 'lijit.com', 'sovrn.com',
  'rlcdn.com', 'mathtag.com', 'tapad.com', 'media.net', 'yieldmo.com', 'id5-sync.com',
  'revcontent.com', 'mgid.com', 'zemanta.com', 'serving-sys.com', 'adroll.com',
  // Fonts served by hosts that have no file extension in the URL
  'fonts.gstatic.com', 'use.typekit.net', 'p.typekit.net',
];

// Exact URL prefixes for things that share a host with something that must work.
const BLOCK_PATTERNS = [
  '*://connect.facebook.net/*/fbevents.js*',
  '*://www.facebook.com/tr*',
  '*://www.facebook.com/tr/*',
  '*://*.facebook.com/plugins/*',
  '*://platform.twitter.com/widgets.js*',
  '*://www.googletagmanager.com/*',
];

// Never block these, whatever the mode. Login, SSO, captcha, bot challenges, payments.
// BLOCK_HOSTS must not contain any host this matches (checked in test/fast/unit.js).
const NEVER_HOST = /(^|\.)(accounts\.google\.com|appleid\.apple\.com|login\.microsoftonline\.com|login\.live\.com|github\.com|recaptcha\.net|hcaptcha\.com|challenges\.cloudflare\.com|arkoselabs\.com|funcaptcha\.com|geetest\.com|stripe\.com|stripe\.network|paypal\.com|paypalobjects\.com|braintreegateway\.com|adyen\.com|checkout\.com|squareup\.com|klarna\.com|okta\.com|auth0\.com|onelogin\.com|duosecurity\.com|clerk\.com|clerk\.accounts\.dev)$/i;
const NEVER_LABEL = /^(login|log-in|signin|sign-in|auth|oauth|oauth2|sso|id|idp|identity|account|accounts|secure|pay|payment|payments|checkout|captcha|challenge|passport|connect\.secure)(\d*)\./i;
const NEVER_URL = /\/(recaptcha|hcaptcha|captcha|turnstile|oauth2?|sso|saml|login|signin)([/?#.]|$)/i;

export function isNeverBlocked(urlOrHost) {
  let host = urlOrHost, full = '';
  try { const u = new URL(urlOrHost); host = u.hostname; full = u.pathname; } catch {}
  return NEVER_HOST.test(host) || NEVER_LABEL.test(host) || NEVER_URL.test(full);
}

function patternsFor(mode) {
  if (mode === 'off') return [];
  const urls = [...BLOCK_PATTERNS];
  for (const h of BLOCK_HOSTS) urls.push(`*://${h}/*`, `*://*.${h}/*`);
  return urls;
}

// Resource types that have no reliable URL signature. Chrome's blocked-URL patterns
// match as a prefix, so a ".mov" or ".webm" pattern also kills ".movie.jpg"; the
// Fetch domain filters by real type instead. It only pauses these types.
function fetchTypes(mode) {
  if (mode === 'off') return [];
  return mode === 'text' ? ['Font', 'Media', 'Image'] : ['Font', 'Media'];
}

// ---- state: one context at a time (surf has exactly one) ----

let mode = 'off';
let ctx = null;
let pageHandler = null;
const sessions = new Map(); // Page -> { cdp, work }
const pending = new Set();

async function attach(page) {
  if (sessions.has(page)) return;
  const entry = { cdp: null };
  sessions.set(page, entry);
  const cdp = await ctx.newCDPSession(page);
  entry.cdp = cdp;
  const m = mode;
  await cdp.send('Network.enable');
  await cdp.send('Network.setBypassServiceWorker', { bypass: true });
  await cdp.send('Network.setBlockedURLs', { urls: patternsFor(m) });
  cdp.on('Fetch.requestPaused', (e) => {
    const call = isNeverBlocked(e.request.url)
      ? cdp.send('Fetch.continueRequest', { requestId: e.requestId })
      : cdp.send('Fetch.failRequest', { requestId: e.requestId, errorReason: 'BlockedByClient' });
    call.catch(() => {});
  });
  await cdp.send('Fetch.enable', { patterns: fetchTypes(m).map((resourceType) => ({ resourceType, requestStage: 'Request' })) });
  page.once('close', () => sessions.delete(page));
}

async function detach(page) {
  const entry = sessions.get(page);
  sessions.delete(page);
  const cdp = entry?.cdp;
  if (!cdp) return;
  try {
    await cdp.send('Fetch.disable').catch(() => {});
    await cdp.send('Network.setBlockedURLs', { urls: [] });
    await cdp.send('Network.setBypassServiceWorker', { bypass: false });
    await cdp.send('Network.disable');
  } catch {}
  await cdp.detach().catch(() => {});
}

function track(p) {
  pending.add(p);
  p.catch(() => {}).finally(() => pending.delete(p));
  return p;
}

// Resolves once every page seen so far has the blocklist installed. Cheap when idle.
// Call it before a navigation on a page that was just created.
export async function fastReady() {
  while (pending.size) await Promise.all([...pending]);
}

export function getFastMode() { return mode; }

// Switch mode at runtime. Safe to call repeatedly: handlers never stack, `off`
// removes everything. Returns the new mode.
export async function setFastMode(context, next) {
  if (!MODES.includes(next)) throw new Error(`unknown fast mode "${next}". Use off, lite or text.`);
  await fastReady();
  if (ctx && ctx !== context) await teardown(); // old context is gone (Chrome relaunched)
  ctx = context;
  mode = next;
  if (pageHandler) { ctx.off('page', pageHandler); pageHandler = null; }
  // Rebuild every page from scratch so a lite -> text -> lite switch leaves no stale Fetch hooks.
  await Promise.all([...sessions.keys()].map(detach));
  if (next === 'off' || !context) return mode;
  pageHandler = (page) => { track(attach(page)); };
  ctx.on('page', pageHandler);
  await Promise.all(ctx.pages().map((p) => track(attach(p))));
  return mode;
}

async function teardown() {
  if (pageHandler && ctx) { try { ctx.off('page', pageHandler); } catch {} }
  pageHandler = null;
  sessions.clear();
}

// Call after Chrome relaunches (the old context is dead, the mode must carry over).
export async function reapplyFastMode(context) {
  if (!context) return mode;
  await teardown();
  ctx = context;
  if (mode === 'off') return mode;
  return setFastMode(context, mode);
}

export const fastCommands = {
  // fast            -> prints the current mode
  // fast off|lite|text
  async fast(s, [next], f) {
    await s.ensure?.();
    if (!next) return `fast: ${mode}`;
    if (next === 'on') next = 'lite';
    await setFastMode(s.context, next);
    const what = {
      off: 'everything loads normally',
      lite: 'ads, trackers, fonts and video are blocked',
      text: 'lite plus all images are blocked (CSS is kept so hidden menus stay hidden)',
    }[mode];
    return `fast: ${mode}. ${what}. Applies to new navigations; reload to see it on the current page.`;
  },
};
