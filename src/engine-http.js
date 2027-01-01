// Tier 1 engine: plain HTTP fetch with persisted cookies and fast HTML extraction.
// Zero browser process, ~1-5 ms per request, ~0 MB extra RAM.
// Falls back to Tier 2 (Lightpanda) or Tier 3 (chrome-headless-shell / Chrome) when a page
// requires JavaScript, hits a bot wall, or needs interactive/visual rendering.
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';
import { HOME } from './paths.js';

const AGENTS = {
  'http:': new http.Agent({ keepAlive: true, maxSockets: 8 }),
  'https:': new https.Agent({ keepAlive: true, maxSockets: 8 }),
};

const DEFAULT_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36';

// Domains that always need JS execution to render real content.
const JS_REQUIRED_HOSTS = new Set([
  'instagram.com',
  'www.instagram.com',
  'x.com',
  'twitter.com',
  'www.twitter.com',
  'figma.com',
  'www.figma.com',
  'docs.google.com',
  'sheets.google.com',
  'slides.google.com',
  'mail.google.com',
  'web.whatsapp.com',
  'discord.com',
  'app.slack.com',
]);

// ---- cookie cache (<home>/cookies-cache.json) ------------------------------

const cookieCachePath = (home = HOME) => path.join(path.resolve(home), 'cookies-cache.json');

export function loadCookieCache(home = HOME) {
  try {
    const raw = JSON.parse(fs.readFileSync(cookieCachePath(home), 'utf8'));
    return Array.isArray(raw?.cookies) ? raw.cookies : Array.isArray(raw) ? raw : [];
  } catch {
    return [];
  }
}

