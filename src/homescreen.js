// Surf Setup Homescreen & Dashboard served by the local daemon on http://127.0.0.1:<port>/setup?k=<nonce>.
// When 1Password is not configured yet, `surf show` (with no open tabs) or `surf setup` lands here
// so the user can connect 1Password, import Chrome Passwords.csv, and enable encrypted session sync.
import crypto from 'node:crypto';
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

function renderHtml(nonce) {
  const safeNonce = JSON.stringify(nonce);
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Surf Setup &amp; Home</title>
<style>
  :root {
    --bg: #0c0d0f;
    --surface: #14161a;
    --surface-2: #1b1e24;
    --border: #272b33;
    --text: #eceef2;
    --muted: #939aa6;
    --accent: #f59e0b;
    --accent-dim: rgba(245, 158, 11, 0.14);
    --ok: #22c55e;
    --ok-dim: rgba(34, 197, 94, 0.14);
    --err: #ef4444;
    --mono: ui-monospace, "Cascadia Code", "JetBrains Mono", Consolas, monospace;
    --sans: "Segoe UI Variable", "Segoe UI", system-ui, -apple-system, sans-serif;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    min-height: 100vh;
    background:
      radial-gradient(circle at 12% 0%, rgba(245, 158, 11, 0.08), transparent 42%),
      linear-gradient(180deg, #0b0c0e 0%, #101216 100%);
    color: var(--text);
    font-family: var(--sans);
    line-height: 1.5;
  }
  main {
    max-width: 920px;
    margin: 0 auto;
    padding: 36px 24px 64px;
  }
  header {
    display: flex;
    align-items: flex-end;
    justify-content: space-between;
    gap: 16px;
    padding-bottom: 24px;
    border-bottom: 1px solid var(--border);
    margin-bottom: 28px;
  }
  .brand {
    font-family: var(--mono);
    font-size: 12px;
    letter-spacing: 0.14em;
    text-transform: uppercase;
    color: var(--accent);
    margin: 0 0 6px;
  }
  h1 {
    font-size: 28px;
    font-weight: 650;
    letter-spacing: -0.02em;
    margin: 0;
  }
  .subtitle {
    color: var(--muted);
    margin: 6px 0 0;
    font-size: 14px;
  }
  .pill {
    font-family: var(--mono);
    font-size: 12px;
    padding: 6px 12px;
    border-radius: 999px;
    border: 1px solid var(--border);
    background: var(--surface);
    color: var(--muted);
    white-space: nowrap;
  }
  .pill.ready {
    border-color: rgba(34, 197, 94, 0.4);
    background: var(--ok-dim);
    color: var(--ok);
  }
  .pill.setup {
    border-color: rgba(245, 158, 11, 0.45);
    background: var(--accent-dim);
    color: var(--accent);
  }
  .grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(260px, 1fr));
    gap: 16px;
    margin-bottom: 24px;
  }
  .stat {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 10px;
    padding: 16px 18px;
  }
  .stat-label {
    font-family: var(--mono);
    font-size: 11px;
    text-transform: uppercase;
    letter-spacing: 0.08em;
    color: var(--muted);
  }
  .stat-val {
    font-size: 20px;
    font-weight: 600;
    margin-top: 4px;
  }
  .stat-sub {
    font-size: 12px;
    color: var(--muted);
    margin-top: 4px;
    font-family: var(--mono);
  }
  section.card {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 12px;
    padding: 22px 24px;
    margin-bottom: 18px;
  }
  .card-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    margin-bottom: 14px;
  }
  .step-tag {
    font-family: var(--mono);
    font-size: 11px;
    color: var(--accent);
    letter-spacing: 0.08em;
    text-transform: uppercase;
  }
  h2 {
    font-size: 18px;
    font-weight: 600;
    margin: 2px 0 0;
  }
  .row {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
    gap: 14px;
    margin-bottom: 14px;
  }
  label {
    display: block;
    font-size: 12px;
    font-weight: 500;
    color: var(--muted);
    margin-bottom: 6px;
  }
  input, select {
    width: 100%;
    padding: 10px 12px;
    border-radius: 8px;
    border: 1px solid var(--border);
    background: var(--surface-2);
    color: var(--text);
    font-family: var(--mono);
    font-size: 13px;
  }
  input:focus, select:focus {
    outline: 2px solid var(--accent);
    outline-offset: 1px;
  }
  button {
    appearance: none;
    border: 1px solid var(--accent);
    background: var(--accent);
    color: #0b0c0e;
    font-weight: 650;
    font-size: 13px;
    padding: 10px 16px;
    border-radius: 8px;
    cursor: pointer;
    transition: transform 0.08s ease, opacity 0.12s ease;
  }
  button:hover { opacity: 0.92; }
  button:active { transform: translateY(1px); }
  button.secondary {
    background: var(--surface-2);
    border-color: var(--border);
    color: var(--text);
  }
  .actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 12px;
    margin-top: 8px;
  }
  .dropzone {
    border: 1.5px dashed var(--border);
    border-radius: 10px;
    padding: 20px;
    text-align: center;
    background: var(--surface-2);
    cursor: pointer;
    margin-bottom: 12px;
    transition: border-color 0.15s ease, background 0.15s ease;
  }
  .dropzone.over {
    border-color: var(--accent);
    background: var(--accent-dim);
  }
  .hint {
    font-size: 13px;
    color: var(--muted);
    margin: 0 0 12px;
  }
  code {
    font-family: var(--mono);
    font-size: 12px;
    background: var(--surface-2);
    padding: 2px 6px;
    border-radius: 5px;
    border: 1px solid var(--border);
  }
  .msg {
    font-family: var(--mono);
    font-size: 12px;
    margin-top: 10px;
    min-height: 18px;
  }
  .msg.ok { color: var(--ok); }
  .msg.err { color: var(--err); }
