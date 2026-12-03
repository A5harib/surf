// End-to-end test for surf sync (src/sync.js, src/commands/sync.js).
// Real Chrome through the real CLI, a fixture site on localhost, a mock Supabase PostgREST server and a
// mock generic HTTP store. Every profile is a temp SURF_HOME; the repo's home/ is never touched.
//   node test/sync/run.js
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const CLI = path.join(ROOT, 'bin', 'surf.js');
const TMP = path.join(os.tmpdir(), `surf-sync-test-${process.pid}`);
const home = (n) => path.join(TMP, n);
const MARK = `SYNCMARK${crypto.randomBytes(6).toString('hex')}`;
const KEY = 'test-service-key-123';
const PASS = 'correct horse battery staple';

// Never inherit sync settings from the shell running the test.
const CLEAN = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('SURF_SYNC_') && k !== 'SURF_PROFILE' && k !== 'SURF_SESSION' && k !== 'SURF_HOME'));
for (const k of Object.keys(process.env)) if (k.startsWith('SURF_SYNC_')) delete process.env[k];

function S(env, argv) {
  return new Promise((resolve) => {
    const t0 = performance.now();
    execFile(process.execPath, [CLI, ...argv, '--json'], { env, maxBuffer: 1 << 24, timeout: 120000 }, (err, stdout, stderr) => {
      let r;
      try { r = JSON.parse(stdout); } catch { r = { ok: false, error: `unparseable output: ${stdout.slice(0, 300)} ${stderr.slice(0, 300)}` }; }
      r.wall = Math.round(performance.now() - t0);
      resolve(r);
    });
  });
}

let pass = 0, failed = 0;
const failures = [];
const timings = [];
async function test(name, fn) {
  try { await fn(); pass++; console.log(`  ok   ${name}`); }
  catch (e) { failed++; failures.push(name); console.log(`  FAIL ${name}\n       ${String(e.stack || e.message).split('\n').slice(0, 4).join('\n       ')}`); }
}
const must = (r, msg = '') => { if (!r.ok) throw new Error(`${msg} command failed: ${r.error}`); return r.out; };
const eq = (a, b, msg) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${msg}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`); };
const ok = (v, msg) => { if (!v) throw new Error(msg); };
const note = (what, ms) => { timings.push([what, ms]); };

// ---- fixture site: cookies of every kind, localStorage, and an echo of what the server receives ----

const SET_PAGE = `<!doctype html><title>set</title><div id="out">loading</div><script>
document.cookie = 'c_js=${MARK}js; max-age=86400; path=/';
localStorage.setItem('ls_token', '${MARK}ls');
localStorage.setItem('ls_json', JSON.stringify({ u: 'h\\u00e9llo \\u2713', n: 42 }));
document.getElementById('out').textContent = 'done';
</script>`;
const ECHO_PAGE = (cookie) => `<!doctype html><title>echo</title><pre id="out">${JSON.stringify(cookie).replace(/</g, '\\u003c')}</pre>`;

const COOKIES_SET = [
  `c_httponly=${MARK}h; Path=/; HttpOnly; Max-Age=86400`,
  `c_secure=${MARK}s; Path=/; Secure; SameSite=None; Max-Age=86400`,
  `c_lax=${MARK}l; Path=/; SameSite=Lax; Max-Age=86400`,
  `c_strict=${MARK}st; Path=/; SameSite=Strict; HttpOnly; Max-Age=172800`,
  `c_session=${MARK}se; Path=/`,
  `c_path=${MARK}p; Path=/sub; Max-Age=86400`,
];
const EXPECT_ROOT = { c_httponly: `${MARK}h`, c_secure: `${MARK}s`, c_lax: `${MARK}l`, c_strict: `${MARK}st`, c_session: `${MARK}se`, c_js: `${MARK}js` };

function site() {
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const html = (body, h = {}) => { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', ...h }); res.end(body); };
    if (u.pathname === '/set') return html(SET_PAGE, { 'set-cookie': COOKIES_SET });
    if (u.pathname === '/echo' || u.pathname === '/sub/echo') return html(ECHO_PAGE(req.headers.cookie || ''));
    res.writeHead(404); res.end('nope');
  });
  return new Promise((r) => server.listen(0, () => r({ server, url: `http://localhost:${server.address().port}` })));
}

