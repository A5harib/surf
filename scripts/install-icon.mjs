// Build a Windows .ico from site/public/icon-192.png and install Desktop + Start Menu shortcuts
// plus the Surf Chrome profile icon so Surf launches from its own icon instead of Chrome's.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const PNG_SRC = path.join(ROOT, 'site', 'public', 'icon-192.png');
const ICO_OUT = path.join(ROOT, 'site', 'public', 'surf.ico');

// Pack a PNG inside a standard single-image Windows ICO container (supported since Windows Vista).
function pngToIco(pngBuf) {
  const w = pngBuf.readUInt32BE(16);
  const h = pngBuf.readUInt32BE(20);
  const header = Buffer.alloc(6 + 16);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type: 1 = icon
  header.writeUInt16LE(1, 4); // count: 1 image
  header.writeUInt8(w >= 256 ? 0 : w, 6);
  header.writeUInt8(h >= 256 ? 0 : h, 7);
  header.writeUInt8(0, 8); // color palette
  header.writeUInt8(0, 9); // reserved
  header.writeUInt16LE(1, 10); // color planes
  header.writeUInt16LE(32, 12); // bits per pixel
  header.writeUInt32LE(pngBuf.length, 14); // image size
  header.writeUInt32LE(22, 18); // offset to PNG data
  return Buffer.concat([header, pngBuf]);
}

const png = fs.readFileSync(PNG_SRC);
const ico = pngToIco(png);
fs.writeFileSync(ICO_OUT, ico);

const localSurf = path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), '.surf'), 'surf');
fs.mkdirSync(localSurf, { recursive: true });
const installedIco = path.join(localSurf, 'surf.ico');
fs.writeFileSync(installedIco, ico);

// Replace Chrome's profile icon inside ~/.surf and %LOCALAPPDATA%\surf profiles if they exist.
const profileRoots = [
  path.join(os.homedir(), '.surf'),
  localSurf,
];
for (const base of profileRoots) {
  const dirs = [path.join(base, 'profile', 'Default')];
  const profsDir = path.join(base, 'profiles');
  if (fs.existsSync(profsDir)) {
    for (const name of fs.readdirSync(profsDir)) {
      dirs.push(path.join(profsDir, name, 'profile', 'Default'));
    }
  }
  for (const d of dirs) {
    if (fs.existsSync(d)) {
      try { fs.writeFileSync(path.join(d, 'Google Profile.ico'), ico); } catch {}
    }
  }
}

if (process.platform === 'win32') {
  const surfExe = process.env.SURF_EXE ? process.env.SURF_EXE : fs.existsSync(path.join(os.homedir(), '.local', 'bin', 'surf.exe'))
    ? path.join(os.homedir(), '.local', 'bin', 'surf.exe')
    : path.join(ROOT, 'bin', 'surf.exe');
  const desktopLnk = path.join(os.homedir(), 'Desktop', 'Surf.lnk');
  const startMenuLnk = path.join(process.env.APPDATA || '', 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Surf.lnk');
  // Pinning copies the shortcut, so a pinned Surf keeps its old arguments unless it is updated too.
  const pinnedLnk = path.join(process.env.APPDATA || '', 'Microsoft', 'Internet Explorer', 'Quick Launch', 'User Pinned', 'TaskBar', 'Surf.lnk');
  const esc = (s) => s.replace(/'/g, "''");
  const ps = [desktopLnk, startMenuLnk, ...(fs.existsSync(pinnedLnk) ? [pinnedLnk] : [])].filter((p) => p && fs.existsSync(path.dirname(p))).map((lnk) => `
$ws = New-Object -ComObject WScript.Shell
$s = $ws.CreateShortcut('${esc(lnk)}')
$s.TargetPath = '${esc(surfExe)}'
$s.Arguments = 'show --home'
$s.WorkingDirectory = '${esc(os.homedir())}'
$s.IconLocation = '${esc(installedIco)},0'
$s.WindowStyle = 7
$s.Description = 'Surf Browser'
$s.Save()
`).join('\n');
  execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps], { stdio: 'inherit', windowsHide: true });
  console.log(`installed icon: ${installedIco}`);
  console.log(`desktop shortcut: ${desktopLnk}`);
  console.log(`start menu shortcut: ${startMenuLnk}`);
}
