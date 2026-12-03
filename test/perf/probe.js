// Action-path probe. Spawns its own Chrome (profile under $TEMP/surf-perf), connects the way the
// daemon does (connectOverCDP, same init script, same page hooks) and times the pieces of a click
// and a fill. Run: node test/perf/probe.js [click|cdp|fill|settle|all] [--n 30]
// NOTES (Phase 1, quiet-machine medians, ms). Old click act ~95: resolveRef 2.4, PROBE 1.6, Playwright click 33 (two-frame
// stability check ~30; force:true is 8), settle 63 (50 quiet + round trips), BLOCKERS 2, dispose 2.4. Old fill ~77: Playwright
// fill 15 + settle 63. agent-browser (Rust, direct CDP: DOM.scrollIntoViewIfNeeded, DOM.getBoxModel, Input.dispatchMouseEvent,
// Input.insertText) has no stability wait and no settle, so a click is ~3 round trips. Fast path (fastact.js): click ~30, fill ~7-10,
// nav submit ~75 from click to loaded. Real daemon, patched copy: click 109->39, fill 93->12, batch 5 fills+submit 863->160 daemon.
// Make patch: node test/perf/make-patch.js. Known trade-off: effects that land >20ms after the click without a DOM change or request
// (setTimeout 120 renders) are not awaited; the old path caught them only by accident of being slow.
// Touches nothing but $TEMP/surf-perf.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { spawn, execFileSync } from 'node:child_process';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const FIX = path.join(ROOT, 'test', 'bench', 'fixtures');
const HOME = path.join(process.env.TEMP || os.tmpdir(), 'surf-perf');
const PROFILE = path.join(HOME, 'profile');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const argv = process.argv.slice(2);
const MODE = argv.find((a) => !a.startsWith('--') && !/^\d+$/.test(a)) || 'all';
const N = Number(argv[argv.indexOf('--n') + 1]) || 30;

const { chromium } = await import('playwright-core');
const snap = await import(pathToFileURL(path.join(ROOT, 'src', 'snapshot.js')).href);

