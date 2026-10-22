// Tests for src/sites.js (canvas-app export adapters) and for the Gmail compose
// shape in src/snapshot.js (controls under visibility:hidden wrappers).
//   node test/sites/run.js
// Part 1 needs no browser. Part 2 drives the real CLI against a fixture page, with
// its own SURF_HOME and SURF_OFFSCREEN=1.
import fs from 'node:fs';
import os from 'node:os';
import http from 'node:http';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { exportFor, siteText } from '../../src/sites.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const CLI = path.join(ROOT, 'bin', 'surf.js');
const HOME = path.join(os.tmpdir(), `surf-sites-test-${process.pid}`);
const ENV = { ...process.env, SURF_HOME: HOME, SURF_SESSION: '', SURF_OFFSCREEN: '1' };

let pass = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); pass++; console.log(`  ok   ${name}`); }
  catch (e) { failed++; console.log(`  FAIL ${name}\n       ${String(e.message).split('\n').join('\n       ')}`); }
}
const eq = (a, b, msg = '') => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${msg} expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`); };
const has = (s, sub) => { if (!String(s).includes(sub)) throw new Error(`expected ${JSON.stringify(String(s).slice(0, 400))} to contain ${JSON.stringify(sub)}`); };
const lacks = (s, sub) => { if (String(s).includes(sub)) throw new Error(`did not expect ${JSON.stringify(sub)} in ${JSON.stringify(String(s).slice(0, 400))}`); };

const ID = '1wox43uLjpBOazQU2ZSzIe_C9HacPydjqz-5klJW0dAI';
const D = 'https://docs.google.com';

console.log('exportFor');
await test('doc edit url -> txt export', () => eq(exportFor(`${D}/document/d/${ID}/edit?tab=t.0`), { app: 'Google Docs', url: `${D}/document/d/${ID}/export?format=txt`, format: 'txt' }));
await test('doc under /u/1/ keeps the account', () => eq(exportFor(`${D}/document/u/1/d/${ID}/edit`).url, `${D}/document/u/1/d/${ID}/export?format=txt`));
await test('doc url without a trailing path', () => eq(exportFor(`${D}/document/d/${ID}`).url, `${D}/document/d/${ID}/export?format=txt`));
await test('sheet takes gid from the hash', () => eq(exportFor(`${D}/spreadsheets/d/${ID}/edit?gid=5#gid=2111984765`).url, `${D}/spreadsheets/d/${ID}/export?format=csv&gid=2111984765`));
await test('sheet takes gid from the query', () => eq(exportFor(`${D}/spreadsheets/d/${ID}/edit?gid=42`).url, `${D}/spreadsheets/d/${ID}/export?format=csv&gid=42`));
await test('sheet without gid uses the first tab', () => eq(exportFor(`${D}/spreadsheets/d/${ID}/edit`).url, `${D}/spreadsheets/d/${ID}/export?format=csv&gid=0`));
await test('slides -> export/txt', () => eq(exportFor(`${D}/presentation/u/0/d/${ID}/edit?rtpof=true`), { app: 'Google Slides', url: `${D}/presentation/u/0/d/${ID}/export/txt`, format: 'txt' }));
await test('no adapter elsewhere', () => {
  for (const u of [`${D}/document/u/0/`, `${D}/document/d/e/2PACX-short/pub`, 'https://mail.google.com/mail/u/0/#inbox', `https://evil.example/document/d/${ID}/edit`, `https://docs.google.com.evil.example/document/d/${ID}`, 'about:blank', 'not a url']) eq(exportFor(u), null, u);
});

// A stand-in for a Playwright page: evaluate runs the function here, against a stubbed fetch.
function fakePage(url, reply) {
  const seen = [];
  return {
    seen,
    url: () => url,
    title: async () => 'Notes - Google Docs',
    evaluate: async (fn, arg) => {
      const real = globalThis.fetch;
      globalThis.fetch = async (u, init) => { seen.push({ u, init }); return reply(u); };
      try { return await fn(arg); } finally { globalThis.fetch = real; }
    },
  };
}
const res = (body, status = 200, type = 'text/plain; charset=utf-8') => ({ status, headers: { get: () => type }, text: async () => body });

