// Chat-native auth: surf auth status / --verify / qr / restore, surf login, fill and type --secret-file.
// A local site on http://127.0.0.1 (email + password form, a one-time code step, a QR page, a page that
// echoes what is typed) and the FedCM fixture from test/fedcm. Drives the real CLI against its own SURF_HOME.
//   node test/auth-v2/run.js
import fs from 'node:fs';
import os from 'node:os';
import http from 'node:http';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startServer as startFedcm } from '../fedcm/serve.js';

process.env.SURF_OFFSCREEN = '1'; // never put a window on the person's desktop
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const CLI = path.join(ROOT, 'bin', 'surf.js');
const HOME = path.join(os.tmpdir(), `surf-auth-v2-test-${process.pid}`);
process.env.SURF_HOME = HOME; // for the in-process unit tests below (src/paths.js reads it on import)
const ENV = { ...process.env, SURF_HOME: HOME, SURF_SESSION: '', SURF_PROFILE: '' };
fs.mkdirSync(HOME, { recursive: true });

const SECRET = 'hunter2-S3cret!xyz';
const EMAIL = 'ana@test.dev';
const OTP_USER = 'otp@test.dev';
const CODE = '424242';

const surf = (argv) => new Promise((resolve) => {
  execFile(process.execPath, [CLI, ...argv, '--json'], { env: ENV, maxBuffer: 1 << 24, timeout: 120000 }, (err, stdout, stderr) => {
    try { resolve(JSON.parse(stdout)); } catch { resolve({ ok: false, error: `unparseable output: ${stdout.slice(0, 200)} ${stderr.slice(0, 200)}`, raw: stdout + stderr }); }
  });
});
let pass = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); pass++; console.log(`  ok   ${name}`); }
  catch (e) { failed++; console.log(`  FAIL ${name}\n       ${String(e.message).split('\n').join('\n       ')}`); }
}
const must = (r, msg = '') => { if (!r.ok) throw new Error(`${msg} command failed: ${r.error}`); return String(r.out); };
const has = (s, sub) => { if (!String(s).includes(sub)) throw new Error(`expected ${JSON.stringify(String(s).slice(0, 700))} to contain ${JSON.stringify(sub)}`); };
const lacks = (s, sub) => { if (String(s).includes(sub)) throw new Error(`expected ${JSON.stringify(String(s).slice(0, 700))} NOT to contain ${JSON.stringify(sub)}`); };
const match = (s, re) => { if (!re.test(String(s))) throw new Error(`expected ${JSON.stringify(String(s).slice(0, 700))} to match ${re}`); };
const eq = (a, b, msg = '') => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${msg} expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`); };
const noSecret = (r) => { lacks(JSON.stringify(r), SECRET); return r; };
const rowOf = (out, site) => String(out).split('\n').find((l) => l.startsWith(site + ' ') || l.includes(`  ${site}  `)) || '';

// ---------------------------------------------------------------------------
// The test site
// ---------------------------------------------------------------------------
function startSite() {
  let count = 0;
  const cookies = (req) => Object.fromEntries((req.headers.cookie || '').split(/;\s*/).filter(Boolean).map((c) => [c.split('=')[0], c.slice(c.indexOf('=') + 1)]));
  const page = (title, body) => `<!doctype html><html><head><title>${title}</title></head><body>${body}</body></html>`;
  const LOGIN = (err = '') => page('Sign in - Testsite', `<h1>Sign in</h1>${err ? `<div role="alert">${err}</div>` : ''}
    <form method="post" action="/login">
      <label>Email <input type="email" name="email" autocomplete="username"></label>
      <label>Password <input type="password" name="password" autocomplete="current-password"></label>
      <a href="/forgot">Forgot password?</a>
      <button type="submit">Sign in</button>
    </form>`);
  const OTP = (err = '') => page('Verify - Testsite', `<h1>Enter the code we sent you</h1>${err ? `<div role="alert">${err}</div>` : ''}
    <form method="post" action="/otp"><input name="code" autocomplete="one-time-code" inputmode="numeric"><button type="submit">Verify</button></form>`);
  const QR = page('Log in with QR - Testsite', `<h1>Scan the QR code with your phone</h1>
    <canvas id="banner" width="600" height="150" style="display:block"></canvas>
    <img id="avatar" alt="" width="120" height="120" src="data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' width='120' height='120'><rect width='120' height='120' fill='%23c33'/></svg>">
    <div style="height:900px"></div>
    <div class="qr-box" style="padding:30px;background:#eee;display:inline-block"><canvas id="qr" width="200" height="200"></canvas></div>
    <script>
      const b = document.getElementById('banner').getContext('2d'); b.fillStyle = '#36c'; b.fillRect(0, 0, 600, 150);
      const c = document.getElementById('qr').getContext('2d'); c.fillStyle = '#fff'; c.fillRect(0, 0, 200, 200); c.fillStyle = '#000';
      let seed = 7; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
      for (let y = 0; y < 25; y++) for (let x = 0; x < 25; x++) if (rnd() > 0.5) c.fillRect(x * 8, y * 8, 8, 8);
      for (const [x, y] of [[0, 0], [144, 0], [0, 144]]) { c.fillRect(x, y, 56, 56); c.fillStyle = '#fff'; c.fillRect(x + 8, y + 8, 40, 40); c.fillStyle = '#000'; c.fillRect(x + 16, y + 16, 24, 24); }
    </script>`);
  // A page that shows whatever is typed: the reply must still not carry the secret.
  const ECHO = page('Echo - Testsite', `<h1>Echo</h1><input id="pw" type="text" aria-label="Secret box"><input id="t2" type="text" aria-label="Second box" value="pre-">
    <p id="mirror">nothing yet</p><script>for (const id of ['pw', 't2']) document.getElementById(id).addEventListener('input', (e) => { document.getElementById('mirror').textContent = 'you typed ' + e.target.value; });</script>`);
  const server = http.createServer((req, res) => {
    count++;
    const u = new URL(req.url, 'http://x');
    const ck = cookies(req);
    const send = (html, extra = {}) => { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', ...extra }); res.end(html); };
    const go = (to, extra = {}) => { res.writeHead(302, { location: to, ...extra }); res.end(); };
    const body = () => new Promise((r) => { let d = ''; req.on('data', (c) => { d += c; }); req.on('end', () => r(new URLSearchParams(d))); });
    if (u.pathname === '/login' && req.method === 'GET') {
      if (ck.sid === 'ok') return go('/dashboard');
      if (ck.pending === '1') return go('/otp');
      return send(LOGIN());
    }
    if (u.pathname === '/login' && req.method === 'POST') return body().then((p) => {
      if (p.get('password') !== SECRET) return send(LOGIN('Wrong email or password'));
      if (p.get('email') === OTP_USER) return go('/otp', { 'set-cookie': 'pending=1; Path=/' });
      if (p.get('email') === EMAIL) return go('/dashboard', { 'set-cookie': 'sid=ok; Path=/; Max-Age=604800; HttpOnly' });
      return send(LOGIN('Wrong email or password'));
    });
    if (u.pathname === '/otp' && req.method === 'GET') return send(OTP());
    if (u.pathname === '/otp' && req.method === 'POST') return body().then((p) => {
      if (p.get('code') !== CODE) return send(OTP('That code is not right'));
      res.writeHead(302, { location: '/dashboard', 'set-cookie': ['sid=ok; Path=/; Max-Age=604800; HttpOnly', 'pending=; Path=/; Max-Age=0'] }); res.end();
    });
    if (u.pathname === '/dashboard') return ck.sid === 'ok' ? send(page('Dashboard - Testsite', '<h1>Welcome back</h1><a href="/logout">Log out</a>')) : go('/login');
    if (u.pathname === '/logout') { res.writeHead(302, { location: '/login', 'set-cookie': ['sid=; Path=/; Max-Age=0', 'pending=; Path=/; Max-Age=0'] }); return res.end(); }
    if (u.pathname === '/qr') return send(QR);
    if (u.pathname === '/echo') return send(ECHO);
    if (u.pathname === '/favicon.ico') { res.writeHead(404); return res.end(); }
    send(page('Testsite', '<h1>Home</h1>'));
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
    const { port } = server.address();
    resolve({ port, base: `http://127.0.0.1:${port}`, get count() { return count; }, close: () => new Promise((r) => { server.close(r); server.closeAllConnections?.(); }) });
  }));
}

