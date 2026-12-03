// Two-level chat approval gate engine for Surf v2.
//
// Level 1 ("confirm"): anti-mistake token round-trip. Captures a tightly cropped visual preview
// card around the target element (+60px padding, viewport fallback) and nearby form field values
// (with <input type="password"> redacted) so the agent can show what is about to happen in chat,
// receive confirmation, and approve with `surf gate approve <id> --token <tok>`.
//
// Level 2 ("human"): out-of-band approval an agent cannot forge. Spins up a tiny local HTTP
// approval endpoint on 127.0.0.1:0 with an in-memory nonce (never written to approvals.json),
// blocks surf's own Chrome context from navigating to or fetching the approval origin, emits
// SSE `approval-needed`, and accepts ONLY either:
//   - a human POST approval on the out-of-band HTTP endpoint, OR
//   - `--secret-file <path>` matching the salted scrypt hash in <home>/profile.json
//     (`policy.approval_pin_hash`, set via `surf gate set-pin --secret-file <path>`).
//
// Pending/approved records are stored in <home>/approvals.json (mode 0600), auto-expire after
// TTL (default 5 minutes), and are strictly one-time use via consumeApproval().
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { capture as shotCapture } from './shot.js';
import * as fast from './fastact.js';
import * as snap from './snapshot.js';
import { HOME } from './paths.js';
import { loadProfileConfig, saveProfileConfig, profileConfigPath } from './policy.js';

const optional = (f) => import(f).catch(() => ({}));
const { emit } = await optional('./events.js');
const fire = (type, data) => { try { emit?.(type, data); } catch {} };

export const DEFAULT_TTL_MS = 5 * 60 * 1000;
const MIN_TTL_MS = 50;
const MAX_TTL_MS = 24 * 60 * 60 * 1000;
const PREVIEW_PAD = 60;
const REF_RE = /^@?(f\d+)?e\d+$/;
const HOST_OK = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i;

export const BLOCKED_MSG = 'blocked: surf browser cannot navigate to its own approval origin';

// Active human-approval HTTP servers in this process.
// Kept strictly in memory so nonces never touch approvals.json on disk.
const ACTIVE_PORTS = new Set();
export const activeOrigins = new Set();
const HUMAN_GATES = new Map(); // id -> { nonce, server, port, origin, approvalUrl, unguard, timer, state, home }

