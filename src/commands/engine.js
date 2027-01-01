// surf engine [status|auto|http|lightpanda|shell|chrome]
// surf read <url> [--snap] [--links] [--html] [--engine auto|http|lightpanda|shell|chrome]
import { HOME } from '../paths.js';
import { getEngine, setEngineMode, ENGINE_MODES } from '../engine.js';
import { normalizeUrl, shortUrl } from './shared.js';

export const commands = {
  async engine(s, [arg], f) {
    const eng = getEngine(HOME);
    if (!arg || arg === 'status') {
      const st = eng.status();
      if (f.json) return st;
      return [
        `engine: ${st.mode}`,
        `tier 1 http: ready (${st.tiers.http.cachedCookies} cached cookies, ${st.tiers.http.hits} hits, avg ${st.tiers.http.avgMs}ms)`,
        `tier 2 lightpanda: ${st.tiers.lightpanda.available ? `ready (${st.tiers.lightpanda.binary})` : 'not installed'} (${st.tiers.lightpanda.hits} hits, ${st.tiers.lightpanda.fallbacks} fallbacks)`,
        `tier 3 headless-shell: ${st.tiers.headlessShell.available ? st.tiers.headlessShell.binary : 'not installed (using lean Chrome)'}`,
        `tier 3 chrome: ${st.tiers.chrome.binary || 'not found'} (${st.tiers.chrome.hits} hits)`,
      ].join('\n');
    }
    if (!ENGINE_MODES.includes(arg.toLowerCase())) {
      throw new Error(`unknown engine mode "${arg}". Use: ${ENGINE_MODES.join(' | ')} | status`);
    }
    const mode = setEngineMode(arg, HOME);
    return `engine: ${mode}`;
  },

  async read(s, [rawUrl], f) {
    if (!rawUrl) throw new Error('usage: surf read <url> [--snap] [--links] [--html] [--engine auto|http|lightpanda|shell|chrome]');
    const url = normalizeUrl(rawUrl);
    const eng = getEngine(HOME);
    const mode = typeof f.engine === 'string' ? f.engine : eng.mode();
    const res = await eng.tryFastFetch(url, { mode, timeout: f.timeout ? Number(f.timeout) : 12000 });
    if (res.ok) {
      eng.setVirtual(s, res);
      if (f.json) return { engine: res.engine, url: res.url, title: res.title, ms: res.ms, text: res.text, links: res.links };
      if (f.html) return res.html;
      if (f.links) return res.links.length ? res.links.map((l) => `${l.text} -> ${l.href}`).join('\n') : '(no links)';
      if (f.snap) return res.snap;
      return `${res.title || '(untitled)'}\n${shortUrl(res.url)} [${res.engine}, ${res.ms}ms]\n${res.text.slice(0, f.max ? Number(f.max) : 4000)}`;
    }
    // Fallback to Tier 3 browser (chrome-headless-shell / Chrome).
    const t0 = performance.now();
    await s.ensure();
    const page = await s.page();
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: f.timeout ? Number(f.timeout) : 30000 });
    const title = await page.title().catch(() => '');
    const finalUrl = page.url();
    const ms = Math.round((performance.now() - t0) * 10) / 10;
    eng.recordBrowserHit(ms);
    eng.clearVirtual(s);
    if (f.html) return page.content();
    if (f.links) {
      const links = await page.evaluate(() => [...document.querySelectorAll('a[href]')].slice(0, 100).map((a) => `${(a.innerText || '').trim() || a.href} -> ${a.href}`));
      return links.length ? links.join('\n') : '(no links)';
    }
    const text = await page.evaluate(() => (document.body?.innerText || '').trim());
    if (f.json) return { engine: 'browser', url: finalUrl, title, ms, text };
    return `${title || '(untitled)'}\n${shortUrl(finalUrl)} [browser, ${ms}ms]\n${text.slice(0, f.max ? Number(f.max) : 4000)}`;
  },
};

export const noBrowser = ['engine', 'read'];
