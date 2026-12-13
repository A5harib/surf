// Emulation: device presets, geolocation, permissions, timezone, locale, offline, media.
//
//   emulateCommands     handlers merged into commands.js
//   reapplyEmulation    call with a fresh BrowserContext (after a Chrome relaunch) to re-apply state
//
// State is browser-wide, like fast mode: one setting applies to every open tab and to tabs opened
// later. Each page gets one CDP session of ours that stays attached, because Chrome drops an
// Emulation override the moment the session that set it detaches.
//
// The user agent: browser.js already sets a desktop UA with full client hints on every headless page
// (session.ua). We never invent a desktop UA of our own. With no device and no locale active we set
// exactly session.ua again (or clear ours when it is null), so "device off" lands on the same
// navigator.userAgent, userAgentData and Accept-Language as before.

const SESS = new WeakMap();   // page -> Promise<CDPSession>
const BSESS = new WeakMap();  // browser -> Promise<CDPSession> (permissions live on the browser)
const HOOKED = new WeakSet(); // contexts whose 'page' event we listen to
const NETON = new WeakSet();  // our sessions with Network enabled (for the Accept-Language header)

const st = {
  device: null,     // { name, width, height, dpr, mobile, touch, ua, meta, platform }
  geo: null,        // { latitude, longitude, accuracy }
  perms: new Map(), // "origin|name" -> { name, origin }
  tz: null,
  locale: null,
  offline: false,
  media: { type: '', scheme: '', motion: '' },
};
let lastSession = null; // for session.ua when a new tab appears

// Real devices. Safari sends no client hints, so iPhone and iPad carry no userAgentMetadata.
const IOS = (kind) => `Mozilla/5.0 (${kind}; CPU ${kind === 'iPhone' ? 'iPhone ' : ''}OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1`;
const ANDROID = (major) => `Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Mobile Safari/537.36`;
globalThis.__surfEmulateLoaded = true;
export const DEVICES = {
  'iphone 15': { name: 'iPhone 15', width: 393, height: 852, dpr: 3, mobile: true, touch: true, ua: () => IOS('iPhone'), platform: 'iPhone' },
  'iphone se': { name: 'iPhone SE', width: 375, height: 667, dpr: 2, mobile: true, touch: true, ua: () => IOS('iPhone'), platform: 'iPhone' },
  'pixel 8': { name: 'Pixel 8', width: 412, height: 915, dpr: 2.625, mobile: true, touch: true, ua: (m) => ANDROID(m), android: { model: 'Pixel 8', version: '14.0.0' }, platform: 'Linux armv81' },
  'galaxy s24': { name: 'Galaxy S24', width: 360, height: 780, dpr: 3, mobile: true, touch: true, ua: (m) => ANDROID(m), android: { model: 'SM-S921B', version: '14.0.0' }, platform: 'Linux armv81' },
  'ipad': { name: 'iPad', width: 820, height: 1180, dpr: 2, mobile: true, touch: true, ua: () => IOS('iPad'), platform: 'iPad' },
  'desktop': { name: 'desktop', width: 1920, height: 1080, dpr: 1, mobile: false, touch: false, ua: null },
};
const ALIAS = { iphone: 'iphone 15', iphone15: 'iphone 15', iphonese: 'iphone se', pixel: 'pixel 8', pixel8: 'pixel 8', android: 'pixel 8', galaxy: 'galaxy s24', galaxys24: 'galaxy s24', s24: 'galaxy s24', tablet: 'ipad', desktop1080: 'desktop' };
const DEVICE_LIST = Object.values(DEVICES).map((d) => d.name).join(', ');

function findDevice(words) {
  const key = words.join(' ').toLowerCase().replace(/[-_]/g, ' ').replace(/\s+/g, ' ').trim();
  return DEVICES[key] || DEVICES[ALIAS[key.replace(/\s/g, '')]] || null;
}

// Permission names as the web Permissions API spells them; a few friendly aliases.
const PERMS = new Set(['geolocation', 'notifications', 'camera', 'microphone', 'clipboard-read', 'clipboard-write', 'midi', 'background-sync',
  'persistent-storage', 'screen-wake-lock', 'local-fonts', 'storage-access', 'idle-detection', 'window-management', 'payment-handler',
  'accelerometer', 'gyroscope', 'magnetometer', 'ambient-light-sensor', 'display-capture', 'captured-surface-control', 'speaker-selection']);
