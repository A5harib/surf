// Several agents on one profile (src/multi.js). Two and three agents run open/fill/click loops at the
// same time on local fixtures and must never see each other's page; callers with no id behave as before.
//   node test/multi/run.js
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const CLI = path.join(ROOT, 'bin', 'surf.js');
const HOME = path.join(os.tmpdir(), `surf-multi-test-${process.pid}`);
const ENV = { ...process.env, SURF_HOME: HOME, SURF_SESSION: '', SURF_PROFILE: '', SURF_AGENT: '', SURF_OFFSCREEN: '1', SURF_AGENT_IDLE_MINUTES: '0.4' };

// One page per agent and step. Clicking #go copies the field into #out after a short fetch, so a click
// that lands on the wrong tab, or a read of the wrong tab, shows up as the wrong text.
const PAGE = (who, i) => `<!doctype html><title>${who} ${i}</title>
<h1>agent ${who} step ${i}</h1>
<input id="in" aria-label="value"> <button id="go" onclick="fetch('/api').then(() => { document.getElementById('out').textContent = document.getElementById('in').value })">Go</button>
<p id="out">empty</p>
<button id="alert" onclick="alert('hello from ${who}')">Alert</button>
<a id="pop" href="/p?who=${who}-popup&i=0" target="_blank">popup</a>`;

