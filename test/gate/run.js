// End-to-end tests for Surf v2 two-level chat approval gates (src/approve.js, src/commands/gate.js, spec/gate.json).
// Runs against real headless Chrome through the real CLI (bin/surf.js) and a local fixture HTML form,
// using isolated temp SURF_HOME directories only (never touches repo home/).
//   node test/gate/run.js
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const CLI = path.join(ROOT, 'bin', 'surf.js');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'surf-gate-test-'));
const HOME_MAIN = path.join(TMP, 'main');
const HOME_LAZY = path.join(TMP, 'lazy');
fs.mkdirSync(HOME_MAIN, { recursive: true });
fs.mkdirSync(HOME_LAZY, { recursive: true });

// Strip inherited SURF_* profile/session/home env vars so tests are completely isolated.
const BASE_ENV = Object.fromEntries(
  Object.entries(process.env).filter(
    ([k]) => k !== 'SURF_HOME' && k !== 'SURF_PROFILE' && k !== 'SURF_SESSION' && k !== 'SURF_AGENT' && k !== 'SURF_CAP_TOKEN'
  )
);
const envFor = (home, extra = {}) => ({
  ...BASE_ENV,
  SURF_HOME: home,
  SURF_NOTIFY: '0',
  ...extra,
});

function surf(env, argv, { json = true } = {}) {
  return new Promise((resolve) => {
    const args = json ? [CLI, ...argv, '--json'] : [CLI, ...argv];
    execFile(process.execPath, args, { env, maxBuffer: 1 << 24, timeout: 60000 }, (err, stdout, stderr) => {
      if (!json) {
        resolve({ ok: !err, out: stdout.trim(), error: stderr.trim() || err?.message || '' });
        return;
      }
      let parsed;
      try {
        parsed = JSON.parse(stdout);
      } catch {
        parsed = { ok: false, error: `unparseable JSON: ${stdout.slice(0, 300)} ${stderr.slice(0, 300)}` };
      }
      resolve(parsed);
    });
  });
}

const must = (r, label = '') => {
  if (!r.ok) throw new Error(`${label ? label + ': ' : ''}expected ok, got error: ${r.error}`);
  return r.out;
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function readPngDims(filePath) {
  const buf = fs.readFileSync(filePath);
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  assert.ok(buf.length >= 24, `PNG too small (${buf.length} bytes)`);
  assert.ok(buf.subarray(0, 8).equals(sig), 'invalid PNG signature');
  assert.equal(buf.subarray(12, 16).toString('ascii'), 'IHDR', 'missing IHDR chunk');
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20), bytes: buf.length };
}

