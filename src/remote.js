// surf remote: pair this computer with the surf site, and run the connector that lets you watch and drive
// surf's browser from your phone. Runs without a daemon (a local command, like surf profile).
//
//   surf remote connect [--site URL] [--name NAME] [--no-open]   pair once with a code (reuses saved pairing)
//   surf remote start [--tunnel auto|tailscale|cloudflared|none] [--public-url URL]
//   surf remote stop | status [--json] | open | unpair | autostart [on|off]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { files, readPairing, writePairing, removePairing, readRun, alive, DEFAULT_SITE } from './remote/config.js';
import { statusAutostart, enableAutostart, disableAutostart } from './remote/autostart.js';
import { siteClient } from './remote/connector.js';
import { base as baseDir, parse, profileName, readState } from './client.js';
import { account, accountView, linked } from './account.js';
import { signedInSites } from './sites.js';
import { inProfile } from './sessions.js';
import { setupState, save, markFlow } from './onboard.js';

const BASE = baseDir();
const F = files(BASE);
const CONNECTOR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'remote', 'connector.js');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = (s) => process.stdout.write(s + '\n');

const HELP = `surf remote: one browser on all your computers, and on your phone

  surf remote connect          sign in with Google and link this computer: its logins become the same as on your
                               other computers. Run again any time, it only does what is missing
  surf remote start            go online (starts the connector and the tunnel)
  surf remote stop             go offline
  surf remote status           paired? online? which tunnel? autostart?
  surf remote autostart on|off start the connector automatically when you log in (per-user, no admin)
  surf remote open             open the surf site
  surf remote unpair           go offline, disable autostart, and forget the pairing (also revokes on the site)

Options: --site URL (default ${DEFAULT_SITE}), --name NAME, --no-open, --force (pair again),
--tunnel auto|tailscale|cloudflared|none, --public-url URL (your own tunnel to the connector port, with --port N).
Agents: "surf handoff <message>" sends a takeover to your phone while remote mode is on.`;

