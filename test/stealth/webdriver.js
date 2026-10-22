// Which navigator.webdriver patch does BrowserScan accept? Headed off-screen Chrome, attached with connectOverCDP.
// Variants: raw (no patch), arrow (what src/browser.js does today), proxy (Proxy around the native getter), del (delete the property).
// Usage: node test/stealth/webdriver.js [--variants raw,arrow,proxy,del]
// Kills only the Chrome it spawned (by pid tree), so it can run beside run.js.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';

const OUT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'out');
fs.mkdirSync(OUT, { recursive: true });
const { chromium } = createRequire(import.meta.url)('playwright-core');
const EXE = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const argv = process.argv.slice(2);
const VARIANTS = (argv[argv.indexOf('--variants') + 1] || 'raw,rawport,arrow,proxy,del').split(',');

const PATCH = {
  raw: '',
  rawport: '',
  arrow: `try{if(navigator.webdriver)Object.defineProperty(Navigator.prototype,'webdriver',{get:()=>false,configurable:true,enumerable:true})}catch{}`,
  proxy: `try{const d=Object.getOwnPropertyDescriptor(Navigator.prototype,'webdriver');if(d&&d.get&&navigator.webdriver){Object.defineProperty(Navigator.prototype,'webdriver',{get:new Proxy(d.get,{apply:()=>false}),set:d.set,configurable:true,enumerable:true})}}catch{}`,
  del: `try{delete Navigator.prototype.webdriver}catch{}`,
};

let PORT = 0;
async function one(v) {
  PORT = 49333 + Math.floor(Math.random() * 500);
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), `surf-stealth-wd${v}-`));
  const args = [`--user-data-dir=${profile}`, `--remote-debugging-port=${v.startsWith('rawport') ? PORT : 0}`, '--no-first-run', '--no-default-browser-check', '--hide-crash-restore-bubble', '--mute-audio',
    '--window-position=-32000,-32000', '--window-size=1296,895', '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding', '--disable-background-timer-throttling', 'about:blank', ...(v === 'rawporth' ? ['--headless=new'] : [])];
  const proc = spawn(EXE, args, { detached: true, stdio: 'ignore' });
  proc.unref();
  const res = { v };
  let browser;
  try {
    let ws;
    await sleep(v.startsWith('rawport') ? 3000 : 0);
    for (let i = 0; i < 2000 && !ws && v !== 'rawport'; i++) {
      try { const [port, p] = fs.readFileSync(path.join(profile, 'DevToolsActivePort'), 'utf8').split('\n'); if (port && p) ws = `ws://127.0.0.1:${port.trim()}${p.trim()}`; } catch {}
      await sleep(10);
    }
    browser = await chromium.connectOverCDP(v.startsWith('rawport') ? `http://127.0.0.1:${PORT}` : ws, { timeout: 40000 });
    const ctx = browser.contexts()[0];
    if (PATCH[v]) await ctx.addInitScript(PATCH[v]);
    const page = ctx.pages()[0] || await ctx.newPage();
    await page.goto('https://www.browserscan.net/bot-detection', { waitUntil: 'domcontentloaded', timeout: 30000 });
    await sleep(9000);
    res.desc = await page.evaluate(() => {
      const d = Object.getOwnPropertyDescriptor(Navigator.prototype, 'webdriver');
      return { value: navigator.webdriver, has: !!d, getter: d && d.get ? Function.prototype.toString.call(d.get) : null, name: d && d.get ? d.get.name : null };
    });
    res.result = await page.evaluate(() => { const m = document.body.innerText.match(/Test Results?:?\s*([^\n]+)/i); return m ? m[1] : null; });
    await page.screenshot({ path: path.join(OUT, `wd-${v}.png`), clip: { x: 0, y: 0, width: 1296, height: 700 } });
  } catch (e) { res.error = e.message.split('\n')[0]; }
  try { await Promise.race([browser?.close(), sleep(3000)]); } catch {}
  try { execFileSync('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }); } catch {}
  return res;
}

const all = [];
for (const v of VARIANTS) { const r = await one(v); console.log(JSON.stringify(r)); all.push(r); }
fs.writeFileSync(path.join(OUT, 'webdriver.json'), JSON.stringify(all, null, 2));
process.exit(0);
