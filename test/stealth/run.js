// Stealth experiment: how does surf's Chrome look to bot detectors in three launch modes?
// Every mode matches src/browser.js as of 2026-10-23: fixed debug port (navigator.webdriver stays
// false with the native getter), no init-script patch, --disable-extensions.
//   a   surf headless: --user-agent plus Emulation.setUserAgentOverride with full client hints,
//       and a main-world evaluate on about:blank before navigation (#fitViewport)
//   b   headed, window parked off-screen, anti-throttling flags, no UA override (real Chrome hints)
//   c   a + cheap fixes: --lang/--accept-lang, GPU flags, a 40px taskbar in --screen-info (availHeight <
//       height, as on a real desktop), no main-world evaluate before navigation
//   b0  probe only: headed off-screen WITHOUT the anti-throttling flags (throttling comparison)
// Usage: node test/stealth/run.js [--modes a,b,c,b0] [--sites sannysoft,amazon] [--wait 6000]
// Writes only under test/stealth/out/. Kills only Chrome processes whose command line has "surf-stealth".
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.join(HERE, 'out');
fs.mkdirSync(OUT, { recursive: true });
const { chromium } = createRequire(import.meta.url)('playwright-core');
const EXE = process.env.SURF_CHROME || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const VIEW = { w: 1280, h: 800 };
const FRAME = [16, 95];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const argv = process.argv.slice(2);
const opt = (k, d) => { const i = argv.indexOf('--' + k); return i >= 0 ? argv[i + 1] : d; };
const MODES = opt('modes', 'a,b0,b,c').split(',');
const WAIT = Number(opt('wait', 6000));

const SITES = {
  sannysoft: { url: 'https://bot.sannysoft.com', wait: 4000, full: true },
  browserscan: { url: 'https://www.browserscan.net/bot-detection', wait: 9000, full: true },
  creepjs: { url: 'https://abrahamjuliot.github.io/creepjs/', wait: 16000, full: true },
  nowsecure: { url: 'https://nowsecure.nl', wait: 10000 },
  amazon: { url: 'https://www.amazon.com/s?k=usb+c+cable', wait: WAIT },
  reddit: { url: 'https://www.reddit.com/r/programming/', wait: WAIT },
  ebay: { url: 'https://www.ebay.com/sch/i.html?_nkw=keyboard', wait: WAIT },
  amazonp: { url: 'https://www.amazon.com/dp/B09N94MZG9', wait: WAIT },
  daraz: { url: 'https://www.daraz.pk/catalog/?q=usb+cable', wait: Number(opt('darazwait', 15000)), timeout: 60000 },
};
const SITE_LIST = opt('sites', 'sannysoft,creepjs,browserscan,nowsecure,amazon,amazonp,reddit,daraz').split(',');

// Same shape as uaOverride() in src/browser.js.
const surfOverride = (h) => ({ userAgent: headlessUA, acceptLanguage: 'en-US,en', platform: 'Win32',
  userAgentMetadata: { brands: h.brands, fullVersionList: h.full, fullVersion: FULLV, platform: 'Windows', platformVersion: h.pv, architecture: 'x86', model: '', mobile: false, bitness: '64', wow64: false } });
const WEBDRIVER_OFF = `try{if(navigator.webdriver)Object.defineProperty(Navigator.prototype,'webdriver',{get:()=>false,configurable:true,enumerable:true})}catch{}`;

const FULLV = fs.readdirSync(path.dirname(EXE)).find((d) => /^\d+\.\d+\.\d+\.\d+$/.test(d));
const headlessUA = `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${FULLV.split('.')[0]}.0.0.0 Safari/537.36`;

