// Custom extensions for the agent's Chrome, per profile.
//
// Why CDP and not flags: Google Chrome 137+ ignores --load-extension, and on Chrome 156
// --disable-extensions-except disables the listed extension too (measured, see docs/extensions.md).
// What works: start Chrome with --enable-unsafe-extension-debugging and call the browser-level
// CDP method Extensions.loadUnpacked over the normal debug port. Loaded extensions do not survive a
// restart, so browser.js loads the list again after every launch.
//
// The list lives in <home>/extensions.json. Folders are used in place (edit and "surf ext reload").
// A .zip, a .crx or a Chrome Web Store id/URL is unpacked into <home>/extensions/<name>.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { HOME } from './paths.js';

const LIST = path.join(HOME, 'extensions.json');
const DIR = path.join(HOME, 'extensions');
const WIN = process.platform === 'win32';

export function extList() {
  try { const v = JSON.parse(fs.readFileSync(LIST, 'utf8')); return Array.isArray(v) ? v : []; } catch { return []; }
}
function save(list) {
  fs.mkdirSync(HOME, { recursive: true });
  fs.writeFileSync(LIST, JSON.stringify(list, null, 2));
}

// "__MSG_appName__" names come from _locales/<default_locale>/messages.json.
function manifestInfo(dir) {
  const file = path.join(dir, 'manifest.json');
  if (!fs.existsSync(file)) throw new Error(`no manifest.json in ${dir}. Point at the folder that holds manifest.json.`);
  const m = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  let name = String(m.name || path.basename(dir));
  const msg = /^__MSG_(.+)__$/.exec(name);
  if (msg) {
    try {
      const loc = JSON.parse(fs.readFileSync(path.join(dir, '_locales', m.default_locale || 'en', 'messages.json'), 'utf8').replace(/^\uFEFF/, ''));
      const key = Object.keys(loc).find((k) => k.toLowerCase() === msg[1].toLowerCase());
      if (key) name = loc[key].message;
    } catch {}
  }
  return { name, version: String(m.version || '') };
}

const WEBSTORE_ID = /^[a-p]{32}$/;
function webstoreId(src) {
  if (WEBSTORE_ID.test(src)) return src;
  const m = /^https?:\/\/(?:chromewebstore\.google\.com|chrome\.google\.com\/webstore)\/detail\/(?:[^/]+\/)?([a-p]{32})/.exec(src);
  return m ? m[1] : null;
}

// A .crx is a header plus a zip. CRX3: "Cr24", version 3, header length. CRX2: key and signature lengths.
function crxToZip(buf) {
  if (buf.toString('latin1', 0, 4) !== 'Cr24') return buf; // already a zip
  const v = buf.readUInt32LE(4);
  const start = v === 3 ? 12 + buf.readUInt32LE(8) : 16 + buf.readUInt32LE(8) + buf.readUInt32LE(12);
  return buf.subarray(start);
}

function unzip(buf, dest) {
  fs.rmSync(dest, { recursive: true, force: true });
  fs.mkdirSync(dest, { recursive: true });
  const zip = dest + '.zip';
  fs.writeFileSync(zip, buf);
  // bsdtar reads zips on Windows 10+ and macOS; GNU tar does not, so Linux uses unzip.
  // Full path on Windows: a daemon started from Git Bash would find its GNU tar first.
  const tar = WIN ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe') : 'tar';
  const r = WIN || process.platform === 'darwin'
    ? spawnSync(tar, ['-xf', zip, '-C', dest], { encoding: 'utf8' })
    : spawnSync('unzip', ['-q', '-o', zip, '-d', dest], { encoding: 'utf8' });
  fs.rmSync(zip, { force: true });
  if (r.status !== 0) throw new Error(`could not unpack the extension: ${(r.stderr || r.error?.message || '').trim()}`);
  // Chrome refuses to load an unpacked folder with names starting "_" it reserves, like the Web Store's _metadata.
  fs.rmSync(path.join(dest, '_metadata'), { recursive: true, force: true });
  // Some zips wrap everything in one top folder.
  if (!fs.existsSync(path.join(dest, 'manifest.json'))) {
    const kids = fs.readdirSync(dest);
    if (kids.length === 1 && fs.existsSync(path.join(dest, kids[0], 'manifest.json'))) return path.join(dest, kids[0]);
  }
  return dest;
}

