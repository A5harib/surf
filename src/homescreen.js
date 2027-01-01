// Surf Setup Homescreen & Home served by the local daemon on http://127.0.0.1:<port>/setup?k=<nonce>.
// Minimal one-button flow: sign in to 1Password and Surf configures vault, Chrome import, and sync automatically.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { HOME } from './paths.js';
import { vaultStatus, configureVault, importChromeCsv, getSyncPassphrase } from './onepassword.js';
import { getEngine, setEngineMode } from './engine.js';
import { syncStatus, configureSync } from './sync.js';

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

// Look for Chrome's default exported CSV in ~/Downloads so the user never has to hunt for files.
function findChromeExportCsv() {
  const dl = path.join(os.homedir(), 'Downloads');
  try {
    const files = fs.readdirSync(dl)
      .filter((f) => /^chrome.*passwords.*\.csv$/i.test(f) || /^passwords.*\.csv$/i.test(f))
      .map((f) => {
        const full = path.join(dl, f);
        return { full, mtime: fs.statSync(full).mtimeMs };
      })
      .sort((a, b) => b.mtime - a.mtime);
    return files[0]?.full || null;
  } catch {
    return null;
  }
}

// Try to detect an active 1Password session (env token or `op` CLI desktop integration).
function detect1PasswordCli() {
  try {
    const out = execFileSync('op', ['whoami', '--format', 'json'], {
      encoding: 'utf8',
      timeout: 4000,
      windowsHide: true,
    });
    const who = JSON.parse(out || '{}');
    return { signedIn: true, email: who.email || '', account: who.url || '' };
  } catch {
    return { signedIn: false };
  }
}

