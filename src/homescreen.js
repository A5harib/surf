// Surf Setup Homescreen & Home served by the local daemon on http://127.0.0.1:<port>/setup?k=<nonce>.
// Minimal one-button flow: sign in to 1Password and Surf configures vault, Chrome import, and sync automatically.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { HOME } from './paths.js';
import { vaultStatus, isVaultConfigured, configureVault, importChromeCsv, getSyncPassphrase, detectBitwardenCli, findBwBinary } from './onepassword.js';
import { getEngine, setEngineMode } from './engine.js';
import { syncStatus, configureSync } from './sync.js';
import { devicesView, openSession, connectSync } from './sessions.js';

const MAX_CSV_BODY = 10 * 1024 * 1024;

export function createSetupNonce() {
  return crypto.randomBytes(16).toString('hex');
}

function readBody(req, limit = MAX_CSV_BODY) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let len = 0;
    req.on('data', (c) => {
      len += c.length;
      if (len > limit) { req.destroy(); reject(new Error('body too large')); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function json(res, code, data) {
  const body = JSON.stringify(data);
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  });
  res.end(body);
}

// Find the newest Chrome exported passwords CSV using Chrome's download history + Documents/Downloads/Desktop.
function findChromeExportCsv(home = HOME) {
  const candidates = new Map();
  const consider = (full) => {
    try {
      if (!full || !fs.existsSync(full)) return;
      const st = fs.statSync(full);
      if (!st.isFile() || st.size < 20) return;
      candidates.set(path.resolve(full), { full: path.resolve(full), name: path.basename(full), mtime: st.mtimeMs });
    } catch {}
  };

  // 1. Check Chrome's download history (both Surf profile and user's main Chrome profile) for any saved *passwords*.csv path.
  const historyFiles = [
    path.join(path.resolve(home), 'profile', 'Default', 'History'),
    path.join(process.env.LOCALAPPDATA || '', 'Google', 'Chrome', 'User Data', 'Default', 'History'),
    path.join(os.homedir(), 'Library', 'Application Support', 'Google', 'Chrome', 'Default', 'History'),
    path.join(os.homedir(), '.config', 'google-chrome', 'Default', 'History'),
  ].filter(Boolean);

  const pathRe = process.platform === 'win32'
    ? /[A-Za-z]:\\[^\0\r\n"<>|*?]{1,240}passwords[^\0\r\n"<>|*?]{0,60}\.csv/gi
    : /\/[^\0\r\n"<>|*?]{1,240}passwords[^\0\r\n"<>|*?]{0,60}\.csv/gi;

  for (const hf of historyFiles) {
    if (!fs.existsSync(hf)) continue;
    const tmp = path.join(os.tmpdir(), `surf-hist-${process.pid}-${Date.now()}.tmp`);
    try {
      fs.copyFileSync(hf, tmp);
      const raw = fs.readFileSync(tmp, 'latin1');
      let m;
      while ((m = pathRe.exec(raw)) !== null) consider(m[0]);
    } catch {} finally {
      try { fs.unlinkSync(tmp); } catch {}
    }
  }

  // 2. Also scan Documents, Downloads, Desktop, and OneDrive Documents directly.
  const dirs = [
    path.join(os.homedir(), 'Documents'),
    path.join(os.homedir(), 'Downloads'),
    path.join(os.homedir(), 'Desktop'),
    path.join(os.homedir(), 'OneDrive', 'Documents'),
    path.join(os.homedir(), 'OneDrive', 'Desktop'),
  ];
  for (const dir of dirs) {
    try {
      for (const f of fs.readdirSync(dir)) {
        if (/passwords.*\.csv$/i.test(f)) consider(path.join(dir, f));
      }
    } catch {}
  }

  const sorted = [...candidates.values()].sort((a, b) => b.mtime - a.mtime);
  return sorted[0] || null;
}

// Sign in or unlock Bitwarden via bundled bw.exe using --passwordenv so the password never touches argv.
function bwSignIn({ email, password, code }) {
  const bin = findBwBinary();
  const isWin = process.platform === 'win32';
  const isCmd = isWin && /\.cmd$/i.test(bin);
  const run = (args, extraEnv = {}) => execFileSync(
    isCmd ? 'cmd.exe' : bin,
    isCmd ? ['/d', '/s', '/c', bin, ...args] : args,
    { encoding: 'utf8', timeout: 20000, windowsHide: true, env: { ...process.env, ...extraEnv } }
  ).trim();

  const st = detectBitwardenCli();
  if (st.unlocked && process.env.BW_SESSION) return { session: process.env.BW_SESSION, email: st.email || email };

  // If already logged into this email, just unlock; otherwise log out first if switching accounts.
  if (st.status === 'locked' && (!email || st.email.toLowerCase() === email.toLowerCase())) {
    const session = run(['unlock', '--passwordenv', 'BW_PASSWORD', '--raw'], { BW_PASSWORD: password });
    return { session, email: st.email || email };
  }
  if (st.status === 'locked' || st.status === 'unlocked') {
    try { run(['logout']); } catch {}
  }

  const args = ['login', email, '--passwordenv', 'BW_PASSWORD', '--raw'];
  if (code) args.push('--method', '0', '--code', String(code).trim());
  const session = run(args, { BW_PASSWORD: password });
  return { session, email };
}

function renderHtml(nonce, signedIn) {
  const safeNonce = JSON.stringify(nonce);
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Surf</title>
<link rel="icon" type="image/svg+xml" href="/setup/icon.svg">
<style>
  :root {
    --bg: #f6f5f1;
    --surface: #ffffff;
    --border: #dcdad3;
    --ink: #161614;
    --muted: #66645c;
    --ok: #15803d;
    --err: #b91c1c;
    --mono: ui-monospace, "Cascadia Code", Consolas, monospace;
    --sans: "Segoe UI", system-ui, -apple-system, sans-serif;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    min-height: 100vh;
    background: var(--bg);
    color: var(--ink);
    font-family: var(--sans);
    padding: 9vh 24px 48px;
  }
  main {
    width: 100%;
    max-width: 560px;
    margin: 0 auto;
  }
  .wordmark {
    font-family: var(--mono);
    font-size: 13px;
    font-weight: 600;
    color: var(--muted);
    margin: 0 0 28px;
  }
  h1 {
    font-size: 24px;
    font-weight: 600;
    letter-spacing: -0.02em;
    margin: 0 0 8px;
  }
  p.lead {
    color: var(--muted);
    font-size: 14px;
    line-height: 1.55;
    margin: 0 0 24px;
  }
  .primary-btn {
    width: 100%;
    padding: 12px 16px;
    border-radius: 6px;
    border: 1px solid var(--ink);
    background: var(--ink);
    color: var(--surface);
    font-size: 14px;
    font-weight: 600;
    cursor: pointer;
  }
  .primary-btn:hover { background: #2c2b28; }
  .primary-btn:disabled { opacity: 0.5; cursor: wait; }
  .secondary-btn {
    width: 100%;
    margin-top: 8px;
    padding: 10px 14px;
    border-radius: 6px;
    border: 1px solid var(--border);
    background: var(--surface);
    color: var(--ink);
    font-size: 13px;
    font-weight: 500;
    cursor: pointer;
  }
  .secondary-btn:hover { border-color: var(--ink); }
  .status {
    margin-top: 14px;
    font-family: var(--mono);
    font-size: 12px;
    color: var(--muted);
    min-height: 18px;
  }
  .status.ok { color: var(--ok); }
  .status.err { color: var(--err); }
  .search-form {
    display: flex;
    gap: 8px;
    margin-bottom: 18px;
  }
  .search-form input {
    flex: 1;
    padding: 11px 14px;
    border-radius: 6px;
    border: 1px solid var(--border);
    background: var(--surface);
    color: var(--ink);
    font-size: 14px;
  }
  .search-form input:focus { outline: 2px solid var(--ink); outline-offset: 1px; }
  .meta-row {
    display: flex;
    flex-wrap: wrap;
    gap: 14px;
    padding-top: 14px;
    border-top: 1px solid var(--border);
    font-family: var(--mono);
    font-size: 12px;
    color: var(--muted);
  }
  .meta-row .ok { color: var(--ok); }
  details {
    margin-top: 28px;
    border-top: 1px solid var(--border);
    padding-top: 14px;
  }
  summary {
    font-size: 12px;
    color: var(--muted);
    cursor: pointer;
  }
  .adv {
    margin-top: 12px;
    display: grid;
    gap: 8px;
  }
  .adv input {
    width: 100%;
    padding: 9px 11px;
    border-radius: 6px;
    border: 1px solid var(--border);
    background: var(--surface);
    color: var(--ink);
    font-family: var(--mono);
    font-size: 12px;
  }
  .field {
    width: 100%;
    padding: 11px 13px;
    margin-bottom: 10px;
    border-radius: 6px;
    border: 1px solid var(--border);
    background: var(--surface);
    color: var(--ink);
    font-size: 14px;
  }
  .field:focus { outline: 2px solid var(--ink); outline-offset: 1px; }
  .small-link {
    display: inline-block;
    margin-top: 14px;
    font-size: 13px;
    color: var(--muted);
    text-decoration: underline;
  }
  .small-link:hover { color: var(--ink); }
  .meta-row button.link-btn {
    border: none;
    background: none;
    padding: 0;
    color: var(--muted);
    font-family: var(--mono);
    font-size: 12px;
    text-decoration: underline;
    cursor: pointer;
  }
  .meta-row button.link-btn:hover { color: var(--ink); }
  .import-box {
    margin-top: 14px;
    padding: 12px 14px;
    border: 1px solid var(--border);
    border-radius: 6px;
    background: var(--surface);
    font-size: 13px;
    color: var(--muted);
    line-height: 1.5;
  }
  .import-box code {
    font-family: var(--mono);
    font-size: 12px;
    color: var(--ink);
    background: var(--bg);
    padding: 2px 5px;
    border-radius: 4px;
  }
  .import-box .row-btns {
    display: flex;
    gap: 8px;
    margin-top: 10px;
  }
  .import-box .row-btns button {
    padding: 7px 11px;
    border-radius: 5px;
    border: 1px solid var(--border);
    background: var(--bg);
    color: var(--ink);
    font-size: 12px;
    cursor: pointer;
  }
  .import-box .row-btns button:hover { border-color: var(--ink); }
  #view-setup { max-width: 420px; }
  #view-devices { margin-top: 40px; }
  .device + .device { margin-top: 32px; }
  .device h2 { font-size: 15px; font-weight: 600; margin: 0 0 8px; }
  .device .sub { font-size: 13px; color: var(--muted); margin: -6px 0 8px; }
  .device ul { list-style: none; margin: 0; padding: 0; border-top: 1px solid var(--border); }
  .device li {
    display: flex;
    align-items: center;
    gap: 12px;
    min-height: 44px;
    border-bottom: 1px solid var(--border);
    font-size: 14px;
  }
  .device li .name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .device li .when { font-size: 13px; color: var(--muted); white-space: nowrap; }
  .device li .who, .device li select { font: inherit; font-size: 13px; color: var(--muted); max-width: 150px; }
  .device li select { padding: 5px 6px; border: 1px solid var(--border); border-radius: 6px; background: var(--surface); color: var(--ink); }
  .device li .when { min-width: 104px; text-align: right; }
  .device button {
    width: 72px;
    padding: 6px 0;
    border-radius: 6px;
    border: 1px solid var(--border);
    background: var(--surface);
    color: var(--ink);
    font: inherit;
    font-size: 13px;
    cursor: pointer;
  }
  .device button:hover { border-color: var(--ink); }
  .device button:disabled { opacity: 0.5; cursor: wait; }
  .device button.more { width: auto; border: none; background: none; padding: 10px 0; color: var(--muted); text-decoration: underline; }
  button:focus-visible, a:focus-visible { outline: 2px solid var(--ink); outline-offset: 2px; }
  .hidden { display: none; }
</style>
</head>
<body>
<main>
  <p class="wordmark">surf</p>

  <section id="view-setup"${signedIn ? ' class="hidden"' : ''}>
    <h1>Sign in to Bitwarden</h1>
    <p class="lead">Free password sync across all your devices. Sign in once and Surf handles the rest.</p>
    <form id="bw-form">
      <input class="field" id="bw-email" type="email" placeholder="Bitwarden email" autocomplete="email" required>
      <input class="field" id="bw-pass" type="password" placeholder="Master password" autocomplete="current-password" required>
      <input class="field hidden" id="bw-code" type="text" inputmode="numeric" placeholder="6-digit 2FA code" autocomplete="one-time-code">
      <button type="submit" class="primary-btn" id="btn-signin">Sign in to Bitwarden</button>
    </form>
    <a class="small-link" href="https://vault.bitwarden.com/#/register">Create a free Bitwarden account</a>
    <button type="button" class="secondary-btn hidden" id="btn-import-found">Import exported Chrome passwords</button>
    <div class="status" id="setup-status"></div>
  </section>

  <section id="view-ready"${signedIn ? '' : ' class="hidden"'}>
    <form class="search-form" id="go-form">
      <input id="go-url" type="text" placeholder="Type a URL or search" autocomplete="off">
    </form>
    <div class="meta-row">
      <span class="ok" id="pill-vault">Bitwarden</span>
      <span id="pill-engine">engine: auto</span>
      <button type="button" class="link-btn" id="btn-ready-import">Import Chrome passwords</button>
      <input id="ready-csv" type="file" accept=".csv,text/csv" hidden>
    </div>
    <div class="import-box hidden" id="import-box">
      Open <code>chrome://password-manager/settings</code> in a new tab and click <strong>Export passwords</strong>. Come back to this tab and Surf will import the downloaded file into Bitwarden automatically.
      <div class="row-btns">
        <button type="button" id="btn-copy-chrome-url">Copy chrome:// link</button>
        <button type="button" id="btn-pick-csv">Pick CSV file manually</button>
      </div>
    </div>
    <div class="status" id="ready-status"></div>
  </section>

  <section id="view-devices">
    <div id="devices"></div>
    <button type="button" class="secondary-btn hidden" id="btn-connect">Save my sessions to my database</button>
    <div class="status" id="devices-status" role="status">Loading your devices...</div>
  </section>
</main>
<script>
const NONCE = ${safeNonce};
async function api(p, opts = {}) {
  const r = await fetch(p, { ...opts, headers: { 'x-surf-setup': NONCE, ...(opts.headers || {}) } });
  const data = await r.json();
  if (!r.ok || data.ok === false) throw new Error(data.error || ('HTTP ' + r.status));
  return data;
}

async function refresh() {
  const s = await api('/setup/api/state');
  const setupEl = document.getElementById('view-setup');
  const readyEl = document.getElementById('view-ready');

  if (s.vault.configured) {
    setupEl.classList.add('hidden');
    readyEl.classList.remove('hidden');
    document.getElementById('pill-vault').textContent = 'Bitwarden: ' + s.vault.items + ' logins';
    document.getElementById('pill-engine').textContent = 'engine: ' + s.engine.mode;
    return;
  }

  setupEl.classList.remove('hidden');
  readyEl.classList.add('hidden');
  const impBtn = document.getElementById('btn-import-found');
  if (s.chromeCsvFound) impBtn.classList.remove('hidden');
  else impBtn.classList.add('hidden');
}

document.getElementById('bw-form').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const btn = document.getElementById('btn-signin');
  const st = document.getElementById('setup-status');
  const email = document.getElementById('bw-email').value.trim();
  const password = document.getElementById('bw-pass').value;
  const code = document.getElementById('bw-code').value.trim();
  btn.disabled = true;
  st.className = 'status';
  st.textContent = 'Signing in to Bitwarden...';
  try {
    const res = await api('/setup/api/bw-login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email, password, code: code || undefined }),
    });
    document.getElementById('bw-pass').value = '';
    document.getElementById('bw-code').value = '';
    st.className = 'status ok';
    st.textContent = res.imported ? ('Signed in and imported ' + res.imported + ' Chrome passwords.') : 'Signed in.';
    await refresh();
  } catch (e) {
    if (/two-step|2fa|authenticator|code/i.test(e.message)) {
      document.getElementById('bw-code').classList.remove('hidden');
      document.getElementById('bw-code').focus();
      st.className = 'status';
      st.textContent = 'Enter your 6-digit 2FA code and click Sign in again.';
    } else {
      st.className = 'status err';
      st.textContent = e.message;
    }
  } finally {
    btn.disabled = false;
  }
});

