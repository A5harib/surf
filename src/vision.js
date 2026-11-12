// Vision helpers for agents that look at screenshots.
//
//   annotatedScreenshot(page, opts) -> { path, width, height, scale, refs: [{ref, role, name, box}] }
//   clickAt(page, x, y, opts)       -> { x, y, hit }
//   refAt(page, x, y, opts)         -> { ref, desc } (ref is null when the element has none)
//   visionCommands                  -> handlers to merge into commands.js
//
// Depends only on snapshot.js exports: snapshot(page, opts) and resolveRef(page, ref).
// Fast path reads boxes straight from window.__surfRefs (one evaluate for all main
// frame refs). Anything missing from that map (frame refs, a changed snapshot
// implementation) falls back to resolveRef + boundingBox.
import { capture } from './shot.js';
import fs from 'node:fs';
import path from 'node:path';
import { snapshot, resolveRef } from './snapshot.js';
import { SHOTS } from './paths.js';

// Snapshot lines can carry several refs: `@e3 button "Save"` at line start, inline links
// `@e5[text]` or `@e5[text](host/path)`, and inline controls `[@e6 button "Buy"]`.
// Groups: 1 id, 2 inline link name, 3 role, 4 name. Format owned by src/snapshot.js.
const REF_RE = /@((?:f\d+)?e\d+)(?:\[([^\]]*)\]|\s+(\S+)(?:\s+"(.*?)"(?=\s+\[|\s+value=|\s+placeholder=|\s+type=|\s+options=|\s+->|\]|\s*$))?)/g;

// Last marks per page, so refAt can resolve elements inside iframes by position.
const lastMarks = new WeakMap();

export function parseRefs(text) {
  const out = [];
  const seen = new Set();
  for (const line of String(text).split('\n')) {
    for (const m of line.matchAll(REF_RE)) {
      if (seen.has(m[1])) continue;
      seen.add(m[1]);
      out.push(m[2] !== undefined ? { ref: m[1], role: 'link', name: m[2] } : { ref: m[1], role: m[3] || '', name: m[4] || '' });
    }
  }
  return out;
}

// ---- in-page functions (serialized by Playwright, keep them self-contained) ----

function measureInPage({ ids, full, occlusion }) {
  const map = window.__surfRefs;
  const vw = innerWidth, vh = innerHeight;
  const sx = full ? scrollX : 0, sy = full ? scrollY : 0;
  const boxes = {};
  const missing = [];
  if (!map) return { vw, vh, boxes, missing: ids, sw: 0, sh: 0 };
  for (const id of ids) {
    const el = map.get(id);
    if (!el || !el.isConnected) { missing.push(id); continue; }
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) continue;
    let x1 = r.left, y1 = r.top, x2 = r.right, y2 = r.bottom;
    if (!full) {
      x1 = Math.max(0, x1); y1 = Math.max(0, y1); x2 = Math.min(vw, x2); y2 = Math.min(vh, y2);
      if (x2 - x1 < 2 || y2 - y1 < 2) continue;
      if (occlusion) {
        const root = el.getRootNode();
        const efp = root && root.elementFromPoint ? root : document;
        const hit = efp.elementFromPoint((x1 + x2) / 2, (y1 + y2) / 2);
        if (!hit || !(hit === el || el.contains(hit) || hit.contains(el))) continue;
      }
    }
    boxes[id] = [x1 + sx, y1 + sy, x2 - x1, y2 - y1];
  }
  const se = document.scrollingElement || document.documentElement;
  return { vw, vh, boxes, missing, sw: Math.max(se.scrollWidth, vw), sh: Math.max(se.scrollHeight, vh) };
}