</style>
</head>
<body>
<main>
  <header>
    <div>
      <p class="brand">SURF RUNTIME</p>
      <h1 id="page-title">Set up 1Password and sync</h1>
      <p class="subtitle" id="page-sub">Connect your vault once so Surf autofills logins for you and your agents without Chrome lock-in.</p>
    </div>
    <span class="pill setup" id="status-pill">Setup required</span>
  </header>

  <div class="grid" id="stats-grid">
    <div class="stat">
      <div class="stat-label">Engine tier</div>
      <div class="stat-val" id="stat-engine">auto</div>
      <div class="stat-sub" id="stat-engine-sub">HTTP -&gt; Lightpanda -&gt; Headless Shell</div>
    </div>
    <div class="stat">
      <div class="stat-label">1Password vault</div>
      <div class="stat-val" id="stat-vault">Not connected</div>
      <div class="stat-sub" id="stat-vault-sub">0 saved credentials</div>
    </div>
    <div class="stat">
      <div class="stat-label">Session handoff</div>
      <div class="stat-val" id="stat-sync">Not configured</div>
      <div class="stat-sub" id="stat-sync-sub">Cookies, localStorage, and open tabs</div>
    </div>
  </div>

  <section class="card">
    <div class="card-head">
      <div>
        <div class="step-tag">Step 1</div>
        <h2>Connect 1Password vault</h2>
      </div>
      <span class="pill" id="step1-pill">Pending</span>
    </div>
    <p class="hint">Agents talk only to Surf. Surf reads credentials from your scoped 1Password vault or local encrypted vault on demand.</p>
    <form id="vault-form">
      <div class="row">
        <div>
          <label for="v-email">Google account email</label>
          <input id="v-email" name="email" type="email" placeholder="asharibhashmi7@gmail.com">
        </div>
        <div>
          <label for="v-vault">1Password vault name</label>
          <input id="v-vault" name="vault" type="text" value="SurfAgents">
        </div>
        <div>
          <label for="v-mode">Vault backend</label>
          <select id="v-mode" name="mode">
            <option value="sdk">1Password SDK (Service Account)</option>
            <option value="cli">1Password CLI (op)</option>
            <option value="local">Local Encrypted Vault (offline)</option>
          </select>
        </div>
      </div>
      <div class="row">
        <div>
          <label for="v-token">1Password Service Account Token (optional if OP_SERVICE_ACCOUNT_TOKEN is set)</label>
          <input id="v-token" name="token" type="password" placeholder="ops_...">
        </div>
      </div>
      <div class="actions">
        <button type="submit">Save 1Password setup</button>
      </div>
      <div class="msg" id="vault-msg"></div>
    </form>
  </section>

  <section class="card">
    <div class="card-head">
      <div>
        <div class="step-tag">Step 2</div>
        <h2>Import passwords from Chrome</h2>
      </div>
      <span class="pill" id="step2-pill">Optional</span>
    </div>
    <p class="hint">In Chrome, open <code>chrome://password-manager/settings</code>, click <strong>Export passwords</strong>, then drop the exported <code>Chrome Passwords.csv</code> file here. Surf parses and imports every entry straight into your vault.</p>
    <div class="dropzone" id="dropzone" tabindex="0" role="button" aria-label="Upload Chrome Passwords CSV">
      <strong>Drop Chrome Passwords.csv here</strong> or click to browse
      <input id="csv-input" type="file" accept=".csv,text/csv" hidden>
    </div>
    <div class="msg" id="csv-msg"></div>
  </section>

  <section class="card">
    <div class="card-head">
      <div>
        <div class="step-tag">Step 3</div>
        <h2>Encrypted session sync for new PC handoff</h2>
      </div>
      <span class="pill" id="step3-pill">Optional</span>
    </div>
    <p class="hint">Syncs encrypted cookies, <code>localStorage</code>, and open tabs using a master key pulled from your vault so signing in on a new PC restores the exact browser state.</p>
    <form id="sync-form">
      <div class="row">
        <div>
          <label for="s-backend">Sync backend</label>
          <select id="s-backend" name="backend">
            <option value="supabase">Supabase</option>
            <option value="http">HTTP store</option>
            <option value="local">Local synced folder</option>
          </select>
        </div>
        <div>
          <label for="s-url">Supabase URL, HTTP URL, or folder path</label>
          <input id="s-url" name="url" type="text" placeholder="https://xyz.supabase.co">
        </div>
        <div>
          <label for="s-key">API key or token (if remote)</label>
          <input id="s-key" name="key" type="password" placeholder="eyJ...">
        </div>
      </div>
      <div class="actions">
        <button type="submit">Enable encrypted sync</button>
        <button type="button" class="secondary" id="engine-btn">Engine mode: auto</button>
      </div>
      <div class="msg" id="sync-msg"></div>
    </form>
  </section>
