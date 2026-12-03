// Daemon v2 hardening tests:
// - Named Pipe / Unix Domain Socket IPC + daemon.json metadata + /health version & spec_hash handshake
// - /events SSE event bus (live delivery + ?since= replay)
// - Hard per-command deadline with CDP Runtime.terminateExecution + lane auto-unlock
// - surf agents + surf kill-agent
// - Persisted agent tab ownership (<home>/agent-tabs.json) across daemon restart
// - stop --force tearing down even while another agent is mid-command
//
// Run: node test/daemon-v2/run.js
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { pipePathFor } from '../../src/ipc.js';
import { SPEC_HASH } from '../../src/spec.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const CLI = path.join(ROOT, 'bin', 'surf.js');
const PKG_VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
const HOME = path.join(os.tmpdir(), `surf-daemon-v2-test-${process.pid}`);
const STATE_FILE = path.join(HOME, 'daemon.json');
const TABS_FILE = path.join(HOME, 'agent-tabs.json');
const ENV = { ...process.env, SURF_HOME: HOME, SURF_SESSION: '', SURF_PROFILE: '', SURF_AGENT: '', SURF_OFFSCREEN: '1' };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  const who = u.searchParams.get('who') || 'none';
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(`<!doctype html><title>page-${who}</title><h1>hello ${who}</h1>`);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const U = (who) => `http://127.0.0.1:${server.address().port}/?who=${who}`;

function surf(agent, argv, timeout = 60000) {
  const t0 = Date.now();
  return new Promise((resolve) => {
    execFile(process.execPath, [CLI, ...argv, '--json'], { env: { ...ENV, SURF_AGENT: agent || '' }, maxBuffer: 1 << 24, timeout }, (err, stdout, stderr) => {
      let r;
      try { r = JSON.parse(stdout); } catch { r = { ok: false, error: `unparseable: ${stdout.slice(0, 200)} ${stderr.slice(0, 200)}` }; }
      if (Array.isArray(r)) r = { ok: r.every((x) => x.ok), out: r.map((x) => x.out ?? x.error).join('\n'), error: r.find((x) => !x.ok)?.error };
      resolve({ ...r, wall: Date.now() - t0 });
    });
  });
}

function rawReq(opts, body = null) {
  return new Promise((resolve, reject) => {
    const headers = { ...(opts.headers || {}) };
    if (body !== null) {
      headers['content-type'] = 'application/json';
      headers['content-length'] = Buffer.byteLength(body);
    }
    const req = http.request({ ...opts, headers, agent: false }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(body);
  });
}

function openSSE(st, urlPath = '/events') {
  const events = [];
  let buf = '';
  let req;
  const ready = new Promise((resolve, reject) => {
    req = http.request({
      socketPath: st.pipe,
      method: 'GET',
      path: urlPath,
      headers: { 'x-surf-token': st.token },
      agent: false,
    }, (res) => {
      if (res.statusCode !== 200) { reject(new Error(`SSE HTTP ${res.statusCode}`)); return; }
      resolve({ status: res.statusCode, contentType: res.headers['content-type'] });
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        buf += chunk;
        let idx;
        while ((idx = buf.indexOf('\n\n')) !== -1) {
          const frame = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          let id = null, event = 'message', data = '';
          for (const line of frame.split('\n')) {
            if (line.startsWith('id:')) id = line.slice(3).trim();
            else if (line.startsWith('event:')) event = line.slice(6).trim();
            else if (line.startsWith('data:')) data += line.slice(5).trim();
          }
          if (data) {
            try { events.push({ id, event, data: JSON.parse(data) }); }
            catch { events.push({ id, event, data }); }
          }
        }
      });
    });
    req.on('error', reject);
    req.end();
  });

  const waitFor = async (pred, ms = 5000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      const hit = events.find(pred);
      if (hit) return hit;
      await sleep(25);
    }
    throw new Error(`SSE event not received within ${ms}ms; got: ${JSON.stringify(events.map((e) => e.event))}`);
  };
  const close = () => { try { req.destroy(); } catch {} };
  return { ready, events, waitFor, close };
}

let pass = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); pass++; console.log(`  ok   ${name}`); }
  catch (e) { failed++; console.log(`  FAIL ${name}\n       ${String(e.message).split('\n').join('\n       ')}`); }
}
const must = (r, msg = '') => { if (!r.ok) throw new Error(`${msg} failed: ${r.error}`); return String(r.out); };
const has = (s, sub, msg = '') => { if (!String(s).includes(sub)) throw new Error(`${msg} expected ${JSON.stringify(String(s).slice(0, 300))} to contain ${JSON.stringify(sub)}`); };
const hasNot = (s, sub, msg = '') => { if (String(s).includes(sub)) throw new Error(`${msg} did not expect ${JSON.stringify(sub)} in ${JSON.stringify(String(s).slice(0, 300))}`); };
const eq = (a, b, msg = '') => { if (a !== b) throw new Error(`${msg} expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`); };

