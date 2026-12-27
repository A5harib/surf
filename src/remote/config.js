// Where remote mode keeps its files. One set per computer, in surf's base home (not per profile):
//   remote.json      the pairing: site, device id, device key. Mode 0600. Delete it (surf remote unpair) to unpair.
//   remote-run.json  the running connector: pid, local port, tunnel URL. Gone when it stops.
//   remote.log       the connector's log. Never holds a token, a key or anything typed into a page.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { REPO_HOME } from '../paths.js';

export const DEFAULT_SITE = process.env.SURF_REMOTE_SITE || 'https://surf-remote.vercel.app';

// A daemon gets SURF_HOME=<base>/profiles/<name> (or sessions/<name>); the base is two levels up.
export function baseOf(home) {
  const h = path.resolve(home);
  const parent = path.basename(path.dirname(h));
  return parent === 'profiles' || parent === 'sessions' ? path.dirname(path.dirname(h)) : h;
}
export function profileOf(home) {
  const h = path.resolve(home);
  const parent = path.basename(path.dirname(h));
  return parent === 'profiles' || parent === 'sessions' ? path.basename(h) : 'default';
}
export const baseHome = () => process.env.SURF_HOME || REPO_HOME;

export const files = (base = baseHome()) => ({
  pair: path.join(base, 'remote.json'),
  run: path.join(base, 'remote-run.json'),
  lock: path.join(base, 'remote.lock'),
  log: path.join(base, 'remote.log'),
});

const readJSON = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };
export const alive = (pid) => { if (!pid) return false; try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

// -> { site, deviceId, deviceKey, name, pairedAt } or null
export function readPairing(base) {
  const p = readJSON(files(base).pair);
  return p && p.site && p.deviceId && p.deviceKey ? p : null;
}
function restrictFile(f) {
  try { fs.chmodSync(f, 0o600); } catch {}
  if (process.platform === 'win32') {
    try {
      const user = process.env.USERNAME || os.userInfo().username;
      if (user) {
        const principal = process.env.USERDOMAIN ? `${process.env.USERDOMAIN}\\${user}` : user;
        execFileSync('icacls', [f, '/inheritance:r', '/grant:r', `${principal}:(R,W)`], { stdio: 'ignore', timeout: 5000, windowsHide: true });
      }
    } catch {}
  }
}

export function writePairing(base, p) {
  fs.mkdirSync(base, { recursive: true });
  const f = files(base).pair;
  fs.writeFileSync(f, JSON.stringify(p, null, 2), { mode: 0o600 });
  restrictFile(f);
}
export function removePairing(base) { try { fs.unlinkSync(files(base).pair); } catch {} }

// -> { pid, port, tunnel, site, started } of a live connector, or null
export function readRun(base) {
  const r = readJSON(files(base).run);
  return r && alive(r.pid) ? r : null;
}

// For the daemon: is there a paired connector running for this daemon's home? -> run info or null
export function connectorFor(home) {
  const base = baseOf(home);
  if (!readPairing(base)) return null;
  return readRun(base);
}

export function siteOrigin(base) {
  const p = readPairing(base);
  try { return new URL(p?.site || DEFAULT_SITE).origin; } catch { return null; }
}

// Direct link to open a profile's live view (or an active takeover) on the surf site.
export function takeoverUrl(site, deviceId, profile, siteId) {
  const base = String(site || DEFAULT_SITE).replace(/\/+$/, '');
  const q = new URLSearchParams({ device: deviceId, profile: profile || 'default' });
  if (siteId) q.set('takeover', siteId);
  return `${base}/live.html?${q}`;
}