function killStealth() {
  try {
    const out = execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command',
      `Get-CimInstance Win32_Process -Filter "Name='chrome.exe'" | Where-Object { $_.CommandLine -and $_.CommandLine.Contains('surf-stealth') } | ForEach-Object { $_.ProcessId }`],
    { encoding: 'utf8', timeout: 20000, windowsHide: true });
    const pids = out.split(/\s+/).filter(Boolean);
    for (const pid of pids) { try { execFileSync('taskkill', ['/PID', pid, '/T', '/F'], { stdio: 'ignore', windowsHide: true }); } catch {} }
    return pids.length;
  } catch { return -1; }
}

let FIXPORT = 0;
async function launch(mode) {
  FIXPORT = process.env.PORT0 ? 0 : 49000 + Math.floor(Math.random() * 900);
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), `surf-stealth-${mode}-`));
  const args = [`--user-data-dir=${profile}`, `--remote-debugging-port=${FIXPORT || 0}`, '--no-first-run', '--no-default-browser-check',
    '--hide-crash-restore-bubble', '--disable-background-mode', '--disable-extensions'];
  const headless = mode === 'a' || mode === 'c' || mode === 'rawh' || mode === 'c1' || mode === 'c2' || mode === 'c3' || mode === 'c4';
  if (headless) {
    args.push('--headless=new', '--hide-scrollbars', '--mute-audio', `--window-size=${VIEW.w + FRAME[0]},${VIEW.h + FRAME[1]}`,
      (mode === 'c' ? '--screen-info={1920x1080 workAreaBottom=40}' : '--screen-info={1920x1080}'), `--user-agent=${headlessUA}`);
    if (mode === 'c' || mode === 'c2') args.push('--lang=en-US', '--accept-lang=en-US,en', '--use-angle=d3d11', '--ignore-gpu-blocklist', '--enable-gpu');
  } else {
    args.push(...(mode === 'bm' || mode === 'bm0' || mode.startsWith('bmin') ? [] : [mode === 'b2' ? '--window-position=1919,1199' : '--window-position=-32000,-32000']), `--window-size=${VIEW.w + FRAME[0]},${VIEW.h + FRAME[1]}`, '--mute-audio');
    if (mode === 'bm' || mode === 'bm0') args.push('--start-minimized');
    if (mode === 'b' || mode === 'b2' || mode === 'b3' || mode === 'bm' || mode === 'bmin') args.push('--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding', '--disable-background-timer-throttling');
  }
  args.push('about:blank');
  const proc = spawn(EXE, args, { detached: true, stdio: 'ignore', windowsHide: headless });
  if (FIXPORT) await sleep(300);
  proc.unref();
  const f = path.join(profile, 'DevToolsActivePort');
  let ws;
  for (let i = 0; i < 2000; i++) {
    try {
      if (FIXPORT) { const j = await (await fetch(`http://127.0.0.1:${FIXPORT}/json/version`)).json(); ws = j.webSocketDebuggerUrl; break; }
      const [port, p] = fs.readFileSync(f, 'utf8').split('\n'); if (port && p) { ws = `ws://127.0.0.1:${port.trim()}${p.trim()}`; break; }
    } catch (e) { if (i % 200 === 0 && process.env.DBG) console.log("port wait", i, e.cause?.code || e.message); }
    await sleep(10);
  }
  if (!ws) throw new Error('no debugging port');
  const browser = await chromium.connectOverCDP(ws, { timeout: 40000 });
  const context = browser.contexts()[0];
  return { proc, profile, browser, context, args };
}