const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  if (u.pathname === '/api') { setTimeout(() => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{}'); }, 30); return; }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(PAGE(u.searchParams.get('who') || 'none', u.searchParams.get('i') || '0'));
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const U = (who, i) => `http://127.0.0.1:${server.address().port}/p?who=${who}&i=${i}`;

function surf(agent, argv) {
  const t0 = Date.now();
  return new Promise((resolve) => {
    execFile(process.execPath, [CLI, ...argv, '--json'], { env: { ...ENV, SURF_AGENT: agent || '' }, maxBuffer: 1 << 24, timeout: 120000 }, (err, stdout, stderr) => {
      let r;
      try { r = JSON.parse(stdout); } catch { r = { ok: false, error: `unparseable: ${stdout.slice(0, 200)} ${stderr.slice(0, 200)}` }; }
      if (Array.isArray(r)) r = { ok: r.every((x) => x.ok), out: r.map((x) => x.out ?? x.error).join('\n'), error: r.find((x) => !x.ok)?.error };
      resolve({ ...r, wall: Date.now() - t0 });
    });
  });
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

// One agent's loop: open its own page, fill, click, then read back page identity and the copied value.
async function loop(who, rounds) {
  for (let i = 0; i < rounds; i++) {
    const tag = `${who}-${i}`;
    has(must(await surf(who, ['open', U(who, i)]), `${tag} open`), `who=${who}&i=${i}`);
    must(await surf(who, ['fill', '#in', tag]), `${tag} fill`);
    must(await surf(who, ['click', '#go']), `${tag} click`);
    must(await surf(who, ['wait', '--text', tag]), `${tag} wait`);
    const seen = must(await surf(who, ['eval', `document.querySelector('h1').textContent + ' | ' + document.getElementById('out').textContent`]), `${tag} read`);
    eq(seen, `agent ${who} step ${i} | ${tag}`, `${tag} cross-talk check:`);
  }
}
const timed = async (fn) => { const t0 = Date.now(); await fn(); return Date.now() - t0; };

try {
  console.log(`SURF_HOME ${HOME}\n`);

  await test('no agent id: one shared current tab, as before', async () => {
    has(must(await surf('', ['open', U('none', 1)])), 'none 1');
    must(await surf('', ['tab', 'new', U('none', 2)]));
    const tabs = must(await surf('', ['tabs']));
    eq(tabs.split('\n').length, 2, 'tab count');
    has(tabs.split('\n')[1], '*', 'newest tab is current');
    has(must(await surf('', ['tab', '1'])), 'none 1');
    has(must(await surf('', ['url'])), 'who=none&i=1');
    must(await surf('', ['tab', 'close', '2']));
  });

  await test('an agent gets its own tab and does not move the shared one', async () => {
    has(must(await surf('solo', ['open', U('solo', 0)])), 'solo 0');
    has(must(await surf('', ['url'])), 'who=none&i=1');
    const mine = must(await surf('solo', ['tabs']));
    eq(mine.split('\n').length, 1, 'solo sees one tab');
    has(mine, 'who=solo');
    const all = must(await surf('solo', ['tabs', '--all']));
    has(all, '[solo]'); has(all, '[no agent]');
    has(must(await surf('', ['tabs', '--all'])), '[solo]');
    const plain = must(await surf('', ['tabs']));
    eq(plain.split('\n').length, 2, 'no-id caller still lists every tab');
  });

  await test('two agents in parallel, 5 rounds each, no cross-talk', async () => {
    const par = await timed(() => Promise.all([loop('a', 5), loop('b', 5)]));
    console.log(`       parallel ${par}ms`);
  });

  await test('a popup belongs to the agent that opened it', async () => {
    const [ra, rb] = await Promise.all([surf('a', ['click', '#pop']), surf('b', ['eval', 'location.search'])]);
    has(must(ra), 'opened new tab'); has(must(rb), 'who=b');
    has(must(await surf('a', ['url'])), 'who=a-popup');
    eq(must(await surf('a', ['tabs'])).split('\n').length, 2, 'a has page and popup');
    eq(must(await surf('b', ['tabs'])).split('\n').length, 1, 'b unchanged');
    has(must(await surf('b', ['url'])), 'who=b');
    has(must(await surf('', ['url'])), 'who=none&i=1');
    must(await surf('a', ['tab', 'close']));
    has(must(await surf('a', ['url'])), 'who=a&i=4');
  });

  await test('dialogs are reported to the agent whose page raised them', async () => {
    const [ra, rb] = await Promise.all([surf('a', ['click', '#alert']), surf('b', ['click', '#go'])]);
    has(must(ra), 'hello from a'); hasNot(must(rb), 'dialog');
  });

  await test('global command is refused while another agent is mid-command', async () => {
    const busy = surf('a', ['wait', '2500']);
    await new Promise((r) => setTimeout(r, 700));
    const st = await surf('a', ['status']);
    has(must(st), 'browser: headless');
    if (st.ms > 500) throw new Error(`status waited behind a's own command: ${st.ms}ms`);
    const quick = await surf('b', ['eval', 'location.search']);
    has(must(quick), 'who=b');
    if (quick.ms > 1000) throw new Error(`b waited behind a's command: ${quick.ms}ms in the daemon`);
    const r = await surf('b', ['hide']);
    eq(r.ok, false, 'hide should be refused');
    has(r.error, 'agent "a" is mid-command');
    must(await busy);
    has(must(await surf('b', ['hide'])), 'headless'); // nobody busy now: runs
  });

  let par3 = 0, ser3 = 0;
  await test('three agents in parallel, 5 rounds each, no cross-talk', async () => {
    par3 = await timed(() => Promise.all([loop('x', 5), loop('y', 5), loop('z', 5)]));
  });
  await test('same three loops run one after another (timing baseline)', async () => {
    ser3 = await timed(async () => { await loop('x', 5); await loop('y', 5); await loop('z', 5); });
    console.log(`       three agents: parallel ${par3}ms, serial ${ser3}ms (${(ser3 / par3).toFixed(2)}x)`);
  });

  await test('each agent keeps its own tab list and current tab', async () => {
    for (const who of ['x', 'y', 'z']) {
      const t = must(await surf(who, ['tabs']));
      eq(t.split('\n').length, 1, `${who} tab count`);
      has(t, `who=${who}&i=4`);
    }
  });

  await test('bad agent name is rejected by the client', async () => {
    const r = await surf('bad name!', ['url']);
    eq(r.ok, false); has(r.error, 'bad agent name');
  });

  await test('idle agent tabs are closed after the timeout', async () => {
    must(await surf('temp', ['open', U('temp', 0)]));
    has(must(await surf('', ['tabs', '--all'])), 'who=temp');
    await new Promise((r) => setTimeout(r, 40000)); // idle limit 24s, reaper runs every 12s
    hasNot(must(await surf('', ['tabs'])), 'who=temp');
  });
} finally {
  await surf('', ['stop']);
  server.close();
  try { fs.rmSync(HOME, { recursive: true, force: true }); } catch {}
  console.log(`\n${pass} passed, ${failed} failed`);
  process.exitCode = failed ? 1 : 0;
}
