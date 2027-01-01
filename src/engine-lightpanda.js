// Tier 2 engine: Lightpanda headless browser over raw CDP (ws).
// Much lighter RAM and faster startup than Chromium, with zero Playwright overhead.
// If Lightpanda is not installed or fails on a complex JS site, cleanly signals fallback to Tier 3.
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { spawn, execFileSync } from 'node:child_process';
import WebSocket from 'ws';
import { HOME } from './paths.js';
import { loadCookieCache, mergeCookieCache } from './engine-http.js';

const WIN = process.platform === 'win32';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const freePort = () => new Promise((resolve, reject) => {
  const srv = net.createServer();
  srv.unref();
  srv.on('error', reject);
  srv.listen(0, '127.0.0.1', () => {
    const { port } = srv.address();
    srv.close(() => resolve(port));
  });
});

export function findLightpanda(home = HOME) {
  if (process.env.SURF_LIGHTPANDA && fs.existsSync(process.env.SURF_LIGHTPANDA)) {
    return process.env.SURF_LIGHTPANDA;
  }
  const names = WIN ? ['lightpanda.exe', 'lightpanda'] : ['lightpanda'];
  const localDirs = [
    path.join(path.resolve(home), 'bin'),
    path.join(process.env.LOCALAPPDATA || '', 'surf', 'bin'),
    path.join(process.env.USERPROFILE || process.env.HOME || '', '.local', 'bin'),
  ].filter(Boolean);

  for (const dir of localDirs) {
    for (const n of names) {
      const p = path.join(dir, n);
      if (fs.existsSync(p)) return p;
    }
  }

  // Check PATH quickly.
  const pathDirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const dir of pathDirs) {
    for (const n of names) {
      const p = path.join(dir, n);
      if (fs.existsSync(p)) return p;
    }
  }
  return null;
}

