// Tests for Automatic Failure Bundles (src/bundle.js) and surf doctor (src/commands/doctor.js).
// Uses isolated temp SURF_HOME directories and never touches repo home/.
//
// Run: node test/bundle/run.js
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const CLI = path.join(ROOT, 'bin', 'surf.js');

const DIRECT_HOME = path.join(os.tmpdir(), `surf-bundle-direct-${process.pid}`);
const DAEMON_HOME = path.join(os.tmpdir(), `surf-bundle-daemon-${process.pid}`);
const STALE_HOME = path.join(os.tmpdir(), `surf-doctor-stale-${process.pid}`);

// Isolate SURF_HOME BEFORE importing src/* modules (src/paths.js reads SURF_HOME at import time).
process.env.SURF_HOME = DIRECT_HOME;
process.env.SURF_SESSION = '';
process.env.SURF_PROFILE = '';
process.env.SURF_OFFSCREEN = '1';

const { Session } = await import('../../src/browser.js');
const { hookPage } = await import('../../src/commands/shared.js');
const { writeBundle, listBundles, pruneBundles } = await import('../../src/bundle.js');
const { runDoctor } = await import('../../src/commands/doctor.js');

const DAEMON_ENV = {
  ...process.env,
  SURF_HOME: DAEMON_HOME,
  SURF_SESSION: '',
  SURF_PROFILE: '',
  SURF_AGENT: '',
  SURF_OFFSCREEN: '1',
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Local test server: logs a console error and triggers a 500 fetch request.
const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://127.0.0.1');
  if (u.pathname === '/api/fail-500') {
    res.writeHead(500, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'simulated server boom' }));
    return;
  }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(`<!doctype html>
<html>
  <head><title>Bundle Test Page</title></head>
  <body style="font-family:sans-serif;padding:24px">
    <h1>Bundle Test Page</h1>
    <button id="real-btn">Real Button</button>
    <div id="status">loading</div>
    <script>
      console.error('test-console-boom: something broke in client');
      fetch('/api/fail-500')
        .then((r) => { document.getElementById('status').textContent = 'fetch-' + r.status; })
        .catch(() => { document.getElementById('status').textContent = 'fetch-err'; });
    </script>
  </body>
</html>`);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const TEST_URL = `http://127.0.0.1:${server.address().port}/`;

function surf(argv, { json = true, env = DAEMON_ENV, timeout = 60000 } = {}) {
  const args = json ? [CLI, ...argv, '--json'] : [CLI, ...argv];
  return new Promise((resolve) => {
    execFile(process.execPath, args, { env, maxBuffer: 1 << 24, timeout }, (err, stdout, stderr) => {
      const code = err ? (typeof err.code === 'number' ? err.code : 1) : 0;
      if (!json) {
        resolve({ code, stdout, stderr });
        return;
      }
      let r;
      try { r = JSON.parse(stdout); }
      catch { r = { ok: false, error: `unparseable: ${stdout.slice(0, 200)} ${stderr.slice(0, 200)}` }; }
      if (Array.isArray(r)) {
        r = { ok: r.every((x) => x.ok), out: r.map((x) => x.out ?? x.error).join('\n'), error: r.find((x) => !x.ok)?.error };
      }
      resolve({ ...r, code, stdout, stderr });
    });
  });
}

function isValidJpeg(filePath) {
  if (!fs.existsSync(filePath)) return false;
  const buf = fs.readFileSync(filePath);
  return buf.length > 500 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
}

function readSSEOnce(st, urlPath) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      ...(st.pipe ? { socketPath: st.pipe, headers: { 'x-surf-token': st.token, host: '127.0.0.1' } } : { host: '127.0.0.1', port: st.port, headers: { 'x-surf-token': st.token } }),
      method: 'GET',
      path: urlPath,
      agent: false,
    }, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        data += chunk;
        if (data.includes('event: failure-bundle')) {
          req.destroy();
          resolve(data);
        }
      });
      setTimeout(() => { req.destroy(); resolve(data); }, 1000);
    });
    req.on('error', reject);
    req.end();
  });
}

