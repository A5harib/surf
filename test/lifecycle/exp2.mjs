import { chromium } from 'playwright-core';
import { spawn } from 'node:child_process';
import fs from 'node:fs'; import path from 'node:path'; import os from 'node:os';
const exe = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const headed = process.argv[2] === 'headed';
const extra = process.argv.slice(3);
const prof = fs.mkdtempSync(path.join(os.tmpdir(), 'exp-'));
const p = spawn(exe, [`--user-data-dir=${prof}`, '--remote-debugging-port=0', '--no-first-run', '--no-default-browser-check', ...(headed ? [] : ['--headless=new']), ...extra, 'about:blank'], { stdio: 'ignore', windowsHide: !headed });
let ws;
while (!ws) { await new Promise(r => setTimeout(r, 10)); try { const l = fs.readFileSync(path.join(prof, 'DevToolsActivePort'), 'utf8').split('\n'); ws = `ws://127.0.0.1:${l[0]}${l[1]}`; } catch {} }
const b = await chromium.connectOverCDP(ws);
const pg = b.contexts()[0].pages()[0];
const ev = () => pg.evaluate(() => ({ wd: navigator.webdriver, iw: innerWidth, ih: innerHeight, ow: outerWidth, oh: outerHeight, sw: screen.width, sh: screen.height }));
await pg.goto('https://example.com');
console.log('plain   ', JSON.stringify(await ev()));
const s = await b.contexts()[0].newCDPSession(pg);
try { await s.send('Emulation.setAutomationOverride', { enabled: process.env.EN === '1' }); } catch (e) { console.log('override err', e.message); }
await pg.goto('https://example.com/?2');
console.log('override', JSON.stringify(await ev()));
if (process.env.SHOT) { await new Promise(r => setTimeout(r, 1500)); fs.writeFileSync(process.env.SHOT + '.pid', String(p.pid)); await new Promise(r => setTimeout(r, +process.env.HOLD || 6000)); }
try { await (await b.newBrowserCDPSession()).send('Browser.close'); } catch {}
await new Promise(r => setTimeout(r, 1000));
try { fs.rmSync(prof, { recursive: true, force: true }); } catch {}
