// Chrome lifecycle. We spawn real Chrome ourselves (not playwright.launch) so the
// window the user sees in headed mode is a plain browser: no automation banner,
// no --enable-automation, Google sign-in works, the password manager works.
//
// Flags we refuse, and why:
//   --disable-blink-features=AutomationControlled  hides navigator.webdriver but makes Chrome
//       show the yellow "unsupported command-line flag" bar (it also eats 56px of viewport).
//   --remote-debugging-port=0  sets navigator.webdriver to true (MDN), which is what makes Google
//       refuse sign-in. A fixed free port leaves it false with Chrome's own native getter, so there
//       is no init-script patch to detect (an arrow-function getter made BrowserScan say "Robot").
//   --enable-automation / --no-sandbox / --password-store=basic / --use-mock-keychain
//       automation bar, security, and what playwright.launch() adds. Never.
//   --disable-sync / --disable-sync-preferences
//       never set: real Chrome's Google Sync, saved passwords, bookmarks and extensions stay working.
//
// Lean headless flags (LEAN_HEADLESS below): cut Chrome 158 headless from 11-18 processes down to 4
// (eliminating hidden component-extension service workers, TopChrome WebUI omnibox renderer, spare
// renderer, BFCache retention, out-of-process network service, and standalone GPU process). Measured
// in test/lean/baseline.json vs test/lean/step1-lean-chrome.json. Set SURF_LEAN=0 to disable, or
// SURF_GPU=1 to keep hardware GPU acceleration in headless mode.
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import net from 'node:net';
import { spawn, execFileSync } from 'node:child_process';
import { HOME, PROFILE, CHROME_STATE } from './paths.js';
import { isVaultConfigured } from './onepassword.js';
import * as fedcm from './fedcm.js';
import { extList, loadAll, soloState } from './extensions.js';
import * as hints from './hints.js';
import { TabLifecycle } from './tabs-lean.js';
import { lastTabs } from './chrome-tabs.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const WIN = process.platform === 'win32';
const PORT_FILE = path.join(PROFILE, 'DevToolsActivePort');
const LOCK_FILE = path.join(PROFILE, WIN ? 'lockfile' : 'SingletonLock');
const VIEW = { w: 1280, h: 800 };
// SURF_OFFSCREEN=1 (tests only): "visible" windows open off-screen so test runs never cover
// the person's desktop. The flags stop Chrome throttling a window it thinks is hidden.
const OFFSCREEN = process.env.SURF_OFFSCREEN ? ['--window-position=-32000,-32000',
  '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding', '--disable-background-timer-throttling'] : [];
// Window minus viewport in headless new mode. Right on Windows; elsewhere we measure after connecting and fix up.
const FRAME = WIN ? [16, 95] : [0, 0];
// Headless reports a screen with no taskbar (availHeight == height), which CreepJS counts as a headless
// trait. A 40px work-area inset like a real Windows desktop took "like headless" from 31% to 25%, the
// same score a real headed window gets. A headed window parked off-screen scored no better and Reddit
// walled it 2/2 while headless passed 8/8 (test/stealth/results.md), so headless stays.
const SCREEN = '--screen-info={1920x1080 workAreaBottom=40}';

// Stripped headless Chrome flags: keep Google Sync, saved passwords, bookmarks and user extensions
// intact while removing hidden renderers, component-extension background workers, BFCache, and
// extra utility/GPU processes. Never used in person mode (`surf show`).
const LEAN_DISABLE_FEATURES = [
  'SitePerProcess',
  'IsolateOrigins',
  'SpareRendererForSitePerProcess',
  'BackForwardCache',
  'WebUIOmniboxPopup',
  'WebUIOmniboxFullPopup',
  'WebUIOmniboxAimPopup',
  'OmniboxAimPopup',
  'PreloadTopChromeWebUI',
  'InitialWebUI',
  'TabSearchPreload',
  'WebUIReloadButton',
  'TopChromeWebUI',
  'Translate',
  'OptimizationHints',
  'OptimizationGuideModelDownloading',
  'MediaRouter',
  'DialMediaRouteProvider',
  'InterestFeedContentSuggestions',
  'HeavyAdIntervention',
  'GlobalMediaControls',
  'ImprovedCookieControls',
  'PaintHolding',
  'PreloadMediaEngagementData',
  'CalculateNativeWinOcclusion',
].join(',');

const LEAN_ENABLE_FEATURES = [
  'NetworkServiceInProcess2',
  'OmniboxAimPopupDeferCreation',
  'OmniboxWebUIPopupDeferCreation',
].join(',');

function leanHeadlessFlags() {
  if (process.env.SURF_LEAN === '0') return [];
  const flags = [
    '--disable-component-extensions-with-background-pages',
    '--disable-background-networking',
    '--disable-component-update',
    '--disable-client-side-phishing-detection',
    '--disable-default-apps',
    '--disable-domain-reliability',
    '--disable-breakpad',
    '--disable-crash-reporter',
    '--metrics-recording-only',
    '--no-pings',
    '--disable-hang-monitor',
    '--disable-ipc-flooding-protection',
    '--disk-cache-size=1048576',
    '--media-cache-size=1',
    `--enable-features=${LEAN_ENABLE_FEATURES}`,
    `--disable-features=${LEAN_DISABLE_FEATURES}`,
    '--js-flags=--lite-mode --optimize-for-size',
  ];
  if (process.env.SURF_GPU !== '1') {
    flags.push('--in-process-gpu', '--disable-gpu');
  }
  return flags;
}

// A port nobody holds right now. Tiny race until Chrome binds it; launch retries on failure.
const freePort = () => new Promise((resolve, reject) => {
  const srv = net.createServer();
  srv.unref();
  srv.on('error', reject);
  srv.listen(0, '127.0.0.1', () => { const { port } = srv.address(); srv.close(() => resolve(port)); });
});

// With a fixed port Chrome may not write DevToolsActivePort, so ask the port itself.
async function wsFor(port) {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1000) });
    if (r.ok) { const j = await r.json(); return { port, ws: j.webSocketDebuggerUrl, version: (j.Browser || '').match(/\d+\.\d+\.\d+\.\d+/)?.[0] || null }; }
  } catch {}
  return null;
}