export function saveCookieCache(cookies, home = HOME) {
  if (!Array.isArray(cookies)) return;
  const f = cookieCachePath(home);
  try {
    fs.mkdirSync(path.dirname(f), { recursive: true, mode: 0o700 });
    const tmp = `${f}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ updatedAt: Date.now(), cookies }), { mode: 0o600 });
    fs.renameSync(tmp, f);
  } catch {}
}

export function mergeCookieCache(incoming, home = HOME) {
  if (!Array.isArray(incoming) || !incoming.length) return loadCookieCache(home);
  const map = new Map();
  const key = (c) => `${(c.domain || '').toLowerCase()}|${c.path || '/'}|${c.name}`;
  const nowSec = Date.now() / 1000;
  for (const c of loadCookieCache(home)) {
    if (c?.name && c?.domain && (!c.expires || c.expires <= 0 || c.expires > nowSec)) map.set(key(c), c);
  }
  for (const c of incoming) {
    if (!c?.name || !c?.domain) continue;
    if (c.expires && c.expires > 0 && c.expires <= nowSec) map.delete(key(c));
    else map.set(key(c), c);
  }
  const merged = [...map.values()];
  saveCookieCache(merged, home);
  return merged;
}

function domainMatches(host, cookieDomain) {
  const h = host.toLowerCase();
  const d = String(cookieDomain || '').toLowerCase().replace(/^\./, '');
  if (!d) return false;
  return h === d || h.endsWith(`.${d}`);
}

export function cookieHeaderFor(url, cookies) {
  if (!cookies?.length) return '';
  let u;
  try { u = new URL(url); } catch { return ''; }
  const nowSec = Date.now() / 1000;
  const isHttps = u.protocol === 'https:';
  const pathname = u.pathname || '/';
  const matched = [];
  for (const c of cookies) {
    if (!c?.name || c.value === undefined) continue;
    if (c.expires && c.expires > 0 && c.expires < nowSec) continue;
    if (c.secure && !isHttps) continue;
    if (!domainMatches(u.hostname, c.domain)) continue;
    const cp = c.path || '/';
    if (pathname !== cp && !pathname.startsWith(cp.endsWith('/') ? cp : `${cp}/`)) continue;
    matched.push(`${c.name}=${c.value}`);
  }
  return matched.join('; ');
}

function parseSetCookies(setCookieHeader, url) {
  if (!setCookieHeader) return [];
  const list = Array.isArray(setCookieHeader) ? setCookieHeader : [setCookieHeader];
  let u;
  try { u = new URL(url); } catch { return []; }
  const out = [];
  for (const raw of list) {
    const parts = String(raw).split(';').map((s) => s.trim()).filter(Boolean);
    if (!parts.length) continue;
    const eq = parts[0].indexOf('=');
    if (eq < 1) continue;
    const c = {
      name: parts[0].slice(0, eq).trim(),
      value: parts[0].slice(eq + 1).trim(),
      domain: u.hostname,
      path: '/',
      secure: false,
      httpOnly: false,
    };
    for (const attr of parts.slice(1)) {
      const idx = attr.indexOf('=');
      const k = (idx >= 0 ? attr.slice(0, idx) : attr).trim().toLowerCase();
      const v = idx >= 0 ? attr.slice(idx + 1).trim() : '';
      if (k === 'domain' && v) c.domain = v;
      else if (k === 'path' && v) c.path = v;
      else if (k === 'secure') c.secure = true;
      else if (k === 'httponly') c.httpOnly = true;
      else if (k === 'max-age' && Number.isFinite(Number(v))) c.expires = Math.floor(Date.now() / 1000) + Number(v);
      else if (k === 'expires' && v) { const t = Date.parse(v); if (Number.isFinite(t)) c.expires = Math.floor(t / 1000); }
    }
    out.push(c);
  }
  return out;
}

// ---- HTML parsing (fast, zero dependencies) --------------------------------

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'" };
function decodeEntities(s) {
  return String(s || '').replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (m, code) => {
    if (ENTITIES[code]) return ENTITIES[code];
    if (code.startsWith('#x') || code.startsWith('#X')) {
      const n = parseInt(code.slice(2), 16);
      return Number.isFinite(n) ? String.fromCodePoint(n) : m;
    }
    if (code.startsWith('#')) {
      const n = parseInt(code.slice(1), 10);
      return Number.isFinite(n) ? String.fromCodePoint(n) : m;
    }
    return m;
  });
}

function stripNonContent(html) {
  return String(html || '')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|svg|template)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ');
}

export function extractHtml(html, baseUrl) {
  const titleMatch = html.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
  const title = decodeEntities((titleMatch?.[1] || '').replace(/\s+/g, ' ').trim());

  const cleaned = stripNonContent(html);
  const text = decodeEntities(
    cleaned
      .replace(/<\/(p|div|li|tr|h[1-6]|br|section|article|header|footer|main)\b[^>]*>/gi, '\n')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<[^>]+>/g, ' ')
  )
    .replace(/[ \t\r]+/g, ' ')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  const links = [];
  const linkRe = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = linkRe.exec(cleaned)) !== null && links.length < 300) {
    const attrs = m[1] || '';
    const hrefM = attrs.match(/\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
    if (!hrefM) continue;
    const rawHref = decodeEntities(hrefM[1] ?? hrefM[2] ?? hrefM[3] ?? '').trim();
    if (!rawHref || rawHref.startsWith('javascript:')) continue;
    let href = rawHref;
    try { href = new URL(rawHref, baseUrl).href; } catch {}
    const label = decodeEntities(m[2].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim());
    links.push({ text: label || href, href });
  }

  // Compact snapshot matching surf snap style for read-only HTTP pages.
  const lines = [`# ${title || '(untitled)'}`, `url: ${baseUrl}`, 'engine: http (0 MB browser RAM)'];
  const bodySnippet = text.slice(0, 6000);
  if (bodySnippet) lines.push(bodySnippet);
  let refIdx = 1;
  for (const l of links.slice(0, 60)) {
    lines.push(`@e${refIdx++} link "${l.text.slice(0, 100)}" -> ${l.href}`);
  }

  return { title, text, links, snap: lines.join('\n') };
}

// Decide whether a page needs a real JS engine instead of plain HTTP.
export function detectNeedsJs(url, status, headers, body, extracted) {
  let host = '';
  try { host = new URL(url).hostname.toLowerCase(); } catch {}
  if (JS_REQUIRED_HOSTS.has(host)) return { needsJs: true, reason: `js-required host (${host})` };

  const ctype = String(headers['content-type'] || '').toLowerCase();
  if (ctype.includes('application/json') || ctype.includes('text/plain') || ctype.includes('application/xml')) {
    return { needsJs: false, reason: 'non-html data' };
  }

  if (status === 403 || status === 429 || status === 503) {
    const lc = body.slice(0, 8000).toLowerCase();
    if (/just a moment|checking your browser|cf-chl|cloudflare|attention required|enable javascript|captcha/i.test(lc)) {
      return { needsJs: true, reason: `challenge/wall (${status})` };
    }
  }

  const lcHead = body.slice(0, 12000).toLowerCase();
  if (/you need to enable javascript|please enable javascript|javascript is required/i.test(lcHead)) {
    return { needsJs: true, reason: 'noscript gate' };
  }

  // Empty SPA mount point with minimal visible text and script tags.
  const hasScript = /<script\b/i.test(body);
  const hasSpaRoot = /<div\b[^>]*\bid=["'](?:root|app|__next|__nuxt|mount)["'][^>]*>\s*<\/div>/i.test(body);
  if (hasScript && hasSpaRoot && extracted.text.length < 160) {
    return { needsJs: true, reason: 'empty SPA shell' };
  }

  // Page has interactive forms or heavy inline JS app signals when text is tiny.
  if (hasScript && extracted.text.length < 40 && body.length > 1500) {
    return { needsJs: true, reason: 'script-driven page' };
  }

  return { needsJs: false, reason: 'static/ssr html' };
}

// ---- HTTP request with redirects -------------------------------------------

function rawRequest(url, { method = 'GET', headers = {}, timeout = 12000 } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const mod = u.protocol === 'https:' ? https : http;
    const req = mod.request(u, {
      method,
      agent: AGENTS[u.protocol],
      headers: {
        'user-agent': DEFAULT_UA,
        accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'accept-language': 'en-US,en;q=0.9',
        'accept-encoding': 'identity',
        ...headers,
      },
    }, (res) => {
      const chunks = [];
      let total = 0;
      const MAX = 4 * 1024 * 1024;
      res.on('data', (c) => {
        total += c.length;
        if (total <= MAX) chunks.push(c);
      });
      res.on('end', () => resolve({
        status: res.statusCode || 0,
        headers: res.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      }));
      res.on('error', reject);
    });
    req.setTimeout(timeout, () => req.destroy(new Error(`HTTP timeout after ${timeout}ms`)));
    req.on('error', reject);
    req.end();
  });
}

