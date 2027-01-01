// Ensure the standalone Bitwarden CLI binary sits right next to bin/surf.exe.
// Runs automatically on npm install or manually via `node scripts/ensure-bw.mjs`.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BIN_DIR = path.resolve(HERE, '..', 'bin');
const WIN = process.platform === 'win32';
const MAC = process.platform === 'darwin';
const TARGET = path.join(BIN_DIR, WIN ? 'bw.exe' : 'bw');

if (fs.existsSync(TARGET)) process.exit(0);

const platform = WIN ? 'windows' : MAC ? 'macos' : 'linux';
const url = `https://vault.bitwarden.com/download/?app=cli&platform=${platform}`;
const tmpZip = path.join(os.tmpdir(), `surf-bw-${process.pid}.zip`);
const tmpDir = path.join(os.tmpdir(), `surf-bw-${process.pid}`);

try {
  fs.mkdirSync(BIN_DIR, { recursive: true });
  execFileSync(WIN ? 'curl.exe' : 'curl', ['-fSL', url, '-o', tmpZip], { stdio: 'inherit', timeout: 120000 });
  if (WIN) {
    execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', `Expand-Archive -Path '${tmpZip}' -DestinationPath '${tmpDir}' -Force`], { stdio: 'ignore' });
  } else {
    execFileSync('unzip', ['-o', tmpZip, '-d', tmpDir], { stdio: 'ignore' });
  }
  const src = path.join(tmpDir, WIN ? 'bw.exe' : 'bw');
  if (fs.existsSync(src)) {
    fs.copyFileSync(src, TARGET);
    if (!WIN) fs.chmodSync(TARGET, 0o755);
  }
} catch (e) {
  console.warn(`surf: could not download Bitwarden CLI automatically (${e.message})`);
} finally {
  try { fs.rmSync(tmpZip, { force: true }); } catch {}
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
}