const parseCookies = (h) => Object.fromEntries(String(h).split(/;\s*/).filter(Boolean).map((p) => [p.slice(0, p.indexOf('=')), p.slice(p.indexOf('=') + 1)]));

// ---- mock Supabase PostgREST ----

function supabase() {
  const rows = new Map();
  const log = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const u = new URL(req.url, 'http://x');
      log.push({ method: req.method, path: u.pathname, query: Object.fromEntries(u.searchParams), headers: req.headers, body });
      const json = (code, o) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(o === undefined ? '' : JSON.stringify(o)); };
      if (req.headers.apikey !== KEY || req.headers.authorization !== `Bearer ${KEY}`) return json(401, { message: 'Invalid API key' });
      if (u.pathname !== '/rest/v1/surf_sessions') return json(404, { code: 'PGRST205', message: 'Could not find the table' });
      if (req.method === 'GET') {
        const m = /^eq\.(.+)$/.exec(u.searchParams.get('profile_name') || '');
        const row = m && rows.get(m[1]);
        const cols = (u.searchParams.get('select') || '*').split(',');
        return json(200, row ? [Object.fromEntries(cols.map((c) => [c, row[c]]))] : []);
      }
      if (req.method === 'POST' && u.searchParams.get('on_conflict') === 'profile_name') {
        const o = JSON.parse(body);
        rows.set(o.profile_name, { ...rows.get(o.profile_name), ...o });
        res.writeHead(201); return res.end();
      }
      json(405, { message: 'unexpected' });
    });
  });
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r({ server, rows, log, url: `http://127.0.0.1:${server.address().port}` })));
}

// ---- mock generic HTTP store (HEAD / GET / PUT) ----

function store() {
  const files = new Map();
  const log = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      log.push({ method: req.method, url: req.url, auth: req.headers.authorization });
      if (req.headers.authorization !== 'Bearer tok') { res.writeHead(401); return res.end('no'); }
      const f = files.get(req.url);
      if (req.method === 'PUT') { files.set(req.url, { body, hash: req.headers['x-surf-hash'], count: req.headers['x-surf-cookie-count'] }); res.writeHead(204); return res.end(); }
      if (!f) { res.writeHead(404); return res.end(); }
      res.writeHead(200, { etag: `"${f.hash}"`, 'x-surf-cookie-count': f.count, 'content-type': 'text/plain' });
      res.end(req.method === 'HEAD' ? undefined : f.body);
    });
  });
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r({ server, files, log, url: `http://127.0.0.1:${server.address().port}/vaults` })));
}

// A stand-in session for in-process tests: Storage.getCookies / setCookies over a fake browser CDP session.
function fakeSession(jar) {
  const set = [];
  const cdp = { send: async (m, p) => { if (m === 'Storage.getCookies') return { cookies: jar }; if (m === 'Storage.setCookies') { set.push(...p.cookies); return {}; } throw new Error(`unexpected ${m}`); } };
  const browser = { isConnected: () => true, newBrowserCDPSession: async () => cdp };
  return { browser, context: null, pages: () => [], set };
}

fs.mkdirSync(TMP, { recursive: true });
const web = await site();
const sb = await supabase();
const hs = await store();
const SB_ENV = { SURF_SYNC_BACKEND: 'supabase', SURF_SYNC_SUPABASE_URL: sb.url, SURF_SYNC_SUPABASE_KEY: KEY, SURF_SYNC_PASSPHRASE: PASS };
const envA = { ...CLEAN, SURF_HOME: home('A'), ...SB_ENV };
const envB = { ...CLEAN, SURF_HOME: home('B'), ...SB_ENV };
const envC = { ...CLEAN, SURF_HOME: home('C'), ...SB_ENV, SURF_SYNC_PASSPHRASE: 'not the passphrase' };
const envD = { ...CLEAN, SURF_HOME: home('D') };
const envE = { ...CLEAN, SURF_HOME: home('E') };
const VAULT = path.join(TMP, 'vault-dir');
const chromeOf = (h) => fs.existsSync(path.join(home(h), 'chrome.json'));
const since = (n) => sb.log.slice(n);
console.log(`site ${web.url}, supabase mock ${sb.url}, temp homes under ${TMP}\n`);