function drawInPage({ marks, full, font, bounds }) {
  const old = document.getElementById('__surf_marks');
  if (old) old.remove();
  const host = document.createElement('div');
  host.id = '__surf_marks';
  host.setAttribute('aria-hidden', 'true');
  host.style.cssText = `all:initial;position:${full ? 'absolute' : 'fixed'};left:0;top:0;width:0;height:0;z-index:2147483647;pointer-events:none;contain:none;`;
  const root = host.attachShadow({ mode: 'closed' });
  const COLORS = ['#d6001c', '#0057d9', '#007a33', '#a100c2', '#c25400', '#006d77', '#b8007a', '#5b3df5'];
  const lh = font + 4;
  const placed = [];
  const hits = (a, b) => a[0] < b[0] + b[2] && b[0] < a[0] + a[2] && a[1] < b[1] + b[3] && b[1] < a[1] + a[3];
  const frag = document.createDocumentFragment();
  const [bw, bh] = bounds;
  marks.forEach((m, i) => {
    const [x, y, w, h] = m.box;
    const c = COLORS[i % COLORS.length];
    const text = m.ref;
    const lw = Math.ceil(text.length * font * 0.62) + 6;
    const box = document.createElement('div');
    box.style.cssText = `position:absolute;left:${x}px;top:${y}px;width:${w}px;height:${h}px;box-sizing:border-box;border:2px solid ${c};box-shadow:0 0 0 1px rgba(255,255,255,.85);`;
    frag.appendChild(box);
    const AL = [x, y - lh], AR = [x + w - lw, y - lh], BL = [x, y + h], BR = [x + w - lw, y + h];
    const IL = [x, y], IR = [x + w - lw, y], RO = [x + w + 2, y], LO = [x - lw - 2, y];
    // Wide boxes keep their text on the left, so park labels on the right side.
    const cand = w > lw * 4 ? [AR, BR, IR, AL, BL, IL, RO, LO] : [AL, RO, LO, BL, IL, AR, IR, BR];
    const inter = (a, bx, by, bw2, bh2) => Math.max(0, Math.min(a[0] + a[2], bx + bw2) - Math.max(a[0], bx)) * Math.max(0, Math.min(a[1] + a[3], by + bh2) - Math.max(a[1], by));
    let pick = null, best = Infinity;
    for (const p of cand) {
      const r = [p[0], p[1], lw, lh];
      if (r[0] < 0 || r[1] < 0 || r[0] + lw > bw || r[1] + lh > bh) continue;
      let sc = 0;
      if (placed.some((q) => hits(r, q))) sc += 1e9;
      for (let j = 0; j < marks.length; j++) {
        const o = marks[j].box;
        sc += inter(r, o[0], o[1], o[2], o[3]) * (j === i ? 0.5 : 1);
      }
      if (sc < best) { best = sc; pick = r; if (sc === 0) break; }
    }
    if (!pick) {
      pick = [Math.min(Math.max(0, x), Math.max(0, bw - lw)), Math.min(Math.max(0, y), Math.max(0, bh - lh)), lw, lh];
    }
    placed.push(pick);
    const lab = document.createElement('div');
    lab.textContent = text;
    lab.style.cssText = `position:absolute;left:${pick[0]}px;top:${pick[1]}px;height:${lh}px;line-height:${lh}px;padding:0 3px;box-sizing:border-box;background:${c};color:#fff;font:700 ${font}px/${lh}px ui-monospace,Consolas,monospace;white-space:nowrap;border-radius:2px;box-shadow:0 0 0 1px rgba(255,255,255,.85);`;
    frag.appendChild(lab);
  });
  root.appendChild(frag);
  document.documentElement.appendChild(host);
}

function removeInPage() {
  const el = document.getElementById('__surf_marks');
  if (el) el.remove();
}

// Describe the element under a viewport point, and find its ref if it has one.
function pointInPage({ x, y }) {
  const efp = document.elementFromPoint(x, y);
  if (!efp) return { none: true };
  const clean = (s, n = 60) => {
    s = (s || '').replace(/\s+/g, ' ').trim();
    return s.length > n ? s.slice(0, n - 1) + '…' : s;
  };
  const role = (el) => el.getAttribute('role') || ({ A: 'link', BUTTON: 'button', SELECT: 'combobox', TEXTAREA: 'textbox', IMG: 'img', LABEL: 'label' })[el.tagName] ||
    (el.tagName === 'INPUT' ? ({ checkbox: 'checkbox', radio: 'radio', submit: 'button', button: 'button' })[el.type] || 'textbox' : el.tagName.toLowerCase());
  const name = (el) => clean(el.getAttribute('aria-label') || (el.labels && el.labels[0] && el.labels[0].innerText) ||
    (el.tagName === 'INPUT' && ['submit', 'button'].includes(el.type) ? el.value : '') || el.innerText || el.getAttribute('alt') ||
    el.getAttribute('title') || el.getAttribute('placeholder') || el.getAttribute('name') || '');
  const map = window.__surfRefs;
  let ref = null, el = efp;
  if (map) {
    let cur = efp;
    for (let d = 0; cur && d < 8 && !ref; d++, cur = cur.parentElement) {
      for (const [id, e] of map) if (e === cur) { ref = id; el = cur; break; }
    }
  }
  const sel = el.tagName.toLowerCase() + (el.id ? '#' + el.id : '');
  const nm = name(el);
  return { ref, role: role(el), name: nm, sel, isFrame: efp.tagName === 'IFRAME' || efp.tagName === 'FRAME' };
}

