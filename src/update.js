// surf update: get the newest released surf file and run it. No git, no npm.
// SURF_UPDATE_URL points at another release description (tests).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { Readable } from 'node:stream';

const URL_ = process.env.SURF_UPDATE_URL || 'https://api.github.com/repos/A5harib/surf/releases/latest';
export const ASSET = `surf-${process.platform}-${process.arch}${process.platform === 'win32' ? '.exe' : ''}`;
const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

async function main() {
  if (!pkg.packaged) throw new Error('this surf runs from a source checkout. Build one with "node scripts/package.mjs" and run the file it makes');
  const r = await fetch(URL_, { headers: { accept: 'application/vnd.github+json', 'user-agent': 'surf' }, signal: AbortSignal.timeout(20000) });
  if (r.status === 404) { console.log('no release has been published yet'); return; }
  if (!r.ok) throw new Error(`could not look for updates (HTTP ${r.status})`);
  const rel = await r.json(), version = String(rel.tag_name || '').replace(/^v/, '');
  if (version === pkg.version) { console.log(`surf ${pkg.version} is the newest version`); return; }
  const a = (rel.assets || []).find((x) => x.name === ASSET);
  if (!a) throw new Error(`release ${version} has no file for this computer (${ASSET})`);
  const want = /^sha256:([0-9a-f]{64})$/.exec(a.digest || '')?.[1];
  if (!want) throw new Error(`release ${version} has no checksum, so it was not installed`);
  console.log(`downloading surf ${version} (${Math.round((a.size || 0) / 1e6)} MB)`);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'surf-update-')), file = path.join(dir, ASSET);
  try {
    const d = await fetch(a.browser_download_url, { headers: { 'user-agent': 'surf' } });
    if (!d.ok) throw new Error(`the download failed (HTTP ${d.status})`);
    const hash = crypto.createHash('sha256'), out = fs.createWriteStream(file, { mode: 0o755 });
    for await (const c of Readable.fromWeb(d.body)) { hash.update(c); if (!out.write(c)) await new Promise((ok) => out.once('drain', ok)); }
    await new Promise((ok, no) => out.end((e) => (e ? no(e) : ok())));
    if (hash.digest('hex') !== want) throw new Error('the download is damaged, try again');
    process.exitCode = spawnSync(file, process.argv.slice(2), { stdio: 'inherit' }).status ?? 1;
  } finally { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} }
}
main().catch((e) => { console.error(`error: ${e.message}`); process.exitCode = 1; });
