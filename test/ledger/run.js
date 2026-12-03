// Tests for the shared cooldown ledger (src/ledger.js), surf fetch (src/commands/fetch.js) and the document
// domain guard (src/net.js installDocumentDomainGuard).
//   1. ledger unit tests: pacing gaps, max per hour, a wall seen by agent A refuses agent B, another domain
//      stays open, the wall holder is let through, expiry, clear, persistence across a reload.
//   2. surf fetch end to end in Chrome through the real CLI: cookies plus auto CSRF header, Meta "for (;;);"
//      stripping, an HTML login page as a clear error, --body-file, pacing from profile.json, a 429 that
//      refuses agent B on the same domain and not on another one, a Meta rate-limit answer.
//   3. the guard in a Chrome launched here: deny and allow lists against typed URLs, redirects and clicks,
//      frames untouched, "stay" mode, a ledger cooldown, remove().
// Own fixture server, own temp SURF_HOME. Never touches home/.
//   node test/ledger/run.js
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const CLI = path.join(ROOT, 'bin', 'surf.js');
const HOME = path.join(os.tmpdir(), `surf-ledger-test-${process.pid}`);
const UNIT_HOME = path.join(HOME, 'unit');
const GUARD_HOME = path.join(HOME, 'guard');
fs.mkdirSync(UNIT_HOME, { recursive: true });
fs.mkdirSync(GUARD_HOME, { recursive: true });
// The guard part uses the ledger's default home, which is read from SURF_HOME when the module loads.
process.env.SURF_HOME = GUARD_HOME;
const ledger = await import('../../src/ledger.js');
const net = await import('../../src/net.js');

