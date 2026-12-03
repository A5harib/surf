import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// SURF_HOME isolates everything: profile, daemon state, screenshots.
// New installs default to the OS user data dir (%LOCALAPPDATA%\surf or ~/.surf) so profiles never live in git.
// Existing checkouts that already have <repo>/home/profiles keep working without losing data until migrated.
export const LEGACY_REPO_HOME = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'home');
export function osUserHome() {
  if (process.platform === 'win32') {
    return process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'surf') : path.join(os.homedir(), '.surf');
  }
  return process.env.XDG_DATA_HOME ? path.join(process.env.XDG_DATA_HOME, 'surf') : path.join(os.homedir(), '.surf');
}
export function defaultBaseHome() {
  const userDir = osUserHome();
  if (fs.existsSync(userDir)) return userDir;
  if (fs.existsSync(path.join(LEGACY_REPO_HOME, 'profiles')) || fs.existsSync(path.join(LEGACY_REPO_HOME, 'profile'))) {
    return LEGACY_REPO_HOME;
  }
  return userDir;
}
export const REPO_HOME = defaultBaseHome();
// SURF_SESSION=<name> (or --session <name>) is a named home under the default one.
// Clients resolve this and pass SURF_HOME to the daemon, so the daemon only reads SURF_HOME.
export function resolveHome(session = process.env.SURF_SESSION) {
  const base = process.env.SURF_HOME || REPO_HOME;
  return session && session !== 'default' ? path.join(base, 'sessions', session) : base;
}

export const HOME = resolveHome();
export const STATE = path.join(HOME, 'daemon.json');   // {port, token, pid, started}, mode 0600
export const LOCK = path.join(HOME, 'daemon.lock');    // exclusive-create, holds the daemon pid
export const LOG = path.join(HOME, 'daemon.log');
export const PROFILE = path.join(HOME, 'profile');
export const CHROME_STATE = path.join(HOME, 'chrome.json'); // {pid, port, headed, tabs, cur}: lets a new daemon adopt or restore
export const SHOTS = path.join(HOME, 'shots');
