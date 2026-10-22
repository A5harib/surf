// Mechanism overhead on a local server, no internet noise.
//  1. N requests to a local host that is NOT blocked (cost of having the filter on).
//  2. N requests to a blocked ad host (cost of blocking).
//  3. Race: newPage() then goto() immediately. Do ad requests leak before the filter lands?
// Usage: node test/fast/micro.js
import http from 'node:http';
import { chromium } from 'playwright-core';
import { setFastMode, fastReady } from '../../src/fast.js';
import { routeMode } from './route-impl.js';

const srv = http.createServer((req, res) => {
  if (req.url === '/' || req.url === '/ping') {
    res.setHeader('content-type', 'text/html');
    return res.end('' + (req.url === '/' ? '<script src="https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js"></script>' : '') + '<p>hi</p>');
  }
  res.statusCode = 204; res.end();
}).listen(0);
const base = `http://127.0.0.1:${srv.address().port}`;
const N = 400;
const browser = await chromium.launch({ executablePath: 'C:/Program Files/Google/Chrome/Application/chrome.exe' });

async function timeFetches(setup, urlFor) {
  const ctx = await browser.newContext(); const page = await ctx.newPage();
  await page.goto(base + '/ping');
  await setup(ctx);
  const t = await page.evaluate(async ([n, urls]) => {
    const t0 = performance.now();
    await Promise.all(urls.map((u) => fetch(u, { mode: 'no-cors' }).catch(() => {})));
    return performance.now() - t0;
  }, [N, Array.from({ length: N }, (_, i) => urlFor(i))]);
  await ctx.close();
  return Math.round(t);
}
const med = (a) => a.sort((x, y) => x - y)[Math.floor(a.length / 2)];
async function bench(name, setup, urlFor) {
  const r = [];
  for (let i = 0; i < 5; i++) r.push(await timeFetches(setup, urlFor));
  console.log(name.padEnd(34), `median ${med(r)} ms for ${N} requests`, r.join(','));
  return med(r);
}
const ok = (i) => `${base}/ok${i}`;
const ad = (i) => `https://pagead2.googlesyndication.com/x${i}.js`;
console.log('-- unblocked local requests');
await bench('off', async () => {}, ok);
await bench('cdp lite', (c) => setFastMode(c, 'lite'), ok);
await bench('route lite', (c) => routeMode(c, 'lite'), ok);
console.log('-- blocked ad requests');
await bench('cdp lite', (c) => setFastMode(c, 'lite'), ad);
await bench('route lite', (c) => routeMode(c, 'lite'), ad);

console.log('-- race: newPage then goto at once, 20 tries');
for (const wait of [false, true]) {
  let leaked = 0;
  for (let i = 0; i < 20; i++) {
    const ctx = await browser.newContext();
    await setFastMode(ctx, 'lite'); // handler for new pages is now live
    const page = await ctx.newPage();
    if (wait) await fastReady();
    let got = 0;
    page.on('request', (r) => { if (r.url().includes('googlesyndication')) got++; });
    page.on('requestfailed', (r) => { if (r.url().includes('googlesyndication') && /BLOCKED_BY_CLIENT|inspector/.test(r.failure()?.errorText || '')) got--; });
    await page.goto(base + '/', { waitUntil: 'load' }).catch(() => {});
    await page.waitForTimeout(150);
    if (got > 0) leaked++;
    await setFastMode(ctx, 'off');
    await ctx.close();
  }
  console.log(wait ? 'with fastReady()' : 'without fastReady()', 'leaked', leaked, '/ 20');
}
await browser.close(); srv.close();
