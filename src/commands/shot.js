// Pictures of the page: screenshot, pdf, and the viewport they are taken at.
// marks lives in src/vision.js.
import fs from 'node:fs';
import path from 'node:path';
import { capture as shotCapture } from '../shot.js';
import * as fast from '../fastact.js';
import { SHOTS } from '../paths.js';
import { timeout, target, fail } from './shared.js';

export const commands = {
  // screenshot [file] [--full] [--max-height N] [--el target] [--scale 0.5] [--jpeg]
  // Straight CDP capture: Playwright's page.screenshot waits on fonts, animations and
  // stability checks, which cost 1 to 5 seconds on real pages.
  async screenshot(s, args, f) {
    const page = await s.page();
    // The Node client does not know these take values, so "--scale 0.5" arrives as a bare 0.5.
    let out;
    for (const a of args) {
      const k = ['scale', 'max-height'].find((k) => f[k] === true);
      if (k && /^[\d.]+$/.test(a)) f[k] = a; else out = a;
    }
    fs.mkdirSync(SHOTS, { recursive: true });
    const type = f.jpeg || (out && /\.jpe?g$/i.test(out)) ? 'jpeg' : 'png';
    const ext = type === 'jpeg' ? 'jpg' : 'png';
    const scale = Math.min(1, Math.max(0.1, Number(f.scale) || 1));
    const file = path.resolve(out || path.join(SHOTS, `shot-${Date.now()}.${ext}`));
    const quality = type === 'jpeg' ? (f.quality ? Number(f.quality) : 70) : undefined;
    const cdp = (await fast.hook(page)).c; // the page's own session: no attach and detach per shot
    const cap = async (clip, beyond) => Buffer.from((await shotCapture(cdp, {
      format: type, quality, clip, captureBeyondViewport: beyond, fromSurface: true, optimizeForSpeed: true,
    })).data, 'base64');
    const shoot = async () => {
      try {
        if (f.el) {
          const el = await target(s, f.el, f);
          await el.scrollIntoViewIfNeeded({ timeout: timeout(f) }).catch(fail(f.el, timeout(f)));
          const r = await el.evaluate((e) => { const b = e.getBoundingClientRect(); return { x: b.left + scrollX, y: b.top + scrollY, width: b.width, height: b.height }; });
          if (r.width < 1 || r.height < 1) throw new Error(`${f.el} is hidden, nothing to capture.`);
          fs.writeFileSync(file, await cap({ ...r, scale }, true));
          return file;
        }
        // No clip means no extra work for Chrome: the plain viewport case is the fast path, one call.
        if (!f.full && scale === 1) { fs.writeFileSync(file, await cap(undefined, false)); return file; }
        const m = await cdp.send('Page.getLayoutMetrics');
        if (f.full) {
          const { width, height } = m.cssContentSize;
          const maxH = f['max-height'] ? Number(f['max-height']) : 0;
          if (maxH >= 200 && height > maxH) {
            const n = Math.ceil(height / maxH);
            const base = file.replace(/\.[^.\\/]+$/, '');
            const files = [];
            for (let i = 0; i < n; i++) {
              const y = i * maxH, p = `${base}-${i + 1}.${ext}`;
              fs.writeFileSync(p, await cap({ x: 0, y, width, height: Math.min(maxH, height - y), scale }, true));
              files.push(p);
            }
            return `${n} images of up to ${maxH}px, page is ${Math.round(height)}px tall\n${files.join('\n')}`;
          }
          fs.writeFileSync(file, await cap({ x: 0, y: 0, width, height, scale }, true));
          return height > 8000 && !maxH ? `${file}\npage is ${Math.round(height)}px tall, one image is hard to read. Use --max-height 4000 to split it.` : file;
        }
        const vv = m.cssVisualViewport;
        fs.writeFileSync(file, await cap({ x: vv.pageX, y: vv.pageY, width: vv.clientWidth, height: vv.clientHeight, scale }, false));
        return file;
      } catch (e) {
        if (/Target closed|Session closed|detached/i.test(e.message)) fast.forget(page);
        throw e;
      }
    };
    // Overlays out of the picture: --hide selectors, and the Next.js dev overlay on local dev servers.
    const hide = hideList(page, f);
    const hidden = hide.length ? await page.evaluate(HIDE, hide).catch(() => null) : null;
    try {
      // Lazy images and infinite lists only load when scrolled to: walk the page once before a full capture.
      if (f.full && !f['no-scroll'] && !f.el) await page.evaluate(LAZY, [4000]).catch(() => {});
      return await shoot();
    } finally {
      if (hidden) await page.evaluate(UNHIDE).catch(() => {});
    }
  },

  async pdf(s, [out], f) {
    if (s.headed) throw new Error('pdf only works in headless mode. Run "surf hide" first.');
    const page = await s.page();
    fs.mkdirSync(SHOTS, { recursive: true });
    const file = path.resolve(out || path.join(SHOTS, `page-${Date.now()}.pdf`));
    await page.pdf({ path: file, printBackground: true });
    return file;
  },

  async viewport(s, [w, h], f) {
    const page = await s.page();
    const presets = { mobile: [390, 844], tablet: [820, 1180], desktop: [1280, 900] };
    if (w in presets) [w, h] = presets[w];
    if (!w) {
      const v = page.viewportSize() || await page.evaluate(() => ({ width: innerWidth, height: innerHeight }));
      return `${v.width}x${v.height}`;
    }
    if (!(Number(w) > 0 && Number(h) > 0)) throw new Error('usage: surf viewport <width> <height> | mobile | tablet | desktop');
    await page.setViewportSize({ width: Number(w), height: Number(h) });
    return `viewport ${w}x${h}`;
  },
};