// What the page can see about itself. Runs in the main world, after navigation.
const PROBE = () => {
  const out = {};
  const t = (f) => { try { return f(); } catch (e) { return 'ERR ' + e.message; } };
  out.ua = navigator.userAgent;
  out.webdriver = navigator.webdriver;
  out.webdriverDesc = Object.getOwnPropertyDescriptor(Navigator.prototype, 'webdriver') ? 'proto-prop' : 'none';
  out.languages = navigator.languages;
  out.language = navigator.language;
  out.plugins = navigator.plugins.length;
  out.mimeTypes = navigator.mimeTypes.length;
  out.hardwareConcurrency = navigator.hardwareConcurrency;
  out.deviceMemory = navigator.deviceMemory;
  out.platform = navigator.platform;
  out.windowChrome = typeof window.chrome + '/' + t(() => Object.keys(window.chrome || {}).join(','));
  out.tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  out.tzOffset = new Date().getTimezoneOffset();
  out.screen = [screen.width, screen.height, screen.availWidth, screen.availHeight, screen.colorDepth, devicePixelRatio].join('x');
  out.window = `inner ${innerWidth}x${innerHeight} outer ${outerWidth}x${outerHeight} pos ${screenX},${screenY}`;
  out.visibility = document.visibilityState + ' focus=' + document.hasFocus();
  out.notif = t(() => Notification.permission);
  out.voices = t(() => speechSynthesis.getVoices().length);
  out.connection = t(() => { const c = navigator.connection; return c ? `${c.effectiveType} rtt=${c.rtt} dl=${c.downlink}` : 'none'; });
  out.uadBrands = t(() => (navigator.userAgentData?.brands || []).map((b) => `${b.brand} ${b.version}`).join(' | '));
  out.uadMobile = t(() => navigator.userAgentData?.mobile);
  out.uadPlatform = t(() => navigator.userAgentData?.platform);
  try {
    const c = document.createElement('canvas'); const gl = c.getContext('webgl');
    const ext = gl.getExtension('WEBGL_debug_renderer_info');
    out.webgl = ext ? `${gl.getParameter(ext.UNMASKED_VENDOR_WEBGL)} / ${gl.getParameter(ext.UNMASKED_RENDERER_WEBGL)}` : 'no ext';
  } catch (e) { out.webgl = 'ERR ' + e.message; }
  return out;
};

const PROBE_ASYNC = async () => {
  const out = {};
  try {
    const h = await navigator.userAgentData.getHighEntropyValues(['fullVersionList', 'platformVersion', 'architecture', 'bitness']);
    out.uadFull = (h.fullVersionList || []).map((b) => `${b.brand} ${b.version}`).join(' | ');
    out.uadPV = h.platformVersion; out.uadArch = h.architecture + '/' + h.bitness;
  } catch (e) { out.uadFull = 'ERR ' + e.message; }
  try { const p = await navigator.permissions.query({ name: 'notifications' }); out.permNotif = p.state + ' vs Notification.permission=' + Notification.permission; } catch (e) { out.permNotif = 'ERR'; }
  // rendering and timers under the current window state
  const t0 = performance.now(); let frames = 0;
  await new Promise((res) => { const f = () => { frames++; if (performance.now() - t0 < 1000) requestAnimationFrame(f); else res(); }; requestAnimationFrame(f); });
  out.raf1s = frames;
  const times = []; let last = performance.now();
  await new Promise((res) => { let n = 0; const iv = setInterval(() => { const now = performance.now(); times.push(Math.round(now - last)); last = now; if (++n >= 10) { clearInterval(iv); res(); } }, 100); });
  out.timer100 = `min ${Math.min(...times)} max ${Math.max(...times)}`;
  // Runtime.enable leak probe: console.debug of an Error serialises .stack only if the CDP client has Runtime enabled
  let hit = false; const e = new Error(); Object.defineProperty(e, 'stack', { get() { hit = true; return ''; } });
  console.debug(e); await new Promise((r) => setTimeout(r, 50));
  out.runtimeEnableLeak = hit;
  return out;
};

