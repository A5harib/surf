// usage: node test/snapshot/run.mjs <url> [--v1] [--print] [--opts '{"viewport":true}'] [--wait ms]
import { chromium } from 'playwright-core';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const args = process.argv.slice(2);
const url = args[0];
const has = (f) => args.includes(f);
const val = (f) => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : undefined; };
const mod = await import(pathToFileURL(path.resolve(has('--v1') ? 'test/snapshot/snapshot.v1.js' : 'src/snapshot.js')).href);
const opts = val('--opts') ? JSON.parse(val('--opts')) : {};

const browser = await chromium.launch({ executablePath: 'C:/Program Files/Google/Chrome/Application/chrome.exe', headless: true });
const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
const page = await ctx.newPage();
page.on('pageerror', (e) => console.error('PAGEERROR', e.message));
await page.goto(url, { waitUntil: 'load', timeout: 45000 }).catch((e) => console.error('goto', e.message));
await page.waitForTimeout(Number(val('--wait') || 1500));
const fn = val('--fn') || 'snapshot';
const times = [];
let out;
for (let i = 0; i < 4; i++) {
  const t = Date.now();
  out = fn === 'find' ? await mod.find(page, val('--q'), opts) : await mod[fn](page, opts);
  times.push(Date.now() - t);
}
if (has('--print')) console.log(out);
const aria = await page.locator('body').ariaSnapshot().catch(() => '');
console.log(`SIZE ${out.length} chars  times(ms) ${times.join(',')}  aria=${aria.length}`);
await browser.close();