// ---- Node side ----

function round(n) { return Math.round(n * 10) / 10; }

async function captureScaled(page, { scale, full, format, quality }) {
  const cdp = await page.context().newCDPSession(page);
  try {
    const lm = await cdp.send('Page.getLayoutMetrics');
    const vv = lm.cssVisualViewport;
    const cs = lm.cssContentSize;
    const clip = full
      ? { x: 0, y: 0, width: cs.width, height: cs.height, scale }
      : { x: vv.pageX, y: vv.pageY, width: vv.clientWidth, height: vv.clientHeight, scale };
    const r = await capture(cdp, {
      format, quality: format === 'jpeg' ? quality : undefined, clip, captureBeyondViewport: !!full, fromSurface: true,
    });
    return Buffer.from(r.data, 'base64');
  } finally {
    await cdp.detach().catch(() => {});
  }
}

export async function annotatedScreenshot(page, opts = {}) {
  const full = !!opts.full;
  const scale = opts.scale ? Math.min(1, Math.max(0.1, Number(opts.scale))) : 1;
  const format = opts.format === 'jpeg' || opts.jpeg ? 'jpeg' : 'png';
  const quality = opts.quality ? Number(opts.quality) : 70;
  const text = opts.snapshotText ?? await snapshot(page, { max: opts.max || 200000 });
  const parsed = parseRefs(text);
  const byId = new Map(parsed.map((p) => [p.ref, p]));

  const mainIds = parsed.filter((p) => !p.ref.startsWith('f')).map((p) => p.ref);
  const frameIds = parsed.filter((p) => p.ref.startsWith('f')).map((p) => p.ref);

  const m = await page.evaluate(measureInPage, { ids: mainIds, full, occlusion: opts.occlusion !== false });
  const boxes = new Map(Object.entries(m.boxes));

  // Slow path: frame refs, plus any main ref the fast path could not find.
  const slow = frameIds.concat(m.missing);
  if (slow.length) {
    const got = await Promise.all(slow.map(async (ref) => {
      let h;
      try {
        h = await resolveRef(page, ref);
        const b = await h.boundingBox();
        if (!b || b.width < 1 || b.height < 1) return null;
        let { x, y, width, height } = b;
        if (full) {
          const sc = await page.evaluate(() => [scrollX, scrollY]);
          x += sc[0]; y += sc[1];
        } else {
          const x2 = Math.min(m.vw, x + width), y2 = Math.min(m.vh, y + height);
          x = Math.max(0, x); y = Math.max(0, y);
          width = x2 - x; height = y2 - y;
          if (width < 2 || height < 2) return null;
        }
        return [ref, [x, y, width, height]];
      } catch { return null; } finally { h?.dispose().catch(() => {}); }
    }));
    for (const g of got) if (g) boxes.set(g[0], g[1]);
  }

  // Keep snapshot order (document order) for stable label colors and placement.
  const marks = [];
  for (const p of parsed) {
    const b = boxes.get(p.ref);
    if (b) marks.push({ ref: p.ref, box: b.map(round) });
  }

  const font = Math.round(Math.min(24, 12 / scale));
  const bounds = full ? [m.sw, m.sh] : [m.vw, m.vh];
  const dir = opts.dir || SHOTS;
  const file = path.resolve(opts.path || path.join(dir, `marks-${Date.now()}.${format === 'jpeg' ? 'jpg' : 'png'}`));
  fs.mkdirSync(path.dirname(file), { recursive: true });

  let buf;
  try {
    await page.evaluate(drawInPage, { marks, full, font, bounds });
    // Raw CDP capture for every scale. page.screenshot() briefly injects a style
    // attribute on the focused element and leaves style="" behind, which breaks
    // "leave the DOM exactly as it was".
    buf = await captureScaled(page, { scale, full, format, quality });
  } finally {
    await page.evaluate(removeInPage).catch(() => {});
  }
  fs.writeFileSync(file, buf);

  const refs = marks.map((mk) => {
    const p = byId.get(mk.ref);
    const [x, y, width, height] = mk.box;
    return { ref: '@' + mk.ref, role: p.role, name: p.name, box: { x, y, width, height } };
  });
  const result = {
    path: file,
    width: Math.round(bounds[0] * scale),
    height: Math.round(bounds[1] * scale),
    scale,
    full,
    refs,
  };
  lastMarks.set(page, { refs, full });
  return result;
}