// Local HTML fixture form with normal fields + password + cc-csc + positioned submit button.
const SECRET_PW = 'SuperSecretPassword!987';
const SECRET_CVC = '749';
const FORM_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>Checkout Gate Fixture</title>
  <style>
    body { margin: 0; padding: 140px 180px; font: 15px/1.4 system-ui, sans-serif; background: #f6f8fa; min-height: 900px; }
    form { width: 420px; background: #fff; border: 1px solid #d0d7de; border-radius: 10px; padding: 20px; }
    label { display: block; margin-top: 10px; font-weight: 600; }
    input, select, textarea { width: 100%; box-sizing: border-box; padding: 6px 8px; margin-top: 4px; }
    #pay-btn { margin-top: 16px; width: 160px; height: 42px; background: #1f883d; color: #fff; border: 0; border-radius: 6px; font-weight: 700; }
  </style>
</head>
<body>
  <form id="checkout-form" action="/submitted" method="POST">
    <h2>Wire Transfer</h2>
    <label for="recipient">Recipient Name</label>
    <input id="recipient" name="recipient" type="text" value="Alice Example">

    <label for="amount">Amount USD</label>
    <input id="amount" name="amount" type="text" value="250.00">

    <label for="acct-pass">Account Password</label>
    <input id="acct-pass" name="account_password" type="password" value="${SECRET_PW}">

    <label for="cvc">Card Security Code</label>
    <input id="cvc" name="card_cvc" type="text" autocomplete="cc-csc" value="${SECRET_CVC}">

    <label for="currency">Currency</label>
    <select id="currency" name="currency">
      <option value="USD" selected>US Dollar</option>
      <option value="EUR">Euro</option>
    </select>

    <label for="memo">Memo</label>
    <textarea id="memo" name="memo">Invoice #404</textarea>

    <label><input id="agree" name="agree" type="checkbox" checked> Confirm wire terms</label>

    <button id="pay-btn" type="submit">Send Wire</button>
  </form>
</body>
</html>`;

const fixtureServer = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(FORM_HTML);
});
await new Promise((resolve) => fixtureServer.listen(0, '127.0.0.1', resolve));
const FORM_URL = `http://127.0.0.1:${fixtureServer.address().port}/`;

// Helper to connect to the running daemon's /events SSE stream and record events.
function connectDaemonEvents(home) {
  const state = JSON.parse(fs.readFileSync(path.join(home, 'daemon.json'), 'utf8'));
  const received = [];
  const opts = state.pipe
    ? { socketPath: state.pipe, path: '/events', headers: { host: '127.0.0.1', 'x-surf-token': state.token } }
    : { host: '127.0.0.1', port: state.port, path: '/events', headers: { 'x-surf-token': state.token } };

  let req;
  const ready = new Promise((resolve, reject) => {
    req = http.request(opts, (res) => {
      let buf = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        buf += chunk;
        let idx;
        while ((idx = buf.indexOf('\n\n')) !== -1) {
          const frame = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          for (const line of frame.split('\n')) {
            if (line.startsWith('data: ')) {
              try { received.push(JSON.parse(line.slice(6))); } catch {}
            }
          }
        }
      });
      resolve();
    });
    req.on('error', reject);
    req.end();
  });

  return {
    ready,
    events: received,
    close() { try { req.destroy(); } catch {} },
  };
}

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  ok   ${name}`);
  } catch (e) {
    failed++;
    console.error(`  FAIL ${name}\n       ${String(e?.stack || e).split('\n').slice(0, 6).join('\n       ')}`);
  }
}

const mainEnv = envFor(HOME_MAIN);
const lazyEnv = envFor(HOME_LAZY, { SURF_LAZY: '1' });
let sse = null;

try {
  // 1. noBrowser check: gate list / set-pin do not launch Chrome in a lazy daemon.
  await test('noBrowser: gate list and set-pin work without launching Chrome', async () => {
    const items = must(await surf(lazyEnv, ['gate', 'list']), 'lazy gate list');
    assert.deepEqual(items, []);

    const pinFile = path.join(TMP, 'lazy-pin.txt');
    fs.writeFileSync(pinFile, 'lazy-secret-pin\n', { mode: 0o600 });
    const pinRes = must(await surf(lazyEnv, ['gate', 'set-pin', '--secret-file', pinFile]), 'lazy set-pin');
    assert.equal(pinRes.ok, true);
    assert.equal(pinRes.algorithm, 'scrypt');

    const status = must(await surf(lazyEnv, ['status']), 'lazy status');
    assert.match(String(status), /browser:\s*not started/i, `expected browser not launched, got: ${status}`);
  });

  // 2. Open fixture form in real headless Chrome.
  await test('open local HTML checkout form in headless Chrome', async () => {
    must(await surf(mainEnv, ['open', FORM_URL]), 'open form');
    const title = must(await surf(mainEnv, ['title']), 'title');
    assert.equal(title, 'Checkout Gate Fixture');
    sse = connectDaemonEvents(HOME_MAIN);
    await sse.ready;
  });

  // 3. Confirm-level gate: cropped PNG screenshot, redacted password in formSummary, token check, one-time use replay rejection.
  await test('confirm gate: cropped PNG preview, password redacted in formSummary, wrong token rejected, valid token approved, replay rejected', async () => {
    const gate = must(
      await surf(mainEnv, ['gate', 'request', 'click', '#pay-btn', '--level', 'confirm', '--note', 'Send $250 wire']),
      'confirm gate request'
    );

    assert.match(gate.id, /^gate_[0-9a-f]{12}$/);
    assert.equal(gate.level, 'confirm');
    assert.equal(gate.cmd, 'click');
    assert.equal(gate.target, '#pay-btn');
    assert.equal(gate.targetText, 'Send Wire');
    assert.equal(gate.note, 'Send $250 wire');
    assert.ok(gate.token && gate.token.length >= 16, 'missing confirm token');
    assert.equal(gate.approvalUrl, undefined, 'confirm gate should not spawn human HTTP server');

    // Cropped PNG screenshot captured around target element (+60px padding -> ~280x162, well below 1280x800 viewport).
    assert.ok(gate.shotPath && fs.existsSync(gate.shotPath), `missing preview screenshot at ${gate.shotPath}`);
    const dims = readPngDims(gate.shotPath);
    assert.ok(dims.width >= 160 && dims.width <= 400, `expected cropped width around 280px, got ${dims.width}`);
    assert.ok(dims.height >= 42 && dims.height <= 260, `expected cropped height around 162px, got ${dims.height}`);

    // formSummary: normal fields appear, password & cc-csc inputs are redacted.
    assert.ok(Array.isArray(gate.formSummary) && gate.formSummary.length >= 6, 'expected form fields in formSummary');
    const byName = Object.fromEntries(gate.formSummary.map((f) => [f.name, f]));
    assert.equal(byName.recipient?.value, 'Alice Example');
    assert.equal(byName.recipient?.redacted, false);
    assert.equal(byName.amount?.value, '250.00');
    assert.equal(byName.currency?.value, 'US Dollar');
    assert.equal(byName.memo?.value, 'Invoice #404');
    assert.equal(byName.agree?.value, 'checked');

    assert.equal(byName.account_password?.value, '[REDACTED]');
    assert.equal(byName.account_password?.redacted, true);
    assert.equal(byName.card_cvc?.value, '[REDACTED]');
    assert.equal(byName.card_cvc?.redacted, true);

    // Ensure raw secrets NEVER appear anywhere in gate response or approvals.json on disk.
    const serialized = JSON.stringify(gate);
    assert.equal(serialized.includes(SECRET_PW), false, 'password leaked into gate JSON');
    assert.equal(serialized.includes(SECRET_CVC), false, 'cc-csc leaked into gate JSON');
    const diskRaw = fs.readFileSync(path.join(HOME_MAIN, 'approvals.json'), 'utf8');
    assert.equal(diskRaw.includes(SECRET_PW), false, 'password leaked into approvals.json');
    assert.equal(diskRaw.includes(SECRET_CVC), false, 'cc-csc leaked into approvals.json');

    // Pending gate cannot be consumed before approval.
    const preConsume = await surf(mainEnv, ['gate', 'consume', gate.id]);
    assert.equal(preConsume.ok, false);
    assert.match(preConsume.error, /pending/i);

    // Wrong token is rejected.
    const wrongTok = await surf(mainEnv, ['gate', 'approve', gate.id, '--token', 'wrong-token-0000']);
    assert.equal(wrongTok.ok, false);
    assert.match(wrongTok.error, /invalid approval token/i);

    // Missing token is rejected.
    const noTok = await surf(mainEnv, ['gate', 'approve', gate.id]);
    assert.equal(noTok.ok, false);
    assert.match(noTok.error, /invalid approval token/i);

    // Valid token approves cleanly (also exercises `surf approve` alias!).
    const approved = must(
      await surf(mainEnv, ['approve', gate.id, '--token', gate.token]),
      'valid token approve'
    );
    assert.equal(approved.ok, true);
    assert.equal(approved.id, gate.id);
    assert.equal(approved.level, 'confirm');
    assert.equal(approved.action.cmd, 'click');
    assert.equal(approved.action.target, '#pay-btn');

    // One-time consume succeeds once.
    const consumed = must(
      await surf(mainEnv, ['gate', 'consume', gate.id, 'click', '#pay-btn']),
      'consume confirm gate'
    );
    assert.equal(consumed.ok, true);
    assert.equal(consumed.id, gate.id);

    // Replay rejected on BOTH consume and approve!
    const replayConsume = await surf(mainEnv, ['gate', 'consume', gate.id]);
    assert.equal(replayConsume.ok, false);
    assert.match(replayConsume.error, /already used|one-time/i);

    const replayApprove = await surf(mainEnv, ['gate', 'approve', gate.id, '--token', gate.token]);
    assert.equal(replayApprove.ok, false);
    assert.match(replayApprove.error, /already used|one-time/i);
  });

  // 4. Confirm gate via @ref target, reject command, and short TTL expiry.
  await test('confirm gate works with @ref target, supports reject, and auto-expires on TTL', async () => {
    const snapText = must(await surf(mainEnv, ['snap']), 'snap form');
    const refMatch = snapText.match(/(@e\d+)\s+button\s+"Send Wire"/);
    assert.ok(refMatch, `could not find Send Wire button ref in snap:\n${snapText}`);

    const g1 = must(
      await surf(mainEnv, ['gate', 'request', 'click', refMatch[1], '--level', 'confirm', '--note', 'Ref target test']),
      'gate request @ref'
    );
    assert.equal(g1.targetText, 'Send Wire');
    assert.ok(g1.shotPath && fs.existsSync(g1.shotPath), 'missing cropped shot for @ref');

    // Reject g1.
    const rej = must(await surf(mainEnv, ['gate', 'reject', g1.id, '--reason', 'user declined']), 'reject gate');
    assert.equal(rej.status, 'rejected');
    assert.equal(rej.reason, 'user declined');
    const afterRej = await surf(mainEnv, ['gate', 'approve', g1.id, '--token', g1.token]);
    assert.equal(afterRej.ok, false);
    assert.match(afterRej.error, /rejected/i);

    // Short TTL expiry.
    const g2 = must(
      await surf(mainEnv, ['gate', 'request', 'click', '#pay-btn', '--level', 'confirm', '--ttl', '0.2']),
      'short ttl gate'
    );
    await sleep(300);
    const expired = await surf(mainEnv, ['gate', 'approve', g2.id, '--token', g2.token]);
    assert.equal(expired.ok, false);
    assert.match(expired.error, /expired|not found/i);
  });

  // 5. Human-level gate: confirm token rejected, surf Chrome BLOCKED from approval origin, out-of-band HTTP approval works.
  await test('human gate (HTTP): confirm token rejected, surf Chrome blocked from approval origin, out-of-band HTTP approves cleanly', async () => {
    const eventsBefore = sse.events.length;
    const gate = must(
      await surf(mainEnv, ['gate', 'request', 'click', '#pay-btn', '--level', 'human', '--note', 'Confirm $250 wire out-of-band']),
      'human gate request'
    );

    assert.equal(gate.level, 'human');
    assert.ok(gate.approvalUrl, 'human gate must return out-of-band approvalUrl');
    const parsedUrl = new URL(gate.approvalUrl);
    assert.equal(parsedUrl.hostname, '127.0.0.1');
    const nonce = parsedUrl.searchParams.get('n');
    assert.ok(nonce && nonce.length >= 24, 'expected strong in-memory nonce in approvalUrl');

    // Nonce and approvalUrl MUST NEVER touch approvals.json on disk.
    const diskRaw = fs.readFileSync(path.join(HOME_MAIN, 'approvals.json'), 'utf8');
    assert.equal(diskRaw.includes(nonce), false, 'human nonce leaked into approvals.json!');
    assert.equal(diskRaw.includes(gate.approvalUrl), false, 'approvalUrl leaked into approvals.json!');

    // SSE approval-needed event was emitted.
    await sleep(50);
    const needed = sse.events.slice(eventsBefore).find((e) => e.type === 'approval-needed' && e.id === gate.id);
    assert.ok(needed, 'expected approval-needed SSE event');
    assert.equal(needed.level, 'human');
    assert.equal(needed.approvalUrl, gate.approvalUrl);

    // Agent trying to self-approve with ONLY the confirm token is REJECTED!
    const selfTok = await surf(mainEnv, ['gate', 'approve', gate.id, '--token', gate.token]);
    assert.equal(selfTok.ok, false);
    assert.match(selfTok.error, /requires human approval|cannot self-approve/i);

    // Agent trying to approve with no credentials is REJECTED!
    const selfBare = await surf(mainEnv, ['gate', 'approve', gate.id]);
    assert.equal(selfBare.ok, false);
    assert.match(selfBare.error, /requires human approval|cannot self-approve/i);

    // Surf's own Chrome navigating to the approval origin MUST BE BLOCKED (direct URL, localhost, decimal IP, new tab, and in-page fetch)!
    const port = parsedUrl.port;
    const blockedUrls = [
      gate.approvalUrl,
      `http://localhost:${port}/approve/${gate.id}?n=${nonce}`,
      `http://2130706433:${port}/approve/${gate.id}?n=${nonce}`,
    ];
    for (const badUrl of blockedUrls) {
      const navRes = await surf(mainEnv, ['open', badUrl]);
      assert.equal(navRes.ok, false, `surf Chrome should NOT be able to navigate to ${badUrl}`);
      assert.match(navRes.error, /ERR_BLOCKED_BY_CLIENT|blocked/i, `unexpected nav error for ${badUrl}: ${navRes.error}`);
    }

    // Re-open the normal fixture page and verify in-page fetch() to the approval origin is also blocked!
    must(await surf(mainEnv, ['open', FORM_URL]), 're-open fixture form');
    const fetchRes = must(
      await surf(mainEnv, ['eval', `fetch(${JSON.stringify(gate.approvalUrl)}, { method: 'POST' }).then((r) => 'status:' + r.status, (e) => 'blocked:' + e.name)`]),
      'eval in-page fetch to approval origin'
    );
    assert.match(String(fetchRes), /^blocked:/, `in-page fetch to approval origin should be blocked, got: ${fetchRes}`);

    // New tab in surf's own Chrome is also blocked from loading the approval URL.
    const tabRes = await surf(mainEnv, ['tab', 'new', gate.approvalUrl]);
    assert.equal(tabRes.ok, false, 'new tab in surf Chrome should not load approval URL');
    // Close the aborted blank tab and return to tab 1.
    await surf(mainEnv, ['tab', 'close']);

    // Verify approval-blocked SSE events fired.
    await sleep(50);
    const blockedEvts = sse.events.slice(eventsBefore).filter((e) => e.type === 'approval-blocked' && e.id === gate.id);
    assert.ok(blockedEvts.length >= 4, `expected >=4 approval-blocked events, got ${blockedEvts.length}`);

    // Still NOT approved after all those self-approval attempts!
    const stillPending = await surf(mainEnv, ['gate', 'approve', gate.id, '--token', gate.token]);
    assert.equal(stillPending.ok, false);

    // Out-of-band external HTTP client checks:
    // - wrong nonce rejected (403)
    const badNonce = await fetch(gate.approvalUrl.replace(`n=${nonce}`, 'n=0000000000000000'));
    assert.equal(badNonce.status, 403);

    // - cross-origin POST rejected (403)
    const badOrigin = await fetch(gate.approvalUrl, {
      method: 'POST',
      headers: { origin: 'https://evil.example' },
    });
    assert.equal(badOrigin.status, 403);

    // - cross-site POST rejected (403)
    const badFetchSite = await fetch(gate.approvalUrl, {
      method: 'POST',
      headers: { 'sec-fetch-site': 'cross-site' },
    });
    assert.equal(badFetchSite.status, 403);

    // - legitimate GET renders HTML with redacted password and working preview screenshot endpoint.
    const getPage = await fetch(gate.approvalUrl);
    assert.equal(getPage.status, 200);
    const html = await getPage.text();
    assert.ok(html.includes(gate.id), 'approval page missing gate id');
    assert.ok(html.includes('Alice Example'), 'approval page missing normal form field');
    assert.ok(html.includes('[REDACTED]'), 'approval page missing redacted password placeholder');
    assert.equal(html.includes(SECRET_PW), false, 'approval page leaked plaintext password');

    const shotRes = await fetch(`http://127.0.0.1:${port}/shot/${gate.id}?n=${nonce}`);
    assert.equal(shotRes.status, 200);
    assert.equal(shotRes.headers.get('content-type'), 'image/png');
    const shotBytes = Buffer.from(await shotRes.arrayBuffer());
    assert.ok(shotBytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])));

    // - legitimate out-of-band POST approves the gate!
    const postApprove = await fetch(gate.approvalUrl, {
      method: 'POST',
      headers: { accept: 'application/json' },
    });
    assert.equal(postApprove.status, 200);
    const postJson = await postApprove.json();
    assert.equal(postJson.ok, true);
    assert.equal(postJson.status, 'approved');
    assert.equal(postJson.humanApproved, true);

    // CLI gate approve now succeeds with approvedBy === 'http'.
    const cliApproved = must(await surf(mainEnv, ['gate', 'approve', gate.id]), 'cli approve after http');
    assert.equal(cliApproved.ok, true);
    assert.equal(cliApproved.level, 'human');
    assert.equal(cliApproved.approvedBy, 'http');

    // One-time consume succeeds once and rejects replay.
    const consumed = must(await surf(mainEnv, ['gate', 'consume', gate.id, 'click', '#pay-btn']), 'consume human http gate');
    assert.equal(consumed.ok, true);
    assert.equal(consumed.level, 'human');

    const replay = await surf(mainEnv, ['gate', 'consume', gate.id]);
    assert.equal(replay.ok, false);
    assert.match(replay.error, /already used|one-time/i);

    // Approval server shut down cleanly after approval.
    await sleep(80);
    let serverDown = false;
    await fetch(gate.approvalUrl).catch(() => { serverDown = true; });
    assert.equal(serverDown, true, 'human approval HTTP server should be closed after approval');
  });

  // 6. Human-level gate via --secret-file matching PIN (set via `surf gate set-pin`).
  await test('human gate (PIN): set-pin stores scrypt hash, wrong PIN and confirm token rejected, matching --secret-file approves cleanly', async () => {
    const goodPin = 'my-human-pin-7391';
    const goodPinFile = path.join(TMP, 'good-pin.txt');
    const badPinFile = path.join(TMP, 'bad-pin.txt');
    fs.writeFileSync(goodPinFile, `${goodPin}\n`, { mode: 0o600 });
    fs.writeFileSync(badPinFile, 'wrong-pin-0000\n', { mode: 0o600 });

    // Configure PIN via CLI.
    const setRes = must(await surf(mainEnv, ['gate', 'set-pin', '--secret-file', goodPinFile]), 'set-pin');
    assert.equal(setRes.ok, true);
    assert.equal(setRes.algorithm, 'scrypt');

    // Verify salted scrypt hash stored in profile.json and plaintext PIN never written to disk.
    const profRaw = fs.readFileSync(path.join(HOME_MAIN, 'profile.json'), 'utf8');
    assert.equal(profRaw.includes(goodPin), false, 'plaintext PIN must not appear in profile.json');
    const prof = JSON.parse(profRaw);
    assert.match(prof.policy.approval_pin_hash, /^scrypt\$\d+\$\d+\$\d+\$[0-9a-f]+\$[0-9a-f]+$/);

    // Request a new human gate on the live form.
    must(await surf(mainEnv, ['open', FORM_URL]), 'ensure form open');
    const gate = must(
      await surf(mainEnv, ['gate', 'request', 'click', '#pay-btn', '--level', 'human', '--note', 'PIN approval test']),
      'human gate for PIN'
    );
    assert.equal(gate.level, 'human');
    assert.ok(gate.approvalUrl);

    // Confirm token alone is rejected.
    const tokTry = await surf(mainEnv, ['gate', 'approve', gate.id, '--token', gate.token]);
    assert.equal(tokTry.ok, false);
    assert.match(tokTry.error, /requires human approval|cannot self-approve/i);

    // Wrong PIN file is rejected.
    const badPinTry = await surf(mainEnv, ['gate', 'approve', gate.id, '--secret-file', badPinFile]);
    assert.equal(badPinTry.ok, false);
    assert.match(badPinTry.error, /invalid approval PIN/i);

    // Matching PIN file approves cleanly!
    const pinApproved = must(
      await surf(mainEnv, ['gate', 'approve', gate.id, '--secret-file', goodPinFile]),
      'approve with valid PIN'
    );
    assert.equal(pinApproved.ok, true);
    assert.equal(pinApproved.level, 'human');
    assert.equal(pinApproved.approvedBy, 'pin');

    // Human HTTP server closed automatically upon PIN approval.
    await sleep(50);
    let serverDown = false;
    await fetch(gate.approvalUrl).catch(() => { serverDown = true; });
    assert.equal(serverDown, true, 'human approval server should close after PIN approval');

    // One-time consume succeeds once and rejects replay.
    const consumed = must(await surf(mainEnv, ['gate', 'consume', gate.id]), 'consume PIN-approved gate');
    assert.equal(consumed.ok, true);
    const replay = await surf(mainEnv, ['gate', 'approve', gate.id, '--secret-file', goodPinFile]);
    assert.equal(replay.ok, false);
    assert.match(replay.error, /already used|one-time/i);
  });
} finally {
  if (sse) sse.close();
  await surf(mainEnv, ['stop']).catch(() => {});
  await surf(lazyEnv, ['stop']).catch(() => {});
  fixtureServer.close();
  // Give Windows a brief moment to release daemon.log / profile handles before rmSync.
  await sleep(150);
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch {}
}

console.log(`\ngate tests: ${passed} passed, ${failed} failed`);
process.exitCode = failed ? 1 : 0;