console.log('siteText');
await test('prints the export with a note line', async () => {
  const p = fakePage(`${D}/document/d/${ID}/edit`, () => res('﻿First line\r\nSecond line\r\n\r\n\r\n\r\nThird'));
  const out = await siteText(p);
  eq(out, `# Notes - Google Docs\nurl: ${D}/document/d/${ID}/edit\n(Google Docs draws text on a canvas, so this is its txt export. "surf text --dom" reads the page instead.)\n\nFirst line\nSecond line\n\nThird`);
  eq(p.seen[0].u, `${D}/document/d/${ID}/export?format=txt`);
  eq(p.seen[0].init.credentials, 'same-origin', 'credentials');
});
await test('respects --max', async () => {
  const out = await siteText(fakePage(`${D}/document/d/${ID}/edit`, () => res('x'.repeat(100))), { max: '10' });
  has(out, 'xxxxxxxxxx\n… truncated at 10 chars');
});
await test('a sign-in page is a failure note, not content', async () => {
  const out = await siteText(fakePage(`${D}/document/d/${ID}/edit`, () => res('<html>Sign in</html>', 200, 'text/html')));
  eq(typeof out, 'object'); has(out.note, 'Google Docs export failed: status 200, got html');
});
await test('http error and network error are failure notes', async () => {
  has((await siteText(fakePage(`${D}/spreadsheets/d/${ID}/edit`, () => res('', 403)))).note, 'Google Sheets export failed: status 403');
  has((await siteText(fakePage(`${D}/presentation/d/${ID}/edit`, () => { throw new Error('Failed to fetch'); }))).note, 'Google Slides export failed: Failed to fetch');
});
await test('other pages get null', async () => eq(await siteText(fakePage('https://example.com/', () => res('no'))), null));

// ---- Part 2: compose shape through the real CLI --------------------------------
function surf(argv) {
  return new Promise((resolve) => {
    execFile(process.execPath, [CLI, ...argv, '--json'], { env: ENV, maxBuffer: 1 << 24, timeout: 120000 }, (err, stdout, stderr) => {
      try { resolve(JSON.parse(stdout.replace(/^﻿/, ''))); } catch { resolve({ ok: false, error: `unparseable: ${stdout.slice(0, 200)} ${stderr.slice(0, 200)}` }); }
    });
  });
}
const must = (r) => { if (!r.ok) throw new Error(`command failed: ${r.error}`); return r.out; };

const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');
const server = http.createServer((req, res) => {
  const f = path.join(FIX, path.basename(new URL(req.url, 'http://x').pathname));
  if (!fs.existsSync(f)) { res.writeHead(404); return res.end(); }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  fs.createReadStream(f).pipe(res);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const U = `http://127.0.0.1:${server.address().port}/compose.html`;

console.log('compose under visibility:hidden wrappers');
try {
  must(await surf(['open', U]));
  let snapOut = '';
  await test('snap shows To, Subject, body and Send', async () => {
    snapOut = must(await surf(['snap']));
    has(snapOut, '[dialog]');
    has(snapOut, 'combobox "To recipients"');
    has(snapOut, 'textbox "Subject"');
    has(snapOut, 'textbox "Message Body"');
    has(snapOut, 'button "Send (Ctrl-Enter)"');
  });
  await test('hidden wrapper content and display:none subtrees stay out', () => {
    lacks(snapOut, 'wrapper text'); lacks(snapOut, 'Hidden wrapper button'); lacks(snapOut, 'Inside display none');
    has(snapOut, 'Three new messages.');
  });
  await test('find reaches the controls directly', async () => {
    const out = must(await surf(['find', 'Send']));
    has(out, 'button "Send (Ctrl-Enter)"'); lacks(out, 'is not a control');
    has(must(await surf(['find', 'Message Body'])), 'textbox "Message Body"');
  });
  await test('fill and read back the body through its ref', async () => {
    const ref = /@(e\d+) textbox "Message Body"/.exec(snapOut)[1];
    must(await surf(['fill', '@' + ref, 'hello from the fixture']));
    eq(must(await surf(['text', '@' + ref])), 'hello from the fixture');
  });
  await test('text on a normal page has no export note', async () => lacks(must(await surf(['text'])), 'export'));
} finally {
  await surf(['stop']);
  server.close();
  fs.rmSync(HOME, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
}

console.log(`\n${pass} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