const PERM_ALIAS = { location: 'geolocation', geo: 'geolocation', notification: 'notifications', push: 'notifications', mic: 'microphone',
  audio: 'microphone', video: 'camera', webcam: 'camera', clipboard: 'clipboard-read', 'clipboard-read-write': 'clipboard-read', fonts: 'local-fonts' };
const permName = (n) => { const k = String(n).toLowerCase(); return PERM_ALIAS[k] || k; };

// ---- CDP plumbing ----------------------------------------------------------

function sessionFor(page) {
  let p = SESS.get(page);
  if (!p) {
    p = page.context().newCDPSession(page);
    SESS.set(page, p);
    p.catch(() => SESS.delete(page));
  }
  return p;
}

async function browserSession(page) {
  const b = page.context().browser();
  if (!b) throw new Error('permissions need a browser connection; run "surf open <url>" first.');
  let p = BSESS.get(b);
  if (!p) { p = b.newBrowserCDPSession(); BSESS.set(b, p); p.catch(() => BSESS.delete(b)); }
  return p;
}

const allPages = (page) => page.context().pages().filter((p) => !p.isClosed());

// The desktop UA browser.js put on the page, or null in headed mode (Chrome's own UA stands).
const baseUA = () => lastSession?.ua || null;
const major = (page) => {
  const v = baseUA()?.userAgentMetadata?.fullVersion || page.context().browser()?.version() || '';
  return String(v).split('.')[0] || '130';
};

// What Emulation.setUserAgentOverride should get right now, or null for "clear ours".
function wantedUA(page) {
  const base = baseUA();
  const d = st.device;
  let ua = null;
  if (d && d.ua) {
    const m = major(page);
    ua = { userAgent: d.ua(m), platform: d.platform, acceptLanguage: base?.acceptLanguage || 'en-US,en' };
    if (d.android) {
      const brands = base?.userAgentMetadata?.brands || [{ brand: 'Google Chrome', version: m }, { brand: 'Chromium', version: m }, { brand: 'Not.A/Brand', version: '99' }];
      const full = base?.userAgentMetadata?.fullVersion || `${m}.0.0.0`;
      ua.userAgentMetadata = {
        brands, fullVersionList: base?.userAgentMetadata?.fullVersionList || brands.map((b) => ({ ...b, version: b.brand === 'Not.A/Brand' ? '99.0.0.0' : full })),
        fullVersion: full, platform: 'Android', platformVersion: d.android.version, architecture: '', model: d.android.model, mobile: true, bitness: '', wow64: false,
      };
    }
  } else if (base) ua = structuredClone(base);
  if (st.locale) {
    const lang = st.locale.split('-')[0];
    const al = lang !== st.locale ? `${st.locale},${lang};q=0.9` : st.locale;
    if (!ua) return { needsReal: true, acceptLanguage: al };
    ua.acceptLanguage = al;
  }
  return ua;
}