document.getElementById('btn-import-found').addEventListener('click', async () => {
  const st = document.getElementById('setup-status');
  st.className = 'status';
  st.textContent = 'Importing Chrome passwords...';
  try {
    const res = await api('/setup/api/auto-import-chrome', { method: 'POST' });
    st.className = 'status ok';
    st.textContent = 'Imported ' + res.imported + ' logins.';
    await refresh();
  } catch (e) {
    st.className = 'status err';
    st.textContent = e.message;
  }
});

let waitingForChromeExport = false;
let baselineCsvMtime = 0;
let autoImporting = false;

async function checkAutoImport() {
  if (!waitingForChromeExport || autoImporting) return;
  try {
    const s = await api('/setup/api/state');
    if (s.chromeCsv && s.chromeCsv.mtime > baselineCsvMtime) {
      autoImporting = true;
      const st = document.getElementById('ready-status');
      st.className = 'status';
      st.textContent = 'Found ' + s.chromeCsv.name + '. Importing into Bitwarden...';
      const res = await api('/setup/api/auto-import-chrome', { method: 'POST' });
      baselineCsvMtime = s.chromeCsv.mtime;
      waitingForChromeExport = false;
      document.getElementById('import-box').classList.add('hidden');
      st.className = 'status ok';
      st.textContent = 'Imported ' + res.imported + ' logins (' + res.pushedTo1Password + ' synced to Bitwarden).';
      await refresh();
    }
  } catch (e) {
    const st = document.getElementById('ready-status');
    st.className = 'status err';
    st.textContent = e.message;
  } finally {
    autoImporting = false;
  }
}