async function interactionCheck(page, tag) {
  await page.setContent(`<!doctype html><title>t</title><body style="margin:0"><button id=b style="position:absolute;left:300px;top:200px;width:200px;height:60px" onclick="this.dataset.n=(+this.dataset.n||0)+1;this.textContent='clicked '+this.dataset.n">go</button><input id=i style="position:absolute;left:300px;top:300px;width:300px;height:40px"><div style="position:absolute;left:0;top:0;width:100%;height:100px;background:linear-gradient(90deg,#f00,#0f0,#00f)"></div></body>`);
  const res = {};
  try {
    await page.click('#b'); await page.click('#b');
    await page.fill('#i', 'hello'); await page.type('#i', ' world');
    res.clickText = await page.textContent('#b');
    res.typed = await page.inputValue('#i');
    await page.mouse.click(400, 230);
    res.afterMouse = await page.textContent('#b');
    const buf = await page.screenshot({ path: path.join(OUT, `interact-${tag}.png`) });
    res.shotBytes = buf.length;
  } catch (e) { res.error = e.message.split('\n')[0]; }
  return res;
}

const ANALYZE = {
  sannysoft: (page) => page.evaluate(() => {
    const failed = [...document.querySelectorAll('td.failed')].map((e) => (e.closest('tr')?.innerText || e.innerText).replace(/\s+/g, ' ').trim()).slice(0, 20);
    return { failedCount: failed.length, passedCount: document.querySelectorAll('td.passed').length, failed };
  }),
  browserscan: (page) => page.evaluate(() => {
    const t = document.body.innerText;
    const m = t.match(/Test Results?:?\s*([^\n]+)/i);
    return { testResults: m ? m[1] : null, snippet: t.replace(/\s+/g, ' ').slice(0, 900) };
  }),
  creepjs: (page) => page.evaluate(() => {
    const t = document.body.innerText;
    const lines = t.split('\n').filter((l) => /headless|stealth|trust score|lies|bot/i.test(l)).map((l) => l.trim()).slice(0, 20);
    return { lines, head: t.replace(/\s+/g, ' ').slice(0, 500) };
  }),
  nowsecure: (page) => page.evaluate(() => ({ title: document.title, text: document.body.innerText.replace(/\s+/g, ' ').slice(0, 300) })),
  amazon: (page) => page.evaluate(() => {
    const t = document.body.innerText;
    return { title: document.title, results: document.querySelectorAll('[data-component-type="s-search-result"]').length,
      captcha: /Type the characters|Enter the characters|Robot Check|not a robot|captcha/i.test(t + document.title) || !!document.querySelector('form[action*="validateCaptcha"]'),
      text: t.replace(/\s+/g, ' ').slice(0, 200) };
  }),
  reddit: (page) => page.evaluate(() => {
    const t = document.body.innerText;
    return { title: document.title, posts: document.querySelectorAll('shreddit-post, article, [data-testid="post-container"]').length,
      blocked: /blocked by network security|whoa there|verify you are a human|prove your humanity|captcha/i.test(t + document.title),
      text: t.replace(/\s+/g, ' ').slice(0, 200) };
  }),
  amazonp: (page) => page.evaluate(() => {
    const t = document.body.innerText;
    return { title: document.title, product: !!document.querySelector('#productTitle'), price: document.querySelector('.a-price .a-offscreen')?.textContent || null,
      captcha: /Type the characters|Enter the characters|Robot Check|not a robot|captcha/i.test(t + document.title) || !!document.querySelector('form[action*="validateCaptcha"]'),
      text: t.replace(/\s+/g, ' ').slice(0, 200) };
  }),
  daraz: (page) => page.evaluate(() => {
    const t = document.body.innerText;
    return { title: document.title, items: document.querySelectorAll('[data-qa-locator="product-item"]').length,
      punish: /unusual traffic|slide to verify|punish|captcha|verify you are human/i.test(t + location.href),
      text: t.replace(/\s+/g, ' ').slice(0, 200) };
  }),
  ebay: (page) => page.evaluate(() => {
    const t = document.body.innerText;
    return { title: document.title, items: document.querySelectorAll('li.s-item, li.s-card, .srp-results li').length,
      blocked: /Pardon Our Interruption|Checking your browser|captcha|verify yourself|are you a (human|robot)/i.test(t + document.title),
      text: t.replace(/\s+/g, ' ').slice(0, 200) };
  }),
};

