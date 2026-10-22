// Benchmark fast-load modes on real pages. Usage: node test/fast/run.js [runs] [pageFilter]
// Variants: off, lite, text (CDP, what surf ships), lite-route / text-route (context.route,
// for comparison), text-nocss (text plus blocked stylesheets, to test snapshot breakage).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { setFastMode } from '../../src/fast.js';
import { routeMode } from './route-impl.js';
import { snapshot } from '../../src/snapshot.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const RUNS = Number(process.argv[2] || 3);
const FILTER = process.argv[3];
const EXE = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/155.0.0.0 Safari/537.36';

const PAGES = [
  ['verge', 'https://www.theverge.com/'],
  ['wikipedia', 'https://en.wikipedia.org/wiki/Web_browser'],
  ['amazon', 'https://www.amazon.com/s?k=usb+c+cable'],
  ['recipe', 'https://www.allrecipes.com/recipe/10813/best-chocolate-chip-cookies/'],
  ['github', 'https://github.com/microsoft/playwright'],
  ['reddit', 'https://www.reddit.com/r/programming/'],
  // Replacements for pages that serve a bot wall to headless Chrome (see results.md).
  ['ebay', 'https://www.ebay.com/sch/i.html?_nkw=usb+c+cable'],
  ['oldreddit', 'https://old.reddit.com/r/programming/'],
  ['cnn', 'https://edition.cnn.com/'],
].filter(([n]) => (FILTER ? FILTER.split(',').includes(n) : !['ebay', 'oldreddit', 'cnn'].includes(n)));
const TAG = process.env.TAG || 'main';
const VARIANTS = (process.env.VARIANTS || 'off,lite,text,lite-route,text-route,text-nocss').split(',');

async function apply(ctx, page, v) {
  if (v === 'off') return setFastMode(ctx, 'off');
  if (v === 'lite' || v === 'text') return setFastMode(ctx, v);
  if (v.endsWith('-route')) return routeMode(ctx, v.split('-')[0]);
  if (v === 'text-nocss') {
    await setFastMode(ctx, 'text');
    const cdp = await ctx.newCDPSession(page);
    cdp.on('Fetch.requestPaused', (e) => cdp.send('Fetch.failRequest', { requestId: e.requestId, errorReason: 'BlockedByClient' }).catch(() => {}));
    await cdp.send('Fetch.enable', { patterns: [{ resourceType: 'Stylesheet' }] });
  }
}

async function measure(browser, url, v) {
  const ctx = await browser.newContext({ userAgent: UA, viewport: { width: 1280, height: 900 } });
  const page = await ctx.newPage();
  const net = await ctx.newCDPSession(page);
  await net.send('Network.enable');
  let reqs = 0, blocked = 0, bytes = 0;
  net.on('Network.requestWillBeSent', () => { reqs++; });
  net.on('Network.loadingFinished', (e) => { bytes += e.encodedDataLength || 0; });
  net.on('Network.loadingFailed', (e) => { if (/BLOCKED_BY_CLIENT/.test(e.errorText || '') || e.blockedReason) blocked++; });
  await apply(ctx, page, v);
  const t0 = Date.now();
  let err = null;
  try { await page.goto(url, { waitUntil: 'load', timeout: 30000 }); } catch (e) { err = String(e.message).split('\n')[0]; }
  const wall = Date.now() - t0;
  await page.waitForTimeout(1500);
  let nav = {}, textLen = 0, refs = 0, snapLen = 0, title = '';
  try {
    nav = await page.evaluate(() => { const n = performance.getEntriesByType('navigation')[0]; return n ? { dcl: Math.round(n.domContentLoadedEventEnd), load: Math.round(n.loadEventEnd) } : {}; });
    textLen = await page.evaluate(() => document.body?.innerText.length || 0);
    title = (await page.title()).slice(0, 50);
    const snap = await snapshot(page, {});
    snapLen = snap.length; refs = (snap.match(/@e\d+/g) || []).length;
  } catch (e) { err = err || String(e.message).split('\n')[0]; }
  await ctx.close();
  return { v, dcl: nav.dcl, load: nav.load || (err && /Timeout/.test(err) ? 30000 : undefined), wall, reqs, blocked, kb: Math.round(bytes / 1024), textLen, refs, snapLen, title, err };
}

const med = (a) => { const s = a.filter((x) => x != null).sort((x, y) => x - y); return s.length ? s[Math.floor(s.length / 2)] : null; };

const browser = await chromium.launch({ executablePath: EXE, headless: true, args: ['--mute-audio', '--hide-scrollbars'] });
const all = {};
try {
  for (const [name, url] of PAGES) {
    all[name] = {};
    for (let i = 0; i < RUNS; i++) {
      for (const v of VARIANTS) {
        const r = await measure(browser, url, v);
        (all[name][v] ||= []).push(r);
        console.log(name, i, JSON.stringify(r));
      }
    }
  }
} finally {
  await browser.close();
}
fs.writeFileSync(path.join(here, `raw-${TAG}.json`), JSON.stringify(all, null, 1));
const summary = {};
for (const [name, vs] of Object.entries(all)) {
  summary[name] = {};
  for (const [v, rs] of Object.entries(vs)) {
    summary[name][v] = Object.fromEntries(['dcl', 'load', 'wall', 'reqs', 'blocked', 'kb', 'textLen', 'refs', 'snapLen'].map((k) => [k, med(rs.map((r) => r[k]))]));
    summary[name][v].fails = rs.filter((r) => r.err).length;
  }
}
fs.writeFileSync(path.join(here, `summary-${TAG}.json`), JSON.stringify(summary, null, 1));
console.log('done');
