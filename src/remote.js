// surf remote: pair this computer with the surf site, and run the connector that lets you watch and drive
// surf's browser from your phone. Runs without a daemon (a local command, like surf profile).
//
//   surf remote connect [--site URL] [--name NAME] [--no-open]   pair with a code, then start
//   surf remote start [--tunnel auto|tailscale|cloudflared|none] [--public-url URL]
//   surf remote stop | status [--json] | open | unpair
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { files, readPairing, writePairing, removePairing, readRun, alive, DEFAULT_SITE } from './remote/config.js';
import { siteClient } from './remote/connector.js';
import { base as baseDir, parse } from './client.js';

const BASE = baseDir();
const F = files(BASE);
const CONNECTOR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'remote', 'connector.js');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = (s) => process.stdout.write(s + '\n');

const HELP = `surf remote: watch and drive surf's browser from your phone

  surf remote connect      pair this computer: prints a code, opens the surf site, waits for you to enter it
  surf remote start        go online (starts the connector and the tunnel)
  surf remote stop         go offline
  surf remote status       paired? online? which tunnel?
  surf remote open         open the surf site
  surf remote unpair       go offline and forget the pairing (also removes it on the site)

Options: --site URL (default ${DEFAULT_SITE}), --name NAME, --no-open, --tunnel auto|tailscale|cloudflared|none,
--public-url URL (your own tunnel to the connector port, with --port N).
Agents: "surf handoff <message>" sends a takeover to your phone while remote mode is on.`;

function openUrl(url) {
  try {
    if (process.platform === 'win32') spawn('cmd', ['/c', 'start', '""', url.replace(/&/g, '^&')], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    else spawn(process.platform === 'darwin' ? 'open' : 'xdg-open', [url], { detached: true, stdio: 'ignore' }).unref();
    return true;
  } catch { return false; }
}

async function startConnector(flags) {
  const run = readRun(BASE);
  if (run) return run;
  const args = [CONNECTOR];
  for (const k of ['tunnel', 'port', 'public-url']) if (typeof flags[k] === 'string') args.push(`--${k}`, flags[k]);
  fs.mkdirSync(BASE, { recursive: true });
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
  return [
    `online as "${pair.name}" (${run.tunnelKind} tunnel ${run.tunnel || 'none'})`,
    `open ${pair.site} on your phone and sign in with Google`,
    'agents: "surf handoff <message>" now sends a takeover to your phone',
  ].join('\n');
}

const commands = {
  async connect(args, flags) {
    const have = readPairing(BASE);
    if (have && !flags.force) {
      out(`already paired as "${have.name}" with ${have.site}. "surf remote unpair" first to pair again.`);
      return commands.start(args, flags);
    }
    const site = new URL(typeof flags.site === 'string' ? flags.site : DEFAULT_SITE).origin;
    const name = (typeof flags.name === 'string' ? flags.name : os.hostname()).slice(0, 60);
    const r = await fetch(`${site}/v1/pair/start`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name, platform: process.platform }), signal: AbortSignal.timeout(15000) });
    const p = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(p.error || `the site said HTTP ${r.status}`);
    const pairUrl = `${site}/#pair`;
    out(`pairing code: ${p.code}`);
    out(`enter it at ${pairUrl} after signing in with Google (it expires in 10 minutes)`);
    if (!flags['no-open'] && openUrl(pairUrl)) out('opened the surf site in your browser');
    out('waiting for the code...');
    while (Date.now() < p.expiresAt + 5000) {
      await sleep(2000);
      const pr = await fetch(`${site}/v1/pair/poll`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ pairingId: p.pairingId, pollSecret: p.pollSecret }), signal: AbortSignal.timeout(15000) }).catch(() => null);
      if (!pr) continue;
      const j = await pr.json().catch(() => ({}));
      if (pr.status === 202) continue;
      if (j.status !== 'paired') throw new Error(`pairing ${j.status || 'failed'}. Run "surf remote connect" again.`);
      writePairing(BASE, { site, deviceId: j.deviceId, deviceKey: j.deviceKey, name: j.name || name, pairedAt: Date.now() });
      out(`paired as "${j.name || name}"`);
      return commands.start(args, flags);
    }
    throw new Error('the code expired. Run "surf remote connect" again.');
  },

  async start(args, flags) {
    const pair = readPairing(BASE);
    if (!pair) throw new Error('not paired yet. Run "surf remote connect".');
    const run = await startConnector(flags);
    out(online(run, pair));
  },

  async stop() { out((await stopConnector()) ? 'offline' : 'not running'); },

  async status(args, flags) {
    const pair = readPairing(BASE), run = readRun(BASE);
    const st = { paired: !!pair, name: pair?.name || null, site: pair?.site || DEFAULT_SITE, online: !!run, tunnel: run?.tunnel || null, tunnelKind: run?.tunnelKind || null, pid: run?.pid || null, log: F.log };
    if (flags.json) return out(JSON.stringify(st));
    out(!pair ? 'not paired. Run "surf remote connect".' : run ? online(run, pair) : `paired as "${pair.name}" with ${pair.site}, offline. "surf remote start" to go online.`);
  },

  async open() { const site = readPairing(BASE)?.site || DEFAULT_SITE; out(site); openUrl(site); },

  async unpair() {
    const pair = readPairing(BASE);
    await stopConnector();
    if (!pair) return out('not paired');
    await siteClient(pair)('device/unpair', {}).catch((e) => out(`note: the site did not confirm (${e.message}); remove it on the dashboard too`));
    removePairing(BASE);
    out(`unpaired "${pair.name}"`);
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
