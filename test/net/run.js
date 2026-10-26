// End-to-end test for src/net.js: route, unroute, routes, body, har, request.
// Own fixture server, own temp SURF_HOME, drives the real CLI (node bin/surf.js).
//   node test/net/run.js
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startServer } from './serve.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const CLI = path.join(ROOT, 'bin', 'surf.js');
const HOME = path.join(os.tmpdir(), `surf-net-test-${process.pid}`);
const ENV = { ...process.env, SURF_HOME: HOME, SURF_SESSION: '' };
const TMP = path.join(HOME, 'files');

function surf(argv) {
  return new Promise((resolve) => {
    execFile(process.execPath, [CLI, ...argv, '--json'], { env: ENV, maxBuffer: 1 << 24, timeout: 120000 }, (err, stdout, stderr) => {
      let r;
      try { r = JSON.parse(stdout); } catch { r = { ok: false, error: `unparseable output: ${stdout.slice(0, 200)} ${stderr.slice(0, 200)}` }; }
      resolve(Array.isArray(r) ? { ok: r.every((x) => x.ok), results: r } : r);
    });
  });
}
const S = (argv) => surf(argv);

let pass = 0, failed = 0;
const failures = [];
async function test(name, fn) {
  try { await fn(); pass++; console.log(`  ok   ${name}`); }
  catch (e) { failed++; failures.push(name); console.log(`  FAIL ${name}\n       ${String(e.message).split('\n').join('\n       ')}`); }
}
const must = (r, msg = '') => { if (!r.ok) throw new Error(`${msg} command failed: ${r.error}`); return r.out; };
const has = (s, sub, msg = '') => { if (!String(s).includes(sub)) throw new Error(`${msg} expected ${JSON.stringify(String(s).slice(0, 400))} to contain ${JSON.stringify(sub)}`); };
const lacks = (s, sub, msg = '') => { if (String(s).includes(sub)) throw new Error(`${msg} expected ${JSON.stringify(String(s).slice(0, 400))} not to contain ${JSON.stringify(sub)}`); };
const errOf = (r) => { if (r.ok) throw new Error(`expected an error, got ok: ${JSON.stringify(r.out).slice(0, 200)}`); return r.error; };
const ev = async (js) => must(await S(['eval', js]));
const outText = () => ev('document.getElementById("out").textContent');
// The page fetches /api/users on load; wait until #out has left "loading".
async function reloadOut() {
  must(await S(['reload']));
  for (let i = 0; i < 40; i++) {
    const t = await outText();
    if (t !== 'loading') return t;
    await new Promise((r) => setTimeout(r, 50));
  }
  return outText();
}

fs.mkdirSync(TMP, { recursive: true });
const srv = await startServer();
const U = (p) => `${srv.url}${p}`;
console.log(`fixtures at ${srv.url}, SURF_HOME ${HOME}\n`);