const slug = (s) => s.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'ext';

// Turn whatever the person gave into an unpacked folder and a list entry.
async function prepare(src, chromeVer) {
  const id = webstoreId(src);
  if (id) {
    const url = `https://clients2.google.com/service/update2/crx?response=redirect&prodversion=${chromeVer || '130.0.0.0'}&acceptformat=crx2,crx3&x=id%3D${id}%26uc`;
    const r = await fetch(url, { signal: AbortSignal.timeout(60000) });
    if (!r.ok) throw new Error(`Chrome Web Store download failed for ${id}: HTTP ${r.status}`);
    const buf = Buffer.from(await r.arrayBuffer());
    if (!buf.length) throw new Error(`Chrome Web Store returned nothing for ${id}. Check the id, or the extension may not be public.`);
    return { dir: unzip(crxToZip(buf), path.join(DIR, id)), source: `webstore:${id}`, copied: true };
  }
  if (!path.isAbsolute(src)) throw new Error(`use an absolute path (surf resolves paths in its background process): surf ext add "C:/path/to/extension"`);
  if (!fs.existsSync(src)) throw new Error(`not found: ${src}`);
  if (fs.statSync(src).isDirectory()) {
    const dir = path.resolve(src);
    const ours = !path.relative(DIR, dir).startsWith('..') && path.relative(DIR, dir) !== ''; // inside <home>/extensions: rm may delete it
    return { dir, source: dir, copied: ours };
  }
  if (/\.(zip|crx)$/i.test(src)) {
    const dest = path.join(DIR, slug(path.basename(src).replace(/\.(zip|crx)$/i, '')));
    return { dir: unzip(crxToZip(fs.readFileSync(src)), dest), source: path.resolve(src), copied: true };
  }
  throw new Error('expected an unpacked extension folder, a .zip, a .crx, or a Chrome Web Store URL or id');
}

// Load every listed extension into a running Chrome. Returns { loaded: [{name, id}], failed: [{name, error}] }.
export async function loadAll(browser, list = extList()) {
  const out = { loaded: [], failed: [] };
  const solo = soloState();
  if (!list.length && !(solo.off.length && !solo.on)) return out;
  const cdp = await browser.newBrowserCDPSession();
  for (const e of list) {
    try {
      const { id } = await cdp.send('Extensions.loadUnpacked', { path: e.path });
      out.loaded.push({ name: e.name, id });
    } catch (err) { out.failed.push({ name: e.name, error: String(err.message || err).split('\n')[0].replace(/^.*?Extensions\.loadUnpacked\): /, '') }); }
  }
  try {
    if (solo.on) out.soloOff = await guard(browser, cdp, 'solo', out.loaded.map((l) => l.id));
    else if (solo.off.length) { await guard(browser, cdp, 'restore', solo.off.map((o) => o.id)); saveSolo({ on: false, off: [] }); }
  } catch (err) { out.failed.push({ name: 'surf guard', error: String(err.message || err).split('\n')[0] }); }
  await cdp.detach().catch(() => {});
  return out;
}

// "surf ext solo": with custom extensions on, Chrome also runs every extension the profile got from
// Chrome sync. On a synced a5harib profile (VPN proxy, Claude, video tools) headless Chrome crashed or
// hung every minute or two. The guard extension switches those off with chrome.management. That
// state syncs to the person's other computers unless Extensions sync is off for this profile.
const SOLO = path.join(HOME, 'extensions-solo.json');
const GUARD = path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), 'guard');
export function soloState() { try { return JSON.parse(fs.readFileSync(SOLO, 'utf8')); } catch { return { on: false, off: [] }; } }
function saveSolo(s) { fs.mkdirSync(HOME, { recursive: true }); fs.writeFileSync(SOLO, JSON.stringify(s, null, 2)); }