export async function httpFetchPage(url, { home = HOME, cookies = null, timeout = 12000, maxRedirects = 5, forceHttp = false } = {}) {
  const t0 = performance.now();
  let currentUrl = url;
  if (!/^https?:\/\//i.test(currentUrl)) {
    return { ok: false, fallback: true, reason: 'non-http scheme', ms: 0 };
  }
  if (!forceHttp) {
    try {
      const host = new URL(currentUrl).hostname.toLowerCase();
      if (JS_REQUIRED_HOSTS.has(host)) {
        return { ok: false, fallback: true, reason: `js-required host (${host})`, ms: 0 };
      }
    } catch {}
  }

  let jar = cookies || loadCookieCache(home);
  const newCookies = [];

  try {
    let res;
    for (let hop = 0; hop <= maxRedirects; hop++) {
      const cookieHdr = cookieHeaderFor(currentUrl, jar);
      const headers = cookieHdr ? { cookie: cookieHdr } : {};
      res = await rawRequest(currentUrl, { headers, timeout });
      const set = parseSetCookies(res.headers['set-cookie'], currentUrl);
      if (set.length) {
        newCookies.push(...set);
        jar = [...jar, ...set];
      }
      if (res.status >= 300 && res.status < 400 && res.headers.location && hop < maxRedirects) {
        currentUrl = new URL(res.headers.location, currentUrl).href;
        continue;
      }
      break;
    }

    if (newCookies.length) mergeCookieCache(newCookies, home);

    const ctype = String(res.headers['content-type'] || '').toLowerCase();
    const isJson = ctype.includes('application/json');
    const extracted = isJson
      ? { title: currentUrl, text: res.body, links: [], snap: `# ${currentUrl}\nurl: ${currentUrl}\nengine: http (0 MB browser RAM)\n${res.body.slice(0, 6000)}` }
      : extractHtml(res.body, currentUrl);

    if (!forceHttp) {
      const check = detectNeedsJs(currentUrl, res.status, res.headers, res.body, extracted);
      if (check.needsJs) {
        return { ok: false, fallback: true, reason: check.reason, status: res.status, ms: Math.round((performance.now() - t0) * 10) / 10 };
      }
    }

    return {
      ok: true,
      engine: 'http',
      status: res.status,
      url: currentUrl,
      title: extracted.title,
      text: extracted.text,
      html: res.body,
      links: extracted.links,
      snap: extracted.snap,
      headers: res.headers,
      ms: Math.round((performance.now() - t0) * 10) / 10,
    };
  } catch (e) {
    return {
      ok: false,
      fallback: true,
      reason: e?.message || String(e),
      ms: Math.round((performance.now() - t0) * 10) / 10,
    };
  }
}