document.getElementById('btn-ready-import').addEventListener('click', async () => {
  const box = document.getElementById('import-box');
  const st = document.getElementById('ready-status');
  const s = await api('/setup/api/state').catch(() => ({}));
  // If a Chrome export is already sitting in Downloads from the last 10 minutes, import it right away.
  if (s.chromeCsv && (Date.now() - s.chromeCsv.mtime) < 10 * 60 * 1000) {
    waitingForChromeExport = true;
    baselineCsvMtime = 0;
    await checkAutoImport();
    return;
  }
  baselineCsvMtime = s.chromeCsv ? s.chromeCsv.mtime : 0;
  waitingForChromeExport = true;
  box.classList.remove('hidden');
  try { await navigator.clipboard.writeText('chrome://password-manager/settings'); st.className = 'status'; st.textContent = 'Copied chrome://password-manager/settings. Waiting for exported CSV...'; } catch {
    st.className = 'status'; st.textContent = 'Waiting for exported Chrome Passwords.csv...';
  }
});

document.getElementById('btn-copy-chrome-url').addEventListener('click', async () => {
  const st = document.getElementById('ready-status');
  try { await navigator.clipboard.writeText('chrome://password-manager/settings'); st.className = 'status ok'; st.textContent = 'Copied chrome://password-manager/settings'; } catch {}
});