async function guard(browser, cdp, fn, arg) {
  const { id } = await cdp.send('Extensions.loadUnpacked', { path: GUARD });
  const ctx = browser.contexts()[0];
  const prefix = `chrome-extension://${id}/`;
  const w = ctx.serviceWorkers().find((x) => x.url().startsWith(prefix))
    || await ctx.waitForEvent('serviceworker', { predicate: (x) => x.url().startsWith(prefix), timeout: 8000 });
  const keep = fn === 'solo' ? [...arg, id] : arg;
  // Loading the guard again ("ext reload") restarts its worker; find the new one and retry once.
  const run = (wk) => wk.evaluate(([f, a]) => self[f](a), [fn, keep]);
  const r = await run(w).catch(async (e) => {
    if (!/restarted|closed|destroyed/i.test(e.message)) throw e;
    await new Promise((res) => setTimeout(res, 500));
    const w2 = ctx.serviceWorkers().find((x) => x.url().startsWith(prefix)) || await ctx.waitForEvent('serviceworker', { predicate: (x) => x.url().startsWith(prefix), timeout: 8000 });
    return run(w2);
  });
  if (fn === 'solo') {
    const st = soloState();
    const known = new Set(st.off.map((o) => o.id));
    st.off.push(...r.filter((o) => !known.has(o.id)));
    saveSolo(st);
  }
  return r;
}

function pick(list, key) {
  if (!key) throw new Error('which one? Give a name, id or number from "surf ext"');
  const n = /^\d+$/.test(key) ? Number(key) - 1 : -1;
  const k = key.toLowerCase();
  const i = n >= 0 && n < list.length ? n : list.findIndex((e) => e.id === key || e.name.toLowerCase() === k || slug(e.name) === k || e.source === key);
  if (i < 0) throw new Error(`no extension "${key}". Run "surf ext" to list them.`);
  return i;
}

// Chrome must be relaunched to pick up a change unless it was started with extension debugging on.
async function apply(s, what) {
  if (!s.browser?.isConnected()) return `${what}. Loads when the browser next starts.`;
  if (s.extDebug) {
    const r = await loadAll(s.browser);
    s.extLoaded = r;
    return [what, ...r.failed.map((f) => `failed: ${f.name}: ${f.error}`)].join('\n');
  }
  await s.relaunch(s.headed);
  return `${what}. Restarted Chrome with extensions on (tabs kept).`;
}

// The id Chrome gave an entry in this session. After a daemon restart the launch result is gone, so ask Chrome.
async function liveId(s, e) {
  const hit = s.extLoaded?.loaded.find((l) => l.name === e.name);
  if (hit) return hit.id;
  const same = (a, b) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
  const cdp = await s.browser.newBrowserCDPSession();
  try { return (await cdp.send('Extensions.getExtensions')).extensions.find((x) => same(x.path, e.path))?.id; }
  catch { return null; } finally { cdp.detach().catch(() => {}); }
}

function pagesOf(e) {
  try {
    const m = JSON.parse(fs.readFileSync(path.join(e.path, 'manifest.json'), 'utf8').replace(/^﻿/, ''));
    return { popup: (m.action || m.browser_action || m.page_action)?.default_popup, options: m.options_ui?.page || m.options_page };
  } catch { return {}; }
}

// MV3 workers stop after about 30s idle. Opening one of the extension's own pages starts it again.
async function worker(s, e, id) {
  const prefix = `chrome-extension://${id}/`;
  const find = () => s.context.serviceWorkers().find((w) => w.url().startsWith(prefix));
  let w = find();
  if (w) return w;
  const p = pagesOf(e);
  const page = await s.context.newPage();
  try {
    const waiting = s.context.waitForEvent('serviceworker', { predicate: (x) => x.url().startsWith(prefix), timeout: 5000 }).catch(() => null);
    await page.goto(prefix + (p.popup || p.options || 'manifest.json'), { timeout: 5000 }).catch(() => {});
    w = find() || await waiting;
  } finally { await page.close().catch(() => {}); }
  if (!w) throw new Error(`${e.name} has no running background worker. It needs "background": {"service_worker": "..."} in manifest.json.`);
  return w;
}

// Same rules as "surf eval": an expression, or statements with "return".
async function evalIn(w, code) {
  const src = code.replace(/;\s*$/, '');
  const v = await w.evaluate(`(async () => (${src}\n))()`).catch(async (err) => {
    if (!/SyntaxError/.test(err.message)) throw err;
    return w.evaluate(`(async () => { ${code}\n })()`);
  }).catch((err) => { throw new Error(String(err.message).split('\n')[0]); });
  return v === undefined ? 'undefined' : typeof v === 'string' ? v : JSON.stringify(v);
}

