// End-to-end test for the agent ergonomics commands: wait --change, screenshot --full lazy scroll and --hide,
// snap --grep / --within, list, has, eval --file and run <file.surf>. Own fixture server, own temp SURF_HOME.
//   node test/ergonomics/run.js
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import zlib from 'node:zlib';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const CLI = path.join(ROOT, 'bin', 'surf.js');
const HOME = path.join(os.tmpdir(), `surf-ergo-test-${process.pid}`);
const TMP = path.join(HOME, 'files');
fs.mkdirSync(TMP, { recursive: true });
const ENV = { ...process.env, SURF_HOME: HOME, SURF_SESSION: '', SURF_PROFILE: '' };

// 8x8 green PNG for the lazy images.
const chunk = (type, data) => {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(zlib.crc32(td) >>> 0);
  return Buffer.concat([len, td, crc]);
};
const PNG = (() => {
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(8, 0); ihdr.writeUInt32BE(8, 4); ihdr[8] = 8; ihdr[9] = 2;
  const raw = Buffer.concat(Array.from({ length: 8 }, () => Buffer.from([0, ...Array.from({ length: 8 }, () => [0, 160, 0]).flat()])));
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
})();

const PAGES = {
  '/': `<!doctype html><title>Home</title>
<nav><a href="/a">Alpha</a> <a href="/b">Beta</a></nav>
<main>
  <h1 id="title">Welcome back</h1>
  <h2>Orders</h2>
  <ul><li>Order 1001 shipped</li><li>Order 1002 pending</li></ul>
  <form aria-label="Search"><input placeholder="Find an order" name="q"><button>Search</button></form>
  <h2>Account</h2>
  <p>Signed in as ada@example.com</p>
</main>
<p id="ghost" style="display:none">Hidden secret</p>`,
  '/nomain': `<!doctype html><title>No main</title><h1>Plain page</h1><p>Only body here</p><button>Press</button>`,
  '/list': `<!doctype html><title>List</title>
<a class="item" href="/p/1"><img src="/img.png" alt="first pic"> First item</a>
<a class="item" href="/p/2">  Second
   item </a>
<a class="item" href="/p/3" title="third">Third item</a>
<a class="other" href="/x">Other</a>`,
  '/change': `<!doctype html><title>Change</title>
<h1>Changes</h1>
<button id="load" onclick="setTimeout(() => fetch('/api/data').then(r => r.json()).then(d => { for (const t of d) { const li = document.createElement('li'); li.textContent = t; document.getElementById('out').append(li); } }), 400)">Load</button>
<button id="go" onclick="setTimeout(() => { location.href = '/list'; }, 400)">Go</button>
<button id="quick" onclick="document.getElementById('out').insertAdjacentHTML('beforeend', '<li>instant one</li><li>instant two</li>')">Quick</button>
<button id="noop">Nothing</button>
<ul id="out"></ul>`,
  '/lazy': `<!doctype html><title>Lazy</title><style>body{margin:0} .spacer{height:2600px;background:#eee}</style>
<h1>Top</h1><div class="spacer"></div>
<img id="l1" loading="lazy" src="/img.png?1" width="80" height="80" alt="lazy one">
<div class="spacer"></div>
<img id="l2" loading="lazy" src="/img.png?2" width="80" height="80" alt="lazy two">`,
  '/overlay': `<!doctype html><title>Overlay</title><style>body{margin:0;background:#fff} .cookie{position:fixed;inset:0;background:rgb(255,0,0);z-index:9}</style>
<h1>Under the banner</h1><div class="cookie">Accept cookies</div>`,
  '/next': `<!doctype html><title>Next dev</title><style>body{margin:0;background:#fff} nextjs-portal{position:fixed;inset:0;background:rgb(0,0,255);display:block;z-index:9}</style>
<h1>App</h1><nextjs-portal></nextjs-portal>`,
  '/a': '<!doctype html><title>A</title><h1>Page A</h1>',
};

