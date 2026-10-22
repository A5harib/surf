// QA round 2 regressions (test/qa/round2.md). Starts a fixture server, drives the real CLI
// (node bin/surf.js) against its own SURF_HOME and prints pass/fail.
//   SURF_OFFSCREEN=1 node test/qa2/run.js
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const CLI = path.join(ROOT, 'bin', 'surf.js');
const DIR = path.join(HERE, 'fixtures');
const HOME = path.join(os.tmpdir(), `surf-qa2-test-${process.pid}`);
const ENV = { ...process.env, SURF_HOME: HOME, SURF_SESSION: '', SURF_OFFSCREEN: process.env.SURF_OFFSCREEN || '1' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Static fixtures plus /hang (never answers: a stuck image or long poll) and /api/slow.
function startServer() {
  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://x');
    if (u.pathname === '/hang') return; // left open on purpose
    if (u.pathname === '/api/slow') {
      await sleep(150);
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ text: 'loaded from api' }));
    }
    const file = path.join(DIR, path.normalize(u.pathname === '/' ? '/snap.html' : u.pathname));
    if (!file.startsWith(DIR) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); return res.end('not found'); }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    fs.createReadStream(file).pipe(res);
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
    const { port } = server.address();
    resolve({ url: `http://127.0.0.1:${port}`, close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }) });
  }));
}

function run(argv, json = true) {
  const t0 = Date.now();
  return new Promise((resolve) => {
    execFile(process.execPath, [CLI, ...argv, ...(json ? ['--json'] : [])], { env: ENV, maxBuffer: 1 << 24, timeout: 120000 }, (err, stdout, stderr) => {
      const wall = Date.now() - t0;
      if (!json) return resolve({ ok: !err, out: stdout, error: stderr, wall });
      let r;
      try { r = JSON.parse(stdout); } catch { r = { ok: false, error: `unparseable output: ${stdout.slice(0, 200)} ${stderr.slice(0, 200)}` }; }
      resolve(Array.isArray(r) ? { ok: r.every((x) => x.ok), results: r, wall } : { ...r, wall });
    });
  });
}
const split = (line) => (line.match(/"(?:[^"\\]|\\.)*"|\S+/g) || []).map((w) => (w.startsWith('"') ? JSON.parse(w) : w));
const S = (cmd) => run(Array.isArray(cmd) ? cmd : split(cmd));

let pass = 0, failed = 0;
const failures = [];
async function test(name, fn) {
  try { await fn(); pass++; console.log(`  ok   ${name}`); }
  catch (e) { failed++; failures.push(name); console.log(`  FAIL ${name}\n       ${String(e.message).split('\n').join('\n       ')}`); }
}
const must = (r, msg = '') => { if (!r.ok) throw new Error(`${msg} command failed: ${r.error}`); return r.out; };
const has = (s, sub, msg = '') => { if (!String(s).includes(sub)) throw new Error(`${msg} expected ${JSON.stringify(String(s).slice(0, 600))} to contain ${JSON.stringify(sub)}`); };
const hasNot = (s, sub, msg = '') => { if (String(s).includes(sub)) throw new Error(`${msg} expected output not to contain ${JSON.stringify(sub)}:\n${String(s).slice(0, 600)}`); };
const match = (s, re, msg = '') => { if (!re.test(s)) throw new Error(`${msg} expected ${JSON.stringify(String(s).slice(0, 600))} to match ${re}`); };
const lt = (a, b, msg = '') => { if (!(a < b)) throw new Error(`${msg} expected ${a} < ${b}`); };
const errOf = (r) => { if (r.ok) throw new Error(`expected an error, got ok: ${JSON.stringify(r.out).slice(0, 200)}`); return r.error; };

const srv = await startServer();
const U = (p) => `${srv.url}${p}`;
console.log(`fixtures at ${srv.url}, SURF_HOME ${HOME}\n`);