// ---------- fixtures ----------
const EXTRA = {
  '/anim.html': `<!doctype html><button id=b style="position:relative;animation:mv 2s infinite alternate" onclick="document.title='hit'">Move</button><style>@keyframes mv{from{left:0}to{left:300px}}</style>`,
  '/blank.html': `<!doctype html><a id=l href="/index.html" target=_blank>new tab</a>`,
  '/alert.html': `<!doctype html><button id=b onclick="alert('hi');document.title='after'">alert</button>`,
  '/fetch.html': `<!doctype html><button id=b onclick="fetch('/slow').then(r=>r.text()).then(t=>document.getElementById('o').textContent=t)">go</button><div id=o></div>`,
  '/timer.html': `<!doctype html><button id=b onclick="setTimeout(()=>document.getElementById('o').textContent='late',120)">go</button><div id=o></div>`,
  '/covered.html': `<!doctype html><button id=b onclick="document.title='hit'" style="position:absolute;top:10px;left:10px">x</button><div id=cv style="position:fixed;inset:0;background:#fff8" ></div><script>setTimeout(()=>cv.remove(),300)</script>`,
  '/nav.html': `<!doctype html><a id=l href="/index.html">go</a><form action="/thanks.html"><input name=a id=a><button id=s>Send</button></form>`,
  '/spa.html': `<!doctype html><button id=b onclick="history.pushState({},'','/spa-next');document.getElementById('o').textContent='routed'">route</button><div id=o></div>`,
  '/zero.html': `<!doctype html><button id=b onclick="setTimeout(()=>document.getElementById('o').textContent='z',0)">go</button><div id=o></div>`,
  '/raf.html': `<!doctype html><button id=b onclick="requestAnimationFrame(()=>requestAnimationFrame(()=>document.getElementById('o').textContent='raf'))">go</button><div id=o></div>`,
  '/loc.html': `<!doctype html><button id=b onclick="setTimeout(()=>location.href='/index.html',0)">go</button>`,
  '/far.html': `<!doctype html><div style="height:3000px">tall</div><button id=b onclick="document.title='far'">far</button><div style="height:800px"></div>`,
  '/dl.html': `<!doctype html><a id=a href="/dl" download>dl</a><a id=b href="/dl2">attach</a>`,
  '/input.html': `<!doctype html><input id=i oninput="document.title='in:'+this.value" onchange="document.title+=' chg'"><textarea id=t></textarea><input id=em type=email><input id=n type=number><input id=ro readonly value=x>`,
};
const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  if (u.pathname === '/dl' || u.pathname === '/dl2') { res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-disposition': 'attachment; filename="x.bin"' }); return res.end('abc'); }
  if (u.pathname === '/spa-next') { res.writeHead(200, { 'content-type': 'text/html' }); return res.end('x'); }
  if (u.pathname === '/slow') return setTimeout(() => { res.writeHead(200, { 'cache-control': 'no-store' }); res.end('slow-done'); }, 150);
  if (EXTRA[u.pathname]) { res.writeHead(200, { 'content-type': 'text/html', 'cache-control': 'no-store' }); return res.end(EXTRA[u.pathname]); }
  const f = path.join(FIX, u.pathname === '/' ? 'index.html' : u.pathname.slice(1));
  if (!f.startsWith(FIX) || !fs.existsSync(f)) { res.writeHead(404); return res.end('nf'); }
  res.writeHead(200, { 'content-type': 'text/html', 'cache-control': 'no-store' });
  res.end(fs.readFileSync(f));
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const BASE = `http://127.0.0.1:${server.address().port}`;

// ---------- chrome, spawned like src/browser.js ----------
function findChrome() {
  const e = process.env;
  for (const p of [`${e.PROGRAMFILES}\\Google\\Chrome\\Application\\chrome.exe`, `${e['PROGRAMFILES(X86)']}\\Google\\Chrome\\Application\\chrome.exe`, `${e.LOCALAPPDATA}\\Google\\Chrome\\Application\\chrome.exe`]) if (p && fs.existsSync(p)) return p;
  throw new Error('no chrome');
}
const PORT_FILE = path.join(PROFILE, 'DevToolsActivePort');
fs.mkdirSync(PROFILE, { recursive: true });
try { fs.unlinkSync(PORT_FILE); } catch {}
const proc = spawn(findChrome(), [`--user-data-dir=${PROFILE}`, '--remote-debugging-port=0', '--no-first-run', '--no-default-browser-check', '--hide-crash-restore-bubble', '--disable-background-mode',
  '--headless=new', '--hide-scrollbars', '--mute-audio', '--window-size=1296,895', '--screen-info={1920x1080}', 'about:blank'], { detached: true, stdio: 'ignore', windowsHide: true });
proc.unref();
let found;
for (let i = 0; i < 2000 && !found; i++) { try { const [p, w] = fs.readFileSync(PORT_FILE, 'utf8').split('\n'); if (p && w) found = `ws://127.0.0.1:${p.trim()}${w.trim()}`; } catch {} if (!found) await sleep(10); }
const browser = await chromium.connectOverCDP(found, { timeout: 15000 });
const context = browser.contexts()[0];
await context.addInitScript(`try{if(navigator.webdriver)Object.defineProperty(Navigator.prototype,'webdriver',{get:()=>false,configurable:true,enumerable:true})}catch{}`);
const page = context.pages()[0] || await context.newPage();
const killChrome = () => { try { execFileSync('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }); } catch {} };
async function cleanup() { try { await Promise.race([browser.close(), sleep(2000)]); } catch {} killChrome(); server.close(); }
process.on('exit', killChrome);

// ---------- the daemon's page hooks (commands.js hookPage, trimmed to what affects timing) ----------
const RING = 200;
const push = (a, x) => { a.push(x); if (a.length > RING) a.shift(); };
const events = [];
function hookPage(p) {
  const st = { console: [], net: [], pending: new Set(), inflight: new Set(), navCount: 0, docLoads: 0, navPending: 0 };
  const byReq = new Map();
  p.on('console', (m) => { const loc = m.location(); push(st.console, { type: m.type(), text: m.text(), at: loc.url || '' }); });
  p.on('pageerror', (err) => push(st.console, { type: 'pageerror', text: String(err?.message) }));
  p.on('framenavigated', (fr) => { if (fr === p.mainFrame()) st.navCount++; });
  p.on('request', (r) => {
    const e = { url: r.url(), type: r.resourceType(), t: Date.now(), nav: false };
    try { e.nav = r.isNavigationRequest() && r.frame() === p.mainFrame(); } catch {}
    if (e.nav) { st.navPending++; st.docLoads++; }
    if (e.type !== 'eventsource' && e.type !== 'websocket') st.pending.add(r);
    if (e.type === 'xhr' || e.type === 'fetch') st.inflight.add(r);
    byReq.set(r, e); push(st.net, e);
  });
  const endNav = (e) => { if (e?.nav) { e.nav = false; st.navPending = Math.max(0, st.navPending - 1); } };
  p.on('response', (resp) => { const e = byReq.get(resp.request()); if (e) endNav(e); });
  p.on('requestfinished', (r) => { const e = byReq.get(r); if (e) { endNav(e); byReq.delete(r); } st.pending.delete(r); st.inflight.delete(r); });
  p.on('requestfailed', (r) => { const e = byReq.get(r); if (e) { endNav(e); byReq.delete(r); } st.pending.delete(r); st.inflight.delete(r); });
  p.on('dialog', async (d) => { events.push({ kind: 'dialog', t: Date.now() }); try { await d.accept(); } catch {} });
  p.on('download', () => events.push({ kind: 'download', t: Date.now() }));
  return st;
}
const PAGES = new WeakMap();
const pst = (p) => { if (!PAGES.has(p)) PAGES.set(p, hookPage(p)); return PAGES.get(p); };
context.on('page', (p) => { pst(p); events.push({ kind: 'tab', page: p, t: Date.now() }); });
pst(page);

// ---------- settle exactly as src/commands.js has it ----------
const NAV_CAP = 10000;
const race = (p, ms) => { let t; return Promise.race([Promise.resolve(p).catch(() => undefined), new Promise((r) => { t = setTimeout(r, ms); })]).finally(() => clearTimeout(t)); };
const until = async (cond, ms) => { const end = Date.now() + ms; while (!cond() && Date.now() < end) await sleep(10); return cond(); };
const QUIET = ([quiet, cap]) => new Promise((res) => {
  let t; const done = () => { mo.disconnect(); res(); };
  const mo = new MutationObserver(() => { clearTimeout(t); t = setTimeout(done, quiet); });
  mo.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
  t = setTimeout(done, quiet); setTimeout(done, cap);
});
async function settle(p, st, mark, quiet = 50, cap = 250) {
  const navigating = () => st.navCount !== mark || st.navPending > 0;
  const quietWait = (q, c) => race(p.evaluate(QUIET, [q, c]), c + 500);
  if (!navigating()) {
    await quietWait(quiet, cap);
    if (st.inflight.size && !navigating()) { await until(() => !st.inflight.size || navigating(), 1500); if (!navigating()) await quietWait(quiet, cap); }
  }
  if (navigating()) {
    await until(() => st.navPending === 0, NAV_CAP);
    await race(p.waitForFunction(() => document.readyState !== 'loading', null, { timeout: NAV_CAP }), NAV_CAP + 500);
    await quietWait(40, 150);
  }
}
// PROBE and BLOCKERS are lifted from the live source so the numbers are honest.
// act.js first: shared.js has a nested "const KIND = " inside BLOCKERS.
const src = ['act.js', 'shared.js'].map((f) => fs.readFileSync(path.join(ROOT, 'src', 'commands', f), 'utf8')).join('\n');
function lift(name) {
  const i = src.indexOf(`const ${name} = `), e = src.indexOf('\n};', i);
  return new Function('return ' + src.slice(i + `const ${name} = `.length, e + 3))();
}
const BLOCKERS = lift('BLOCKERS'), PROBE = lift('PROBE'), KIND = lift('KIND'), FOCUS_END = lift('FOCUS_END');

// ---------- timing helpers ----------
const med = (a) => { const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };
const p90 = (a) => { const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(s.length * 0.9))]; };
const now = () => performance.now();
async function bench(name, fn, { n = N, prep, warm = 3 } = {}) {
  const t = [];
  for (let i = 0; i < n + warm; i++) {
    if (prep) await prep(i);
    const t0 = now();
    try { await fn(i); } catch (e) { console.log(`  ! ${name}: ${String(e.message).split('\n')[0]}`); return; }
    if (i >= warm) t.push(now() - t0);
  }
  console.log(`${name.padEnd(62)} med ${med(t).toFixed(1).padStart(7)}  p90 ${p90(t).toFixed(1).padStart(7)}  min ${Math.min(...t).toFixed(1).padStart(7)}`);
  return t;
}
const open = async (u) => { for (let i = 0; i < 3; i++) { try { await page.goto(BASE + u, { waitUntil: 'domcontentloaded' }); break; } catch (e) { if (i === 2) throw e; await sleep(300); } } await sleep(30); };
const refOf = (id) => page.evaluate((id) => { const S = window[Symbol.for('surf.state')]; for (const [k, v] of S.refs) if (v.id === id) return k; }, id);

let cdpSess;
const getCdp = async () => (cdpSess ||= await context.newCDPSession(page));

// In-page fast target: resolve a ref (or a plain CSS selector), scroll if needed, hit-test the centre.
const FAST = ([id, sel]) => {
  let e;
  if (id) { const S = window[Symbol.for('surf.state')]; e = S && S.refs.get(id); }
  else { try { e = document.querySelector(sel); } catch { return { fb: 'selector' }; } }
  if (!e || !e.isConnected) return { fb: 'gone' };
  if (e.ownerDocument !== document) return { fb: 'frame' };
  let r = e.getBoundingClientRect();
  if (r.width === 0 && r.height === 0) return { fb: 'hidden' };
  if (r.top < 0 || r.left < 0 || r.bottom > innerHeight || r.right > innerWidth) { e.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' }); r = e.getBoundingClientRect(); }
  const x = Math.min(Math.max(r.left + r.width / 2, 0), innerWidth - 1), y = Math.min(Math.max(r.top + r.height / 2, 0), innerHeight - 1);
  let t = document.elementFromPoint(x, y);
  while (t && t.shadowRoot && t.shadowRoot.elementFromPoint) { const u = t.shadowRoot.elementFromPoint(x, y); if (!u || u === t) break; t = u; }
  if (!t || (t !== e && !e.contains(t) && !t.contains(e))) return { fb: 'covered' };
  if (e.disabled || e.closest('fieldset:disabled') || e.getAttribute('aria-disabled') === 'true') return { fb: 'disabled' };
  return { x, y, download: !!e.closest('a[download]') };
};
const mouseSeq = (c, x, y) => Promise.all([
  c.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y }),
  c.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 }),
  c.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 }),
]);