const loopback = (h) => h === 'localhost' || h.endsWith('.localhost') || /^127\.\d+\.\d+\.\d+$/.test(h) || h === '0.0.0.0'
  || h === '[::1]' || h === '[::]' || /^\[::ffff:(7f[0-9a-f]{2}:[0-9a-f]{1,4}|127\.)/i.test(h);

export function isApprovalOrigin(url) {
  if (!ACTIVE_PORTS.size) return false;
  let u;
  try { u = url instanceof URL ? url : new URL(String(url)); } catch { return false; }
  if (!/^(https?|wss?):$/.test(u.protocol)) return false;
  const port = u.port || (/^(https|wss):$/.test(u.protocol) ? '443' : '80');
  return ACTIVE_PORTS.has(port) && loopback(u.hostname.toLowerCase());
}

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

function escapeHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// ---- persistence (<home>/approvals.json, mode 0600) -------------------------

export function approvalsPath(home = HOME) {
  return path.join(home, 'approvals.json');
}

function saveStore(home, store) {
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  const file = approvalsPath(home);
  const text = JSON.stringify({ version: 1, gates: store.gates }, null, 2) + '\n';
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, text, { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch {
    try { fs.unlinkSync(tmp); } catch {}
    fs.writeFileSync(file, text, { mode: 0o600 });
  }
  if (process.platform !== 'win32') {
    try { fs.chmodSync(file, 0o600); } catch {}
  }
}

function loadStore(home = HOME) {
  const file = approvalsPath(home);
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return { gates: {} };
    throw e;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { gates: {} };
  }
  const gates = parsed && typeof parsed.gates === 'object' && parsed.gates && !Array.isArray(parsed.gates)
    ? parsed.gates
    : {};
  const now = Date.now();
  let changed = false;
  for (const [id, g] of Object.entries(gates)) {
    if (!g || typeof g !== 'object' || !(g.expiresAt > now)) {
      delete gates[id];
      changed = true;
      closeHumanServer(id).catch(() => {});
    }
  }
  if (changed) {
    try { saveStore(home, { gates }); } catch {}
  }
  return { gates };
}

// ---- approval PIN (salted scrypt in <home>/profile.json) --------------------

function readSecretFile(secretFile) {
  if (!secretFile || typeof secretFile !== 'string') {
    throw new Error('missing --secret-file <path>');
  }
  const abs = path.resolve(secretFile);
  let raw;
  try {
    raw = fs.readFileSync(abs, 'utf8');
  } catch (e) {
    throw new Error(`cannot read secret file "${abs}": ${e.code || e.message}`);
  }
  const secret = raw.replace(/\r?\n$/, '');
  if (!secret) throw new Error(`secret file "${abs}" is empty`);
  return secret;
}

export function hashPin(secret) {
  const N = 16384, r = 8, p = 1, keyLen = 32;
  const salt = crypto.randomBytes(16);
  const derived = crypto.scryptSync(String(secret), salt, keyLen, { N, r, p });
  return `scrypt$${N}$${r}$${p}$${salt.toString('hex')}$${derived.toString('hex')}`;
}

export function verifyPinHash(secret, encoded) {
  if (typeof encoded !== 'string') return false;
  const parts = encoded.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const N = Number(parts[1]), r = Number(parts[2]), p = Number(parts[3]);
  if (!(N > 0 && r > 0 && p > 0)) return false;
  let salt, expected;
  try {
    salt = Buffer.from(parts[4], 'hex');
    expected = Buffer.from(parts[5], 'hex');
  } catch {
    return false;
  }
  if (!salt.length || !expected.length) return false;
  const actual = crypto.scryptSync(String(secret), salt, expected.length, { N, r, p });
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

export function setApprovalPin({ home = HOME, secretFile } = {}) {
  const secret = readSecretFile(secretFile);
  const hash = hashPin(secret);
  const cfg = loadProfileConfig(home);
  cfg.policy = cfg.policy && typeof cfg.policy === 'object' && !Array.isArray(cfg.policy)
    ? { ...cfg.policy }
    : {};
  cfg.policy.approval_pin_hash = hash;
  saveProfileConfig(home, cfg);
  return { ok: true, profileConfig: profileConfigPath(home), algorithm: 'scrypt' };
}

export function verifyApprovalPin(home, secretFile) {
  const secret = readSecretFile(secretFile);
  const cfg = loadProfileConfig(home);
  const stored = cfg?.policy?.approval_pin_hash;
  if (!stored) {
    throw new Error('no approval PIN configured. Set one with: surf gate set-pin --secret-file <path>');
  }
  return verifyPinHash(secret, stored);
}

// ---- cropped preview screenshot & redacted form summary ---------------------

// Runs inside the page to extract nearby form fields, redacting password/sensitive inputs.
const EXTRACT_FORM = (targetEl) => {
  const scope = targetEl
    ? (targetEl.closest?.('form') || targetEl.closest?.('[role="form"], dialog, [role="dialog"], section, main') || document)
    : (document.querySelector('form') || document);

  const labelOf = (el) => {
    try {
      if (el.labels && el.labels.length) {
        const t = (el.labels[0].innerText || el.labels[0].textContent || '').trim();
        if (t) return t.replace(/\s+/g, ' ').slice(0, 80);
      }
    } catch {}
    if (el.id) {
      try {
        const lbl = document.querySelector(`label[for="${CSS.escape(el.id)}"]`);
        const t = (lbl?.innerText || lbl?.textContent || '').trim();
        if (t) return t.replace(/\s+/g, ' ').slice(0, 80);
      } catch {}
    }
    const aria = el.getAttribute('aria-label');
    if (aria && aria.trim()) return aria.trim().slice(0, 80);
    const labelledBy = el.getAttribute('aria-labelledby');
    if (labelledBy) {
      const txt = labelledBy.split(/\s+/).map((id) => document.getElementById(id)?.innerText || '').join(' ').trim();
      if (txt) return txt.replace(/\s+/g, ' ').slice(0, 80);
    }
    if (el.placeholder && el.placeholder.trim()) return el.placeholder.trim().slice(0, 80);
    return (el.name || el.id || el.type || el.tagName.toLowerCase()).slice(0, 80);
  };

  const fields = [];
  const controls = scope.querySelectorAll('input, select, textarea');
  for (const el of controls) {
    if (fields.length >= 40) break;
    const tag = el.tagName;
    const type = tag === 'SELECT' ? 'select' : tag === 'TEXTAREA' ? 'textarea' : (el.getAttribute('type') || el.type || 'text').toLowerCase();
    if (['hidden', 'submit', 'button', 'reset', 'image'].includes(type)) continue;
    try {
      const cs = getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden') continue;
    } catch {}

    const ac = (el.getAttribute('autocomplete') || '').toLowerCase();
    const isPassword = type === 'password' || /password|cc-csc|cc-number/.test(ac);
    let value;
    if (isPassword) {
      value = '[REDACTED]';
    } else if (type === 'checkbox') {
      value = el.checked ? 'checked' : 'unchecked';
    } else if (type === 'radio') {
      if (!el.checked) continue;
      value = String(el.value ?? 'selected').slice(0, 200);
    } else if (tag === 'SELECT') {
      const opt = el.selectedOptions?.[0];
      value = String(opt ? (opt.textContent || opt.value || '').trim() : el.value ?? '').slice(0, 200);
    } else {
      value = String(el.value ?? '').slice(0, 200);
    }

    fields.push({
      label: labelOf(el),
      name: el.name || '',
      id: el.id || '',
      type,
      value,
      redacted: isPassword,
    });
  }

  let targetText = '';
  if (targetEl) {
    targetText = (
      targetEl.innerText ||
      targetEl.textContent ||
      targetEl.getAttribute?.('aria-label') ||
      targetEl.value ||
      ''
    ).trim().replace(/\s+/g, ' ').slice(0, 100);
  }
  return { fields, targetText };
};

async function resolveElement(page, targetSpec) {
  if (!targetSpec || typeof targetSpec !== 'string') return null;
  try {
    if (REF_RE.test(targetSpec)) return await snap.resolveRef(page, targetSpec);
    return await page.locator(targetSpec).first().elementHandle({ timeout: 5000 });
  } catch {
    return null;
  }
}

async function capturePreview(s, { id, target: targetSpec, home }) {
  if (!s) return { url: '', title: '', shotPath: null, formSummary: [], targetText: '' };
  const page = s.current && !s.current.isClosed()
    ? s.current
    : (typeof s.page === 'function' ? await s.page().catch(() => null) : null);
  if (!page || page.isClosed()) return { url: '', title: '', shotPath: null, formSummary: [], targetText: '' };

  const url = page.url();
  const title = await page.title().catch(() => '');
  const el = await resolveElement(page, targetSpec);

  let formSummary = [];
  let targetText = '';
  let shotPath = null;
  let cdp = null;
  let ownedCdp = false;

  try {
    // 1. Extract nearby form field values (redacting passwords).
    const extracted = el
      ? await el.evaluate(EXTRACT_FORM).catch(() => null)
      : await page.evaluate(EXTRACT_FORM, null).catch(() => null);
    if (extracted) {
      formSummary = Array.isArray(extracted.fields) ? extracted.fields : [];
      targetText = extracted.targetText || '';
    }

    // 2. Capture cropped screenshot around target element + 60px padding (or viewport fallback).
    try {
      cdp = (await fast.hook(page)).c;
    } catch {
      const ctx = (s.root || s)?.context || page.context?.();
      if (ctx) {
        cdp = await ctx.newCDPSession(page);
        ownedCdp = true;
      }
    }

    if (cdp) {
      const shotsDir = path.join(home, 'shots');
      fs.mkdirSync(shotsDir, { recursive: true, mode: 0o700 });
      const file = path.join(shotsDir, `gate-${id}.png`);
      let clip;
      let beyond = false;

      if (el) {
        await el.scrollIntoViewIfNeeded({ timeout: 3000 }).catch(() => {});
        const box = await el.evaluate((e) => {
          const b = e.getBoundingClientRect();
          const docW = Math.max(document.documentElement.scrollWidth, document.body?.scrollWidth || 0, innerWidth || 1280);
          const docH = Math.max(document.documentElement.scrollHeight, document.body?.scrollHeight || 0, innerHeight || 800);
          return { x: b.left + scrollX, y: b.top + scrollY, width: b.width, height: b.height, docW, docH };
        }).catch(() => null);

        if (box && box.width >= 1 && box.height >= 1) {
          const x = Math.max(0, Math.floor(box.x - PREVIEW_PAD));
          const y = Math.max(0, Math.floor(box.y - PREVIEW_PAD));
          const right = Math.min(box.docW, Math.ceil(box.x + box.width + PREVIEW_PAD));
          const bottom = Math.min(box.docH, Math.ceil(box.y + box.height + PREVIEW_PAD));
          const width = Math.max(1, right - x);
          const height = Math.max(1, bottom - y);
          clip = { x, y, width, height, scale: 1 };
          beyond = true;
        }
      }

      const shot = await shotCapture(cdp, {
        format: 'png',
        clip,
        captureBeyondViewport: beyond,
        fromSurface: true,
        optimizeForSpeed: true,
      });
      if (shot?.data) {
        fs.writeFileSync(file, Buffer.from(shot.data, 'base64'), { mode: 0o600 });
        shotPath = file;
      }
    }
  } finally {
    if (el) await el.dispose().catch(() => {});
    if (ownedCdp && cdp) await cdp.detach().catch(() => {});
  }

  return { url, title, shotPath, formSummary, targetText };
}

// ---- out-of-band HTTP approval server (Level 2: human) ----------------------

function renderApprovalPage(gate, nonce) {
  const actionUrl = `/approve/${encodeURIComponent(gate.id)}?n=${encodeURIComponent(nonce)}`;
  const rejectUrl = `/reject/${encodeURIComponent(gate.id)}?n=${encodeURIComponent(nonce)}`;
  const shotUrl = `/shot/${encodeURIComponent(gate.id)}?n=${encodeURIComponent(nonce)}`;

  const rows = (gate.formSummary || []).map((f) =>
    `<tr><th>${escapeHtml(f.label || f.name || f.type)}</th><td><code>${escapeHtml(f.value)}</code></td></tr>`
  ).join('');

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Surf Human Approval Required</title>
<style>
  body{margin:0;padding:24px;background:#0f1117;color:#e6edf3;font:14px/1.5 system-ui,Segoe UI,sans-serif}
  .card{max-width:640px;margin:0 auto;background:#161b22;border:1px solid #30363d;border-radius:12px;padding:20px;box-shadow:0 8px 28px rgba(0,0,0,.4)}
  h1{margin:0 0 8px;font-size:18px;color:#fff}
  .meta{color:#8b949e;font-size:13px;margin-bottom:14px;word-break:break-all}
  .badge{display:inline-block;background:#9e6a03;color:#fff;font-size:11px;font-weight:700;text-transform:uppercase;padding:2px 8px;border-radius:999px;margin-right:8px}
  .shot{margin:14px 0;text-align:center;background:#0d1117;border:1px solid #30363d;border-radius:8px;padding:8px}
  .shot img{max-width:100%;height:auto;border-radius:4px;display:block;margin:0 auto}
  table{width:100%;border-collapse:collapse;margin:12px 0;font-size:13px}
  th,td{text-align:left;padding:6px 8px;border-bottom:1px solid #21262d}
  th{color:#8b949e;width:36%}
  .actions{display:flex;gap:12px;margin-top:18px}
  button{font:600 14px/1 system-ui,sans-serif;border:0;border-radius:8px;padding:11px 18px;cursor:pointer}
  .ok{background:#238636;color:#fff}
  .no{background:#da3633;color:#fff}
</style>
</head>
<body>
<div class="card">
  <div><span class="badge">human gate</span><strong>${escapeHtml(gate.id)}</strong></div>
  <h1>${escapeHtml(gate.cmd)}${gate.target ? ' ' + escapeHtml(gate.target) : ''}</h1>
  <div class="meta">
    ${gate.note ? `<div>Note: ${escapeHtml(gate.note)}</div>` : ''}
    ${gate.url ? `<div>URL: ${escapeHtml(gate.url)}</div>` : ''}
  </div>
  ${gate.shotPath ? `<div class="shot"><img src="${shotUrl}" alt="Action preview"></div>` : ''}
  ${rows ? `<table><tbody>${rows}</tbody></table>` : ''}
  <div class="actions">
    <form method="POST" action="${actionUrl}"><button class="ok" type="submit">Approve</button></form>
    <form method="POST" action="${rejectUrl}"><button class="no" type="submit">Reject</button></form>
  </div>
</div>
</body>
</html>`;
}

export async function closeHumanServer(id) {
  const h = HUMAN_GATES.get(id);
  if (!h) return;
  HUMAN_GATES.delete(id);
  if (h.timer) clearTimeout(h.timer);
  try { h.server.close(); } catch {}
  try { h.server.closeAllConnections?.(); } catch {}
  ACTIVE_PORTS.delete(h.port);
  activeOrigins.delete(h.origin);
  if (h.unguard) await h.unguard().catch(() => {});
}

export async function closeApprovalServers() {
  await Promise.all([...HUMAN_GATES.keys()].map((id) => closeHumanServer(id)));
}

async function startHumanServer(s, gate, home) {
  const nonce = crypto.randomBytes(18).toString('hex');
  const state = { humanApproved: false, rejected: false, blocked: 0 };
  let origin = '';

  const server = http.createServer((req, res) => {
    if (!HOST_OK.test(req.headers.host || '')) {
      res.writeHead(403); res.end('forbidden host'); return;
    }
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    const n = u.searchParams.get('n') || '';
    if (!safeEqual(n, nonce)) {
      res.writeHead(403); res.end('forbidden'); return;
    }
    // Block cross-origin POSTs from any other browser page/tab.
    if (req.method === 'POST') {
      if (req.headers.origin && req.headers.origin !== origin) {
        res.writeHead(403); res.end('forbidden origin'); return;
      }
      const sfs = req.headers['sec-fetch-site'];
      if (sfs && sfs !== 'same-origin' && sfs !== 'none') {
        res.writeHead(403); res.end('forbidden cross-site'); return;
      }
    }

    const encId = encodeURIComponent(gate.id);
    const baseHeaders = {
      'cache-control': 'no-store',
      'content-security-policy': "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; form-action 'self'",
    };

    if (req.method === 'GET' && (u.pathname === `/approve/${encId}` || u.pathname === `/approve/${gate.id}` || u.pathname === '/')) {
      res.writeHead(200, { ...baseHeaders, 'content-type': 'text/html; charset=utf-8' });
      res.end(renderApprovalPage(gate, nonce));
      return;
    }

    if (req.method === 'GET' && (u.pathname === `/shot/${encId}` || u.pathname === `/shot/${gate.id}`)) {
      if (!gate.shotPath || !fs.existsSync(gate.shotPath)) {
        res.writeHead(404); res.end(); return;
      }
      res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' });
      res.end(fs.readFileSync(gate.shotPath));
      return;
    }

    if (req.method === 'GET' && (u.pathname === `/status/${encId}` || u.pathname === `/status/${gate.id}`)) {
      const store = loadStore(home);
      const cur = store.gates[gate.id];
      const payload = JSON.stringify({
        id: gate.id,
        status: cur?.status || 'expired',
        humanApproved: !!cur?.humanApproved || state.humanApproved,
        expiresAt: gate.expiresAt,
      });
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(payload);
      return;
    }

    if (req.method === 'POST' && (u.pathname === `/approve/${encId}` || u.pathname === `/approve/${gate.id}` || u.pathname === '/approve')) {
      const store = loadStore(home);
      const cur = store.gates[gate.id];
      if (!cur || cur.expiresAt <= Date.now()) {
        res.writeHead(410, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'gate expired' }));
        res.on('finish', () => { closeHumanServer(gate.id).catch(() => {}); });
        return;
      }
      if (cur.status === 'rejected' || cur.status === 'consumed') {
        res.writeHead(409, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: `gate already ${cur.status}` }));
        return;
      }
      state.humanApproved = true;
      cur.status = 'approved';
      cur.humanApproved = true;
      cur.approvedBy = 'http';
      cur.approvedAt = Date.now();
      saveStore(home, store);
      fire('approval-resolved', { id: gate.id, level: 'human', status: 'approved', approvedBy: 'http', agent: gate.agent || '' });

      const wantsJson = /application\/json/i.test(req.headers.accept || '');
      if (wantsJson) {
        res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store', connection: 'close' });
        res.end(JSON.stringify({ ok: true, id: gate.id, status: 'approved', humanApproved: true }));
      } else {
        res.writeHead(200, { ...baseHeaders, 'content-type': 'text/html; charset=utf-8', connection: 'close' });
        res.end('<!doctype html><meta charset="utf-8"><title>Approved</title><body style="font:16px system-ui;background:#0f1117;color:#e6edf3;padding:40px;text-align:center"><h2>Approved</h2><p>You can close this window.</p></body>');
      }
      const shut = () => { closeHumanServer(gate.id).catch(() => {}); };
      res.on('close', shut);
      res.on('finish', () => { try { server.close(); } catch {} setTimeout(shut, 50).unref?.(); });
      return;
    }

    if (req.method === 'POST' && (u.pathname === `/reject/${encId}` || u.pathname === `/reject/${gate.id}` || u.pathname === '/reject')) {
      const store = loadStore(home);
      const cur = store.gates[gate.id];
      if (cur && cur.status === 'pending') {
        state.rejected = true;
        cur.status = 'rejected';
        cur.rejectedAt = Date.now();
        cur.rejectReason = 'rejected by human';
        saveStore(home, store);
        fire('approval-resolved', { id: gate.id, level: 'human', status: 'rejected', reason: cur.rejectReason, agent: gate.agent || '' });
      }
      const wantsJson = /application\/json/i.test(req.headers.accept || '');
      if (wantsJson) {
        res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store', connection: 'close' });
        res.end(JSON.stringify({ ok: true, id: gate.id, status: 'rejected' }));
      } else {
        res.writeHead(200, { ...baseHeaders, 'content-type': 'text/html; charset=utf-8', connection: 'close' });
        res.end('<!doctype html><meta charset="utf-8"><title>Rejected</title><body style="font:16px system-ui;background:#0f1117;color:#e6edf3;padding:40px;text-align:center"><h2>Rejected</h2><p>You can close this window.</p></body>');
      }
      const shut = () => { closeHumanServer(gate.id).catch(() => {}); };
      res.on('close', shut);
      res.on('finish', () => { try { server.close(); } catch {} setTimeout(shut, 50).unref?.(); });
      return;
    }

    res.writeHead(404);
    res.end('not found');
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  server.unref?.();

  const port = String(server.address().port);
  origin = `http://127.0.0.1:${port}`;
  const approvalUrl = `${origin}/approve/${encodeURIComponent(gate.id)}?n=${nonce}`;

  // Anti-self-approval guard goes up BEFORE the approvalUrl is returned or emitted.
  ACTIVE_PORTS.add(port);
  activeOrigins.add(origin);

  const ctx = (s?.root || s)?.context || (s?.current && !s.current.isClosed?.() ? s.current.context?.() : null) || null;
  let unguard = null;
  if (ctx && typeof ctx.route === 'function') {
    const guardMatch = (u) => isApprovalOrigin(u);
    const guard = (route) => {
      state.blocked++;
      fire('approval-blocked', { id: gate.id, url: route.request().url(), agent: gate.agent || '', reason: BLOCKED_MSG });
      return route.abort('blockedbyclient').catch(() => {});
    };
    let guarded = false;
    try {
      await ctx.route(guardMatch, guard);
      guarded = true;
    } catch {}
    unguard = async () => {
      if (guarded) {
        guarded = false;
        await ctx.unroute(guardMatch, guard).catch(() => {});
      }
    };
  }

  const timer = setTimeout(() => {
    closeHumanServer(gate.id).catch(() => {});
  }, Math.max(50, gate.expiresAt - Date.now()));
  timer.unref?.();

  HUMAN_GATES.set(gate.id, { nonce, server, port, origin, approvalUrl, unguard, timer, state, home });
  return { approvalUrl, origin, port, state };
}

// ---- formatting -------------------------------------------------------------

function buildSummary(gate) {
  const parts = [`${gate.cmd}${gate.target ? ` ${gate.target}` : ''}`];
  if (gate.targetText) parts.push(`("${gate.targetText}")`);
  if (gate.note) parts.push(`- ${gate.note}`);
  if (gate.url) parts.push(`on ${gate.url}`);
  return parts.join(' ');
}

export function formatGateSummary(gate) {
  const lines = [
    `approval required (${gate.level}): ${gate.id}`,
    `action: ${gate.cmd}${gate.target ? ` ${gate.target}` : ''}${gate.targetText ? ` ("${gate.targetText}")` : ''}`,
  ];
  if (gate.note) lines.push(`note: ${gate.note}`);
  if (gate.url) lines.push(`url: ${gate.url}`);
  if (gate.shotPath) lines.push(`preview: ${gate.shotPath}`);
  if (Array.isArray(gate.formSummary) && gate.formSummary.length) {
    lines.push('form:');
    for (const f of gate.formSummary) {
      lines.push(`  ${f.label || f.name || f.type}: ${f.value}`);
    }
  }
  const ttlSec = Math.max(1, Math.round((gate.expiresAt - Date.now()) / 1000));
  lines.push(`expires: ${ttlSec}s`);
  if (gate.level === 'human') {
    if (gate.approvalUrl) lines.push(`approve url: ${gate.approvalUrl}`);
    lines.push(`or with PIN: surf gate approve ${gate.id} --secret-file <path>`);
  } else {
    lines.push(`token: ${gate.token}`);
    lines.push(`confirm: surf gate approve ${gate.id} --token ${gate.token}`);
  }
  return lines.join('\n');
}

// ---- public API -------------------------------------------------------------

export async function createGate(s, {
  level = 'confirm',
  cmd,
  target = '',
  note = '',
  home = HOME,
  ttlMs = DEFAULT_TTL_MS,
} = {}) {
  const lvl = String(level || 'confirm').toLowerCase();
  if (lvl !== 'confirm' && lvl !== 'human') {
    throw new Error(`invalid gate level "${level}". Expected "confirm" or "human".`);
  }
  if (!cmd || typeof cmd !== 'string') {
    throw new Error('missing cmd for approval gate');
  }
  const ttl = Number(ttlMs);
  if (!Number.isFinite(ttl) || ttl < MIN_TTL_MS || ttl > MAX_TTL_MS) {
    throw new Error(`invalid ttlMs "${ttlMs}". Expected between ${MIN_TTL_MS} and ${MAX_TTL_MS} ms.`);
  }

  const id = `gate_${crypto.randomBytes(6).toString('hex')}`;
  const token = crypto.randomBytes(12).toString('hex');
  const createdAt = Date.now();
  const expiresAt = createdAt + ttl;
  const agent = s?.agent || '';

  const preview = await capturePreview(s, { id, target, home });

  const record = {
    id,
    level: lvl,
    token,
    agent,
    cmd,
    target: target || '',
    targetText: preview.targetText || '',
    note: note || '',
    summary: '',
    url: preview.url || '',
    shotPath: preview.shotPath,
    formSummary: preview.formSummary || [],
    createdAt,
    expiresAt,
    status: 'pending',
    humanApproved: false,
  };
  record.summary = buildSummary(record);

  const store = loadStore(home);
  store.gates[id] = record;
  saveStore(home, store);

  let approvalUrl;
  if (lvl === 'human') {
    const srv = await startHumanServer(s, record, home);
    approvalUrl = srv.approvalUrl;
  }

  fire('approval-needed', {
    id,
    level: lvl,
    agent,
    cmd,
    target: record.target,
    note: record.note,
    summary: record.summary,
    url: record.url,
    shotPath: record.shotPath,
    formSummary: record.formSummary,
    ...(approvalUrl ? { approvalUrl } : {}),
    expiresAt,
  });

  const out = {
    id,
    level: lvl,
    token,
    cmd,
    target: record.target,
    targetText: record.targetText,
    note: record.note,
    summary: record.summary,
    shotPath: record.shotPath,
    formSummary: record.formSummary,
    url: record.url,
    createdAt,
    expiresAt,
  };
  if (approvalUrl) out.approvalUrl = approvalUrl;
  return out;
}

export async function approveGate({ home = HOME, id, token, secretFile } = {}) {
  if (!id || typeof id !== 'string') throw new Error('missing approval gate id');
  const store = loadStore(home);
  const entry = store.gates[id];
  if (!entry) throw new Error(`approval "${id}" not found or expired`);
  if (entry.expiresAt <= Date.now()) {
    delete store.gates[id];
    saveStore(home, store);
    await closeHumanServer(id);
    throw new Error(`approval "${id}" has expired`);
  }
  if (entry.status === 'consumed') {
    throw new Error(`approval "${id}" was already used (one-time use)`);
  }
  if (entry.status === 'rejected') {
    throw new Error(`approval "${id}" was rejected${entry.rejectReason ? `: ${entry.rejectReason}` : ''}`);
  }

  if (entry.level === 'confirm') {
    if (!token || !safeEqual(String(token), String(entry.token))) {
      throw new Error(`invalid approval token for "${id}"`);
    }
    if (entry.status !== 'approved') {
      entry.status = 'approved';
      entry.approvedAt = Date.now();
      entry.approvedBy = 'token';
      saveStore(home, store);
      fire('approval-resolved', { id, level: 'confirm', status: 'approved', approvedBy: 'token', agent: entry.agent || '' });
    }
    return {
      ok: true,
      id,
      level: 'confirm',
      action: { cmd: entry.cmd, target: entry.target, note: entry.note, url: entry.url },
    };
  }

  // Level 2: human — cannot be self-approved with only the confirm token!
  const mem = HUMAN_GATES.get(id);
  const alreadyHumanApproved = entry.humanApproved === true || mem?.state?.humanApproved === true;

  if (alreadyHumanApproved) {
    entry.status = 'approved';
    entry.humanApproved = true;
    entry.approvedAt ||= Date.now();
    entry.approvedBy ||= 'http';
    saveStore(home, store);
    await closeHumanServer(id);
    return {
      ok: true,
      id,
      level: 'human',
      approvedBy: entry.approvedBy,
      action: { cmd: entry.cmd, target: entry.target, note: entry.note, url: entry.url },
    };
  }

  if (secretFile) {
    const valid = verifyApprovalPin(home, secretFile);
    if (!valid) {
      throw new Error(`invalid approval PIN for "${id}"`);
    }
    entry.status = 'approved';
    entry.humanApproved = true;
    entry.approvedAt = Date.now();
    entry.approvedBy = 'pin';
    saveStore(home, store);
    await closeHumanServer(id);
    fire('approval-resolved', { id, level: 'human', status: 'approved', approvedBy: 'pin', agent: entry.agent || '' });
    return {
      ok: true,
      id,
      level: 'human',
      approvedBy: 'pin',
      action: { cmd: entry.cmd, target: entry.target, note: entry.note, url: entry.url },
    };
  }

  throw new Error(
    `gate "${id}" requires human approval (cannot self-approve with confirm token; human must approve via the out-of-band approval URL or --secret-file)`
  );
}

export async function rejectGate({ home = HOME, id, reason = '' } = {}) {
  if (!id || typeof id !== 'string') throw new Error('missing approval gate id');
  const store = loadStore(home);
  const entry = store.gates[id];
  if (!entry) throw new Error(`approval "${id}" not found or expired`);
  if (entry.status === 'consumed') {
    throw new Error(`approval "${id}" was already used`);
  }
  entry.status = 'rejected';
  entry.rejectedAt = Date.now();
  entry.rejectReason = String(reason || '');
  saveStore(home, store);
  await closeHumanServer(id);
  fire('approval-resolved', { id, level: entry.level, status: 'rejected', reason: entry.rejectReason, agent: entry.agent || '' });
  return { ok: true, id, level: entry.level, status: 'rejected', reason: entry.rejectReason };
}

export function listGates(home = HOME) {
  const store = loadStore(home);
  return Object.values(store.gates)
    .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0))
    .map((g) => ({
      id: g.id,
      level: g.level,
      status: g.status,
      agent: g.agent || '',
      cmd: g.cmd,
      target: g.target || '',
      note: g.note || '',
      summary: g.summary || '',
      url: g.url || '',
      shotPath: g.shotPath || null,
      formSummary: g.formSummary || [],
      humanApproved: !!g.humanApproved,
      createdAt: g.createdAt,
      expiresAt: g.expiresAt,
      ...(g.approvedAt ? { approvedAt: g.approvedAt } : {}),
      ...(g.approvedBy ? { approvedBy: g.approvedBy } : {}),
      ...(g.rejectedAt ? { rejectedAt: g.rejectedAt, rejectReason: g.rejectReason || '' } : {}),
      ...(g.consumedAt ? { consumedAt: g.consumedAt } : {}),
    }));
}

export function consumeApproval({ home = HOME, id, cmd, target } = {}) {
  if (!id || typeof id !== 'string') throw new Error('missing approval gate id');
  const store = loadStore(home);
  const entry = store.gates[id];
  if (!entry) throw new Error(`approval "${id}" not found or expired`);
  if (entry.expiresAt <= Date.now()) {
    delete store.gates[id];
    saveStore(home, store);
    closeHumanServer(id).catch(() => {});
    throw new Error(`approval "${id}" has expired`);
  }
  if (entry.status === 'consumed' || entry.consumedAt) {
    throw new Error(`approval "${id}" already used (one-time use)`);
  }
  if (entry.status === 'rejected') {
    throw new Error(`approval "${id}" was rejected${entry.rejectReason ? `: ${entry.rejectReason}` : ''}`);
  }
  if (entry.status !== 'approved') {
    throw new Error(`approval "${id}" is still pending approval`);
  }
  if (entry.level === 'human' && entry.humanApproved !== true) {
    throw new Error(`approval "${id}" lacks verified human approval`);
  }
  if (cmd && entry.cmd !== cmd) {
    throw new Error(`approval "${id}" is for "${entry.cmd}", not "${cmd}"`);
  }
  if (target !== undefined && target !== '' && entry.target && entry.target !== target) {
    throw new Error(`approval "${id}" target mismatch: expected "${entry.target}", got "${target}"`);
  }

  entry.status = 'consumed';
  entry.consumedAt = Date.now();
  saveStore(home, store);
  closeHumanServer(id).catch(() => {});

  return {
    ok: true,
    id: entry.id,
    level: entry.level,
    cmd: entry.cmd,
    target: entry.target,
    consumedAt: entry.consumedAt,
  };
}
