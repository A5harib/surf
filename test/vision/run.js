// Vision helper tests. Run: node test/vision/run.js
// Launches its own headless Chrome via playwright-core, never touches the surf profile.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium } from 'playwright-core';
import { snapshot } from '../../src/snapshot.js';
import { annotatedScreenshot, clickAt, refAt, visionCommands } from '../../src/vision.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.join(here, 'out');
fs.mkdirSync(OUT, { recursive: true });
const url = (f) => pathToFileURL(path.join(here, 'fixtures', f)).href;
const CHROME = process.env.SURF_CHROME || 'C:/Program Files/Google/Chrome/Application/chrome.exe';

let fails = 0;
const ok = (c, msg) => { if (!c) { fails++; console.log('  FAIL', msg); } else console.log('  ok  ', msg); };

const browser = await chromium.launch({ executablePath: CHROME, headless: true });
try {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await ctx.newPage();
  const state = () => page.evaluate(() => ({
    html: document.documentElement.outerHTML.length, sy: scrollY, sx: scrollX,
    active: document.activeElement && (document.activeElement.id || document.activeElement.tagName),
    overlay: !!document.getElementById('__surf_marks'),
  }));
  const session = { page: async () => page };

  // 1. form page
  console.log('form');
  await page.goto(url('form.html'));
  await page.focus('#e');
  let before = await state();
  let r = await annotatedScreenshot(page, { path: path.join(OUT, 'form.png') });
  let after = await state();
  ok(fs.existsSync(r.path) && fs.statSync(r.path).size > 2000, 'screenshot written ' + r.path);
  ok(!after.overlay, 'overlay removed');
  ok(JSON.stringify(before) === JSON.stringify(after), 'html length, scroll, focus unchanged');
  ok(r.refs.length >= 10, `refs marked: ${r.refs.length}`);
  const email = r.refs.find((x) => /Email/i.test(x.name));
  ok(email && email.box.width > 100, 'email field has a box');
  // refAt/clickAt on the email field
  const cx = email.box.x + email.box.width / 2, cy = email.box.y + email.box.height / 2;
  const at = await refAt(page, cx, cy);
  ok(at.ref === email.ref, `refAt center of email -> ${at.ref} ${at.desc}`);
  await clickAt(page, cx, cy);
  ok(await page.evaluate(() => document.activeElement.id) === 'e', 'clickAt focused the email input');

  // 2. dense page, 300+ refs, timing
  console.log('dense');
  await page.goto(url('dense.html'));
  const snapText = await snapshot(page, { max: 200000 });
  const nref = (snapText.match(/@e\d+/g) || []).length;
  ok(nref >= 300, `snapshot has ${nref} refs`);
  const times = [];
  for (let i = 0; i < 5; i++) {
    const t = performance.now();
    r = await annotatedScreenshot(page, { path: path.join(OUT, 'dense.png') });
    times.push(Math.round(performance.now() - t));
  }
  console.log('  total ms per run (snapshot included):', times.join(', '));
  ok(Math.min(...times) < 400 && times.slice(1).every((t) => t < 400), 'under 400ms warm');
  const t0 = performance.now();
  await annotatedScreenshot(page, { snapshotText: snapText, path: path.join(OUT, 'dense.png') });
  console.log('  with snapshotText supplied:', Math.round(performance.now() - t0), 'ms,', r.refs.length, 'visible refs');
  ok(!(await state()).overlay, 'overlay removed');
  await annotatedScreenshot(page, { scale: 0.5, path: path.join(OUT, 'dense-half.png') });
  const tf = performance.now();
  const rf = await annotatedScreenshot(page, { full: true, path: path.join(OUT, 'dense-full.png') });
  console.log('  full page', Math.round(performance.now() - tf), 'ms', rf.width + 'x' + rf.height, rf.refs.length, 'refs');

  // 3. fixed header, scrolled
  console.log('fixed');
  await page.goto(url('fixed.html'));
  await page.evaluate(() => scrollTo(0, 700));
  await page.focus('#signin');
  before = await state();
  r = await annotatedScreenshot(page, { path: path.join(OUT, 'fixed.png') });
  after = await state();
  ok(JSON.stringify(before) === JSON.stringify(after), 'scroll 700 and focus unchanged');
  ok(r.refs.some((x) => /Sign in/.test(x.name)), 'fixed header Sign in is marked');
  const buy = r.refs.filter((x) => /^Buy/.test(x.name));
  ok(buy.length > 0 && buy.every((b) => b.box.y >= 0 && b.box.y + b.box.height <= 800), `only on-screen Buy buttons (${buy.length})`);
  const hidden = r.refs.filter((x) => x.box.y < 56 && x.box.y + x.box.height > 4 && !/Logo|Docs|Pricing|Sign in/.test(x.name));
  ok(hidden.length === 0, 'nothing marked behind the fixed header');
  const s1 = await annotatedScreenshot(page, { scale: 0.5, path: path.join(OUT, 'fixed-half.png') });
  const meta = fs.readFileSync(s1.path);
  ok(meta.readUInt32BE(16) === 640 && meta.readUInt32BE(20) === 400, `scale 0.5 gives ${meta.readUInt32BE(16)}x${meta.readUInt32BE(20)}`);
  const sc = await refAt(page, 640 * 0.5, 100 * 0.5 + 0, { scale: 1 });
  console.log('  refAt sample:', JSON.stringify(sc));

  // 4. iframe
  console.log('iframe');
  await page.goto(url('frame.html'));
  await page.waitForTimeout(200);
  r = await annotatedScreenshot(page, { path: path.join(OUT, 'frame.png') });
  console.log('  refs:', r.refs.map((x) => x.ref + ' ' + x.name).join(' | '));
  const inner = await refAt(page, 180, 140);
  console.log('  refAt inside frame:', JSON.stringify(inner));
  ok(inner.desc && !/nothing/.test(inner.desc), 'refAt reaches into the iframe');
  ok(!(await state()).overlay, 'overlay removed');
  // Real frame refs from the snapshot: they resolve through the slow path, and their boxes
  // must land inside the iframe's box in page coordinates.
  const frameBox = await page.locator('iframe').first().boundingBox();
  const fr = r.refs.find((x) => /^@f\d+e\d+$/.test(x.ref));
  ok(fr, `snapshot issued a frame ref: ${fr?.ref}`);
  ok(fr && fr.box.x >= frameBox.x - 1 && fr.box.y >= frameBox.y - 1 && fr.box.x + fr.box.width <= frameBox.x + frameBox.width + 1,
    'frame ref box sits inside the iframe');
  const inner2 = fr && await refAt(page, fr.box.x + fr.box.width / 2, fr.box.y + fr.box.height / 2);
  ok(inner2?.ref === fr?.ref, `refAt at a frame ref's center returns it: ${inner2?.ref}`);

  // 5. command table
  console.log('commands');
  await page.goto(url('form.html'));
  const out = await visionCommands.marks(session, [path.join(OUT, 'cmd.png')], {});
  console.log(out.split('\n').slice(0, 6).map((l) => '  ' + l).join('\n'));
  ok(out.split('\n')[0].includes('cmd.png') && /^@e\d+ link "Home"/m.test(out), 'marks output shape');
  console.log('  at:', await visionCommands.at(session, ['40', '25'], {}));
  console.log('  clickxy:', await visionCommands.clickxy(session, ['300', '180'], {}));
} finally {
  await browser.close();
}
console.log(fails ? `\n${fails} FAILED` : '\nall passed');
process.exit(fails ? 1 : 0);
