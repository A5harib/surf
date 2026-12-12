// End-to-end test for src/commands.js. Starts a fixture server, drives the real CLI
// (node bin/surf.js) against its own SURF_HOME and prints pass/fail plus latency.
//   node test/commands/run.js
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startServer } from './serve.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const CLI = path.join(ROOT, 'bin', 'surf.js');
const HOME = path.join(os.tmpdir(), `surf-cmd-test-${process.pid}`);
const ENV = { ...process.env, SURF_HOME: HOME, SURF_SESSION: '' };

// Async on purpose: the fixture server lives in this process and must keep answering.
function surf(argv) {
  const t0 = Date.now();
  return new Promise((resolve) => {
    execFile(process.execPath, [CLI, ...argv, '--json'], { env: ENV, maxBuffer: 1 << 24, timeout: 120000 }, (err, stdout, stderr) => {
      const wall = Date.now() - t0;
      let r;
      try { r = JSON.parse(stdout); } catch { r = { ok: false, error: `unparseable output: ${stdout.slice(0, 200)} ${stderr.slice(0, 200)}` }; }
      resolve(Array.isArray(r) ? { ok: r.every((x) => x.ok), results: r, wall, ms: r.reduce((a, x) => a + (x.ms || 0), 0) } : { ...r, wall });
    });
  });
}
// "click #a" -> args, honouring double quotes. Pass an array to skip splitting.
const split = (line) => (line.match(/"(?:[^"\\]|\\.)*"|\S+/g) || []).map((w) => (w.startsWith('"') ? JSON.parse(w) : w));
const lat = [];
async function S(cmd, label) {
  const r = await surf(Array.isArray(cmd) ? cmd : split(cmd));
  lat.push({ label: label || (Array.isArray(cmd) ? cmd[0] : split(cmd)[0]), ms: r.ms, wall: r.wall });
  return r;
}

let pass = 0, failed = 0;
const failures = [];
async function test(name, fn) {
  try { await fn(); pass++; console.log(`  ok   ${name}`); }
  catch (e) { failed++; failures.push(name); console.log(`  FAIL ${name}\n       ${String(e.message).split('\n').join('\n       ')}`); }
}
const must = (r, msg = '') => { if (!r.ok) throw new Error(`${msg} command failed: ${r.error}`); return r.out; };
const has = (s, sub, msg = '') => { if (!String(s).includes(sub)) throw new Error(`${msg} expected ${JSON.stringify(String(s).slice(0, 300))} to contain ${JSON.stringify(sub)}`); };
const match = (s, re, msg = '') => { if (!re.test(s)) throw new Error(`${msg} expected ${JSON.stringify(String(s).slice(0, 300))} to match ${re}`); };
const eq = (a, b, msg = '') => { if (a !== b) throw new Error(`${msg} expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`); };
const lt = (a, b, msg = '') => { if (!(a < b)) throw new Error(`${msg} expected ${a} < ${b}`); };
const errOf = (r) => { if (r.ok) throw new Error(`expected an error, got ok: ${JSON.stringify(r.out).slice(0, 200)}`); return r.error; };
const ev = async (js) => must(await S(['eval', js], 'eval'));
// Snapshots may put several refs on one line, so match "@e5 role "name"" rather than the line.
const refOf = (snapText, label) => {
  const m = new RegExp(String.raw`@((?:f\d+)?e\d+)\s+[^\]"]*"[^"]*` + label).exec(snapText);
  if (!m) throw new Error(`no ref for "${label}" in snapshot`);
  return '@' + m[1];
};

const srv = await startServer();
const U = (p) => `${srv.url}${p}`;
console.log(`fixtures at ${srv.url}, SURF_HOME ${HOME}\n`);

