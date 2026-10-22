// Rebuilds test/perf/commands.patch from the CURRENT src/commands.js.
//   node test/perf/make-patch.js          -> writes commands.new.js and commands.patch
// Each edit is an exact-text replacement; if the sign-up work moved the surrounding code the script says which one
// failed. src/commands.js is only read, never written.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const raw = fs.readFileSync(path.join(ROOT, 'src', 'commands.js'), 'utf8');
const crlf = raw.includes('\r\n');
let c = raw.replace(/\r\n/g, '\n');
const base = c;
const rep = (name, a, b) => { if (!c.includes(a)) { console.error('edit failed: ' + name); process.exit(1); } c = c.replace(a, () => b); };

rep('import', "import * as snap from './snapshot.js';\n", "import * as snap from './snapshot.js';\nimport * as fast from './fastact.js';\n");
rep('hookPage prewarm', "  PAGES.set(page, st);\n  const byReq = new Map();",
  "  PAGES.set(page, st);\n  fast.hook(page).catch(() => {}); // own CDP session for the fast action path, ready before the first click\n  const byReq = new Map();");

rep('settle nav branch', `  if (navigating()) {
    await until(() => st.navPending === 0, NAV_CAP);
    // readyState, not waitForLoadState: a page restored from the back/forward cache fires no lifecycle events.
    await race(page.waitForFunction(() => document.readyState !== 'loading', null, { timeout: NAV_CAP }), NAV_CAP + 500);
    await quietWait(40, 150); // SPA routes render just after DOMContentLoaded
  }`, `  // In page: DOMContentLoaded (or already past it, as after a back/forward cache restore), then 20ms of DOM quiet.
  if (navigating()) await fast.settleNav(page, st, { cap: NAV_CAP });`);

rep('act settle', "  if (!np && !page.isClosed()) await settle(page, st, mark, 50, 250, hanging);",
`  if (!np && !page.isClosed()) {
    if (info.fast) { // fast path: one barrier, a short quiet window, navigation and fetch handed to settleNav (src/fastact.js)
      const a = await fast.finish(page, st, { navCount: mark, docLoads: docs }, info.fast, { skip: () => events.some((e) => e.kind === 'download' && e.t >= t0) });
      if (a.popup && !popup()) await until(popup, 2000); // a new tab exists; Playwright's 'page' event is a few ms behind
    } else await settle(page, st, mark, 50, 250, hanging);
  }`);
rep('act info', "  const info = { notes: [], download: false };\n  const hanging", "  const info = { notes: [], download: false, fast: null };\n  const hanging");

rep('click', `    return act(s, f, async (page, info) => {
      const el = await target(s, t, f);
      await clickEl(el, f, info, t, { button: f.button || 'left', double: !!f.double });`,
`    return act(s, f, async (page, info) => {
      // Plain left click on a ref or CSS selector: one evaluate plus CDP mouse events. Anything unusual (covered, animating,
      // hidden, inside a frame, a Playwright selector engine) returns { fb } and takes the Playwright path below, unchanged.
      if (!f.double && (!f.button || f.button === 'left')) {
        const r = await fast.click(page, t, pst(page));
        if (r.done) { info.fast = r; if (r.download) info.download = true; return; }
      }
      const el = await target(s, t, f);
      await clickEl(el, f, info, t, { button: f.button || 'left', double: !!f.double });`);

rep('fill', `    return act(s, f, async (page, info) => {
      const el = await target(s, t, f);
      const used = await fillEl(`, `    return act(s, f, async (page, info) => {
      const r = await fast.fill(page, t, text.join(' '), pst(page)); // text input or textarea: focus and select in page, then Input.insertText
      if (r.done) {
        info.fast = r;
        if (f.enter) { await page.keyboard.press('Enter'); r.wait = true; }
        return;
      }
      const el = await target(s, t, f);
      const used = await fillEl(`);

rep('type', `  async type(s, args, f) {
    return act(s, f, async (page, info) => {
      let text = args.join(' ');`, `  async type(s, args, f) {
    return act(s, f, async (page, info) => {
      info.fast = await fast.arm(page, pst(page), !!f.enter);
      let text = args.join(' ');`);
rep('press', `    return act(s, f, async (page, info) => {
      if (t) { const el = await target(s, t, f); if (!await el.evaluate(FOCUS_END)) await clickEl(el, f, info, t); }
      await page.keyboard.press(key);`, `    return act(s, f, async (page, info) => {
      info.fast = await fast.arm(page, pst(page), true); // Enter and Space can submit, toggle or navigate
      if (t) { const el = await target(s, t, f); if (!await el.evaluate(FOCUS_END)) await clickEl(el, f, info, t); }
      await page.keyboard.press(key);`);
rep('select', "    return act(s, f, async (page, info) => selectOpt(page, await target(s, t, f), vals, f, info, t));",
  "    return act(s, f, async (page, info) => { info.fast = await fast.arm(page, pst(page), true); return selectOpt(page, await target(s, t, f), vals, f, info, t); });");

rep('snap quiet', "    const page = await s.page();\n    const out = await snap.snapshot(page, { ...f, selector: sel });",
  "    const page = await s.page();\n    await fast.quiet(page); // one evaluate; returns at once unless the DOM changed in the last 40ms\n    const out = await snap.snapshot(page, { ...f, selector: sel });");

const eol = (x) => (crlf ? x.replace(/\n/g, '\r\n') : x);
fs.writeFileSync(path.join(HERE, 'commands.base.js'), eol(base));
fs.writeFileSync(path.join(HERE, 'commands.new.js'), eol(c));
const diff = (args) => { try { return execFileSync('diff', args, { encoding: 'utf8', maxBuffer: 1 << 26 }); } catch (e) { if (e.status === 1) return e.stdout; throw e; } };
const p1 = diff(['-u', '--label', 'a/src/commands.js', '--label', 'b/src/commands.js', path.join(HERE, 'commands.base.js'), path.join(HERE, 'commands.new.js')]);
const p2 = diff(['-uN', '--label', '/dev/null', '--label', 'b/src/fastact.js', '/dev/null', path.join(HERE, 'fastact.js')]);
fs.writeFileSync(path.join(HERE, 'commands.patch'), p1 + p2);
console.log('ok: commands.patch', (p1 + p2).split('\n').length, 'lines,', (p1.match(/^@@/gm) || []).length, 'hunks in commands.js');
