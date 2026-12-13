// Per-user, no-admin logon autostart for the remote connector.
//   Windows: %APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\surf-remote.vbs (runs hidden via wscript)
//   macOS:   ~/Library/LaunchAgents/com.surf.remote.plist
//   Linux:   ~/.config/autostart/surf-remote.desktop
//
// Starts `node <src/remote.js> start --if-paired` at logon so the saved pairing comes online automatically
// without a console window or a new pairing code.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'remote.js');

function vbsQuote(s) {
  return '"' + String(s).replace(/"/g, '""') + '"';
}

function xmlEscape(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function desktopExecQuote(s) {
  return '"' + String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\$/g, '\\$').replace(/`/g, '\\`') + '"';
}

export function autostartTarget({ platform = process.platform, env = process.env, home = os.homedir() } = {}) {
  if (platform === 'win32') {
    const appData = env.APPDATA || path.join(home, 'AppData', 'Roaming');
    return {
      method: 'windows-startup-vbs',
      file: path.join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup', 'surf-remote.vbs'),
    };
  }
  if (platform === 'darwin') {
    return {
      method: 'macos-launch-agent',
      file: path.join(home, 'Library', 'LaunchAgents', 'com.surf.remote.plist'),
    };
  }
  const cfg = env.XDG_CONFIG_HOME || path.join(home, '.config');
  return {
    method: 'xdg-autostart',
    file: path.join(cfg, 'autostart', 'surf-remote.desktop'),
  };
}

export function renderAutostart({ platform = process.platform, base, nodePath = process.execPath, scriptPath = DEFAULT_SCRIPT } = {}) {
  const absBase = path.resolve(base);
  const absScript = path.resolve(scriptPath);
  if (platform === 'win32') {
    // WScript.Shell.Run(cmd, 0, False): window style 0 hides the console completely.
    const cmd = `"${nodePath}" "${absScript}" start --if-paired`;
    return [
      '\' surf remote autostart (managed by "surf remote autostart on|off")',
      'Set sh = CreateObject("WScript.Shell")',
      'Set env = sh.Environment("Process")',
      `env("SURF_HOME") = ${vbsQuote(absBase)}`,
      `sh.Run ${vbsQuote(cmd)}, 0, False`,
      '',
    ].join('\r\n');
  }
  if (platform === 'darwin') {
    return [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
      '<plist version="1.0">',
      '<dict>',
      '  <key>Label</key><string>com.surf.remote</string>',
      '  <key>ProgramArguments</key>',
      '  <array>',
      `    <string>${xmlEscape(nodePath)}</string>`,
      `    <string>${xmlEscape(absScript)}</string>`,
      '    <string>start</string>',
      '    <string>--if-paired</string>',
      '  </array>',
      '  <key>EnvironmentVariables</key>',
      '  <dict>',
      `    <key>SURF_HOME</key><string>${xmlEscape(absBase)}</string>`,
      '  </dict>',
      '  <key>RunAtLoad</key><true/>',
      '</dict>',
      '</plist>',
      '',
    ].join('\n');
  }
  return [
    '[Desktop Entry]',
    'Type=Application',
    'Name=surf remote',
    'Comment=Start the surf remote connector using the saved pairing',
    `Exec=env SURF_HOME=${desktopExecQuote(absBase)} ${desktopExecQuote(nodePath)} ${desktopExecQuote(absScript)} start --if-paired`,
    'Terminal=false',
    'X-GNOME-Autostart-enabled=true',
    '',
  ].join('\n');
}

export function statusAutostart(opts = {}) {
  const { method, file } = autostartTarget(opts);
  return { enabled: fs.existsSync(file), method, path: file };
}

export function enableAutostart(base, opts = {}) {
  const { method, file } = autostartTarget(opts);
  const content = renderAutostart({ ...opts, base });
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, { encoding: 'utf8', mode: 0o600 });
  return { enabled: true, method, path: file };
}

export function disableAutostart(opts = {}) {
  const { method, file } = autostartTarget(opts);
  const existed = fs.existsSync(file);
  try { fs.unlinkSync(file); } catch {}
  return { enabled: false, removed: existed, method, path: file };
}