</main>
<script>
const NONCE = ${safeNonce};
async function api(path, opts = {}) {
  const r = await fetch(path, {
    ...opts,
    headers: { 'x-surf-setup': NONCE, ...(opts.headers || {}) }
  });
  const data = await r.json();
  if (!r.ok || data.ok === false) throw new Error(data.error || ('HTTP ' + r.status));
  return data;
}

async function refresh() {
  try {
    const s = await api('/setup/api/state');
    const v = s.vault;
    const e = s.engine;
    const sy = s.sync;

    document.getElementById('stat-engine').textContent = e.mode;
    document.getElementById('stat-engine-sub').textContent =
      'HTTP ' + e.tiers.http.hits + ' hits | LP ' + (e.tiers.lightpanda.available ? 'ready' : 'off') + ' | Shell ' + (e.tiers.headlessShell.available ? 'ready' : 'lean chrome');

    document.getElementById('stat-vault').textContent = v.configured ? (v.vault + ' (' + v.mode + ')') : 'Not connected';
    document.getElementById('stat-vault-sub').textContent = v.items + ' saved items' + (v.email ? ' | ' + v.email : '');

    document.getElementById('stat-sync').textContent = sy.configured ? (sy.backend || 'active') : 'Not configured';
    document.getElementById('stat-sync-sub').textContent = sy.configured ? ('last push: ' + sy.lastPush) : 'Set up below for new-PC handoff';

    const pill = document.getElementById('status-pill');
    const s1 = document.getElementById('step1-pill');
    if (v.configured) {
      pill.textContent = 'Ready';
      pill.className = 'pill ready';
      s1.textContent = 'Connected';
      s1.className = 'pill ready';
      document.getElementById('page-title').textContent = 'Surf Home';
      document.getElementById('page-sub').textContent = '1Password is connected. Your agents and browser share one fast runtime.';
    } else {
      pill.textContent = 'Setup required';
      pill.className = 'pill setup';
      s1.textContent = 'Pending';
      s1.className = 'pill setup';
    }
    if (v.importedCount > 0) {
      const s2 = document.getElementById('step2-pill');
      s2.textContent = v.importedCount + ' imported';
      s2.className = 'pill ready';
    }
    if (sy.configured) {
      const s3 = document.getElementById('step3-pill');
      s3.textContent = 'Enabled';
      s3.className = 'pill ready';
    }
    if (v.email && !document.getElementById('v-email').value) document.getElementById('v-email').value = v.email;
    if (v.vault) document.getElementById('v-vault').value = v.vault;
    if (v.mode && v.mode !== 'unconfigured') document.getElementById('v-mode').value = v.mode;
    document.getElementById('engine-btn').textContent = 'Engine mode: ' + e.mode;
  } catch (err) {
    console.error(err);
  }
}