let first; // profile A's first push
try {
  await test('1. push from profile A: PostgREST upsert with the right headers, ciphertext hides every cookie', async () => {
    must(await S(envA, ['open', `${web.url}/set`]));
    const seen = must(await S(envA, ['eval', 'document.getElementById("out").textContent + "|" + localStorage.length']));
    ok(String(seen).includes('done|2'), `fixture page did not run: ${seen}`);
    const n0 = sb.log.length;
    const r = await S(envA, ['sync', 'push']);
    first = must(r, 'push');
    note('push A (first, includes scrypt)', first.ms);
    ok(first.pushed === true, `expected pushed, got ${JSON.stringify(first)}`);
    ok(first.cookies >= 7, `expected >= 7 cookies, got ${first.cookies}`);
    ok(first.origins >= 1, `expected >= 1 origin, got ${first.origins}`);
    const reqs = since(n0);
    eq(reqs.map((q) => q.method), ['POST'], 'requests on a first push');
    const p = reqs[0];
    eq(p.path, '/rest/v1/surf_sessions', 'path');
    eq(p.query, { on_conflict: 'profile_name' }, 'query');
    eq(p.headers.prefer, 'resolution=merge-duplicates,return=minimal', 'Prefer');
    eq(p.headers.apikey, KEY, 'apikey');
    eq(p.headers.authorization, `Bearer ${KEY}`, 'authorization');
    ok(/application\/json/.test(p.headers['content-type']), 'content-type json');
    const body = JSON.parse(p.body);
    eq(Object.keys(body).sort(), ['cookie_count', 'hash', 'origin_count', 'payload_b64', 'profile_name', 'updated_at', 'updated_by'], 'upsert columns');
    eq(body.profile_name, 'default', 'profile_name');
    ok(/^[0-9a-f]{64}$/.test(body.hash), `hash is 64 hex: ${body.hash}`);
    eq(body.cookie_count, first.cookies, 'cookie_count');
    ok(/^[A-Za-z0-9+/]+=*$/.test(body.payload_b64), 'payload_b64 is base64');
    ok(!p.body.includes(MARK), 'plaintext cookie marker in the request body');
    ok(!Buffer.from(body.payload_b64, 'base64').includes(MARK), 'plaintext marker inside decoded payload');
    ok(!Buffer.from(body.payload_b64, 'base64').includes('ls_token'), 'localStorage key name inside decoded payload');
    ok(fs.existsSync(path.join(home('A'), 'sync-state.json')), 'sync-state.json written');
  });

  await test('2. push again: no-op, zero requests, under 50 ms', async () => {
    const n0 = sb.log.length;
    const r = must(await S(envA, ['sync', 'push']));
    note('push A (no-op)', r.ms);
    ok(r.skipped === true, `expected skipped, got ${JSON.stringify(r)}`);
    eq(since(n0).length, 0, 'requests during a no-op push');
    ok(r.ms < 50, `no-op push took ${r.ms} ms`);
  });

  await test('status and setup never launch Chrome', async () => {
    const r = must(await S(envB, ['sync', 'status']));
    ok(r.configured === true && r.backend === 'supabase', `status: ${JSON.stringify(r)}`);
    ok(r.remote && r.remote.hash, 'status shows the remote hash');
    ok(!JSON.stringify(r).includes(KEY), 'status leaks the key');
    ok(!JSON.stringify(r).includes(PASS), 'status leaks the passphrase');
    ok(!chromeOf('B'), 'status launched Chrome in B');
  });

  let pulled;
  await test('3. pull into a brand-new profile B: every cookie (HttpOnly too) and localStorage key arrives', async () => {
    const n0 = sb.log.length;
    pulled = must(await S(envB, ['sync', 'pull']));
    note(`pull B (first, Chrome launch + download + decrypt + inject) ${JSON.stringify(pulled.timings)}`, pulled.ms);
    ok(pulled.pulled === true, `expected pulled, got ${JSON.stringify(pulled)}`);
    eq(pulled.cookies, first.cookies, 'cookies injected');
    ok(!pulled.cookiesFailed, `cookies Chrome refused: ${JSON.stringify(pulled.cookiesFailed)}`);
    ok(pulled.storageKeys >= 2, `storage keys restored: ${pulled.storageKeys}`);
    const reqs = since(n0);
    ok(reqs.length === 1 && reqs[0].method === 'GET' && reqs[0].query.select.includes('payload_b64'), `first pull is one GET with the payload: ${JSON.stringify(reqs.map((q) => [q.method, q.query]))}`);
    eq(reqs[0].query.profile_name, 'eq.default', 'profile filter');

    must(await S(envB, ['open', `${web.url}/echo`]));
    const got = parseCookies(JSON.parse(must(await S(envB, ['eval', 'document.getElementById("out").textContent']))));
    for (const [k, v] of Object.entries(EXPECT_ROOT)) eq(got[k], v, `cookie ${k} sent by profile B`);
    ok(!('c_path' in got), 'c_path must stay scoped to /sub');
    const ls = JSON.parse(must(await S(envB, ['eval', 'JSON.stringify({ t: localStorage.getItem("ls_token"), j: localStorage.getItem("ls_json") })'])));
    eq(ls.t, `${MARK}ls`, 'localStorage ls_token');
    eq(JSON.parse(ls.j), { u: 'héllo ✓', n: 42 }, 'localStorage ls_json (unicode)');
    must(await S(envB, ['open', `${web.url}/sub/echo`]));
    const sub = parseCookies(JSON.parse(must(await S(envB, ['eval', 'document.getElementById("out").textContent']))));
    eq(sub.c_path, `${MARK}p`, 'path-scoped cookie under /sub');
    // HttpOnly flags survived too: document.cookie must not see them.
    const visible = parseCookies(JSON.parse(must(await S(envB, ['eval', 'JSON.stringify(document.cookie)']))));
    ok(!('c_httponly' in visible) && !('c_strict' in visible), `HttpOnly cookies visible to JS: ${Object.keys(visible)}`);
  });

  await test('3b. round trip is exact: push from B right after the pull is a no-op', async () => {
    const n0 = sb.log.length;
    const r = must(await S(envB, ['sync', 'push']));
    note('push B after pull (no-op)', r.ms);
    ok(r.skipped === true, `B's jar differs from what it pulled: ${JSON.stringify(r)}`);
    eq(since(n0).length, 0, 'requests');
  });

  await test('4. pull again: hash-only check (~80 bytes), no payload download', async () => {
    const n0 = sb.log.length;
    const r = must(await S(envB, ['sync', 'pull']));
    note('pull B (no-op, one hash GET)', r.ms);
    ok(r.skipped === true, `expected skipped, got ${JSON.stringify(r)}`);
    const reqs = since(n0);
    eq(reqs.length, 1, 'requests');
    eq(reqs[0].query.select, 'hash,updated_at,cookie_count', 'select on the hash check');
    ok(!reqs.some((q) => (q.query.select || '').includes('payload_b64')), 'payload downloaded on a no-op pull');
  });

  await test('4b. a change in A reaches B: changed hash triggers one payload download', async () => {
    must(await S(envA, ['eval', 'localStorage.setItem("ls_new", "fresh"); 1']));
    const r = must(await S(envA, ['sync', 'push']));
    ok(r.pushed === true, `A push after change: ${JSON.stringify(r)}`);
    const n0 = sb.log.length;
    const p = must(await S(envB, ['sync', 'pull']));
    ok(p.pulled === true, `B pull after change: ${JSON.stringify(p)}`);
    eq(since(n0).map((q) => q.query.select), ['hash,updated_at,cookie_count', 'hash,updated_at,cookie_count,payload_b64'], 'selects');
    eq(JSON.parse(must(await S(envB, ['eval', 'JSON.stringify(localStorage.getItem("ls_new"))']))), 'fresh', 'new key');
  });

  await test('5. wrong passphrase fails cleanly and never launches Chrome', async () => {
    const r = await S(envC, ['sync', 'pull']);
    ok(!r.ok, `expected an error, got ${JSON.stringify(r)}`);
    ok(/wrong passphrase/i.test(r.error), `error: ${r.error}`);
    ok(!chromeOf('C'), 'Chrome launched for a pull that could not decrypt');
  });

  await test('6. local folder backend: setup, push, pull into a fresh profile', async () => {
    let r = must(await S(envD, ['sync', 'setup', '--backend', 'local', '--dir', VAULT, '--passphrase', 'pw-local']));
    ok(r.configured === true && r.backend === 'local', `setup D: ${JSON.stringify(r)}`);
    ok(!chromeOf('D'), 'setup launched Chrome');
    must(await S(envD, ['open', `${web.url}/set`]));
    r = must(await S(envD, ['sync', 'push']));
    ok(r.pushed === true, `push D: ${JSON.stringify(r)}`);
    note('push D (local folder)', r.ms);
    const vault = fs.readFileSync(path.join(VAULT, 'default.vault'), 'utf8');
    const meta = JSON.parse(fs.readFileSync(path.join(VAULT, 'default.meta.json'), 'utf8'));
    eq(meta.hash, r.hash, 'meta hash');
    ok(!vault.includes(MARK) && !Buffer.from(vault, 'base64').includes(MARK), 'plaintext in the vault file');
    must(await S(envE, ['sync', 'setup', '--backend', 'local', '--dir', VAULT, '--passphrase', 'pw-local']));
    r = must(await S(envE, ['sync', 'pull']));
    ok(r.pulled === true && !r.cookiesFailed, `pull E: ${JSON.stringify(r)}`);
    note('pull E (local folder)', r.ms);
    must(await S(envE, ['open', `${web.url}/echo`]));
    const got = parseCookies(JSON.parse(must(await S(envE, ['eval', 'document.getElementById("out").textContent']))));
    for (const [k, v] of Object.entries(EXPECT_ROOT)) eq(got[k], v, `cookie ${k} in profile E`);
    eq(JSON.parse(must(await S(envE, ['eval', 'JSON.stringify(localStorage.getItem("ls_token"))']))), `${MARK}ls`, 'localStorage in E');
    r = must(await S(envE, ['sync', 'pull']));
    ok(r.skipped === true, `second pull E: ${JSON.stringify(r)}`);
  });

  // ---- in-process: daemon hooks and the HTTP backend ----
  const sync = await import('../../src/sync.js');

  await test('autoPull/autoPush: unconfigured is a 0 ms skip, never throws', async () => {
    const h = home('U');
    fs.mkdirSync(h, { recursive: true });
    eq(sync.isConfigured(h), false, 'isConfigured');
    const a = await sync.autoPull(null, 'x', h);
    eq([a.ok, a.skipped, a.reason, a.ms], [true, true, 'unconfigured', 0], 'autoPull');
    const b = await sync.autoPush(null, 'x', h);
    eq([b.ok, b.skipped, b.reason, b.ms], [true, true, 'unconfigured', 0], 'autoPush');
    // Broken backend: an error result, not an exception.
    fs.writeFileSync(path.join(h, 'sync.json'), JSON.stringify({ backend: 'supabase', url: 'http://127.0.0.1:9', key: 'k', passphrase: 'p', ttl: 0 }));
    const c = await sync.autoPull(fakeSession([]), 'x', h);
    ok(c.ok === false && c.error, `expected an error result: ${JSON.stringify(c)}`);
  });

  await test('HTTP backend round trip (HEAD/GET/PUT, bearer token) + autoPull TTL skip', async () => {
    const h1 = home('H1'), h2 = home('H2');
    for (const h of [h1, h2]) { fs.mkdirSync(h, { recursive: true }); fs.writeFileSync(path.join(h, 'sync.json'), JSON.stringify({ backend: 'http', url: hs.url, token: 'tok', passphrase: 'pw-http' })); }
    const exp = Math.floor(Date.now() / 1000) + 86400;
    const jar = [
      { name: 'sid', value: `${MARK}x`, domain: '.example.com', path: '/', expires: exp, size: 40, httpOnly: true, secure: true, session: false, sameSite: 'Lax', priority: 'Medium', sameParty: false, sourceScheme: 'Secure', sourcePort: 443 },
      { name: 'empty', value: '', domain: 'example.com', path: '/', expires: -1, session: true },
      { name: 'old', value: 'v', domain: 'example.com', path: '/', expires: 1000, session: false },
    ];
    const a = fakeSession(jar);
    const p1 = await sync.pushSync(a, { home: h1, profile: 'shared' });
    ok(p1.pushed && p1.cookies === 1, `push: ${JSON.stringify(p1)}`);
    ok(!hs.files.values().next().value.body.includes(MARK), 'plaintext in the http store');
    const p2 = await sync.autoPush(a, 'shared', h1);
    ok(p2.skipped === true, `autoPush no-op: ${JSON.stringify(p2)}`);
    note('autoPush no-op (in-process, warm key)', p2.ms);
    const b = fakeSession([]);
    const n0 = hs.log.length;
    const q1 = await sync.autoPull(b, 'shared', h2);
    ok(q1.pulled === true && b.set.length === 1, `autoPull: ${JSON.stringify(q1)} set=${b.set.length}`);
    eq(b.set[0].value, `${MARK}x`, 'cookie value');
    ok(!('size' in b.set[0]) && !('session' in b.set[0]) && !('sameParty' in b.set[0]), `fields Chrome rejects were sent: ${Object.keys(b.set[0])}`);
    eq(hs.log.slice(n0).map((q) => q.method), ['GET'], 'first pull requests');
    const t0 = performance.now();
    const q2 = await sync.autoPull(b, 'shared', h2);
    const ttlMs = performance.now() - t0;
    eq([q2.skipped, q2.reason], [true, 'ttl'], 'second autoPull within TTL');
    note('autoPull TTL skip (in-process)', Math.round(ttlMs * 100) / 100);
    ok(ttlMs < 5, `TTL skip took ${ttlMs} ms`);
    const st = JSON.parse(fs.readFileSync(path.join(h2, 'sync-state.json'), 'utf8'));
    st.lastCheckAt = 0; fs.writeFileSync(path.join(h2, 'sync-state.json'), JSON.stringify(st));
    const n1 = hs.log.length;
    const q3 = await sync.autoPull(b, 'shared', h2);
    eq([q3.skipped, q3.reason], [true, 'unchanged since last pull'], 'autoPull after TTL');
    eq(hs.log.slice(n1).map((q) => q.method), ['HEAD'], 'hash check is one HEAD');
  });

  await test('vault format: compact envelope, tamper and wrong key both fail the auth check', async () => {
    const env = sync.seal({ hello: MARK }, 'pw', 'p1');
    eq([env.v, env.alg, env.kdf, env.salt.length, env.iv.length, env.tag.length], [1, 'aes-256-gcm', 'scrypt', 16, 12, 16], 'envelope');
    const packed = sync.pack(env);
    eq(sync.open(sync.unpack(packed), 'pw'), { hello: MARK }, 'round trip');
    let err = '';
    try { sync.open(sync.unpack(packed), 'nope'); } catch (e) { err = e.message; }
    ok(/wrong passphrase/.test(err), `wrong key: ${err}`);
    const bad = Buffer.from(packed, 'base64'); bad[bad.length - 1] ^= 1;
    err = '';
    try { sync.open(sync.unpack(bad.toString('base64')), 'pw'); } catch (e) { err = e.message; }
    ok(/corrupted/.test(err), `tamper: ${err}`);
  });
} finally {
  await Promise.all(['A', 'B', 'C', 'D', 'E'].map((h) => S({ ...CLEAN, SURF_HOME: home(h) }, ['stop'])));
  for (const s of [web, sb, hs]) { s.server.closeAllConnections?.(); s.server.close(); }
  await new Promise((r) => setTimeout(r, 500));
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch {}
}

console.log('\ntimings (ms, measured inside the daemon unless noted):');
for (const [w, ms] of timings) console.log(`  ${String(ms).padStart(8)}  ${w}`);
console.log(`\n${pass} passed, ${failed} failed${failed ? ': ' + failures.join('; ') : ''}`);
process.exitCode = failed ? 1 : 0;