document.getElementById('btn-pick-csv').addEventListener('click', () => {
  document.getElementById('ready-csv').click();
});

window.addEventListener('focus', () => { checkAutoImport(); });
document.addEventListener('visibilitychange', () => { if (!document.hidden) checkAutoImport(); });
setInterval(() => { if (waitingForChromeExport && !document.hidden) checkAutoImport(); }, 2500);

document.getElementById('ready-csv').addEventListener('change', async (ev) => {
  const file = ev.target.files[0];
  if (!file) return;
  const st = document.getElementById('ready-status');
  st.className = 'status';
  st.textContent = 'Importing Chrome passwords into Bitwarden...';
  try {
    const res = await api('/setup/api/import-chrome', {
      method: 'POST',
      headers: { 'content-type': 'text/plain; charset=utf-8' },
      body: await file.text(),
    });
    waitingForChromeExport = false;
    document.getElementById('import-box').classList.add('hidden');
    st.className = 'status ok';
    st.textContent = 'Imported ' + res.imported + ' logins (' + res.pushedTo1Password + ' synced to Bitwarden).';
    await refresh();
  } catch (e) {
    st.className = 'status err';
    st.textContent = e.message;
  }
});

document.getElementById('go-form').addEventListener('submit', (ev) => {
  ev.preventDefault();
  const q = document.getElementById('go-url').value.trim();
  if (!q) return;
  if (/^https?:\\/\\//i.test(q)) window.location.href = q;
  else if (/^[a-z0-9.-]+\\.[a-z]{2,}(\\/|$)/i.test(q)) window.location.href = 'https://' + q;
  else window.location.href = 'https://www.google.com/search?q=' + encodeURIComponent(q);
});

const SHOW_FIRST = 8;
const expanded = new Set();
let opening = false;

function when(iso) {
  if (!iso) return 'Not saved yet';
  const min = Math.round((Date.now() - Date.parse(iso)) / 60000);
  if (min < 1) return 'Saved just now';
  if (min < 60) return 'Saved ' + min + ' min ago';
  if (min < 1440) return 'Saved ' + Math.round(min / 60) + ' h ago';
  return 'Saved ' + new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

function devicesStatus(text, cls) {
  const st = document.getElementById('devices-status');
  st.className = 'status' + (cls ? ' ' + cls : '');
  st.textContent = text;
}

function drawDevices(list) {
  const box = document.getElementById('devices');
  box.replaceChildren(...list.map((d) => {
    const sec = el('div', 'device');
    sec.append(el('h2', '', d.current ? 'This PC' : d.name));
    const sub = [d.current || d.name !== d.id ? (d.current ? d.name : d.id) : '', d.account].filter(Boolean).join(', ');
    if (sub) sec.append(el('p', 'sub', sub));
    if (!d.sites.length) { sec.append(el('p', 'sub', 'No saved logins yet.')); return sec; }
    const ul = el('ul');
    const shown = expanded.has(d.id) ? d.sites : d.sites.slice(0, SHOW_FIRST);
    for (const site of shown) {
      const li = el('li');
      li.append(el('span', 'name', site.name));
      const saved = el('span', 'when', when(site.as[0].savedAt));
      let pick = () => site.as[0];
      if (site.as.length > 1) {
        const sel = el('select');
        sel.setAttribute('aria-label', site.name + ' profile');
        site.as.forEach((a, i) => { const o = el('option', '', a.profile); o.value = i; sel.append(o); });
        pick = () => site.as[sel.value];
        sel.addEventListener('change', () => { saved.textContent = when(pick().savedAt); });
        li.append(sel);
      } else li.append(el('span', 'who', site.as[0].profile));
      const b = el('button', '', 'Open');
      b.type = 'button';
      b.setAttribute('aria-label', 'Open ' + site.name + ' from ' + (d.current ? 'this PC' : d.name));
      b.disabled = opening;
      b.addEventListener('click', () => openOne(d, site, pick(), b));
      li.append(saved, b);
      ul.append(li);
    }
    sec.append(ul);
    if (shown.length < d.sites.length) {
      const more = el('button', 'more', 'Show all ' + d.sites.length);
      more.type = 'button';
      more.addEventListener('click', () => { expanded.add(d.id); drawDevices(list); });
      sec.append(more);
    }
    return sec;
  }));
}

async function openOne(d, site, as, btn) {
  if (as.open) { window.location.href = site.url; return; }
  opening = true;
  document.querySelectorAll('.device li button').forEach((b) => { b.disabled = true; });
  btn.textContent = 'Opening';
  devicesStatus('Opening ' + site.name + ' in its own window...');
  let failed = '';
  try {
    await api('/setup/api/open-session', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ key: as.key, profile: as.profile, device: d.id, site: site.name }) });
  } catch (e) { failed = e.message; }
  opening = false;
  await loadDevices();
  if (failed) devicesStatus(failed, 'err');
}