// The daemon's SSE stream since the start, read for a moment.
function events() {
  const st = JSON.parse(fs.readFileSync(path.join(HOME, 'daemon.json'), 'utf8'));
  const opts = st.pipe ? { socketPath: st.pipe } : { host: '127.0.0.1', port: st.port };
  return new Promise((resolve) => {
    let data = '';
    const req = http.request({ ...opts, path: '/events?since=0', headers: { host: '127.0.0.1', 'x-surf-token': st.token }, agent: false }, (res) => {
      res.on('data', (c) => { data += c; });
    });
    req.on('error', () => resolve(data));
    req.end();
    setTimeout(() => { req.destroy(); resolve(data); }, 700);
  });
}

const pngInfo = (file) => {
  const b = fs.readFileSync(file);
  return { magic: b.subarray(0, 8).toString('hex'), width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
};
const PNG = '89504e470d0a1a0a';

// ---------------------------------------------------------------------------
// Part 1: pure pieces, no browser
// ---------------------------------------------------------------------------
const sites = await import('../../src/sites.js');
const act = await import('../../src/commands/act.js');
console.log('sites.js sign-in metadata');
await test('siteRule folds www and subdomains into the registrable site', () => {
  eq(sites.siteRule('https://www.instagram.com/accounts/login/').site, 'instagram.com');
  eq(sites.siteRule('mobile.x.com').site, 'x.com');
  eq(sites.siteRule('box.com'), null);
  eq(sites.siteRule('notgithub.com'), null);
});
await test('authSites: profile entries first, then built-ins not already listed', () => {
  const list = sites.authSites(['github.com', { site: 'example.org', cookies: ['sid'], login: 'https://example.org/signin' }]);
  eq(list.slice(0, 2).map((e) => [e.site, e.configured]), [['github.com', true], ['example.org', true]]);
  eq(list.filter((e) => e.site === 'github.com').length, 1);
  for (const s of ['instagram.com', 'facebook.com', 'x.com', 'linkedin.com', 'indeed.com', 'google.com', 'shopify.com']) if (!list.some((e) => e.site === s)) throw new Error(`missing built-in ${s}`);
  eq(list[1].login, 'https://example.org/signin');
});
await test('cookieState: likely-in, session-only, expired, missing', () => {
  const now = Date.UTC(2026, 11, 3);
  const e = sites.siteEntry('github.com');
  const c = (name, expires, domain = '.github.com') => ({ name, value: 'v', domain, expires: expires === null ? -1 : expires / 1000, session: expires === null });
  eq(sites.cookieState(e, [c('user_session', now + 86400000 * 14), c('_octo', now + 1e10)], now).status, 'likely-in');
  eq(sites.cookieState(e, [c('user_session', null)], now).status, 'session-only');
  eq(sites.cookieState(e, [c('user_session', now - 1000)], now).status, 'expired');
  eq(sites.cookieState(e, [c('_octo', now + 1e10), c('user_session', now + 1e10, '.notgithub.com')], now).status, 'missing');
  eq(sites.cookieState(e, [c('user_session', now + 86400000 * 14)], now).expires, now + 86400000 * 14);
  // an unknown site falls back to session-looking names, never analytics
  const g = sites.siteEntry('shop.example');
  eq(sites.cookieState(g, [c('_ga', now + 1e10, '.shop.example')], now).status, 'missing');
  eq(sites.cookieState(g, [c('session_id', now + 1e10, 'shop.example')], now).status, 'likely-in');
});
await test('probeVerdict: bounced to a login route or a password form means signed out', () => {
  const e = sites.siteEntry('linkedin.com');
  eq(sites.probeVerdict(e, 'https://www.linkedin.com/authwall?trk=x'), 'logged-out');
  eq(sites.probeVerdict(e, 'https://www.linkedin.com/feed/'), 'logged-in');
  eq(sites.probeVerdict(e, 'https://www.linkedin.com/feed/', { passwordForm: true }), 'logged-out');
});
await test('readSecret trims trailing CR/LF only, scrub masks the value in strings and objects', () => {
  const f = path.join(HOME, 'unit-secret.txt');
  fs.writeFileSync(f, ' pa ss\r\n\r\n');
  eq(act.readSecret(f), ' pa ss');
  eq(act.scrub('typed pa ss here', 'pa ss'), 'typed [secret] here');
  eq(act.scrub({ out: 'x pa ss' }, 'pa ss'), { out: 'x [secret]' });
  let msg = '';
  try { act.readSecret(path.join(HOME, 'nope.txt')); } catch (e) { msg = e.message; }
  has(msg, 'secret file not found');
  fs.writeFileSync(f, '\n');
  try { act.readSecret(f); msg = ''; } catch (e) { msg = e.message; }
  has(msg, 'secret file is empty');
});
await test('auth status with Chrome open for the person: unknown (profile in use), no browser touched', async () => {
  const { commands } = await import('../../src/commands/auth.js');
  const touched = [];
  const fake = { personActive: () => true, ensure: async () => touched.push('ensure'), pages: () => [], page: async () => touched.push('page') };
  const out = await commands.auth(fake, ['status'], { site: 'github.com' });
  has(out, 'github.com');
  has(out, 'unknown (profile in use)');
  eq(touched, []);
});

// ---------------------------------------------------------------------------
// Part 2: the real CLI
// ---------------------------------------------------------------------------
const srv = await startSite();
const fed = await startFedcm();
const B = srv.base;
fs.writeFileSync(path.join(HOME, 'profile.json'), JSON.stringify({
  sites: [{ site: '127.0.0.1', login: `${B}/login`, probe: `${B}/dashboard`, cookies: ['sid'] }, 'github.com'],
}, null, 2));
const secretFile = path.join(HOME, 'pw.txt');
fs.writeFileSync(secretFile, SECRET + '\n');
console.log(`\nsite ${B}, SURF_HOME ${HOME}\n`);

try {
  console.log('auth status');
  await test('before login: 127.0.0.1 missing, built-ins listed, zero requests to the site', async () => {
    must(await surf(['open', `${B}/login`]));
    const n0 = srv.count;
    const out = must(await surf(['auth', 'status']));
    eq(srv.count - n0, 0, 'requests during auth status:');
    has(out, 'no network');
    match(rowOf(out, '127.0.0.1'), /127\.0\.0\.1\s+missing\s+0\s+-/);
    for (const s of ['github.com', 'instagram.com', 'x.com', 'linkedin.com', 'indeed.com', 'google.com', 'shopify.com', 'facebook.com']) has(out, s);
  });
  await test('--verify probes the site: logged-out, emits login-expired on the event stream', async () => {
    const out = must(await surf(['auth', 'status', '--site', '127.0.0.1', '--verify']));
    match(out, /127\.0\.0\.1\s+missing\s+logged-out/);
    has(out, 'surf auth login 127.0.0.1');
    const ev = await events();
    has(ev, 'event: login-expired');
    has(ev, '"site":"127.0.0.1"');
  });
  await test('auth restore --dry-run: both configured sites are todo, nothing opened', async () => {
    const n0 = srv.count;
    const out = must(await surf(['auth', 'restore', '--dry-run']));
    eq(srv.count - n0, 0, 'requests during restore --dry-run:');
    has(out, '2 sites in profile.json, 0 signed in, 2 to do');
    match(out, /todo\s+127\.0\.0\.1\s+missing\s+->\s+surf auth login 127\.0\.0\.1/);
    match(out, /todo\s+github\.com\s+missing/);
    lacks(out, 'instagram.com'); // only what profile.json lists
  });

  console.log('fill / type --secret-file');
  await test('fill --secret-file fills the value and never echoes it, even with --snap on a page that mirrors it', async () => {
    must(await surf(['open', `${B}/echo`]));
    const r = noSecret(await surf(['fill', '#pw', '--secret-file', secretFile, '--snap']));
    const out = must(r);
    has(out, 'you typed [secret]');
    eq(must(await surf(['js', 'document.getElementById("pw").value.length'])), String(SECRET.length));
    eq(must(await surf(['js', `document.getElementById("pw").value === ${JSON.stringify(SECRET)}`])), 'true');
  });
  await test('type --secret-file appends into a target, scrubbed reply', async () => {
    noSecret(must(await surf(['type', '#t2', '--secret-file', secretFile])));
    eq(must(await surf(['js', `document.getElementById("t2").value === "pre-" + ${JSON.stringify(SECRET)}`])), 'true');
  });
  await test('--delete-after removes the file; errors name the path, never the value', async () => {
    const tmp = path.join(HOME, 'once.txt');
    fs.writeFileSync(tmp, SECRET);
    noSecret(must(await surf(['fill', '#pw', '--secret-file', tmp, '--delete-after'])));
    if (fs.existsSync(tmp)) throw new Error('secret file still there after --delete-after');
    const gone = noSecret(await surf(['fill', '#pw', '--secret-file', tmp]));
    if (gone.ok) throw new Error('expected an error for a missing file');
    has(gone.error, 'secret file not found');
    fs.writeFileSync(tmp, SECRET);
    const bad = noSecret(await surf(['fill', '#nope', '--secret-file', tmp, '--delete-after', '--timeout', '800']));
    if (bad.ok) throw new Error('expected an error for a missing target');
    if (fs.existsSync(tmp)) throw new Error('--delete-after must remove the file when the fill fails too');
    const both = await surf(['fill', '#pw', 'plain', '--secret-file', secretFile]);
    if (both.ok) throw new Error('text plus --secret-file should be refused');
  });

  console.log('surf login');
  await test('no credentials: reports the form refs and how to continue', async () => {
    const out = must(await surf(['login', '127.0.0.1']));
    match(out, /login form: email=@e\d+ password=@e\d+ submit=@e\d+/);
    has(out, '--secret-file');
  });
  await test('--email + --secret-file signs in end to end, secret never in the reply', async () => {
    const r = noSecret(await surf(['auth', 'login', '127.0.0.1', '--email', EMAIL, '--secret-file', secretFile]));
    const out = must(r);
    has(out, 'filled the password into @e');
    has(out, 'signed in: Dashboard - Testsite');
  });
  await test('after login: status says likely-in with an expiry, still zero requests', async () => {
    const n0 = srv.count;
    const out = must(await surf(['auth', 'status', '--site', '127.0.0.1']));
    eq(srv.count - n0, 0, 'requests during auth status:');
    match(rowOf(out, '127.0.0.1'), /127\.0\.0\.1\s+likely-in\s+1\s+\d{4}-\d\d-\d\d \((6|7)d\)/);
  });
  await test('--verify after login: the server says logged-in', async () => {
    match(must(await surf(['auth', 'status', '--site', '127.0.0.1', '--verify'])), /127\.0\.0\.1\s+likely-in\s+logged-in\s+http:\/\/127\.0\.0\.1:\d+\/dashboard/);
  });
  await test('login again: already logged in; restore --dry-run skips it', async () => {
    has(must(await surf(['login', '127.0.0.1'])), 'already logged in: Dashboard - Testsite');
    match(must(await surf(['auth', 'restore', '--dry-run'])), /skip\s+127\.0\.0\.1\s+likely-in/);
  });
  await test('auth restore (no dry run) verifies the signed-in site and keeps the rest as todo', async () => {
    const out = must(await surf(['auth', 'restore']));
    match(out, /skip\s+127\.0\.0\.1\s+likely-in.*server says logged-in/);
    match(out, /todo\s+github\.com/);
  });
  await test('one-time code: reported with its ref, then --otp fills and submits it', async () => {
    must(await surf(['open', `${B}/logout`]));
    const first = noSecret(await surf(['login', '127.0.0.1', '--email', OTP_USER, '--secret-file', secretFile]));
    match(must(first), /otp requested: input=@e\d+ submit=@e\d+/);
    const out = must(await surf(['login', '127.0.0.1', '--otp', CODE]));
    has(out, 'filled the code into @e');
    has(out, 'signed in: Dashboard - Testsite');
  });

  console.log('QR codes');
  await test('auth qr crops the QR canvas tight into a PNG, not the banner or the avatar', async () => {
    must(await surf(['open', `${B}/qr`]));
    const file = path.join(HOME, 'out', 'qr.png');
    const out = must(await surf(['auth', 'qr', file]));
    has(out, `qr ready: ${file}`);
    has(out, '<canvas#qr>');
    const p = pngInfo(file);
    eq(p.magic, PNG, 'png magic');
    // 200 css px + 8 px padding each side, at scale 2
    if (Math.abs(p.width - 432) > 6 || Math.abs(p.height - 432) > 6) throw new Error(`expected about 432x432, got ${p.width}x${p.height}`);
  });
  await test('auth qr with no path saves under <home>/shots/qr-*.png; an explicit selector wins', async () => {
    const out = must(await surf(['auth', 'qr', '#banner']));
    const file = /qr ready: (.+)/.exec(out)[1].trim();
    if (!file.startsWith(path.join(HOME, 'shots'))) throw new Error(`not under shots: ${file}`);
    match(path.basename(file), /^qr-\d+\.png$/);
    const p = pngInfo(file);
    eq(p.magic, PNG, 'png magic');
    if (p.width < 1200 || p.height > 340) throw new Error(`expected the 600x150 banner at scale 2 plus padding, got ${p.width}x${p.height}`);
  });
  await test('a page with no QR code: a clear error', async () => {
    must(await surf(['open', `${B}/echo`]));
    const r = await surf(['auth', 'qr']);
    if (r.ok) throw new Error('expected an error');
    has(r.error, 'no QR code found');
  });
  await test('surf login on a QR sign-in page returns the cropped PNG', async () => {
    must(await surf(['open', `${B}/logout`]));
    const out = must(await surf(['login', `${B}/qr`]));
    match(out, /qr ready: .+qr-\d+\.png/);
    has(out, 'scan');
  });

  console.log('FedCM');
  await test('surf login on a FedCM page lists the accounts and the command to pick one', async () => {
    const out = must(await surf(['login', `${fed.rp}?auto`]));
    has(out, 'fedcm available: [1] Ana Lima <ana@idp.test> [2] Ben Okafor <ben@idp.test>');
    has(out, 'surf fedcm <n>');
  });
} finally {
  await surf(['stop']);
  await srv.close();
  await fed.close();
  try { fs.rmSync(HOME, { recursive: true, force: true }); } catch {}
}
console.log(`\n${pass} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