async function runMode(mode, realHeaded) {
  const rec = { mode, probe: null, interaction: null, sites: {} };
  let s;
  try {
    s = await launch(mode);
    rec.args = s.args.filter((a) => !a.startsWith('--user-data-dir')).join(' ');
    const ctx = s.context;
    if (!mode.startsWith('raw') && !FIXPORT) await ctx.addInitScript(WEBDRIVER_OFF);
    const page0 = ctx.pages()[0] || await ctx.newPage();
    if ((mode === 'a' || mode === 'c') && realHeaded) { const cdp = await ctx.newCDPSession(page0); await cdp.send('Emulation.setUserAgentOverride', surfOverride(realHeaded)); }
    const page = ctx.pages()[0] || await ctx.newPage();
    if (mode === 'a' || mode === 'b') {
      // what src/browser.js does today: #fitViewport evaluates in the main world on about:blank before anything loads
      try { await page.evaluate(() => [innerWidth, innerHeight]); } catch {}
    } else if (mode === 'c3' || mode === 'b3') {
      const cdp = await ctx.newCDPSession(page);
      await cdp.send('Emulation.setUserAgentOverride', { userAgent: headlessUA });
    } else if (mode === 'c4') {
      const cdp = await ctx.newCDPSession(page);
      await cdp.send('Emulation.setTimezoneOverride', { timezoneId: 'Asia/Karachi' });
    } else if (mode === 'c1' && realHeaded) {
      const cdp = await ctx.newCDPSession(page);
      await cdp.send('Emulation.setUserAgentOverride', {
        userAgent: headlessUA,
        acceptLanguage: 'en-US,en',
        platform: 'Win32',
        userAgentMetadata: {
          brands: realHeaded.brands, fullVersionList: realHeaded.full, platform: 'Windows', platformVersion: realHeaded.pv,
          architecture: 'x86', model: '', mobile: false, bitness: '64', wow64: false,
        },
      });
    }
    const hdrs = {}; page.on('request', async (rq) => { if (rq.isNavigationRequest() && /example.com/.test(rq.url())) { try { const h = await rq.allHeaders(); for (const k of ['user-agent','sec-ch-ua','sec-ch-ua-mobile','sec-ch-ua-platform','accept-language','sec-fetch-site','upgrade-insecure-requests']) hdrs[k] = h[k]; } catch {} } });
    await page.goto('https://example.com', { waitUntil: 'domcontentloaded', timeout: 20000 }).catch(() => {});
    if (mode.startsWith('bmin')) { const c = await ctx.newCDPSession(page); const { windowId } = await c.send('Browser.getWindowForTarget'); await c.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'minimized' } }); await sleep(1500); }
    rec.requestHeaders = hdrs;
    rec.probe = { ...(await page.evaluate(PROBE)), ...(await page.evaluate(PROBE_ASYNC)) };
    rec.interaction = await interactionCheck(page, mode);
    try { const cdp = await ctx.newCDPSession(page); rec.windowBounds = (await cdp.send('Browser.getWindowForTarget')).bounds; await cdp.detach(); } catch {}
    if (mode === 'b0' || mode.startsWith('bmin') || mode.startsWith('raw') || mode === 'bm' || mode === 'bm0') return rec;
    for (const name of SITE_LIST) {
      const site = SITES[name];
      const r = {};
      const t0 = Date.now();
      const trace = []; const onr = async (rs) => { try { const rq = rs.request(); if (['document','xhr','fetch','script'].includes(rq.resourceType()) && /reddit.com|redditstatic|recaptcha/.test(rs.url()) && trace.length < 30) { const h = await rq.allHeaders(); if (rq.resourceType() === 'document' && rq.url() === site.url) trace.push('HDR ' + JSON.stringify(h)); trace.push(rq.resourceType() + ' ' + rs.status() + ' ' + rs.url().slice(0, 110) + ' | ch=' + ['sec-ch-ua-full-version-list','sec-ch-ua-platform-version','sec-ch-ua-arch'].filter((k) => h[k]).join(',')); } } catch {} }; if (process.env.TRACE) page.on('response', onr);
      try {
        if (name === 'daraz') { r.cdn = []; page.on('requestfailed', (rq) => { if (/alicdn|lazcdn|daraz/.test(rq.url()) && r.cdn.length < 15) r.cdn.push('FAIL ' + rq.failure()?.errorText + ' ' + rq.url().slice(0, 100)); });
          page.on('response', (rs) => { if (/g\.alicdn\.com.*\.js/.test(rs.url()) && r.cdn.length < 15) r.cdn.push(rs.status() + ' ' + rs.url().slice(0, 100)); }); }
        const resp = await page.goto(site.url, { waitUntil: 'domcontentloaded', timeout: site.timeout || 35000 });
        r.status = resp?.status();
      } catch (e) { r.navError = e.message.split('\n')[0]; }
      await sleep(site.wait);
      r.finalUrl = page.url(); if (process.env.TRACE) r.trace = trace;
      r.ms = Date.now() - t0;
      try { r.analysis = await ANALYZE[name](page); } catch (e) { r.analysisError = e.message.split('\n')[0]; }
      try { await page.screenshot({ path: path.join(OUT, `${mode}-${name}.png`), fullPage: !!site.full, timeout: 20000 }); r.shot = `${mode}-${name}.png`; } catch (e) { r.shotError = e.message.split('\n')[0]; }
      rec.sites[name] = r;
      console.log(`[${mode}] ${name} status=${r.status} ${r.navError || ''}`);
    }
    if (mode === 'b') rec.finalWindow = await page.evaluate(() => `outer ${outerWidth}x${outerHeight} pos ${screenX},${screenY} vis=${document.visibilityState}`);
  } catch (e) {
    rec.fatal = e.stack;
  } finally {
    if (s) {
      try { await Promise.race([s.browser.close(), sleep(3000)]); } catch {}
      try { execFileSync('taskkill', ['/PID', String(s.proc.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }); } catch {}
    }
  }
  return rec;
}

