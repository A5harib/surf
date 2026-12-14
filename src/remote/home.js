// The live view's start page and bookmarks bar: the profile's bookmarks bar, what it visits most, what it
// visited last, and a few suggestions, read from Chrome's own Bookmarks, History and Favicons files.
//
// Chrome holds both files open, so they are copied to a temp folder (with their rollback journals) and read
// from there. node:sqlite needs Node 22.5 or later; on older Node the start page still works, with
// suggestions only. Nothing here is logged: URLs stay out of daemon.log, like everything else in remote mode.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { PROFILE } from '../paths.js';

const DAY = 86400000;
const WINDOW_DAYS = 60;
const HALF_LIFE_DAYS = 10;
const CACHE_MS = 60000;
const chromeMs = (t) => Number(t) - 11644473600000; // ms since 1601 (the query divides Chrome's microseconds) -> ms since 1970
const toChrome = (ms) => (ms + 11644473600000) * 1000;

// Hosts no one wants a shortcut to: sign-in hops, surf's own sync pages, local test servers.
const SKIP_HOST = /^(accounts|login|auth|sso|oauth|signin|consent)\.|^(localhost|127\.0\.0\.1|\[::1\])$/i;
const SKIP_PATH = /__surf_sync__/;
const AUTH_PATH = /\/(login|log-in|signin|sign-in|signup|logout|oauth2?|callback|authorize|checkpoint)\b/i;

export const SUGGEST = [
  ['google.com', 'https://www.google.com/'],
  ['youtube.com', 'https://www.youtube.com/'],
  ['mail.google.com', 'https://mail.google.com/'],
  ['github.com', 'https://github.com/'],
  ['wikipedia.org', 'https://en.wikipedia.org/'],
  ['reddit.com', 'https://www.reddit.com/'],
  ['x.com', 'https://x.com/'],
  ['linkedin.com', 'https://www.linkedin.com/'],
  ['news.google.com', 'https://news.google.com/'],
  ['maps.google.com', 'https://maps.google.com/'],
];

const bare = (h) => h.replace(/^www\./i, '').toLowerCase();
// A short label for a tile: "www.indeed.com" -> "Indeed", a few well-known hosts by name.
const NAMES = { 'mail.google.com': 'Gmail', 'x.com': 'X', 'news.google.com': 'News', 'maps.google.com': 'Maps', 'web.whatsapp.com': 'WhatsApp', 'docs.google.com': 'Docs', 'drive.google.com': 'Drive', 'chatgpt.com': 'ChatGPT', 'claude.ai': 'Claude',
  'youtube.com': 'YouTube', 'github.com': 'GitHub', 'linkedin.com': 'LinkedIn', 'whatsapp.com': 'WhatsApp', 'chat.whatsapp.com': 'WhatsApp chat', 'facebook.com': 'Facebook', 'reddit.com': 'Reddit' };
export function siteName(host) {
  const h = bare(host);
  if (NAMES[h]) return NAMES[h];
  const parts = h.split('.');
  const core = parts.length > 2 && parts.at(-2).length <= 3 && parts.at(-1).length <= 2 ? parts.slice(0, -2) : parts.slice(0, -1); // co.uk, com.pk
  const c = core.length ? core : parts;
  const label = c.filter((p, i) => i === c.length - 1 || !/^(m|app|web|[a-z]{2})$/.test(p)).slice(-2).join(' ') || h; // pk.indeed.com -> Indeed
  return label.replace(/(^|[\s-])\w/g, (c) => c.toUpperCase());
}

let sqlite;
async function openDb(file) {
  if (sqlite === undefined) { try { sqlite = await import('node:sqlite'); } catch { sqlite = null; } }
  if (!sqlite) return null;
  return new sqlite.DatabaseSync(file);
}

async function copyDb(name, dir) {
  const src = path.join(PROFILE, 'Default', name);
  try { await fsp.access(src); } catch { return null; }
  const dst = path.join(dir, name);
  await fsp.copyFile(src, dst);
  await fsp.copyFile(src + '-journal', dst + '-journal').catch(() => {});
  return dst;
}

let cache = null; // { at, data, allIcons, hash }

export async function homeData({ fresh = false, icons = true, haveIcons = [], hash = '' } = {}) {
  let entry = cache;
  if (fresh || !entry || Date.now() - entry.at >= CACHE_MS) {
    const data = { bookmarks: [], top: [], recent: [], suggest: [] };
    const allIcons = {};
    try { data.bookmarks = readBookmarks(); } catch {}
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'surf-home-'));
    let hist = null, fav = null;
    try {
      const hf = await copyDb('History', dir);
      hist = hf ? await openDb(hf) : null;
      if (hist) readHistory(hist, data);
      const ff = await copyDb('Favicons', dir);
      fav = ff ? await openDb(ff) : null;
    } catch {} // a half-written copy or a locked file: fall through with what we have
    const have = new Set(data.top.map((t) => t.host));
    data.suggest = SUGGEST.filter(([h]) => !have.has(h)).slice(0, 8).map(([h, url]) => ({ host: h, url, name: siteName(h) }));
    if (fav) {
      try { readIcons(fav, data, allIcons); } catch {}
    }
    try { hist?.close(); } catch {}
    try { fav?.close(); } catch {}
    fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
    const digest = crypto.createHash('sha1').update(JSON.stringify(data)).digest('base64url').slice(0, 12);
    entry = cache = { at: Date.now(), data, allIcons, hash: digest };
  }
  const haveSet = new Set(Array.isArray(haveIcons) ? haveIcons : []);
  const outIcons = {};
  if (icons) {
    let budget = 60000; // cap base64 icon payload to keep slow links snappy
    for (const [host, uri] of Object.entries(entry.allIcons)) {
      if (haveSet.has(host)) continue;
      if (uri.length > budget) continue;
      budget -= uri.length;
      outIcons[host] = uri;
    }
  }
  if (hash && hash === entry.hash && !Object.keys(outIcons).length) {
    return { unchanged: true, hash: entry.hash };
  }
  return { ...entry.data, icons: outIcons, hash: entry.hash };
}