const sections = {};

sections.click = async () => {
  console.log('\n== click on #bump (no navigation), form.html ==');
  await open('/form.html');
  const st = pst(page);
  await snap.snapshot(page, {});
  const ref = await refOf('bump') || 'e1';
  console.log('ref guess for #bump =', ref);
  const lastSettle = [];

  await bench('A1 resolveRef (evaluateHandle+asElement+dispose)', async () => { const h = await snap.resolveRef(page, ref); await h.dispose(); });
  await bench('A2 locator("#bump").first().elementHandle()+dispose', async () => { const h = await page.locator('#bump').first().elementHandle({ timeout: 5000 }); await h.dispose(); });
  const h = await snap.resolveRef(page, ref);
  await bench('A3 el.evaluate(PROBE)', () => h.evaluate(PROBE));
  await bench('A4 el.click() full (Playwright defaults)', () => h.click({ timeout: 5000 }));
  await bench('A5 el.click({noWaitAfter:true})', () => h.click({ timeout: 5000, noWaitAfter: true }));
  await bench('A6 el.click({force:true})', () => h.click({ timeout: 5000, force: true }));
  await bench('A7 el.click({trial:true}) (checks only, no input)', () => h.click({ timeout: 5000, trial: true }));
  await bench('A8 el.click({force:true,noWaitAfter:true})', () => h.click({ timeout: 5000, force: true, noWaitAfter: true }));
  await bench('A9 el.scrollIntoViewIfNeeded()', () => h.scrollIntoViewIfNeeded({ timeout: 5000 }));
  await bench('A10 page.mouse.click(x,y)', () => page.mouse.click(60, 120));
  await bench('B1 settle() right after a DOM-changing click', async () => { const mark = st.navCount; await h.click({ noWaitAfter: true, force: true }); const t0 = now(); await settle(page, st, mark); lastSettle.push(now() - t0); });
  console.log('    settle alone (inside B1): med', med(lastSettle).toFixed(1));
  await bench('B2 settle() with nothing changed', async () => { await settle(page, st, st.navCount); });
  await bench('B3 hintFor: evaluate(BLOCKERS)', () => page.evaluate(BLOCKERS));
  await bench('B4 empty page.evaluate(()=>0) round trip', () => page.evaluate(() => 0));
  await bench('B5 fresh handle dispose()', async () => { const x = await snap.resolveRef(page, ref); const t0 = now(); await x.dispose(); });
  await bench('C0 CURRENT click path: resolve+PROBE+click+settle+hint+dispose', async () => {
    const mark = st.navCount, docs = st.docLoads, before = page.url();
    const el = await snap.resolveRef(page, ref);
    await el.evaluate(PROBE);
    await el.click({ timeout: 5000 });
    await settle(page, st, mark);
    void (page.url() !== before || st.docLoads !== docs);
    await race(page.evaluate(BLOCKERS), 300);
    await el.dispose();
  });
};