try {
  await test('open reports title and url', async () => {
    const out = must(await S(['open', U('/actions.html')]));
    has(out, 'Actions'); has(out, '/actions.html');
  });

  await test('click without navigation returns ok, fast', async () => {
    const times = [];
    for (let i = 0; i < 5; i++) {
      const r = await S('click #count-btn', 'click (no nav)');
      eq(must(r), 'ok'); times.push(r.ms);
    }
    eq(await ev('document.getElementById("count").textContent'), '5');
    console.log('       click times', times.join(','));
    times.sort((a, b) => a - b);
    lt(times[2], 300, `median daemon latency ${times.join(',')}ms`);
  });

  await test('snap lists refs', async () => {
    const out = must(await S('snap'));
    has(out, '@e'); has(out, 'Count');
  });

  await test('--snap and --diff after an action', async () => {
    const a = must(await S('click #count-btn --snap'));
    has(a, '@e');
    const b = must(await S('click #count-btn --diff'));
    if (!b || b === 'ok') throw new Error('--diff returned nothing');
  });

  await test('alert is accepted and reported', async () => {
    const out = must(await S('click #alert-btn'));
    has(out, 'dialog alert "Hello alert" accepted');
    eq(await ev('document.getElementById("result").textContent'), 'alert closed');
  });

  await test('confirm accepted by default, dismiss policy applies once', async () => {
    has(must(await S('click #confirm-btn')), 'dialog confirm "Delete everything?" accepted');
    eq(await ev('document.getElementById("result").textContent'), 'confirm: true');
    has(must(await S('dialog dismiss')), 'dismiss');
    has(must(await S('click #confirm-btn')), 'dismissed');
    eq(await ev('document.getElementById("result").textContent'), 'confirm: false');
    has(must(await S('click #confirm-btn')), 'accepted'); // back to default
  });

  await test('prompt answers with given text', async () => {
    must(await S('dialog accept Bob'));
    has(must(await S('click #prompt-btn')), 'accepted with "Bob"');
    eq(await ev('document.getElementById("result").textContent'), 'prompt: Bob');
  });

  await test('target=_blank link opens tab 2 and becomes current', async () => {
    const out = must(await S('click #blank-link'));
    match(out, /^opened new tab 2 -> .*\/popup\.html/);
    eq(await ev('document.title'), 'Popup');
    const tabs = must(await S('tabs'));
    match(tabs, /^ {2}1 .*actions\.html/m); match(tabs, /^\* 2 .*popup\.html/m);
  });

  await test('tab switch and close are 1-based and fast', async () => {
    has(errOf(await S('tab 0')), 'numbered from 1');
    has(must(await S('tab 1')), 'Actions');
    const r = await S('tab close 2', 'tab close');
    const out = must(r);
    if (/popup/.test(out)) throw new Error('popup tab still listed');
    lt(r.ms, 1000, 'tab close daemon ms');
    eq(await ev('document.title'), 'Actions');
  });

  await test('window.open popup', async () => {
    match(must(await S('click #open-btn')), /^opened new tab 2 -> .*popup\.html/);
    must(await S('tab close 2'));
  });

  await test('downloads: download attribute and attachment header', async () => {
    const a = must(await S('click #dl-link'));
    const m = /download -> (.+)/.exec(a);
    if (!m) throw new Error(`no download line in ${a}`);
    eq(fs.readFileSync(m[1], 'utf8'), 'plain download body\n');
    has(m[1], path.join(HOME, 'downloads'));
    const b = must(await S('click #dl-attach'));
    match(b, /download -> .*report\.txt/);
    eq(await ev('location.pathname'), '/actions.html', 'download must not navigate');
  });

  await test('navigation link reports navigated -> url', async () => {
    match(must(await S('click #nav-link')), /^navigated -> .*\/welcome\.html\?email=nav@x\.co/);
    must(await S('back'));
  });

  await test('pushState change counts as navigated', async () => {
    match(must(await S('click #push-btn')), /^navigated -> .*spa=1/);
    must(await S(['open', U('/actions.html')]));
  });

  await test('covered button falls back to a js click and says so', async () => {
    const out = must(await S('click #covered'));
    has(out, 'js click'); has(out, '<div#overlay>');
    eq(await ev('document.getElementById("result").textContent'), 'covered clicked');
  });

  await test('offscreen button scrolls into view', async () => {
    eq(must(await S('click #offscreen')), 'ok');
    eq(await ev('document.getElementById("result").textContent'), 'far clicked');
  });

  await test('clear errors: disabled, hidden, missing, invalid role', async () => {
    has(errOf(await S('click #disabled-btn --timeout 600')), 'disabled');
    has(errOf(await S('click #hidden-btn --timeout 600')), 'hidden');
    has(errOf(await S('click #nope --timeout 800')), 'no element matches "#nope" after 0.8s');
    const bad = errOf(await S(['click', 'role=button[name=Sign in]', '--timeout', '600']));
    has(bad, 'role=button[name="Sign in"]');
  });

  await test('missing selector gives up after 5s by default and names it', async () => {
    const r = await S('click #never-there');
    has(errOf(r), 'no element matches "#never-there" after 5s');
    lt(r.wall, 9000, 'wall ms');
  });

  await test('stale ref gives a clear error', async () => {
    const ref = refOf(must(await S('snap')), 'Hover me');
    await ev('document.getElementById("hov").remove()');
    has(errOf(await S(['click', ref])), 'gone');
    must(await S(['open', U('/actions.html')]));
  });

  await test('fill: input, textarea, select, combobox, contenteditable', async () => {
    const r = await S('fill #email a@b.co', 'fill');
    eq(must(r), 'ok');
    eq(await ev('document.getElementById("email").value'), 'a@b.co');
    must(await S(['fill', '#txt', 'some notes']));
    eq(await ev('document.getElementById("txt").value'), 'some notes');
    has(must(await S('fill #sel Blue')), 'selected "Blue"');
    eq(await ev('document.getElementById("sel").value'), 'b');
    must(await S('fill #combo apple'));
    eq(await ev('document.getElementById("combo").value'), 'apple');
    must(await S(['fill', '#editor', 'first line\nsecond line']));
    eq(await ev('document.getElementById("editor-out").textContent'), 'first line|second line');
    must(await S(['fill', '#editor', 'replaced']));
    eq(await ev('document.getElementById("editor-out").textContent'), 'replaced');
    must(await S(['fill', 'role=textbox[name="Message"]', 'by role']));
    eq(await ev('document.getElementById("editor-out").textContent'), 'by role');
    has(errOf(await S('fill #chk x')), 'checkbox');
  });

  await test('type appends at the cursor, --clear replaces, --enter submits', async () => {
    must(await S('fill #email start'));
    must(await S('type #email !! --into'));
    eq(await ev('document.getElementById("email").value'), 'start!!');
    must(await S('type #email new --into --clear'));
    eq(await ev('document.getElementById("email").value'), 'new');
    must(await S(['type', '#editor', ' more', '--into']));
    has(await ev('document.getElementById("editor-out").textContent'), 'by role more');
  });

  await test('select: native by label/value, custom dropdown, bad option lists choices', async () => {
    has(must(await S('select #sel green')), 'selected "Green"');
    eq(await ev('document.getElementById("sel").value'), 'g');
    has(must(await S('select #dd Banana')), 'custom dropdown');
    eq(await ev('document.getElementById("dd").textContent'), 'Banana');
    has(errOf(await S('select #sel Purple')), 'Options: "Red", "Green", "Blue"');
  });

  await test('check, uncheck, hover, dblclick, rightclick, focus, press', async () => {
    must(await S('check #chk'));
    eq(await ev('document.getElementById("chk").checked'), 'true');
    must(await S('check #chk')); // already checked: stays checked
    eq(await ev('document.getElementById("chk").checked'), 'true');
    must(await S('uncheck #chk'));
    eq(await ev('document.getElementById("chk").checked'), 'false');
    must(await S('hover #hov'));
    eq(await ev('document.getElementById("result").textContent'), 'hovered');
    must(await S('dblclick #dbl'));
    eq(await ev('document.getElementById("result").textContent'), 'double clicked');
    must(await S('rightclick #ctx'));
    eq(await ev('document.getElementById("result").textContent'), 'right clicked');
    must(await S('focus #key'));
    must(await S('press a'));
    eq(await ev('document.getElementById("keyout").textContent'), 'a');
    must(await S('press Enter #key'));
    eq(await ev('document.getElementById("keyout").textContent'), 'Enter');
  });

  await test('upload sets files (direct, chooser, and >50MB via local CDP)', async () => {
    const f = path.join(os.tmpdir(), 'surf-upload-test.txt');
    fs.writeFileSync(f, 'hi');
    must(await S(['upload', '#file', f]));
    eq(await ev('document.getElementById("fileout").textContent'), 'surf-upload-test.txt');
    // >50MB file proves local CDP bypasses Playwright's 50MB remote buffer limit and 30s timeout.
    const big = path.join(os.tmpdir(), `surf-upload-big-${process.pid}.bin`);
    const fd = fs.openSync(big, 'w');
    const bigSize = 52 * 1024 * 1024;
    fs.writeSync(fd, Buffer.alloc(1), 0, 1, bigSize - 1);
    fs.closeSync(fd);
    try {
      const r1 = await S(['upload', '#file', big], 'upload 52MB direct');
      must(r1);
      lt(r1.ms, 3000, '52MB direct upload daemon ms');
      eq(await ev('document.getElementById("file").files[0].size'), String(bigSize));
      const r2 = await S(['upload', '#file-btn', big], 'upload 52MB chooser');
      must(r2);
      lt(r2.ms, 3000, '52MB chooser upload daemon ms');
      eq(await ev('document.getElementById("filebtnout").textContent'), `${path.basename(big)}:${bigSize}`);
    } finally {
      try { fs.unlinkSync(big); } catch {}
    }
    has(errOf(await S(['upload', '#file', 'C:/nope/missing.txt'])), 'file not found');
  });

  await test('click that fetches waits for the response', async () => {
    const r = await S('click #fetch-btn', 'click (fetch)');
    must(r);
    eq(await ev('document.getElementById("fetched").textContent'), 'loaded from api');
  });

  await test('console buffer and --clear', async () => {
    must(await S('click #log-btn'));
    const out = must(await S('console'));
    has(out, '[log] hello log'); has(out, '[warn] careful'); has(out, '[error] bad thing'); match(out, /\{"?a"?: ?1\}/); has(out, 'boom async');
    has(must(await S('console --clear')), 'cleared');
    eq(must(await S('console')), '(no console messages)');
  });

  await test('network buffer, --filter, --clear', async () => {
    must(await S('click #fetch-btn'));
    const out = must(await S('network --filter api'));
    match(out, /GET\s+200\s+fetch\s+\d+ms\s+http:\/\/.*\/api\/slow/);
    if (/actions\.html/.test(out)) throw new Error('filter did not filter');
    has(must(await S('network --clear')), 'cleared');
    eq(must(await S('network')), '(no requests)');
  });

  await test('cookies get/clear and storage', async () => {
    must(await S(['open', U('/')]));
    has(must(await S('cookies')), 'sid=abc123');
    has(must(await S('cookies get 127.0.0.1')), 'sid=abc123');
    has(must(await S('cookies clear 127.0.0.1')), 'cleared 1');
    eq(must(await S('cookies')), '(no cookies)');
    must(await S(['open', U('/actions.html')]));
    const st = must(await S('storage'));
    has(st, 'k1 = v1'); has(st, 'theme = dark');
  });

  await test('viewport set and read', async () => {
    has(must(await S('viewport 390 844')), '390x844');
    eq(await ev('innerWidth'), '390');
    eq(must(await S('viewport')), '390x844');
    must(await S('viewport desktop'));
  });

  await test('screenshot: viewport, --el, --scale, --full, --max-height', async () => {
    const png = path.join(os.tmpdir(), `surf-shot-${process.pid}.png`);
    const r = await S(['screenshot', png], 'screenshot');
    eq(must(r), png);
    eq(fs.readFileSync(png).subarray(1, 4).toString(), 'PNG');
    lt(r.ms, 1000, 'viewport screenshot daemon ms');
    const el = await S(['screenshot', '--el', '#count-btn'], 'screenshot --el');
    const elFile = must(el);
    lt(fs.statSync(elFile).size, fs.statSync(png).size, 'element shot should be smaller');
    const half = must(await S(['screenshot', '--scale', '0.5']));
    lt(fs.statSync(half).size, fs.statSync(png).size, 'scaled shot should be smaller');
    const full = await S(['screenshot', '--full'], 'screenshot --full');
    must(full);
    const sliced = must(await S(['screenshot', path.join(os.tmpdir(), `surf-sliced-${process.pid}.png`), '--full', '--max-height', '1500']));
    match(sliced, /^\d+ images of up to 1500px/);
    const files = sliced.split('\n').slice(1);
    if (files.length < 2 || !files.every((x) => fs.existsSync(x))) throw new Error(`slices missing: ${sliced}`);
  });

  await test('pdf in headless mode', async () => {
    const f = path.join(os.tmpdir(), `surf-pdf-${process.pid}.pdf`);
    eq(must(await S(['pdf', f])), f);
    eq(fs.readFileSync(f).subarray(0, 4).toString(), '%PDF');
  });

  await test('find and links', async () => {
    must(await S(['open', U('/login.html')]));
    const found = must(await S(['find', 'Sign in']));
    has(found, 'Sign in');
    must(await S(['open', U('/')]));
    const links = must(await S('links'));
    has(links, 'External docs -> https://example.org/docs'); has(links, '/actions.html');
    const some = must(await S('links docs'));
    has(some, 'example.org/docs');
    if (some.includes('actions.html')) throw new Error('links filter did not filter');
  });

  await test('scroll: page, infinite scroll end detection, inner container', async () => {
    must(await S(['open', U('/scroll.html')]));
    const down = must(await S('scroll down 300'));
    match(down, /^page: 300\/\d+px.*moved 300px/);
    let grew = 0, last = '';
    for (let i = 0; i < 6; i++) {
      last = must(await S('scroll bottom'));
      if (/content grew/.test(last)) grew++;
      if (/end reached, no new content/.test(last)) break;
    }
    if (grew < 2) throw new Error(`expected the page to grow twice, grew ${grew}`);
    has(last, 'end reached, no new content');
    const snapText = must(await S('snap'));
    const ref = refOf(snapText, 'in box');
    must(await S(['scroll', 'top']));
    const inner = must(await S(['scroll', ref, 'down', '100']));
    match(inner, /\(div#box\): 100\/\d+px.*moved 100px/);
    has(must(await S(['scroll', ref, 'bottom'])), 'end reached');
    has(must(await S(['scroll', 'top'])), 'at the start');
  });

  await test('wait: --gone, --text, --idle, --load, selector, timeout error', async () => {
    must(await S(['open', U('/actions.html')]));
    must(await S('click #remove-btn'));
    eq(must(await S('wait --gone #gone-target')), 'ok');
    eq(must(await S('wait --idle')), 'ok');
    eq(must(await S(['wait', '--text', 'Actions'])), 'ok');
    eq(must(await S('wait --load networkidle')), 'ok');
    eq(must(await S('wait #count-btn')), 'ok');
    eq(must(await S('wait 30')), 'ok');
    has(errOf(await S('wait --gone #count-btn --timeout 500')), 'timed out after 0.5s');
  });

  await test('wait --fn polls a JS expression until truthy (including strict CSP pages)', async () => {
    must(await S(['open', U('/actions.html')]));
    must(await S(['eval', 'setTimeout(() => { window.__late = 7 }, 250); 1']));
    eq(must(await S(['wait', '--fn', 'window.__late === 7'])), 'ok');
    has(errOf(await S(['wait', '--fn', 'window.__never', '--timeout', '400'])), 'timed out after 0.4s');
    has(errOf(await S(['wait', '--fn'])), 'missing expression');
    must(await S(['open', U('/csp')]));
    eq(must(await S(['wait', '--fn', 'document.getElementById("csp-ok")?.textContent === "ready"'])), 'ok');
  });

  await test('a pending settle finishes before the next read', async () => {
    // The click replies before its quiet window; the snap right after must still see the rendered result.
    must(await S(['open', U('/actions.html')]));
    const r = await S(['batch', 'eval "document.body.addEventListener(\'click\', () => setTimeout(() => { const p = document.createElement(\'p\'); p.textContent = \'late render\'; document.body.append(p); }, 30)); 1" ;; click #count-btn ;; snap']);
    if (!r.ok) throw new Error(JSON.stringify(r.results));
    has(r.results[2].out, 'late render');
  });

  await test('drag: HTML5 drop and pointer slider', async () => {
    must(await S(['open', U('/drag.html')]));
    must(await S('drag #src #dst'));
    eq(await ev('document.getElementById("dst").textContent'), 'dropped');
    must(await S('drag #handle #dst'));
    if (Number(await ev('document.getElementById("val").textContent')) <= 0) throw new Error('slider did not move');
  });

  await test('eval: expressions, return anywhere, trailing semicolon, statements, formatting', async () => {
    eq(await ev('(()=>{return 5})()'), '5');
    eq(await ev('[1,2].map(e=>{return e*2})'), '[2,4]');
    eq(await ev('1+1;'), '2');
    eq(await ev('const a = 2; return a * 3'), '6');
    eq(await ev('document.title'), 'Drag');
    eq(await ev('({a:1,b:[1,2]})'), '{"a":1,"b":[1,2]}');
    eq(await ev('new Promise(r => setTimeout(() => r("later"), 20))'), 'later');
    has(await ev('const z = 1'), 'undefined');
    const big = await ev('Array.from({length: 60}, (_, i) => "item" + i)');
    has(big, '\n');
    has(errOf(await S(['eval', 'throw new Error("kaput")'])), 'kaput');
    has(errOf(await S(['eval', 'this is not js'])), 'SyntaxError');
  });

  await test('batch: login flow end to end', async () => {
    const line = `open ${U('/login.html')} ;; fill #email a@b.co ;; fill #pw x ;; click "text=Sign in" ;; snap`;
    const r = await S(['batch', line], 'batch (5 cmds)');
    if (!r.ok) throw new Error(`batch failed: ${JSON.stringify(r.results.filter((x) => !x.ok))}`);
    eq(r.results.length, 5);
    eq(r.results[1].out, 'ok'); eq(r.results[2].out, 'ok');
    match(r.results[3].out, /^navigated -> .*welcome\.html\?email=a%40b\.co/);
    has(r.results[4].out, 'signed in as a@b.co');
  });

  await test('act: same login flow in one reply, plain ok lines dropped, ends with a snapshot', async () => {
    const steps = `open ${U('/login.html')} ;; fill #email a@b.co ;; fill #pw x ;; click "text=Sign in"`;
    const out = must(await S(['act', steps], 'act (4 steps)'));
    if (/^[23]\. /m.test(out)) throw new Error(`plain fills should be dropped: ${out.slice(0, 300)}`);
    match(out, /^4\. navigated -> .*welcome\.html\?email=a%40b\.co/m);
    has(out, 'signed in as a@b.co');
    has(out, 'url: ');
    const batch = await S(['batch', `${steps} ;; snap`]);
    // What the CLI prints for a batch: one "[cmd arg] out" line per command (bin/surf.js label()).
    const cmds = [...steps.split(' ;; '), 'snap'];
    const batchLen = batch.results.map((x, i) => `[${cmds[i].split(' ').slice(0, 2).join(' ').slice(0, 45)}] ${x.out}`).join('\n').length;
    lt(out.length, batchLen, 'act reply vs batch reply size');
  });

  await test('act: a failing step stops the run and names it; --continue keeps going and still snaps', async () => {
    must(await S(['open', U('/login.html')]));
    const e = errOf(await S(['act', 'fill #email a@b.co ;; click #nope --timeout 500 ;; fill #pw x']));
    match(e, /step 2 \(click #nope.*failed/);
    has(e, '1 of 3 steps ran');
    const out = must(await S(['act', 'click #nope --timeout 500 ;; fill #pw y', '--continue']));
    has(out, '1 of 2 steps failed');
    has(out, 'url: ');
    has(errOf(await S(['act', 'fill #email a ;; run x.surf'])), 'not allowed inside act');
    has(errOf(await S(['act', 'frobnicate'])), 'unknown command');
    eq(must(await S(['act', 'fill #email z@z.co', '--no-snap'])), 'ok (1 step)');
  });

  await test('--quiet: an action that only says ok prints nothing; navigation is still reported', async () => {
    must(await S(['open', U('/login.html')]));
    eq(must(await S(['fill', '#email', 'q@q.co', '--quiet'])), '');
    must(await S(['fill', '#pw', 'x', '--quiet']));
    match(must(await S(['click', 'text=Sign in', '--quiet'])), /^navigated -> /);
  });

  await test('unknown command and fast/vision commands are wired', async () => {
    has(errOf(await S('frobnicate')), 'unknown command');
    must(await S(['open', U('/actions.html')]));
    has(must(await S('fast')), 'fast:');
    has(must(await S('marks')), '.png');
  });

  await test('status and dialog report without a browser prompt', async () => {
    has(must(await S('dialog reset')), 'accept');
    const st = must(await S('status'));
    has(st, 'browser: headless');
    match(st, /cdp port: \d+/);
  });
  // Pages that redirect or reload themselves: reads must wait for the new document, open must follow the redirect.
  await test('open follows a redirect that cuts in during load', async () => {
    const out = must(await S(['open', U('/redirect-load.html')]));
    has(out, 'Redirect target'); has(out, '/redirect-target.html');
    eq(await ev('document.title'), 'Redirect target');
  });

  await test('eval survives a location.replace that lands mid-read', async () => {
    must(await S(['open', U('/redirect-late.html')]));
    // The promise is still pending when the page replaces itself at ~300ms; the retry reads the new document.
    const r = await S(['eval', 'new Promise((res) => setTimeout(() => res(document.title), 700))'], 'eval (redirect)');
    eq(must(r), 'Redirect target');
  });

  await test('text, snap, html, links, find and get survive a late redirect', async () => {
    for (const cmd of ['text', 'snap', 'html', 'links', 'find "to actions"', 'get title', 'count h1']) {
      must(await S(['open', U('/redirect-late.html')]));
      const out = must(await S(cmd, 'read after redirect'), cmd);
      if (!/Redirect (source|target)|to actions|^[01]$/.test(out)) throw new Error(cmd + ' gave ' + JSON.stringify(out.slice(0, 200)));
    }
  });

  await test('an eval that may cause the navigation is not repeated, and says so', async () => {
    // The eval starts the navigation itself, so the timing does not depend on how long open took.
    must(await S(['open', U('/actions.html')]));
    const err = errOf(await S(['eval', "setTimeout(() => location.replace('/redirect-target.html'), 100); return new Promise((res) => setTimeout(() => res(1), 700))"]));
    has(err, 'navigated while'); has(err, 'did not repeat');
  });

  await test('a read with no navigation pays no extra wait', async () => {
    must(await S(['open', U('/actions.html')]));
    const times = [];
    for (let i = 0; i < 5; i++) times.push((await S(['eval', 'document.title'], 'eval')).ms);
    times.sort((a, b) => a - b);
    lt(times[2], 150, 'median eval ' + times.join(','));
  });

  await test('surf done closes agent tab, keeps browser while another agent is active, stops when last finishes', async () => {
    must(await S(['--agent', 'worker-a', 'open', U('/actions.html')]));
    must(await S(['--agent', 'worker-b', 'open', U('/links.html')]));
    const first = must(await S(['--agent', 'worker-a', 'done']));
    has(first, 'closed 1 tab');
    has(first, 'kept open');
    has(first, 'worker-b');
    // worker-b's tab is still alive and working
    has(must(await S(['--agent', 'worker-b', 'url'])), '/links.html');
    // worker-b finishing with --keep closes its tab without stopping browser
    const keepRes = must(await S(['--agent', 'worker-b', 'done', '--keep']));
    has(keepRes, 'kept open: --keep');
    // Now nobody else is active: final done shuts down headless Chrome + daemon
    const last = must(await S(['done']));
    has(last, 'stopped headless browser');
    await new Promise((r) => setTimeout(r, 150));
    has(must(await S(['status'])), 'browser: not running');
    // Calling done when already stopped prints not running without booting Chrome
    has(must(await S(['done'])), 'not running');
    has(must(await S(['status'])), 'browser: not running');
  });

} finally {
  await S('stop');
  await srv.close();
}

console.log('\nlatency (daemon ms / wall ms incl. CLI start), per label: min median max');
const byLabel = new Map();
for (const l of lat) { if (!byLabel.has(l.label)) byLabel.set(l.label, []); byLabel.get(l.label).push(l); }
for (const [label, rows] of byLabel) {
  const d = rows.map((r) => r.ms).filter((x) => x !== undefined).sort((a, b) => a - b);
  const w = rows.map((r) => r.wall).sort((a, b) => a - b);
  if (rows.length >= 1 && ['click (no nav)', 'fill', 'snap', 'screenshot', 'screenshot --el', 'screenshot --full', 'tab close', 'click (fetch)', 'batch (5 cmds)', 'eval'].includes(label)) {
    console.log(`  ${label.padEnd(18)} daemon ${d[0]}/${d[d.length >> 1]}/${d[d.length - 1]}ms   wall ${w[0]}/${w[w.length >> 1]}/${w[w.length - 1]}ms   (n=${rows.length})`);
  }
}
console.log(`\n${pass} passed, ${failed} failed${failed ? `: ${failures.join(', ')}` : ''}`);
try { fs.rmSync(HOME, { recursive: true, force: true, maxRetries: 5 }); } catch {}
process.exit(failed ? 1 : 0);
