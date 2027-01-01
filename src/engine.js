// Three-tier engine coordinator:
//   Tier 1: Plain HTTP with cached cookies (0 MB browser RAM, ~1-5 ms)
//   Tier 2: Lightpanda over raw CDP (minimal RAM, JS execution)
//   Tier 3: chrome-headless-shell / lean Chrome (full compatibility, screenshots, person mode)
import fs from 'node:fs';
import path from 'node:path';
import { HOME } from './paths.js';
import { httpFetchPage, loadCookieCache, mergeCookieCache } from './engine-http.js';
import { LightpandaEngine, findLightpanda } from './engine-lightpanda.js';
import { findHeadlessShell, findChrome } from './browser.js';

export const ENGINE_MODES = ['auto', 'http', 'lightpanda', 'shell', 'chrome'];

const cfgPath = (home = HOME) => path.join(path.resolve(home), 'engine.json');

function readJSON(f) {
  try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; }
}

function writeJSON(f, obj) {
  fs.mkdirSync(path.dirname(f), { recursive: true, mode: 0o700 });
  const tmp = `${f}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, f);
}

export function getEngineMode(home = HOME) {
  const env = (process.env.SURF_ENGINE || '').trim().toLowerCase();
  if (ENGINE_MODES.includes(env)) return env;
  const saved = readJSON(cfgPath(home))?.mode;
  if (ENGINE_MODES.includes(saved)) return saved;
  return 'auto';
}

export function setEngineMode(mode, home = HOME) {
  const m = String(mode || '').trim().toLowerCase();
  if (!ENGINE_MODES.includes(m)) {
    throw new Error(`unknown engine mode "${mode}". Use one of: ${ENGINE_MODES.join(', ')}`);
  }
  writeJSON(cfgPath(home), { mode: m, updatedAt: new Date().toISOString() });
  return m;
}

export class EngineManager {
  constructor(home = HOME) {
    this.home = home;
    this.lightpanda = new LightpandaEngine(home);
    this.virtualPages = new Map(); // agentKey -> { engine, url, title, text, html, links, snap, fetchedAt }
    this.stats = {
      http: { hits: 0, fallbacks: 0, totalMs: 0 },
      lightpanda: { hits: 0, fallbacks: 0, totalMs: 0 },
      browser: { hits: 0, totalMs: 0 },
    };
  }

  mode() {
    return getEngineMode(this.home);
  }

  virtualKey(session) {
    return session?.agent || '__default__';
  }

  getVirtual(session) {
    return this.virtualPages.get(this.virtualKey(session)) || null;
  }

  setVirtual(session, page) {
    this.virtualPages.set(this.virtualKey(session), { ...page, fetchedAt: Date.now() });
  }

  clearVirtual(session) {
    this.virtualPages.delete(this.virtualKey(session));
  }

  recordBrowserHit(ms) {
    this.stats.browser.hits++;
    this.stats.browser.totalMs += Math.max(0, Number(ms) || 0);
  }

  // Try Tier 1 (HTTP) -> Tier 2 (Lightpanda) according to mode.
  // Returns { ok: true, engine, url, title, text, html, links, snap, ms } or { ok: false, fallback: true, reason }.
  async tryFastFetch(url, { mode = this.mode(), timeout = 12000, cookies = null } = {}) {
    if (mode === 'chrome' || mode === 'shell') {
      return { ok: false, fallback: true, reason: `engine mode is ${mode}` };
    }

    // Tier 1: Plain HTTP
    if (mode === 'auto' || mode === 'http') {
      const r = await httpFetchPage(url, {
        home: this.home,
        cookies,
        timeout,
        forceHttp: mode === 'http',
      });
      if (r.ok) {
        this.stats.http.hits++;
        this.stats.http.totalMs += r.ms;
        return r;
      }
      this.stats.http.fallbacks++;
      if (mode === 'http') return r;
    }

    // Tier 2: Lightpanda CDP
    if (mode === 'auto' || mode === 'lightpanda') {
      const r = await this.lightpanda.fetchPage(url, { timeout, cookies });
      if (r.ok) {
        this.stats.lightpanda.hits++;
        this.stats.lightpanda.totalMs += r.ms;
        return r;
      }
      this.stats.lightpanda.fallbacks++;
      if (mode === 'lightpanda') return r;
    }

    return { ok: false, fallback: true, reason: 'fell through to Tier 3 browser' };
  }

  // Sync live browser cookies into cookies-cache.json so Tier 1/2 stay signed in.
  async syncCookiesFromSession(session) {
    try {
      const root = session?.root || session;
      if (!root?.browser?.isConnected?.()) return 0;
      const cdp = await root.browser.newBrowserCDPSession();
      try {
        const { cookies = [] } = await cdp.send('Storage.getCookies', {});
        if (cookies.length) mergeCookieCache(cookies, this.home);
        return cookies.length;
      } finally {
        cdp.detach().catch(() => {});
      }
    } catch {
      return 0;
    }
  }

  status() {
    const mode = this.mode();
    const lp = findLightpanda(this.home);
    const shell = findHeadlessShell(this.home);
    let chrome = null;
    try { chrome = findChrome(); } catch {}
    const avg = (s) => (s.hits ? Math.round((s.totalMs / s.hits) * 10) / 10 : 0);
    return {
      mode,
      tiers: {
        http: { available: true, cachedCookies: loadCookieCache(this.home).length, hits: this.stats.http.hits, fallbacks: this.stats.http.fallbacks, avgMs: avg(this.stats.http) },
        lightpanda: { available: !!lp, binary: lp || null, running: this.lightpanda.alive(), hits: this.stats.lightpanda.hits, fallbacks: this.stats.lightpanda.fallbacks, avgMs: avg(this.stats.lightpanda) },
        headlessShell: { available: !!shell, binary: shell || null },
        chrome: { available: !!chrome, binary: chrome || null, hits: this.stats.browser.hits, avgMs: avg(this.stats.browser) },
      },
      virtualPages: this.virtualPages.size,
    };
  }

  stop() {
    this.lightpanda.stop();
    this.virtualPages.clear();
  }
}

let singleton = null;
export function getEngine(home = HOME) {
  if (!singleton || singleton.home !== home) {
    singleton = new EngineManager(home);
  }
  return singleton;
}
