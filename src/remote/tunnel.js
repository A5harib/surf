// The tunnel: an outbound connection that gives the connector's 127.0.0.1 port a public https address.
// No router port, no inbound firewall rule. Only the connector's port goes through it.
//
//   tailscale    Tailscale Funnel on port 8443 of this machine's ts.net name. The address never changes.
//                Runs in the foreground as a child process, so the funnel closes when the connector does.
//                Needs Tailscale signed in, with Funnel allowed for this node (the tailnet policy's funnel attribute).
//   cloudflared  A Cloudflare quick tunnel (no account): a new https://<random>.trycloudflare.com each start.
//   auto         tailscale if it is signed in and allows Funnel, else cloudflared if installed.
import fs from 'node:fs';
import { spawn, execFileSync } from 'node:child_process';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const FUNNEL_PORT = Number(process.env.SURF_REMOTE_FUNNEL_PORT) || 8443;

function which(names) {
  for (const n of names) {
    if (n.includes('/') || n.includes('\\')) { if (fs.existsSync(n)) return n; continue; }
    try { execFileSync(n, ['--version'], { stdio: 'ignore', timeout: 5000, windowsHide: true }); return n; } catch {}
  }
  return null;
}
const tailscaleExe = () => which(['tailscale', 'C:\\Program Files\\Tailscale\\tailscale.exe', '/Applications/Tailscale.app/Contents/MacOS/Tailscale']);
const cloudflaredExe = () => which(['cloudflared', 'C:\\Program Files (x86)\\cloudflared\\cloudflared.exe', 'C:\\Program Files\\cloudflared\\cloudflared.exe']);

// -> { dns, funnel } or null
export function tailscaleInfo(exe = tailscaleExe()) {
  if (!exe) return null;
  try {
    const st = JSON.parse(execFileSync(exe, ['status', '--json'], { encoding: 'utf8', timeout: 8000, windowsHide: true }));
    if (st.BackendState !== 'Running' || !st.Self?.DNSName) return null;
    const caps = Object.keys(st.Self.CapMap || {}).concat(st.Self.Capabilities || []);
    const ports = caps.find((c) => c.includes('funnel-ports'))?.match(/ports=([\d,]+)/)?.[1]?.split(',').map(Number) || [];
    return { exe, dns: st.Self.DNSName.replace(/\.$/, ''), funnel: caps.includes('funnel') || caps.some((c) => c.endsWith('/funnel')), ports };
  } catch { return null; }
}

function child(cmd, args, log, name) {
  const p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  const t = { proc: p, dead: false, out: '' };
  const take = (c) => { t.out = (t.out + c).slice(-8000); };
  p.stdout.setEncoding('utf8'); p.stderr.setEncoding('utf8');
  p.stdout.on('data', take); p.stderr.on('data', take);
  p.on('exit', (code) => { t.dead = true; log(`${name} exited (${code})`); });
  p.on('error', (e) => { t.dead = true; log(`${name} failed: ${e.message}`); });
  return t;
}
const kill = async (t) => {
  if (!t || t.dead) return;
  try { t.proc.kill(); } catch {}
  for (let i = 0; i < 20 && !t.dead; i++) await sleep(100);
  if (!t.dead && process.platform === 'win32') { try { execFileSync('taskkill', ['/PID', String(t.proc.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }); } catch {} }
};

async function viaTailscale(port, log) {
  const info = tailscaleInfo();
  if (!info) throw new Error('Tailscale is not installed or not signed in');
  if (!info.funnel) throw new Error('Tailscale Funnel is not allowed for this machine (tailnet policy, nodeAttrs "funnel")');
  if (info.ports.length && !info.ports.includes(FUNNEL_PORT)) throw new Error(`Tailscale Funnel allows ports ${info.ports.join(', ')}, not ${FUNNEL_PORT}`);
  const t = child(info.exe, ['funnel', `--https=${FUNNEL_PORT}`, `http://127.0.0.1:${port}`], log, 'tailscale funnel');
  const url = `https://${info.dns}${FUNNEL_PORT === 443 ? '' : `:${FUNNEL_PORT}`}`;
  for (let i = 0; i < 100; i++) {
    if (t.dead) throw new Error(`tailscale funnel stopped: ${t.out.trim().split('\n').slice(-3).join(' ')}`);
    if (/Available on the internet|Funnel started|https:\/\//.test(t.out)) break;
    await sleep(100);
  }
  return { kind: 'tailscale', url, get dead() { return t.dead; }, close: () => kill(t) };
}

async function viaCloudflared(port, log) {
  const exe = cloudflaredExe();
  if (!exe) throw new Error('cloudflared is not installed');
  const t = child(exe, ['tunnel', '--no-autoupdate', '--url', `http://127.0.0.1:${port}`], log, 'cloudflared');
  for (let i = 0; i < 300; i++) {
    const m = t.out.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/);
    if (m) return { kind: 'cloudflared', url: m[0], get dead() { return t.dead; }, close: () => kill(t) };
    if (t.dead) break;
    await sleep(100);
  }
  await kill(t);
  throw new Error('cloudflared did not print a tunnel address within 30 s');
}

export async function startTunnel(kind, port, log = () => {}) {
  if (kind === 'tailscale') return viaTailscale(port, log);
  if (kind === 'cloudflared') return viaCloudflared(port, log);
  const errs = [];
  for (const f of [viaTailscale, viaCloudflared]) {
    try { return await f(port, log); } catch (e) { errs.push(e.message); }
  }
  throw new Error(`no tunnel: ${errs.join('; ')}. Install Tailscale (and allow Funnel) or cloudflared.`);
}
