import { chromium } from 'playwright-core';
import { spawn } from 'node:child_process';
import fs from 'node:fs'; import path from 'node:path'; import os from 'node:os';
const exe = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const sets = JSON.parse(process.argv[2]);
const med = a => a.sort((x, y) => x - y)[a.length >> 1];
// warm-up (disk cache)
for (const [name, extra] of Object.entries(sets)) {
  const P = [], C = [];
  for (let i = 0; i < 6; i++) {
    const prof = fs.mkdtempSync(path.join(os.tmpdir(), 'exp-'));
    const t0 = performance.now();
    const p = spawn(exe, [`--user-data-dir=${prof}`, '--remote-debugging-port=0', '--no-first-run', '--headless=new', '--window-size=1296,895', ...extra, 'about:blank'], { stdio: 'ignore', windowsHide: true });
    let ws;
    while (!ws) { await new Promise(r => setTimeout(r, 5)); try { const l = fs.readFileSync(path.join(prof, 'DevToolsActivePort'), 'utf8').split('\n'); ws = `ws://127.0.0.1:${l[0]}${l[1]}`; } catch {} }
    const t1 = performance.now();
    const b = await chromium.connectOverCDP(ws);
    const t2 = performance.now();
    if (i) { P.push(t1 - t0); C.push(t2 - t1); }
    try { await (await b.newBrowserCDPSession()).send('Browser.close'); } catch {}
    await new Promise(r => p.once('exit', r));
    try { fs.rmSync(prof, { recursive: true, force: true }); } catch {}
  }
  console.log(name.padEnd(12), 'port', Math.round(med(P)), 'connect', Math.round(med(C)), 'all', P.map(Math.round).join(','));
}
