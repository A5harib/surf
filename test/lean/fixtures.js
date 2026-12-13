// Deterministic multi-origin local HTTP fixture servers for lean-chrome benchmarks.
// Spins up N servers on 127.0.0.1 .. 127.0.0.N so Chrome Site Isolation treats each as a distinct origin.
import http from 'node:http';

// Minimal valid 256x256 uncompressed-ish PNG (solid pattern) generated once for image memory tests.
function makeBmp(w = 512, h = 512) {
  // 24-bit BMP: simple, zero-dependency, decodes to w*h*4 bytes (1 MB for 512x512) in Blink image cache.
  const rowSize = Math.ceil((w * 3) / 4) * 4;
  const imgSize = rowSize * h;
  const buf = Buffer.alloc(54 + imgSize);
  buf.write('BM', 0);
  buf.writeUInt32LE(54 + imgSize, 2);
  buf.writeUInt32LE(54, 10);
  buf.writeUInt32LE(40, 14);
  buf.writeInt32LE(w, 18);
  buf.writeInt32LE(h, 22);
  buf.writeUInt16LE(1, 26);
  buf.writeUInt16LE(24, 28);
  buf.writeUInt32LE(imgSize, 34);
  for (let y = 0; y < h; y++) {
    const off = 54 + y * rowSize;
    for (let x = 0; x < w; x++) {
      buf[off + x * 3] = (x * 3 + y) & 255;
      buf[off + x * 3 + 1] = (y * 5 + x) & 255;
      buf[off + x * 3 + 2] = ((x ^ y) * 7) & 255;
    }
  }
  return buf;
}

const HERO_BMP = makeBmp(640, 480); // ~1.2 MB decoded RGBA bitmap per unique URL

const TINY_HTML = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Tiny Page</title></head><body><h1>Tiny Bench Page</h1><p>Deterministic minimal page.</p><a href="/form.html">Go to form</a></body></html>`;

const FORM_HTML = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Form Page</title>
<style>body{font:14px/1.4 sans-serif;margin:20px}label{display:block;margin:6px 0}input{padding:4px 8px;width:240px}</style>
</head><body>
<h1>Bench Form</h1>
<form id="f" method="get" action="/done.html">
  <label>Name <input id="name" name="name" type="text" autocomplete="name"></label>
  <label>Email <input id="email" name="email" type="email" autocomplete="username"></label>
  <label>Password <input id="password" name="password" type="password" autocomplete="current-password"></label>
  <label>Company <input id="company" name="company" type="text"></label>
  <button id="bump" type="button" onclick="document.getElementById('cnt').textContent = ++window._c">Count</button>
  <span id="cnt">0</span>
  <button id="submit" type="submit">Submit</button>
</form>
<script>window._c = 0;</script>
</body></html>`;