// Playwright costs ~400ms to import. Load it lazily so it overlaps with Chrome booting.
let pwLoad;
// rebrowser-playwright-core is Playwright with one change that matters here: it never sends Runtime.enable,
// which a page can detect (bot-detector.rebrowser.net "runtimeEnableLeak": red with stock Playwright, green
// with this, both over connectOverCDP). SURF_DRIVER=playwright goes back to the stock driver.
const DRIVER = process.env.SURF_DRIVER === 'playwright' ? 'playwright-core' : 'rebrowser-playwright-core';
export const driver = { stealth: DRIVER !== 'playwright-core' };
const pw = () => (pwLoad ||= import(DRIVER).catch(() => { driver.stealth = false; return import('playwright-core'); }).then((m) => m.chromium));

export function findHeadlessShell(home = HOME) {
  if (process.env.SURF_HEADLESS_SHELL && fs.existsSync(process.env.SURF_HEADLESS_SHELL)) {
    return process.env.SURF_HEADLESS_SHELL;
  }
  const binNames = WIN ? ['chrome-headless-shell.exe', 'headless_shell.exe'] : ['chrome-headless-shell', 'headless_shell'];
  const roots = [
    path.join(path.resolve(home), 'bin'),
    WIN ? path.join(process.env.LOCALAPPDATA || '', 'ms-playwright') : path.join(process.env.HOME || '', '.cache', 'ms-playwright'),
    path.join(process.env.USERPROFILE || process.env.HOME || '', '.cache', 'puppeteer', 'chrome-headless-shell'),
  ].filter(Boolean);

  for (const root of roots) {
    if (!fs.existsSync(root)) continue;
    for (const b of binNames) {
      const direct = path.join(root, b);
      if (fs.existsSync(direct)) return direct;
    }
    try {
      const dirs = fs.readdirSync(root).filter((d) => /headless_shell|win64|linux|mac/i.test(d)).sort().reverse();
      for (const d of dirs) {
        const sub = path.join(root, d);
        for (const b of binNames) {
          const p1 = path.join(sub, b);
          if (fs.existsSync(p1)) return p1;
        }
        try {
          for (const d2 of fs.readdirSync(sub)) {
            for (const b of binNames) {
              const p2 = path.join(sub, d2, b);
              if (fs.existsSync(p2)) return p2;
            }
          }
        } catch {}
      }
    } catch {}
  }
  return null;
}

export function findChrome() {
  if (process.env.SURF_CHROME) return process.env.SURF_CHROME;
  const env = process.env;
  const candidates = WIN ? [
    `${env.PROGRAMFILES}\\Google\\Chrome\\Application\\chrome.exe`,
    `${env['PROGRAMFILES(X86)']}\\Google\\Chrome\\Application\\chrome.exe`,
    `${env.LOCALAPPDATA}\\Google\\Chrome\\Application\\chrome.exe`,
    `${env.PROGRAMFILES}\\Chromium\\Application\\chrome.exe`,
  ] : process.platform === 'darwin' ? [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
  ] : ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/snap/bin/chromium'];
  const hit = candidates.find((p) => p && fs.existsSync(p));
  if (hit) return hit;
  try { const p = createRequire(import.meta.url)('playwright-core').chromium.executablePath(); if (fs.existsSync(p)) return p; } catch {}
  throw new Error('no Chrome or Chromium found. Install Chrome or set SURF_CHROME to the binary path.');
}

let versionCache;
export function chromeVersionOf() { try { return chromeVersion(findChrome()); } catch { return null; } }
function chromeVersion(exe) {
  if (versionCache !== undefined) return versionCache;
  // Windows chrome.exe prints nothing for --version; the version is a sibling folder name.
  try {
    // During an update two version folders sit side by side. new_chrome.exe means the update has not been
    // swapped in yet, so chrome.exe is still the older one; without it, chrome.exe is the newest.
    const num = (v) => v.split('.').map(Number).reduce((a, n) => a * 100000 + n, 0);
    const dirs = fs.readdirSync(path.dirname(exe)).filter((d) => /^\d+\.\d+\.\d+\.\d+$/.test(d)).sort((a, b) => num(a) - num(b));
    const dir = fs.existsSync(path.join(path.dirname(exe), 'new_chrome.exe')) ? dirs[0] : dirs.at(-1);
    if (dir) return (versionCache = dir);
  } catch {}
  try { return (versionCache = execFileSync(exe, ['--version'], { encoding: 'utf8', timeout: 5000 }).match(/\d+\.\d+\.\d+\.\d+/)?.[0] || null); } catch {}
  return (versionCache = null);
}