// ---------------------------------------------------------------------------
// Overlays and lazy content
// ---------------------------------------------------------------------------
const LOCAL = /^(localhost|127(?:\.\d+){3}|0\.0\.0\.0|\[::1\]|[^.]+\.localhost)$/i;
const DEV_OVERLAYS = ['nextjs-portal'];

// --hide "a, .b" plus, on a local dev server, the framework overlays (unless --keep-overlays).
function hideList(page, f) {
  const out = typeof f.hide === 'string' ? splitSelectors(f.hide) : [];
  let host = '';
  try { host = new URL(page.url()).hostname; } catch {}
  if (!f['keep-overlays'] && LOCAL.test(host)) out.push(...DEV_OVERLAYS);
  return [...new Set(out)];
}

// Split on commas that are not inside brackets, parentheses or quotes: "a[x='1,2'], .b" -> ["a[x='1,2']", ".b"].
function splitSelectors(s) {
  const out = [];
  let depth = 0, quote = '', cur = '';
  for (const ch of s) {
    if (quote) { if (ch === quote) quote = ''; cur += ch; continue; }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '[' || ch === '(') depth++;
    else if (ch === ']' || ch === ')') depth = Math.max(0, depth - 1);
    else if (ch === ',' && !depth) { if (cur.trim()) out.push(cur.trim()); cur = ''; continue; }
    cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

// In page: hide every match with an inline !important display:none (CSP cannot block that) and a <style> for
// copies that re-render during the capture. Invalid selectors are skipped. UNHIDE puts every element back as it was.
const HIDE = (sels) => {
  const K = Symbol.for('surf.hide');
  const ok = sels.filter((s) => { try { document.querySelector(s); return true; } catch { return false; } });
  const saved = [];
  for (const s of ok) for (const e of document.querySelectorAll(s)) {
    if (!(e instanceof HTMLElement || e instanceof SVGElement)) continue;
    saved.push([e, e.getAttribute('style')]);
    e.style.setProperty('display', 'none', 'important');
  }
  let style = null;
  if (saved.length) { // nothing matched: leave the page untouched (no style node, no mutation)
    try { style = document.createElement('style'); style.textContent = ok.map((s) => `${s}{display:none!important}`).join('\n'); (document.head || document.documentElement).appendChild(style); } catch { style = null; }
  }
  window[K] = { saved, style };
  return { n: saved.length, bad: sels.filter((s) => !ok.includes(s)) };
};
const UNHIDE = () => {
  const K = Symbol.for('surf.hide');
  const h = window[K];
  if (!h) return;
  // Chrome writes a CSSOM change back to the attribute lazily: undo the change through CSSOM and read the attribute
  // (which syncs it) before removing it, or a stale sync later leaves style="" behind.
  for (const [e, v] of h.saved) {
    e.style.removeProperty('display');
    void e.getAttribute('style');
    if (v === null) e.removeAttribute('style'); else e.setAttribute('style', v);
  }
  if (h.style) h.style.remove();
  delete window[K];
};

// In page: scroll down one viewport at a time, giving lazy images in view a moment to load, then back to the top.
// Capped at `cap` ms in all, so an endless feed cannot hold the shot.
const LAZY = async ([cap]) => {
  const t0 = performance.now();
  const left = () => cap - (performance.now() - t0);
  const frame = () => new Promise((r) => { requestAnimationFrame(() => r()); setTimeout(r, 50); });
  const height = () => Math.max(document.documentElement.scrollHeight, document.body ? document.body.scrollHeight : 0);
  const H = innerHeight || 800;
  if (height() <= H + 2) return { steps: 0 };
  const go = (y) => window.scrollTo({ top: y, left: 0, behavior: 'instant' });
  const pendingImgs = () => [...document.images].filter((i) => {
    if (i.complete) return false;
    const r = i.getBoundingClientRect();
    return r.bottom > -H && r.top < H * 2; // in view or about to be
  });
  let y = 0, steps = 0;
  while (y < height() && left() > 0 && steps < 80) {
    go(y);
    steps++;
    await frame();
    // Wait (briefly) for images near the viewport: loading=lazy ones start now.
    for (let end = performance.now() + Math.min(500, left()); pendingImgs().length && performance.now() < end;) await new Promise((r) => setTimeout(r, 40));
    y += Math.max(200, Math.floor(H * 0.9));
  }
  go(0);
  await frame();
  await frame();
  return { steps, ms: Math.round(performance.now() - t0) };
};