const DONE_HTML = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Submitted</title></head><body><h1>Form Submitted</h1></body></html>`;

function buildHeavyHtml() {
  const out = [
    '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Heavy Page</title>',
    '<style>body{font:14px/1.4 sans-serif;margin:0}table{border-collapse:collapse}td,th{border:1px solid #ddd;padding:3px 6px}.card{display:inline-block;width:210px;margin:4px;padding:6px;border:1px solid #ccc}</style>',
    '</head><body><main><h1>Heavy DOM Page</h1>',
  ];
  for (let t = 0; t < 4; t++) {
    out.push(`<table><thead><tr><th>ID</th><th>Title</th><th>Status</th><th>Action</th></tr></thead><tbody>`);
    for (let r = 0; r < 50; r++) {
      out.push(`<tr><td>${t}-${r}</td><td><a href="/item/${t}/${r}">Item ${t} row ${r}</a></td><td>${r % 2 ? 'active' : 'paused'}</td><td><button type="button">Edit</button></td></tr>`);
    }
    out.push('</tbody></table>');
  }
  for (let c = 0; c < 120; c++) {
    out.push(`<div class="card"><h3>Card ${c}</h3><p>Summary content for card number ${c} with interactive control.</p><button type="button">Open ${c}</button></div>`);
  }
  out.push('</main></body></html>');
  return out.join('\n');
}
const HEAVY_HTML = buildHeavyHtml();

function buildAppHtml(originIdx) {
  // Realistic modern web app tab: DOM nodes, 2 images, JS heap allocation (~2 MB),
  // CSS animation + 100ms timer (like dashboards, feeds, chat apps, news sites).
  const items = [];
  for (let i = 0; i < 150; i++) {
    items.push(`<div class="row" data-i="${i}"><span class="dot"></span><a href="/post/${i}">Feed entry ${originIdx}-${i}</a> <button type="button">Like</button></div>`);
  }
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>App Origin ${originIdx}</title>
<style>
  body { font: 14px/1.4 system-ui, sans-serif; margin: 12px; }
  .dot { display: inline-block; width: 8px; height: 8px; border-radius: 50%; background: #3b82f6; animation: pulse 1.2s infinite; }
  @keyframes pulse { 0% { opacity: 1; transform: scale(1); } 50% { opacity: 0.3; transform: scale(1.2); } 100% { opacity: 1; transform: scale(1); } }
  .row { padding: 4px 0; border-bottom: 1px solid #eee; }
</style>
</head><body>
<h1>App ${originIdx}</h1>
<div id="clock">0</div>
<img src="/hero.bmp?o=${originIdx}&a=1" width="320" height="240" alt="hero 1">
<img src="/hero.bmp?o=${originIdx}&a=2" width="320" height="240" alt="hero 2">
<div id="feed">${items.join('')}</div>
<script>
  // Typical SPA in-memory store (~2 MB strings/objects) + background ticker.
  window.__appStore = Array.from({ length: 4000 }, (_, i) => ({
    id: i,
    origin: ${originIdx},
    title: 'Record ' + i + ' ' + 'x'.repeat(180),
    tags: ['alpha', 'beta', 'gamma'],
  }));
  let ticks = 0;
  setInterval(() => {
    ticks++;
    const el = document.getElementById('clock');
    if (el) el.textContent = String(ticks);
    // Light work similar to analytics/state reconciliation in an active web app.
    let s = 0;
    for (let i = 0; i < 2000; i++) s += (i * ticks) & 255;
    window.__lastChecksum = s;
  }, 100);
</script>
</body></html>`;
}

export async function startFixtureCluster(count = 8) {
  const servers = [];
  const origins = [];
  for (let i = 0; i < count; i++) {
    const host = `127.0.0.${i + 1}`;
    const appHtml = buildAppHtml(i + 1);
    const srv = http.createServer((req, res) => {
      const u = new URL(req.url, `http://${host}`);
      if (u.pathname === '/tiny.html' || u.pathname === '/') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        res.end(TINY_HTML);
      } else if (u.pathname === '/form.html') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        res.end(FORM_HTML);
      } else if (u.pathname === '/done.html') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        res.end(DONE_HTML);
      } else if (u.pathname === '/heavy.html') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        res.end(HEAVY_HTML);
      } else if (u.pathname === '/app.html') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        res.end(appHtml);
      } else if (u.pathname === '/hero.bmp') {
        res.writeHead(200, { 'content-type': 'image/bmp', 'cache-control': 'no-store' });
        res.end(HERO_BMP);
      } else {
        res.writeHead(404);
        res.end('not found');
      }
    });
    await new Promise((resolve, reject) => {
      srv.once('error', reject);
      srv.listen(0, host, resolve);
    });
    const { port } = srv.address();
    servers.push(srv);
    origins.push(`http://${host}:${port}`);
  }
  return {
    origins,
    close: async () => {
      await Promise.all(servers.map((s) => new Promise((r) => s.close(r))));
    },
  };
}
