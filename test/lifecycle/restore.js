// Tab restore tests: restarts must not multiply tabs, and Chrome's own session restore must not
// double what surf restores (that doubling, plus tabs that never answer CDP, once left a profile with
// 33 saved tabs unable to start: "connectOverCDP: Timeout 15000ms exceeded").
// Uses a synthetic profile under the temp dir. No real logins, never touches home/.
// Run: node test/lifecycle/restore.js
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { pathToFileURL, fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const HOME = path.join(os.tmpdir(), 'surf-restore-test');
fs.rmSync(HOME, { recursive: true, force: true });
fs.mkdirSync(HOME, { recursive: true });
// paths.js reads these at import time.
process.env.SURF_HOME = HOME;
process.env.SURF_SESSION = '';
process.env.SURF_OFFSCREEN = '1';
// Same effect as a profile that syncs in "Continue where you left off": Chrome reopens its last session itself.
process.env.SURF_CHROME_ARGS = '--restore-last-session';

const { Session, cleanTabs } = await import(pathToFileURL(path.join(ROOT, 'src', 'browser.js')).href);
const { CHROME_STATE, PROFILE } = await import(pathToFileURL(path.join(ROOT, 'src', 'paths.js')).href);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
function ok(cond, name, extra = '') {
  if (!cond) failed++;
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? '  ' + extra : ''}`);
}
const killTree = (pid) => {
  try {
    if (process.platform === 'win32') execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
    else process.kill(-pid, 'SIGKILL');
  } catch {}
};
const urlsOf = (s) => s.pages().map((p) => p.url());
const count = (a) => a.reduce((m, u) => ((m[u] = (m[u] || 0) + 1), m), {});

const srv = http.createServer((q, r) => { r.setHeader('content-type', 'text/html'); r.end(`<title>${q.url}</title><h1>${q.url}</h1>`); });
await new Promise((r) => srv.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${srv.address().port}`;
const A = `${base}/a`, B = `${base}/b`, C = `${base}/c`;

// ---- cleanTabs, no browser needed ------------------------------------------
{
  const dirty = [A, 'about:blank', A, 'chrome://newtab/', B, A, 'chrome-extension://abc/page.html', B, 'about:blank', C];
  let r = cleanTabs(dirty, 9);
  ok(JSON.stringify(r.urls) === JSON.stringify([A, B, C]), 'cleanTabs drops blanks, chrome:// and duplicates', JSON.stringify(r.urls));
  ok(r.cur === 2, 'cleanTabs keeps the current tab', `cur=${r.cur}`);
  r = cleanTabs(dirty, 3); // pointed at a chrome:// tab: fall back to the newest tab
  ok(r.cur === r.urls.length - 1, 'cleanTabs picks the newest tab when the current one is not restorable', `cur=${r.cur}`);
  const many = Array.from({ length: 40 }, (_, i) => `${base}/p${i}`);
  r = cleanTabs(many, 3, 10);
  ok(r.urls.length === 10 && r.urls.includes(many[3]) && r.urls[r.cur] === many[3], 'cleanTabs caps the list and keeps the current tab', `n=${r.urls.length}`);
  r = cleanTabs(many, 39, 10);
  ok(r.urls.length === 10 && r.urls.at(-1) === many[39] && r.cur === 9, 'cleanTabs keeps the newest tabs under the cap');
  ok(cleanTabs([], 0).urls.length === 0 && cleanTabs(['about:blank'], 0).urls.length === 0, 'cleanTabs handles empty and blank-only lists');
}

// ---- a profile whose tabs piled up ------------------------------------------
// 35 tabs: 20x A, 8x B, 2x C, 5 blank. Chrome saves them in its session files; we kill it so they stay "open".
const piled = [];
for (let i = 0; i < 20; i++) piled.push(A);
for (let i = 0; i < 8; i++) piled.push(B);
for (let i = 0; i < 2; i++) piled.push(C);
for (let i = 0; i < 5; i++) piled.push('about:blank');

let s = new Session();
await s.ensure();
{
  const pages = [s.pages()[0]];
  while (pages.length < piled.length) pages.push(await s.context.newPage());
  await Promise.all(pages.map((p, i) => (piled[i] === 'about:blank' ? Promise.resolve() : p.goto(piled[i], { waitUntil: 'domcontentloaded' }).catch(() => {}))));
  await sleep(4000); // Chrome writes its session file every few seconds
  const saved = JSON.parse(fs.readFileSync(CHROME_STATE, 'utf8'));
  ok(saved.tabs.length >= 33, 'setup: chrome.json holds the piled-up tab list', `${saved.tabs.length} tabs`);
  killTree(s.pid); // crash: no clean close, so Chrome keeps its session for the next start
  await sleep(1500);
}

// Each round is a daemon that died with Chrome: new Session, state from chrome.json.
let counts = [];
for (let round = 1; round <= 3; round++) {
  s = new Session();
  const t0 = Date.now();
  let err;
  try { await s.ensure(); } catch (e) { err = e; }
  const urls = urlsOf(s);
  const c = count(urls);
  counts.push(urls.length);
  ok(!err, `restart ${round}: Chrome starts and attaches`, err ? err.message.split('\n')[0] : `${Date.now() - t0}ms`);
  ok(urls.length === 3 && c[A] === 1 && c[B] === 1 && c[C] === 1, `restart ${round}: tabs deduped to A, B, C, once each`, JSON.stringify(c));
  ok(!urls.some((u) => u === 'about:blank'), `restart ${round}: no blank tabs left behind`);
  await sleep(1200); // let the debounced persist run
  killTree(s.pid);
  await sleep(1500);
}
ok(new Set(counts).size === 1, 'tab count is the same across restarts', counts.join(', '));

// ---- Chrome's session files are gone before launch, whatever restore mode the profile has ------------
{
  const dir = path.join(PROFILE, 'Default', 'Sessions');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'Session_13400000000000000'), 'x');
  fs.writeFileSync(path.join(dir, 'Tabs_13400000000000000'), 'x');
  s = new Session();
  await s.ensure();
  const left = fs.readdirSync(dir).filter((n) => /^(Session|Tabs)_13400000000000000$/.test(n));
  ok(left.length === 0, 'stale Chrome session files are removed at launch', left.join(','));
  killTree(s.pid);
  await sleep(1500);
}

// ---- logins: a session cookie (no expiry) survives a graceful close and restart ----------------------
{
  s = new Session();
  await s.ensure();
  await s.context.addCookies([{ name: 'sid', value: 'abc123', url: base }]);
  await s.close();
  s = new Session();
  await s.ensure();
  const got = (await s.context.cookies(base)).find((c) => c.name === 'sid');
  ok(got?.value === 'abc123', 'session cookie survives close and restart', got ? '' : 'cookie gone');
  await s.close();
}

srv.close();
fs.rmSync(HOME, { recursive: true, force: true });
console.log(failed ? `\n${failed} FAILED` : '\nall passed');
process.exit(failed ? 1 : 0);