sections.cdp = async () => {
  console.log('\n== direct CDP click ==');
  await open('/form.html');
  await snap.snapshot(page, {});
  const ref = await refOf('bump') || 'e1';
  const c = await getCdp();
  const fastExpr = (a) => `(${FAST})(${JSON.stringify(a)})`;
  await bench('D1 page.evaluate(FAST) resolve+scroll+hit test', () => page.evaluate(FAST, [ref, null]));
  await bench('D2 raw cdp Runtime.evaluate("1") round trip', () => c.send('Runtime.evaluate', { expression: '1' }));
  await bench('D3 raw cdp Runtime.evaluate(FAST by value)', () => c.send('Runtime.evaluate', { expression: fastExpr([ref, null]), returnByValue: true }));
  await bench('D3b same, selector #bump', () => c.send('Runtime.evaluate', { expression: fastExpr([null, '#bump']), returnByValue: true }));
  await bench('D4 cdp mouse moved+pressed+released (pipelined)', () => mouseSeq(c, 60, 120));
  await bench('D5 cdp mouse, three sequential awaits', async () => { await c.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 60, y: 120 }); await c.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: 60, y: 120, button: 'left', buttons: 1, clickCount: 1 }); await c.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: 60, y: 120, button: 'left', buttons: 0, clickCount: 1 }); });
  await bench('D6 FAST + pipelined mouse, no settle', async () => { const r = (await c.send('Runtime.evaluate', { expression: fastExpr([ref, null]), returnByValue: true })).result.value; await mouseSeq(c, r.x, r.y); });
  await bench('D7 FAST(page.evaluate) + page.mouse.click', async () => { const r = await page.evaluate(FAST, [ref, null]); await page.mouse.click(r.x, r.y); });
  await page.evaluate(() => { document.getElementById('count').textContent = '0'; });
  for (let i = 0; i < 5; i++) { const r = (await c.send('Runtime.evaluate', { expression: fastExpr([ref, null]), returnByValue: true })).result.value; await mouseSeq(c, r.x, r.y); }
  console.log('    sanity: 5 cdp clicks -> count =', await page.evaluate(() => document.getElementById('count').textContent));
};

