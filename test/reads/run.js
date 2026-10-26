// End-to-end test for src/reads.js (get, is, count). Own fixture server, own temp SURF_HOME.
//   node test/reads/run.js
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const CLI = path.join(ROOT, 'bin', 'surf.js');
const HOME = path.join(os.tmpdir(), `surf-reads-test-${process.pid}`);
const ENV = { ...process.env, SURF_HOME: HOME, SURF_SESSION: '', SURF_PROFILE: '' };

const PAGE = `<!doctype html><title>Reads</title>
<style>#hid{display:none} .big{font-size:20px;color:rgb(255,0,0)} #box{position:absolute;left:10px;top:20px;width:100px;height:50px;margin:0}</style>
<h1 id="h">Hello <b>reads</b></h1>
<a id="link" href="/next" data-x="7">Next page</a>
<input id="name" value="Ada">
<input id="cb" type="checkbox" checked>
<input id="cb2" type="checkbox">
<input id="ro" value="fixed" readonly>
<button id="off" disabled>Off</button>
<button id="on">On</button>
<select id="sel"><option value="a">A</option><option value="b" selected>B</option></select>
<textarea id="ta">multi
line</textarea>
<div id="ed" contenteditable="true">editable text</div>
<p id="hid">hidden text</p>
<p class="big">one</p><p class="big">two</p><p class="big">three</p>
<div id="box"></div>
<fieldset disabled><input id="inset"></fieldset>`;

const server = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(PAGE); });
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const U = `http://127.0.0.1:${server.address().port}/`;

function surf(argv) {
  const t0 = Date.now();
  return new Promise((resolve) => {
    execFile(process.execPath, [CLI, ...argv, '--json'], { env: ENV, maxBuffer: 1 << 24, timeout: 120000 }, (err, stdout, stderr) => {
      let r;
      try { r = JSON.parse(stdout); } catch { r = { ok: false, error: `unparseable output: ${stdout.slice(0, 200)} ${stderr.slice(0, 200)}` }; }
      r = Array.isArray(r) ? r[r.length - 1] : r;
      r.exit = err ? err.code : 0;
      r.wall = Date.now() - t0;
      resolve(r);
    });
  });
}
const split = (line) => (line.match(/"(?:[^"\\]|\\.)*"|\S+/g) || []).map((w) => (w.startsWith('"') ? JSON.parse(w) : w));
const S = (cmd) => surf(Array.isArray(cmd) ? cmd : split(cmd));

let pass = 0, failed = 0;
const failures = [], times = [];
async function test(name, fn) {
  try { await fn(); pass++; console.log(`  ok   ${name}`); }
  catch (e) { failed++; failures.push(name); console.log(`  FAIL ${name}\n       ${String(e.message).split('\n').join('\n       ')}`); }
}
const must = (r, msg = '') => { if (!r.ok) throw new Error(`${msg} command failed: ${r.error}`); if (r.exit) throw new Error(`${msg} exit code ${r.exit} on success`); times.push(r.ms); return r.out; };
const has = (s, sub, msg = '') => { if (!String(s).includes(sub)) throw new Error(`${msg} expected ${JSON.stringify(String(s).slice(0, 300))} to contain ${JSON.stringify(sub)}`); };
const eq = (a, b, msg = '') => { if (a !== b) throw new Error(`${msg} expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`); };
const errOf = (r) => { if (r.ok) throw new Error(`expected an error, got ok: ${JSON.stringify(r.out).slice(0, 200)}`); if (!r.exit) throw new Error('error but exit code 0'); return r.error; };
const out = async (cmd) => must(await S(cmd), cmd);

