// Baseline: one fresh Chrome per step, the way a script that does not keep a browser warm works.
// usage: node cold-step.mjs <verb> <url> [args...]
// Every step launches Chrome, loads the url, does the one action, and closes Chrome.
import fs from 'node:fs';
import { chromium } from 'playwright-core';

const [verb, url, ...a] = process.argv.slice(2);
const exe = process.env.BENCH_CHROME;
if (!exe) { console.error('BENCH_CHROME not set'); process.exit(2); }

const browser = await chromium.launch({ executablePath: exe, headless: true });
try {
  const page = await browser.newPage();
  await page.goto(url);
  switch (verb) {
    case 'open':
      console.log(`${await page.title()}\n${page.url()}`);
      break;
    case 'snap':
      console.log(await page.locator('body').ariaSnapshot());
      break;
    case 'click':
      await page.click(a[0]);
      console.log('ok');
      break;
    case 'fill':
      await page.fill(a[0], a.slice(1).join(' '));
      console.log('ok');
      break;
    case 'screenshot':
      await page.screenshot({ path: a[0] });
      console.log(a[0]);
      break;
    case 'wait':
      await page.waitForTimeout(Number(a[0]));
      console.log('ok');
      break;
    case 'scroll':
      await page.mouse.move(640, 360);
      await page.mouse.wheel(0, Number(a[0] || 500));
      await page.waitForTimeout(80);
      console.log(await page.evaluate(() => `scroll ${Math.round(document.scrollingElement.scrollTop)}`));
      break;
    default:
      console.error(`unknown verb ${verb}`);
      process.exitCode = 2;
  }
} finally {
  await browser.close();
}