// ---------- act() replica: old (Playwright) vs new (fastact) ----------
const fa = await import(pathToFileURL(path.join(HERE, 'fastact.js')).href);
const REF = /^@?(f\d+)?e\d+$/;
const tabNo = (p) => context.pages().indexOf(p) + 1;
async function oldTarget(t) { return REF.test(t) ? snap.resolveRef(page, t) : page.locator(t).first().elementHandle({ timeout: 5000 }); }

// verb: 'click' | 'fill'. Mirrors commands.js: target -> do -> settle -> status line.
async function act(verb, t, text, fast) {
  const pg = page, st = pst(pg);
  const t0 = Date.now(), mark = st.navCount, docs = st.docLoads, before = pg.url();
  const info = { notes: [], download: false, fast: null, path: 'old' };
  events.length = 0;
  if (fast) {
    const r = verb === 'click' ? await fa.click(pg, t, st) : await fa.fill(pg, t, text, st);
    if (r.done) { info.fast = r; info.path = 'fast'; if (r.download) info.download = true; } else info.path = 'old(' + r.fb + ')';
  }
  if (!info.fast) {
    const el = await oldTarget(t);
    if (verb === 'click') { const p = await el.evaluate(PROBE); if (p.download) info.download = true; await el.click({ timeout: 5000 }); }
    else { await el.evaluate(KIND); await el.fill(text, { timeout: 5000 }); }
    await el.dispose();
  }
  const popup = () => events.find((e) => e.kind === 'tab' && e.t >= t0 && e.page !== pg && !e.page.isClosed())?.page;
  let np = popup();
  if (info.fast) {
    const a = await fa.finish(pg, st, { navCount: mark, docLoads: docs }, info.fast, { skip: () => events.some((e) => e.kind === 'download' && e.t >= t0) });
    if (!popup() && a.popup) await until(popup, 2000);
  } else if (!np) await settle(pg, st, mark);
  np = np || popup();
  if (info.download) await until(() => events.some((e) => e.kind === 'download' && e.t >= t0), 2000);
  let status = 'ok', cur = pg;
  if (np) { await race(np.waitForLoadState('domcontentloaded', { timeout: 5000 }), 5000); status = `opened new tab ${tabNo(np)} -> ${np.url()}`; cur = np; }
  else if (pg.url() !== before || st.docLoads !== docs) status = `navigated -> ${pg.url()}`;
  const ev = events.filter((e) => e.kind !== 'tab').map((e) => e.kind);
  await race(cur.evaluate(BLOCKERS), 300);
  return { status: status.replace(BASE, ''), ev, path: info.path };
}
const closeExtra = async () => { for (const p of context.pages()) if (p !== page) await p.close().catch(() => {}); };

