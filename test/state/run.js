// End-to-end test for src/state.js: state save/load, cookie-set/rm, storage-set/rm/clear.
// Own fixture server, own temp SURF_HOME, drives the real CLI (node bin/surf.js).
//   node test/state/run.js
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startServer } from '../net/serve.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const CLI = path.join(ROOT, 'bin', 'surf.js');
const HOME = path.join(os.tmpdir(), `surf-state-test-${process.pid}`);
const ENV = { ...process.env, SURF_HOME: HOME, SURF_SESSION: '' };
const TMP = path.join(HOME, 'files');

function S(argv) {
  return new Promise((resolve) => {
    execFile(process.execPath, [CLI, ...argv, '--json'], { env: ENV, maxBuffer: 1 << 24, timeout: 120000 }, (err, stdout, stderr) => {
      let r;
      try { r = JSON.parse(stdout); } catch { r = { ok: false, error: `unparseable output: ${stdout.slice(0, 200)} ${stderr.slice(0, 200)}` }; }
      resolve(Array.isArray(r) ? { ok: r.every((x) => x.ok), results: r } : r);
    });
  });
}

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

fs.mkdirSync(TMP, { recursive: true });
const srv = await startServer();
const U = (p) => `${srv.url}${p}`;
const OTHER = `http://localhost:${srv.port}`; // a second origin on the same server
console.log(`fixtures at ${srv.url}, SURF_HOME ${HOME}\n`);