function renderHtml(nonce) {
  const safeNonce = JSON.stringify(nonce);
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Surf</title>
<style>
  :root {
    --bg: #0b0c0e;
    --surface: #14161a;
    --border: #252932;
    --text: #f1f3f6;
    --muted: #8b93a1;
    --accent: #3b82f6;
    --ok: #22c55e;
    --err: #ef4444;
    --mono: ui-monospace, "Cascadia Code", Consolas, monospace;
    --sans: "Segoe UI Variable", "Segoe UI", system-ui, -apple-system, sans-serif;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    min-height: 100vh;
    display: grid;
    place-items: center;
    background: var(--bg);
    color: var(--text);
    font-family: var(--sans);
    padding: 24px;
  }
  main {
    width: 100%;
    max-width: 440px;
    text-align: center;
  }
  .logo {
    font-family: var(--mono);
    font-size: 13px;
    letter-spacing: 0.2em;
    text-transform: uppercase;
    color: var(--muted);
    margin: 0 0 18px;
  }
  h1 {
    font-size: 28px;
    font-weight: 650;
    letter-spacing: -0.02em;
    margin: 0 0 10px;
  }
  p.lead {
    color: var(--muted);
    font-size: 15px;
    line-height: 1.5;
    margin: 0 0 28px;
  }
  .primary-btn {
    width: 100%;
    padding: 14px 20px;
    border-radius: 10px;
    border: none;
    background: var(--text);
    color: var(--bg);
    font-size: 15px;
    font-weight: 650;
    cursor: pointer;
    transition: opacity 0.12s ease, transform 0.08s ease;
  }
  .primary-btn:hover { opacity: 0.9; }
  .primary-btn:active { transform: translateY(1px); }
  .primary-btn:disabled { opacity: 0.5; cursor: wait; }
  .secondary-btn {
    width: 100%;
    margin-top: 10px;
    padding: 11px 16px;
    border-radius: 10px;
    border: 1px solid var(--border);
    background: var(--surface);
    color: var(--text);
    font-size: 14px;
    font-weight: 500;
    cursor: pointer;
  }
  .secondary-btn:hover { border-color: #3a404d; }
  .status {
    margin-top: 16px;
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
    margin-bottom: 20px;
  }
  .search-form input {
    flex: 1;
    padding: 13px 16px;
    border-radius: 10px;
    border: 1px solid var(--border);
    background: var(--surface);
    color: var(--text);
    font-size: 15px;
  }
  .search-form input:focus { outline: 2px solid var(--accent); outline-offset: 1px; }
  .pills {
    display: flex;
    justify-content: center;
    flex-wrap: wrap;
    gap: 8px;
    margin-top: 24px;
  }
  .pill {
    font-family: var(--mono);
    font-size: 12px;
    padding: 6px 11px;
    border-radius: 999px;
    border: 1px solid var(--border);
    background: var(--surface);
    color: var(--muted);
  }
  .pill.ok { color: var(--ok); border-color: rgba(34, 197, 94, 0.35); }
  details {
    margin-top: 28px;
    text-align: left;
    border-top: 1px solid var(--border);
    padding-top: 14px;
  }
  summary {
    font-size: 12px;
    color: var(--muted);
    cursor: pointer;
    text-align: center;
    list-style: none;
  }
  .adv {
    margin-top: 14px;
    display: grid;
    gap: 10px;
  }
  .adv input {
    width: 100%;
    padding: 9px 12px;
    border-radius: 8px;
    border: 1px solid var(--border);
    background: var(--surface);
    color: var(--text);
    font-family: var(--mono);
    font-size: 12px;
  }
  .hidden { display: none; }
</style>
</head>
<body>
<main>
  <p class="logo">SURF</p>

  <section id="view-setup">
    <h1>Sign in to 1Password</h1>
    <p class="lead">Sign in once. Surf handles your passwords, Chrome migration, and session sync automatically.</p>
    <button type="button" class="primary-btn" id="btn-signin">Sign in to 1Password</button>
    <button type="button" class="secondary-btn hidden" id="btn-import-found">Import Chrome passwords found in Downloads</button>
    <div class="status" id="setup-status"></div>

    <details>
      <summary>Already have a 1Password token or CSV?</summary>
      <div class="adv">
        <input id="adv-token" type="password" placeholder="1Password Service Account Token (optional)">
        <button type="button" class="secondary-btn" id="btn-save-token" style="margin-top:0">Connect with token</button>
        <input id="adv-csv" type="file" accept=".csv,text/csv">
      </div>
    </details>
  </section>

  <section id="view-ready" class="hidden">
    <h1>Surf</h1>
    <form class="search-form" id="go-form">
      <input id="go-url" type="text" placeholder="Enter a URL or search..." autocomplete="off">
    </form>
    <div class="pills">
      <span class="pill ok" id="pill-vault">1Password connected</span>
      <span class="pill" id="pill-engine">engine: auto</span>
      <span class="pill" id="pill-sync">sync: on</span>
    </div>
    <div class="status" id="ready-status"></div>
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
    document.getElementById('pill-vault').textContent = '1Password: ' + s.vault.items + ' logins';
    document.getElementById('pill-engine').textContent = 'engine: ' + s.engine.mode;
    document.getElementById('pill-sync').textContent = 'sync: ' + (s.sync.configured ? s.sync.backend : 'local');
    return;
  }

  setupEl.classList.remove('hidden');
  readyEl.classList.add('hidden');
  const impBtn = document.getElementById('btn-import-found');
  if (s.chromeCsvFound) impBtn.classList.remove('hidden');
  else impBtn.classList.add('hidden');
}

document.getElementById('btn-signin').addEventListener('click', async () => {
  const btn = document.getElementById('btn-signin');
  const st = document.getElementById('setup-status');
  btn.disabled = true;
  st.className = 'status';
  st.textContent = 'Connecting to 1Password...';
  try {
    const res = await api('/setup/api/connect-1password', { method: 'POST' });
    if (res.connected) {
      st.className = 'status ok';
      st.textContent = res.imported ? ('Connected and imported ' + res.imported + ' Chrome passwords.') : 'Connected.';
      await refresh();
    } else if (res.signInUrl) {
      st.textContent = 'Opening 1Password sign in...';
      window.location.href = res.signInUrl;
    }
  } catch (e) {
    st.className = 'status err';
    st.textContent = e.message;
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
    st.textContent = 'Imported ' + res.imported + ' logins into Surf.';
    await refresh();
  } catch (e) {
    st.className = 'status err';
    st.textContent = e.message;
  }
});