// Each aspect: apply(cdp, page) brings the page to the wanted state; active() says whether a new tab needs it.
const ASPECTS = {
  async ua(c, page) {
    let ua = wantedUA(page);
    if (ua?.needsReal) { // headed with a locale: keep Chrome's own UA string, change only the language
      const real = await page.evaluate(() => navigator.userAgent).catch(() => null);
      ua = real ? { userAgent: real, acceptLanguage: ua.acceptLanguage } : null;
    }
    await c.send('Emulation.setUserAgentOverride', ua || { userAgent: '' });
    // Chrome takes the Accept-Language header from browser.js's session, not ours, so set it as a header too.
    // Extra headers need Network enabled on our session; keep it on only while a locale is set.
    if (st.locale) {
      await c.send('Network.enable', { maxTotalBufferSize: 0, maxResourceBufferSize: 0 });
      await c.send('Network.setExtraHTTPHeaders', { headers: { 'Accept-Language': ua.acceptLanguage } });
      NETON.add(c);
    } else if (NETON.has(c)) {
      await c.send('Network.setExtraHTTPHeaders', { headers: {} });
      await c.send('Network.disable');
      NETON.delete(c);
    }
  },
  async device(c) {
    const d = st.device;
    if (!d) {
      await c.send('Emulation.clearDeviceMetricsOverride');
      await c.send('Emulation.setTouchEmulationEnabled', { enabled: false });
      return;
    }
    const [w, h] = d.landscape ? [d.height, d.width] : [d.width, d.height];
    await c.send('Emulation.setDeviceMetricsOverride', {
      width: w, height: h, deviceScaleFactor: d.dpr, mobile: d.mobile, screenWidth: w, screenHeight: h,
      screenOrientation: d.mobile ? { type: d.landscape ? 'landscapePrimary' : 'portraitPrimary', angle: d.landscape ? 90 : 0 } : undefined,
    });
    await c.send('Emulation.setTouchEmulationEnabled', d.touch ? { enabled: true, maxTouchPoints: 5 } : { enabled: false });
  },
  async geo(c) {
    if (st.geo) await c.send('Emulation.setGeolocationOverride', st.geo);
    else await c.send('Emulation.clearGeolocationOverride');
  },
  async tz(c) { await c.send('Emulation.setTimezoneOverride', { timezoneId: st.tz || '' }); },
  async locale(c) { await c.send('Emulation.setLocaleOverride', st.locale ? { locale: st.locale } : {}); },
  async offline(c) {
    await c.send('Network.emulateNetworkConditions', { offline: st.offline, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
  },
  async media(c) {
    const m = st.media;
    await c.send('Emulation.setEmulatedMedia', { media: m.type, features: [{ name: 'prefers-color-scheme', value: m.scheme }, { name: 'prefers-reduced-motion', value: m.motion }] });
  },
};
const ACTIVE = {
  ua: () => !!(st.device || st.locale), device: () => !!st.device, geo: () => !!st.geo, tz: () => !!st.tz,
  locale: () => !!st.locale, offline: () => st.offline, media: () => !!(st.media.type || st.media.scheme || st.media.motion),
};
const anyActive = () => Object.values(ACTIVE).some((f) => f()) || st.perms.size > 0;

async function applyTo(page, keys) {
  const c = await sessionFor(page);
  for (const k of keys) await ASPECTS[k](c, page);
}

// Apply to every open tab. Errors on background tabs (closing, crashed) are ignored; the current tab's are not.
async function applyAll(s, keys) {
  const page = await s.page();
  lastSession = s.root || s;
  hook(page.context());
  await applyTo(page, keys).catch((e) => { throw new Error(`could not apply emulation: ${oneLine(e)}`); });
  await Promise.all(allPages(page).filter((p) => p !== page).map((p) => applyTo(p, keys).catch(() => {})));
  return page;
}

function hook(ctx) {
  if (HOOKED.has(ctx)) return;
  HOOKED.add(ctx);
  ctx.on('page', (p) => {
    if (!anyActive()) return;
    const keys = Object.keys(ACTIVE).filter((k) => ACTIVE[k]());
    applyTo(p, keys).catch(() => {});
  });
}

// After Chrome relaunches (show/hide), the context is new: listen again and re-apply to its tabs.
export async function reapplyEmulation(context) {
  if (!context) return;
  hook(context);
  if (!anyActive()) return;
  const keys = Object.keys(ACTIVE).filter((k) => ACTIVE[k]());
  await Promise.all(context.pages().map((p) => applyTo(p, keys).catch(() => {})));
  if (st.perms.size && context.pages()[0]) await syncPerms(context.pages()[0]).catch(() => {});
}

// Permissions: Browser.setPermission per name. Browser.grantPermissions would also deny every
// permission not in the list, which changes Notification.permission and similar fingerprints.
async function syncPerms(page, reset = false) {
  const b = await browserSession(page);
  if (reset) await b.send('Browser.resetPermissions');
  for (const { name, origin } of st.perms.values()) {
    await b.send('Browser.setPermission', { permission: { name }, setting: 'granted', ...(origin ? { origin } : {}) });
  }
}

const oneLine = (m) => String(m?.message ?? m).split('\n')[0].replace(/^[A-Za-z]+\.[A-Za-z]+: /, '').replace(/^Protocol error \([^)]*\): /, '');
const isOff = (a) => /^(off|reset|clear|none|default)$/i.test(a || '');

function describe() {
  const out = [];
  const d = st.device;
  if (d) {
    const [w, h] = d.landscape ? [d.height, d.width] : [d.width, d.height];
    out.push(`device ${d.name} ${w}x${h} @${d.dpr}x${d.mobile ? ' mobile' : ''}${d.touch ? ' touch' : ''}${d.landscape ? ' landscape' : ''}`);
  }
  if (st.geo) out.push(`geolocation ${st.geo.latitude},${st.geo.longitude} ±${st.geo.accuracy}m`);
  if (st.perms.size) out.push(`permissions ${[...st.perms.values()].map((p) => p.name + (p.origin ? `@${p.origin}` : '')).join(',')}`);
  if (st.tz) out.push(`timezone ${st.tz}`);
  if (st.locale) out.push(`locale ${st.locale}`);
  if (st.offline) out.push('offline');
  const m = st.media;
  const media = [m.scheme, m.motion === 'reduce' ? 'reduced-motion' : '', m.type].filter(Boolean);
  if (media.length) out.push(`media ${media.join(',')}`);
  return out;
}

function num(x, what, lo, hi) {
  const n = Number(x);
  if (x === undefined || x === true || !Number.isFinite(n) || n < lo || n > hi) return null;
  return n;
}

// Flags whose value the client does not know to read (it sends --accuracy 50 as accuracy=true plus a "50" arg).
function valueFlag(f, name, args, i) {
  if (f[name] !== true) return f[name];
  return args.length > i ? args.splice(i, 1)[0] : undefined;
}

export const emulateCommands = {
  // device <name> [--landscape] | device off | device (list)
  async device(s, args, f) {
    if (!args.length) return `${st.device ? `active: ${describe()[0]}\n` : ''}devices: ${DEVICE_LIST}. Usage: surf device "iPhone 15" [--landscape] | device off`;
    if (isOff(args[0])) {
      if (!st.device) return 'device off (none was active), viewport and user agent unchanged';
      st.device = null;
      const page = await applyAll(s, ['device', 'ua']);
      const v = await page.evaluate(() => `${innerWidth}x${innerHeight}`).catch(() => '?');
      return `device off, viewport ${v}, normal user agent`;
    }
    const d = findDevice(args);
    if (!d) throw new Error(`unknown device "${args.join(' ')}". Pick one of: ${DEVICE_LIST}. Quote names with spaces: surf device "iPhone 15"`);
    st.device = { ...d, landscape: !!f.landscape };
    await applyAll(s, ['device', 'ua']);
    return describe()[0];
  },

  // geolocation <lat> <lon> [--accuracy m] | geolocation off
  async geolocation(s, args, f) {
    if (!args.length) return st.geo ? describe().find((l) => l.startsWith('geolocation')) : 'geolocation: not set. Usage: surf geolocation <lat> <lon> [--accuracy m] | geolocation off';
    if (isOff(args[0])) {
      st.geo = null;
      const had = st.perms.delete('|geolocation');
      const page = await applyAll(s, ['geo']);
      if (had) await syncPerms(page, true);
      return 'geolocation off';
    }
    const acc = valueFlag(f, 'accuracy', args, 2);
    const lat = num(args[0], 'latitude', -90, 90), lon = num(args[1], 'longitude', -180, 180);
    if (lat === null || lon === null) throw new Error('usage: surf geolocation <latitude> <longitude> [--accuracy meters], e.g. surf geolocation 51.5074 -0.1278. Latitude -90..90, longitude -180..180.');
    const accuracy = acc === undefined ? 100 : num(acc, 'accuracy', 0, 1e7);
    if (accuracy === null) throw new Error(`bad --accuracy "${acc}": give meters as a number, e.g. --accuracy 50`);
    st.geo = { latitude: lat, longitude: lon, accuracy };
    st.perms.set('|geolocation', { name: 'geolocation', origin: '' });
    const page = await applyAll(s, ['geo']);
    await syncPerms(page).catch((e) => { throw new Error(`location set, but granting the geolocation permission failed: ${oneLine(e)}`); });
    return `geolocation ${lat},${lon} ±${accuracy}m, permission granted`;
  },

  // permissions grant <name...> [--origin url] | permissions clear [name...] | permissions
  async permissions(s, args, f) {
    const [verb, ...rest] = args;
    const origin0 = valueFlag(f, 'origin', rest, rest.length - 1);
    let origin = '';
    if (origin0) { try { origin = new URL(/^[a-z]+:\/\//i.test(origin0) ? origin0 : 'https://' + origin0).origin; } catch { throw new Error(`bad --origin "${origin0}": give a URL like https://example.com`); } }
    const usage = 'usage: surf permissions grant <name...> [--origin url] | permissions clear [name...]. Names: geolocation, notifications, camera, microphone, clipboard-read, clipboard-write, midi, local-fonts...';
    if (!verb) return st.perms.size ? describe().find((l) => l.startsWith('permissions')) : 'permissions: none granted by surf';
    const names = rest.map(permName);
    const bad = names.filter((n) => !PERMS.has(n));
    if (bad.length) throw new Error(`unknown permission "${bad[0]}". Names: ${[...PERMS].join(', ')}`);
    const page = await s.page();
    lastSession = s.root || s;
    if (/^(grant|allow)$/i.test(verb)) {
      if (!names.length) throw new Error(usage);
      for (const name of names) st.perms.set(`${origin}|${name}`, { name, origin });
      await syncPerms(page).catch((e) => { throw new Error(`could not grant ${names.join(', ')}: ${oneLine(e)}`); });
      return `granted ${names.join(', ')} for ${origin || 'every site'}`;
    }
    if (isOff(verb) || /^(revoke|deny)$/i.test(verb)) {
      if (!names.length) st.perms.clear();
      else for (const k of [...st.perms.keys()]) { const p = st.perms.get(k); if (names.includes(p.name) && (!origin || p.origin === origin)) st.perms.delete(k); }
      await syncPerms(page, true);
      return names.length ? `cleared ${names.join(', ')}, the site will ask again` : 'cleared all permissions surf granted, sites will ask again';
    }
    throw new Error(usage);
  },

  // timezone <IANA> | timezone off
  async timezone(s, [tz], f) {
    if (!tz) return st.tz ? `timezone ${st.tz}` : 'timezone: system default. Usage: surf timezone Europe/London | timezone off';
    if (isOff(tz)) { st.tz = null; await applyAll(s, ['tz']); return 'timezone off, system default'; }
    let id;
    try { id = new Intl.DateTimeFormat('en-US', { timeZone: tz }).resolvedOptions().timeZone; } catch { throw new Error(`unknown timezone "${tz}". Use an IANA name like America/New_York, Europe/Berlin, Asia/Tokyo or UTC.`); }
    st.tz = id;
    await applyAll(s, ['tz']);
    return `timezone ${id}`;
  },

  // locale <tag> | locale off
  async locale(s, [tag], f) {
    if (!tag) return st.locale ? `locale ${st.locale}` : 'locale: default. Usage: surf locale fr-FR | locale off';
    if (isOff(tag)) { st.locale = null; await applyAll(s, ['locale', 'ua']); return 'locale off, default language'; }
    let id;
    try { [id] = Intl.getCanonicalLocales(tag.replace(/_/g, '-')); } catch { id = null; }
    if (!id) throw new Error(`bad locale "${tag}". Use a BCP 47 tag like en-GB, fr-FR, de, ja-JP.`);
    st.locale = id;
    await applyAll(s, ['locale', 'ua']);
    return `locale ${id} (Intl, navigator.language and Accept-Language)`;
  },

  // offline on|off
  async offline(s, [v], f) {
    if (v === undefined) return st.offline ? 'offline' : 'online';
    if (/^(on|true|1|yes)$/i.test(v)) st.offline = true;
    else if (/^(off|false|0|no)$/i.test(v)) st.offline = false;
    else throw new Error('usage: surf offline on | offline off');
    await applyAll(s, ['offline']);
    return st.offline ? 'offline: requests fail and navigator.onLine is false. Undo with: surf offline off' : 'online';
  },

  // media dark|light|reduced-motion|print|screen ... | media off
  async media(s, args, f) {
    if (!args.length) { const l = describe().find((x) => x.startsWith('media')); return l || 'media: default. Usage: surf media dark|light|reduced-motion|print | media off'; }
    const m = { ...st.media };
    for (const a of args.map((x) => x.toLowerCase())) {
      if (isOff(a)) { m.type = m.scheme = m.motion = ''; }
      else if (a === 'dark' || a === 'light') m.scheme = a;
      else if (a === 'reduced-motion' || a === 'reduce') m.motion = 'reduce';
      else if (a === 'motion' || a === 'no-preference') m.motion = '';
      else if (a === 'print' || a === 'screen') m.type = a === 'print' ? 'print' : '';
      else throw new Error(`unknown media feature "${a}". Use dark, light, reduced-motion, print, screen, or off.`);
    }
    st.media = m;
    await applyAll(s, ['media']);
    return describe().find((x) => x.startsWith('media')) || 'media off, page defaults';
  },

  // emulate: what is active. emulate off: undo all of it.
  async emulate(s, [v], f) {
    if (isOff(v)) {
      const was = describe();
      if (!was.length) return 'no emulation active';
      st.device = st.geo = st.tz = st.locale = null;
      st.offline = false;
      st.media = { type: '', scheme: '', motion: '' };
      const hadPerms = st.perms.size > 0;
      st.perms.clear();
      const page = await applyAll(s, Object.keys(ASPECTS));
      if (hadPerms) await syncPerms(page, true);
      return `emulation off: ${was.join('; ')}`;
    }
    if (v) throw new Error('usage: surf emulate (show what is active) | emulate off (undo all)');
    const out = describe();
    return out.length ? out.join('; ') : 'no emulation active (normal desktop browser)';
  },
};
emulateCommands.geo = emulateCommands.geolocation;