try {
  await test('storage-set writes localStorage the page reads on reload', async () => {
    must(await S(['open', U('/store.html')]));
    has(await outText(), 'token=null');
    has(must(await S(['storage-set', 'token', 'abc'])), 'localStorage token set');
    must(await S(['reload']));
    has(await outText(), 'token=abc');
    has(must(await S(['storage'])), 'token = abc');
  });

  await test('storage-set --session, storage-rm, storage-clear', async () => {
    has(must(await S(['storage-set', 'tab', 'one', '--session-storage'])), 'sessionStorage tab set');
    has(await ev('sessionStorage.getItem("tab")'), 'one');
    has(must(await S(['storage-rm', 'tab', '--ss'])), 'removed sessionStorage tab');
    has(must(await S(['storage-rm', 'token'])), 'removed localStorage token');
    has(errOf(await S(['storage-rm', 'token'])), 'no localStorage key');
    must(await S(['storage-set', 'a', '1'])); must(await S(['storage-set', 'b', '2']));
    has(must(await S(['storage-clear'])), 'cleared 2 localStorage keys');
    has(errOf(await S(['storage-set', 'onlykey'])), 'usage');
  });

  await test('cookie-set on the current page, name=value form', async () => {
    has(must(await S(['cookie-set', 'flavor', 'oat'])), 'set cookie flavor on 127.0.0.1/');
    has(must(await S(['cookie-set', 'size=large'])), 'set cookie size');
    const c = must(await S(['cookies']));
    has(c, 'flavor=oat'); has(c, 'size=large');
    has(await ev('document.cookie'), 'flavor=oat');
  });

  await test('cookie-set with --domain, --path, --expires, --httponly, --samesite', async () => {
    const out = must(await S(['cookie-set', 'sid', 'x1', '--domain', '127.0.0.1', '--path', '/', '--expires', '30d', '--httponly', '--samesite', 'Lax']));
    has(out, 'httpOnly'); has(out, 'Lax'); has(out, 'expires');
    const c = must(await S(['cookies']));
    has(c, 'sid=x1'); has(c, 'httpOnly'); has(c, 'expires 20');
    lacks(await ev('document.cookie'), 'sid=');
  });

  await test('cookie-set errors say how to fix', async () => {
    has(errOf(await S(['cookie-set', 'a', 'b', '--samesite', 'None'])), 'needs --secure');
    has(errOf(await S(['cookie-set', 'a', 'b', '--expires', 'soonish'])), 'not a time');
    has(errOf(await S(['cookie-set', 'a', 'b', '--samesite', 'Weird'])), 'Strict, Lax or None');
    has(errOf(await S(['cookie-set'])), 'usage');
    has(errOf(await S(['cookie-set', 'a=b', '--domain'])), 'needs a value');
  });

  await test('cookie-rm removes by name', async () => {
    has(must(await S(['cookie-rm', 'size'])), 'removed 1 cookie');
    lacks(must(await S(['cookies'])), 'size=');
    has(errOf(await S(['cookie-rm', 'size'])), 'no cookie named size');
  });

  const file = path.join(TMP, 'login.json');
  await test('state save writes storageState JSON and warns', async () => {
    must(await S(['storage-set', 'token', 'saved']));
    must(await S(['storage-set', 'tabonly', 'yes', '--session-storage']));
    const out = must(await S(['state', 'save', file, '--session-storage']));
    has(out, 'private'); has(out, 'localStorage key'); has(out, srv.url);
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!j.cookies.some((c) => c.name === 'flavor' && c.value === 'oat')) throw new Error('flavor cookie missing');
    if (!j.cookies.some((c) => c.name === 'sid' && c.httpOnly)) throw new Error('httpOnly cookie missing');
    const o = j.origins.find((x) => x.origin === srv.url);
    if (!o || !o.localStorage.some((x) => x.name === 'token' && x.value === 'saved')) throw new Error(`localStorage missing: ${JSON.stringify(j.origins)}`);
    if (!o.sessionStorage?.some((x) => x.name === 'tabonly')) throw new Error('sessionStorage missing with --session-storage');
  });

  await test('state load restores cookies and localStorage with no tab on the origin', async () => {
    must(await S(['cookies', 'clear']));
    must(await S(['storage-clear']));
    must(await S(['open', 'about:blank']));
    const out = must(await S(['state', 'load', file]));
    has(out, 'loaded'); has(out, 'cookie'); has(out, srv.url);
    has(must(await S(['tabs'])), 'about:blank');
    lacks(must(await S(['tabs'])), ' 2  ', 'temp tab left open');
    must(await S(['open', U('/store.html')]));
    has(await outText(), 'token=saved');
    has(must(await S(['cookies'])), 'flavor=oat');
  });

  await test('state load takes a Playwright storageState file for another origin', async () => {
    const pw = path.join(TMP, 'pw.json');
    fs.writeFileSync(pw, JSON.stringify({
      cookies: [{ name: 'pw', value: 'yes', domain: 'localhost', path: '/', expires: -1, httpOnly: false, secure: false, sameSite: 'Lax' }],
      origins: [{ origin: OTHER, localStorage: [{ name: 'token', value: 'from-playwright' }] }],
    }));
    has(must(await S(['state', 'load', pw])), OTHER);
    must(await S(['open', `${OTHER}/store.html`]));
    has(await outText(), 'token=from-playwright');
    has(await ev('document.cookie'), 'pw=yes');
  });

  await test('state errors say how to fix', async () => {
    has(errOf(await S(['state'])), 'usage');
    has(errOf(await S(['state', 'load', path.join(TMP, 'nope.json')])), 'state save');
    const bad = path.join(TMP, 'bad.json');
    fs.writeFileSync(bad, '{"hello":1}');
    has(errOf(await S(['state', 'load', bad])), 'not a storage state file');
    must(await S(['open', 'about:blank']));
    has(errOf(await S(['state', 'save', path.join(TMP, 'x.json')])), '--all');
    has(must(await S(['state', 'save', path.join(TMP, 'all.json'), '--all'])), 'cookie');
    has(errOf(await S(['storage-set', 'k', 'v'])), 'surf open');
  });
} finally {
  await S(['stop']);
  await srv.close();
}

console.log(`\n${pass} passed, ${failed} failed${failed ? `: ${failures.join(', ')}` : ''}`);
try { fs.rmSync(HOME, { recursive: true, force: true, maxRetries: 5 }); } catch {}
process.exit(failed ? 1 : 0);