function headlessUA(version) {
  const major = version.split('.')[0];
  const os = WIN ? 'Windows NT 10.0; Win64; x64'
    : process.platform === 'darwin' ? 'Macintosh; Intel Mac OS X 10_15_7' : 'X11; Linux x86_64';
  return `Mozilla/5.0 (${os}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;
}

// The same UA again through CDP, with the client hints a real Chrome sends (--user-agent leaves the
// high-entropy hints empty). Measured: Reddit went from a reCAPTCHA wall 0/30 to through 16/16.
function uaOverride(version) {
  const major = version.split('.')[0];
  // The brand list as Chrome itself builds it (GetGreasedUserAgentBrandVersion): the fake brand's punctuation,
  // its version and the order all follow from the major version. A list that differs is a tell of its own.
  const seed = Number(major), CH = [' ', '(', ':', '-', '.', '/', ')', ';', '=', '?', '_'];
  const grease = { brand: `Not${CH[seed % 11]}A${CH[(seed + 1) % 11]}Brand`, version: ['8', '99', '24'][seed % 3] };
  const order = [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]][seed % 6];
  const brands = [];
  [grease, { brand: 'Chromium', version: major }, { brand: 'Google Chrome', version: major }].forEach((b, i) => { brands[order[i]] = b; });
  return {
    userAgent: headlessUA(version), acceptLanguage: 'en-US,en',
    platform: WIN ? 'Win32' : process.platform === 'darwin' ? 'MacIntel' : 'Linux x86_64',
    userAgentMetadata: {
      brands, fullVersionList: brands.map((b) => ({ ...b, version: b === grease ? `${grease.version}.0.0.0` : version })),
      fullVersion: version, platform: WIN ? 'Windows' : process.platform === 'darwin' ? 'macOS' : 'Linux',
      platformVersion: WIN ? '10.0.0' : '', architecture: 'x86', model: '', mobile: false, bitness: '64', wow64: false,
    },
  };
}

// ---- process helpers -------------------------------------------------------

const alive = (pid) => { if (!pid) return false; try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

async function waitExit(pid, ms) {
  for (let t = Date.now(); alive(pid) && Date.now() - t < ms;) await sleep(20);
  return !alive(pid);
}

function killTree(pid) {
  try {
    if (WIN) execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    else { try { process.kill(-pid, 'SIGKILL'); } catch { process.kill(pid, 'SIGKILL'); } }
  } catch {}
}

// On Windows, Chrome's live taskbar icon comes from its HWND WM_SETICON, not the shortcut.
// Apply surf.ico to the opened visible window in the background so it shows Surf's icon on the taskbar.
function applyWindowIcon(pid) {
  if (!WIN || !pid) return;
  const repoIco = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'site', 'public', 'surf.ico');
  const localIco = path.join(process.env.LOCALAPPDATA || '', 'surf', 'surf.ico');
  const ico = fs.existsSync(localIco) ? localIco : fs.existsSync(repoIco) ? repoIco : null;
  if (!ico) return;
  const esc = ico.replace(/'/g, "''");
  const ps = `
$code = 'using System; using System.Runtime.InteropServices; public class SI { [DllImport("user32.dll", CharSet=CharSet.Auto)] public static extern IntPtr LoadImage(IntPtr h, string s, uint t, int w, int ht, uint f); [DllImport("user32.dll", CharSet=CharSet.Auto)] public static extern IntPtr SendMessage(IntPtr h, uint m, IntPtr w, IntPtr l); public static void Set(IntPtr hw, string p) { var b = LoadImage(IntPtr.Zero, p, 1, 48, 48, 0x10); var s = LoadImage(IntPtr.Zero, p, 1, 16, 16, 0x10); if (b != IntPtr.Zero) SendMessage(hw, 0x80, (IntPtr)1, b); if (s != IntPtr.Zero) SendMessage(hw, 0x80, (IntPtr)0, s); } }'
Add-Type -TypeDefinition $code
for ($i = 0; $i -lt 40; $i++) {
  $p = Get-Process -Id ${Number(pid)} -ErrorAction SilentlyContinue
  if (-not $p) { break }
  if ($p.MainWindowHandle -ne 0) { [SI]::Set($p.MainWindowHandle, '${esc}'); break }
  Start-Sleep -Milliseconds 150
}
`;
  try {
    const child = spawn('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps], { detached: true, stdio: 'ignore', windowsHide: true });
    child.unref();
  } catch {}
}

// Every process whose command line names OUR profile. Slow on Windows (PowerShell), so only
// used on the rare path where something holds the profile and we cannot talk to it.
// Matching on the profile path is what keeps us off the user's own Chrome.
function profileProcs() {
  try {
    if (WIN) {
      const p = PROFILE.replace(/'/g, "''");
      const out = execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command',
        `Get-CimInstance Win32_Process -Filter "Name='chrome.exe'" | Where-Object { $_.CommandLine -and $_.CommandLine.Contains('${p}') } | ForEach-Object { $_.ProcessId }`],
      { encoding: 'utf8', timeout: 15000, windowsHide: true });
      return out.split(/\s+/).filter(Boolean).map(Number);
    }
    const out = execFileSync('ps', ['-eo', 'pid=,args='], { encoding: 'utf8', timeout: 5000 });
    return out.split('\n').filter((l) => l.includes(`--user-data-dir=${PROFILE}`)).map((l) => Number(l.trim().split(/\s+/)[0]));
  } catch { return []; }
}

// Chrome keeps the profile lock until the process is fully gone.
function profileLocked() {
  if (WIN) return fs.existsSync(LOCK_FILE);
  try { return alive(Number(fs.readlinkSync(LOCK_FILE).split('-').pop())); } catch { return false; }
}

async function waitUnlocked(ms) {
  for (let t = Date.now(); profileLocked() && Date.now() - t < ms;) await sleep(25);
  return !profileLocked();
}

function readChromeState() { try { return JSON.parse(fs.readFileSync(CHROME_STATE, 'utf8')); } catch { return null; } }

// After a kill Chrome would greet a headed window with "restore pages?". Say it exited cleanly.
// Chrome deletes session cookies (no expiry, used by many logins) at startup after a clean exit.
// Marking the last run as crashed makes it keep them; --hide-crash-restore-bubble hides the
// "restore pages?" prompt, so nothing visible changes. Logins made in `surf show` survive hide.
function keepSessionCookies() {
  const f = path.join(PROFILE, 'Default', 'Preferences');
  try {
    const s = fs.readFileSync(f, 'utf8');
    const t = s.replace(/"exit_type":"Normal"/g, '"exit_type":"Crashed"').replace(/"exited_cleanly":true/g, '"exited_cleanly":false');
    if (t !== s) fs.writeFileSync(f, t);
  } catch {}
}

function readPort() {
  try {
    const [port, ws] = fs.readFileSync(PORT_FILE, 'utf8').split('\n');
    if (port && ws) return { port: Number(port), ws: `ws://127.0.0.1:${port.trim()}${ws.trim()}` };
  } catch {}
  return null;
}

// Is anything listening? Refused connections answer in about a millisecond, so a stale
// DevToolsActivePort does not cost us a 400ms Playwright import before we find out.
const listening = (port) => new Promise((resolve) => {
  const s = net.connect({ port, host: '127.0.0.1' });
  s.setTimeout(1000, () => s.destroy());
  s.once('connect', () => { s.destroy(); resolve(true); });
  s.once('error', () => resolve(false));
  s.once('close', () => resolve(false));
});