// Chrome's bookmarks bar, in order. Chrome writes the Bookmarks file (plain JSON) only once the profile has a
// bookmark, often synced in from the person's Google account. A folder carries its links, nested folders
// flattened into it; "Other bookmarks" comes last as one more folder, where Chrome's own bar puts it.
const BM_MAX = 60;
function readBookmarks() {
  const f = path.join(PROFILE, 'Default', 'Bookmarks');
  if (!fs.existsSync(f)) return [];
  const roots = JSON.parse(fs.readFileSync(f, 'utf8')).roots || {};
  const link = (n) => {
    let u;
    try { u = new URL(n.url); } catch { return null; }
    if (!/^https?:$/.test(u.protocol)) return null; // javascript: bookmarklets, chrome:// pages
    return { name: String(n.name || bare(u.host)).slice(0, 80), url: n.url, host: bare(u.host) };
  };
  const flat = (n, out = []) => {
    for (const c of n.children || []) {
      if (out.length >= BM_MAX) break;
      if (c.type === 'folder') flat(c, out);
      else { const l = link(c); if (l) out.push(l); }
    }
    return out;
  };
  const bar = [];
  for (const c of roots.bookmark_bar?.children || []) {
    if (bar.length >= 40) break;
    if (c.type === 'folder') { const items = flat(c); if (items.length) bar.push({ name: String(c.name || 'Folder').slice(0, 80), folder: true, items }); }
    else { const l = link(c); if (l) bar.push(l); }
  }
  const other = flat(roots.other || {});
  if (other.length) bar.push({ name: 'Other bookmarks', folder: true, items: other });
  return bar;
}

function readHistory(db, data) {
  const since = toChrome(Date.now() - WINDOW_DAYS * DAY);
  // The last hop of each redirect chain only (CHAIN_END), and no subframes (core types 3 and 4).
  const rows = db.prepare(`
    SELECT u.url AS url, u.title AS title, v.visit_time / 1000 AS t
    FROM visits v JOIN urls u ON u.id = v.url
    WHERE v.visit_time > ? AND u.hidden = 0
      AND (v.transition & 0x20000000) != 0 AND (v.transition & 0xFF) NOT IN (3, 4)
    ORDER BY v.visit_time DESC LIMIT 20000`).all(since);
  const now = Date.now();
  const hosts = new Map(); // host -> { score, last, urls: Map(url -> { n, title }) }
  const seen = new Set();
  for (const r of rows) {
    let u;
    try { u = new URL(r.url); } catch { continue; }
    if (!/^https?:$/.test(u.protocol) || SKIP_HOST.test(u.hostname) || SKIP_PATH.test(u.pathname)) continue;
    const ts = chromeMs(r.t);
    const host = bare(u.host);
    let h = hosts.get(host);
    if (!h) hosts.set(host, h = { score: 0, last: ts, origin: u.origin, root: '' });
    h.score += 0.5 ** ((now - ts) / (HALF_LIFE_DAYS * DAY));
    if (u.pathname === '/' && !h.root) h.root = r.title || '';
    if (AUTH_PATH.test(u.pathname)) continue; // counts toward the site, but no one wants to reopen a login step
    // One line per page: the same title on the same site is the same page with another query string.
    const key = r.title ? `${host}\n${r.title}` : r.url;
    if (data.recent.length < 60 && !seen.has(key)) {
      seen.add(key);
      data.recent.push({ url: r.url, title: (r.title || '').slice(0, 200), host, ts });
    }
  }
  // A tile opens the site's front page: a shortcut, not a jump back into one old search or profile.
  data.top = [...hosts.entries()]
    .sort((a, b) => b[1].score - a[1].score)
    .slice(0, 12)
    .map(([host, h]) => ({ host, url: h.origin + '/', title: h.root.slice(0, 120), name: siteName(host), last: h.last }));
}

function readIcons(db, data, out) {
  const exact = db.prepare(`SELECT fb.image_data AS img FROM icon_mapping im JOIN favicon_bitmaps fb ON fb.icon_id = im.icon_id
    WHERE im.page_url = ? AND length(fb.image_data) > 0 ORDER BY abs(fb.width - 32) LIMIT 1`);
  const byHost = db.prepare(`SELECT fb.image_data AS img FROM icon_mapping im JOIN favicon_bitmaps fb ON fb.icon_id = im.icon_id
    WHERE (im.page_url LIKE ? OR im.page_url LIKE ?) AND length(fb.image_data) > 0 ORDER BY abs(fb.width - 32) LIMIT 1`);
  const marks = data.bookmarks.flatMap((b) => (b.folder ? b.items : [b])).slice(0, 24);
  const want = [...marks, ...data.top, ...data.suggest];
  let budget = 80000; // cap cached icon bytes; per-client response further caps at 60 KB
  for (const w of want) {
    if (out[w.host] || budget <= 0) continue;
    const r = exact.get(w.url) || byHost.get(`https://${w.host}/%`, `https://www.${w.host}/%`);
    if (!r?.img) continue;
    const b64 = Buffer.from(r.img).toString('base64');
    if (b64.length > 4096) continue;
    budget -= b64.length;
    out[w.host] = `data:image/png;base64,${b64}`;
  }
}
