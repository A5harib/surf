import { chromium } from 'playwright-core';
import { spawn } from 'node:child_process';
import fs from 'node:fs'; import path from 'node:path'; import os from 'node:os';
const exe = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const extra = process.argv.slice(2);
const prof = fs.mkdtempSync(path.join(os.tmpdir(), 'exp-'));
const t0 = Date.now();
const p = spawn(exe, [`--user-data-dir=${prof}`, '--remote-debugging-port=0', '--no-first-run', '--headless=new', ...extra, 'about:blank'], { stdio: 'ignore', windowsHide: true });
let ws;
while (!ws) { await new Promise(r => setTimeout(r, 10)); try { const l = fs.readFileSync(path.join(prof, 'DevToolsActivePort'), 'utf8').split('\n'); ws = `ws://127.0.0.1:${l[0]}${l[1]}`; } catch {} }
const t1 = Date.now();
const b = await chromium.connectOverCDP(ws);
const t2 = Date.now();
const pg = b.contexts()[0].pages()[0];
await pg.goto('https://example.com');
const r = await pg.evaluate(() => ({ ua: navigator.userAgent, wd: navigator.webdriver, brands: navigator.userAgentData?.brands, iw: innerWidth, ih: innerHeight, ow: outerWidth, oh: outerHeight, sw: screen.width, sh: screen.height, aw: screen.availWidth, ah: screen.availHeight, plugins: navigator.plugins.length, dpr: devicePixelRatio }));
console.log(JSON.stringify(r), `\nport ${t1 - t0}ms connect ${t2 - t1}ms`);
try { await (await b.newBrowserCDPSession()).send('Browser.close'); } catch {}
await new Promise(r => setTimeout(r, 800));
try { fs.rmSync(prof, { recursive: true, force: true }); } catch {}
