// What the home page does with saved sessions: list them per device, open one, connect this computer to the database.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { NAME_RE, ensureDaemon, send } from './client.js';
import { siteRank } from './sites.js';
import { baseOf, profileOf, listSessions, sourceOf, configureSync, loadConfig, deviceId } from './sync.js';

const homeOf = (base, name) => (name === 'default' ? base : path.join(base, 'profiles', name));

// Every device with the sites it is signed in to, this computer first. One row per site; `as` holds the profiles
// signed in there, newest save first, because the same site is often signed in under several.
export async function devicesView(home) {
  const view = await listSessions(home);
  if (!view.configured) return view;
  const current = profileOf(home);
  const here = view.devices.find((d) => d.current);
  if (!here) view.devices.unshift({ id: deviceId(), name: deviceId(), account: '', current: true, sessions: [] });
  return {
    ...view,
    devices: view.devices.map(({ sessions, ...d }) => {
      const sites = new Map();
      for (const s of sessions) {
        for (const { name, url } of s.sites) {
          if (!sites.has(name)) sites.set(name, { name, url, as: [] });
          sites.get(name).as.push({ key: s.key, profile: s.profile, savedAt: s.savedAt, ...(d.current && s.profile === current ? { open: true } : {}) });
        }
      }
      return { ...d, sites: [...sites.values()].sort((a, b) => siteRank(a.name) - siteRank(b.name) || a.name.localeCompare(b.name)) };
    }),
  };
}

// A session from another device never goes into a profile that already has its own logins here. It gets the same
// name when that is free, else "<name>-<device>", and opening it again reuses the same one.
function profileFor(base, key, profile, device) {
  const tail = device.replace(/^(DESKTOP|LAPTOP)-/i, '').toLowerCase();
  const stem = `${profile.slice(0, 39 - Math.min(tail.length, 16))}-${tail.slice(0, 16)}`;
  for (const name of [profile, stem, ...[2, 3, 4, 5].map((n) => `${stem.slice(0, 38)}-${n}`)]) {
    const h = homeOf(base, name);
    if (!fs.existsSync(path.join(h, 'profile')) || sourceOf(h) === key) return name;
  }
  throw new Error(`too many copies of ${profile} on this PC`);
}

async function run(st, cmd, args = [], flags = {}) {
  const [r] = await send(st, [{ cmd, args, flags }]);
  if (!r?.ok) throw new Error(r?.error || `${cmd} failed`);
  return r.out;
}

export async function openSession({ key, profile, device, site } = {}, home) {
  const base = baseOf(home);
  const view = await devicesView(home);
  const dev = view.devices.find((d) => d.id === device);
  const at = dev?.sites.find((x) => x.name === site);
  const hit = at?.as.find((s) => s.profile === profile && s.key === key);
  if (!hit || !NAME_RE.test(profile)) throw new Error('that session is not in the list any more. Reload the page.');
  const exists = fs.existsSync(path.join(homeOf(base, profile), 'profile'));
  const pull = !(dev.current && exists); // this PC's own profiles are already here, newer than their save
  const name = pull && !dev.current ? profileFor(base, key, profile, device) : profile;
  const target = homeOf(base, name);
  fs.mkdirSync(target, { recursive: true });
  // Same person, same Bitwarden: without this the new window would ask them to sign in again.
  try { fs.copyFileSync(path.join(home, 'onepassword.json'), path.join(target, 'onepassword.json'), fs.constants.COPYFILE_EXCL); } catch {}
  const paths = { name, home: target, state: path.join(target, 'daemon.json'), log: path.join(target, 'daemon.log') };
  const st = await ensureDaemon(paths, { lazy: true });
  if (pull) {
    try { await run(st, 'sync', ['pull'], { from: key, 'no-tabs': true }); }
    catch (e) { if (!/open for (the|a) person|surf hide/i.test(e.message)) throw e; } // its window is already open: just bring it forward
  }
  await run(st, 'show', [at.url]);
  return { ok: true, profile: name };
}

// The database settings live in Doppler, so a new PC signed in to Doppler needs nothing typed.
export function connectSync(home) {
  const project = process.env.SURF_DOPPLER_PROJECT || 'html', config = process.env.SURF_DOPPLER_CONFIG || 'dev_surf';
  let s;
  try {
    s = JSON.parse(execFileSync('doppler', ['secrets', 'download', '--no-file', '--format', 'json', '-p', project, '-c', config], { encoding: 'utf8', timeout: 20000, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }));
  } catch (e) {
    throw new Error(e.code === 'ENOENT' ? 'Doppler is not installed on this PC, and it holds the database settings.' : 'Could not read the database settings. Sign in to Doppler on this PC first.');
  }
  if (!s.SURF_SYNC_SUPABASE_URL || !s.SURF_SYNC_SUPABASE_KEY || !s.SURF_SYNC_PASSPHRASE) throw new Error(`Doppler ${project}/${config} is missing the Supabase settings.`);
  configureSync({ home, scope: 'base', backend: 'supabase', url: s.SURF_SYNC_SUPABASE_URL, key: s.SURF_SYNC_SUPABASE_KEY, table: s.SURF_SYNC_TABLE, passphrase: s.SURF_SYNC_PASSPHRASE, mode: 'device' });
  const cfg = loadConfig(home);
  return { ok: true, configured: cfg.configured, mode: cfg.mode };
}
