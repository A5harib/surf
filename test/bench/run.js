#!/usr/bin/env node
// Benchmark suite: surf (node client), surf (rust client, if built), agent-browser, and a
// cold Playwright script per step. Times what an agent pays: spawn the CLI, wait for exit.
//
//   node test/bench/run.js [--quick] [--n 15] [--cold-n 7] [--only surf-node,agent-browser]
//                          [--tasks t1b,t5a] [--skip-wiki] [--no-write]
//
// Writes test/bench/results.md and test/bench/results.json. Touches nothing outside test/bench/
// except SURF_HOME dirs and temp files under the OS temp dir.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const FIXTURES = path.join(HERE, 'fixtures');
const COLD = path.join(HERE, 'cold-step.mjs');
const TMP = path.join(os.tmpdir(), 'surf-bench');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.error('[bench]', ...a);

// ---------- options ----------
const argv = process.argv.slice(2);
const opt = (name, dflt) => { const i = argv.indexOf('--' + name); return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : dflt; };
const has = (name) => argv.includes('--' + name);
const QUICK = has('quick');
const N_WARM = Number(opt('n', QUICK ? 4 : 15));
const N_COLD = Number(opt('cold-n', QUICK ? 3 : 7));
const ONLY = opt('only', '') ? opt('only').split(',') : null;
const SKIP_WIKI = has('skip-wiki');
const TASKS = opt('tasks', '') ? opt('tasks').split(',') : null; // e.g. --tasks t1b,t5a writes results-partial.md

// ---------- chrome + machine ----------
function findChrome() {
  if (process.env.SURF_CHROME) return process.env.SURF_CHROME;
  const e = process.env;
  const c = process.platform === 'win32'
    ? [`${e.PROGRAMFILES}\\Google\\Chrome\\Application\\chrome.exe`, `${e['PROGRAMFILES(X86)']}\\Google\\Chrome\\Application\\chrome.exe`, `${e.LOCALAPPDATA}\\Google\\Chrome\\Application\\chrome.exe`]
    : process.platform === 'darwin' ? ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome']
    : ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium'];
  const hit = c.find((p) => p && fs.existsSync(p));
  if (!hit) throw new Error('no Chrome found, set SURF_CHROME');
  return hit;
}
function chromeVersion(exe) {
  try { const d = fs.readdirSync(path.dirname(exe)).find((x) => /^\d+\.\d+\.\d+\.\d+$/.test(x)); if (d) return d; } catch {}
  try { return execFileSync(exe, ['--version'], { encoding: 'utf8', timeout: 5000 }).match(/\d+\.\d+\.\d+\.\d+/)?.[0] || 'unknown'; } catch { return 'unknown'; }
}
const CHROME = findChrome();

function findAgentBrowser() {
  // Call the native binary the npm shim points at, so no node or cmd wrapper time is counted.
  const dirs = (process.env.PATH || '').split(path.delimiter);
  for (const d of dirs) {
    for (const n of ['agent-browser.cmd', 'agent-browser']) {
      if (!d || !fs.existsSync(path.join(d, n))) continue;
      const exe = path.join(d, 'node_modules', 'agent-browser', 'bin', `agent-browser-${process.platform === 'win32' ? 'win32' : process.platform}-${process.arch === 'arm64' ? 'arm64' : 'x64'}${process.platform === 'win32' ? '.exe' : ''}`);
      if (fs.existsSync(exe)) return exe;
      return path.join(d, n);
    }
  }
  return null;
}

function versionOf(file, args) {
  try { return execFileSync(file, args, { encoding: 'utf8', timeout: 10000 }).trim().split('\n')[0]; } catch { return 'unknown'; }
}