sections.fill = async () => {
  console.log('\n== fill #name on form.html ==');
  await open('/form.html');
  const st = pst(page);
  await snap.snapshot(page, {});
  const ref = await refOf('name');
  const c = await getCdp();
  const el = await snap.resolveRef(page, ref);
  const clear = () => page.evaluate(() => { document.getElementById('name').value = ''; });
  await bench('F1 el.evaluate(KIND)', () => el.evaluate(KIND));
  await bench('F2 el.fill() Playwright', () => el.fill('Alice Smith', { timeout: 5000 }), { prep: clear });
  await bench('F3 el.fill({force:true})', () => el.fill('Alice Smith', { timeout: 5000, force: true }), { prep: clear });
  await bench('F4 evaluate(native setter + input/change events)', () => el.evaluate((e, v) => { e.focus(); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(e, v); e.dispatchEvent(new Event('input', { bubbles: true })); e.dispatchEvent(new Event('change', { bubbles: true })); }, 'Alice Smith'), { prep: clear });
  await bench('F5 page.evaluate(PRE fill) + cdp Input.insertText', async () => { await fa.fill(page, ref, 'Alice Smith', st); }, { prep: clear });
  await bench('F5b same with selector #name', async () => { await fa.fill(page, '#name', 'Alice Smith', st); }, { prep: clear });
  await bench('G1 act OLD fill (target+KIND+fill+dispose+settle+hint)', () => act('fill', ref, 'Alice Smith', false), { prep: clear });
  await bench('G2 act NEW fill (fast, barrier only)', () => act('fill', ref, 'Alice Smith', true), { prep: clear });
  await bench('G2b act NEW fill with #name', () => act('fill', '#name', 'Alice Smith', true), { prep: clear });
  await bench('G3 act OLD fill with #name', () => act('fill', '#name', 'Alice Smith', false), { prep: clear });
  console.log('    value after fast fill:', await page.evaluate(() => document.getElementById('name').value));
  await el.dispose();
};

