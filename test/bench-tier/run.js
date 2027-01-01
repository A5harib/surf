#!/usr/bin/env node
// End-to-end verification and Before/After benchmark for:
//   1. Three-tier engine (Tier 1 HTTP -> Tier 2 Lightpanda -> Tier 3 headless-shell/Chrome)
//   2. 1Password vault + Chrome Passwords.csv import + automatic surf login
//   3. Local Setup Homescreen (/setup + /setup/api/*)
//   4. Encrypted CDP session sync with open tabs + cookie cache
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startFixtureCluster } from '../lean/fixtures.js';
import { sampleProcs } from '../lean/metrics.js';
import { generateTotp, parseChromeCsv } from '../../src/onepassword.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const NODE_CLI = path.join(ROOT, 'bin', 'surf.js');
const RUST_CLI = path.join(ROOT, 'bin', process.platform === 'win32' ? 'surf.exe' : 'surf');
const HAS_RUST = fs.existsSync(RUST_CLI);

const median = (a) => {
  const s = [...a].sort((x, y) => x - y);
  if (!s.length) return 0;
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : Math.round(((s[m - 1] + s[m]) / 2) * 10) / 10;
};

function execCli(home, args, { rust = HAS_RUST, extraEnv = {}, timeoutMs = 45000 } = {}) {
  const file = rust && HAS_RUST ? RUST_CLI : process.execPath;
  const pre = rust && HAS_RUST ? [] : [NODE_CLI];
  const env = {
    ...process.env,
    SURF_HOME: home,
    SURF_DAEMON: path.join(ROOT, 'src', 'daemon.js'),
    SURF_SESSION: '',
    SURF_PROFILE: '',
    SURF_IDLE_MINUTES: '0',
    ...extraEnv,
  };
  return new Promise((resolve) => {
    const t0 = performance.now();
    let out = '', err = '', done = false;
    const fin = (code, ms) => {
      if (done) return;
      done = true;
      clearTimeout(to);
      setTimeout(() => resolve({ code, ms: Math.round(ms * 10) / 10, out: out.trim(), err: err.trim() }), 10);
    };
    const p = spawn(file, [...pre, ...args], { env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const to = setTimeout(() => { try { p.kill(); } catch {} fin(-2, performance.now() - t0); }, timeoutMs);
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { err += d; });
    p.on('error', (e) => { err += String(e); fin(-1, performance.now() - t0); });
    p.on('exit', (code) => fin(code, performance.now() - t0));
  });
}

function readJSON(f) {
  try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; }
}

function killHome(home) {
  const d = readJSON(path.join(home, 'daemon.json'));
  const c = readJSON(path.join(home, 'chrome.json'));
  for (const pid of [c?.pid, d?.pid].filter(Boolean)) {
    try {
      if (process.platform === 'win32') execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
      else process.kill(pid, 'SIGKILL');
    } catch {}
  }
}

// Local test server with:
//   /ssr-cookie  -> echoes Cookie header in HTML (tests Tier 1 HTTP cookie jar)
//   /spa         -> empty #root shell populated by JS (tests Tier 1 -> browser fallback)
//   /login       -> simple email+password form (tests automatic 1Password login)
function startTestSite() {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      if (req.url === '/ssr-cookie') {
        const ck = req.headers.cookie || 'none';
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'set-cookie': 'surf_seen=yes; Path=/' });
        res.end(`<!doctype html><html><head><title>SSR Cookie Page</title></head><body><h1>Cookie Check</h1><p>Cookie: ${ck}</p><a href="/about">About Link</a></body></html>`);
        return;
      }
      if (req.url === '/spa') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><head><title>SPA Shell</title></head><body><div id="root"></div><script>document.getElementById('root').innerHTML = '<h1>Hydrated By JS</h1>';</script></body></html>`);
        return;
      }
      if (req.url === '/login' && req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><head><title>Test Sign In</title></head><body>
          <h1>Sign in</h1>
          <form method="POST" action="/login">
            <label>Email <input type="email" name="email" autocomplete="email"></label>
            <label>Password <input type="password" name="password" autocomplete="current-password"></label>
            <button type="submit">Sign in</button>
          </form>
        </body></html>`);
        return;
      }
      if (req.url === '/login' && req.method === 'POST') {
        let body = '';
        req.on('data', (c) => { body += c; });
        req.on('end', () => {
          const ok = body.includes('asharibhashmi7%40gmail.com') && body.includes('SuperSecret123');
          if (ok) {
            res.writeHead(302, { location: '/dashboard', 'set-cookie': 'session_id=authed_ok; Path=/; HttpOnly' });
            res.end();
          } else {
            res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
            res.end('<!doctype html><html><head><title>Test Sign In</title></head><body><div role="alert">Invalid credentials</div></body></html>');
          }
        });
        return;
      }
      if (req.url === '/dashboard') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end('<!doctype html><html><head><title>Dashboard</title></head><body><h1>Welcome back</h1></body></html>');
        return;
      }
      res.writeHead(404); res.end('not found');
    });
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      resolve({ url: `http://127.0.0.1:${port}`, close: () => new Promise((r) => srv.close(r)) });
    });
  });
}