function describe(p) {
  if (p.none) return 'nothing at that point';
  const nm = p.name ? ` "${p.name}"` : '';
  return `${p.role}${nm}`;
}

// Walk down through iframes so a point on a screenshot finds the real element.
async function probe(page, x, y) {
  let frame = page.mainFrame();
  let ox = 0, oy = 0;
  for (let depth = 0; depth < 5; depth++) {
    const p = await frame.evaluate(pointInPage, { x: x - ox, y: y - oy });
    if (!p.isFrame) return { ...p, inFrame: frame !== page.mainFrame() };
    const h = await frame.evaluateHandle(({ x, y }) => document.elementFromPoint(x, y), { x: x - ox, y: y - oy });
    const el = h.asElement();
    const child = el && await el.contentFrame();
    const r = el && await el.evaluate((e) => { const b = e.getBoundingClientRect(); return [b.left + e.clientLeft, b.top + e.clientTop]; });
    await h.dispose().catch(() => {});
    if (!child || !r) return { ...p, inFrame: frame !== page.mainFrame() };
    frame = child; ox += r[0]; oy += r[1];
  }
  return { none: true };
}

export async function refAt(page, x, y, opts = {}) {
  const s = opts.scale ? Number(opts.scale) : 1;
  x /= s; y /= s;
  const p = await probe(page, x, y);
  if (p.none) return { ref: null, desc: describe(p) };
  let ref = p.ref ? '@' + p.ref : null;
  if (!ref && p.inFrame) {
    // Frame element: match against the boxes from the last marks call, smallest wins.
    const lm = lastMarks.get(page);
    const hit = lm?.refs
      .filter((r) => /^@f/.test(r.ref) && x >= r.box.x && x <= r.box.x + r.box.width && y >= r.box.y && y <= r.box.y + r.box.height)
      .sort((a, b) => a.box.width * a.box.height - b.box.width * b.box.height)[0];
    if (hit) ref = hit.ref;
  }
  const d = describe(p);
  return { ref, desc: ref ? d : `${d} [${p.sel}${p.inFrame ? ', in iframe' : ''}, no ref]` };
}

export async function clickAt(page, x, y, opts = {}) {
  const s = opts.scale ? Number(opts.scale) : 1;
  const cx = x / s, cy = y / s;
  const hit = await refAt(page, x, y, opts);
  await page.mouse.click(cx, cy, { button: opts.button || 'left', clickCount: opts.double ? 2 : 1 });
  return { x: round(cx), y: round(cy), hit };
}

// ---- command table: spread into `commands` in commands.js ----

const num = (v, name) => {
  const n = Number(v);
  if (v === undefined || v === '' || Number.isNaN(n)) throw new Error(`${name} must be a number`);
  return n;
};

export const visionCommands = {
  // marks [out.png] [--full] [--scale 0.5] [--jpeg]
  async marks(s, [out], f) {
    const page = await s.page();
    const r = await annotatedScreenshot(page, { path: out, full: !!f.full, scale: f.scale, jpeg: !!f.jpeg, quality: f.quality });
    const head = `${r.path}  ${r.width}x${r.height}px${r.scale !== 1 ? ` (scale ${r.scale}, pass --scale ${r.scale} to clickxy and at)` : ''}${r.full ? ' full page' : ''}`;
    const lines = r.refs.map((x) => `${x.ref} ${x.role}${x.name ? ` "${x.name}"` : ''}`);
    return [head, ...lines].join('\n');
  },

  // clickxy <x> <y> [--scale 0.5] [--double] [--button right]
  async clickxy(s, [x, y], f) {
    const page = await s.page();
    const before = page.url();
    const r = await clickAt(page, num(x, 'x'), num(y, 'y'), { scale: f.scale, double: !!f.double, button: f.button });
    await page.waitForLoadState('domcontentloaded', { timeout: 3000 }).catch(() => {});
    const url = page.url();
    return `clicked ${r.x},${r.y} -> ${r.hit.ref ? r.hit.ref + ' ' : ''}${r.hit.desc}${url !== before ? `\nnavigated -> ${url}` : ''}`;
  },

  // at <x> <y> [--scale 0.5]
  async at(s, [x, y], f) {
    const page = await s.page();
    const r = await refAt(page, num(x, 'x'), num(y, 'y'), { scale: f.scale });
    return `${r.ref ? r.ref + ' ' : ''}${r.desc}`;
  },
};