// Reference values from a real headed Chrome (no overrides) so mode c can copy them.
async function readHeadedClientHints() {
  const s = await launch('b0');
  try {
    const page = s.context.pages()[0] || await s.context.newPage();
    await page.goto('https://example.com', { waitUntil: 'domcontentloaded' });
    return await page.evaluate(async () => {
      const h = await navigator.userAgentData.getHighEntropyValues(['fullVersionList', 'platformVersion']);
      return { brands: navigator.userAgentData.brands, full: h.fullVersionList, pv: h.platformVersion };
    });
  } finally {
    try { await Promise.race([s.browser.close(), sleep(3000)]); } catch {}
    try { execFileSync('taskkill', ['/PID', String(s.proc.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }); } catch {}
  }
}

const results = [];
console.log('pre-clean killed', killStealth());
let realHeaded = null;
if (MODES.some((m) => m === 'a' || m === 'c' || m === 'c1')) { realHeaded = await readHeadedClientHints(); console.log('headed hints', JSON.stringify(realHeaded)); }
for (const m of MODES) {
  console.log('=== mode', m);
  results.push(await runMode(m, realHeaded));
  fs.writeFileSync(path.join(OUT, opt('out', 'results.json')), JSON.stringify({ chrome: FULLV, at: new Date().toISOString(), headedHints: realHeaded, results }, null, 2));
}
await sleep(500);
console.log('post-clean killed', killStealth());
for (const r of results) { if (r.fatal) console.log('FATAL', r.mode, r.fatal); }
console.log('done; see test/stealth/out/');
process.exit(0);