try {
  await test('routes lists nothing at first', async () => {
    must(await S(['open', U('/page.html')]));
    has(must(await S(['routes'])), 'no routes');
  });

  await test('route --body mocks a JSON API and reports content type', async () => {
    const out = must(await S(['route', '**/api/users', '--body', '{"users":["mock"]}']));
    has(out, '200 application/json'); has(out, 'tab');
    has(await reloadOut(), '"mock"');
  });

  await test('body shows the mocked response', async () => {
    const out = must(await S(['body', '/api/users']));
    has(out, '200 GET'); has(out, 'application/json'); has(out, '"mock"');
  });

  await test('route --status 404 (space form) and hits count', async () => {
    must(await S(['route', '**/api/users', '--status', '404', '--body', 'nope']));
    has(await reloadOut(), 'nope');
    const st = await ev('fetch("/api/users").then(r => r.status)');
    if (String(st) !== '404') throw new Error(`status ${st}`);
    const list = must(await S(['routes']));
    has(list, '404 text/plain'); has(list, 'hits 2');
    // Same pattern replaced, not stacked.
    if ((list.match(/api\/users/g) || []).length !== 1) throw new Error(`route stacked: ${list}`);
  });

  await test('substring route mocks a cross-origin host with CORS', async () => {
    must(await S(['route', 'mock.surf.test/v1', '--body={"cross":true}', '--header', 'X-Mock: yes']));
    const r = await ev('fetch("http://mock.surf.test/v1/thing", { credentials: "include" }).then(async r => r.headers.get("x-mock") + " " + await r.text())');
    has(r, 'yes'); has(r, '"cross":true');
  });

  await test('route --abort fails matching requests', async () => {
    must(await S(['route', '**/api/echo', '--abort']));
    const r = await ev('fetch("/api/echo").then(() => "loaded", e => "blocked " + e.name)');
    has(r, 'blocked');
  });

  await test('route --body-file and --type', async () => {
    const f = path.join(TMP, 'mock.html');
    fs.writeFileSync(f, '<b>from file</b>');
    must(await S(['route', '**/api/file', '--body-file', f]));
    const r = await ev('fetch("/api/file").then(async r => r.headers.get("content-type") + " " + await r.text())');
    has(r, 'text/html'); has(r, 'from file');
    must(await S(['route', '**/api/typed', '--body', 'a,b', '--type', 'text/csv']));
    has(await ev('fetch("/api/typed").then(r => r.headers.get("content-type"))'), 'text/csv');
  });

  await test('routes follow new tabs', async () => {
    must(await S(['route', '**/api/users', '--body', '{"users":["newtab"]}']));
    must(await S(['tab', 'new']));
    must(await S(['open', U('/page.html')]));
    for (let i = 0; i < 40 && (await outText()) === 'loading'; i++) await new Promise((r) => setTimeout(r, 50));
    has(await outText(), 'newtab');
    must(await S(['tab', 'close']));
  });

  await test('routes coexist with fast mode on and off', async () => {
    must(await S(['fast', 'text']));
    has(await reloadOut(), 'newtab');
    must(await S(['fast', 'off']));
    has(await reloadOut(), 'newtab');
    must(await S(['fast', 'lite']));
    must(await S(['route', '**/api/users', '--body', '{"users":["after-fast"]}']));
    has(await reloadOut(), 'after-fast');
    must(await S(['fast', 'off']));
  });

  await test('unroute one pattern, then all', async () => {
    has(must(await S(['unroute', '**/api/echo'])), 'removed 1 route');
    has(await ev('fetch("/api/echo").then(r => r.json()).then(j => j.method)'), 'GET');
    has(errOf(await S(['unroute', '**/nothing'])), 'no route');
    has(must(await S(['unroute'])), 'removed');
    has(must(await S(['routes'])), 'no routes');
    has(await reloadOut(), '"real"');
  });

  await test('body --max caps, --out saves, misses explain', async () => {
    await ev('fetch("/api/big").then(r => r.text()).then(t => t.length)');
    const out = must(await S(['body', '/api/big', '--max', '100']));
    has(out, 'more characters');
    if (out.length > 400) throw new Error(`not capped: ${out.length}`);
    const f = path.join(TMP, 'big.json');
    has(must(await S(['body', '/api/big', '--out', f])), 'saved');
    if (fs.readFileSync(f, 'utf8').length < 10000) throw new Error('saved body too short');
    has(errOf(await S(['body', '/nowhere-at-all'])), 'surf network');
    has(errOf(await S(['body'])), 'usage');
  });

  await test('har start, traffic, har stop writes HAR 1.2 with bodies', async () => {
    has(must(await S(['har'])), 'off');
    has(must(await S(['har', 'start'])), 'recording');
    await reloadOut();
    has(must(await S(['har'])), 'recording');
    const f = path.join(TMP, 'run.har');
    const out = must(await S(['har', 'stop', f]));
    has(out, 'saved'); has(out, 'private');
    const har = JSON.parse(fs.readFileSync(f, 'utf8'));
    if (har.log.version !== '1.2') throw new Error('bad version');
    const e = har.log.entries.find((x) => x.request.url.endsWith('/api/users'));
    if (!e) throw new Error(`no /api/users entry in ${har.log.entries.map((x) => x.request.url).join(', ')}`);
    if (e.response.status !== 200) throw new Error(`status ${e.response.status}`);
    has(e.response.content.text, '"real"');
    has(errOf(await S(['har', 'stop', f])), 'not recording');
  });

  await test('request shares browser cookies, relative url, headers', async () => {
    await ev('document.cookie = "tok=xyz; path=/"');
    const out = must(await S(['request', '/api/echo', '--header', 'X-Test: 7']));
    has(out, '200 OK'); has(out, 'GET'); has(out, 'tok=xyz'); has(out, '"test":"7"');
  });

  await test('request POST with JSON data', async () => {
    const out = must(await S(['request', 'POST', U('/api/echo'), '--data', '{"a":1}']));
    has(out, '"method":"POST"'); has(out, 'application/json'); has(out, '{\\"a\\":1}');
  });

  await test('request stores set-cookie in the browser jar', async () => {
    const out = must(await S(['request', U('/api/login')]));
    has(out, 'set-cookie: sess');
    has(must(await S(['cookies'])), 'sess=s3cret');
  });

  await test('request errors say how to fix', async () => {
    has(errOf(await S(['request'])), 'usage');
    has(errOf(await S(['request', 'http://127.0.0.1:1/x'])), 'failed');
    has(errOf(await S(['route', '**/x', '--status=999'])), '100 to 599');
    has(errOf(await S(['route', '**/x', '--body-file', path.join(TMP, 'missing.json')])), 'not found');
    has(errOf(await S(['route', '**/x', '--status'])), 'needs a value');
    has(errOf(await S(['request', '/api/echo', '--data'])), 'needs a value');
  });
} finally {
  await S(['stop']);
  await srv.close();
}

console.log(`\n${pass} passed, ${failed} failed${failed ? `: ${failures.join(', ')}` : ''}`);
try { fs.rmSync(HOME, { recursive: true, force: true, maxRetries: 5 }); } catch {}
process.exit(failed ? 1 : 0);
