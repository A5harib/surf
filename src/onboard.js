// The two things a person has to do once: sign in to Surf (saved sessions, remote access) and to Bitwarden
// (passwords). setup.json in surf's base folder remembers how far they got:
//   { sessions, flow, synced: { at, sites, profiles } }
// sessions counts browser starts. Until both are done every start tells the agent so, and every 10th asks it to
// bring it up with the person. flow: the sign-in page opened by itself once, after an install or an update.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readPairing } from './remote/config.js';
import { isVaultConfigured } from './onepassword.js';

const FLOW = 1; // raise it when an update needs people to go through the page again
export const EVERY = 10;
const REMOTE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'remote.js');
const file = (base) => path.join(base, 'setup.json');
const read = (base) => { try { return JSON.parse(fs.readFileSync(file(base), 'utf8')) || {}; } catch { return {}; } };

export function save(base, patch) {
  const next = { ...read(base), ...patch };
  fs.mkdirSync(base, { recursive: true });
  const tmp = `${file(base)}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n');
  fs.renameSync(tmp, file(base));
  return next;
}

// Never in a test, a CI job or a throwaway home: nobody is there to answer, and a page would pop up on someone's screen.
export function enabled(base) {
  if (process.env.SURF_ONBOARD) return process.env.SURF_ONBOARD !== '0';
  return !process.env.CI && !path.resolve(base).toLowerCase().startsWith(path.resolve(os.tmpdir()).toLowerCase());
}

const homes = (base) => {
  let names = [];
  try { names = fs.readdirSync(path.join(base, 'profiles')); } catch {}
  return [base, ...names.map((n) => path.join(base, 'profiles', n))];
};
export function setupState(base) {
  const s = read(base);
  return { surf: !!readPairing(base), bitwarden: homes(base).some((h) => isVaultConfigured(h)), sessions: s.sessions || 0, flow: s.flow === FLOW, synced: s.synced || null };
}

export const countSession = (base) => save(base, { sessions: (read(base).sessions || 0) + 1 }).sessions;

// -> a line for the agent, or null once both are done.
export function reminder(base) {
  const s = setupState(base);
  if (s.surf && s.bitwarden) return null;
  const missing = [!s.surf && 'Surf', !s.bitwarden && 'Bitwarden'].filter(Boolean);
  const how = [!s.surf && '"surf remote connect" opens the Surf sign-in page (Google)', !s.bitwarden && '"surf show --home" opens Bitwarden sign-in and the Chrome password import'].filter(Boolean).join('; ');
  const due = s.sessions > 0 && s.sessions % EVERY === 0;
  if (due) return `ASK THE USER NOW (surf session ${s.sessions}): they have not signed in to ${missing.join(' or ')} yet. ${!s.surf ? 'Signing in to Surf keeps their logins the same on all their computers. ' : ''}${!s.bitwarden ? 'Bitwarden lets you fill in their saved passwords without seeing them. ' : ''}Offer to open it: ${how}.`;
  return `setup not finished: ${missing.join(' and ')} sign-in missing (surf session ${s.sessions}, ask the user at ${(Math.floor(s.sessions / EVERY) + 1) * EVERY}). ${how}.`;
}

export const markFlow = (base) => save(base, { flow: FLOW });

// Opens the sign-in page, waits for the person, syncs, then opens the home page for Bitwarden. In the background.
export function startConnect(base) {
  const log = fs.openSync(path.join(base, 'remote.log'), 'a');
  const p = spawn(process.execPath, [REMOTE, 'connect', '--first-run'], { detached: true, stdio: ['ignore', log, log], windowsHide: true, env: { ...process.env, SURF_HOME: base, SURF_PROFILE: '', SURF_SESSION: '' } });
  p.on('error', () => {});
  p.unref();
  fs.closeSync(log);
}
// Once per install or update. A computer that is already linked goes through it too: its logins get saved.
// -> what to tell the agent, or null.
export function firstRun(base) {
  if (!enabled(base)) return null;
  const s = setupState(base);
  if (s.flow) return null;
  if (!s.surf) markFlow(base); // asked once; from here on the reminder asks
  startConnect(base);
  return s.surf ? null : 'Surf just opened its sign-in page in the browser. Tell the user: sign in with Google there and press "Link this computer" to get their logins on this computer.';
}

// The installer's last step. Installing again asks again.
export function afterInstall(base) {
  if (!enabled(base)) return 'skipped (no one to ask here)';
  const was = setupState(base);
  if (was.surf && was.flow) return 'already signed in';
  if (!was.surf) save(base, { flow: 0 });
  firstRun(base);
  return was.surf ? 'already signed in, syncing your logins in the background' : 'opening the Surf website: sign in with Google and press "Link this computer".\nNo screen? Run: surf remote connect --no-open';
}