let pass = 0, failed = 0;
const failures = [];
async function test(name, fn) {
  try { await fn(); pass++; console.log(`  ok   ${name}`); }
  catch (e) { failed++; failures.push(name); console.log(`  FAIL ${name}\n       ${String(e.message).split('\n').join('\n       ')}`); }
}
const eq = (a, b, msg = '') => { if (a !== b) throw new Error(`${msg} expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`); };
const ok = (v, msg) => { if (!v) throw new Error(msg); };
const has = (s, sub, msg = '') => { if (!String(s).includes(sub)) throw new Error(`${msg} expected ${JSON.stringify(String(s).slice(0, 500))} to contain ${JSON.stringify(sub)}`); };
const lacks = (s, sub, msg = '') => { if (String(s).includes(sub)) throw new Error(`${msg} expected ${JSON.stringify(String(s).slice(0, 500))} not to contain ${JSON.stringify(sub)}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- fixture server ---------------------------------------------------------------------------------------------

const hits = []; // { host, path }
function startServer() {
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    hits.push({ host: req.headers.host, path: u.pathname });
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const port = server.address().port;
      const json = (o, status = 200, h = {}) => { res.writeHead(status, { 'content-type': 'application/json', ...h }); res.end(JSON.stringify(o)); };
      const html = (s, status = 200, h = {}) => { res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', ...h }); res.end(s); };
      switch (u.pathname) {
        case '/':
          return html(`<!doctype html><title>Ledger fixture</title><h1>fixture</h1>
            <a id="away" href="http://localhost:${port}/target">away</a>
            <a id="near" href="/target">near</a>`, 200, { 'set-cookie': ['csrftoken=tok123; Path=/', 'sess=abc; Path=/; HttpOnly'] });
        case '/framed':
          return html(`<!doctype html><title>Framed</title><iframe src="http://localhost:${port}/frame-target"></iframe>`);
        case '/target': case '/frame-target': return html(`<!doctype html><title>Target</title><p>target ${u.pathname}</p>`);
        case '/go': res.writeHead(302, { location: u.searchParams.get('to') }); return res.end();
        case '/api/me':
          return json({ cookie: req.headers.cookie || '', csrf: req.headers['x-csrftoken'] || '', xrw: req.headers['x-requested-with'] || '', mine: req.headers['x-mine'] || '' });
        case '/api/meta':
          res.writeHead(200, { 'content-type': 'application/x-javascript; charset=utf-8' });
          return res.end('for (;;);{"__ar":1,"payload":{"viewer":"me"}}');
        case '/api/meta-rate':
          res.writeHead(200, { 'content-type': 'application/x-javascript; charset=utf-8' });
          return res.end('for (;;);{"__ar":1,"error":1390008,"errorSummary":"You can\'t use this feature at the moment","errorDescription":"We restrict certain activity to protect our community."}');
        case '/api/login-page':
          return html('<!doctype html><html><head><title>Login • Instagram</title></head><body><form><input name="username"><input type="password" name="password"></form></body></html>');
        case '/api/rate':
          return json({ message: 'Please wait a few minutes before you try again.', status: 'fail' }, 429, { 'retry-after': '120' });
        case '/api/echo':
          return json({ method: req.method, type: req.headers['content-type'] || '', csrf: req.headers['x-csrftoken'] || '', body });
        default:
          res.writeHead(404, { 'content-type': 'text/plain' }); return res.end('not found');
      }
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
    const { port } = server.address();
    resolve({ port, close: () => new Promise((r) => { server.close(r); server.closeAllConnections?.(); }) });
  }));
}

// ---- 1. ledger unit tests ----------------------------------------------------------------------------------------

console.log('ledger');
const L = { home: UNIT_HOME };
fs.writeFileSync(path.join(UNIT_HOME, 'profile.json'), JSON.stringify({ pacing: { 'example.com': { minGapMs: 300, maxPerHour: 3, cooldownMs: 400 } } }));

await test('domainOf folds subdomains to eTLD+1 and keeps IPs and localhost whole', async () => {
  eq(ledger.domainOf('https://pk.indeed.com/jobs?q=x'), 'indeed.com');
  eq(ledger.domainOf('www.instagram.com'), 'instagram.com');
  eq(ledger.domainOf('https://shop.example.co.uk/a'), 'example.co.uk');
  eq(ledger.domainOf('http://127.0.0.1:8080/x'), '127.0.0.1');
  eq(ledger.domainOf('localhost:3000'), 'localhost');
});

await test('profile.json pacing: second submit inside minGapMs is refused, then allowed', async () => {
  eq(ledger.checkDomain('example.com', { kind: 'mutate', agent: 'a', ...L }).ok, true);
  ledger.recordAction('www.example.com', { kind: 'mutate', agent: 'a', ...L });
  const r = ledger.checkDomain('example.com', { kind: 'mutate', agent: 'b', ...L });
  eq(r.ok, false, 'refused');
  has(r.reason, 'refused: example.com pacing limit (next submit in');
  ok(r.retryInMs > 0 && r.retryInMs <= 300, `retryInMs ${r.retryInMs}`);
  eq(ledger.checkDomain('example.com', { kind: 'read', agent: 'b', ...L }).ok, true, 'reads are not paced');
  eq(ledger.checkDomain('other.org', { kind: 'mutate', agent: 'b', ...L }).ok, true, 'a domain without a rule is not paced');
  await sleep(320);
  eq(ledger.checkDomain('example.com', { kind: 'mutate', agent: 'b', ...L }).ok, true, 'after the gap');
});

await test('maxPerHour refuses the next submit once the hour is full', async () => {
  ledger.recordAction('example.com', { kind: 'mutate', agent: 'a', ...L });
  await sleep(320);
  ledger.recordAction('example.com', { kind: 'mutate', agent: 'a', ...L });
  await sleep(320);
  const r = ledger.checkDomain('example.com', { kind: 'mutate', agent: 'a', ...L });
  eq(r.ok, false);
  has(r.reason, 'max 3');
  ok(r.retryInMs > 3500000, `retry in about an hour, got ${r.retryInMs}`);
});

await test('a wall seen by agent A refuses agent B on the same domain, not on another one', async () => {
  const w = ledger.recordWall('www.instagram.com', { agent: 'ig-3', kind: 'captcha recaptcha', cooldownMs: 240000, ...L });
  eq(w.domain, 'instagram.com');
  const r = ledger.checkDomain('instagram.com', { kind: 'read', agent: 'ig-4', ...L });
  eq(r.ok, false);
  has(r.reason, 'refused: instagram.com cooling down 4m (wall seen by agent ig-3');
  eq(ledger.checkDomain('i.instagram.com', { kind: 'mutate', agent: 'ig-3', ...L }).ok, false, 'a real wall refuses the agent that saw it too');
  eq(ledger.checkDomain('indeed.com', { kind: 'mutate', agent: 'ig-4', ...L }).ok, true, 'other domain');
});

await test('a hold lets the holder through and refuses siblings; a real wall replaces it', async () => {
  ledger.holdWall('pk.indeed.com', { agent: 'job-1', ms: 60000, ...L });
  eq(ledger.checkDomain('indeed.com', { agent: 'job-1', ...L }).ok, true, 'holder');
  const r = ledger.checkDomain('indeed.com', { agent: 'job-2', ...L });
  eq(r.ok, false, 'sibling');
  has(r.reason, 'agent job-1 is on a wall there right now');
  eq(ledger.releaseWall('indeed.com', { agent: 'job-2', ...L }), false, 'only the holder releases');
  eq(ledger.releaseWall('indeed.com', { agent: 'job-1', ...L }), true);
  eq(ledger.checkDomain('indeed.com', { agent: 'job-2', ...L }).ok, true, 'released');
  ledger.holdWall('indeed.com', { agent: 'job-1', ms: 60000, ...L });
  ledger.recordWall('indeed.com', { agent: 'job-1', kind: 'captcha turnstile', cooldownMs: 120000, ...L });
  eq(ledger.checkDomain('indeed.com', { agent: 'job-1', ...L }).ok, false, 'the refused holder is cooling down too');
  ledger.holdWall('indeed.com', { agent: 'job-3', ms: 600000, ...L });
  has(ledger.checkDomain('indeed.com', { agent: 'job-3', ...L }).reason, 'wall seen by agent job-1', 'a hold never replaces a wall');
});

await test('cooldowns expire, clearCooldown drops one, both survive a reload from ledger.json', async () => {
  ledger.recordWall('example.com', { agent: 'a', ...L }); // cooldownMs from profile.json: 400
  eq(ledger.checkDomain('example.com', { agent: 'b', ...L }).ok, false);
  const file = JSON.parse(fs.readFileSync(path.join(UNIT_HOME, 'ledger.json'), 'utf8'));
  ok(file.domains['instagram.com']?.cooldown?.agent === 'ig-3', 'persisted to ledger.json');
  ledger._reset(); // a new daemon reading the file
  eq(ledger.checkDomain('instagram.com', { agent: 'x', ...L }).ok, false, 'still cooling after a reload');
  const sum = ledger.ledgerSummary(L);
  ok(sum.cooldowns.some((c) => c.domain === 'instagram.com' && c.agent === 'ig-3'), 'summary lists it');
  ok(sum.pacing.some((p) => p.domain === 'example.com' && p.lastHour >= 3), 'summary has pacing stats');
  has(ledger.ledgerText(L), 'instagram.com');
  eq(ledger.clearCooldown('instagram.com', L), true);
  eq(ledger.checkDomain('instagram.com', { agent: 'x', ...L }).ok, true, 'cleared');
  await sleep(420);
  eq(ledger.checkDomain('example.com', { agent: 'b', ...L }).ok, true, 'expired');
});

await test('recordWall emits a cooldown event on src/events.js when it exists', async () => {
  const ev = await import('../../src/events.js').catch(() => null);
  if (!ev?.recent) { console.log('       (src/events.js not present, skipped)'); return; }
  ledger.recordWall('emit-test.com', { agent: 'e1', cooldownMs: 5000, ...L });
  await sleep(50);
  const got = ev.recent(50).find((e) => (e.type === 'cooldown' || e.event === 'cooldown') && JSON.stringify(e).includes('emit-test.com'));
  ok(got, `no cooldown event in ${JSON.stringify(ev.recent(5)).slice(0, 300)}`);
});

await test('captcha.clear holds the wall for its agent: siblings on that domain are refused, others not', async () => {
  // A page with no widget: clear() finds no box, so a person must take over and the hold stays a while.
  const captcha = await import('../../src/captcha.js');
  const fake = (url) => ({ url: () => url, frames: () => [], isClosed: () => false, evaluate: () => Promise.reject(new Error('fake')), mainFrame: () => null, context: () => ({}) });
  const p = fake('https://jobs.wall-test.com/apply');
  eq(captcha.cooling(p, 'w1'), 0, 'nothing yet');
  const r = await captcha.clear(p, 'recaptcha', { cap: 3500, agent: 'w1' });
  eq(r.ok, false);
  eq(r.tried, false);
  eq(captcha.cooling(p, 'w1'), 0, 'the agent on the wall is let through');
  ok(captcha.cooling(p, 'w2') >= 1, 'a sibling on the same domain is refused');
  has(captcha.coolingWhy(p, 'w2'), 'agent w1 is on a wall there right now');
  eq(captcha.cooling(fake('https://other-site.com/'), 'w2'), 0, 'another domain is open');
  ledger.clearCooldown('wall-test.com');
});

// ---- 2. surf fetch through the CLI -----------------------------------------------------------------------------

const srv = await startServer();
const P = srv.port;
const U = (p) => `http://127.0.0.1:${P}${p}`;
const CLI_HOME = path.join(HOME, 'cli');
fs.mkdirSync(CLI_HOME, { recursive: true });
const ENV = { ...process.env, SURF_HOME: CLI_HOME, SURF_SESSION: '' };
delete ENV.SURF_AGENT;

// json: the CLI's --json output switch. surf fetch also reads it as "expect JSON".
function surf(argv, { json = true } = {}) {
  return new Promise((resolve) => {
    execFile(process.execPath, [CLI, ...argv, ...(json ? ['--json'] : [])], { env: ENV, maxBuffer: 1 << 24, timeout: 120000 }, (err, stdout, stderr) => {
      if (!json) return resolve({ ok: !err, out: stdout.trim(), error: stderr.replace(/^error: /, '').trim() });
      let r;
      try { r = JSON.parse(stdout); } catch { r = { ok: false, error: `unparseable output: ${stdout.slice(0, 200)} ${stderr.slice(0, 200)}` }; }
      resolve(r);
    });
  });
}
const must = (r, msg = '') => { if (!r.ok) throw new Error(`${msg} command failed: ${r.error}`); return r.out; };
const errOf = (r) => { if (r.ok) throw new Error(`expected an error, got ok: ${JSON.stringify(r.out).slice(0, 300)}`); return r.error; };
const ledgerFile = () => { try { return JSON.parse(fs.readFileSync(path.join(CLI_HOME, 'ledger.json'), 'utf8')); } catch { return { domains: {} }; } };

console.log(`\nsurf fetch (fixtures on port ${P}, SURF_HOME ${CLI_HOME})`);
try {
  await test('GET JSON with the tab\'s cookies (HttpOnly too) and auto x-csrftoken / x-requested-with', async () => {
    must(await surf(['open', U('/'), '--agent', 'a1']));
    const d = must(await surf(['fetch', '/api/me', '--agent', 'a1']));
    has(d.cookie, 'csrftoken=tok123');
    has(d.cookie, 'sess=abc', 'HttpOnly cookie sent');
    eq(d.csrf, 'tok123', 'x-csrftoken');
    eq(d.xrw, 'XMLHttpRequest', 'x-requested-with');
  });

  await test('an explicit header wins over the auto one', async () => {
    const d = must(await surf(['fetch', U('/api/me'), '--header', 'X-CSRFToken: mine', '--headers', '{"x-mine":"1"}', '--agent', 'a1']));
    eq(d.csrf, 'mine');
    eq(d.mine, '1');
  });

  await test('Meta "for (;;);" prefix is stripped with --json, and in text mode', async () => {
    const d = must(await surf(['fetch', '/api/meta', '--agent', 'a1']));
    eq(d?.payload?.viewer, 'me');
    const t = await surf(['fetch', '/api/meta', '--agent', 'a1'], { json: false });
    ok(t.ok, t.error);
    has(t.out, '"viewer": "me"');
    has(t.out, 'auto: x-csrftoken');
    const raw = await surf(['fetch', '/api/meta', '--raw', '--agent', 'a1'], { json: false });
    eq(raw.out, '{"__ar":1,"payload":{"viewer":"me"}}');
  });

  await test('HTML login page with --json is a clear error, not "Unexpected token <", and no cooldown', async () => {
    const e = errOf(await surf(['fetch', '/api/login-page', '--agent', 'a1']));
    has(e, 'got HTML');
    has(e, 'status 200');
    has(e, `127.0.0.1:${P}/api/login-page`);
    lacks(e, 'Unexpected token');
    ok(!ledgerFile().domains['127.0.0.1']?.cooldown, 'a login page is not a wall');
  });

  await test('--body-file POST sends the file with its content type and the CSRF header', async () => {
    const f = path.join(HOME, 'body.json');
    fs.writeFileSync(f, '{"hello":"world","n":1}');
    const d = must(await surf(['fetch', '/api/echo', '--method', 'POST', '--body-file', f, '--agent', 'a1']));
    eq(d.method, 'POST');
    eq(d.type, 'application/json');
    eq(d.body, '{"hello":"world","n":1}');
    eq(d.csrf, 'tok123');
    ok(ledgerFile().domains['127.0.0.1']?.actions?.length === 1, 'the POST is recorded for pacing');
  });

  await test('profile.json pacing refuses a second POST inside minGapMs; --force sends it', async () => {
    fs.writeFileSync(path.join(CLI_HOME, 'profile.json'), JSON.stringify({ pacing: { '127.0.0.1': { minGapMs: 60000 } } }));
    const e = errOf(await surf(['fetch', '/api/echo', '--method', 'POST', '--body', 'a=1', '--agent', 'a1']));
    has(e, 'refused: 127.0.0.1 pacing limit (next submit in');
    has(e, '--force');
    const d = must(await surf(['fetch', '/api/echo', '--method', 'POST', '--body', 'a=1', '--force', '--agent', 'a1']));
    eq(d.type, 'application/x-www-form-urlencoded');
    eq(d.body, 'a=1');
    fs.writeFileSync(path.join(CLI_HOME, 'profile.json'), '{}');
  });

  await test('HTTP 429 sets a shared cooldown: agent b1 is refused on that domain, not on another', async () => {
    const e = errOf(await surf(['fetch', '/api/rate', '--agent', 'a1']));
    has(e, 'HTTP 429');
    has(e, 'shared cooldown on 127.0.0.1');
    const cd = ledgerFile().domains['127.0.0.1']?.cooldown;
    ok(cd && cd.agent === 'a1', `cooldown by a1 in ledger.json: ${JSON.stringify(cd)}`);
    const left = cd.until - Date.now();
    ok(left > 100000 && left <= 120000, `Retry-After 120s honoured, got ${left}ms`);
    must(await surf(['open', U('/'), '--agent', 'b1']));
    const r = errOf(await surf(['fetch', '/api/me', '--agent', 'b1']));
    has(r, 'refused: 127.0.0.1 cooling down 2m (wall seen by agent a1');
    must(await surf(['open', `http://localhost:${P}/`, '--agent', 'b1']));
    const d = must(await surf(['fetch', '/api/me', '--agent', 'b1']));
    eq(d.csrf, 'tok123', 'localhost is another domain and still works');
  });

  await test('fetch --ledger lists the cooldown; --ledger clear drops it', async () => {
    const sum = must(await surf(['fetch', '--ledger']));
    ok(sum.cooldowns.some((c) => c.domain === '127.0.0.1' && c.agent === 'a1'), JSON.stringify(sum));
    const t = await surf(['fetch', '--ledger'], { json: false });
    has(t.out, '127.0.0.1');
    has(t.out, 'by a1');
    has(must(await surf(['fetch', '--ledger', 'clear', '127.0.0.1'])), 'cleared');
    const d = must(await surf(['fetch', '/api/me', '--agent', 'a1']));
    eq(d.csrf, 'tok123');
  });

  await test('a Meta rate-limit answer ("We restrict certain activity") records a cooldown', async () => {
    const e = errOf(await surf(['fetch', '/api/meta-rate', '--agent', 'a1']));
    has(e, 'restrict certain activity');
    has(e, 'shared cooldown');
    ok(ledgerFile().domains['127.0.0.1']?.cooldown?.kind === 'rate', JSON.stringify(ledgerFile().domains['127.0.0.1']));
    must(await surf(['fetch', '--ledger', 'clear', '127.0.0.1']));
  });

  await test('a cross-origin call explains CORS and how to make it same-origin', async () => {
    const e = errOf(await surf(['fetch', `http://localhost:${P}/api/me`, '--agent', 'a1']));
    has(e, 'different origin');
    has(e, `surf open http://localhost:${P}/`);
  });
} finally {
  await surf(['stop']);
}

// ---- 3. document domain guard ------------------------------------------------------------------------------------

console.log('\ndocument domain guard');
const { findChrome } = await import('../../src/browser.js');
const { chromium } = await import('playwright-core');
const browser = await chromium.launch({ executablePath: findChrome(), headless: true });
const ctx = await browser.newContext();
const page = await ctx.newPage();
const L127 = (p) => `http://127.0.0.1:${P}${p}`;
const LH = (p) => `http://localhost:${P}${p}`;
const reached = (p, since) => hits.slice(since).some((h) => h.host === `localhost:${P}` && h.path === p);
let guard;
// A blocked click commits Chrome's error page a moment later; a goto racing it gets "interrupted". Retry once.
const go = async (url) => {
  for (let i = 0; ; i++) {
    try { return await page.goto(url); }
    catch (e) { if (i || !/interrupted by another navigation/.test(e.message)) throw e; await sleep(500); }
  }
};
try {
  await test('deny list blocks a typed URL with ERR_BLOCKED_BY_CLIENT', async () => {
    guard = await net.installDocumentDomainGuard(ctx, { denyDomains: ['localhost'] });
    await go(L127('/'));
    const n = hits.length;
    let err = '';
    await page.goto(LH('/target')).catch((e) => { err = e.message; });
    has(err, 'ERR_BLOCKED_BY_CLIENT');
    ok(!reached('/target', n), 'the server never saw the request');
    ok(guard.blocked.some((b) => b.url === LH('/target') && /deny list/.test(b.reason)), JSON.stringify(guard.blocked));
  });

  await test('a redirect to a denied domain is blocked', async () => {
    const n = hits.length;
    await go(L127(`/go?to=${encodeURIComponent(LH('/target'))}`)).catch(() => {});
    ok(hits.slice(n).some((h) => h.path === '/go'), 'the redirect itself ran');
    ok(!reached('/target', n), 'the redirect target was never fetched');
  });

  await test('a click to a denied domain is blocked; same-domain clicks and frames still load', async () => {
    await go(L127('/'));
    let n = hits.length;
    await page.click('#away');
    await sleep(600);
    ok(!reached('/target', n), 'clicked link not fetched');
    await go(L127('/'));
    await Promise.all([page.waitForURL(L127('/target')), page.click('#near')]);
    n = hits.length;
    await go(L127('/framed'));
    await sleep(500);
    ok(reached('/frame-target', n), 'a localhost iframe is not a top-level navigation and loads');
  });

  await test('mode "stay" keeps the tab on its page', async () => {
    guard.update({ mode: 'stay' });
    try {
      await go(L127('/'));
      const n = hits.length;
      await page.click('#away', { timeout: 5000 });
      await sleep(600);
      eq(page.url(), L127('/'));
      eq(await page.evaluate(() => document.getElementById('away') !== null), true, 'still the same document');
      ok(!reached('/target', n), 'not fetched');
    } finally { guard.update({ mode: 'fail' }); }
  });

  await test('allow list: only listed domains load', async () => {
    const again = await net.installDocumentDomainGuard(ctx, { denyDomains: [], allowDomains: ['127.0.0.1'] });
    ok(again.rules === guard.rules, 'installing again updates the same guard');
    await go(L127('/target'));
    let err = '';
    await page.goto(LH('/target')).catch((e) => { err = e.message; });
    has(err, 'ERR_BLOCKED_BY_CLIENT');
    has(guard.blocked[guard.blocked.length - 1].reason, 'not on the allow list');
  });

  await test('ledger: a cooldown seen by agent a blocks agent b\'s navigation to that domain', async () => {
    guard.update({ allowDomains: [], ledger: true, agentOf: () => 'b' });
    ledger.recordWall('localhost', { agent: 'a', cooldownMs: 60000, kind: 'captcha turnstile' });
    let err = '';
    await page.goto(LH('/target')).catch((e) => { err = e.message; });
    has(err, 'ERR_BLOCKED_BY_CLIENT');
    has(guard.blocked[guard.blocked.length - 1].reason, 'refused: localhost cooling down');
    await go(L127('/target')); // other domain still fine
    guard.update({ agentOf: () => 'a' });
    ledger.holdWall('localhost', { agent: 'a', ms: 60000 });
    ledger.clearCooldown('localhost');
    ledger.holdWall('localhost', { agent: 'a', ms: 60000 });
    await page.goto(LH('/target')); // the holder goes through
    ledger.clearCooldown('localhost');
  });

  await test('remove() lets everything through again', async () => {
    guard.update({ denyDomains: ['localhost'] });
    await guard.remove();
    const n = hits.length;
    await page.goto(LH('/target'));
    ok(reached('/target', n), 'loaded after remove');
  });
} finally {
  await browser.close().catch(() => {});
  await srv.close();
}

console.log(`\n${pass} passed, ${failed} failed${failures.length ? ': ' + failures.join('; ') : ''}`);
try { fs.rmSync(HOME, { recursive: true, force: true }); } catch {}
process.exitCode = failed ? 1 : 0;