const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  if (u.pathname === '/img.png') { setTimeout(() => { res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' }); res.end(PNG); }, 50); return; }
  if (u.pathname === '/api/data') { setTimeout(() => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(['row one', 'row two', 'row three'])); }, 250); return; }
  const body = PAGES[u.pathname] ?? PAGES[u.pathname.replace(/^\/p\/\d+$/, '/a')];
  res.writeHead(body ? 200 : 404, { 'content-type': 'text/html; charset=utf-8' });
  res.end(body || 'not found');
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const U = `http://127.0.0.1:${server.address().port}`;

function surf(argv) {
  return new Promise((resolve) => {
    execFile(process.execPath, [CLI, ...argv, '--json'], { env: ENV, maxBuffer: 1 << 24, timeout: 120000 }, (err, stdout, stderr) => {
      let r;
      try { r = JSON.parse(stdout); } catch { r = { ok: false, error: `unparseable output: ${stdout.slice(0, 200)} ${stderr.slice(0, 200)}` }; }
      r = Array.isArray(r) ? r[r.length - 1] : r;
      r.exit = err ? err.code : 0;
      resolve(r);
    });
  });
}
// Plain text output, no --json: what a person or an agent sees on stdout.
function txt(argv) {
  return new Promise((resolve, reject) => {
    execFile(process.execPath, [CLI, ...argv], { env: ENV, maxBuffer: 1 << 24, timeout: 120000 }, (err, stdout, stderr) => {
      if (err) reject(new Error(`${argv.join(' ')} failed: ${stderr.trim() || err.message}`));
      else resolve(stdout.replace(/\r?\n$/, ''));
    });
  });
}
const split = (line) => (line.match(/"(?:[^"\\]|\\.)*"|\S+/g) || []).map((w) => (w.startsWith('"') ? JSON.parse(w) : w));
const S = (cmd) => surf(Array.isArray(cmd) ? cmd : split(cmd));

let pass = 0, failed = 0;
const failures = [];
async function test(name, fn) {
  try { await fn(); pass++; console.log(`  ok   ${name}`); }
  catch (e) { failed++; failures.push(name); console.log(`  FAIL ${name}\n       ${String(e.message).split('\n').join('\n       ')}`); }
}
const must = (r, msg = '') => { if (!r.ok) throw new Error(`${msg} command failed: ${r.error}`); if (r.exit) throw new Error(`${msg} exit code ${r.exit} on success`); return r.out; };
const has = (s, sub, msg = '') => { if (!String(s).includes(sub)) throw new Error(`${msg} expected ${JSON.stringify(String(s).slice(0, 600))} to contain ${JSON.stringify(sub)}`); };
const hasNot = (s, sub, msg = '') => { if (String(s).includes(sub)) throw new Error(`${msg} expected ${JSON.stringify(String(s).slice(0, 600))} not to contain ${JSON.stringify(sub)}`); };
const eq = (a, b, msg = '') => { if (a !== b) throw new Error(`${msg} expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`); };
const errOf = (r) => { if (r.ok) throw new Error(`expected an error, got ok: ${JSON.stringify(r.out).slice(0, 300)}`); if (!r.exit) throw new Error('error but exit code 0'); return r.error; };
const out = async (cmd) => must(await S(cmd), Array.isArray(cmd) ? cmd.join(' ') : cmd);

// Minimal PNG reader (8-bit RGB/RGBA, non-interlaced): the colour at (x, y).
function pixel(file, x, y) {
  const b = fs.readFileSync(file);
  let p = 8, w = 0, h = 0, ct = 0;
  const idat = [];
  while (p < b.length) {
    const len = b.readUInt32BE(p), type = b.toString('ascii', p + 4, p + 8), data = b.subarray(p + 8, p + 8 + len);
    if (type === 'IHDR') { w = data.readUInt32BE(0); h = data.readUInt32BE(4); ct = data[9]; if (data[8] !== 8 || data[12]) throw new Error('unsupported png'); }
    if (type === 'IDAT') idat.push(data);
    p += 12 + len;
  }
  const bpp = ct === 6 ? 4 : ct === 2 ? 3 : 0;
  if (!bpp) throw new Error(`unsupported png colour type ${ct}`);
  const raw = zlib.inflateSync(Buffer.concat(idat)), stride = w * bpp;
  const rows = [];
  let prev = Buffer.alloc(stride);
  for (let r = 0; r < h; r++) {
    const f = raw[r * (stride + 1)], line = Buffer.from(raw.subarray(r * (stride + 1) + 1, (r + 1) * (stride + 1)));
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? line[i - bpp] : 0, up = prev[i], c = i >= bpp ? prev[i - bpp] : 0;
      const pa = Math.abs(up - c), pb = Math.abs(a - c), pc = Math.abs(a + up - 2 * c);
      line[i] = (line[i] + [0, a, up, (a + up) >> 1, pa <= pb && pa <= pc ? a : pb <= pc ? up : c][f]) & 255;
    }
    rows.push(line); prev = line;
  }
  const o = x * bpp;
  return [...rows[Math.min(y, h - 1)].subarray(o, o + 3)];
}