sections.flow = async () => {
  console.log('\n== 5 fills + submit (batch shape), then click-only ==');
  const FIELDS = [['#name', 'Alice Example'], ['#email', 'alice@example.com'], ['#phone', '+1 555 0100'], ['#company', 'Example Co'], ['#message', 'Hello there, this is a test message.']];
  for (const fast of [false, true]) {
    await bench(`H${fast ? 2 : 1} 5 fills + submit click, ${fast ? 'NEW' : 'OLD'} (till thanks.html)`, async () => {
      await open('/form.html');
      const t0 = now();
      for (const [s, v] of FIELDS) await act('fill', s, v, fast);
      const r = await act('click', '#submit', null, fast);
      lastFlow = now() - t0;
      if (!/thanks\.html\?.*name=Alice/.test(r.status)) throw new Error('submit did not navigate: ' + r.status);
    }, { n: 10, warm: 2 });
  }
  await open('/form.html');
  await snap.snapshot(page, {});
  const ref = await refOf('bump');
  await bench('I1 click #bump OLD act (ref)', () => act('click', ref, null, false));
  await bench('I2 click #bump NEW act (ref)', () => act('click', ref, null, true));
  await bench('I3 click #bump OLD act (css)', () => act('click', '#bump', null, false));
  await bench('I4 click #bump NEW act (css)', () => act('click', '#bump', null, true));
};
let lastFlow = 0;

sections.verify = async () => {
  console.log('\n== correctness: same scenario through old and new path ==');
  const scenarios = [
    ['plain click, DOM change', '/form.html', '#bump', 'click', null, () => page.evaluate(() => document.getElementById('count').textContent)],
    ['link navigation', '/nav.html', '#l', 'click', null, () => page.url().replace(BASE, '')],
    ['target=_blank link', '/blank.html', '#l', 'click', null, () => context.pages().length],
    ['alert() in handler', '/alert.html', '#b', 'click', null, () => page.title()],
    ['fetch then render (150ms)', '/fetch.html', '#b', 'click', null, () => page.evaluate(() => document.getElementById('o').textContent)],
    ['setTimeout 120 render (not awaited by either)', '/timer.html', '#b', 'click', null, () => page.evaluate(() => document.getElementById('o').textContent)],
    ['setTimeout 0 render', '/zero.html', '#b', 'click', null, () => page.evaluate(() => document.getElementById('o').textContent)],
    ['double rAF render', '/raf.html', '#b', 'click', null, () => page.evaluate(() => document.getElementById('o').textContent)],
    ['setTimeout 0 then location.href', '/loc.html', '#b', 'click', null, () => page.url().replace(BASE, '')],
    ['pushState SPA route', '/spa.html', '#b', 'click', null, () => page.url().replace(BASE, '')],
    ['covered by overlay for 300ms', '/covered.html', '#b', 'click', null, () => page.title()],
    ['css-animated button', '/anim.html', '#b', 'click', null, () => page.title()],
    ['far below the fold', '/far.html', '#b', 'click', null, () => page.title()],
    ['a[download]', '/dl.html', '#a', 'click', null, () => 'dl'],
    ['attachment link (no download attr)', '/dl.html', '#b', 'click', null, () => page.url().replace(BASE, '')],
    ['form submit button', '/nav.html', '#s', 'click', 'a=1', () => page.url().replace(BASE, '')],
    ['fill text input', '/input.html', '#i', 'fill', 'Alice Smith', () => page.evaluate(() => [document.getElementById('i').value, document.title])],
    ['fill textarea', '/input.html', '#t', 'fill', 'line1\nline2', () => page.evaluate(() => document.getElementById('t').value)],
    ['fill email', '/input.html', '#em', 'fill', 'a@b.co', () => page.evaluate(() => document.getElementById('em').value)],
    ['fill number', '/input.html', '#n', 'fill', '42.5', () => page.evaluate(() => document.getElementById('n').value)],
    ['fill readonly (error expected)', '/input.html', '#ro', 'fill', 'zzz', () => page.evaluate(() => document.getElementById('ro').value)],
  ];
  for (const [name, url, sel, verb, text, probe] of scenarios) {
    const out = [];
    for (const fast of [false, true]) {
      await closeExtra();
      await open(url);
      const t0 = now();
      let r, err = '';
      if (name.startsWith('nav') || name === 'form submit button') { /* fill the field first via page */ }
      if (name === 'form submit button') await page.fill('#a', '1');
      try { r = await act(verb, sel, text, fast); } catch (e) { err = String(e.message).split('\n')[0].slice(0, 70); }
      const ms = now() - t0;
      let obs; try { obs = JSON.stringify(await probe()); } catch (e) { obs = 'ERR'; }
      out.push(`${fast ? 'NEW' : 'OLD'} ${String(Math.round(ms)).padStart(4)}ms [${r?.path || '-'}] ${r ? r.status : 'ERR ' + err}${r?.ev.length ? ' ev=' + r.ev : ''} => ${obs}`);
    }
    console.log(name.padEnd(46) + '\n   ' + out.join('\n   '));
  }
  await closeExtra();
};