// Starting point for an extension an agent writes itself. The agent edits these files, then "surf ext reload".
function scaffold(dir, name) {
  fs.mkdirSync(dir, { recursive: true });
  const w = (f, t) => fs.writeFileSync(path.join(dir, f), t);
  w('manifest.json', JSON.stringify({
    manifest_version: 3, name, version: '0.1.0', description: 'agent-made with surf',
    permissions: ['storage', 'tabs', 'scripting'], host_permissions: ['<all_urls>'],
    background: { service_worker: 'bg.js' },
    content_scripts: [{ matches: ['<all_urls>'], js: ['content.js'], run_at: 'document_idle' }],
    action: { default_popup: 'popup.html' },
  }, null, 2));
  const q = JSON.stringify(name);
  w('bg.js', [
    '// Background service worker. Has the chrome.* APIs from manifest.json permissions.',
    `// Call into it from the CLI:  surf ext call ${q} "surf.ping()"`,
    `//                             surf ext call ${q} "return await surf.tabs()"`,
    'self.surf = {',
    "  ping: () => 'pong',",
    '  tabs: async () => (await chrome.tabs.query({})).map((t) => t.url),',
    '};',
    '',
    "// Content scripts reach it with chrome.runtime.sendMessage({ cmd: 'ping' }).",
    'chrome.runtime.onMessage.addListener((msg, sender, reply) => {',
    '  const fn = self.surf[msg?.cmd];',
    "  Promise.resolve(fn ? fn(...(msg.args || []), sender) : { error: 'unknown cmd' }).then(reply);",
    '  return true;',
    '});',
    '',
  ].join('\n'));
  w('content.js', '// Runs on every page (content_scripts in manifest.json). Edit, then: surf ext reload\n');
  w('popup.html', `<!doctype html><meta charset="utf-8"><title>${name}</title><body style="font:14px sans-serif;min-width:220px"><h3>${name}</h3><p>agent-made with surf</p></body>\n`);
}