function openUrl(url) {
  if (process.env.SURF_OPENED_LOG) { fs.appendFileSync(process.env.SURF_OPENED_LOG, url + '\n'); return true; } // tests
  try {
    if (process.platform === 'win32') spawn('cmd', ['/c', 'start', '""', url.replace(/&/g, '^&')], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    else spawn(process.platform === 'darwin' ? 'open' : 'xdg-open', [url], { detached: true, stdio: 'ignore' }).unref();
    return true;
  } catch { return false; }
}

function vbsQuote(s) {
  return '"' + String(s).replace(/"/g, '""') + '"';
}

// On Windows, shells and agent harnesses often wrap child processes in a Job Object that kills
// descendants when the shell exits, even with Node's { detached: true }. Delegating through the
// desktop explorer.exe spawns the connector under the user's desktop session so it survives exits.
async function startViaExplorer(args) {
  const vbs = path.join(BASE, `remote-launch-${process.pid}.vbs`);
  const cmd = [process.execPath, ...args, '--log'].map((a) => `"${String(a).replace(/"/g, '\\"')}"`).join(' ');
  const body = [
    'Set sh = CreateObject("WScript.Shell")',
    'Set env = sh.Environment("Process")',
    `env("SURF_HOME") = ${vbsQuote(path.resolve(BASE))}`,
    `sh.Run ${vbsQuote(cmd)}, 0, False`,
    '',
  ].join('\r\n');
  fs.writeFileSync(vbs, body, { encoding: 'utf8', mode: 0o600 });
  try {
    const p = spawn('explorer.exe', [vbs], { detached: true, stdio: 'ignore', windowsHide: true });
    p.unref();
    for (let i = 0; i < 120; i++) {
      await sleep(100);
      const r = readRun(BASE);
      if (r) return r;
    }
    return null;
  } catch {
    return null;
  } finally {
    try { fs.unlinkSync(vbs); } catch {}
  }
}

async function startConnector(flags) {
  const run = readRun(BASE);
  if (run) return run;
  const args = [CONNECTOR];
  for (const k of ['tunnel', 'port', 'public-url']) if (typeof flags[k] === 'string') args.push(`--${k}`, flags[k]);
  fs.mkdirSync(BASE, { recursive: true });
  if (process.platform === 'win32' && !flags['no-explorer'] && !process.env.SURF_REMOTE_TUNNEL) {
    const viaDesktop = await startViaExplorer(args);
    if (viaDesktop) return viaDesktop;
  }
  const logFd = fs.openSync(F.log, 'a');
  const child = spawn(process.execPath, args, { detached: true, stdio: ['ignore', logFd, logFd], windowsHide: true, env: { ...process.env, SURF_HOME: BASE } });
  child.unref();
  fs.closeSync(logFd);
  for (let i = 0; i < 300; i++) {
    await sleep(100);
    const r = readRun(BASE);
    if (r) return r;
    if (!alive(child.pid)) break;
  }
  const tail = (() => { try { return fs.readFileSync(F.log, 'utf8').trim().split('\n').slice(-3).join('\n'); } catch { return ''; } })();
  throw new Error(`the connector did not start. Last lines of ${F.log}:\n${tail}`);
}

async function stopConnector() {
  const run = readRun(BASE);
  if (!run) return false;
  fs.writeFileSync(F.run + '.stop', String(Date.now()));
  for (let i = 0; i < 100 && alive(run.pid); i++) await sleep(100);
  if (alive(run.pid)) {
    try { if (process.platform === 'win32') execFileSync('taskkill', ['/PID', String(run.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }); else process.kill(run.pid, 'SIGKILL'); } catch {}
    try { fs.unlinkSync(F.run); } catch {}
    try { fs.unlinkSync(F.lock); } catch {}
  }
  try { fs.unlinkSync(F.run + '.stop'); } catch {}
  return true;
}

function online(run, pair) {
  const tunText = run.tunnel ? `${run.tunnelKind} tunnel ${run.tunnel}` : `${run.tunnelKind || 'none'} tunnel (reconnecting in background)`;
  return [
    `online as "${pair.name}" (${tunText})`,
    `open ${pair.site} on your phone and sign in with Google`,
    'agents: "surf handoff <message>" now sends a takeover to your phone',
  ].join('\n');
}

const hasBrowser = (name) => fs.existsSync(path.join(name === 'default' ? BASE : path.join(BASE, 'profiles', name), 'profile', 'Default'));

const signedInAnywhere = () => { try { const c = JSON.parse(fs.readFileSync(path.join(BASE, 'cookies-cache.json'), 'utf8')); return signedInSites(Array.isArray(c) ? c : c.cookies || []).length > 0; } catch { return false; } };

// Linked: bring every login here, save what only this computer has, then open the home page for Bitwarden.
async function finish(pair, args, flags) {
  await commands.start(args, flags).catch((e) => out(`note: not online for your phone yet (${e.message})`));
  let view;
  try { view = await accountView(BASE); } catch (e) {
    out(`sessions not synced: ${e.message}`);
    if (!/does not store/.test(e.message)) process.exitCode = 1; // an older site still does remote access
    return;
  }
  out(`account ${view.email || (await account(linked(BASE))).account}`);
  for (const n of view.profiles) if (n !== 'default') fs.mkdirSync(path.join(BASE, 'profiles', n), { recursive: true });
  const named = (() => { try { return fs.readdirSync(path.join(BASE, 'profiles')); } catch { return []; } })().filter(hasBrowser);
  // A computer nobody has used yet opens the profile used last elsewhere.
  const fresh = !fs.existsSync(path.join(BASE, 'current')) && !named.length && !signedInAnywhere() && view.profiles[0];
  if (fresh && fresh !== 'default') fs.writeFileSync(path.join(BASE, 'current'), fresh + '\n');
  const here = profileName();
  const failed = [];
  for (const n of [...new Set([here, ...(hasBrowser('default') ? ['default'] : []), ...named])]) {
    const st = readState({ state: path.join(n === 'default' ? BASE : path.join(BASE, 'profiles', n), 'daemon.json') });
    const wasUp = !!st && alive(st.pid);
    try { await inProfile(BASE, n, 'sync', ['push']); out(`  ${n}: synced`); } catch (e) {
      if (/surf hide|for you to use/i.test(e.message)) out(`  ${n}: its window is open, it syncs when that closes`);
      else { failed.push(n); out(`  ${n}: ${e.message}`); }
    }
    if (!wasUp && n !== here) await inProfile(BASE, n, 'stop').catch(() => {});
  }
  view = await accountView(BASE);
  if (failed.length) { out(`not everything synced: ${failed.join(', ')}. Run "surf remote connect" again.`); process.exitCode = 1; return; }
  save(BASE, { synced: { at: Date.now(), sites: view.sites.length, profiles: view.profiles.length } });
  markFlow(BASE);
  out(`sessions synced: ${view.sites.length} signed-in site${view.sites.length === 1 ? '' : 's'} in ${view.profiles.length} profile${view.profiles.length === 1 ? '' : 's'}`);
  if (setupState(BASE).bitwarden) return;
  if (flags['no-open']) return out('passwords: not connected. "surf show --home" opens Bitwarden sign-in');
  await inProfile(BASE, here, 'show', [], { home: true });
  out('opened the Surf window: sign in to Bitwarden there for passwords');
}

const commands = {
  async connect(args, flags) {
    const have = readPairing(BASE);
    if (have && !flags.force) {
      out(`already linked as "${have.name}" with ${have.site}`);
      return finish(have, args, flags);
    }
    const site = new URL(typeof flags.site === 'string' ? flags.site : DEFAULT_SITE).origin;
    const name = (typeof flags.name === 'string' ? flags.name : os.hostname()).slice(0, 60);
    const r = await fetch(`${site}/v1/pair/start`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name, platform: process.platform }), signal: AbortSignal.timeout(15000) });
    const p = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(p.error || `the site said HTTP ${r.status}`);
    const pairUrl = `${site}/#pair=${p.code}`;
    out(`open ${pairUrl}`);
    out(`sign in with Google there and press "Link this computer" (code ${p.code}, good for 10 minutes)`);
    if (!flags['no-open'] && openUrl(pairUrl)) out('opened it in your browser');
    else out('no screen? "surf open" that address works too: a signed-in Google account in surf is enough');
    out('waiting...');
    while (Date.now() < p.expiresAt + 5000) {
      await sleep(2000);
      const pr = await fetch(`${site}/v1/pair/poll`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ pairingId: p.pairingId, pollSecret: p.pollSecret }), signal: AbortSignal.timeout(15000) }).catch(() => null);
      if (!pr) continue;
      const j = await pr.json().catch(() => ({}));
      if (pr.status === 202) continue;
      if (j.status !== 'paired') throw new Error(`pairing ${j.status || 'failed'}. Run "surf remote connect" again.`);
      const pair = { site, deviceId: j.deviceId, deviceKey: j.deviceKey, name: j.name || name, pairedAt: Date.now() };
      writePairing(BASE, pair);
      out(`linked as "${pair.name}"`);
      return finish(pair, args, flags);
    }
    throw new Error('the code expired. Run "surf remote connect" again.');
  },

  async start(args, flags) {
    const pair = readPairing(BASE);
    if (!pair) {
      if (flags['if-paired']) return;
      throw new Error('not paired yet. Run "surf remote connect".');
    }
    const run = await startConnector(flags);
    out(online(run, pair));
  },

  async stop() { out((await stopConnector()) ? 'offline' : 'not running'); },

  async status(args, flags) {
    const pair = readPairing(BASE), run = readRun(BASE), auto = statusAutostart();
    const st = {
      paired: !!pair,
      name: pair?.name || null,
      site: pair?.site || DEFAULT_SITE,
      online: !!run,
      tunnel: run?.tunnel || null,
      tunnelKind: run?.tunnelKind || null,
      pid: run?.pid || null,
      log: F.log,
      autostart: auto,
    };
    if (flags.json) return out(JSON.stringify(st));
    const head = !pair
      ? 'not paired. Run "surf remote connect".'
      : run
        ? online(run, pair)
        : `paired as "${pair.name}" with ${pair.site}, offline. "surf remote start" to go online.`;
    const autoLine = auto.enabled
      ? `autostart: on (${auto.method}, ${auto.path})`
      : 'autostart: off ("surf remote autostart on" to start at login)';
    out(`${head}\n${autoLine}`);
  },

  async autostart(args, flags) {
    const mode = (args[0] || 'status').toLowerCase();
    if (mode === 'on' || mode === 'enable') {
      const res = enableAutostart(BASE);
      if (flags.json) return out(JSON.stringify(res));
      out(`autostart on (${res.method})\nentry: ${res.path}\nturn off with: surf remote autostart off`);
      return;
    }
    if (mode === 'off' || mode === 'disable') {
      const res = disableAutostart();
      if (flags.json) return out(JSON.stringify(res));
      out(res.removed ? `autostart off (removed ${res.path})` : `autostart already off (${res.path})`);
      return;
    }
    if (mode === 'status') {
      const res = statusAutostart();
      if (flags.json) return out(JSON.stringify(res));
      out(res.enabled ? `autostart: on (${res.method}, ${res.path})` : `autostart: off (${res.path})`);
      return;
    }
    throw new Error(`unknown "surf remote autostart ${args[0]}". Use "on", "off", or "status".`);
  },

  async open() { const site = readPairing(BASE)?.site || DEFAULT_SITE; out(site); openUrl(site); },

  async unpair() {
    const pair = readPairing(BASE);
    await stopConnector();
    const auto = disableAutostart();
    if (!pair) return out(auto.removed ? `not paired (removed autostart ${auto.path})` : 'not paired');
    await siteClient(pair)('device/unpair', {}).catch((e) => out(`note: the site did not confirm (${e.message}); remove it on the dashboard too`));
    removePairing(BASE);
    out(`unpaired "${pair.name}"${auto.removed ? ' and disabled autostart' : ''}`);
  },
};

async function main() {
  const { args, flags } = parse(process.argv.slice(2));
  const sub = args.shift();
  if (!sub || sub === 'help' || flags.help) return out(HELP);
  const fn = Object.hasOwn(commands, sub) ? commands[sub] : null;
  if (!fn) throw new Error(`unknown "surf remote ${sub}". Run "surf remote help".`);
  await fn(args, flags);
}

main().catch((e) => { process.stderr.write(`error: ${e.message}\n`); process.exitCode = 1; });
