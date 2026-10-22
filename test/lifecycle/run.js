// Lifecycle tests: daemon + Chrome start, reattach, crash recovery, headed/headless swap, idle, security.
// Uses its own SURF_HOMEs under the temp dir and never touches ~/.surf or the user's Chrome.
// Run: node test/lifecycle/run.js          (a visible Chrome window flashes during the show/hide step)
//
// Chrome flags measured for startup (Chrome 155, Windows, 5 runs each, medians of time-to-DevToolsActivePort,
// noisy on a busy machine): baseline ~275ms; --disable-component-update, --disable-features=Translate,
// OptimizationHints,MediaRouter, --no-service-autorun, --disable-breakpad, --no-pings, --metrics-recording-only
// ~266ms; adding --disable-background-networking ~310ms; --disable-gpu ~320ms; --in-process-gpu ~281ms.
// None beats noise, so none are shipped. The wins are overlapping the Playwright import with Chrome boot,
// not importing Playwright when the old debug port is dead, and starting Chrome at daemon boot.
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SURF = path.join(ROOT, 'bin', 'surf.js');
const BASE = path.join(os.tmpdir(), 'surf-life-test');
const homes = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const read = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };
const median = (a) => [...a].sort((x, y) => x - y)[a.length >> 1];

let failed = 0;
const times = {};
function ok(cond, name, extra = '') {
  if (!cond) failed++;
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? '  ' + extra : ''}`);
}

function mkHome(name) {
  const h = path.join(BASE, name);
  fs.rmSync(h, { recursive: true, force: true });
  homes.push(h);
  return h;
}

function surf(home, args, env = {}) {
  return new Promise((resolve) => {
    const t0 = performance.now();
    const p = spawn(process.execPath, [SURF, ...args], { env: { ...process.env, SURF_HOME: home, SURF_SESSION: '', SURF_TEST_HOOKS: '1', SURF_OFFSCREEN: '1', ...env }, windowsHide: true });
    let out = '', err = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (err += d));
    p.on('close', (code) => resolve({ code, out: out.trim(), err: err.trim(), ms: Math.round(performance.now() - t0) }));
  });
}

const st = (home) => read(path.join(home, 'daemon.json'));
const cs = (home) => read(path.join(home, 'chrome.json'));
const log = (home) => { try { return fs.readFileSync(path.join(home, 'daemon.log'), 'utf8'); } catch { return ''; } };
const kill = (pid, tree = true) => { try { execFileSync('taskkill', ['/PID', String(pid), ...(tree ? ['/T'] : []), '/F'], { stdio: 'ignore' }); } catch {} };

// pids of any chrome.exe or node daemon whose command line mentions this home (for cleanup and leak checks)
function procsFor(home) {
  try {
    const h = home.replace(/'/g, "''");
    const out = execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command',
      `Get-CimInstance Win32_Process -Filter "Name='chrome.exe'" | Where-Object { $_.CommandLine -and $_.CommandLine.Contains('${h}') } | ForEach-Object { $_.ProcessId }`],
    { encoding: 'utf8', windowsHide: true });
    return out.split(/\s+/).filter(Boolean).map(Number);
  } catch { return []; }
}

async function cleanup() {
  for (const h of homes) {
    const d = st(h);
    if (d?.pid) kill(d.pid);
    for (const pid of procsFor(h)) kill(pid);
  }
}

async function until(fn, ms = 10000) {
  for (let t = Date.now(); Date.now() - t < ms;) { if (await fn()) return true; await sleep(100); }
  return false;
}

function rawRequest(port, headers, p = '/health') {
  return new Promise((resolve) => {
    const r = http.request({ host: '127.0.0.1', port, path: p, method: 'GET', headers }, (res) => { res.resume(); resolve(res.statusCode); });
    r.on('error', () => resolve(0));
    r.end();
  });
}

async function main() {
  fs.mkdirSync(BASE, { recursive: true });
  const H = mkHome('main');
  let r;

  // 1. cold start ------------------------------------------------------------
  r = await surf(H, ['open', 'about:blank']);
  times.cold = r.ms;
  ok(r.code === 0 && /about:blank/.test(r.out), 'cold start: open about:blank', `${r.ms}ms`);
  const d0 = st(H);
  ok(d0 && alive(d0.pid), 'daemon.json written and daemon alive');
  ok(cs(H) && alive(cs(H).pid), 'chrome.json written and Chrome alive');

  r = await surf(H, ['eval', 'JSON.stringify({ua:navigator.userAgent,wd:navigator.webdriver,w:innerWidth,h:innerHeight,sw:screen.width})']);
  const m = JSON.parse(r.out);
  ok(m.w === 1280 && m.h === 800, 'headless viewport is exactly 1280x800', `${m.w}x${m.h}`);
  ok(!/Headless/.test(m.ua) && m.wd === false, 'no HeadlessChrome in UA, navigator.webdriver false', `webdriver=${m.wd}`);
  await surf(H, ['open', 'https://example.com']);
  r = await surf(H, ['eval', 'JSON.stringify(navigator.userAgentData.brands.map(b=>b.brand))']);
  ok(!/Headless/.test(r.out), 'userAgentData brands clean', r.out);
  r = await surf(H, ['screenshot', path.join(BASE, 'vp.png')]);
  const png = fs.readFileSync(path.join(BASE, 'vp.png'));
  ok(png.readUInt32BE(16) === 1280 && png.readUInt32BE(20) === 800, 'viewport screenshot is 1280x800', `${png.readUInt32BE(16)}x${png.readUInt32BE(20)}`);

  // 2. warm latency ----------------------------------------------------------
  const warm = [];
  for (let i = 0; i < 10; i++) warm.push((await surf(H, ['url'])).ms);
  times.warm = median(warm);
  ok(warm.every((x) => x < 2000), 'warm commands answer', `median ${times.warm}ms, min ${Math.min(...warm)}ms (mostly Node client startup)`);

  // 3. security --------------------------------------------------------------
  const { port, token } = st(H);
  ok(await rawRequest(port, { 'x-surf-token': token }) === 200, 'good token + Host accepted');
  ok(await rawRequest(port, {}) === 403, 'missing token rejected');
  ok(await rawRequest(port, { 'x-surf-token': 'x'.repeat(token.length) }) === 403, 'wrong token rejected');
  ok(await rawRequest(port, { 'x-surf-token': token, origin: 'https://evil.example' }) === 403, 'request with Origin header rejected');
  ok(await rawRequest(port, { 'x-surf-token': token, host: 'evil.example' }) === 403, 'foreign Host header rejected (DNS rebinding)');
  ok(await rawRequest(port, { 'x-surf-token': token, host: `localhost:${port}` }) === 200, 'localhost Host accepted');
  if (process.platform !== 'win32') ok((fs.statSync(path.join(H, 'daemon.json')).mode & 0o077) === 0, 'daemon.json is 0600');

  // 4. stop / start ----------------------------------------------------------
  const chromePid = cs(H).pid;
  r = await surf(H, ['stop']);
  times.stop = r.ms;
  ok(r.code === 0 && /stopped/.test(r.out), 'stop', `${r.ms}ms`);
  ok(!st(H) && !fs.existsSync(path.join(H, 'daemon.lock')), 'stop removed daemon.json and lock');
  ok(!alive(chromePid), 'stop ended Chrome before replying');
  ok(await until(() => !alive(d0.pid), 2000), 'daemon process exits right after replying');
  r = await surf(H, ['open', 'about:blank']);
  times.restart = r.ms;
  ok(r.code === 0, 'start again after stop', `${r.ms}ms`);
  ok(st(H).pid !== d0.pid, 'new daemon pid after restart');
  await surf(H, ['stop']);

  // 5. two cold clients at once -> one daemon --------------------------------
  const H2 = mkHome('race');
  const both = await Promise.all([surf(H2, ['open', 'about:blank']), surf(H2, ['open', 'about:blank'])]);
  ok(both.every((x) => x.code === 0), 'two concurrent cold clients both succeed', both.map((x) => x.ms + 'ms').join(' / '));
  ok((log(H2).match(/surf daemon \d+ on/g) || []).length === 1, 'exactly one daemon started');
  ok(fs.readFileSync(path.join(H2, 'daemon.lock'), 'utf8') === String(st(H2).pid), 'lock holds the live daemon pid');
  await surf(H2, ['stop']);

  // stale lock from a dead pid does not block
  const H3 = mkHome('stale');
  fs.mkdirSync(H3, { recursive: true });
  fs.writeFileSync(path.join(H3, 'daemon.lock'), '999999');
  r = await surf(H3, ['open', 'about:blank']);
  ok(r.code === 0, 'stale lock (dead pid) is replaced');
  await surf(H3, ['stop']);

  // 6. kill the daemon, Chrome survives, new daemon reattaches ---------------
  await surf(H, ['open', 'https://example.com']);
  await surf(H, ['tab', 'new', 'https://example.org']);
  await sleep(700); // let the tab list persist
  const c1 = cs(H).pid, dpid = st(H).pid;
  kill(dpid, false); // the daemon alone, like a crash
  await until(() => !alive(dpid), 5000);
  fs.rmSync(path.join(H, 'daemon.json'), { force: true });
  ok(alive(c1), 'Chrome survives daemon kill');
  r = await surf(H, ['tabs']);
  times.reattach = r.ms;
  ok(r.code === 0 && /example\.com/.test(r.out) && /example\.org/.test(r.out), 'new daemon reattaches with both tabs', `${r.ms}ms`);
  ok(cs(H).pid === c1 && alive(c1), 'same Chrome process after reattach');
  ok(/reattached to Chrome/.test(log(H)), 'reattach logged');

  // 7. wedged Chrome: debug port unreachable but profile locked -> kill only that Chrome
  const c2 = cs(H).pid, d2 = st(H).pid;
  kill(d2, false);
  await until(() => !alive(d2), 5000);
  fs.rmSync(path.join(H, 'daemon.json'), { force: true });
  fs.writeFileSync(path.join(H, 'profile', 'DevToolsActivePort'), '1\n/devtools/browser/none\n');
  fs.writeFileSync(path.join(H, 'chrome.json'), JSON.stringify({ ...cs(H), port: 1 })); // the port lives here since the fixed-port switch
  r = await surf(H, ['url']);
  times.wedged = r.ms;
  ok(r.code === 0, 'wedged Chrome: killed and relaunched', `${r.ms}ms`);
  ok(!alive(c2) && cs(H).pid !== c2, 'old profile Chrome is gone, new one running');
  ok(/example\.org|example\.com/.test(r.out), 'wedged Chrome: tabs restored from chrome.json', r.out);

  // 8. kill Chrome mid-session -> next command relaunches and restores tabs ---
  await surf(H, ['open', 'https://example.com']);
  await surf(H, ['tab', 'new', 'https://example.org']);
  await sleep(700); // let the tab list persist
  const c3 = cs(H).pid;
  kill(c3);
  await until(() => !alive(c3), 5000);
  r = await surf(H, ['tabs', '--json']);
  times.recover = r.ms;
  const rr = JSON.parse(r.out);
  ok(rr.ok && /example\.com/.test(rr.out) && /example\.org/.test(rr.out), 'Chrome killed: next command relaunches and restores tabs', `${r.ms}ms`);
  ok(cs(H).pid !== c3, 'new Chrome pid', JSON.stringify([c3, cs(H)]));
  ok(!!rr.notice || /relaunched headless/.test(log(H)), 'recovery reported', rr.notice || 'daemon.log');

  // 9. kill daemon AND Chrome together -> tabs restored from chrome.json -------
  await sleep(700);
  const c4 = cs(H).pid, d4 = st(H).pid;
  kill(d4, false); kill(c4);
  await until(() => !alive(c4) && !alive(d4), 5000);
  fs.rmSync(path.join(H, 'daemon.json'), { force: true });
  r = await surf(H, ['tabs']);
  ok(r.code === 0 && /example\.com/.test(r.out) && /example\.org/.test(r.out), 'daemon and Chrome both killed: tabs restored from disk', `${r.ms}ms`);

  // 10. CDP-attached visible window (what handoff uses) and back, tabs kept ----
  r = await surf(H, ['_headed']);
  times.show = r.ms;
  ok(r.code === 0, 'headed (CDP) window opens', `${r.ms}ms`);
  r = await surf(H, ['status']);
  ok(/browser: visible/.test(r.out), 'status says visible');
  r = await surf(H, ['tabs']);
  ok(/example\.com/.test(r.out) && /example\.org/.test(r.out), 'tabs kept across show');
  r = await surf(H, ['eval', 'JSON.stringify({wd:navigator.webdriver,gap:outerHeight-innerHeight,ua:navigator.userAgent})']);
  const hd = JSON.parse(r.out);
  ok(hd.wd === false && !/Headless/.test(hd.ua), 'headed: webdriver false, real UA');
  ok(hd.gap > 40 && hd.gap < 125, 'headed: no automation/unsupported-flag infobar (toolbar only)', `outer-inner height ${hd.gap}px`);
  const prefs = (() => { try { return fs.readFileSync(path.join(H, 'profile', 'Default', 'Preferences'), 'utf8'); } catch { return ''; } })();
  ok(!/"credentials_enable_service":false/.test(prefs) && !/"password_manager_enabled":false/.test(prefs), 'password manager not disabled in profile');

  r = await surf(H, ['_headless']);
  times.hide = r.ms;
  ok(r.code === 0, 'back to headless', `${r.ms}ms`);
  r = await surf(H, ['status']);
  ok(/browser: headless/.test(r.out), 'status says headless');
  r = await surf(H, ['tabs']);
  ok(/example\.com/.test(r.out) && /example\.org/.test(r.out), 'tabs kept across hide');
  r = await surf(H, ['eval', 'JSON.stringify([innerWidth,innerHeight])']);
  ok(r.out === '[1280,800]', 'viewport still 1280x800 after hide', r.out);

  // 11. person closes the visible window -> next command is headless again ----
  await surf(H, ['_headed']);
  const { chromium } = await import('playwright-core');
  const port2 = cs(H).port;
  const b = await chromium.connectOverCDP(`http://127.0.0.1:${port2}`);
  for (const p of b.contexts()[0].pages()) await p.close().catch(() => {}); // what the X button does
  await b.close().catch(() => {});
  await sleep(1200);
  r = await surf(H, ['status']);
  ok(/browser: not started|browser: headless/.test(r.out), 'after window closed: not visible any more', r.out.split('\n')[0]);
  r = await surf(H, ['tabs']);
  ok(r.code === 0 && /example\.com/.test(r.out) && /example\.org/.test(r.out), 'closed window: next command relaunches headless with the same tabs', r.out.replace(/\n/g, ' | '));
  r = await surf(H, ['status']);
  ok(/browser: headless/.test(r.out), 'back to headless');

  // 11b. person mode: plain Chrome, no debug port, nothing attached ------------
  const PM = 'the browser is open for you to use (surf show). Close the window or run "surf hide" when done.';
  const H5 = mkHome('person');
  const PE = { SURF_TEST_HOOKS: '1' };
  await surf(H5, ['open', 'https://example.com'], PE);
  await surf(H5, ['tab', 'new', 'https://example.org'], PE);
  await sleep(700);
  const headlessPid = cs(H5).pid;
  await surf(H5, ['_headed'], PE); // start from the CDP-attached window: person mode must replace it too
  r = await surf(H5, ['_person', 'https://accounts.google.com'], PE);
  times.person = r.ms;
  ok(r.code === 0 && r.out === 'person', 'open for person', `${r.ms}ms`);
  const pp = cs(H5);
  ok(pp.person === true && alive(pp.pid), 'chrome.json marks person mode, process alive');
  ok(!alive(headlessPid), 'CDP-controlled Chrome closed before the plain one opened');
  ok(!fs.existsSync(path.join(H5, 'profile', 'DevToolsActivePort')), 'no DevToolsActivePort in person mode');
  const cmdline = (() => {
    try { return execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', `(Get-CimInstance Win32_Process -Filter 'ProcessId=${pp.pid}').CommandLine`], { encoding: 'utf8', windowsHide: true }); } catch { return ''; }
  })();
  ok(cmdline.includes('--user-data-dir=') && !/remote-debugging|enable-automation|disable-blink-features|headless/.test(cmdline), 'person Chrome command line has no debug port or automation flags');
  ok(/accounts\.google\.com/.test(cmdline) && /example\.com/.test(cmdline) && /example\.org/.test(cmdline), 'person Chrome opened the saved tabs plus the requested URL');
  const title = (() => {
    try { return execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', `(Get-Process -Id ${pp.pid}).MainWindowTitle`], { encoding: 'utf8', windowsHide: true }).trim(); } catch { return ''; }
  })();
  ok(/Google Chrome$/.test(title), 'person Chrome has a real window', title);
  for (const c of [['url'], ['open', 'https://example.com'], ['snap'], ['tabs']]) {
    r = await surf(H5, c, PE);
    ok(r.code === 1 && r.err.includes(PM), `person mode: "${c[0]}" fails fast with the explanation`, `${r.ms}ms`);
  }
  r = await surf(H5, ['status'], PE);
  ok(r.code === 0 && /browser: open for the person \(no automation\)/.test(r.out), 'person mode: status says open for the person');
  r = await surf(H5, ['show'], PE);
  ok(r.code === 0 && /already visible/.test(r.out), 'show while in person mode is a no-op');

  r = await surf(H5, ['hide'], PE);
  times.personClose = r.ms;
  ok(r.code === 0 && r.out === 'headless', 'hide in person mode closes the plain Chrome and returns to headless', `${r.ms}ms`);
  ok(!alive(pp.pid), 'plain Chrome exited');
  r = await surf(H5, ['tabs'], PE);
  ok(r.code === 0 && /example\.com/.test(r.out) && /example\.org/.test(r.out), 'tabs restored after closePerson');
  ok(cs(H5).person !== true && alive(cs(H5).pid), 'headless Chrome running again');

  // person closes the window by hand
  r = await surf(H5, ['show'], PE);
  ok(r.code === 0 && /visible window/.test(r.out), 'show opens person mode', `${r.ms}ms`);
  const pp2 = cs(H5);
  kill(pp2.pid, false); // WM_CLOSE would also do; force is the cheap stand-in for "Chrome is gone"
  await until(() => !alive(pp2.pid), 5000);
  r = await surf(H5, ['tabs', '--json'], PE);
  ok(r.code === 0 && /example\.com/.test(r.out) && /example\.org/.test(r.out), 'person closed the window: next command relaunches headless with the tabs', `${r.ms}ms`);
  r = await surf(H5, ['status'], PE);
  ok(/browser: headless/.test(r.out), 'back to headless after the window closed');

  // stop while a person has the window open closes it gracefully
  await surf(H5, ['show'], PE);
  const pp3 = cs(H5).pid;
  r = await surf(H5, ['stop'], PE);
  ok(r.code === 0 && !alive(pp3) && !st(H5), 'stop ends person Chrome and the daemon', `code=${r.code} chromeAlive=${alive(pp3)} state=${!!st(H5)} ${r.ms}ms ${r.err}`);
  await sleep(1000);
  ok(!fs.existsSync(path.join(H5, 'profile', 'lockfile')), 'profile lock released after person mode');

  // 12. idle shutdown --------------------------------------------------------
  await surf(H, ['stop']);
  const H4 = mkHome('idle');
  await surf(H4, ['open', 'about:blank'], { SURF_IDLE_MINUTES: '0.03' });
  const idleChrome = cs(H4).pid, idleDaemon = st(H4).pid;
  const gone = await until(() => !st(H4) && !alive(idleDaemon) && !alive(idleChrome), 8000);
  ok(gone, 'idle shutdown closes Chrome, exits daemon, removes daemon.json');
  r = await surf(H4, ['url'], { SURF_IDLE_MINUTES: '0' });
  ok(r.code === 0, 'client restarts a daemon that idled out');
  await surf(H4, ['stop']);

  // 13. no leaks ---------------------------------------------------------------
  let left = [];
  await until(() => (left = homes.flatMap((h) => procsFor(h))).length === 0, 10000); // children take a moment to exit on a busy machine
  ok(left.length === 0, 'no leftover Chrome or daemon processes', left.join(','));

  console.log('\ntimings (ms):', JSON.stringify(times));
}

try { await main(); } catch (e) { failed++; console.log('FAIL  test crashed:', e.stack); }
await cleanup();
console.log(failed ? `\n${failed} FAILED` : '\nall passed');
process.exit(failed ? 1 : 0);