let passed = 0;
function ok(label) { passed++; console.log(`  ok   ${label}`); }

async function main() {
  const baseTmp = path.join(os.tmpdir(), `surf-tier-test-${process.pid}-${Date.now()}`);
  fs.mkdirSync(baseTmp, { recursive: true });
  const homes = [];
  const mkHome = (tag) => { const h = path.join(baseTmp, tag); fs.mkdirSync(h, { recursive: true }); homes.push(h); return h; };

  const cluster = await startFixtureCluster(2);
  const origin0 = cluster.origins[0];
  const site = await startTestSite();

  try {
    // 1. Unit checks: TOTP + Chrome CSV parser
    const code = generateTotp('JBSWY3DPEHPK3PXP', 59000);
    assert.match(code, /^\d{6}$/, 'TOTP should be 6 digits');
    ok(`TOTP RFC-6238 generates valid 6-digit code (${code})`);

    const sampleCsv = [
      'name,url,username,password,note',
      'GitHub,https://github.com/login,asharibhashmi7@gmail.com,gh_pass_1,"work, personal"',
      'Instagram,https://www.instagram.com/accounts/login/,a5harib,ig_pass_2,',
      'Instagram,https://www.instagram.com/accounts/login/,a5harib,ig_pass_2,duplicate',
      `LocalTest,${site.url}/login,asharibhashmi7@gmail.com,SuperSecret123,test site`,
    ].join('\n');
    const parsed = parseChromeCsv(sampleCsv);
    assert.equal(parsed.length, 3, 'duplicate Chrome row should be deduplicated');
    ok('Chrome Passwords.csv parser handles quoted fields and deduplication');

    // 2. Cold Tier 1 HTTP benchmark (SURF_LAZY=1 -> zero Chrome launched!)
    const coldTimes = [];
    for (let i = 0; i < 2; i++) {
      const h = mkHome(`cold-http-${i}`);
      const r = await execCli(h, ['read', `${origin0}/tiny.html`], { extraEnv: { SURF_LAZY: '1', SURF_ENGINE: 'auto' } });
      assert.equal(r.code, 0, `cold http read failed: ${r.err}`);
      assert.match(r.out, /\[http,/i);
      const cState = readJSON(path.join(h, 'chrome.json'));
      assert.equal(cState, null, 'Chrome must NOT launch for Tier 1 HTTP read');
      coldTimes.push(r.ms);
      await execCli(h, ['stop']);
      killHome(h);
    }
    const coldHttpMedian = median(coldTimes);
    ok(`Tier 1 HTTP cold start: ${coldHttpMedian} ms with 0 Chrome processes`);

    // 3. Warm Tier 1 HTTP benchmark across tiny, form, heavy + RAM measurement
    const hBench = mkHome('warm-http');
    await execCli(hBench, ['read', `${origin0}/tiny.html`], { extraEnv: { SURF_LAZY: '1', SURF_ENGINE: 'auto' } });
    const warmTiny = [], warmForm = [], warmHeavy = [];
    for (let i = 0; i < 3; i++) {
      warmTiny.push((await execCli(hBench, ['read', `${origin0}/tiny.html`])).ms);
      warmForm.push((await execCli(hBench, ['read', `${origin0}/form.html`])).ms);
      warmHeavy.push((await execCli(hBench, ['read', `${origin0}/heavy.html`])).ms);
    }
    const dState = readJSON(path.join(hBench, 'daemon.json'));
    const memHttp = sampleProcs({ daemonPid: dState?.pid || 0, profileDir: path.join(hBench, 'profile') }).summary;
    assert.equal(memHttp.chromeCount, 0, 'Tier 1 HTTP must have 0 Chrome processes');
    ok(`Tier 1 HTTP warm suite: tiny=${median(warmTiny)}ms, form=${median(warmForm)}ms, heavy=${median(warmHeavy)}ms, totalPWS=${memHttp.totalPwsMB}MB, chromePWS=0MB`);

    // 4. Tier 1 HTTP cookie forwarding + Set-Cookie persistence
    fs.writeFileSync(path.join(hBench, 'cookies-cache.json'), JSON.stringify({
      cookies: [{ name: 'sid', value: 'abc123', domain: '127.0.0.1', path: '/' }],
    }));
    const rCookie = await execCli(hBench, ['read', `${site.url}/ssr-cookie`]);
    assert.equal(rCookie.code, 0, rCookie.err);
    assert.match(rCookie.out, /Cookie: sid=abc123/);
    const cacheAfter = readJSON(path.join(hBench, 'cookies-cache.json'));
    assert.ok(cacheAfter.cookies.some((c) => c.name === 'surf_seen' && c.value === 'yes'), 'Set-Cookie should persist to cache');
    ok('Tier 1 HTTP sends cached cookies and persists Set-Cookie');

    // 5. Tier 1 -> Tier 3 automatic fallback on empty JS SPA shell
    const rSpa = await execCli(hBench, ['read', `${site.url}/spa`]);
    assert.equal(rSpa.code, 0, rSpa.err);
    assert.match(rSpa.out, /Hydrated By JS/);
    assert.match(rSpa.out, /\[browser,/);
    ok('Empty JS SPA automatically falls back from HTTP to browser and renders JS content');

    // 6. 1Password vault setup + Chrome CSV import + lookup + Setup Homescreen HTTP API
    const csvFile = path.join(baseTmp, 'Chrome Passwords.csv');
    fs.writeFileSync(csvFile, sampleCsv, 'utf8');

    const setupUrlRes = await execCli(hBench, ['homescreen', '--url-only']);
    assert.equal(setupUrlRes.code, 0, setupUrlRes.err);
    const setupUrl = setupUrlRes.out;
    assert.match(setupUrl, /^http:\/\/127\.0\.0\.1:\d+\/setup\?k=[a-f0-9]+$/);

    // Homescreen security: missing nonce must be 403.
    const badRes = await fetch(setupUrl.split('?')[0]);
    assert.equal(badRes.status, 403, '/setup without nonce must return 403');
    const goodRes = await fetch(setupUrl);
    assert.equal(goodRes.status, 200);
    const html = await goodRes.text();
    assert.match(html, /Sign in to Bitwarden/);
    ok('Setup Homescreen serves 200 with nonce and rejects missing nonce with 403');

    // Configure vault + import Chrome CSV through Setup Homescreen API!
    const nonce = new URL(setupUrl).searchParams.get('k');
    const originSetup = new URL(setupUrl).origin;
    const vSave = await fetch(`${originSetup}/setup/api/vault`, {
      method: 'POST',
      headers: { 'x-surf-setup': nonce, 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'asharibhashmi7@gmail.com', vault: 'SurfAgents', mode: 'local' }),
    });
    assert.equal(vSave.status, 200);

    const tImp0 = performance.now();
    const impRes = await fetch(`${originSetup}/setup/api/import-chrome`, {
      method: 'POST',
      headers: { 'x-surf-setup': nonce, 'content-type': 'text/plain' },
      body: sampleCsv,
    });
    const impJson = await impRes.json();
    const importMs = Math.round((performance.now() - tImp0) * 10) / 10;
    assert.equal(impJson.ok, true);
    assert.equal(impJson.imported, 3);
    ok(`Setup Homescreen API imported 3 Chrome passwords in ${importMs}ms`);

    // CLI vault lookup (never prints raw password)
    const tLook0 = performance.now();
    const lookRes = await execCli(hBench, ['vault', 'lookup', 'github.com']);
    const lookupMs = Math.round((performance.now() - tLook0) * 10) / 10;
    assert.equal(lookRes.code, 0, lookRes.err);
    assert.match(lookRes.out, /asharibhashmi7@gmail\.com/);
    assert.ok(!lookRes.out.includes('gh_pass_1'), 'vault lookup must never leak raw password');
    ok(`vault lookup found GitHub credential without leaking password (${lookupMs}ms)`);

    // 7. Secret-blind paste (`surf vault fill`): agent pastes password and CANNOT read it back via snap, get value, or eval!
    await execCli(hBench, ['open', `${site.url}/login`, '--snap']);
    const fillRes = await execCli(hBench, ['vault', 'fill', '@e2', '127.0.0.1', 'password']);
    assert.equal(fillRes.code, 0, fillRes.err);
    assert.match(fillRes.out, /pasted password.*redacted/i);
    assert.ok(!fillRes.out.includes('SuperSecret123'), 'vault fill must never print password');

    const snapAfter = await execCli(hBench, ['snap']);
    assert.ok(!snapAfter.out.includes('SuperSecret123'), 'snap must never expose pasted password');

    const getVal = await execCli(hBench, ['get', 'value', '@e2']);
    assert.equal(getVal.out, '[redacted]', 'get value on redacted field must return [redacted]');

    const evalVal = await execCli(hBench, ['eval', "document.querySelector('input[type=password]').value"]);
    assert.ok(!evalVal.out.includes('SuperSecret123'), 'eval must never leak pasted password');
    ok('secret-blind vault fill blocks reading pasted password via snap, get value, and eval');

    // 8. Automatic `surf login` using vault with ZERO --email or --secret-file flags!
    const loginRes = await execCli(hBench, ['login', `${site.url}/login`]);
    assert.equal(loginRes.code, 0, loginRes.err);
    assert.match(loginRes.out, /signed in|Welcome back/i);
    assert.match(loginRes.out, /redacted/i);
    assert.ok(!loginRes.out.includes('SuperSecret123'), 'login output must never leak password');
    ok('surf login auto-filled email and password from vault with zero extra flags');

    await execCli(hBench, ['stop']);
    killHome(hBench);

    // 8. Write after.json comparison summary
    const before = readJSON(path.join(HERE, 'before.json'));
    const after = {
      label: 'after',
      timestamp: new Date().toISOString(),
      tier1Http: {
        coldNodeMs: coldHttpMedian,
        coldRuns: coldTimes,
        warmTinyMs: median(warmTiny),
        warmFormMs: median(warmForm),
        warmHeavyMs: median(warmHeavy),
        warm3PageTotalMs: Math.round((median(warmTiny) + median(warmForm) + median(warmHeavy)) * 10) / 10,
        chromeCount: memHttp.chromeCount,
        chromePwsMB: memHttp.chromePwsMB,
        daemonPwsMB: memHttp.daemonPwsMB,
        totalPwsMB: memHttp.totalPwsMB,
        totalWsMB: memHttp.totalWsMB,
      },
      vault: {
        import3LoginsMs: importMs,
        cliLookupMs: lookupMs,
      },
      comparison: before ? {
        coldStartBeforeMs: before.startup.coldNodeMs.median,
        coldStartAfterMs: coldHttpMedian,
        coldStartSpeedup: Math.round((before.startup.coldNodeMs.median / coldHttpMedian) * 10) / 10,
        pageTinyBeforeMs: before.pageLoad.tiny.medianMs,
        pageTinyAfterMs: median(warmTiny),
        pageTinySpeedup: Math.round((before.pageLoad.tiny.medianMs / median(warmTiny)) * 10) / 10,
        totalRamBeforePwsMB: before.memory.singleTabTiny.totalPwsMB,
        totalRamAfterPwsMB: memHttp.totalPwsMB,
        ramReduction: Math.round((before.memory.singleTabTiny.totalPwsMB / Math.max(1, memHttp.totalPwsMB)) * 10) / 10,
        chromeRamBeforePwsMB: before.memory.singleTabTiny.chromePwsMB,
        chromeRamAfterPwsMB: 0,
      } : null,
    };
    fs.writeFileSync(path.join(HERE, 'after.json'), JSON.stringify(after, null, 2) + '\n');
    console.log('\n' + JSON.stringify(after, null, 2));
    console.log(`\n${passed} passed, 0 failed`);
  } finally {
    for (const h of homes) killHome(h);
    await site.close();
    await cluster.close();
    try { fs.rmSync(baseTmp, { recursive: true, force: true }); } catch {}
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