export const PERSON_MSG = 'the browser is open for you to use (surf show). Close the window or run "surf hide" when done.';

const restorable = (u) => /^(https?|file|ftp):/i.test(u) && !/^http:\/\/127\.0\.0\.1:\d+\/setup\?/i.test(u); // not our own home page: its key dies with the daemon
const isBlank = (u) => !u || u === 'about:blank' || /^chrome:\/\/(newtab|new-tab-page)/i.test(u);

// The tab list to bring back after a restart. A profile that saved its tabs while Chrome was also
// restoring them used to double on every restart (33 tabs, 13 of them x.com/home). So: only real
// pages (no about:blank, chrome://, extension pages), each URL once, at most `max`, newest kept.
// `cur` indexes the input list; the result's `cur` indexes the output list.
export const RESTORE_MAX = Math.max(1, Number(process.env.SURF_RESTORE_MAX) || 12);
export function cleanTabs(urls, cur = 0, max = RESTORE_MAX) {
  const curUrl = urls[cur];
  let list = [...new Set((urls || []).filter(restorable))];
  if (list.length > max) {
    const keep = list.slice(-max);
    if (curUrl && restorable(curUrl) && !keep.includes(curUrl)) keep[0] = curUrl; // the tab in use always survives the cap
    list = keep;
  }
  const i = list.indexOf(curUrl);
  return { urls: list, cur: i >= 0 ? i : Math.max(0, list.length - 1) };
}

// Chrome's own session files. Surf keeps the tab list itself (chrome.json) and restores it after the
// debugger is attached, so Chrome's copy only gets in the way: a profile with "Continue where you left
// off" (it syncs in from the person's Google account) reopens every old tab, lazily and unresponsive to
// CDP, and Playwright's attach then waits on them forever. Only call this while no Chrome holds the profile.
// Logins and session cookies live in Network/Cookies and are kept by keepSessionCookies, not by these files.
function clearChromeSession() {
  const def = path.join(PROFILE, 'Default');
  for (const sub of ['Sessions', 'Sessions_Encrypted']) {
    const dir = path.join(def, sub);
    let names = [];
    try { names = fs.readdirSync(dir); } catch { continue; }
    for (const n of names) if (/^(Session|Tabs)_\d+$/.test(n)) { try { fs.unlinkSync(path.join(dir, n)); } catch {} }
  }
  for (const n of ['Current Session', 'Current Tabs', 'Last Session', 'Last Tabs']) { try { fs.unlinkSync(path.join(def, n)); } catch {} }
}

export class Session {
  constructor() {
    this.browser = null;
    this.context = null;
    this._cur = null;
    this.headed = false;
    this.pid = null;
    this.port = 0;
    this.launching = null;
    this.startedAt = 0;   // when this Chrome came up
    this.reattached = false;
    this.tabs = [];       // last known tab URLs, survives Chrome dying
    this.cur = 0;
    this.hist = [];       // tab lists over time, so a window close can be rewound to before the tabs started closing
    this.closeAt = 0;     // start of the latest burst of page-close events
    this.lastClose = 0;
    this.person = null;   // {pid, started}: plain Chrome with no debug port, for a human to sign in with
    this.personExit = null; // resolves when the profile lock is free after person Chrome ended
    this.personTimer = null;
    this.lost = false;    // Chrome vanished without us asking
    this.closing = false;
    this.notice = null;   // one-line "what just happened" for the next command's result
    this.t = {};          // debounce timers
    this.seen = new WeakSet();
    this.lifecycle = new TabLifecycle(this);
    this.onTabsChanged = () => { this.#snap(); this.#persist(); };
  }

  // commands.js assigns s.current directly; the setter keeps the "which tab" bookmark fresh.
  get current() { return this._cur; }
  set current(p) {
    const prev = this._cur;
    if (prev && prev !== p && !prev.isClosed()) this.lifecycle.touch(prev);
    this._cur = p;
    this.lifecycle.touch(p);
    this.lifecycle.wake(p).catch(() => {});
    this.lifecycle.scheduleReconcile();
    this.#snap();
  }

  // Simple facts for `status`.
  info() {
    const mode = this.mode;
    const up = mode === 'headless' || mode === 'visible';
    return {
      mode,
      label: { person: 'open for the person (no automation)', visible: 'visible', headless: 'headless', stopped: 'not started' }[mode],
      pid: mode === 'person' ? this.person.pid : up ? this.pid : null,
      port: up ? this.port : null,
      profile: PROFILE,
      tabs: up ? this.pages().length + this.lifecycle.hibernatedCount() : 0,
      uptimeSec: mode === 'person' ? Math.round((Date.now() - this.person.started) / 1000) : up ? Math.round((Date.now() - this.startedAt) / 1000) : 0,
      reattached: this.reattached,
    };
  }

  // 'headless' | 'visible' (CDP-attached window) | 'person' (plain Chrome, nobody attached) | 'stopped'
  get mode() {
    if (this.personActive()) return 'person';
    return this.browser?.isConnected() ? (this.headed ? 'visible' : 'headless') : 'stopped';
  }

  // ---- person mode ---------------------------------------------------------
  // Google refuses sign-in while anything is attached over CDP, so for a human we run Chrome the way
  // a human would: no --remote-debugging-port, no init scripts, nothing for the daemon to hold.

  personActive() {
    if (!this.person) return false;
    if (alive(this.person.pid)) return true;
    this.#personGone();
    return false;
  }

  #personWatch() {
    clearInterval(this.personTimer);
    this.personTimer = setInterval(() => this.personActive(), 500);
    this.personTimer.unref();
  }

  // The window was closed (or Chrome died). Next command relaunches headless with the tabs from before.
  #personGone() {
    clearInterval(this.personTimer);
    this.person = null;
    this.personExit = waitUnlocked(8000).then((v) => { this.#adoptPersonTabs(); return v; });
    this.notice = 'The visible window was closed. Relaunched headless.';
    console.log(`[${new Date().toISOString()}] person Chrome exited`);
    this.#writePersistState(false);
  }

  #writePersistState(person) {
    try {
      fs.writeFileSync(CHROME_STATE, JSON.stringify({ pid: this.person?.pid ?? 0, person, headed: true, started: this.person?.started, tabs: this.tabs, cur: this.cur }));
    } catch {}
  }