document.getElementById('btn-save-token').addEventListener('click', async () => {
  const token = document.getElementById('adv-token').value.trim();
  const st = document.getElementById('setup-status');
  if (!token) return;
  try {
    await api('/setup/api/vault', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'sdk', token }),
    });
    document.getElementById('adv-token').value = '';
    await refresh();
  } catch (e) {
    st.className = 'status err';
    st.textContent = e.message;
  }
});

document.getElementById('adv-csv').addEventListener('change', async (ev) => {
  const file = ev.target.files[0];
  if (!file) return;
  const st = document.getElementById('setup-status');
  try {
    const res = await api('/setup/api/import-chrome', {
      method: 'POST',
      headers: { 'content-type': 'text/plain; charset=utf-8' },
      body: await file.text(),
    });
    st.className = 'status ok';
    st.textContent = 'Imported ' + res.imported + ' logins.';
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
  if (/^https?:\/\//i.test(q)) window.location.href = q;
  else if (/^[a-z0-9.-]+\.[a-z]{2,}(\/|$)/i.test(q)) window.location.href = 'https://' + q;
  else window.location.href = 'https://www.google.com/search?q=' + encodeURIComponent(q);
});

refresh();
</script>
</body>
</html>`;
}

export async function handleSetupRequest(req, res, { nonce, home = HOME }) {
  const u = new URL(req.url || '/', 'http://127.0.0.1');
  const pathname = u.pathname;

  if (pathname === '/setup' && req.method === 'GET') {
    if (u.searchParams.get('k') !== nonce) {
      res.writeHead(403, { 'content-type': 'text/plain' });
      res.end('invalid setup link');
      return true;
    }
    const html = renderHtml(nonce);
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
      json(res, 200, {
        ok: true,
        vault,
        sync,
        engine: getEngine(home).status(),
        chromeCsvFound: !!findChromeExportCsv(),
      });
      return true;
    }

    // One-click 1Password connect: auto-detects OP_SERVICE_ACCOUNT_TOKEN or signed-in `op` CLI,
    // auto-imports Chrome Passwords.csv from Downloads if present, and auto-enables sync key.
    // If not signed in yet, returns https://my.1password.com/signin so the browser signs in directly.
    if (pathname === '/setup/api/connect-1password' && req.method === 'POST') {
      const hasEnvToken = !!process.env.OP_SERVICE_ACCOUNT_TOKEN;
      const cli = hasEnvToken ? { signedIn: false } : detect1PasswordCli();

      if (hasEnvToken || cli.signedIn) {
        const cfg = configureVault({
          mode: hasEnvToken ? 'sdk' : 'cli',
          email: cli.email || undefined,
        }, home);
        let imported = 0;
        const csv = findChromeExportCsv();
        if (csv) {
          const imp = await importChromeCsv(csv, { home }).catch(() => null);
          if (imp?.imported) imported = imp.imported;
        }
        await getSyncPassphrase(home).catch(() => null);
        json(res, 200, { ok: true, connected: true, mode: cfg.mode, email: cfg.email, imported });
        return true;
      }

      json(res, 200, {
        ok: true,
        connected: false,
        signInUrl: 'https://my.1password.com/signin',
      });
      return true;
    }

    if (pathname === '/setup/api/auto-import-chrome' && req.method === 'POST') {
      const csv = findChromeExportCsv();
      if (!csv) throw new Error('No Chrome Passwords.csv found in Downloads.');
      const resImport = await importChromeCsv(csv, { home });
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