sections.settle = async () => {
  console.log('\n== settle strategies ==');
  await open('/form.html');
  const st = pst(page);
  await snap.snapshot(page, {});
  const ref = await refOf('bump');
  await fa.click(page, ref, st); // installs the observer
  const n0 = () => page.evaluate(() => window[Symbol.for('surf.q')].n);
  await bench('S1 old settle(), nothing changed', () => settle(page, st, st.navCount));
  await bench('S2 POST barrier only (no wait)', async () => { await page.evaluate(fa._internals.POST, [0, 20, 0, false]); });
  await bench('S3 POST with 20ms window, quiet page', async () => { await page.evaluate(fa._internals.POST, [await n0(), 20, 250, true]); });
  await bench('S4 QUIET before snap, page idle', () => fa.quiet(page));
  await bench('S5 click + after() [light settle]', async () => { const m = st.navCount; const r = await fa.click(page, ref, st); await fa.finish(page, st, { navCount: m, docLoads: st.docLoads }, r); });
};

sections.navprof = async () => {
  console.log('== submit click timeline (ms since click start) ==');
  const rows = [];
  for (let i = 0; i < 12; i++) {
    await open('/form.html');
    await page.fill('#name', 'Alice');
    const st = pst(page);
    const T = {}; const t0 = now(); const mark = st.navCount, docs = st.docLoads;
    const lap = (k) => { T[k] = Math.round(now() - t0); };
    page.once('framenavigated', () => lap('framenavigated'));
    page.once('domcontentloaded', () => lap('domcontentloaded'));
    const r = await fa.click(page, '#submit', st); lap('click sent');
    await fa.finish(page, st, { navCount: mark, docLoads: docs }, r); lap('finish()');
    rows.push(T);
  }
  const keys = Object.keys(rows[3]);
  for (const k of keys) console.log('  ' + k.padEnd(18), med(rows.slice(2).map((r) => r[k] ?? 0)));
};

const main = async () => {
  try {
    const order = ['click', 'cdp', 'fill', 'settle', 'flow', 'navprof', 'verify'];
    for (const k of order) if (MODE === k || (MODE === 'all' && k !== 'verify' && k !== 'navprof')) await sections[k]();
    if (MODE === 'all') await sections.verify();
  } catch (e) { console.log('FAILED', e); }
  await cleanup();
  process.exit(0);
};
await main();