console.log(`fixture at ${U}, SURF_HOME ${HOME}\n`);
try {
  must(await S(['open', `${U}/`]));

  await test('snap --grep keeps matches with their landmark and heading context', async () => {
    const s = await out(['snap', '--grep', 'order 100']);
    has(s, '(grep "order 100": 2 matching lines)');
    has(s, 'Order 1001 shipped');
    has(s, 'Order 1002 pending');
    has(s, '[h2] Orders', 'nearest heading kept');
    has(s, '[main]', 'enclosing landmark kept');
    hasNot(s, 'Signed in as', 'unrelated lines dropped');
    const r = await out(['snap', '--grep', '/ada@\\w+\\.com/']);
    has(r, 'ada@example.com');
    has(r, '[h2] Account');
    has(await out(['snap', '--grep', 'zebra']), 'no lines match "zebra"');
    has(errOf(await S(['snap', '--grep', '/([/'])), 'invalid --grep regex');
  });

  await test('snap --within scopes, and falls back to body with a note', async () => {
    const s = await out(['snap', '--within', 'form']);
    has(s, 'Find an order');
    hasNot(s, 'Welcome back');
    must(await S(['open', `${U}/nomain`]));
    const b = await out(['snap', '--within', 'main']);
    has(b, 'note: "main" not found, snapped body');
    has(b, 'Plain page');
    has(errOf(await S(['snap', '#nope-not-here'])), 'no element matches', 'a plain selector still fails loudly');
  });

  await test('list prints one line per element with requested attributes', async () => {
    must(await S(['open', `${U}/list`]));
    const l = (await txt(['list', 'a.item', '--attr', 'href,title'])).split('\n');
    eq(l.length, 3);
    eq(l[0], `First item | href=${U}/p/1`, 'text then absolute href');
    eq(l[1], `Second item | href=${U}/p/2`, 'whitespace collapsed');
    eq(l[2], `Third item | href=${U}/p/3 | title=third`);
    has(await txt(['list', 'img', '--attr', 'alt,src']), `first pic | alt=first pic | src=${U}/img.png`);
    const m = await txt(['list', 'a', '--max', '2']);
    has(m, '… 2 more (4 match)');
    eq(await txt(['list', '.none']), '(no elements match ".none")');
    const j = await out(['list', 'a.item', '--attr', 'href']); // surf() adds --json: the rows come back as data
    if (!Array.isArray(j) || j.length !== 3 || j[2].href !== `${U}/p/3`) throw new Error(`bad --json: ${JSON.stringify(j)}`);
    has(errOf(await S(['list'])), 'usage: surf list');
  });

  await test('has: yes / not found, text or selector', async () => {
    must(await S(['open', `${U}/`]));
    eq(await out(['has', 'welcome BACK']), 'yes', 'text is case-insensitive');
    eq(await out(['has', '#title']), 'yes', 'selector by prefix');
    eq(await out(['has', 'h2', '--selector']), 'yes', 'selector by flag');
    eq(await out(['has', 'Signed in as', '--quiet']), '');
    has(errOf(await S(['has', 'Hidden secret'])), 'not found: Hidden secret', 'hidden text does not count');
    has(errOf(await S(['has', '#ghost'])), 'not found: #ghost', 'hidden element does not count');
    has(errOf(await S(['has', '.missing'])), 'not found: .missing');
  });

  await test('eval --file reads the code from a file', async () => {
    const f = path.join(TMP, 'probe.js');
    fs.writeFileSync(f, 'const h = document.querySelector("h1");\nreturn h.textContent + " / " + document.title;');
    eq(await out(['eval', '--file', f]), 'Welcome back / Home');
  });

  await test('wait --change reports a DOM change that lands after the click', async () => {
    must(await S(['open', `${U}/change`]));
    must(await S(['click', '#load']));
    const w = await out(['wait', '--change', '--timeout', '5000']);
    has(w, 'changed: dom');
    eq(await out(['has', 'row three']), 'yes', 'the whole change settled before the reply');
  });

  await test('wait --change reports a change that already landed during the action', async () => {
    must(await S(['click', '#quick']));
    const w = await out(['wait', '--change', '--timeout', '3000']);
    has(w, 'changed: dom');
    has(w, 'since the last action');
  });

  await test('wait --change follows a delayed navigation', async () => {
    must(await S(['click', '#go']));
    const w = await out(['wait', '--change', '--timeout', '5000']);
    has(w, `changed: url -> 127.0.0.1:${server.address().port}/list`);
    eq(await out(['get', 'title']), 'List');
  });

  await test('wait --change times out when nothing changes', async () => {
    must(await S(['open', `${U}/change`]));
    must(await S(['click', '#noop']));
    const t0 = Date.now();
    has(errOf(await S(['wait', '--change', '--timeout', '800'])), 'no change after 0.8s');
    if (Date.now() - t0 > 6000) throw new Error('timeout not honoured');
  });

  await test('screenshot --full scrolls lazy images in, then back to top', async () => {
    must(await S(['open', `${U}/lazy`]));
    eq(await out(['eval', 'document.getElementById("l2").complete && document.getElementById("l2").naturalWidth > 0']), 'false', 'lazy image not loaded before');
    const f = path.join(TMP, 'lazy.png');
    eq(await out(['screenshot', f, '--full']), f);
    eq(await out(['eval', '[...document.images].every((i) => i.complete && i.naturalWidth > 0)']), 'true', 'lazy images loaded');
    eq(await out(['eval', 'scrollY']), '0', 'scrolled back to top');
    if (fs.statSync(f).size < 100) throw new Error('empty screenshot');
  });

  await test('screenshot --full --no-scroll leaves lazy images alone', async () => {
    must(await S(['open', `${U}/lazy`]));
    must(await S(['screenshot', path.join(TMP, 'lazy2.png'), '--full', '--no-scroll']));
    eq(await out(['eval', 'document.getElementById("l2").complete && document.getElementById("l2").naturalWidth > 0']), 'false');
  });

  await test('screenshot --hide removes an overlay from the picture and restores it', async () => {
    must(await S(['open', `${U}/overlay`]));
    const a = path.join(TMP, 'with.png'), b = path.join(TMP, 'without.png');
    must(await S(['screenshot', a]));
    eq(pixel(a, 20, 300).join(','), '255,0,0', 'banner in the plain shot');
    must(await S(['screenshot', b, '--hide', '.cookie, .not-there']));
    eq(pixel(b, 20, 300).join(','), '255,255,255', 'banner hidden in the --hide shot');
    eq(await out(['is', 'visible', '.cookie']), 'true', 'banner restored after the shot');
    eq(await out(['eval', 'document.querySelector(".cookie").getAttribute("style")']), 'null', 'no inline style left behind');
  });

  await test('on localhost the Next.js dev overlay is hidden unless --keep-overlays', async () => {
    must(await S(['open', `${U}/next`]));
    const a = path.join(TMP, 'next.png'), b = path.join(TMP, 'next-keep.png');
    must(await S(['screenshot', a]));
    eq(pixel(a, 20, 300).join(','), '255,255,255', 'portal hidden by default');
    must(await S(['screenshot', b, '--keep-overlays']));
    eq(pixel(b, 20, 300).join(','), '0,0,255', 'portal kept with --keep-overlays');
  });

  await test('run: a .surf script with vars and expectations passes', async () => {
    const f = path.join(TMP, 'ok.surf');
    fs.writeFileSync(f, [
      '# login-free smoke test',
      '',
      'open {{base}}/',
      'expect title "home"',
      'expect text "Welcome back"',
      'expect has "#title"',
      'expect not "Invalid password"',
      'fill "input[name=q]" "{{query}}"',
      'expect url "*127.0.0.1*"',
      'click "text=Alpha"',
      'expect url "*/a"',
      'get text h1',
    ].join('\n'));
    const r = await out(['run', f, '--var', `base=${U}`, 'query=order 1001']);
    has(r, 'ok.surf: 10/10 steps passed');
    has(r, 'ok     3  open');
    has(r, '-> Page A', 'last step output summarised');
  });

  await test('run: drift fails loudly with the line number', async () => {
    const f = path.join(TMP, 'drift.surf');
    fs.writeFileSync(f, `open ${U}/\nexpect text "Welcome back"\nexpect text "Goodbye" --timeout 300\nclick "text=Alpha"\n`);
    const e = errOf(await S(['run', f]));
    has(e, 'drift.surf line 3 failed: expect text "Goodbye" failed after 300ms');
    has(e, '2 of 4 steps passed before it');
    eq(await out(['get', 'title']), 'Home', 'the steps after the failure did not run');
  });

  await test('run --continue runs every step and still exits 1', async () => {
    const f = path.join(TMP, 'cont.surf');
    fs.writeFileSync(f, `open ${U}/\nexpect url "*/nowhere*" --timeout 200\nclick "text=Alpha"\nexpect text "Page A"\n`);
    const e = errOf(await S(['run', f, '--continue']));
    has(e, '3/4 steps passed');
    has(e, 'line 2 (expect url');
    eq(await out(['get', 'title']), 'A');
  });

  await test('run: undefined vars and bad lines fail before anything runs; --dry-run lists steps', async () => {
    const f = path.join(TMP, 'bad.surf');
    fs.writeFileSync(f, 'open {{base}}/list\nexpect sometimes "x"\nfrobnicate now\nrun other.surf\n');
    must(await S(['open', `${U}/`]));
    const e = errOf(await S(['run', f]));
    has(e, 'nothing ran');
    has(e, 'line 1: undefined variable {{base}}');
    has(e, 'line 2: unknown expectation "sometimes"');
    has(e, 'line 3: unknown command "frobnicate"');
    has(e, 'line 4: "run" is not allowed inside a script');
    eq(await out(['get', 'title']), 'Home', 'nothing navigated');
    const g = path.join(TMP, 'dry.surf');
    fs.writeFileSync(g, '# c\nopen {{base}}/list\nexpect has "a.item"\n');
    const d = await out(['run', g, '--var', `base=${U}`, '--dry-run']);
    has(d, 'dry.surf: 2 steps, dry run');
    has(d, `  2  open ${U}/list`);
    eq(await out(['get', 'title']), 'Home', 'dry run did not navigate');
    has(errOf(await S(['run', path.join(TMP, 'missing.surf')])), 'cannot read script');
  });
} finally {
  await S('stop');
  server.close();
}

console.log(`\n${pass} passed, ${failed} failed${failed ? `: ${failures.join(', ')}` : ''}`);
try { fs.rmSync(HOME, { recursive: true, force: true, maxRetries: 5 }); } catch {}
process.exit(failed ? 1 : 0);