// ---------- exec ----------
function exec(file, args, env, timeoutMs = 90000) {
  // Time stops at process exit, not at stream close: some daemon-spawning CLIs leave a background
  // process holding the stdout pipe, and waiting for EOF would measure that process, not the CLI.
  return new Promise((resolve) => {
    const t0 = process.hrtime.bigint();
    let out = '', err = '', done = false;
    const fin = (code, ms, extra = '') => {
      if (done) return; done = true; clearTimeout(to);
      // short grace so output already written to the pipe is read
      setTimeout(() => resolve({ ms, code, out, err: err + extra }), 40);
    };
    let p;
    try { p = spawn(file, args, { env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }); }
    catch (e) { return resolve({ ms: 0, code: -1, out: '', err: String(e) }); }
    const elapsed = () => Number(process.hrtime.bigint() - t0) / 1e6;
    const to = setTimeout(() => { try { p.kill(); } catch {} fin(-2, elapsed(), 'timeout'); }, timeoutMs);
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (err += d));
    p.on('error', (e) => fin(-1, elapsed(), String(e)));
    p.on('exit', (code) => fin(code, elapsed()));
  });
}

// ---------- tools ----------
const line = (argvList) => argvList.map((x) => (/[\s"']/.test(x) || x === '' ? JSON.stringify(x) : x)).join(' ');
const baseEnv = () => { const e = { ...process.env }; delete e.SURF_SESSION; delete e.SURF_HOME; return e; };

function surfTool(id, name, file, pre, home) {
  return {
    id, name, kind: 'surf', file, pre, home,
    env: { ...baseEnv(), SURF_HOME: home, SURF_CHROME: CHROME },
    argv: {
      open: (u) => ['open', u], snap: () => ['snap'], click: (s) => ['click', s], fill: (s, t) => ['fill', s, t],
      screenshot: (f) => ['screenshot', f], wait: (ms) => ['wait', String(ms)], scroll: () => ['scroll', 'down', '500'],
      url: () => ['url'], eval: (js) => ['eval', js], stop: () => ['stop'],
    },
    batch: (calls) => ['batch', calls.map(line).join(' ;; ')],
    variants: [{ id: 'max', label: 'surf snap --max 1000000', argv: ['snap', '--max', '1000000'] }],
  };
}

function buildTools() {
  const list = [];
  fs.mkdirSync(TMP, { recursive: true });
  list.push(surfTool('surf-node', 'surf (node)', process.execPath, [path.join(ROOT, 'bin', 'surf.js')], path.join(TMP, 'home-node')));
  const rust = path.join(ROOT, 'bin', process.platform === 'win32' ? 'surf.exe' : 'surf');
  if (fs.existsSync(rust)) list.push(surfTool('surf-rust', 'surf (rust)', rust, [], path.join(TMP, 'home-rust')));
  else log('no bin/surf.exe, skipping the rust client');

  const ab = findAgentBrowser();
  if (ab) {
    list.push({
      id: 'agent-browser', name: 'agent-browser', kind: 'ab', file: ab, pre: [],
      env: { ...baseEnv(), AGENT_BROWSER_SESSION: 'surf-bench', AGENT_BROWSER_EXECUTABLE_PATH: CHROME },
      argv: {
        open: (u) => ['open', u], snap: () => ['snapshot'], click: (s) => ['click', s], fill: (s, t) => ['fill', s, t],
        screenshot: (f) => ['screenshot', f], wait: (ms) => ['wait', String(ms)], scroll: () => ['scroll', 'down', '500'],
        url: () => ['get', 'url'], eval: (js) => ['eval', js], stop: () => ['close'],
      },
      batch: (calls) => ['batch', ...calls.map(line)],
      variants: [{ id: 'i', label: 'agent-browser snapshot -i', argv: ['snapshot', '-i'] }],
    });
  } else log('agent-browser not found, skipping');

  list.push({
    id: 'cold-playwright', name: 'cold Playwright', kind: 'cold', file: process.execPath, pre: [COLD],
    env: { ...baseEnv(), BENCH_CHROME: CHROME }, url: null, variants: [],
  });
  return ONLY ? list.filter((t) => ONLY.includes(t.id)) : list;
}

// Run one verb on one tool. Returns {ms, code, out, err}. prep=true means setup, never timed or counted.
async function V(t, verb, args = [], { prep = false } = {}) {
  if (t.kind === 'cold') {
    if (verb === 'open') t.url = args[0];
    if (verb === 'stop' || verb === 'url' || verb === 'eval' || (prep && verb === 'open')) return { ms: 0, code: 0, out: '', err: '', skipped: true };
    return exec(t.file, [...t.pre, verb, t.url, ...(verb === 'open' ? [] : args)], t.env);
  }
  return exec(t.file, [...t.pre, ...t.argv[verb](...args)], t.env);
}
async function RAW(t, args) { return exec(t.file, [...t.pre, ...args], t.env); }

// ---------- stats ----------
const median = (a) => { const s = [...a].sort((x, y) => x - y); const m = s.length >> 1; return s.length ? (s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2) : NaN; };
const p90 = (a) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.min(s.length - 1, Math.ceil(0.9 * s.length) - 1)] : NaN; };
const fmt = (x) => (Number.isFinite(x) ? Math.round(x).toLocaleString('en-US') : 'n/a');

// ---------- fixtures ----------
function genHeavy() {
  let seed = 7;
  const rnd = () => (seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296;
  const words = 'garden fern leaf moss river stone cloud harbor lantern window ledger paper copper signal thread orchard meadow quartz ember'.split(' ');
  const w = (n) => Array.from({ length: n }, () => words[Math.floor(rnd() * words.length)]).join(' ');
  const o = [];
  o.push('<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Heavy bench page</title><style>body{font:14px/1.4 system-ui,sans-serif;margin:0}nav a{margin:0 6px}table{border-collapse:collapse}td,th{border:1px solid #ccc;padding:2px 6px}.card{display:inline-block;width:200px;margin:6px;vertical-align:top}</style></head><body>');
  o.push('<header><nav aria-label="Main"><ul>');
  for (let i = 0; i < 80; i++) o.push(`<li><a href="/section-${i}.html">${w(2)}</a></li>`);
  o.push('</ul></nav></header><main><h1>Heavy page</h1>');
  for (let t = 0; t < 3; t++) {
    o.push(`<section><h2>Table ${t + 1}</h2><table><thead><tr>${['Id', 'Name', 'Owner', 'Status', 'Score', 'Action'].map((h) => `<th>${h}</th>`).join('')}</tr></thead><tbody>`);
    for (let r = 0; r < 45; r++) {
      o.push(`<tr><td>${t}-${r}</td><td><a href="/item/${t}/${r}">${w(2)}</a></td><td>${w(1)}</td><td><span>${r % 3 ? 'open' : 'closed'}</span></td><td>${Math.floor(rnd() * 1000)}</td><td><button type="button">Edit</button></td></tr>`);
    }
    o.push('</tbody></table></section>');
  }
  for (let f = 0; f < 3; f++) {
    o.push(`<section><h2>Form ${f + 1}</h2><form action="#" onsubmit="return false">`);
    for (let i = 0; i < 18; i++) o.push(`<div><label for="f${f}-${i}">${w(2)}</label><input id="f${f}-${i}" name="f${f}-${i}" type="text" placeholder="${w(1)}"></div>`);
    o.push('<select id="sel' + f + '">' + Array.from({ length: 12 }, (_, i) => `<option>${w(1)} ${i}</option>`).join('') + '</select><button type="submit">Save</button></form></section>');
  }
  o.push('<article><h2>Long article</h2>');
  for (let p = 0; p < 140; p++) o.push(`<p>${w(18)} <a href="/ref/${p}">${w(2)}</a> ${w(10)} <strong>${w(2)}</strong> ${w(8)}.</p>`);
  o.push('</article><section><h2>Cards</h2>');
  for (let c = 0; c < 90; c++) o.push(`<div class="card"><h3>${w(2)}</h3><p>${w(9)}</p><button type="button">Open</button></div>`);
  o.push('</section></main><footer><ul>');
  for (let i = 0; i < 70; i++) o.push(`<li><a href="/footer-${i}.html">${w(2)}</a></li>`);
  o.push('</ul></footer></body></html>');
  const html = o.join('\n');
  fs.writeFileSync(path.join(FIXTURES, 'heavy.html'), html);
  return { bytes: html.length, elements: (html.match(/<[a-z][a-z0-9]*[\s>]/gi) || []).length };
}

function serve() {
  const types = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript' };
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const file = path.join(FIXTURES, path.normalize(u.pathname === '/' ? '/index.html' : u.pathname));
    if (!file.startsWith(FIXTURES) || !fs.existsSync(file) || !fs.statSync(file).isFile()) { res.writeHead(404); res.end('not found'); return; }
    res.writeHead(200, { 'content-type': types[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-store' });
    res.end(fs.readFileSync(file));
  });
  return new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve({ srv, port: srv.address().port })));
}

// ---------- task runner ----------
const results = {}; // taskId -> { label, perTool: { toolId: { times: [], fail: 0, notes: Set, extra: {} } } }
function slot(task, t) {
  results[task.id] ||= { label: task.label, perTool: {} };
  return (results[task.id].perTool[t.id] ||= { times: [], fail: 0, notes: new Set(), samples: [] });
}

async function runTask(task, tools) {
  const eligible = tools.filter((t) => !task.skip?.(t));
  const n = task.n;
  log(`task ${task.id}: ${task.label} (n=${n})`);
  if (task.once) await task.once(eligible);
  for (let i = 0; i < n; i++) {
    for (const t of eligible) {
      if (t.kind === 'cold' && i >= Math.min(n, N_COLD)) continue;
      const s = slot(task, t);
      try {
        if (task.prep) await task.prep(t, i);
        const r = await task.run(t, i);
        if (r.ok) { s.times.push(r.ms); s.samples.push(r); } else { s.fail++; if (r.note) s.notes.add(r.note); }
      } catch (e) { s.fail++; s.notes.add(String(e.message || e).slice(0, 80)); }
    }
  }
}

function singleCall(verb, argsFn, okFn) {
  return async (t, i) => {
    const r = await V(t, verb, argsFn(t, i));
    const ok = r.code === 0 && (!okFn || okFn(r, t));
    return { ms: r.ms, ok, out: r.out, note: ok ? '' : `exit ${r.code} ${(r.err || r.out).trim().split('\n')[0].slice(0, 70)}` };
  };
}

// ---------- main ----------
async function main() {
  const heavy = genHeavy();
  const { srv, port } = await serve();
  const base = `http://127.0.0.1:${port}`;
  const tools = buildTools();
  const shot = (t, i, tag = '') => path.join(TMP, `shot-${t.id}-${tag}${i}.png`).replace(/\\/g, '/');
  const info = {
    date: new Date().toLocaleDateString('en-CA'),
    cpu: os.cpus()[0].model.trim(), cores: os.cpus().length,
    ram: `${(os.totalmem() / 2 ** 30).toFixed(1)} GB`,
    os: `${os.type()} ${os.release()} ${os.arch()}`, node: process.version,
    chrome: chromeVersion(CHROME), heavy,
    versions: {},
  };
  for (const t of tools) {
    if (t.id === 'agent-browser') info.versions[t.name] = versionOf(t.file, ['--version']);
    if (t.id === 'surf-node') { try { info.versions[t.name] = 'surf-cli ' + JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version; } catch {} }
    if (t.id === 'surf-rust') info.versions[t.name] = 'bin/surf.exe built ' + fs.statSync(t.file).mtime.toISOString().slice(0, 16).replace('T', ' ');
    if (t.id === 'cold-playwright') { try { info.versions[t.name] = 'playwright-core ' + JSON.parse(fs.readFileSync(path.join(ROOT, 'node_modules', 'playwright-core', 'package.json'), 'utf8')).version; } catch {} }
  }
  log(`serving ${base}, heavy fixture ${heavy.elements} elements, tools: ${tools.map((t) => t.id).join(', ')}`);

  const cleanup = async () => {
    for (const t of tools) { if (t.kind !== 'cold') await V(t, 'stop').catch(() => {}); }
  };
  process.on('SIGINT', async () => { await cleanup(); process.exit(130); });

  const notes = [];
  try {
    // clean start: stop anything left over in our own homes
    await cleanup();
    await sleep(500);

    // ---- preflight: do the fixtures work with each daemon tool? ----
    for (const t of tools.filter((x) => x.kind !== 'cold')) {
      await V(t, 'open', [`${base}/form.html`]);
      await V(t, 'click', ['#bump']);
      const c = await V(t, 'eval', ["document.querySelector('#count').textContent"]);
      if (!/1/.test(c.out)) notes.push(`${t.name}: preflight click did not change the counter (got ${JSON.stringify(c.out.trim())})`);
      for (const [sel, txt] of FIELDS) await V(t, 'fill', [sel, txt]);
      await V(t, 'click', ['#submit']);
      const u = await V(t, 'url');
      if (!/thanks\.html\?.*name=Alice/.test(u.out)) notes.push(`${t.name}: preflight form submit did not land on thanks.html with the values (url ${JSON.stringify(u.out.trim())})`);
    }

    const tasks = [];

    tasks.push({
      id: 't1', label: '1. Cold start to first page (example.com)', n: N_COLD,
      prep: async (t) => { await V(t, 'stop'); await sleep(400); },
      run: singleCall('open', () => ['https://example.com'], (r) => /Example Domain/.test(r.out)),
    });
    tasks.push({
      id: 't1b', label: '1b. Cold start to first page (local fixture)', n: N_COLD,
      prep: async (t) => { await V(t, 'stop'); await sleep(400); },
      run: singleCall('open', () => [`${base}/index.html`], (r) => /Bench index/.test(r.out)),
    });
    tasks.push({
      id: 't2', label: '2. Warm navigate (local fixture)', n: N_WARM,
      once: async (ts) => { for (const t of ts) await V(t, 'open', [`${base}/index.html?warm`], { prep: true }); },
      run: singleCall('open', (t, i) => [`${base}/${i % 2 ? 'form' : 'index'}.html?n=${i}`], (r) => /Bench (index|form)/.test(r.out)),
    });
    tasks.push({
      id: 't3', label: `3a. Snapshot, heavy fixture (${heavy.elements} elements)`, n: N_WARM,
      prep: (t) => V(t, 'open', [`${base}/heavy.html`], { prep: true }),
      run: singleCall('snap', () => [], (r) => r.out.length > 500),
    });
    // variants: tool-specific snapshot flags, size and time
    tasks.push({
      id: 't3b', label: '3b. Snapshot, heavy fixture, other flags', n: Math.min(N_WARM, 5), variantTask: true,
      skip: (t) => !t.variants?.length,
      prep: (t) => V(t, 'open', [`${base}/heavy.html`], { prep: true }),
      run: async (t) => {
        const out = [];
        for (const v of t.variants) {
          const r = await RAW(t, v.argv);
          out.push({ id: t.id + ':' + v.id, label: v.label, ms: r.ms, chars: r.out.length, ok: r.code === 0 && r.out.length > 500 });
        }
        return { ms: out[0].ms, ok: out.every((o) => o.ok), variants: out, note: 'variant failed' };
      },
    });
    if (!SKIP_WIKI) {
      tasks.push({
        id: 't3c', label: '3c. Snapshot, en.wikipedia.org/wiki/Web_browser', n: 3,
        prep: async (t) => { const r = await V(t, 'open', ['https://en.wikipedia.org/wiki/Web_browser'], { prep: true }); if (r.code) throw new Error('wikipedia open failed: ' + (r.err || r.out).slice(0, 60)); },
        run: singleCall('snap', () => [], (r) => r.out.length > 500),
      });
    }
    tasks.push({
      id: 't4', label: '4. Click, no navigation', n: N_WARM,
      prep: (t) => V(t, 'open', [`${base}/form.html`], { prep: true }),
      run: singleCall('click', () => ['#bump']),
    });
    tasks.push({
      id: 't5a', label: '5a. Fill 5 fields and submit, 6 separate calls', n: N_WARM,
      prep: (t) => V(t, 'open', [`${base}/form.html`], { prep: true }),
      run: async (t) => {
        let ms = 0, ok = true, note = '';
        for (const [sel, txt] of FIELDS) { const r = await V(t, 'fill', [sel, txt]); ms += r.ms; if (r.code) { ok = false; note = `fill ${sel} exit ${r.code}`; } }
        const r = await V(t, 'click', ['#submit']); ms += r.ms; if (r.code) { ok = false; note = `submit exit ${r.code}`; }
        if (ok && t.kind !== 'cold') {
          const u = await V(t, 'url');
          if (!/thanks\.html\?.*name=Alice/.test(u.out)) { ok = false; note = `submit landed on ${u.out.trim().slice(0, 60)}`; }
        }
        return { ms, ok, note };
      },
    });
    tasks.push({
      id: 't5b', label: '5b. Fill 5 fields and submit, one batch call', n: N_WARM,
      skip: (t) => t.kind === 'cold',
      prep: (t) => V(t, 'open', [`${base}/form.html`], { prep: true }),
      run: async (t) => {
        const calls = [...FIELDS.map(([s, x]) => t.argv.fill(s, x)), t.argv.click('#submit')];
        const r = await RAW(t, t.batch(calls));
        const u = await V(t, 'url');
        const ok = r.code === 0 && /thanks\.html\?.*name=Alice/.test(u.out);
        return { ms: r.ms, ok, note: ok ? '' : `batch exit ${r.code}, url ${u.out.trim().slice(0, 50)} ${(r.err || r.out).trim().split('\n')[0].slice(0, 50)}` };
      },
    });
    tasks.push({
      id: 't6', label: '6. Screenshot, viewport', n: N_WARM,
      prep: (t) => V(t, 'open', [`${base}/form.html`], { prep: true }),
      run: async (t, i) => {
        const f = shot(t, i);
        try { fs.unlinkSync(f); } catch {}
        const r = await V(t, 'screenshot', [f]);
        let size = 0; try { size = fs.statSync(f).size; } catch {}
        const ok = r.code === 0 && size > 1000;
        return { ms: r.ms, ok, size, note: ok ? '' : `exit ${r.code}, file ${size} bytes` };
      },
    });
    const flowSteps = (t, i) => [
      ['open', [`${base}/form.html?flow=${i}`]], ['snap', []], ['fill', FIELDS[0]], ['fill', FIELDS[1]], ['fill', FIELDS[2]],
      ['click', ['#bump']], ['wait', ['200']], ['snap', []], ['scroll', []], ['screenshot', [shot(t, i, 'flow')]],
    ];
    const FLOW_NAMES = ['open', 'snap', 'fill 1', 'fill 2', 'fill 3', 'click', 'wait 200ms', 'snap', 'scroll', 'screenshot'];
    tasks.push({
      id: 't7', label: '7a. 10-step flow, 10 separate calls (browser already warm)', n: Math.min(N_WARM, 10),
      prep: (t) => V(t, 'open', [`${base}/index.html`], { prep: true }),
      run: async (t, i) => {
        let ms = 0, ok = true, note = '', chars = 0; const steps = [];
        for (const [verb, args] of flowSteps(t, i)) {
          const r = await V(t, verb, args);
          ms += r.ms; steps.push(r.ms); chars += r.out.length;
          if (r.code) { ok = false; note = `${verb} exit ${r.code} ${(r.err || r.out).trim().split('\n')[0].slice(0, 50)}`; break; }
        }
        return { ms, ok, note, steps, chars };
      },
    });
    tasks.push({
      id: 't7b', label: '7b. 10-step flow, one batch call (browser already warm)', n: Math.min(N_WARM, 10),
      skip: (t) => t.kind === 'cold',
      prep: (t) => V(t, 'open', [`${base}/index.html`], { prep: true }),
      run: async (t, i) => {
        const calls = flowSteps(t, i).map(([verb, args]) => t.argv[verb](...args));
        const r = await RAW(t, t.batch(calls));
        const ok = r.code === 0;
        return { ms: r.ms, ok, chars: r.out.length, note: ok ? '' : `batch exit ${r.code} ${(r.err || r.out).trim().split('\n')[0].slice(0, 60)}` };
      },
    });

    for (const task of tasks) if (!TASKS || TASKS.includes(task.id)) await runTask(task, tools);

    // ---- report ----
    const md = report({ info, tools, tasks, base, notes });
    if (!has('no-write')) {
      fs.writeFileSync(path.join(HERE, TASKS ? 'results-partial.md' : 'results.md'), md);
      fs.writeFileSync(path.join(HERE, TASKS ? 'results-partial.json' : 'results.json'), JSON.stringify({ info, results, notes }, (k, v) => (v instanceof Set ? [...v] : (k === 'out' ? undefined : v)), 1));
    }
    process.stdout.write(md);
  } finally {
    await cleanup();
    srv.close();
  }
}

const FIELDS = [
  ['#name', 'Alice Tester'], ['#email', 'alice@example.com'], ['#phone', '555-0142'],
  ['#company', 'Fern Studio'], ['#message', 'Hello from the bench, please reply'],
];

// ---------- report ----------
function report({ info, tools, tasks, base, notes }) {
  const L = [];
  const cell = (task, t) => {
    const s = results[task.id]?.perTool[t.id];
    if (!s || (!s.times.length && !s.fail)) return 'n/a';
    if (!s.times.length) return `failed (${s.fail})`;
    const base = `${fmt(median(s.times))} / ${fmt(p90(s.times))}`;
    return s.fail ? `${base} (${s.fail} failed)` : base;
  };
  L.push('# surf benchmark results', '');
  L.push(`Date: ${info.date}`);
  L.push(`Machine: ${info.cpu}, ${info.cores} threads, ${info.ram} RAM, ${info.os}`);
  L.push(`Chrome: ${info.chrome} (same binary for every tool). Node: ${info.node}.`);
  L.push(`Tools: ${tools.map((t) => `${t.name}${info.versions[t.name] ? ` (${info.versions[t.name]})` : ''}`).join('; ')}.`);
  L.push(`Runs: ${N_WARM} per warm task, ${N_COLD} per cold task and for cold Playwright; flows are capped at 10. Cells are median / p90 in milliseconds.`);
  L.push('');
  L.push('## How it was measured', '');
  L.push('- Each number is wall time from spawning the CLI process to its exit, which is what an agent waits for. Setup calls (stop, open before a click) are not timed.');
  L.push('- Tasks with several calls (5a, 7a) report the sum of the timed calls. Between-call time in a real agent loop is not counted.');
  L.push('- Fixtures are served from a local node:http server (random port, no-store). Page: `form.html` (5 fields, a button that does not navigate, filler text), `index.html` (tiny), `heavy.html` (generated, ' + `${info.heavy.elements} elements, ${(info.heavy.bytes / 1024).toFixed(0)} KB).`);
  L.push('- Targets are CSS selectors (`#name`), so no tool pays for a ref lookup. agent-browser is called through its native binary, not the npm shim.');
  L.push('- "cold Playwright" launches a fresh headless Chrome with playwright-core for every step, loads the page, does one action and closes. State does not survive a step, so its fill and flow rows measure cost only, not a working form submit.');
  L.push('- Task 1 stops the daemon before every run, so it includes daemon start and Chrome launch. Everything else runs against a warm browser.');
  L.push('- The machine was shared with other work while this ran, so treat differences under 10 percent as noise.');
  L.push('');

  // timing table
  L.push('## Timing', '');
  L.push(`| Task | ${tools.map((t) => t.name).join(' | ')} |`);
  L.push(`|---|${tools.map(() => '---').join('|')}|`);
  for (const task of tasks) {
    if (task.variantTask) continue;
    L.push(`| ${task.label} | ${tools.map((t) => cell(task, t)).join(' | ')} |`);
  }
  // variants as rows
  const vt = results.t3b;
  if (vt) {
    const vmap = new Map();
    for (const t of tools) for (const s of vt.perTool[t.id]?.samples || []) for (const v of s.variants || []) {
      const e = vmap.get(v.label) || { label: v.label, tool: t.id, times: [], chars: v.chars };
      e.times.push(v.ms); vmap.set(v.label, e);
    }
    for (const e of vmap.values()) {
      L.push(`| 3b. ${e.label} (heavy fixture) | ${tools.map((t) => (t.id === e.tool ? `${fmt(median(e.times))} / ${fmt(p90(e.times))}` : '')).join(' | ')} |`);
    }
  }
  L.push('');

  // sizes
  L.push('## Snapshot size', '');
  L.push('Characters on stdout and approximate tokens (chars / 4). For cold Playwright the snapshot is `locator("body").ariaSnapshot()`.');
  L.push('');
  L.push('| Page / command | Chars | Approx tokens | Note |');
  L.push('|---|---|---|---|');
  const sizeRows = [];
  for (const [tid, label] of [['t3', `heavy fixture (${info.heavy.elements} elements)`], ['t3c', 'en.wikipedia.org/wiki/Web_browser']]) {
    for (const t of tools) {
      const s = results[tid]?.perTool[t.id];
      if (!s?.samples.length) continue;
      const chars = Math.round(median(s.samples.map((x) => x.out.length)));
      const trunc = s.samples[0].out.includes('truncated at') ? 'truncated by default cap (15000 chars)' : '';
      sizeRows.push(`| ${t.name}, ${label} | ${fmt(chars)} | ${fmt(chars / 4)} | ${trunc} |`);
    }
  }
  if (vt) {
    const seen = new Set();
    for (const t of tools) for (const s of vt.perTool[t.id]?.samples || []) for (const v of s.variants || []) {
      if (seen.has(v.label)) continue; seen.add(v.label);
      sizeRows.push(`| ${v.label}, heavy fixture | ${fmt(v.chars)} | ${fmt(v.chars / 4)} | |`);
    }
  }
  L.push(...sizeRows, '');

  // flow step breakdown
  const f = results.t7;
  if (f) {
    L.push('## Flow step medians (7a), ms', '');
    L.push(`| Step | ${tools.map((t) => t.name).join(' | ')} |`);
    L.push(`|---|${tools.map(() => '---').join('|')}|`);
    const names = ['open', 'snap', 'fill 1', 'fill 2', 'fill 3', 'click', 'wait 200ms', 'snap', 'scroll', 'screenshot'];
    names.forEach((nm, k) => {
      L.push(`| ${k + 1}. ${nm} | ${tools.map((t) => { const ss = (f.perTool[t.id]?.samples || []).map((x) => x.steps?.[k]).filter((x) => x !== undefined); return ss.length ? fmt(median(ss)) : 'n/a'; }).join(' | ')} |`);
    });
    L.push('');
  }

  // computer use estimate
  L.push('## Context cost versus computer use (estimate)', '');
  L.push('This section is an estimate, not a measurement. A computer-use agent looks at a screenshot to decide each step. A 1280x800 PNG costs roughly 1,300 to 1,600 image tokens for Claude (about 1,450 used here). A text agent reads the snapshot or the short reply instead.');
  L.push('');
  const surf = tools.find((t) => t.id === 'surf-node') || tools[0];
  const heavyTok = (id) => { const s = results.t3?.perTool[id]; return s?.samples.length ? Math.round(median(s.samples.map((x) => x.out.length)) / 4) : null; };
  const wikiTok = (id) => { const s = results.t3c?.perTool[id]; return s?.samples.length ? Math.round(median(s.samples.map((x) => x.out.length)) / 4) : null; };
  const flowTok = (id) => { const s = results.t7?.perTool[id]; return s?.samples.length ? Math.round(median(s.samples.map((x) => x.chars || 0)) / 4) : null; };
  L.push('| Case | Computer use (screenshot per step) | Text snapshot tools (measured chars / 4) |');
  L.push('|---|---|---|');
  const ids = tools.filter((t) => t.kind !== 'cold');
  const per = (fn) => ids.map((t) => `${t.name}: ${fn(t.id) === null ? 'n/a' : fmt(fn(t.id))}`).join('; ');
  L.push(`| One look at the heavy fixture | 1,300 to 1,600 | ${per(heavyTok)} |`);
  L.push(`| One look at Wikipedia (Web browser) | 1,300 to 1,600 | ${per(wikiTok)} |`);
  L.push(`| 10-step flow (7a), all output read | 13,000 to 16,000 (10 screenshots) | ${per(flowTok)} |`);
  L.push('');
  L.push('Reading the table: a screenshot has a flat cost no matter how complex the page is, but it carries no element handles, so each click still needs coordinates guessed from pixels, and text in the image is read by vision. A snapshot costs more on a dense page and much less on a simple one, and it is exact text. Note that the default surf snapshot is capped at 15,000 characters (about 3,750 tokens), so on a large page it trades completeness for a bounded cost, while an uncapped snapshot of the same page can cost several times a screenshot. The flow row counts everything the text tools printed during the 10 steps, including both snapshots; the final screenshot step prints only a file path.');
  L.push('');

  if (notes.length) { L.push('## Notes from the run', '', ...notes.map((n) => `- ${n}`), ''); }
  const fails = [];
  for (const task of tasks) for (const t of tools) {
    const s = results[task.id]?.perTool[t.id];
    if (s?.fail) fails.push(`- ${task.label} / ${t.name}: ${s.fail} failed run(s). ${[...s.notes].join('; ')}`);
  }
  if (fails.length) { L.push('## Failed runs', '', ...fails, ''); }
  return L.join('\n');
}

main().catch((e) => { console.error(e); process.exitCode = 1; });
