import os from 'node:os';
import path from 'node:path';

// SURF_HOME isolates everything: profile, daemon state, screenshots.
// SURF_SESSION=<name> (or --session <name>) is a named home under the default one.
// Clients resolve this and pass SURF_HOME to the daemon, so the daemon only reads SURF_HOME.
export function resolveHome(session = process.env.SURF_SESSION) {
  const base = process.env.SURF_HOME || path.join(os.homedir(), '.surf');
  return session && session !== 'default' ? path.join(base, 'sessions', session) : base;
}

export const HOME = resolveHome();
export const STATE = path.join(HOME, 'daemon.json');
export const LOG = path.join(HOME, 'daemon.log');
export const PROFILE = path.join(HOME, 'profile');
export const SHOTS = path.join(HOME, 'shots');
