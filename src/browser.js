// Chrome lifecycle. We spawn real Chrome ourselves (not playwright.launch) so the
// window the user sees in headed mode is a plain browser: no automation banner,
// no --enable-automation, Google sign-in works, the password manager works.
import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { chromium } from 'playwright-core';
import { PROFILE } from './paths.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function findChrome() {
  if (process.env.SURF_CHROME) return process.env.SURF_CHROME;
  const env = process.env;
  const candidates = process.platform === 'win32' ? [
    `${env.PROGRAMFILES}\\Google\\Chrome\\Application\\chrome.exe`,
    `${env['PROGRAMFILES(X86)']}\\Google\\Chrome\\Application\\chrome.exe`,
    `${env.LOCALAPPDATA}\\Google\\Chrome\\Application\\chrome.exe`,
    `${env.PROGRAMFILES}\\Chromium\\Application\\chrome.exe`,
  ] : process.platform === 'darwin' ? [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
  ] : ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/snap/bin/chromium'];
  const hit = candidates.find((p) => p && fs.existsSync(p));
  if (hit) return hit;
  try { const p = chromium.executablePath(); if (fs.existsSync(p)) return p; } catch {}
  throw new Error('no Chrome or Chromium found. Install Chrome or set SURF_CHROME to the binary path.');
}

function chromeVersion(exe) {
  // Windows chrome.exe prints nothing for --version; the version is a sibling folder name.
  try {
    const dir = fs.readdirSync(path.dirname(exe)).find((d) => /^\d+\.\d+\.\d+\.\d+$/.test(d));
    if (dir) return dir;
  } catch {}
  try { return execFileSync(exe, ['--version'], { encoding: 'utf8', timeout: 5000 }).match(/\d+\.\d+\.\d+\.\d+/)?.[0]; } catch {}
  return null;
}

function headlessUA(version) {
  const major = version.split('.')[0];
  const os = process.platform === 'win32' ? 'Windows NT 10.0; Win64; x64'
    : process.platform === 'darwin' ? 'Macintosh; Intel Mac OS X 10_15_7' : 'X11; Linux x86_64';
  return `Mozilla/5.0 (${os}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;
}

export class Session {
  constructor() {
    this.browser = null;
    this.context = null;
    this.current = null;
    this.headed = false;
    this.proc = null;
    this.launching = null;
  }

  async launch(headed = this.headed, urls = []) {
    const exe = findChrome();
    fs.mkdirSync(PROFILE, { recursive: true });
    const portFile = path.join(PROFILE, 'DevToolsActivePort');
    try { fs.unlinkSync(portFile); } catch {}
    const args = [
      `--user-data-dir=${PROFILE}`,
      '--remote-debugging-port=0',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-blink-features=AutomationControlled',
      '--window-size=1280,900',
    ];
    if (!headed) {
      args.push('--headless=new', '--hide-scrollbars', '--mute-audio');
      const v = chromeVersion(exe);
      if (v) args.push(`--user-agent=${headlessUA(v)}`);
    }
    args.push(...(urls.length ? urls : ['about:blank']));
    this.proc = spawn(exe, args, { detached: true, stdio: 'ignore', windowsHide: !headed });
    this.proc.unref();

    let port;
    for (let i = 0; i < 300 && !port; i++) {
      await sleep(50);
      try { port = fs.readFileSync(portFile, 'utf8').split('\n')[0].trim(); } catch {}
    }
    if (!port) throw new Error('Chrome did not open a debugging port within 15s. Is another Chrome using this profile? Try "surf stop".');

    this.browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
    this.headed = headed;
    this.context = this.browser.contexts()[0];
    this.context.on('page', (p) => { this.current = p; });
    this.browser.on('disconnected', () => {
      this.browser = this.context = this.current = null;
      this.headed = false; // closing the visible window hands control back to headless
    });
    const pages = this.context.pages();
    this.current = pages[pages.length - 1] || await this.context.newPage();
  }

  async ensure() {
    if (this.browser?.isConnected()) return;
    if (!this.launching) this.launching = this.launch().finally(() => { this.launching = null; });
    await this.launching;
  }

  async page() {
    await this.ensure();
    if (!this.current || this.current.isClosed()) {
      const pages = this.context.pages();
      this.current = pages[pages.length - 1] || await this.context.newPage();
    }
    return this.current;
  }

  pages() { return this.context ? this.context.pages() : []; }

  async close() {
    if (!this.browser) return;
    const b = this.browser;
    try {
      const cdp = await b.newBrowserCDPSession();
      await cdp.send('Browser.close');
    } catch {}
    for (let i = 0; i < 100 && b.isConnected(); i++) await sleep(50);
    this.browser = this.context = this.current = null;
    // Chrome holds a lock on the profile until the process is fully gone.
    for (let i = 0; i < 100 && fs.existsSync(path.join(PROFILE, 'lockfile')); i++) await sleep(50);
  }

  // Swap headless <-> headed on the same profile, keeping open tabs.
  async relaunch(headed) {
    const urls = this.pages().map((p) => p.url()).filter((u) => u && u !== 'about:blank');
    await this.close();
    await this.launch(headed, urls);
  }
}
