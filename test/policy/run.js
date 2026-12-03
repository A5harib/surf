// Policy, scoped tokens, domain guard, profile metadata, .surf project walk,
// Named Pipe/UDS + PID fast path + /health handshake, and bin/surf.js arg tests.
// Uses temp directories only; never touches repo home/.
// Run: node test/policy/run.js
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  loadProfileConfig,
  saveProfileConfig,
  loadPolicy,
  checkPolicy,
  installDomainGuard,
  mintToken,
  hashToken,
  clearPolicyCache,
} from '../../src/policy.js';
import {
  profileName,
  findProjectProfile,
  pipePath,
  pidAlive,
  healthy,
  send,
} from '../../src/client.js';
import { SPEC_HASH, RESERVED_NAMES } from '../../src/spec.js';
import { findCmdIndex, localArgv, resolveEvalInput } from '../../bin/surf.js';
import { reserved, parseProfileArgs } from '../../src/profiles.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const PROFILES_BIN = path.join(ROOT, 'src', 'profiles.js');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'surf-policy-test-'));
let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    console.log(`ok   ${name}`);
    passed++;
  } catch (e) {
    console.error(`FAIL ${name}: ${e.stack || e.message}`);
    failed++;
  }
}

function mkProfile(name) {
  const dir = path.join(tmpRoot, 'profiles', name);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

try {
  // 1. Default policy (no profile.json) allows everything for zero breakage.
  await test('default policy without profile.json allows all commands', () => {
    const home = mkProfile('open-default');
    assert.deepEqual(loadProfileConfig(home), {});
    assert.deepEqual(loadPolicy(home), {});
    assert.deepEqual(checkPolicy({ home, cmd: 'snap' }), { ok: true, requireGate: null });
    assert.deepEqual(checkPolicy({ home, cmd: 'click', args: ['@e1'] }), { ok: true, requireGate: null });
    assert.deepEqual(checkPolicy({ home, cmd: 'eval', args: ['1+1'] }), { ok: true, requireGate: null });
    assert.deepEqual(checkPolicy({ home, cmd: 'upload', args: ['#f', '/any/file.txt'] }), { ok: true, requireGate: null });
  });

  // 2. Capability allow/deny: read-only blocks click/eval/submit/upload.
  await test('read-only capability allows read/aliases and blocks click/eval/press/upload', () => {
    const home = mkProfile('readonly');
    saveProfileConfig(home, {
      owner: 'alice',
      policy: { capabilities: ['read'] },
    });
    assert.equal(checkPolicy({ home, cmd: 'snap' }).ok, true);
    assert.equal(checkPolicy({ home, cmd: 'snapshot' }).ok, true);
    assert.equal(checkPolicy({ home, cmd: 'open', args: ['https://example.com'] }).ok, true);
    assert.equal(checkPolicy({ home, cmd: 'text' }).ok, true);

    assert.throws(() => checkPolicy({ home, cmd: 'click', args: ['@e1'] }), /policy refused:.*capability "act"/);
    assert.throws(() => checkPolicy({ home, cmd: 'dblclick', args: ['@e1'] }), /policy refused:.*capability "act"/);
    assert.throws(() => checkPolicy({ home, cmd: 'press', args: ['Enter'] }), /policy refused:.*capability "submit"/);
    assert.throws(() => checkPolicy({ home, cmd: 'eval', args: ['document.title'] }), /policy refused:.*capability "eval"/);
    assert.throws(() => checkPolicy({ home, cmd: 'js', args: ['1+1'] }), /policy refused:.*capability "eval"/);
    assert.throws(() => checkPolicy({ home, cmd: 'upload', args: ['#f', 'a.png'] }), /policy refused:.*capability "upload"/);
  });

  // 3. eval superset semantics + deny_domains still enforced.
  await test('eval capability implies page-origin caps, excludes upload/admin, respects deny_domains', () => {
    const home = mkProfile('eval-superset');
    saveProfileConfig(home, {
      policy: {
        capabilities: ['eval'],
        deny_domains: ['bank.example.com'],
      },
    });
    assert.equal(checkPolicy({ home, cmd: 'eval', args: ['1+1'], currentUrl: 'https://example.com' }).ok, true);
    assert.equal(checkPolicy({ home, cmd: 'js', args: ['1+1'] }).ok, true);
    assert.equal(checkPolicy({ home, cmd: 'snap' }).ok, true);
    assert.equal(checkPolicy({ home, cmd: 'click', args: ['@e1'] }).ok, true);
    assert.equal(checkPolicy({ home, cmd: 'press', args: ['Enter'] }).ok, true);
    assert.equal(checkPolicy({ home, cmd: 'cookies' }).ok, true);
    assert.equal(checkPolicy({ home, cmd: 'network' }).ok, true);

    assert.throws(() => checkPolicy({ home, cmd: 'upload', args: ['#f', 'a.txt'] }), /policy refused:/);
    assert.throws(() => checkPolicy({ home, cmd: 'stop' }), /policy refused:/);
    assert.throws(() => checkPolicy({ home, cmd: 'open', args: ['https://bank.example.com'] }), /policy refused:.*domain/);
    assert.throws(() => checkPolicy({ home, cmd: 'eval', args: ['document.cookie'], currentUrl: 'https://bank.example.com/acct' }), /policy refused:.*domain/);

    // Explicit non-eval page caps still block eval/js.
    const home2 = mkProfile('no-eval');
    saveProfileConfig(home2, { policy: { capabilities: ['read', 'act', 'submit', 'cookies', 'net'] } });
    assert.equal(checkPolicy({ home: home2, cmd: 'click', args: ['@e1'] }).ok, true);
    assert.throws(() => checkPolicy({ home: home2, cmd: 'eval', args: ['1+1'] }), /policy refused:.*capability "eval"/);
    assert.throws(() => checkPolicy({ home: home2, cmd: 'js', args: ['1+1'] }), /policy refused:.*capability "eval"/);
  });

  // 4. confirm_before returns requireGate.
  await test('confirm_before returns requireGate on matching capability or command', () => {
    const home = mkProfile('confirm');
    saveProfileConfig(home, { policy: { confirm_before: ['submit'] } });
    const r1 = checkPolicy({ home, cmd: 'press', args: ['Enter'] });
    assert.equal(r1.ok, true);
    assert.ok(r1.requireGate);
    assert.equal(r1.requireGate.capability, 'submit');

    const r2 = checkPolicy({ home, cmd: 'snap' });
    assert.equal(r2.ok, true);
    assert.equal(r2.requireGate, null);
  });

  // 5. Scoped token minting, verification, agent & domain scoping, wrong/missing token rejection.
  await test('scoped token minting stores only SHA-256 hash and enforces scope', () => {
    const home = mkProfile('tokens');
    saveProfileConfig(home, {
      policy: {
        require_token: true,
        deny_domains: ['secret.example.com'],
      },
    });
    const tok = mintToken(home, {
      label: 'readonly-bot',
      agents: ['audit'],
      capabilities: ['read'],
      allowDomains: ['example.com'],
    });
    assert.match(tok, /^surf_tok_[0-9a-f]{48}$/);

    // Plaintext token MUST NOT appear on disk; SHA-256 hash MUST appear.
    const raw = fs.readFileSync(path.join(home, 'profile.json'), 'utf8');
    assert.equal(raw.includes(tok), false, 'plaintext token must not be written to profile.json');
    assert.equal(raw.includes(hashToken(tok)), true, 'SHA-256 hash must be stored in profile.json');

    // Valid token + matching agent + read + allowed domain -> allowed.
    assert.equal(checkPolicy({ home, agent: 'audit', cmd: 'open', args: ['https://docs.example.com'], capToken: tok }).ok, true);
    assert.equal(checkPolicy({ home, agent: 'audit', cmd: 'snap', capToken: tok }).ok, true);

    // Wrong agent -> refused.
    assert.throws(() => checkPolicy({ home, agent: 'rogue', cmd: 'snap', capToken: tok }), /policy refused:.*agent/);
    assert.throws(() => checkPolicy({ home, agent: '', cmd: 'snap', capToken: tok }), /policy refused:.*agent/);

    // Capability outside token scope -> refused.
    assert.throws(() => checkPolicy({ home, agent: 'audit', cmd: 'click', args: ['@e1'], capToken: tok }), /policy refused:.*capability "act"/);
    assert.throws(() => checkPolicy({ home, agent: 'audit', cmd: 'eval', args: ['1'], capToken: tok }), /policy refused:.*capability "eval"/);

    // Domain outside token allow_domains -> refused.
    assert.throws(() => checkPolicy({ home, agent: 'audit', cmd: 'open', args: ['https://other.org'], capToken: tok }), /policy refused:.*domain/);

    // Profile deny_domains still beats token allow_domains (secret.example.com is a subdomain of example.com!).
    assert.throws(() => checkPolicy({ home, agent: 'audit', cmd: 'open', args: ['https://secret.example.com'], capToken: tok }), /policy refused:.*domain/);

    // Wrong token -> refused.
    assert.throws(() => checkPolicy({ home, agent: 'audit', cmd: 'snap', capToken: 'surf_tok_wrong' }), /policy refused: missing or invalid scoped token/);

    // Missing token when require_token is true -> refused.
    assert.throws(() => checkPolicy({ home, agent: 'audit', cmd: 'snap' }), /policy refused: missing or invalid scoped token/);
  });

  // 6. upload_dirs allowlist blocks traversal, home paths, and prefix collisions.
  await test('upload_dirs allows permitted dir and blocks traversal/sibling/ssh paths', () => {
    const home = mkProfile('uploads');
    const allowedDir = path.join(tmpRoot, 'uploads-ok');
    const nestedDir = path.join(allowedDir, 'sub');
    const siblingDir = path.join(tmpRoot, 'uploads-ok-evil');
    fs.mkdirSync(nestedDir, { recursive: true });
    fs.mkdirSync(siblingDir, { recursive: true });

    const okFile = path.join(nestedDir, 'photo.png');
    const siblingFile = path.join(siblingDir, 'leak.txt');
    fs.writeFileSync(okFile, 'ok');
    fs.writeFileSync(siblingFile, 'secret');

    saveProfileConfig(home, {
      policy: { upload_dirs: [allowedDir] },
    });

    // Allowed file inside nested dir.
    assert.equal(checkPolicy({ home, cmd: 'upload', args: ['input[type=file]', okFile] }).ok, true);

    // Path traversal out of allowedDir.
    const traversal = path.join(allowedDir, '..', '..', '.ssh', 'id_rsa');
    assert.throws(() => checkPolicy({ home, cmd: 'upload', args: ['#f', traversal] }), /policy refused: upload path not allowed/);

    // Tilde path ~/.ssh/id_rsa.
    assert.throws(() => checkPolicy({ home, cmd: 'upload', args: ['#f', '~/.ssh/id_rsa'] }), /policy refused: upload path not allowed/);

    // Prefix collision directory (uploads-ok-evil vs uploads-ok).
    assert.throws(() => checkPolicy({ home, cmd: 'upload', args: ['#f', siblingFile] }), /policy refused: upload path not allowed/);

    // Multi-file upload where second file is disallowed.
    assert.throws(() => checkPolicy({ home, cmd: 'upload', args: ['#f', okFile, '../.ssh/id_rsa'] }), /policy refused: upload path not allowed/);
  });

  // 7. Domain allow/deny on open/goto/fetch/request AND top-level redirect via installDomainGuard.
  await test('domain allow/deny enforced on open/goto/fetch and installDomainGuard top-level redirects', async () => {
    const home = mkProfile('domains');
    saveProfileConfig(home, {
      policy: {
        allow_domains: ['example.com'],
        deny_domains: ['bank.example.com'],
      },
    });

    // Direct command checks.
    assert.equal(checkPolicy({ home, cmd: 'open', args: ['example.com'] }).ok, true);
    assert.equal(checkPolicy({ home, cmd: 'goto', args: ['https://app.example.com/home'] }).ok, true);
    assert.equal(checkPolicy({ home, cmd: 'fetch', args: ['https://api.example.com/v1'] }).ok, true);
    assert.equal(checkPolicy({ home, cmd: 'request', args: ['POST', 'https://api.example.com/v1'] }).ok, true);

    assert.throws(() => checkPolicy({ home, cmd: 'open', args: ['https://bank.example.com'] }), /policy refused:.*domain/);
    assert.throws(() => checkPolicy({ home, cmd: 'goto', args: ['https://login.bank.example.com'] }), /policy refused:.*domain/);
    assert.throws(() => checkPolicy({ home, cmd: 'fetch', args: ['https://evil.org/exfil'] }), /policy refused:.*domain/);
    assert.throws(() => checkPolicy({ home, cmd: 'open', args: ['https://notexample.com'] }), /policy refused:.*domain/);

    // installDomainGuard with mock Playwright BrowserContext.
    let handler = null;
    const mockCtx = {
      async route(pattern, fn) {
        assert.equal(pattern, '**/*');
        handler = fn;
      },
    };
    const installed = await installDomainGuard(mockCtx, home);
    assert.equal(installed, true);
    assert.equal(typeof handler, 'function');
    // Second call on same context is idempotent.
    assert.equal(await installDomainGuard(mockCtx, home), false);

    async function simRoute({ url, nav = true, type = 'document', subframe = false }) {
      let action = null;
      await handler({
        request: () => ({
          url: () => url,
          isNavigationRequest: () => nav,
          resourceType: () => type,
          frame: () => ({ parentFrame: () => (subframe ? {} : null) }),
        }),
        continue: async () => { action = 'continue'; },
        abort: async (reason) => { action = `abort:${reason}`; },
      });
      return action;
    }

    // Allowed top-level doc.
    assert.equal(await simRoute({ url: 'https://example.com/page' }), 'continue');
    // Redirect to denied subdomain.
    assert.equal(await simRoute({ url: 'https://bank.example.com/transfer' }), 'abort:blockedbyclient');
    // Redirect outside allow_domains.
    assert.equal(await simRoute({ url: 'https://phish.evil.com/' }), 'abort:blockedbyclient');
    // Non-navigation subresource (e.g. CDN image) is NOT blocked by top-level doc guard.
    assert.equal(await simRoute({ url: 'https://cdn.other.org/logo.png', nav: false, type: 'image' }), 'continue');
    // about:blank is allowed.
    assert.equal(await simRoute({ url: 'about:blank' }), 'continue');

    // Live update to profile.json immediately applies through mtime cache!
    saveProfileConfig(home, {
      policy: { allow_domains: ['example.com', 'partner.org'], deny_domains: [] },
    });
    assert.equal(await simRoute({ url: 'https://partner.org/ok' }), 'continue');
  });

  // 8. Per-project `.surf` upward walk in src/client.js.
  await test('.surf upward project-default walk respects comments and precedence', () => {
    const proj = path.join(tmpRoot, 'proj');
    const nested = path.join(proj, 'apps', 'web', 'src');
    fs.mkdirSync(nested, { recursive: true });
    fs.writeFileSync(path.join(proj, '.surf'), '# Project default profile\n\n  profile = hilcrest  # inline comment\n');

    // Directory named `.surf` in a deeper folder must be ignored (not throw EISDIR).
    fs.mkdirSync(path.join(proj, 'apps', 'web', '.surf'), { recursive: true });

    const prevProf = process.env.SURF_PROFILE;
    const prevSess = process.env.SURF_SESSION;
    delete process.env.SURF_PROFILE;
    delete process.env.SURF_SESSION;
    try {
      assert.equal(findProjectProfile(nested), 'hilcrest');
      assert.equal(profileName(undefined, nested), 'hilcrest');
      // Explicit --profile wins over .surf.
      assert.equal(profileName('override', nested), 'override');
      // SURF_PROFILE wins over .surf.
      process.env.SURF_PROFILE = 'from-env';
      assert.equal(profileName(undefined, nested), 'from-env');
    } finally {
      if (prevProf !== undefined) process.env.SURF_PROFILE = prevProf; else delete process.env.SURF_PROFILE;
      if (prevSess !== undefined) process.env.SURF_SESSION = prevSess; else delete process.env.SURF_SESSION;
    }
  });

  // 9. bin/surf.js local command indexing bug fix + eval stdin / --file support.
  await test('bin/surf.js fixes surf --profile mcp mcp and supports eval - and eval --file', () => {
    assert.equal(findCmdIndex(['--profile', 'mcp', 'mcp']), 2);
    assert.deepEqual(localArgv('mcp', ['--profile', 'mcp', 'mcp']), []);
    assert.deepEqual(localArgv('mcp', ['--profile', 'mcp', 'mcp', '--verbose']), ['--verbose']);
    assert.deepEqual(localArgv('profile', ['--profile', 'profile', 'profile', 'list']), ['list']);
    assert.deepEqual(localArgv('profile', ['--profile=profile', 'profile', 'info', 'work']), ['info', 'work']);
    assert.deepEqual(localArgv('do', ['--profile', 'do', 'do', 'click login', '--agent', 'claude']), ['do', 'click login', '--agent', 'claude']);

    // eval --file <path> (space-separated) and --file=<path>
    const jsFile = path.join(tmpRoot, 'snippet.js');
    fs.writeFileSync(jsFile, 'document.querySelectorAll("a").length');

    const f1 = { file: true };
    assert.deepEqual(resolveEvalInput('eval', [jsFile], f1), ['document.querySelectorAll("a").length']);
    assert.equal(f1.file, undefined);

    const f2 = { file: jsFile };
    assert.deepEqual(resolveEvalInput('js', [], f2), ['document.querySelectorAll("a").length']);
    assert.equal(f2.file, undefined);

    // eval - (stdin)
    assert.deepEqual(resolveEvalInput('eval', ['-'], {}, () => 'return 42;'), ['return 42;']);
    assert.deepEqual(resolveEvalInput('js', ['-'], {}, () => '2 + 2'), ['2 + 2']);
  });

  // 10. Named Pipe / UDS IPC, PID fast path, x-surf-cap-token forwarding, and /health spec_hash check.
  await test('client.js PID fast path, Named Pipe/UDS IPC, cap token header, and /health spec_hash stop', async () => {
    const home = mkProfile('ipc-test');
    const pipe = pipePath(home);
    if (process.platform === 'win32') {
      assert.match(pipe, /^\\\\\.\\pipe\\surf-[0-9a-f]{16}$/);
    } else {
      assert.equal(pipe, path.join(home, 'daemon.sock'));
    }

    // Dead PID returns false in <50ms (no 2s TCP hang).
    const t0 = Date.now();
    const dead = await healthy({ pid: 99999999, port: 1, token: 'tok' });
    const dt = Date.now() - t0;
    assert.equal(dead, false);
    assert.ok(dt < 200, `PID fast path should be instant, took ${dt}ms`);
    assert.equal(pidAlive(process.pid), true);

    // Spin up a mock daemon listening on the real Named Pipe / UDS!
    let healthPayload = JSON.stringify({ ok: true, version: '2.0.0', spec_hash: SPEC_HASH, idle: true });
    let seenCapToken = null;
    let stopCalled = false;

    const srv = http.createServer((req, res) => {
      if (req.headers['x-surf-token'] !== 'secret-tok') { res.writeHead(403); res.end(); return; }
      if (req.url === '/health') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(healthPayload);
        return;
      }
      if (req.url === '/run') {
        seenCapToken = req.headers['x-surf-cap-token'] || null;
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          if (body.cmds?.[0]?.cmd === 'stop') stopCalled = true;
          const out = JSON.stringify({ results: [{ ok: true, out: 'pong', ms: 1 }] });
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(out);
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise((r, j) => { srv.once('error', j); srv.listen(pipe, r); });
    const prevCap = process.env.SURF_CAP_TOKEN;
    try {
      const st = { pipe, token: 'secret-tok', pid: process.pid };

      // Matching spec_hash -> healthy.
      assert.equal(await healthy(st), true);

      // Legacy plain "ok" -> healthy.
      healthPayload = 'ok';
      assert.equal(await healthy(st), true);

      // send() over pipe forwards x-surf-cap-token.
      process.env.SURF_CAP_TOKEN = 'surf_tok_forwarded_123';
      const results = await send(st, [{ cmd: 'status', args: [], flags: {} }], 'audit');
      assert.equal(results[0].out, 'pong');
      assert.equal(seenCapToken, 'surf_tok_forwarded_123');

      // Mismatched spec_hash + busy (idle: false) -> stays healthy, does NOT stop.
      stopCalled = false;
      healthPayload = JSON.stringify({ ok: true, version: '2.0.0', spec_hash: '000000000000', idle: false });
      assert.equal(await healthy(st), true);
      assert.equal(stopCalled, false);

      // Mismatched spec_hash + idle: true -> sends stop and returns false!
      stopCalled = false;
      healthPayload = JSON.stringify({ ok: true, version: '2.0.0', spec_hash: '000000000000', idle: true });
      assert.equal(await healthy({ pipe, token: 'secret-tok' }), false);
      assert.equal(stopCalled, true);
    } finally {
      if (prevCap !== undefined) process.env.SURF_CAP_TOKEN = prevCap; else delete process.env.SURF_CAP_TOKEN;
      await new Promise((r) => srv.close(r));
      if (process.platform !== 'win32') try { fs.unlinkSync(pipe); } catch {}
    }
  });

  // 11. src/profiles.js uses RESERVED_NAMES + new/info/policy/token/list subcommands.
  await test('profiles.js uses RESERVED_NAMES and supports new/info/policy/token/list CLI', () => {
    const res = reserved();
    assert.equal(res, RESERVED_NAMES);
    assert.equal(res.has('open'), true);
    assert.equal(res.has('mcp'), true);
    assert.equal(res.has('snap'), true);

    const parsed = parseProfileArgs(['policy', 'work', '--allow-domains', 'a.com,b.com', '--require-token=on']);
    assert.deepEqual(parsed.args, ['policy', 'work']);
    assert.equal(parsed.flags['allow-domains'], 'a.com,b.com');
    assert.equal(parsed.flags['require-token'], 'on');

    const surfHome = path.join(tmpRoot, 'cli-home');
    const env = { ...process.env, SURF_HOME: surfHome, SURF_PROFILE: '', SURF_SESSION: '' };
    const runProf = (...args) => execFileSync(process.execPath, [PROFILES_BIN, ...args], { env, encoding: 'utf8' });

    const outNew = runProf('new', 'work', '--owner', 'alice', '--tags', 'ads,growth');
    assert.match(outNew, /created work/);

    const outList = runProf('list');
    assert.match(outList, /work.*owner=alice.*tags=ads,growth/);

    const uploadDir = path.join(tmpRoot, 'uploads-ok');
    const outPol = runProf(
      'policy', 'work',
      '--allow-domains', 'example.com,docs.example.com',
      '--deny-domains', 'bank.example.com',
      '--capabilities', 'read,act',
      '--upload-dirs', uploadDir,
      '--require-token', 'on',
    );
    assert.match(outPol, /updated policy for work/);
    assert.match(outPol, /allow_domains: example\.com, docs\.example\.com/);
    assert.match(outPol, /require_token: on/);

    const outTok = runProf('token', 'work', '--label', 'ci-bot', '--agents', 'audit', '--capabilities', 'read', '--allow-domains', 'example.com');
    const tokMatch = outTok.match(/token: (surf_tok_[0-9a-f]+)/);
    assert.ok(tokMatch, 'token command should print plaintext token');

    const outInfo = runProf('info', 'work');
    assert.match(outInfo, /owner: alice/);
    assert.match(outInfo, /tags: ads, growth/);
    assert.match(outInfo, /tokens: 1 \(ci-bot\)/);

    // Verify minted token works with checkPolicy against that profile's home!
    const workHome = path.join(surfHome, 'profiles', 'work');
    clearPolicyCache(workHome);
    assert.equal(checkPolicy({ home: workHome, agent: 'audit', cmd: 'open', args: ['https://example.com'], capToken: tokMatch[1] }).ok, true);
    assert.throws(() => checkPolicy({ home: workHome, agent: 'audit', cmd: 'click', args: ['@e1'], capToken: tokMatch[1] }), /policy refused:/);
  });

  // 12. Warm mtime-cached policy checks are fast (~0ms per call).
  await test('warm mtime-cached checkPolicy runs 500 checks quickly', () => {
    const home = mkProfile('perf');
    saveProfileConfig(home, { policy: { capabilities: ['read', 'act'], deny_domains: ['evil.com'] } });
    checkPolicy({ home, cmd: 'snap' }); // prime
    const t0 = performance.now();
    for (let i = 0; i < 500; i++) checkPolicy({ home, cmd: 'snap' });
    const dt = performance.now() - t0;
    assert.ok(dt < 500, `500 warm checks took ${dt.toFixed(1)}ms`);
  });
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}

console.log(`\npolicy tests: ${passed} passed, ${failed} failed`);
process.exitCode = failed ? 1 : 0;