  // Close person Chrome the way a person would, so cookies and session state flush to disk.
  // Windows: taskkill without /F posts WM_CLOSE to its windows. POSIX: SIGTERM. Force only after 10s.
  async #endPerson() {
    const p = this.person;
    if (!p) return;
    clearInterval(this.personTimer);
    if (alive(p.pid)) {
      try { if (WIN) execFileSync('taskkill', ['/PID', String(p.pid)], { stdio: 'ignore', windowsHide: true }); else process.kill(p.pid, 'SIGTERM'); } catch {}
      if (!await waitExit(p.pid, 10000)) { killTree(p.pid); await waitExit(p.pid, 3000); }
    }
    this.person = null;
    this.personExit = waitUnlocked(8000).then((v) => { this.#adoptPersonTabs(); return v; });
    this.#writePersistState(false);
  }

  // Carry on with the tabs the person had when they closed the window, not the ones from before it opened.
  #adoptPersonTabs() {
    const urls = lastTabs(PROFILE, this.personOpened || 0);
    this.personLast = urls; // launching deletes the file, src/account.js still wants the list
    if (urls?.length) { this.tabs = urls; this.cur = urls.length - 1; this.#writePersistState(false); }
  }

  // surf show (for a human): leave CDP, open plain headed Chrome on the same profile with the same tabs.
  async openForPerson(extraUrls = []) {
    if (this.launching) await this.launching.catch(() => {});
    if (this.personActive()) { if (extraUrls.length) this.#openInPerson(extraUrls); return; }
    this.launching = this.#toPerson(extraUrls).finally(() => { this.launching = null; });
    await this.launching;
  }

  // Chrome hands a second launch on the same profile to the window already open, which adds the tab and comes forward.
  #openInPerson(urls) {
    const p = spawn(findChrome(), [`--user-data-dir=${PROFILE}`, ...urls], { detached: true, stdio: 'ignore' });
    p.on('error', () => {});
    p.unref();
  }

  async #toPerson(extra) {
    const urlsNow = this.lifecycle.allUrls();
    const ps = this.pages();
    if (urlsNow.length) {
      const curUrl = this._cur && !this._cur.isClosed() ? this._cur.url() : '';
      this.tabs = urlsNow;
      this.cur = Math.max(0, urlsNow.indexOf(curUrl));
    } else if (ps.length) { this.tabs = ps.map((p) => p.url()); this.cur = Math.max(0, ps.indexOf(this._cur)); }
    else if (!this.tabs.length) { const st = readChromeState(); if (st?.tabs?.length && !alive(st.pid)) { this.tabs = st.tabs; this.cur = st.cur || 0; } }
    if (this.personTabs) { this.tabs = this.personTabs; this.cur = 0; this.personTabs = null; } // from another computer (src/account.js)
    await this.close(); // keeps this.tabs for the way back
    await this.personExit;
    this.personExit = null;
    const exe = findChrome();
    fs.mkdirSync(PROFILE, { recursive: true });
    try { fs.unlinkSync(PORT_FILE); } catch {} // no stale debug port for a future daemon to chase
    await this.#freeProfile();
    keepSessionCookies();
    clearChromeSession(); // we pass the tabs on the command line; Chrome restoring its own copy too would double them
    const cleaned = cleanTabs(this.tabs, this.cur).urls;
    const setupFallback = !cleaned.length && !extra.length && !isVaultConfigured(HOME) && globalThis.__surfSetupUrl
      ? [globalThis.__surfSetupUrl]
      : [];
    const urls = [...new Set([...extra, ...cleaned, ...setupFallback])]; // Chrome shows the first one
    const args = [`--user-data-dir=${PROFILE}`, '--no-first-run', '--no-default-browser-check', '--hide-crash-restore-bubble', '--disable-background-mode', ...OFFSCREEN, ...urls];
    const proc = spawn(exe, args, { detached: true, stdio: 'ignore' });
    let err; proc.on('error', (e) => { err = e; });
    proc.unref();
    await sleep(50);
    if (err) throw err;
    this.person = { pid: proc.pid, started: Date.now() };
    this.personOpened = Date.now();
    this.#writePersistState(true);
    this.#personWatch();
    applyWindowIcon(proc.pid);
    console.log(`[${new Date().toISOString()}] person mode: plain Chrome pid ${proc.pid}, ${urls.length} tab(s)`);
  }

  // surf hide after surf show: close the plain Chrome gracefully, then bring headless back.
  async closePerson() {
    if (this.launching) await this.launching.catch(() => {});
    if (!this.personActive()) return;
    this.launching = (async () => { await this.#endPerson(); await this.#start(); })().finally(() => { this.launching = null; });
    await this.launching;
  }

  // Connected and the process (if we know it) still exists.
  alive() { return !!this.browser?.isConnected() && (!this.pid || alive(this.pid)); }

  takeNotice() { const n = this.notice; this.notice = null; return n; }

  // ---- tab bookmark --------------------------------------------------------

  #later(key, ms, fn) {
    clearTimeout(this.t[key]);
    this.t[key] = setTimeout(fn, ms);
    this.t[key].unref();
  }

  #snap() {
    if (!this.context || this.closing) return;
    const ps = this.context.pages();
    if (!ps.length) return; // window closed: keep what we had, that is what we restore
    const urls = this.lifecycle.allUrls();
    this.tabs = urls.length ? urls : ps.map((p) => p.url());
    const curUrl = this._cur && !this._cur.isClosed() ? this._cur.url() : '';
    this.cur = Math.max(0, this.tabs.indexOf(curUrl));
    const key = JSON.stringify([this.tabs, this.cur]);
    if (this.hist.at(-1)?.key !== key) { this.hist.push({ t: Date.now(), key, tabs: this.tabs, cur: this.cur }); if (this.hist.length > 30) this.hist.shift(); }
    this.#later('persist', 500, () => this.#persist());
  }