export const extCommands = {
  // surf ext [list] | add <folder|.zip|.crx|webstore url|id> | rm <name|id|n> | reload
  async ext(s, [sub = 'list', ...rest], f = {}) {
    let list = extList();
    if (sub === 'list' || sub === 'ls') {
      if (!list.length) return 'no extensions. Add one: surf ext add <folder | file.zip | file.crx | Chrome Web Store URL or id>, or write one: surf ext new <name>';
      const shown = f['agent-made'] ? list.filter((e) => e.agentMade) : list;
      if (!shown.length) return 'no agent-made extensions. Make one: surf ext new <name>';
      const live = new Map((s.extLoaded?.loaded || []).map((l) => [l.name, l.id]));
      const bad = new Map((s.extLoaded?.failed || []).map((l) => [l.name, l.error]));
      return shown.map((e) => `${list.indexOf(e) + 1}. ${e.name} ${e.version}${e.agentMade ? ' [agent-made]' : ''}  ${e.path}${live.has(e.name) ? `  [loaded ${live.get(e.name)}]` : bad.has(e.name) ? `  [failed: ${bad.get(e.name)}]` : ''}`).join('\n');
    }
    if (sub === 'add') {
      const src = rest.join(' ').trim();
      if (!src) throw new Error('missing source. Example: surf ext add "C:/code/my-ext" or surf ext add https://chromewebstore.google.com/detail/<name>/<id>');
      const { chromeVersionOf } = await import('./browser.js');
      const p = await prepare(src, chromeVersionOf());
      const info = manifestInfo(p.dir);
      const entry = { name: info.name, version: info.version, path: p.dir, source: p.source, copied: p.copied, agentMade: !!f['agent-made'] };
      const at = list.findIndex((e) => e.path === p.dir);
      if (at >= 0) list[at] = entry; else list.push(entry);
      save(list);
      return apply(s, `added ${info.name} ${info.version}${entry.agentMade ? ' [agent-made]' : ''}`);
    }
    if (sub === 'new') {
      const name = rest.join(' ').trim();
      if (!name) throw new Error('missing name. Example: surf ext new "price watcher"');
      if (list.some((e) => e.name.toLowerCase() === name.toLowerCase())) throw new Error(`an extension named "${name}" is already on the list`);
      const dir = path.join(DIR, slug(name));
      if (fs.existsSync(dir)) throw new Error(`${dir} already exists. Remove it or pick another name.`);
      scaffold(dir, name);
      list.push({ name, version: '0.1.0', path: dir, source: 'surf ext new', copied: true, agentMade: true });
      save(list);
      const done = await apply(s, `created ${name} [agent-made] in ${dir}`);
      return `${done}\nEdit bg.js, content.js, popup.html or manifest.json there, then run "surf ext reload". Call it: surf ext call "${name}" "surf.ping()"`;
    }
    if (sub === 'call' || sub === 'open') {
      const [key, ...more] = rest;
      const e = list[pick(list, key)];
      await s.ensure();
      const id = await liveId(s, e);
      if (!id) throw new Error(`${e.name} is not loaded. Run "surf ext" to see why, or "surf ext reload".`);
      if (sub === 'call') {
        const code = more.join(' ');
        if (!code.trim()) throw new Error(`missing code. Example: surf ext call "${e.name}" "chrome.runtime.getManifest().version"`);
        return evalIn(await worker(s, e, id), code);
      }
      const p = pagesOf(e);
      const which = more[0] || p.popup || p.options;
      if (!which) throw new Error(`${e.name} has no popup or options page. Name a file: surf ext open "${e.name}" page.html`);
      const page = await s.page();
      await page.goto(`chrome-extension://${id}/${which.replace(/^\//, '')}`, { waitUntil: 'domcontentloaded' });
      return `${(await page.title()) || e.name}\n${page.url()}`;
    }
    if (sub === 'rm' || sub === 'remove') {
      const i = pick(list, rest.join(' ').trim());
      const [gone] = list.splice(i, 1);
      save(list);
      if (gone.copied && path.resolve(gone.path).startsWith(path.resolve(DIR))) fs.rmSync(path.resolve(DIR, path.relative(DIR, gone.path).split(path.sep)[0]), { recursive: true, force: true });
      if (!s.browser?.isConnected()) return `removed ${gone.name}`;
      await s.relaunch(s.headed); // unloading needs the id from this session; a restart is simpler and always right
      return `removed ${gone.name}. Restarted Chrome (tabs kept).`;
    }
    if (sub === 'solo') {
      const st = soloState();
      const want = rest[0];
      if (!want || want === 'status') return st.on ? `solo on: ${st.off.length} other extension${st.off.length === 1 ? '' : 's'} switched off${st.off.length ? ': ' + st.off.map((o) => o.name).join(', ') : ''}` : 'solo off: extensions from Chrome sync also run when this profile has custom extensions';
      if (want === 'on') {
        if (!f.yes) return 'Switching extensions off syncs to your other computers unless Extensions sync is off for this profile (chrome://settings/syncSetup/advanced, in surf show). When it is off, run: surf ext solo on --yes';
        saveSolo({ ...st, on: true });
      } else if (want === 'off') saveSolo({ ...st, on: false });
      else throw new Error('usage: surf ext solo [on --yes | off | status]');
      if (!s.browser?.isConnected()) return `solo ${want}. Applies when the browser next starts.`;
      await s.relaunch(s.headed);
      const now = soloState();
      return want === 'on' ? `solo on. Switched off: ${now.off.map((o) => o.name).join(', ') || 'nothing'}` : 'solo off. Switched the other extensions back on.';
    }
    if (sub === 'reload') { // after editing an unpacked folder
      if (!list.length) return 'no extensions';
      if (!s.browser?.isConnected()) return 'browser not running. Extensions load when it starts.';
      // Loading the same folder again re-reads it from disk. A quick Chrome restart did not: the
      // worker kept the old bg.js. chrome.runtime.reload() is worse, it drops a CDP-loaded extension.
      if (s.extDebug) {
        const r = await loadAll(s.browser, list);
        s.extLoaded = r;
        return [`reloaded ${r.loaded.length} extension${r.loaded.length === 1 ? '' : 's'}`, ...r.failed.map((x) => `failed: ${x.name}: ${x.error}`)].join('\n');
      }
      await s.relaunch(s.headed);
      return `reloaded ${list.length} extension${list.length > 1 ? 's' : ''}. Restarted Chrome with extensions on (tabs kept).`;
    }
    throw new Error('usage: surf ext [list] [--agent-made] | ext add <source> [--agent-made] | ext new <name> | ext call <name> <js> | ext open <name> [page] | ext rm <name|n> | ext reload');
  },
};