async function loadDevices() {
  const connect = document.getElementById('btn-connect');
  try {
    const v = await api('/setup/api/sessions');
    connect.classList.toggle('hidden', v.configured);
    devicesStatus(v.configured ? 'Surf saves your logins when you close its window.' : 'Your sessions are only on this PC right now.');
    if (!opening) drawDevices(v.devices);
  } catch (e) {
    devicesStatus('Could not load your devices: ' + e.message, 'err');
  }
}

document.getElementById('btn-connect').addEventListener('click', async (ev) => {
  const btn = ev.currentTarget;
  btn.disabled = true;
  devicesStatus('Connecting...');
  try {
    await api('/setup/api/connect-sync', { method: 'POST' });
    await loadDevices();
  } catch (e) { devicesStatus(e.message, 'err'); }
  btn.disabled = false;
});
window.addEventListener('focus', () => { if (!opening) loadDevices(); });

loadDevices().then(refresh); // the Bitwarden count is the slow one, so it goes last
</script>
</body>
</html>`;
}

export async function handleSetupRequest(req, res, { nonce, home = HOME }) {
  const u = new URL(req.url || '/', 'http://127.0.0.1');
  const pathname = u.pathname;

  if (pathname === '/setup/icon.svg' && req.method === 'GET') {
    const iconPath = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'site', 'public', 'icon.svg');
    try {
      const svg = fs.readFileSync(iconPath);
      res.writeHead(200, { 'content-type': 'image/svg+xml', 'content-length': svg.length, 'cache-control': 'public, max-age=3600' });
      res.end(svg);
    } catch {
      res.writeHead(404); res.end();
    }
    return true;
  }

  if (pathname === '/setup' && req.method === 'GET') {
    if (u.searchParams.get('k') !== nonce) {
      res.writeHead(403, { 'content-type': 'text/plain' });
      res.end('invalid setup link');
      return true;
    }
    const html = renderHtml(nonce, isVaultConfigured(home));
    res.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'content-length': Buffer.byteLength(html),
      'cache-control': 'no-store',
      'x-frame-options': 'DENY',
    });
    res.end(html);
    return true;
  }

  if (!pathname.startsWith('/setup/api/')) return false;

  if (req.headers['x-surf-setup'] !== nonce) {
    json(res, 403, { ok: false, error: 'forbidden' });
    return true;
  }

  try {
    if (pathname === '/setup/api/state' && req.method === 'GET') {
      const [vault, sync] = await Promise.all([
        vaultStatus(home),
        syncStatus({ home, offline: true }),
      ]);
      const csv = findChromeExportCsv(home);
      json(res, 200, {
        ok: true,
        vault,
        sync,
        engine: getEngine(home).status(),
        chromeCsvFound: !!csv,
        chromeCsv: csv ? { name: csv.name, mtime: csv.mtime } : null,
      });
      return true;
    }

    if (pathname === '/setup/api/sessions' && req.method === 'GET') {
      json(res, 200, { ok: true, ...await devicesView(home) });
      return true;
    }

    if (pathname === '/setup/api/open-session' && req.method === 'POST') {
      const body = JSON.parse(await readBody(req, 8 * 1024) || '{}');
      json(res, 200, await openSession(body, home));
      return true;
    }

    if (pathname === '/setup/api/connect-sync' && req.method === 'POST') {
      json(res, 200, connectSync(home));
      return true;
    }

    // Zero-terminal Bitwarden login right from the homescreen UI.
    if (pathname === '/setup/api/bw-login' && req.method === 'POST') {
      const body = JSON.parse(await readBody(req, 16 * 1024) || '{}');
      if (!body.email || !body.password) throw new Error('Enter your Bitwarden email and master password.');
      const resBw = bwSignIn({ email: body.email, password: body.password, code: body.code });
      const cfg = configureVault({ mode: 'bitwarden', email: resBw.email, bwSession: resBw.session }, home);
      let imported = 0;
      const csv = findChromeExportCsv(home);
      if (csv?.full) {
        const imp = await importChromeCsv(csv.full, { home }).catch(() => null);
        if (imp?.imported) imported = imp.imported;
      }
      await getSyncPassphrase(home).catch(() => null);
      json(res, 200, { ok: true, connected: true, email: cfg.email, imported });
      return true;
    }

    // One-click Bitwarden connect: auto-detects BW_SESSION or unlocked `bw` CLI.
    if (pathname === '/setup/api/connect-bitwarden' && req.method === 'POST') {
      const hasEnvSession = !!process.env.BW_SESSION;
      const bw = detectBitwardenCli(process.env.BW_SESSION || '');

      if (hasEnvSession || bw.unlocked) {
        const cfg = configureVault({
          mode: 'bitwarden',
          email: bw.email || undefined,
        }, home);
        let imported = 0;
        const csv = findChromeExportCsv(home);
        if (csv?.full) {
          const imp = await importChromeCsv(csv.full, { home }).catch(() => null);
          if (imp?.imported) imported = imp.imported;
        }
        await getSyncPassphrase(home).catch(() => null);
        json(res, 200, { ok: true, connected: true, mode: cfg.mode, email: cfg.email, imported });
        return true;
      }

      json(res, 200, {
        ok: true,
        connected: false,
        signInUrl: 'https://vault.bitwarden.com/#/login',
      });
      return true;
    }

    // Legacy 1Password endpoint kept working too.
    if (pathname === '/setup/api/connect-1password' && req.method === 'POST') {
      const hasEnvToken = !!process.env.OP_SERVICE_ACCOUNT_TOKEN;
      if (hasEnvToken) {
        const cfg = configureVault({ mode: 'sdk' }, home);
        let imported = 0;
        const csv = findChromeExportCsv(home);
        if (csv?.full) {
          const imp = await importChromeCsv(csv.full, { home }).catch(() => null);
          if (imp?.imported) imported = imp.imported;
        }
        await getSyncPassphrase(home).catch(() => null);
        json(res, 200, { ok: true, connected: true, mode: cfg.mode, email: cfg.email, imported });
        return true;
      }
      json(res, 200, { ok: true, connected: false, signInUrl: 'https://my.1password.com/signin' });
      return true;
    }

    if (pathname === '/setup/api/auto-import-chrome' && req.method === 'POST') {
      const csv = findChromeExportCsv(home);
      if (!csv?.full) throw new Error('No exported Chrome passwords CSV found in Chrome download history, Documents, or Downloads.');
      const resImport = await importChromeCsv(csv.full, { home });
      json(res, 200, resImport);
      return true;
    }

    if (pathname === '/setup/api/vault' && req.method === 'POST') {
      const body = JSON.parse(await readBody(req, 64 * 1024) || '{}');
      const cfg = configureVault(body, home);
      await getSyncPassphrase(home).catch(() => null);
      json(res, 200, { ok: true, configured: cfg.configured, mode: cfg.mode, vault: cfg.vault, email: cfg.email });
      return true;
    }

    if (pathname === '/setup/api/import-chrome' && req.method === 'POST') {
      const csv = await readBody(req, MAX_CSV_BODY);
      const resImport = await importChromeCsv(csv, { home, isRawCsv: true });
      json(res, 200, resImport);
      return true;
    }

    if (pathname === '/setup/api/sync' && req.method === 'POST') {
      const body = JSON.parse(await readBody(req, 64 * 1024) || '{}');
      const passphrase = body.passphrase || await getSyncPassphrase(home);
      if (!passphrase) throw new Error('Sign in to 1Password first.');
      const resSync = configureSync({ ...body, passphrase, home });
      json(res, 200, resSync);
      return true;
    }

    if (pathname === '/setup/api/engine' && req.method === 'POST') {
      const body = JSON.parse(await readBody(req, 8 * 1024) || '{}');
      const mode = setEngineMode(body.mode, home);
      json(res, 200, { ok: true, mode });
      return true;
    }

    json(res, 404, { ok: false, error: 'not found' });
    return true;
  } catch (e) {
    json(res, 400, { ok: false, error: e?.message || String(e) });
    return true;
  }
}