console.log(`fixture at ${U}, SURF_HOME ${HOME}\n`);
try {
  must(await S(['open', U]));

  await test('get text, value, attr, html', async () => {
    eq(await out('get text #h'), 'Hello reads');
    eq(await out('get value #name'), 'Ada');
    eq(await out('get value #sel'), 'b');
    eq(await out('get value #ta'), 'multi\nline');
    eq(await out('get value #ed'), 'editable text');
    eq(await out('get attr href #link'), '/next');
    eq(await out('get attr data-x #link'), '7');
    eq(await out('get attr nope #link'), 'null');
    eq(await out('get html #h'), '<h1 id="h">Hello <b>reads</b></h1>');
    eq(await out('get html #h --inner'), 'Hello <b>reads</b>');
    eq(await out('get title'), 'Reads');
    has(await out('get url'), U);
    has(errOf(await S('get value #h')), 'has no value');
  });

  await test('get box and styles', async () => {
    eq(await out('get box #box'), 'x=10 y=20 w=100 h=50');
    has(await out('get box #hid'), 'zero size');
    const st = await out('get styles .big font-size color');
    eq(st, 'font-size: 20px\ncolor: rgb(255, 0, 0)');
    has(await out('get styles #h'), 'display: block');
  });

  await test('refs from a snapshot work, both attr orders', async () => {
    const snap = await out('snap');
    const m = /@(e\d+)\s+link\s+"Next page"/.exec(snap);
    if (!m) throw new Error('no ref for Next page link in snapshot:\n' + snap.slice(0, 500));
    const ref = '@' + m[1];
    eq(await out(`get text ${ref}`), 'Next page');
    eq(await out(`get attr href ${ref}`), '/next');
    eq(await out(`get attr ${ref} href`), '/next', 'agent-browser order');
    eq(await out(`is visible ${ref}`), 'true');
    eq(await out(`count ${ref}`), '1');
    has(errOf(await S('get text @e999')), 'surf snap');
  });

  await test('is visible/hidden/enabled/checked/editable/focused print true or false', async () => {
    eq(await out('is visible #h'), 'true');
    eq(await out('is visible #hid'), 'false');
    eq(await out('is visible #does-not-exist'), 'false', 'missing element is not visible');
    eq(await out('is hidden #hid'), 'true');
    eq(await out('is enabled #on'), 'true');
    eq(await out('is enabled #off'), 'false');
    eq(await out('is disabled #off'), 'true');
    eq(await out('is enabled #inset'), 'false', 'disabled fieldset');
    eq(await out('is checked #cb'), 'true');
    eq(await out('is checked #cb2'), 'false');
    eq(await out('is editable #name'), 'true');
    eq(await out('is editable #ro'), 'false');
    eq(await out('is focused #name'), 'false');
    must(await S('focus #name'));
    eq(await out('is focused #name'), 'true');
  });

  await test('count', async () => {
    eq(await out('count .big'), '3');
    eq(await out('count p'), '4');
    eq(await out('count .none'), '0');
    eq(await out(['count', 'text=two']), '1');
    eq(await out(['count', 'role=button']), '2');
  });

  await test('errors say how to fix it', async () => {
    has(errOf(await S('get text #nope --timeout 300')), 'no element matches "#nope"');
    has(errOf(await S('is checked #on')), 'not a checkbox');
    has(errOf(await S('is enabled #nope --timeout 300')), 'no element matches');
    has(errOf(await S('get')), 'usage: surf get');
    has(errOf(await S('get colour #h')), 'unknown "get colour"');
    has(errOf(await S('is pretty #h')), 'unknown "is pretty"');
    has(errOf(await S('get attr href')), 'usage: surf get attr');
    has(errOf(await S('count')), 'usage: surf count');
    has(errOf(await S(['count', 'div[[['])), 'selector');
  });

  times.sort((a, b) => a - b);
  console.log(`\n  daemon ms per read: min ${times[0]} median ${times[times.length >> 1]} max ${times[times.length - 1]} (n=${times.length})`);
} finally {
  await S('stop');
  server.close();
}

console.log(`\n${pass} passed, ${failed} failed${failed ? `: ${failures.join(', ')}` : ''}`);
try { fs.rmSync(HOME, { recursive: true, force: true, maxRetries: 5 }); } catch {}
process.exit(failed ? 1 : 0);