  #persist() {
    if (!this.pid) return;
    try {
      const hibernated = this.lifecycle.exportHibernated();
      fs.writeFileSync(CHROME_STATE, JSON.stringify({ pid: this.pid, port: this.port, headed: this.headed, started: this.startedAt, tabs: this.tabs, cur: this.cur, ext: !!this.extDebug, ...(hibernated.length ? { hibernated } : {}) }));
    } catch {}
  }

  #track(p) {
    if (this.seen.has(p)) return;
    this.seen.add(p);
    this.lifecycle.touch(p);
    if (!this.headed && this.ua && !this.hints) this.context.newCDPSession(p).then((c) => c.send('Emulation.setUserAgentOverride', this.ua)).catch(() => {});
    fedcm.hook(this.context, p).catch(() => {}); // FedCM sign-in dialogs: reported, answered with surf fedcm
    p.on('framenavigated', (f) => { if (f === p.mainFrame()) { this.lifecycle.touch(p); this.#snap(); } });
    p.on('close', () => { // closing a window fires one per tab, so remember when the burst began
      if (this.lifecycle.closing.has(p)) return;
      const now = Date.now();
      if (now - this.lastClose > 1500) this.closeAt = now;
      this.lastClose = now;
      this.#later('snap', 350, () => this.#snap());
    });
  }

  // ---- connecting ----------------------------------------------------------

  async #connect(ws, headed, pid, port, timeout = 15000) {
    const chromium = await pw();
    const browser = await chromium.connectOverCDP(ws, { timeout });
    this.browser = browser;
    this.context = browser.contexts()[0];
    this.headed = headed;
    this.pid = pid || null;
    this.port = port;
    this.closing = false;
    this.lifecycle.reset();
    browser.on('disconnected', () => this.#gone(browser));
    this.hints?.close(); this.hints = null;
    if (!headed && this.ua) this.hints = await hints.start(ws, this.ua, (m) => console.log(`[${new Date().toISOString()}] ${m}`)).catch(() => null);
    this.context.on('page', (p) => { this.#track(p); this._cur = p; this.lifecycle.scheduleReconcile(); this.#snap(); });
    for (const p of this.context.pages()) this.#track(p);
    const pages = this.context.pages();
    this._cur = pages[pages.length - 1] || await this.context.newPage();
    this.lifecycle.syncLive();
    await this.#reapplyFast();
  }

  // The tab list as it was before the latest burst of tab closes (what a person had open when they shut the window).
  #rewind() {
    let pick;
    for (const h of this.hist) if (h.t < this.closeAt) pick = h;
    if (pick) { this.tabs = pick.tabs; this.cur = pick.cur; }
  }

  // Chrome went away. Unexpected unless we are in close().
  #gone(browser) {
    if (this.browser !== browser) return;
    clearTimeout(this.t.snap); clearTimeout(this.t.persist); // page-close events of a dying window must not wipe the tab list
    if (!this.closing) {
      if (Date.now() - this.lastClose < 2000) this.#rewind(); // window closed by hand, not a crash
      this.lost = true;
      console.log(`[${new Date().toISOString()}] chrome disconnected (crash or window closed), last tabs: ${this.tabs.length}`);
    }
    this.hints?.close(); this.hints = null;
    this.browser = this.context = this._cur = null;
    this.headed = false; // closing the visible window hands control back to headless
  }

  // Fast mode (src/fast.js) and net routes (src/net.js) live on the context, which dies with Chrome.
  // Skip importing them unless they were activated in this daemon process.
  async #reapplyFast() {
    if (globalThis.__surfFastLoaded) {
      try { await (await import('./fast.js')).reapplyFastMode?.(this.context); } catch {}
    }
    if (globalThis.__surfNetLoaded) {
      try { await (await import('./net.js')).reapplyNet?.(this.context); } catch {}
    }
  }

  // Make the page area exactly 1280x800 whatever the OS draws around it.
  // This evaluates on about:blank before any site loads. Measured harmless: test/stealth mode c skipped it
  // and scored the same on every site. Page.getLayoutMetrics instead under-reported on a real profile.
  async #fitViewport() {
    try {
      const page = this.context.pages()[0];
      const [iw, ih] = await page.evaluate(() => [innerWidth, innerHeight]);
      if (iw === VIEW.w && ih === VIEW.h) return;
      const cdp = await this.context.newCDPSession(page);
      const { windowId, bounds } = await cdp.send('Browser.getWindowForTarget');
      await cdp.send('Browser.setWindowBounds', { windowId, bounds: { width: bounds.width + VIEW.w - iw, height: bounds.height + VIEW.h - ih } });
      await cdp.detach();
      // The renderer learns the new size a beat later; without this the first command could still see the old one.
      for (let t = Date.now(); Date.now() - t < 1000; await sleep(25)) {
        const [w, h] = await page.evaluate(() => [innerWidth, innerHeight]);
        if (w === VIEW.w && h === VIEW.h) break;
      }
    } catch {}
  }

  // Put the saved tabs back, once. A tab Chrome already restored on its own (a profile pref we could not
  // clear) counts as restored and is reused. Blank and duplicate tabs Chrome left behind are closed, so
  // restarts never pile tabs up.
  async #restore(urls, cur) {
    const { urls: list, cur: idx } = cleanTabs(urls, cur);
    const have = new Map(); // url -> page that already shows it
    const spare = [];       // blank or duplicate pages we may navigate or close
    for (const p of this.context.pages()) {
      const u = p.url();
      if (restorable(u) && !have.has(u)) have.set(u, p);
      else if (isBlank(u) || restorable(u)) spare.push(p);
    }
    const pages = [];
    const nav = [];
    for (const u of list) {
      let p = have.get(u);
      if (!p) { p = spare.shift() || await this.context.newPage(); nav.push(p.goto(u, { waitUntil: 'domcontentloaded', timeout: 8000 }).catch(() => {})); }
      pages.push(p);
    }
    await Promise.all(nav);
    // Keep one spare page when nothing was restored, so there is always a tab to use.
    const surplus = pages.length ? spare : spare.slice(1);
    await Promise.all(surplus.map((p) => Promise.race([p.close({ runBeforeUnload: false }).catch(() => {}), sleep(3000)])));
    if (!pages.length) return;
    this._cur = pages[idx];
    if (this.headed) await this._cur.bringToFront().catch(() => {});
    this.#snap();
  }

  async launch(headed = false, urls = [], cur = 0, attempt = 1) {
    const enginePref = (process.env.SURF_ENGINE || '').trim().toLowerCase();
    const shellExe = !headed && enginePref !== 'chrome' ? findHeadlessShell(HOME) : null;
    const exe = shellExe || findChrome();
    const isShell = !!shellExe;
    fs.mkdirSync(PROFILE, { recursive: true });
    try { fs.unlinkSync(PORT_FILE); } catch {}
    keepSessionCookies();
    clearChromeSession();
    this.hist = []; this.closeAt = this.lastClose = 0;
    const dport = await freePort();
    const args = [
      `--user-data-dir=${PROFILE}`,
      `--remote-debugging-port=${dport}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--hide-crash-restore-bubble',
      '--disable-background-mode', // closing the last window must exit Chrome, not leave it hidden in the tray
    ];
    // Synced extensions (VPN proxies, native-messaging hosts) made headless Chrome exit seconds
    // after start, and an agent never wants one rewriting pages. Person mode still loads them.
    // A profile with its own list ("surf ext add") needs extensions on: they load over CDP below,
    // and --disable-extensions-except no longer keeps synced ones off (src/extensions.js).
    const exts = extList();
    const solo = soloState();
    const extOn = exts.length > 0 || (solo.off.length > 0 && !solo.on); // the second: "solo off" still has extensions to switch back on
    args.push(extOn ? '--enable-unsafe-extension-debugging' : '--disable-extensions');
    if (headed) args.push(...OFFSCREEN);
    if (!headed) {
      if (!isShell) args.push('--headless=new');
      args.push('--hide-scrollbars', '--mute-audio',
        `--window-size=${VIEW.w + FRAME[0]},${VIEW.h + FRAME[1]}`,
        SCREEN, // headless reports an 800x600 monitor otherwise
        ...leanHeadlessFlags());
      const v = chromeVersion(exe);
      if (v) args.push(`--user-agent=${headlessUA(v)}`);
      this.ua = v ? uaOverride(v) : null;
    }
    if (process.env.SURF_CHROME_ARGS) args.push(...process.env.SURF_CHROME_ARGS.split(' ').filter(Boolean)); // extra Chrome flags (tests)
    args.push('about:blank'); // tabs are restored after attach, once fast mode and page hooks are in place
    const T = [performance.now()];
    const mark = (n) => { if (process.env.SURF_DEBUG) T.push(n + ' ' + Math.round(performance.now() - T[0])); };
    const proc = spawn(exe, args, { detached: true, stdio: 'ignore', windowsHide: !headed });
    let spawnErr, exited = false;
    proc.on('error', (e) => { spawnErr = e; });
    proc.on('exit', () => { exited = true; });
    proc.unref();

    // Chrome boots (~300ms) while Playwright loads (~400ms): wait for both together.
    const [, found] = await Promise.all([pw().then((c) => { mark('pw'); return c; }), (async () => {
      for (let i = 0; i < 2000; i++) {
        const f = await wsFor(dport);
        if (f) { mark('port'); return f; }
        if (spawnErr) throw spawnErr;
        if (exited) throw new Error('Chrome exited before opening a debugging port. Is another Chrome using this profile? Try "surf stop".');
        await sleep(10);
      }
      throw new Error('Chrome did not open a debugging port within 20s.');
    })()]);

    if (!headed && found.version) this.ua = uaOverride(found.version); // the binary's own word beats the folder name
    this.startedAt = Date.now();
    this.reattached = false;
    // Attaching waits for every open tab to answer. One that never does (a half-restored tab, a hung page)
    // used to fail the whole start for good. Kill this Chrome, sweep the profile and try once more, patiently.
    try { await this.#connect(found.ws, headed, proc.pid, found.port, attempt === 1 ? 15000 : 45000); } catch (e) {
      killTree(proc.pid);
      if (attempt > 1 || !/timeout/i.test(e.message)) throw e;
      console.log(`[${new Date().toISOString()}] attach timed out, relaunching Chrome once: ${e.message.split('\n')[0]}`);
      await waitExit(proc.pid, 5000);
      await this.#freeProfile();
      return this.launch(headed, urls, cur, 2);
    }
    mark('connect');
    this.extDebug = extOn;
    this.extLoaded = null;
    if (extOn) { // before restoring tabs, so content scripts run on them
      this.extLoaded = await loadAll(this.browser, exts).catch((e) => ({ loaded: [], failed: [{ name: 'all', error: e.message }] }));
      for (const f of this.extLoaded.failed) console.log(`[${new Date().toISOString()}] extension ${f.name} failed: ${f.error}`);
      if (this.extLoaded.failed.length) this.notice = `extension failed to load: ${this.extLoaded.failed.map((f) => `${f.name} (${f.error})`).join(', ')}`;
      mark('ext');
    }
    this.#persist();
    // On Windows --window-size already includes FRAME [16,95] -> exact 1280x800; skip blocking eval roundtrip.
    if (!headed && !WIN) await this.#fitViewport();
    mark('fit');
    await this.#restore(urls, cur);
    mark('restore');
    if (process.env.SURF_DEBUG) console.log('launch', T.slice(1).join(' | '));
  }

  // Daemon restarted and Chrome survived: take it over instead of fighting for the profile lock.
  async #attach() {
    const st = readChromeState();
    const found = (st?.port && await wsFor(st.port)) || readPort();
    if (!found || !await listening(found.port)) return false;
    const ours = st?.port === found.port;
    // The old daemon's per-page UA override died with its CDP sessions; set it up again before pages are tracked.
    if (!(ours && st.headed)) { try { const v = found.version || chromeVersion(findChrome()); this.ua = v ? uaOverride(v) : null; } catch {} }
    try { await this.#connect(found.ws, ours && !!st.headed, ours && alive(st.pid) ? st.pid : null, found.port); } catch { return false; }
    this.startedAt = (ours && st.started) || Date.now();
    this.reattached = true;
    this.extDebug = !!(ours && st.ext);
    if (ours && Array.isArray(st.hibernated) && st.hibernated.length) {
      this.lifecycle.importHibernated(st.hibernated);
      this.#snap();
    }
    if (this.headed && !this.context.pages().length) { // windowless leftover of a closed visible window
      await this.close();
      return false;
    }
    console.log(`[${new Date().toISOString()}] reattached to Chrome pid ${this.pid ?? '?'} (${this.headed ? 'visible' : 'headless'}), ${this.context.pages().length} tab(s)`);
    return true;
  }

  // Something holds the profile and we could not talk to it: wedged or half dead. Kill only our profile's Chrome.
  async #freeProfile(force = false) {
    if (!force) {
      if (!profileLocked()) return;
      if (await waitUnlocked(300)) return; // a Chrome that was just exiting
    }
    const pids = profileProcs();
    console.log(`[${new Date().toISOString()}] profile locked by unreachable Chrome, killing pids ${pids.join(',') || '(none found)'}`);
    for (const pid of pids) killTree(pid);
    for (const pid of pids) await waitExit(pid, 5000);
    if (!await waitUnlocked(5000)) { try { fs.unlinkSync(LOCK_FILE); } catch {} }
    if (profileLocked()) throw new Error(`profile ${PROFILE} is locked by a process surf cannot stop. Close that Chrome and retry.`);
  }

  async #start() {
    const lost = this.lost;
    this.lost = false;
    if (this.personExit) { await this.personExit; this.personExit = null; }
    const pst = readChromeState();
    if (pst?.person && alive(pst.pid)) { // a previous daemon left a person window open: keep hands off
      this.person = { pid: pst.pid, started: pst.started || Date.now() };
      if (!this.tabs.length) { this.tabs = pst.tabs || []; this.cur = pst.cur || 0; }
      this.#personWatch();
      throw new Error(PERSON_MSG);
    }
    if (await this.#attach()) { if (lost) this.notice = 'Chrome connection was lost and re-established.'; return; }
    await this.#freeProfile();
    // Restore point: in-memory tabs if this daemon saw Chrome die, else the file left by a daemon+Chrome that died together.
    let { tabs, cur } = this;
    if (!tabs.length) {
      const st = readChromeState();
      if (st?.tabs?.length && !alive(st.pid)) { tabs = st.tabs; cur = st.cur || 0; }
    }
    try { await this.launch(false, tabs, cur); } catch (e) {
      // Orphaned Chrome still on the profile (a previous session's stop, a handoff exit): kill it and try once more.
      if (!/exited before|within 20s/.test(e.message)) throw e;
      await this.#freeProfile(true);
      await this.launch(false, tabs, cur);
    }
    const n = cleanTabs(tabs, cur).urls.length;
    if (lost) this.notice = `Chrome had closed. Relaunched headless${n ? ` and restored ${n} tab${n > 1 ? 's' : ''}` : ''}.`;
    if (lost || n) console.log(`[${new Date().toISOString()}] relaunched headless, restored ${n} tab(s)`);
  }

  async ensure() {
    if (this.personActive()) throw new Error(PERSON_MSG);
    // The socket can lag a few ms behind a dead process; the pid check is free and catches it.
    if (this.browser && this.pid && !alive(this.pid)) this.#gone(this.browser);
    if (this.browser?.isConnected()) {
      if (!this.headed || this.context.pages().length) return;
      // Person closed the visible window but Chrome lingered: go back to headless with the tabs they had.
      this.#rewind();
      if (!this.launching) this.launching = this.#swap(false).finally(() => { this.launching = null; });
    } else if (!this.launching) this.launching = this.#start().finally(() => { this.launching = null; });
    await this.launching;
  }

  async page() {
    await this.ensure();
    if (!this._cur || this._cur.isClosed()) {
      const pages = this.context.pages();
      this._cur = pages[pages.length - 1] || await this.context.newPage();
    }
    await this.lifecycle.wake(this._cur);
    return this._cur;
  }

  pages() { return this.context ? this.context.pages() : []; }

  // Ask Chrome to quit, then wait for the process (not a fixed sleep), then for the profile lock to drop.
  async close() {
    await this.#endPerson();
    const b = this.browser;
    const pid = this.pid;
    this.closing = true;
    this.lifecycle.reset();
    clearTimeout(this.t.snap); clearTimeout(this.t.persist);
    if (b) {
      try {
        const cdp = await b.newBrowserCDPSession();
        await Promise.race([cdp.send('Browser.close'), sleep(3000)]);
      } catch {}
      for (let i = 0; i < 100 && b.isConnected(); i++) await sleep(20);
    }
    if (pid && !await waitExit(pid, 4000)) { killTree(pid); await waitExit(pid, 3000); }
    // Renderer and GPU children inherit the lock handle and can take seconds to die on a busy box; only sweep if they hang.
    if (!await waitUnlocked(8000)) await this.#freeProfile();
    this.browser = this.context = this._cur = null;
    this.headed = false;
    this.pid = null;
    this.closing = false;
    this.lost = false;
    try { fs.unlinkSync(CHROME_STATE); } catch {}
    try { fs.unlinkSync(PORT_FILE); } catch {}
  }

  // Swap headless <-> headed on the same profile, keeping open tabs.
  async #swap(headed) {
    const urlsNow = this.lifecycle.allUrls();
    const ps = this.pages();
    if (urlsNow.length) {
      const curUrl = this._cur && !this._cur.isClosed() ? this._cur.url() : '';
      this.tabs = urlsNow;
      this.cur = Math.max(0, urlsNow.indexOf(curUrl));
    } else if (ps.length) { this.tabs = ps.map((p) => p.url()); this.cur = Math.max(0, ps.indexOf(this._cur)); }
    const { tabs, cur } = this;
    await this.close();
    await this.launch(headed, tabs, cur);
  }

  async relaunch(headed) {
    if (this.launching) await this.launching.catch(() => {});
    this.launching = this.#swap(headed).finally(() => { this.launching = null; });
    await this.launching;
  }
}
