// The one-file installer: install without Node or a checkout, update while running, damage, old installs.
//   node test/package/run.js [--no-build]     (builds dist-test/ itself, leaves PATH and the registry alone)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { nextPath } from '../../src/install.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const T = fs.mkdtempSync(path.join(os.tmpdir(), 'surf-package-'));
const WIN = process.platform === 'win32', X = WIN ? '.exe' : '';
const root = path.join(T, 'app root'), home = path.join(T, 'home'), exe = path.join(root, 'bin', `surf${X}`);
let pass = 0, failed = 0;
const test = async (n, f) => { const t = Date.now(); try { await f(); pass++; console.log(`  ok   ${n} (${Date.now() - t} ms)`); } catch (e) { failed++; console.log(`  FAIL ${n}\n       ${e.message}`); } };
const ok = (v, m = 'not true') => { if (!v) throw new Error(m); };

// No Node, no git, no surf on PATH. SURF_DAEMON is what an old checkout install leaves behind.
const PATH = WIN ? `${process.env.SystemRoot}\\System32;${process.env.SystemRoot}\\System32\\WindowsPowerShell\\v1.0` : '/usr/bin:/bin';
const env = { ...process.env, PATH, Path: PATH, SURF_APP_ROOT: root, SURF_HOME: home, SURF_DAEMON: path.join(T, 'gone', 'src', 'daemon.js'), SURF_ONBOARD: '0', SURF_NO_ACCOUNT: '1', SURF_PROFILE: '', SURF_SESSION: '', SURF_AGENT: '', SURF_NODE: '' };
if (WIN) delete env.PATH;
const run = (file, args, more = {}) => new Promise((done) => {
  const p = spawn(file, args, { env: { ...env, ...more }, cwd: T, windowsHide: true });
  let out = '';
  p.stdout.on('data', (d) => (out += d)); p.stderr.on('data', (d) => (out += d));
  p.on('exit', (code) => setTimeout(() => done({ code, out }), 50)); p.on('error', (e) => done({ code: -1, out: e.message }));
});
const surf = async (...a) => { const r = await run(exe, a); if (r.code) throw new Error(`surf ${a[0]}: ${r.out}`); return r.out; };
const current = () => fs.readFileSync(path.join(root, 'current'), 'utf8');
const state = () => JSON.parse(fs.readFileSync(path.join(home, 'daemon.json'), 'utf8'));
const install = (f) => run(f, ['--no-system', '--no-setup']);

const out = path.join(T, 'dist');
execFileSync(process.execPath, ['scripts/package.mjs', '--fast', '--out', out, ...(process.argv.includes('--no-build') ? ['--no-build'] : [])], { cwd: ROOT, stdio: 'inherit' });
const one = path.join(out, fs.readdirSync(out)[0]);
// The same package under another version: what an update looks like.
const { zstdCompressSync, zstdDecompressSync } = await import('node:zlib');
function repack(from, to, version) {
  const b = fs.readFileSync(from), len = Number(b.readBigUInt64LE(b.length - 48)), start = b.length - 48 - len;
  const raw = zstdDecompressSync(b.subarray(start, start + len)), n = raw.readUInt32LE(0), was = raw.subarray(4, 4 + n).toString();
  ok(was.length === version.length, 'same length, please');
  raw.write(version, 4);
  const at = raw.lastIndexOf(`"version": "${was}"`); raw.write(version, at + 12);
  const packed = zstdCompressSync(raw), foot = Buffer.alloc(48);
  foot.writeBigUInt64LE(BigInt(packed.length)); crypto.createHash('sha256').update(packed).digest().copy(foot, 8); foot.write('SURFPKG1', 40);
  fs.writeFileSync(to, Buffer.concat([b.subarray(0, start), packed, foot]), { mode: 0o755 });
}

const site = http.createServer((q, r) => { r.setHeader('content-type', 'text/html'); if (q.url === '/in') r.setHeader('set-cookie', 'sid=abc; HttpOnly; Max-Age=864000'); r.end(`<h1>${/sid=abc/.test(q.headers.cookie || '') ? 'Signed in' : 'Signed out'}</h1>`); });
await new Promise((r) => site.listen(0, '127.0.0.1', r));
const S = `http://localhost:${site.address().port}`;
let v1;