try {
  // ---- snapshot -----------------------------------------------------------
  let snapOut = '';
  await test('#11 snap skips views parked off screen, zero-size boxes and faded containers', async () => {
    must(await S(['open', U('/snap.html')]));
    snapOut = must(await S('snap'));
    has(snapOut, '1-50 of 600'); has(snapOut, 'button "Live button"');
    for (const gone of ['1-20 of 593', 'Stale parked button', 'Stale shifted button', 'Old collapsed row', 'Stale collapsed button', 'Ghost container button']) hasNot(snapOut, gone);
    has(snapOut, 'checkbox "I agree"', 'a custom checkbox with an opacity-0 input still shows:');
    const f = must(await S(['find', 'Stale']));
    hasNot(f, 'Stale parked'); hasNot(f, 'Stale shifted');
  });

  await test('#10 plain-text labels name fields, not name="customer.firstName"', async () => {
    match(snapOut, /textbox "First Name"/); match(snapOut, /textbox "Last Name"/); match(snapOut, /textbox "Zip code"/);
    hasNot(snapOut, 'customer.firstName');
  });

  await test('#10 file inputs read as file, hidden ones still get a ref, upload works', async () => {
    match(snapOut, /file "Resume" accept="\.pdf" \[no file chosen\]/);
    match(snapOut, /file "Upload photo".*\[hidden input, upload works on it\]/);
    const ref = /@(e\d+) file "Upload photo"/.exec(snapOut)[1];
    const tmp = path.join(HOME, 'photo.txt');
    fs.mkdirSync(HOME, { recursive: true }); fs.writeFileSync(tmp, 'x');
    must(await S(['upload', '@' + ref, tmp]));
    match(must(await S('snap')), /file "Upload photo" files="photo\.txt"/);
  });

  await test('#10 image link and title link to the same place get one ref', async () => {
    const n = (snapOut.match(/Blue backpack/g) || []).length;
    if (n !== 1) throw new Error(`expected one "Blue backpack" ref, got ${n}:\n${snapOut}`);
  });

  await test('#15 contenteditable shows its text as the value', async () => {
    match(snapOut, /textbox "Message body" value="Hello from the editor"/);
  });

  await test('marks: an image link with no alt is named after its target, not "link"', async () => {
    has(snapOut, '@e', ''); match(snapOut, /\[news\.ycombinator\.com\]/);
    const m = must(await S('marks'));
    has(m, 'link "news.ycombinator.com"'); hasNot(m, 'link "link"');
  });

  await test('#15 eval of an empty string prints ""', async () => {
    const r = await run(['eval', '""'], false);
    if (r.out.trim() !== '""') throw new Error(`got ${JSON.stringify(r.out)}`);
  });

  // ---- find ---------------------------------------------------------------
  await test('#5 find retries for an element that renders a moment after open', async () => {
    must(await S(['open', U('/find.html')]));
    has(must(await S(['find', 'Appears later'])), 'button "Appears later"');
  });

  await test('find: exact name ranks first ("Releases" before "Changelog -> /releases")', async () => {
    const out = must(await S(['find', 'Releases']));
    match(out.split('\n')[0], /link "Releases/);
    has(out, 'Changelog');
  });

  await test('#6 find matches text inside a checkbox name split over tags', async () => {
    const out = must(await S(['find', 'secure link']));
    match(out.split('\n')[0], /checkbox "Bank Statement ready/);
  });

  await test('#14 find folds unicode: bidi marks and icon glyphs do not block "Discard draft"', async () => {
    has(must(await S(['find', 'Discard draft'])), 'button "Discard draft');
  });

  await test('#14 find falls back to all words, then plain text', async () => {
    has(must(await S(['find', 'save report'])), 'button "Save the report"');
    const milk = must(await S(['find', 'buy milk']));
    has(milk, 'text "buy milk"'); has(milk, 'checkbox');
    has(must(await S(['find', 'account activity'])), 'text "Last account activity: 5 minutes ago" (plain text');
    has(must(await S(['find', 'zzqx nothing'])), 'no interactive element matches');
  });

  // ---- actions and navigation ---------------------------------------------
  await test('#13 click --snap waits for a dialog that opens a moment later', async () => {
    must(await S(['open', U('/late.html')]));
    const out = must(await S(['click', 'text=Open dialog', '--snap']));
    has(out, 'Late dialog text'); has(out, 'Confirm late');
  });

  await test('#12 open waits past a loading splash and the first fetch', async () => {
    const r = await S(['batch', `open ${U('/splash.html')} ;; text`]);
    if (!r.ok) throw new Error(JSON.stringify(r).slice(0, 300));
    const out = r.results.map((x) => x.out).join(' ');
    has(out, 'loaded from api');
  });

  await test('#2 reload settles on DOMContentLoaded when the load event never fires', async () => {
    must(await S(['open', U('/hang.html')]));
    const r = await S('reload');
    has(must(r), 'Hung image');
    lt(r.wall, 12000, 'reload wall ms');
  });

  await test('#3 wait --idle failure says what is pending and that the page may be usable', async () => {
    must(await S(['open', U('/hang.html#poll')]));
    const e = errOf(await S('wait --idle --timeout 1500'));
    match(e, /\d+ requests? still pending/); has(e, '127.0.0.1'); has(e, 'may still be usable');
  });

  await test('#1 checkbox checkpoint gets a hint', async () => {
    const out = must(await S(['open', U('/checkpoint/continue.html')]));
    has(out, 'hint: checkpoint page');
  });

  await test('#7 long URLs are cut to about 100 characters in navigated and tabs', async () => {
    must(await S(['open', U('/long.html')]));
    const out = must(await S('click #go'));
    match(out, /^navigated -> http:\/\/127\.0\.0\.1:\d+\/long\.html\?state=a+…$/);
    lt(out.length, 120, 'navigated line length');
    const full = must(await S('url'));
    has(full, '&end=1', 'surf url keeps the whole URL:');
    for (const l of must(await S('tabs')).split('\n')) lt(l.length, 220, 'tabs line length');
  });

  await test('tabs show background titles; tab close prints one line', async () => {
    must(await S(['open', U('/find.html'), '--new']));
    const t = must(await S('tabs'));
    has(t, 'Long URL'); has(t, 'Find fixes'); hasNot(t, '(untitled)');
    const c = must(await S('tab close 2'));
    match(c, /^closed tab 2, now on tab 1 -> http/);
    if (c.includes('\n')) throw new Error(`expected one line, got ${JSON.stringify(c)}`);
  });

  await test('#4 help: --max is characters, hidden views are left out', async () => {
    const h = (await run(['help'], false)).out;
    has(h, '--max is characters'); has(h, 'hidden views');
  });
} finally {
  await S('stop');
  await srv.close();
}

console.log(`\n${pass} passed, ${failed} failed${failed ? `: ${failures.join(', ')}` : ''}`);
try { fs.rmSync(HOME, { recursive: true, force: true, maxRetries: 5 }); } catch {}
process.exit(failed ? 1 : 0);
