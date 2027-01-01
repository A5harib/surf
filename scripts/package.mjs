// Builds surf as one file: the native client with surf's code, Node and the Bitwarden CLI packed inside.
// Running that file installs or updates surf (client/src/package.rs). Only files git tracks go in, so nothing
// private in the folder can end up in it.
//   node scripts/package.mjs [--no-build] [--fast] [--out dir]     -> dist/surf-win32-x64.exe
//   node scripts/package.mjs --publish                             also releases it on GitHub, for "surf update"
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2), flag = (f) => argv.includes(f);
const WIN = process.platform === 'win32', X = WIN ? '.exe' : '';
const out = path.resolve(ROOT, argv.includes('--out') ? argv[argv.indexOf('--out') + 1] : 'dist');
const git = (...a) => execFileSync('git', ['-C', ROOT, ...a], { encoding: 'utf8' }).trim();

if (flag('--publish')) {
  if (git('status', '--porcelain')) throw new Error('commit your changes first: a release has to match a commit');
  if (!git('branch', '-r', '--contains', 'HEAD')) throw new Error('push this commit first');
}
const cargo = [path.join(os.homedir(), '.cargo', 'bin', `cargo${X}`)].find((c) => fs.existsSync(c)) || 'cargo';
if (!flag('--no-build')) execFileSync(cargo, ['build', '--release'], { cwd: path.join(ROOT, 'client'), stdio: 'inherit' });
if (!fs.existsSync(path.join(ROOT, 'bin', `bw${X}`))) execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'ensure-bw.mjs')], { stdio: 'inherit' });

const files = new Map(); // path in the package -> [source, executable]
for (const f of git('ls-files', '--', 'src', 'spec', 'extensions', 'SKILL.md', 'bin/surf.js', 'scripts/install-icon.mjs', 'site/public/icon.svg', 'site/public/icon-192.png', 'site/public/surf.ico').split('\n')) files.set(f, [path.join(ROOT, f), 0]);
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const addModule = (name, optional) => {
  const dir = path.join(ROOT, 'node_modules', name);
  if (files.has(`node_modules/${name}/package.json`)) return;
  if (!fs.existsSync(dir)) { if (optional) return; throw new Error(`${name} is missing, run npm install`); }
  for (const e of fs.readdirSync(dir, { recursive: true, withFileTypes: true })) {
    const abs = path.join(e.parentPath, e.name);
    if (e.isFile() && !/\.(d\.ts|map|md)$/.test(e.name)) files.set(path.relative(ROOT, abs).split(path.sep).join('/'), [abs, 0]);
  }
  for (const d of Object.keys(JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).dependencies || {})) addModule(d);
};
for (const d of Object.keys(pkg.dependencies)) addModule(d);
for (const d of Object.keys(pkg.optionalDependencies || {})) addModule(d, true);
files.set(`node${X}`, [process.execPath, 1]);
files.set(`bin/bw${X}`, [path.join(ROOT, 'bin', `bw${X}`), 1]);

const client = fs.readFileSync(path.join(ROOT, 'client', 'target', 'release', `surf${X}`));
const body = [...files].sort(([a], [b]) => (a < b ? -1 : 1)).map(([rel, [src, x]]) => [rel, x, fs.readFileSync(src)]);
const id = crypto.createHash('sha256').update(client);
for (const [rel, , data] of body) id.update(rel).update('\0').update(data);
const version = `${pkg.version}-${id.digest('hex').slice(0, 10)}`;
body.push(['package.json', 0, Buffer.from(JSON.stringify({ name: pkg.name, version, packaged: true, type: 'module', private: true }, null, 2))]);

const str = (s) => { const b = Buffer.from(s), n = Buffer.alloc(4); n.writeUInt32LE(b.length); return Buffer.concat([n, b]); };
const parts = [str(version)];
for (const [rel, x, data] of body) { const h = Buffer.alloc(9); h[0] = x; h.writeBigUInt64LE(BigInt(data.length), 1); parts.push(str(rel), h, data); }
parts.push(str(''));
const raw = Buffer.concat(parts), C = zlib.constants;
const packed = zlib.zstdCompressSync(raw, { params: { [C.ZSTD_c_compressionLevel]: flag('--fast') ? 3 : 19, [C.ZSTD_c_nbWorkers]: 4 } });
const foot = Buffer.alloc(48);
foot.writeBigUInt64LE(BigInt(packed.length));
crypto.createHash('sha256').update(packed).digest().copy(foot, 8);
foot.write('SURFPKG1', 40);
fs.mkdirSync(out, { recursive: true });
const file = path.join(out, `surf-${process.platform}-${process.arch}${X}`);
fs.writeFileSync(file, Buffer.concat([client, packed, foot]), { mode: 0o755 });
console.log(`surf ${version}: ${body.length} files, ${(raw.length / 1e6).toFixed(0)} MB packed to ${(packed.length / 1e6).toFixed(0)} MB\n${file}`);
if (flag('--publish')) execFileSync('gh', ['release', 'create', `v${version}`, file, '-R', 'A5harib/surf', '--target', git('rev-parse', 'HEAD'), '--title', `surf ${version}`, '--notes', 'Run the file to install or update Surf.'], { stdio: 'inherit' });