let pass = 0;
let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    pass++;
    console.log(`  ok   ${name}`);
  } catch (e) {
    failed++;
    console.log(`  FAIL ${name}\n       ${String(e.message).split('\n').join('\n       ')}`);
  }
}

const eq = (a, b, msg = '') => { if (a !== b) throw new Error(`${msg} expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`); };
const has = (s, sub, msg = '') => { if (!String(s).includes(sub)) throw new Error(`${msg} expected ${JSON.stringify(String(s).slice(0, 300))} to include ${JSON.stringify(sub)}`); };
const assert = (cond, msg) => { if (!cond) throw new Error(msg); };

const session = new Session();

try {
  console.log(`DIRECT_HOME ${DIRECT_HOME}`);
  console.log(`DAEMON_HOME ${DAEMON_HOME}\n`);

  await test('writeBundle captures valid JPEG, summary.json (URL, error, console error, 500 fetch), and README.txt under 2.5s', async () => {
    await session.ensure();
    const page = await session.page();
    hookPage(page);
    await page.goto(TEST_URL, { waitUntil: 'load' });
    await page.waitForFunction(() => document.getElementById('status')?.textContent === 'fetch-500', null, { timeout: 5000 });
    await sleep(100);

    const t0 = Date.now();
    const bundleDir = await writeBundle(session, {
      cmd: 'click',
      args: ['#missing-btn'],
      error: 'no element matches "#missing-btn" after 0.5s.',
      home: DIRECT_HOME,
    });
    const elapsed = Date.now() - t0;

    assert(typeof bundleDir === 'string' && fs.existsSync(bundleDir), `expected bundle dir to exist, got ${bundleDir}`);
    assert(elapsed < 2500, `writeBundle exceeded 2.5s budget (${elapsed}ms)`);
    assert(path.dirname(bundleDir) === path.join(DIRECT_HOME, 'bundles'), `unexpected parent dir: ${bundleDir}`);
    assert(/^\d{8}-\d{6}-click-[0-9a-f]{4}$/.test(path.basename(bundleDir)), `unexpected bundle folder name: ${path.basename(bundleDir)}`);

    const shotPath = path.join(bundleDir, 'shot.jpg');
    assert(isValidJpeg(shotPath), 'shot.jpg missing or not a valid JPEG');

    const summaryPath = path.join(bundleDir, 'summary.json');
    assert(fs.existsSync(summaryPath), 'summary.json missing');
    const summary = JSON.parse(fs.readFileSync(summaryPath, 'utf8'));
    eq(summary.cmd, 'click', 'summary.cmd');
    eq(summary.args[0], '#missing-btn', 'summary.args[0]');
    has(summary.error, 'no element matches', 'summary.error');
    eq(summary.url, TEST_URL, 'summary.url');
    eq(summary.title, 'Bundle Test Page', 'summary.title');
    assert(Array.isArray(summary.consoleErrors) && summary.consoleErrors.some((e) => String(e.text).includes('test-console-boom')),
      `expected consoleErrors to contain test-console-boom, got ${JSON.stringify(summary.consoleErrors)}`);
    assert(Array.isArray(summary.networkFailures) && summary.networkFailures.some((n) => n.status === 500 && String(n.url).includes('/api/fail-500')),
      `expected networkFailures to contain 500 /api/fail-500, got ${JSON.stringify(summary.networkFailures)}`);

    const readmePath = path.join(bundleDir, 'README.txt');
    assert(fs.existsSync(readmePath), 'README.txt missing');
    const readme = fs.readFileSync(readmePath, 'utf8');
    const lineCount = readme.trim().split('\n').length;
    assert(lineCount <= 12, `README.txt should be compact (~10 lines), got ${lineCount}`);
    has(readme, TEST_URL, 'README URL');
    has(readme, 'no element matches', 'README error');
    has(readme, 'test-console-boom', 'README console error');
    has(readme, '500', 'README network failure');
    has(readme, 'shot.jpg', 'README screenshot path');
  });

  await test('writeBundle skips trivial non-browser errors and respects SURF_BUNDLES=0', async () => {
    eq(await writeBundle(session, { cmd: 'bogus', error: 'unknown command "bogus". Run "surf help".', home: DIRECT_HOME }), null, 'unknown command');
    eq(await writeBundle(session, { cmd: 'open', error: 'missing url', home: DIRECT_HOME }), null, 'missing url');
    eq(await writeBundle(session, { cmd: 'open', error: 'policy refused: domain blocked', home: DIRECT_HOME }), null, 'policy refused');
    eq(await writeBundle(session, { cmd: 'open', error: 'refused: example.com cooling down 10m (wall seen)', home: DIRECT_HOME }), null, 'cooldown refused');

    process.env.SURF_BUNDLES = '0';
    try {
      eq(await writeBundle(session, { cmd: 'click', args: ['#x'], error: 'no element matches "#x"', home: DIRECT_HOME }), null, 'SURF_BUNDLES=0');
    } finally {
      delete process.env.SURF_BUNDLES;
    }
  });

  await test('writeBundle auto-prunes oldest bundles past 30 and listBundles returns newest first', async () => {
    const bRoot = path.join(DIRECT_HOME, 'bundles');
    fs.mkdirSync(bRoot, { recursive: true });
    // Seed 34 older bundle directories with deterministic timestamps in the past.
    const baseMs = Date.now() - 120_000;
    for (let i = 0; i < 34; i++) {
      const name = `20260101-0000${String(i).padStart(2, '0')}-seed-${String(i).padStart(4, '0')}`;
      const dir = path.join(bRoot, name);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'summary.json'), JSON.stringify({
        ts: new Date(baseMs + i * 1000).toISOString(),
        cmd: 'seed',
        args: [],
        error: `seed error ${i}`,
      }));
    }

    const latest = await writeBundle(session, {
      cmd: 'click',
      args: ['#after-prune'],
      error: 'no element matches "#after-prune"',
      home: DIRECT_HOME,
    });
    assert(latest && fs.existsSync(latest), 'latest bundle written');

    const remaining = fs.readdirSync(bRoot, { withFileTypes: true }).filter((d) => d.isDirectory());
    eq(remaining.length, 30, 'bundle count pruned to 30');
    assert(!fs.existsSync(path.join(bRoot, '20260101-000000-seed-0000')), 'oldest seeded bundle pruned');
    assert(fs.existsSync(latest), 'newest bundle kept');

    const listed = listBundles(DIRECT_HOME, 5);
    eq(listed.length, 5, 'listBundles limit');
    eq(listed[0].path, latest, 'listBundles newest first');

    const extraPruned = pruneBundles(DIRECT_HOME, 10);
    eq(extraPruned, 20, 'pruneBundles(home, 10) removed 20');
    eq(listBundles(DIRECT_HOME, 50).length, 10, '10 bundles remain after explicit prune');
  });

  await session.close();

  await test('end-to-end daemon error attaches [bundle: <path>] and emits SSE failure-bundle', async () => {
    const opened = await surf(['open', TEST_URL]);
    assert(opened.ok, `open failed: ${opened.error}`);
    await surf(['wait', '--text', 'fetch-500']);

    const failRes = await surf(['click', '#does-not-exist', '--timeout', '500']);
    eq(failRes.ok, false, 'click #does-not-exist should fail');
    has(failRes.error, '[bundle:', 'daemon error includes [bundle: ...]');

    const m = failRes.error.match(/\[bundle:\s*([^\]]+)\]/);
    assert(m && m[1], `could not extract bundle path from: ${failRes.error}`);
    const bundleDir = m[1].trim();
    assert(fs.existsSync(bundleDir), `bundle dir does not exist on disk: ${bundleDir}`);
    assert(bundleDir.startsWith(path.join(DAEMON_HOME, 'bundles')), `bundle dir not under DAEMON_HOME/bundles: ${bundleDir}`);
    assert(isValidJpeg(path.join(bundleDir, 'shot.jpg')), 'daemon bundle shot.jpg invalid');

    const summary = JSON.parse(fs.readFileSync(path.join(bundleDir, 'summary.json'), 'utf8'));
    eq(summary.cmd, 'click', 'daemon bundle summary.cmd');
    eq(summary.url, TEST_URL, 'daemon bundle summary.url');
    assert(summary.consoleErrors.some((e) => String(e.text).includes('test-console-boom')), 'daemon bundle has console error');
    assert(summary.networkFailures.some((n) => n.status === 500), 'daemon bundle has 500 network failure');
    assert(fs.existsSync(path.join(bundleDir, 'README.txt')), 'daemon bundle README.txt exists');

    // Verify SSE event was recorded on /events?since=0
    const st = JSON.parse(fs.readFileSync(path.join(DAEMON_HOME, 'daemon.json'), 'utf8'));
    const sseDump = await readSSEOnce(st, '/events?since=0');
    has(sseDump, 'event: failure-bundle', 'SSE failure-bundle event emitted');
  });

  await test('surf doctor returns structured diagnostics and exit 0 (both JSON and text modes)', async () => {
    const jsonRes = await surf(['doctor'], { json: true });
    eq(jsonRes.code, 0, 'surf doctor --json exit 0');
    eq(jsonRes.ok, true, `surf doctor --json ok (err: ${jsonRes.error})`);
    const d = jsonRes.out;
    assert(d && typeof d === 'object', 'doctor --json returns structured object');
    eq(d.daemon.running, true, 'doctor daemon.running');
    assert(d.daemon.pipeHealthy || d.daemon.tcpHealthy, 'doctor daemon transport healthy');
    eq(d.chrome.found, true, 'doctor chrome.found');
    assert(d.disk.bundleCount >= 1, `doctor disk.bundleCount >= 1, got ${d.disk.bundleCount}`);
    assert(Array.isArray(d.recentBundles) && d.recentBundles.length >= 1, 'doctor recentBundles populated');
    assert(Array.isArray(d.checks) && d.checks.length >= 5, 'doctor checks list populated');
    eq(path.resolve(d.env.surfHome), path.resolve(DAEMON_HOME), 'doctor env.surfHome');

    const textRes = await surf(['doctor'], { json: false });
    eq(textRes.code, 0, 'surf doctor text exit 0');
    has(textRes.stdout, 'daemon running', 'doctor text mentions daemon running');
    has(textRes.stdout, 'Chrome', 'doctor text mentions Chrome');
    has(textRes.stdout, 'SURF_HOME', 'doctor text mentions SURF_HOME');
    has(textRes.stdout, 'recent failure bundles', 'doctor text mentions recent failure bundles');
  });

  await test('runDoctor detects and fixes stale daemon.json', async () => {
    fs.mkdirSync(STALE_HOME, { recursive: true });
    const staleState = path.join(STALE_HOME, 'daemon.json');
    fs.writeFileSync(staleState, JSON.stringify({ pid: 999999, port: 12345, token: 'dead' }));

    const before = await runDoctor(null, { home: STALE_HOME, fix: false });
    eq(before.daemon.stale, true, 'detects stale daemon.json');
    assert(before.checks.some((c) => c.id === 'daemon' && c.status === 'warn' && c.fix), 'reports warn + fix for stale daemon.json');

    const after = await runDoctor(null, { home: STALE_HOME, fix: true });
    assert(!fs.existsSync(staleState), 'fix=true removes stale daemon.json');
    assert(after.checks.some((c) => c.id === 'daemon' && c.status === 'ok'), 'reports ok after fix');
  });
} finally {
  try { await session.close(); } catch {}
  await surf(['stop', '--force']).catch(() => {});
  server.close();
  for (const dir of [DIRECT_HOME, DAEMON_HOME, STALE_HOME]) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
  console.log(`\n${pass} passed, ${failed} failed`);
  process.exitCode = failed ? 1 : 0;
}
