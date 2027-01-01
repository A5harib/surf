// What the home page does with saved logins: list them, open one.
import fs from 'node:fs';
import path from 'node:path';
import { NAME_RE, ensureDaemon, send } from './client.js';
import { siteRank, signedInSites } from './sites.js';
import { accountView } from './account.js';
import { baseOf, profileOf, readJSON } from './sync.js';
import { travels } from './merge.js';

const homeOf = (base, name) => (name === 'default' ? base : path.join(base, 'profiles', name));

// Every site the account is signed in to. `as` holds the profiles signed in there, newest save first.
export async function homeView(home) {
  const view = await accountView(home), current = profileOf(home);
  // Google logins stay on this computer, so they are listed from here and not from the account.
  for (const name of new Set(['default', ...view.profiles])) {
    const c = readJSON(path.join(homeOf(baseOf(home), name), 'cookies-cache.json'));
    for (const x of signedInSites(((Array.isArray(c) ? c : c?.cookies) || []).filter((k) => !travels(k)))) {
      if (x.until && x.until < Date.now()) continue;
      let s = view.sites.find((v) => v.name === x.name);
      if (!s) view.sites.push(s = { name: x.name, url: x.url, here: true, as: [] });
      s.as.push({ profile: name, by: null, at: null, savedAt: null });
    }
  }
  for (const s of view.sites) for (const a of s.as) if (a.profile === current) a.open = true;
  view.sites.sort((a, b) => siteRank(a.name) - siteRank(b.name) || a.name.localeCompare(b.name));
  return view;
}

// Runs one command in a profile's own daemon. Starting it with lazy leaves the browser closed until it is needed.
export async function inProfile(base, name, cmd, args = [], flags = {}) {
  const home = homeOf(base, name);
  fs.mkdirSync(home, { recursive: true });
  const st = await ensureDaemon({ name, home, state: path.join(home, 'daemon.json'), log: path.join(home, 'daemon.log') }, { lazy: true });
  const [r] = await send(st, [{ cmd, args, flags }]);
  if (!r?.ok) throw new Error(r?.error || `${cmd} failed`);
  return r.out;
}

export async function openSession({ profile, site } = {}, home) {
  const at = (await homeView(home)).sites.find((x) => x.name === site);
  if (!NAME_RE.test(profile || '') || !at?.as.some((a) => a.profile === profile)) throw new Error('that login is not in the list any more. Reload the page.');
  const base = baseOf(home), target = homeOf(base, profile);
  fs.mkdirSync(target, { recursive: true });
  // Same person, same Bitwarden: without this the new window would ask them to sign in again.
  try { fs.copyFileSync(path.join(home, 'onepassword.json'), path.join(target, 'onepassword.json'), fs.constants.COPYFILE_EXCL); } catch {}
  await inProfile(base, profile, 'show', [at.url]); // show brings the profile up to date first
  return { ok: true, profile };
}