try {
  console.log(`SURF_HOME ${HOME}\n`);

  // Boot daemon via a quick status-causing command (open starts browser too)
  let st;

  await test('daemon.json publishes pipe, version, spec_hash and /health works over both TCP and Named Pipe/UDS', async () => {
    must(await surf('', ['open', U('boot')]), 'boot open');
    st = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    eq(st.pipe, pipePathFor(HOME), 'daemon.json pipe');
    eq(st.version, PKG_VERSION, 'daemon.json version');
    eq(st.spec_hash, SPEC_HASH, 'daemon.json spec_hash');
    if (!(st.port > 0)) throw new Error('expected positive TCP port');

    // TCP /health
    const tcpRes = await rawReq({ host: '127.0.0.1', port: st.port, method: 'GET', path: '/health', headers: { 'x-surf-token': st.token } });
    eq(tcpRes.status, 200, 'TCP /health status');
    has(tcpRes.headers['content-type'], 'application/json', 'TCP /health content-type');
    const tcpHealth = JSON.parse(tcpRes.body);
    eq(tcpHealth.ok, true, 'TCP health.ok');
    eq(tcpHealth.version, PKG_VERSION, 'TCP health.version');
    eq(tcpHealth.spec_hash, SPEC_HASH, 'TCP health.spec_hash');
    eq(tcpHealth.pid, st.pid, 'TCP health.pid');
    eq(typeof tcpHealth.idle, 'boolean', 'TCP health.idle');

    // Named Pipe / UDS /health (even with a non-localhost Host header)
    const ipcRes = await rawReq({ socketPath: st.pipe, method: 'GET', path: '/health', headers: { 'x-surf-token': st.token, host: 'local-ipc' } });
    eq(ipcRes.status, 200, 'IPC /health status');
    const ipcHealth = JSON.parse(ipcRes.body);
    eq(ipcHealth.ok, true, 'IPC health.ok');
    eq(ipcHealth.version, PKG_VERSION, 'IPC health.version');
    eq(ipcHealth.spec_hash, SPEC_HASH, 'IPC health.spec_hash');
    eq(ipcHealth.pid, st.pid, 'IPC health.pid');

    // IPC auth checks: Origin rejected, missing token rejected
    const badOrigin = await rawReq({ socketPath: st.pipe, method: 'GET', path: '/health', headers: { 'x-surf-token': st.token, origin: 'https://evil.test' } });
    eq(badOrigin.status, 403, 'IPC Origin must be 403');
    const badTok = await rawReq({ socketPath: st.pipe, method: 'GET', path: '/health', headers: { 'x-surf-token': 'wrong' } });
    eq(badTok.status, 403, 'IPC bad token must be 403');

    // IPC POST /run works
    const ipcRun = await rawReq({ socketPath: st.pipe, method: 'POST', path: '/run', headers: { 'x-surf-token': st.token } }, JSON.stringify({ cmds: [{ cmd: 'status', args: [], flags: {} }] }));
    eq(ipcRun.status, 200, 'IPC POST /run status');
    const runJson = JSON.parse(ipcRun.body);
    eq(runJson.results[0].ok, true, 'IPC status ok');
    has(runJson.results[0].out, 'browser: headless', 'IPC status output');
  });

  await test('/events SSE delivers initial hello, live events, and ?since= replay', async () => {
    const sse = openSSE(st, '/events');
    try {
      const hdr = await sse.ready;
      eq(hdr.status, 200, 'SSE status');
      has(hdr.contentType, 'text/event-stream', 'SSE content-type');
      await sse.waitFor((e) => e.event === 'hello', 3000);

      must(await surf('', ['url']), 'trigger command event');
      const cmdEv = await sse.waitFor((e) => e.event === 'command' && e.data?.cmd === 'url' && e.data?.ok === true, 4000);
      if (!(cmdEv.data.id > 0)) throw new Error('expected positive event id');

      // Replay with ?since=0 on a second stream
      const sse2 = openSSE(st, '/events?since=0');
      try {
        await sse2.ready;
        await sse2.waitFor((e) => e.event === 'command' && e.data?.cmd === 'url', 3000);
      } finally { sse2.close(); }
    } finally { sse.close(); }
  });

  await test('hung infinite-loop eval times out at --timeout 1500, terminates JS, and unlocks lane + global commands immediately', async () => {
    must(await surf('stuck', ['open', U('stuck')]), 'stuck open');
    must(await surf('peer', ['open', U('peer')]), 'peer open');

    const sse = openSSE(st, '/events');
    try {
      await sse.ready;
      const t0 = Date.now();
      const res = await surf('stuck', ['eval', 'while(true){}', '--timeout', '1500'], 20000);
      const elapsed = Date.now() - t0;
      eq(res.ok, false, 'infinite eval should fail with timeout');
      has(res.error, 'timed out', 'timeout error message');
      if (elapsed > 10000) throw new Error(`timeout took too long (${elapsed}ms)`);

      // Verify SSE timeout event was emitted
      await sse.waitFor((e) => e.event === 'timeout' && e.data?.agent === 'stuck' && e.data?.cmd === 'eval', 3000);

      // Lane must be unlocked immediately: status, eval on same agent, sibling eval, AND sibling global command (`hide`) all succeed!
      has(must(await surf('stuck', ['status'])), 'browser: headless', 'stuck status after timeout');
      eq(must(await surf('stuck', ['eval', '1 + 2'])), '3', 'stuck eval recovers after timeout');
      has(must(await surf('peer', ['eval', 'location.search'])), 'who=peer', 'peer eval unaffected');
      const hideRes = await surf('peer', ['hide']);
      eq(hideRes.ok, true, `global hide after timeout should not be refused (got: ${hideRes.error})`);
    } finally { sse.close(); }
  });

  await test('surf agents lists active agents and surf kill-agent aborts a stuck agent cleanly', async () => {
    must(await surf('worker', ['open', U('worker')]), 'worker open');
    const sse = openSSE(st, '/events');
    try {
      await sse.ready;
      // Launch a long command on worker
      const longCmd = surf('worker', ['wait', '30000'], 30000);
      await sleep(600);

      // surf agents answers immediately and shows worker running
      const t0 = Date.now();
      const listOut = must(await surf('', ['agents']), 'surf agents');
      const listMs = Date.now() - t0;
      if (listMs > 2500) throw new Error(`surf agents waited behind worker (${listMs}ms)`);
      has(listOut, 'worker', 'agents lists worker');
      has(listOut, 'running', 'agents shows running state');
      has(listOut, 'wait', 'agents shows current command');

      // Kill worker cleanly
      const killOut = must(await surf('', ['kill-agent', 'worker']), 'surf kill-agent worker');
      has(killOut, 'killed agent "worker"', 'kill-agent confirmation');

      // SSE emitted agent-killed
      await sse.waitFor((e) => e.event === 'agent-killed' && e.data?.agent === 'worker', 3000);

      // The aborted command settles promptly with an error
      const longRes = await longCmd;
      eq(longRes.ok, false, 'killed worker command should fail');
      has(longRes.error, 'killed', 'killed error message');

      // worker is gone from surf agents and its tab is closed
      const after = must(await surf('', ['agents']), 'agents after kill');
      hasNot(after, 'worker', 'worker removed from agents');
      hasNot(must(await surf('', ['tabs', '--all'])), 'who=worker', 'worker tab closed');

      // Killing an unknown agent returns an error
      const bad = await surf('', ['kill-agent', 'does-not-exist']);
      eq(bad.ok, false, 'unknown kill-agent should fail');
      has(bad.error, 'no active agent', 'unknown kill-agent error');
    } finally { sse.close(); }
  });

  await test('persisted agent tab ownership restores across daemon restart', async () => {
    must(await surf('alpha', ['open', U('alpha')]), 'alpha open');
    must(await surf('beta', ['open', U('beta')]), 'beta open');
    await sleep(400); // wait for debounced agent-tabs.json write

    const saved = JSON.parse(fs.readFileSync(TABS_FILE, 'utf8'));
    eq(saved[U('alpha')], 'alpha', 'agent-tabs.json has alpha');
    eq(saved[U('beta')], 'beta', 'agent-tabs.json has beta');

    // Kill ONLY the daemon process (Chrome stays alive), then let client start a fresh daemon
    const oldPid = st.pid;
    process.kill(oldPid, 'SIGKILL');
    await sleep(300);

    // Fresh daemon reattaches to Chrome and restores ownership on first page list
    const allTabs = must(await surf('', ['tabs', '--all']), 'tabs --all after daemon restart');
    has(allTabs, 'who=alpha', 'alpha tab survived');
    has(allTabs, '[alpha]', 'alpha ownership restored');
    has(allTabs, 'who=beta', 'beta tab survived');
    has(allTabs, '[beta]', 'beta ownership restored');

    st = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    if (st.pid === oldPid) throw new Error('expected a new daemon pid after restart');
  });

  await test('stop --force immediately tears down even while another agent is mid-command', async () => {
    must(await surf('holder', ['open', U('holder')]), 'holder open');
    const busy = surf('holder', ['wait', '20000'], 25000);
    await sleep(500);

    // Regular stop is refused while holder is mid-command
    const refused = await surf('', ['stop']);
    eq(refused.ok, false, 'regular stop should be refused');
    has(refused.error, 'mid-command', 'regular stop refusal');

    // stop --force succeeds immediately
    const forced = await surf('', ['stop', '--force']);
    eq(forced.ok, true, `stop --force should succeed (got: ${forced.error})`);
    await busy.catch(() => {});
  });
} finally {
  await surf('', ['stop', '--force']).catch(() => {});
  server.close();
  try { fs.rmSync(HOME, { recursive: true, force: true }); } catch {}
  console.log(`\n${pass} passed, ${failed} failed`);
  process.exitCode = failed ? 1 : 0;
}