class RawCdpClient {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    this.listeners = new Map();
    ws.on('message', (raw) => {
      let msg;
      try { msg = JSON.parse(String(raw)); } catch { return; }
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        else resolve(msg.result || {});
      } else if (msg.method) {
        const set = this.listeners.get(msg.method);
        if (set) for (const fn of set) fn(msg.params || {});
      }
    });
    ws.on('close', () => {
      for (const { reject } of this.pending.values()) reject(new Error('Lightpanda CDP closed'));
      this.pending.clear();
    });
  }

  send(method, params = {}, timeoutMs = 12000) {
    return new Promise((resolve, reject) => {
      const id = ++this.id;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP ${method} timed out`));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  on(method, fn) {
    if (!this.listeners.has(method)) this.listeners.set(method, new Set());
    this.listeners.get(method).add(fn);
    return () => this.listeners.get(method)?.delete(fn);
  }

  close() {
    try { this.ws.close(); } catch {}
  }
}

export class LightpandaEngine {
  constructor(home = HOME) {
    this.home = home;
    this.proc = null;
    this.port = 0;
    this.starting = null;
  }

  available() {
    return !!findLightpanda(this.home);
  }

  alive() {
    if (!this.proc?.pid) return false;
    try { process.kill(this.proc.pid, 0); return true; } catch { return false; }
  }

  async ensure() {
    if (this.alive() && this.port) return this.port;
    if (this.starting) return this.starting;
    this.starting = this.#start().finally(() => { this.starting = null; });
    return this.starting;
  }

  async #start() {
    const exe = findLightpanda(this.home);
    if (!exe) throw new Error('lightpanda binary not found');
    const port = await freePort();
    const proc = spawn(exe, ['serve', '--host', '127.0.0.1', '--port', String(port)], {
      detached: false,
      stdio: 'ignore',
      windowsHide: true,
    });
    let exited = false;
    proc.on('exit', () => { exited = true; });
    proc.unref?.();

    for (let i = 0; i < 150; i++) {
      if (exited) throw new Error('lightpanda exited during startup');
      try {
        const r = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(400) });
        if (r.ok) {
          this.proc = proc;
          this.port = port;
          return port;
        }
      } catch {}
      await sleep(20);
    }
    this.stop();
    throw new Error('lightpanda did not open CDP port in time');
  }

  stop() {
    const pid = this.proc?.pid;
    this.proc = null;
    this.port = 0;
    if (!pid) return;
    try {
      if (WIN) execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
      else process.kill(pid, 'SIGKILL');
    } catch {}
  }

  async fetchPage(url, { timeout = 15000, cookies = null } = {}) {
    const t0 = performance.now();
    if (!this.available()) {
      return { ok: false, fallback: true, reason: 'lightpanda not installed', ms: 0 };
    }
    let cdp = null;
    try {
      const port = await this.ensure();
      const verRes = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(2000) });
      const ver = await verRes.json();
      const wsUrl = ver.webSocketDebuggerUrl || `ws://127.0.0.1:${port}/`;

      const ws = await new Promise((resolve, reject) => {
        const s = new WebSocket(wsUrl);
        s.once('open', () => resolve(s));
        s.once('error', reject);
      });
      cdp = new RawCdpClient(ws);

      const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
      const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
      const sendT = (method, params = {}) => new Promise((resolve, reject) => {
        const id = ++cdp.id;
        const timer = setTimeout(() => { cdp.pending.delete(id); reject(new Error(`${method} timeout`)); }, timeout);
        timer.unref?.();
        cdp.pending.set(id, {
          resolve: (v) => { clearTimeout(timer); resolve(v); },
          reject: (e) => { clearTimeout(timer); reject(e); },
        });
        ws.send(JSON.stringify({ id, sessionId, method, params }));
      });

      await sendT('Page.enable');
      await sendT('Network.enable');

      const jar = cookies || loadCookieCache(this.home);
      if (jar.length) {
        const host = new URL(url).hostname.toLowerCase();
        const matching = jar.filter((c) => {
          const d = String(c.domain || '').toLowerCase().replace(/^\./, '');
          return d && (host === d || host.endsWith(`.${d}`));
        });
        if (matching.length) {
          await sendT('Network.setCookies', { cookies: matching }).catch(() => {});
        }
      }

      await sendT('Page.navigate', { url });
      await sleep(300);

      const evalRes = await sendT('Runtime.evaluate', {
        expression: `(() => {
          const title = document.title || '';
          const text = (document.body?.innerText || document.body?.textContent || '').trim();
          const html = document.documentElement?.outerHTML || '';
          const links = [...document.querySelectorAll('a[href]')].slice(0, 100).map(a => ({
            text: (a.innerText || a.textContent || '').trim() || a.href,
            href: a.href
          }));
          return JSON.stringify({ url: location.href, title, text, html, links });
        })()`,
        returnByValue: true,
      });

      const raw = evalRes?.result?.value;
      if (!raw) throw new Error('empty evaluate result');
      const data = JSON.parse(raw);

      // Sync any new cookies back to cache.
      try {
        const { cookies: outCookies } = await sendT('Network.getCookies', { urls: [data.url || url] });
        if (outCookies?.length) mergeCookieCache(outCookies, this.home);
      } catch {}

      await cdp.send('Target.closeTarget', { targetId }).catch(() => {});

      const lines = [`# ${data.title || '(untitled)'}`, `url: ${data.url || url}`, 'engine: lightpanda'];
      if (data.text) lines.push(data.text.slice(0, 6000));
      data.links.slice(0, 60).forEach((l, i) => lines.push(`@e${i + 1} link "${l.text.slice(0, 100)}" -> ${l.href}`));

      return {
        ok: true,
        engine: 'lightpanda',
        url: data.url || url,
        title: data.title,
        text: data.text,
        html: data.html,
        links: data.links,
        snap: lines.join('\n'),
        ms: Math.round((performance.now() - t0) * 10) / 10,
      };
    } catch (e) {
      return {
        ok: false,
        fallback: true,
        reason: e?.message || String(e),
        ms: Math.round((performance.now() - t0) * 10) / 10,
      };
    } finally {
      cdp?.close();
    }
  }
}
