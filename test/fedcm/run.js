// FedCM sign-in dialogs: surf reports them and `surf fedcm` answers them.
// A local identity provider (test/fedcm/serve.js) on http://localhost and a site on http://127.0.0.1.
// Drives the real CLI against its own SURF_HOME, headless.
//   node test/fedcm/run.js
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startServer } from './serve.js';

process.env.SURF_OFFSCREEN = '1'; // never put a window on the person's desktop
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const CLI = path.join(ROOT, 'bin', 'surf.js');
const HOME = path.join(os.tmpdir(), `surf-fedcm-test-${process.pid}`);
const ENV = { ...process.env, SURF_HOME: HOME, SURF_SESSION: '', SURF_PROFILE: '' };

const surf = (argv) => new Promise((resolve) => {
  execFile(process.execPath, [CLI, ...argv, '--json'], { env: ENV, maxBuffer: 1 << 24, timeout: 120000 }, (err, stdout, stderr) => {
    try { resolve(JSON.parse(stdout)); } catch { resolve({ ok: false, error: `unparseable output: ${stdout.slice(0, 200)} ${stderr.slice(0, 200)}` }); }
  });
});
let pass = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); pass++; console.log(`  ok   ${name}`); }
  catch (e) { failed++; console.log(`  FAIL ${name}\n       ${String(e.message).split('\n').join('\n       ')}`); }
}
const must = (r, msg = '') => { if (!r.ok) throw new Error(`${msg} command failed: ${r.error}`); return String(r.out); };
const has = (s, sub) => { if (!String(s).includes(sub)) throw new Error(`expected ${JSON.stringify(String(s).slice(0, 500))} to contain ${JSON.stringify(sub)}`); };
const lacks = (s, sub) => { if (String(s).includes(sub)) throw new Error(`expected ${JSON.stringify(String(s).slice(0, 500))} NOT to contain ${JSON.stringify(sub)}`); };
const status = async () => must(await surf(['js', 'document.getElementById("status").textContent']));
const waitStatus = async (want) => must(await surf(['wait', '--text', want, '--timeout', '8000']), `status "${want}"`);

const srv = await startServer();
console.log(`site ${srv.rp}, SURF_HOME ${HOME}\n`);
try {
  await test('dialog on page load is reported by open, with numbered accounts and a hint', async () => {
    const out = must(await surf(['open', `${srv.rp}?auto`]));
    has(out, 'fedcm: ');
    has(out, '[1] Ana Lima <ana@idp.test>');
    has(out, '[2] Ben Okafor <ben@idp.test>');
    has(out, 'surf fedcm 1');
  });
  await test('reported once: the next snap does not repeat it, plain "surf fedcm" shows it again', async () => {
    lacks(must(await surf(['snap'])), 'fedcm:');
    has(must(await surf(['fedcm'])), '[2] Ben Okafor');
  });
  await test('surf fedcm 2 picks the second account and the site gets its token', async () => {
    const out = must(await surf(['fedcm', '2']));
    has(out, 'chose account 2: Ben Okafor <ben@idp.test>');
    await waitStatus('token tok-5678');
  });
  await test('no dialog open: surf fedcm says so, answering is an error', async () => {
    has(must(await surf(['fedcm'])), 'no FedCM dialog open');
    const r = await surf(['fedcm', '1']);
    if (r.ok) throw new Error('expected an error');
    has(r.error, 'no FedCM dialog open');
  });
  await test('dialog opened by a click is reported in the click result', async () => {
    must(await surf(['open', srv.rp]));
    const out = must(await surf(['click', '#go']));
    has(out, 'fedcm: ');
    has(out, '[1] Ana Lima');
  });
  await test('an account number out of range is refused and the dialog stays open', async () => {
    const r = await surf(['fedcm', '7']);
    if (r.ok) throw new Error('expected an error');
    has(r.error, 'no account 7');
    has(must(await surf(['fedcm'])), '[1] Ana Lima');
  });
  await test('surf fedcm dismiss rejects the request on the page', async () => {
    has(must(await surf(['fedcm', 'dismiss'])), 'dismissed');
    await waitStatus('rejected');
    has(await status(), 'rejected');
  });
  await test('surf fedcm 1 after a click signs in with the first account', async () => {
    must(await surf(['click', '#go']));
    has(must(await surf(['fedcm', '1'])), 'chose account 1: Ana Lima');
    await waitStatus('token tok-1234');
  });
  await test('a page without FedCM gets no fedcm line', async () => {
    lacks(must(await surf(['open', `http://127.0.0.1:${srv.port}/plain`])), 'fedcm:');
  });
} finally {
  await surf(['stop']);
  await srv.close();
  try { fs.rmSync(HOME, { recursive: true, force: true }); } catch {}
}
console.log(`\n${pass} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
