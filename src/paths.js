import path from 'node:path';
import { fileURLToPath } from 'node:url';

// SURF_HOME isolates everything: profile, daemon state, screenshots.
// Without it, everything lives in this repo's home/ folder, so profiles travel with the repo.
export const REPO_HOME = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'home');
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