await test('a computer without Node or git: the file installs, surf opens a page', async () => {
  const r = await install(one); ok(r.code === 0, r.out); ok(/is installed/.test(r.out), r.out);
  v1 = current();
  ok(fs.statSync(exe).size < 5e6, 'the installed client still carries the payload');
  await surf('open', `${S}/in`);
  await surf('open', S); ok(/Signed in/.test(await surf('text')));
});
await test('everything runs from the installed folder', async () => {
  const st = state(); ok(st.version === v1, st.version);
  if (WIN) { const p = execFileSync('powershell', ['-NoProfile', '-Command', `(Get-CimInstance Win32_Process -Filter 'ProcessId=${st.pid}').CommandLine`], { encoding: 'utf8' }); ok(p.split(root).length === 3, p); }
  ok(fs.existsSync(path.join(root, 'app', v1, 'bin', `bw${X}`)), 'no Bitwarden CLI');
  for (const c of [['profile'], ['remote', 'status'], ['help']]) await surf(...c);
});
const two = path.join(T, `two${X}`);
await test('an update while the browser runs: nothing breaks, the new version takes over when idle, the login is still there', async () => {
  const v2 = v1.slice(0, -4) + 'beef'; repack(one, two, v2);
  const r = await install(two); ok(r.code === 0, r.out); ok(current() === v2);
  ok(fs.existsSync(path.join(root, 'app', v1, 'src', 'daemon.js')), 'the running version was deleted');
  // While someone has tabs open the old one keeps going, complete. Once they are done the next command is the new one.
  ok(/Signed in/.test(await surf('open', S, '--snap')), 'login lost'); ok(state().version === v1, 'switched in the middle of work');
  await surf('done');
  ok(/Signed in/.test(await surf('open', S, '--snap')), 'login lost'); ok(state().version === v2, 'still the old version');
});
await test('surf update: fetches the newest release, checks it, installs it, cleans up the old one', async () => {
  const v3 = v1.slice(0, -4) + 'cafe', three = path.join(T, `three${X}`); repack(one, three, v3);
  const body = fs.readFileSync(three); let digest = 'sha256:' + '0'.repeat(64);
  const rel = http.createServer((q, r) => { if (q.url === '/f') { r.end(body); return; } r.end(JSON.stringify({ tag_name: 'v' + v3, assets: [{ name: `surf-${process.platform}-${process.arch}${X}`, size: body.length, digest, browser_download_url: `http://127.0.0.1:${rel.address().port}/f` }] })); });
  await new Promise((r) => rel.listen(0, '127.0.0.1', r));
  const go = () => run(exe, ['update', '--no-system', '--no-setup'], { SURF_UPDATE_URL: `http://127.0.0.1:${rel.address().port}/` });
  let r = await go(); ok(r.code === 1 && /damaged/.test(r.out) && current() !== v3, r.out);
  digest = 'sha256:' + crypto.createHash('sha256').update(body).digest('hex');
  await surf('stop');
  r = await go(); ok(r.code === 0 && current() === v3, r.out);
  ok(!fs.existsSync(path.join(root, 'app', v1)), 'the first version is still there');
  r = await go(); ok(/newest version/.test(r.out), r.out);
  rel.close();
  ok(/Signed in/.test(await surf('open', S, '--snap')), 'login lost');
});
await test('a damaged file changes nothing, installing again repairs', async () => {
  const b = fs.readFileSync(one); b[b.length - 5000] ^= 1; const bad = path.join(T, `bad${X}`); fs.writeFileSync(bad, b, { mode: 0o755 });
  const was = current(); let r = await install(bad); ok(r.code === 1 && /damaged/.test(r.out) && current() === was, r.out);
  await surf('stop'); r = await install(one); ok(r.code === 0 && current() === v1, r.out);
  const f = path.join(root, 'app', v1, 'src', 'merge.js'); fs.rmSync(f);
  r = await install(one); ok(r.code === 0 && fs.existsSync(f), r.out);
});
await test('a copy of the client elsewhere on PATH finds the installed surf', async () => {
  const d = path.join(T, 'local bin'); fs.mkdirSync(d); fs.copyFileSync(exe, path.join(d, `surf${X}`)); fs.writeFileSync(path.join(d, 'surf.app'), root + '\n');
  const r = await run(path.join(d, `surf${X}`), ['open', S, '--snap']); ok(/Signed in/.test(r.out), r.out);
});
await test('PATH: the old checkout leaves, everything else stays', () => {
  const r = nextPath('C:\\a;C:\\old\\bin;;C:\\B b', 'C:\\surf\\bin', (d) => d === 'C:\\old\\bin');
  ok(r === 'C:\\a;C:\\B b;C:\\surf\\bin', r); ok(nextPath(r, 'C:\\surf\\bin', () => false) === r);
});
if (WIN) await test('takes over from a git checkout install: nothing points at the checkout any more, its files stay', async () => {
  const user = path.join(T, 'user'), old = path.join(T, 'old surf'), lb = path.join(user, '.local', 'bin'), menu = path.join(T, 'roaming', 'Microsoft', 'Windows', 'Start Menu', 'Programs');
  for (const d of [lb, path.join(user, 'Desktop'), path.join(menu, 'Startup'), path.join(old, 'src'), path.join(old, 'bin'), path.join(old, 'home', 'profiles', 'me')]) fs.mkdirSync(d, { recursive: true });
  for (const f of ['package.json', 'src/daemon.js', 'bin/surf.js']) fs.writeFileSync(path.join(old, f), '{}');
  fs.writeFileSync(path.join(lb, 'surf.exe'), 'old'); fs.symlinkSync(path.join(old, 'src'), path.join(user, '.local', 'src'), 'junction');
  const app = path.join(root, 'app', current()), vars = { SURF_DAEMON: path.join(old, 'src', 'daemon.js'), Path: `C:\\x;${path.join(old, 'bin')}` };
  const code = `import { system } from ${JSON.stringify(new URL('file:///' + path.join(app, 'src', 'install.js').replace(/\\/g, '/')).href)}; const v = ${JSON.stringify(vars)};
    const home = system(${JSON.stringify(root)}, ${JSON.stringify(app)}, ${JSON.stringify(exe)}, { getVar: (n) => v[n] || '', setVar: (n, x) => { v[n] = x; return true; } }); console.log('@' + JSON.stringify({ v, home }));`;
  fs.writeFileSync(path.join(T, 'sys.mjs'), code);
  const r = await run(path.join(app, 'node.exe'), [path.join(T, 'sys.mjs')], { USERPROFILE: user, APPDATA: path.join(T, 'roaming'), LOCALAPPDATA: path.join(T, 'local'), SURF_HOME: '' });
  const { v, home: h } = JSON.parse(r.out.split('@')[1] || 'null') || {}; ok(v, r.out);
  ok(v.SURF_DAEMON === null && v.Path === `C:\\x;${path.join(root, 'bin')}`, JSON.stringify(v));
  ok(h === path.join(old, 'home') && v.SURF_HOME === h, 'profiles inside the checkout were lost: ' + h);
  ok(!fs.existsSync(path.join(user, '.local', 'src')) && fs.existsSync(path.join(old, 'src', 'daemon.js')), 'link still there, or its target gone');
  ok(fs.readFileSync(path.join(lb, 'surf.exe')).equals(fs.readFileSync(exe)) && fs.readFileSync(path.join(lb, 'surf.app'), 'utf8').trim() === root, 'the copy on PATH is old');
  const lnk = fs.readFileSync(path.join(user, 'Desktop', 'Surf.lnk')).toString('latin1').replace(/\0/g, ''); ok(lnk.includes('surf.exe') && !lnk.includes('old surf'), 'shortcut');
});
await run(exe, ['stop']); site.close();
await new Promise((r) => setTimeout(r, 1500));
try { fs.rmSync(T, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 }); } catch (e) { console.log(`  left ${T}: ${e.code}`); }
console.log(`\n${pass} passed, ${failed} failed`); process.exit(failed ? 1 : 0);
