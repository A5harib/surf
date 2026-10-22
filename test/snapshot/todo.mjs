import { chromium } from 'playwright-core';
import { snapshot, snapshotDiff, find, links, resolveRef } from '../../src/snapshot.js';
const b = await chromium.launch({ executablePath: 'C:/Program Files/Google/Chrome/Application/chrome.exe', headless: true });
const page = await b.newPage({ viewport: { width: 1280, height: 800 } });
await page.goto('https://demo.playwright.dev/todomvc/', { waitUntil: 'load' });
console.log(await snapshot(page));
await page.fill('.new-todo', 'buy milk'); await page.keyboard.press('Enter');
await page.fill('.new-todo', 'walk dog'); await page.keyboard.press('Enter');
console.log('--- after adding'); console.log(await snapshot(page));
console.log('--- diff after check'); 

await (await resolveRef(page, '@e6')).click().catch(e=>console.log('click err', e.message.split('\n')[0]));
console.log(await snapshotDiff(page));
console.log('--- find'); console.log(await find(page, 'milk'));
console.log('--- links'); console.log(await links(page, {}));
for (const r of ['@e999', '@f3e1', 'zz']) await resolveRef(page, r).catch((e) => console.log(r, '=>', e.message));
await b.close();
