// Device mode and the home page's session list, end to end: two "computers" (SURF_SYNC_DEVICE) share one store.
// Real Chrome, real CLI, temp SURF_HOMEs, windows off-screen.   node test/sync/devices.js
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const CLI = path.join(ROOT, 'bin', 'surf.js');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'surf-devices-'));
const STORE = path.join(TMP, 'store');
const CLEAN = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(SURF_|BW_|OP_)/.test(k)));
const pc = (id) => ({ ...CLEAN, SURF_HOME: path.join(TMP, id), SURF_SYNC_DEVICE: id, SURF_OFFSCREEN: '1', SURF_SYNC_BACKEND: 'local', SURF_SYNC_DIR: STORE, SURF_SYNC_MODE: 'device', SURF_SYNC_PASSPHRASE: 'two computers one store' });
const A = pc('LAPTOP-AAA'), B = pc('DESKTOP-BBB');

const S = (env, ...argv) => new Promise((resolve, reject) => execFile(process.execPath, [CLI, ...argv, '--json'], { env, timeout: 60000, maxBuffer: 1 << 24 }, (e, out, err) => {
  let r; try { r = JSON.parse(out); } catch { return reject(new Error(`${argv.join(' ')}: ${out.slice(0, 200)} ${err.slice(0, 200)}`)); }
  r.ok ? resolve(r.out) : reject(new Error(`${argv.join(' ')}: ${r.error}`));
}));
let failed = 0, passed = 0;
async function test(name, fn) {
  const t = Date.now();
  try { await fn(); passed++; console.log(`  ok   ${name} (${Date.now() - t}ms)`); } catch (e) { failed++; console.log(`  FAIL ${name}\n       ${e.message}`); }
}
const ok = (v, msg) => { if (!v) throw new Error(msg); };

const site = http.createServer((req, res) => {
  const who = new URL(req.url, 'http://x').searchParams.get('who');
  res.writeHead(200, { 'content-type': 'text/html', ...(who ? { 'set-cookie': [`login=${who}; Max-Age=86400; Path=/`] } : {}) });
  res.end(`<title>t</title><p id="c">${req.headers.cookie || 'none'}</p>`);
});
await new Promise((r) => site.listen(0, '127.0.0.1', r));
const SITE = `http://127.0.0.1:${site.address().port}`;
const row = (key) => JSON.parse(fs.readFileSync(path.join(STORE, `${key}.meta.json`), 'utf8'));

let url, api;
try {
  await test('each computer saves to its own row, neither overwrites the other', async () => {
    await Promise.all([[A, 'alice'], [B, 'bob']].map(async ([env, who]) => {
      await S(env, '--profile', 'work', 'open', `${SITE}/?who=${who}`);
      await S(env, '--profile', 'work', 'cookies', 'set', 'sessionid', who, '--domain', '.instagram.com', '--expires', String(Math.floor(Date.now() / 1000) + 86400));
      await S(env, '--profile', 'work', 'sync', 'push');
    }));
    ok(row('work@LAPTOP-AAA').hash !== row('work@DESKTOP-BBB').hash, 'rows are the same');
    ok(!fs.existsSync(path.join(STORE, 'work.meta.json')), 'the shared row was written');
  });

  await test('the home page lists both, this computer first, and needs its key', async () => {
    url = new URL((await S(B, '--profile', 'work', 'homescreen', '--url-only')).trim());
    api = async (p, body, key = url.searchParams.get('k')) => {
      const r = await fetch(url.origin + p, { method: body ? 'POST' : 'GET', headers: { 'x-surf-setup': key }, ...(body ? { body: JSON.stringify(body) } : {}) });
      return { status: r.status, ...await r.json() };
    };
    ok((await api('/setup/api/sessions', null, 'nope')).status === 403, 'answered without the key');
    const v = await api('/setup/api/sessions');
    ok(v.devices.map((d) => d.id).join() === 'DESKTOP-BBB,LAPTOP-AAA', JSON.stringify(v));
    ok(v.devices[0].current && v.devices[0].sites[0]?.as[0].open, `this computer is not marked: ${JSON.stringify(v)}`);
    ok(v.devices[1].sites.length === 1 && v.devices[1].sites[0].name === 'Instagram', JSON.stringify(v.devices[1]));
    ok(!/alice|bob/.test(fs.readFileSync(path.join(B.SURF_HOME, 'session-sites.json'), 'utf8')), 'a cookie value is in the cache file');
  });

  await test('opening the other computer\'s session uses a new profile with its logins', async () => {
    const r = await api('/setup/api/open-session', { key: 'work@LAPTOP-AAA', profile: 'work', device: 'LAPTOP-AAA', site: 'Instagram' });
    ok(r.ok && r.profile === 'work-aaa', JSON.stringify(r));
    const again = await api('/setup/api/open-session', { key: 'work@LAPTOP-AAA', profile: 'work', device: 'LAPTOP-AAA', site: 'Instagram' });
    ok(again.ok && again.profile === 'work-aaa', `second click: ${JSON.stringify(again)}`);
  });

  await test('closing that window saves it as this computer\'s own session', async () => {
    await S(B, '--profile', 'work-aaa', 'hide');
    ok(row('work-aaa@DESKTOP-BBB').cookie_count > 0, 'not saved');
    const text = await S(B, '--profile', 'work-aaa', 'eval', `fetch('${SITE}/').then(r => r.text())`).catch(() => '');
    await S(B, '--profile', 'work-aaa', 'open', SITE);
    ok(/login=alice/.test(text + await S(B, '--profile', 'work-aaa', 'text')), 'alice is not signed in');
    const ig = (await api('/setup/api/sessions')).devices[0].sites.find((s) => s.name === 'Instagram');
    ok(ig.as.map((a) => a.profile).sort().join() === 'work,work-aaa', JSON.stringify(ig));
  });

  await test('this computer\'s own logins were not touched, and nothing is pulled on its own', async () => {
    await S(B, '--profile', 'work', 'open', SITE);
    ok(/login=bob/.test(await S(B, '--profile', 'work', 'text')), 'bob was signed out');
  });

  await test('a made-up session is refused', async () => {
    for (const b of [{ key: 'x', profile: 'nope', device: 'LAPTOP-AAA', site: 'Instagram' }, { key: 'work@LAPTOP-AAA', profile: '../../evil', device: 'LAPTOP-AAA', site: 'Instagram' }, { key: 'work@LAPTOP-AAA', profile: 'work', device: 'LAPTOP-AAA', site: 'https://evil.test' }]) ok((await api('/setup/api/open-session', b)).status === 400, JSON.stringify(b));
  });
} finally {
  await Promise.all([[A, 'work'], [B, 'work'], [B, 'work-aaa']].map(([e, p]) => S(e, '--profile', p, 'stop').catch(() => {})));
  site.close();
  // Chrome can hold a file for a while after it exits on a busy PC. That is not a test failure.
  try { fs.rmSync(TMP, { recursive: true, force: true, maxRetries: 20, retryDelay: 500 }); } catch (e) { console.log(`  left ${TMP}: ${e.code}`); }
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