document.getElementById('vault-form').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const msg = document.getElementById('vault-msg');
  msg.className = 'msg';
  msg.textContent = 'Saving...';
  try {
    await api('/setup/api/vault', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        email: document.getElementById('v-email').value,
        vault: document.getElementById('v-vault').value,
        mode: document.getElementById('v-mode').value,
        token: document.getElementById('v-token').value || undefined,
      })
    });
    document.getElementById('v-token').value = '';
    msg.className = 'msg ok';
    msg.textContent = 'Saved. 1Password is now wired into Surf.';
    await refresh();
  } catch (e) {
    msg.className = 'msg err';
    msg.textContent = e.message;
  }
});

const dz = document.getElementById('dropzone');
const inp = document.getElementById('csv-input');
async function handleCsvFile(file) {
  if (!file) return;
  const msg = document.getElementById('csv-msg');
  msg.className = 'msg';
  msg.textContent = 'Importing ' + file.name + '...';
  try {
    const csv = await file.text();
    const res = await api('/setup/api/import-chrome', {
      method: 'POST',
      headers: { 'content-type': 'text/plain; charset=utf-8' },
      body: csv,
    });
    msg.className = 'msg ok';
    msg.textContent = 'Imported ' + res.imported + ' logins (' + res.pushedTo1Password + ' pushed to 1Password) in ' + res.ms + 'ms.';
    await refresh();
  } catch (e) {
    msg.className = 'msg err';
    msg.textContent = e.message;
  }
}
dz.addEventListener('click', () => inp.click());
dz.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); inp.click(); } });
inp.addEventListener('change', () => handleCsvFile(inp.files[0]));
dz.addEventListener('dragover', (e) => { e.preventDefault(); dz.classList.add('over'); });
dz.addEventListener('dragleave', () => dz.classList.remove('over'));
dz.addEventListener('drop', (e) => {
  e.preventDefault();
  dz.classList.remove('over');
  handleCsvFile(e.dataTransfer.files[0]);
});

document.getElementById('sync-form').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const msg = document.getElementById('sync-msg');
  msg.className = 'msg';
  msg.textContent = 'Configuring sync...';
  try {
    const backend = document.getElementById('s-backend').value;
    const url = document.getElementById('s-url').value.trim();
    const key = document.getElementById('s-key').value.trim();
    await api('/setup/api/sync', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ backend, url: backend === 'local' ? undefined : url, dir: backend === 'local' ? url : undefined, key: key || undefined })
    });
    msg.className = 'msg ok';
    msg.textContent = 'Encrypted session sync enabled with key from your vault.';
    await refresh();
  } catch (e) {
    msg.className = 'msg err';
    msg.textContent = e.message;
  }
});

const MODES = ['auto', 'http', 'lightpanda', 'shell', 'chrome'];
document.getElementById('engine-btn').addEventListener('click', async () => {
  const cur = document.getElementById('stat-engine').textContent.trim();
  const next = MODES[(MODES.indexOf(cur) + 1) % MODES.length];
  await api('/setup/api/engine', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ mode: next })
  });
  await refresh();
});

refresh();
</script>
</body>
</html>`;
}

export async function handleSetupRequest(req, res, { nonce, home = HOME }) {
  const u = new URL(req.url || '/', 'http://127.0.0.1');
  const pathname = u.pathname;

  // Main HTML page: requires ?k=<nonce> so random sites cannot probe or frame it.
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

  // API routes require exact x-surf-setup header matching the daemon nonce.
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
      json(res, 200, { ok: true, vault, sync, engine: getEngine(home).status() });
      return true;
    }

    if (pathname === '/setup/api/vault' && req.method === 'POST') {
      const body = JSON.parse(await readBody(req, 64 * 1024) || '{}');
      const cfg = configureVault(body, home);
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
      if (!passphrase) throw new Error('Connect 1Password in Step 1 first so Surf can generate and store your sync key.');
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
