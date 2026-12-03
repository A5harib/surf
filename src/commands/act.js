// Actions: click, fill, type, press, select, check, uncheck, hover, focus, drag, upload, scroll.
// dblclick and rightclick are aliases of click (src/commands.js sets the flag).
import fs from 'node:fs';
import path from 'node:path';
import * as fast from '../fastact.js';
import { REF, sleep, timeout, sec, clip, pst, live, target, explain, fail, settle, defer, snapOf, act } from './shared.js';

export const commands = {
  async click(s, [t], f) {
    return act(s, f, async (page, info) => {
      // Left, right or double click on a ref or CSS selector: one evaluate plus CDP mouse events. Anything unusual (covered,
      // animating, hidden, inside a frame, a Playwright selector engine) returns { fb } and takes the Playwright path below, unchanged.
      const kind = f.double ? (!f.button || f.button === 'left' ? 'double' : null) : !f.button || f.button === 'left' ? 'left' : f.button === 'right' ? 'right' : null;
      if (kind) {
        const r = await fast.click(page, t, pst(page), kind);
        if (r.done) { info.fast = r; if (r.download) info.download = true; return; }
      }
      const el = await target(s, t, f);
      await clickEl(el, f, info, t, { button: f.button || 'left', double: !!f.double });
    });
  },

  // fill replaces the value: input, textarea, select, combobox, contenteditable editor.
  // fill <target> --secret-file <path> [--delete-after]: the value comes from a file and never shows up in the reply.
  async fill(s, [t, ...text], f) {
    return withSecret(f, text, (value) => act(s, f, async (page, info) => {
      const r = await fast.fill(page, t, value, pst(page)); // text input or textarea: focus and select in page, then Input.insertText
      if (r.done) {
        info.fast = r;
        if (f.enter) { await page.keyboard.press('Enter'); r.wait = true; }
        return;
      }
      const el = await target(s, t, f);
      const used = await fillEl(page, el, value, f, info, t);
      if (f.enter) await used.press('Enter', { timeout: timeout(f) }).catch(fail(t, timeout(f)));
    }), (text) => text.join(' '));
  },

  // type "text" -> into the focused element; type @e3 "text" -> focus that first. Appends at the caret.
  // type [@e3] --secret-file <path>: the text comes from a file; a target given here is always the target.
  async type(s, args, f) {
    if (f['secret-file'] !== undefined) {
      if (args.length > 1) throw new Error('type --secret-file takes at most a target, not text: the text comes from the file.');
      return withSecret(f, [], (value) => commands.type(s, args.length ? [args[0], value] : [value], { ...f, 'secret-file': undefined, into: args.length ? true : f.into }));
    }
    return act(s, f, async (page, info) => {
      info.fast = await fast.arm(page, pst(page), !!f.enter);
      let text = args.join(' ');
      if (args.length > 1 && (REF.test(args[0]) || f.into)) {
        const el = await target(s, args[0], f);
        if (!await el.evaluate(FOCUS_END)) await clickEl(el, f, info, args[0]);
        text = args.slice(1).join(' ');
      } else if (!await page.evaluate(() => document.activeElement && document.activeElement !== document.body)) info.notes.push('nothing was focused');
      if (f.clear) { await page.keyboard.press('ControlOrMeta+a'); await page.keyboard.press('Backspace'); }
      await typeText(page, text, f);
      if (f.enter) await page.keyboard.press('Enter');
    });
  },

  async press(s, [key, t], f) {
    if (!key) throw new Error('missing key. Examples: Enter, Tab, Control+a, ArrowDown');
    return act(s, f, async (page, info) => {
      info.fast = await fast.arm(page, pst(page), true); // Enter and Space can submit, toggle or navigate
      if (t) { const el = await target(s, t, f); if (!await el.evaluate(FOCUS_END)) await clickEl(el, f, info, t); }
      await page.keyboard.press(key);
    });
  },

  async select(s, [t, ...vals], f) {
    if (!vals.length) throw new Error('missing option. Example: surf select #country "Pakistan"');
    return act(s, f, async (page, info) => { info.fast = await fast.arm(page, pst(page), true); return selectOpt(page, await target(s, t, f), vals, f, info, t); });
  },

  async check(s, [t], f) { return toggle(s, t, f, true); },
  async uncheck(s, [t], f) { return toggle(s, t, f, false); },

  async hover(s, [t], f) {
    return act(s, f, async (page, info) => {
      const r = await fast.click(page, t, pst(page), 'hover'); // one evaluate and a mouseMoved, else Playwright's hover
      if (r.done) { info.fast = r; return; }
      const T = timeout(f);
      await (await target(s, t, f)).hover({ timeout: T }).catch(fail(t, T));
    });
  },

  async focus(s, [t], f) {
    return act(s, f, async (page, info) => {
      const el = await target(s, t, f);
      await el.focus().catch(() => {});
      if (!await el.evaluate((e) => e === document.activeElement || e.contains(document.activeElement))) info.notes.push(`${t} is not focusable`);
    });
  },

  // drag <from> <to>: real mouse moves, so both HTML5 drag-and-drop and pointer-event sliders work.
  async drag(s, [a, b], f) {
    if (!a || !b) throw new Error('usage: surf drag <from> <to>');
    return act(s, f, async (page) => {
      const from = await target(s, a, f), to = await target(s, b, f);
      await from.scrollIntoViewIfNeeded({ timeout: timeout(f) }).catch(fail(a, timeout(f)));
      const p1 = await from.boundingBox(), p2 = await to.boundingBox();
      if (!p1) throw new Error(`${a} is hidden, cannot drag it.`);
      if (!p2) throw new Error(`${b} is hidden, cannot drop on it.`);
      await page.mouse.move(p1.x + p1.width / 2, p1.y + p1.height / 2);
      await page.mouse.down();
      await page.mouse.move(p1.x + p1.width / 2 + 5, p1.y + p1.height / 2 + 5, { steps: 2 }); // starts the drag
      await page.mouse.move(p2.x + p2.width / 2, p2.y + p2.height / 2, { steps: 8 });
      await page.mouse.up();
    });
  },

  async upload(s, [t, ...files], f) {
    if (!files.length) throw new Error('missing file. Example: surf upload "input[type=file]" ./photo.png');
    const abs = files.map((p) => path.resolve(p));
    for (const p of abs) if (!fs.existsSync(p)) throw new Error(`file not found: ${p}`);
    return act(s, f, async (page, info) => {
      const st = pst(page);
      info.fast = await fast.arm(page, st, true);
      const el = await target(s, t, f);
      const isFileInput = await el.evaluate((e) => e.tagName === 'INPUT' && e.type === 'file');
      const ownerFrame = await el.ownerFrame().catch(() => null);
      const inMain = !ownerFrame || ownerFrame === page.mainFrame();
      // Local Chrome over connectOverCDP: Playwright's setInputFiles base64-encodes files over WS
      // (caps at 50 MB and times out at 30 s on 30+ MB videos). Direct CDP DOM.setFileInputFiles
      // passes local paths straight to Chrome in ~10 ms with no size cap.
      if (isFileInput) {
        if (inMain) {
          const cdp = (await fast.hook(page)).c;
          const sym = '__surf_up_' + Math.random().toString(36).slice(2);
          let objId;
          try {
            await el.evaluate((e, k) => { window[Symbol.for(k)] = e; }, sym);
            const r = await cdp.send('Runtime.evaluate', { expression: `window[Symbol.for(${JSON.stringify(sym)})]`, returnByValue: false });
            objId = r?.result?.objectId;
            if (!objId) throw new Error('no objectId');
            await cdp.send('DOM.setFileInputFiles', { objectId: objId, files: abs });
            return;
          } catch (e) {
            if (/file not found/i.test(e?.message || '')) throw e;
            // Fallback to Playwright for unusual contexts
          } finally {
            await el.evaluate((_, k) => { delete window[Symbol.for(k)]; }, sym).catch(() => {});
            if (objId) cdp.send('Runtime.releaseObject', { objectId: objId }).catch(() => {});
          }
        }
        await el.setInputFiles(abs);
      } else { // a styled button that opens the chooser
        if (inMain) {
          const cdp = (await fast.hook(page)).c;
          const T = timeout(f);
          let timer, onOpen;
          await cdp.send('Page.setInterceptFileChooserDialog', { enabled: true });
          try {
            const opened = new Promise((resolve, reject) => {
              onOpen = (ev) => { clearTimeout(timer); cdp.off('Page.fileChooserOpened', onOpen); resolve(ev); };
              timer = setTimeout(() => { cdp.off('Page.fileChooserOpened', onOpen); reject(new Error(`file chooser did not open after ${sec(T)}`)); }, T);
              cdp.on('Page.fileChooserOpened', onOpen);
            });
            opened.catch(() => {});
            const clickNow = async () => {
              const fr = await fast.click(page, t, st, 'left');
              if (!fr.done) await clickEl(el, f, info, t);
            };
            const [ev] = await Promise.all([opened, clickNow()]);
            if (ev?.backendNodeId) {
              await cdp.send('DOM.setFileInputFiles', { backendNodeId: ev.backendNodeId, files: abs });
              return;
            }
          } finally {
            clearTimeout(timer);
            if (onOpen) cdp.off('Page.fileChooserOpened', onOpen);
            await cdp.send('Page.setInterceptFileChooserDialog', { enabled: false }).catch(() => {});
          }
        }
        const [chooser] = await Promise.all([page.waitForEvent('filechooser', { timeout: timeout(f) }), clickEl(el, f, info, t)]);
        await chooser.setFiles(abs);
      }
    });
  },

  // scroll [down|up|left|right|top|bottom] [px]    the page
  // scroll @e5 [down|up|top|bottom] [px]           inside a scrollable element (or its scrollable parent)
  // scroll @e5                                     bring it into view
  async scroll(s, args, f) {
    const page = await s.page();
    const st = pst(page);
    const DIRS = ['down', 'up', 'left', 'right', 'top', 'bottom'];
    args = [...args];
    const t = args.length && !DIRS.includes(args[0]) ? args.shift() : null;
    const dir = args[0] || (t ? null : 'down');
    const T = timeout(f);

    if (t && !dir) {
      const el = await target(s, t, f);
      await el.scrollIntoViewIfNeeded({ timeout: T }).catch(fail(t, T));
      return `${t} in view`;
    }
    const axis = dir === 'left' || dir === 'right' ? 'x' : 'y';
    const mode = dir === 'top' ? 'start' : dir === 'bottom' ? 'end' : 'by';
    const sign = dir === 'up' || dir === 'left' ? -1 : 1;
    const px = args[1] ? Number(args[1]) * sign : null;
    const mark = st.navCount, hanging = new Set(st.inflight);
    // One evaluate: pick the scroller, measure, scroll, give scroll handlers and lazy loaders one frame, measure again.
    const el = t ? await target(s, t, f) : null;
    const r = await page.evaluate(SCROLL_RUN, { el, axis, mode, px, sign }).catch(fail(t || 'page', T));
    if (r.none) throw new Error(`${t} is not scrollable and has no scrollable parent. Point at the list or panel itself.`);
    const m0 = r.m0;
    // What the scroll set off: a fetch for more rows, a render, or (rarely) a navigation. The reply reports growth, so
    // wait for those here. Nothing moved: the quiet window runs after the reply, before the next command reads the page.
    const fresh = () => [...st.inflight].some((q) => !hanging.has(q));
    const busy = st.navCount !== mark || st.navPending > 0 || fresh() || r.moved;
    if (busy) await settle(page, st, mark, 40, 250, hanging);
    else if (f.snap || f.diff) await fast.quietAfter(page);
    else defer(page, fast.quietAfter(page));
    const measure = async () => (await page.evaluate(SCROLL_RUN, { axis })).m1;
    let m1 = busy ? await measure() : r.m1;
    const forward = dir === 'down' || dir === 'right' || dir === 'bottom';
    // At the end, lazy loaders need a moment to fetch. A short window that exits early once the content grows.
    if (forward && m1.pos >= m1.max - 1) for (let i = 0; i < 5 && m1.max <= m0.max; i++) { await sleep(100); m1 = await measure(); }
    const grew = m1.max > m0.max;
    const pct = m1.max ? Math.round((m1.pos / m1.max) * 100) : 100;
    let out = `${m1.d === 'page' ? 'page' : `${t || 'scroll area'} (${m1.d})`}: ${m1.pos}/${m1.max}px (${pct}%)`;
    out += m1.pos === m0.pos ? ', did not move' : `, moved ${Math.abs(m1.pos - m0.pos)}px`;
    if (grew) out += `, content grew ${m0.max} -> ${m1.max}px (more loaded, keep going)`;
    else if (forward && m1.pos >= m1.max - 1) out += ', end reached, no new content';
    else if (!forward && m1.pos <= 0) out += ', at the start';
    return f.snap || f.diff ? `${out}\n${await snapOf(page, f)}` : out;
  },
};

// ---------------------------------------------------------------------------
// Secrets from a file (--secret-file). The value goes into the page and nowhere else: not the reply, not an
// error, not a note. Replies and errors are scrubbed in case the page echoes it back (a snapshot, a validation
// message). --delete-after removes the file however the command ends.
// ---------------------------------------------------------------------------
export function readSecret(file) {
  if (typeof file !== 'string' || !file) throw new Error('--secret-file needs a path: surf fill <target> --secret-file <path>');
  const abs = path.resolve(file);
  let raw;
  try { raw = fs.readFileSync(abs, 'utf8'); }
  catch (e) { throw new Error(e.code === 'ENOENT' ? `secret file not found: ${abs}` : `cannot read secret file ${abs}: ${e.code || 'error'}`); }
  const value = (raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw).replace(/[\r\n]+$/, '');
  if (!value) throw new Error(`secret file is empty: ${abs}`);
  return value;
}

const MASK = '[secret]';
export function scrub(out, secret) {
  if (!secret) return out;
  const cut = (v) => String(v).split(secret).join(MASK);
  if (typeof out === 'string') return cut(out);
  if (out && typeof out === 'object') return JSON.parse(cut(JSON.stringify(out)));
  return out;
}

// Runs fn(value) with the secret when --secret-file is set, else with plain(args). Never lets the secret out.
async function withSecret(f, args, fn, plain = (a) => a.join(' ')) {
  const file = f['secret-file'];
  if (file === undefined) return fn(plain(args));
  try {
    if (args.length) throw new Error('pass the text or --secret-file, not both');
    const secret = readSecret(file);
    try { return scrub(await fn(secret), secret); }
    catch (e) { const err = new Error(scrub(e?.message || String(e), secret)); throw err; }
  } finally {
    if (f['delete-after']) { try { fs.unlinkSync(path.resolve(String(file))); } catch {} }
  }
}

// ---------------------------------------------------------------------------
// Clicking that survives real pages
// ---------------------------------------------------------------------------
// One in-page look at an element: is it there, shown, enabled, and is something on top of it?
const PROBE = (e) => {
  if (!e.isConnected) return { gone: true };
  const cs = getComputedStyle(e), r = e.getBoundingClientRect();
  const o = {
    hidden: cs.visibility === 'hidden' || (r.width === 0 && r.height === 0),
    disabled: !!(e.disabled || e.getAttribute('aria-disabled') === 'true' || e.closest('fieldset:disabled')),
    download: !!e.closest('a[download]'),
    covered: null,
  };
  const x = r.left + r.width / 2, y = r.top + r.height / 2;
  if (!o.hidden && x >= 0 && y >= 0 && x <= innerWidth && y <= innerHeight) {
    const root = e.getRootNode();
    const t = (root.elementFromPoint ? root : document).elementFromPoint(x, y);
    // An ancestor on top is fine (label around input, link around icon).
    if (t && t !== e && !e.contains(t) && !t.contains(e)) {
      o.covered = `<${t.tagName.toLowerCase()}${t.id ? '#' + t.id : ''}${typeof t.className === 'string' && t.className.trim() ? '.' + t.className.trim().split(/\s+/)[0] : ''}>`;
    }
  }
  return o;
};
const JS_CLICK = (e, { button, double }) => {
  e.scrollIntoView?.({ block: 'center', inline: 'center' });
  const fire = (type, init) => e.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, view: window, ...init }));
  if (button === 'right') return fire('contextmenu', { button: 2 });
  if (double) { e.click(); e.click(); return fire('dblclick', { detail: 2 }); }
  e.click();
};

async function clickEl(el, f, info, what, { button = 'left', double = false } = {}) {
  const T = timeout(f);
  const go = (o) => (double ? el.dblclick({ button, ...o }) : el.click({ button, ...o }));
  let p = await el.evaluate(PROBE).catch(() => ({ gone: true }));
  if (p.gone) throw new Error(`${what} is gone from the page. Run "surf snap" for fresh refs.`);
  if (p.download) info.download = true;
  // Loading overlays and fade-outs are usually gone within a beat.
  for (let i = 0; p.covered && i < 3; i++) { await sleep(80); p = await el.evaluate(PROBE).catch(() => p); }
  if (!p.covered) {
    try { return await go({ timeout: T }); }
    catch (e) {
      // Only the "something is in the way" family gets fallbacks. Hidden and disabled stay errors.
      if (!/intercepts pointer events|outside of the viewport|not stable/.test(e.message)) throw explain(e, what, T);
    }
  }
  // 1. scroll it into view and try again.
  await el.scrollIntoViewIfNeeded({ timeout: 1000 }).catch(() => {});
  const q = await el.evaluate(PROBE).catch(() => p);
  if (!q.covered) {
    try { await go({ timeout: 1500 }); info.notes.push('scrolled into view first'); return; } catch {}
    // 2. force skips Playwright's checks. Only sensible when nothing is on top, or the click lands on the overlay.
    try { await go({ timeout: 1500, force: true }); info.notes.push('force click'); return; } catch {}
  }
  // 3. dispatch the click from inside the page.
  await el.evaluate(JS_CLICK, { button, double }).catch(fail(what, T));
  info.notes.push(q.covered ? `js click, ${what} was covered by ${q.covered}` : 'js click');
}

// ---------------------------------------------------------------------------
// Filling
// ---------------------------------------------------------------------------
const KIND = (e) => {
  const tag = e.tagName.toLowerCase(), type = (e.type || '').toLowerCase();
  if (tag === 'select') return 'select';
  if (tag === 'textarea') return 'text';
  if (tag === 'input') {
    if (type === 'checkbox' || type === 'radio') return 'check';
    if (type === 'file') return 'file';
    if (['button', 'submit', 'reset', 'image'].includes(type)) return 'button';
    return 'text';
  }
  if (e.isContentEditable) return 'ce';
  const role = e.getAttribute('role');
  return role === 'combobox' || role === 'textbox' || role === 'searchbox' ? 'custom' : 'other';
};
const INNER = 'input:not([type=hidden]):not([type=checkbox]):not([type=radio]):not([type=file]):not([type=button]):not([type=submit]), textarea, select, [contenteditable=""], [contenteditable="true"]';

// Select the contents of the editing host and focus it.
const CE_FOCUS = (e) => {
  const host = e.closest('[contenteditable]:not([contenteditable="false"])') || e;
  host.focus();
  const sel = getSelection(), r = document.createRange();
  r.selectNodeContents(host);
  sel.removeAllRanges(); sel.addRange(r);
};
// Focus without stealing the caret if it is already there; otherwise caret at the end (type appends).
const FOCUS_END = (e) => {
  const host = e.isContentEditable ? (e.closest('[contenteditable]:not([contenteditable="false"])') || e) : e;
  const was = document.activeElement === host;
  host.focus();
  if (!was) {
    try {
      if (typeof host.value === 'string' && host.setSelectionRange) host.setSelectionRange(host.value.length, host.value.length);
      else if (host.isContentEditable) { const r = document.createRange(); r.selectNodeContents(host); r.collapse(false); const s = getSelection(); s.removeAllRanges(); s.addRange(r); }
    } catch {} // email/number inputs refuse selection APIs
  }
  return host.contains(document.activeElement) || document.activeElement === host;
};

async function typeText(page, text, f) {
  if (!text) return;
  // Per-key typing is one CDP call per character; long blocks go in as a single paste-like insert.
  if (!f.delay && text.length > 300) await page.keyboard.insertText(text);
  else await page.keyboard.type(text, { delay: f.delay ? Number(f.delay) : 0 });
}

// Rich editors (Slack, Notion, ProseMirror) only react to real input events, so insertText it is.
// Enter would send the message in most of them, so line breaks go in as Shift+Enter.
async function editText(page, el, text) {
  await el.evaluate(CE_FOCUS);
  const lines = text.split('\n');
  if (!lines[0]) await page.keyboard.press('Delete');
  for (let i = 0; i < lines.length; i++) {
    if (i) await page.keyboard.press('Shift+Enter');
    if (lines[i]) await page.keyboard.insertText(lines[i]);
  }
}

// The nearest ancestor (or the element itself) that a person could actually click: shown, not tiny.
const CLICK_HOST = (e) => {
  for (let n = e; n && n !== document.body; n = n.parentElement) {
    const r = n.getBoundingClientRect();
    if (r.width >= 10 && r.height >= 10 && getComputedStyle(n).opacity !== '0') return n;
  }
  return e;
};

async function selectOpt(page, el, vals, f, info, what) {
  const T = timeout(f);
  const opts = await el.evaluate((e) => (e.tagName === 'SELECT' ? [...e.options].map((o, i) => ({ i, v: o.value, l: o.text.trim() })) : null));
  if (!opts) {
    // Custom dropdown (React Select and friends): open it, click the option by its text. Searchable ones
    // show nothing until you type, so if the option is not there, type the text and look again.
    // React Select hides its real input (2px wide, opacity 0), so click the visible control around it.
    const host = (await el.evaluateHandle(CLICK_HOST)).asElement() || el;
    if (host !== el) live.push(host);
    await clickEl(host, f, info, what);
    const optFor = (v) => page.getByRole('option', { name: v }).or(page.getByText(v, { exact: true })).first();
    const pick = (v, ms) => optFor(v).click({ timeout: ms }).then(() => true, () => false);
    for (const v of vals) {
      if (await pick(v, 1200)) continue;
      // Only type when the focus is inside this control; never into some other field on the page.
      if (await host.evaluate((h) => h.contains(document.activeElement) && document.activeElement !== h.ownerDocument.body).catch(() => false)) await page.keyboard.type(v);
      if (await pick(v, 2000)) continue;
      await clickEl(host, f, info, what).catch(() => {}); // the menu may have closed on its own
      if (await pick(v, 1500)) continue;
      const shown = await page.getByRole('option').allInnerTexts().catch(() => []);
      throw new Error(`${what} is not a <select> and no option "${v}" showed up after opening it.${shown.length ? ` Options shown: ${shown.slice(0, 8).map((o) => `"${clip(o, 30)}"`).join(', ')}` : ''}`);
    }
    info.notes.push('custom dropdown');
    return;
  }
  const picked = vals.map((w) => {
    const lw = w.toLowerCase();
    return opts.find((o) => o.v === w) || opts.find((o) => o.l === w) || opts.find((o) => o.l.toLowerCase() === lw)
      || opts.find((o) => o.l.toLowerCase().includes(lw)) || (/^\d+$/.test(w) ? opts[Number(w)] : undefined) || w;
  });
  const bad = picked.find((o) => typeof o === 'string');
  if (bad) throw new Error(`no option "${bad}" in ${what}. Options: ${opts.slice(0, 12).map((o) => `"${o.l}"`).join(', ')}${opts.length > 12 ? ', …' : ''}`);
  await el.selectOption(picked.map((o) => ({ index: o.i })), { timeout: T }).catch(fail(what, T));
  info.notes.push(`selected ${picked.map((o) => `"${o.l}"`).join(', ')}`);
}

// Returns the element that was actually filled (a wrapper may hand us its inner field).
async function fillEl(page, el, text, f, info, what) {
  const T = timeout(f);
  let kind = await el.evaluate(KIND);
  if (kind === 'other') { // a wrapper (label, div) around the real field
    const inner = (await el.evaluateHandle((e, sel) => e.querySelector(sel), INNER)).asElement();
    if (!inner) throw new Error(`${what} is not something you can type into. Use "surf find" or "surf snap" to pick an input, textarea, select or editor.`);
    live.push(inner);
    el = inner; kind = await el.evaluate(KIND);
  }
  if (kind === 'check') throw new Error(`${what} is a checkbox or radio. Use "surf check" / "surf uncheck", or click it.`);
  if (kind === 'file') throw new Error(`${what} is a file input. Use "surf upload".`);
  if (kind === 'button') throw new Error(`${what} is a button. Use "surf click".`);
  if (kind === 'select') await selectOpt(page, el, [text], f, info, what);
  else if (kind === 'text') await el.fill(text, { timeout: T }).catch(fail(what, T));
  else if (kind === 'ce') await editText(page, el, text);
  else { // custom combobox: focus it, replace whatever is there, type
    await clickEl(el, f, info, what);
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.press('Delete');
    await typeText(page, text, f);
  }
  return el;
}

// ---------------------------------------------------------------------------
// Scrolling. One self-contained function in the page: it picks the scrolling element (the page is
// document.scrollingElement; a target means its nearest scrollable ancestor; a page with nothing to scroll
// falls back to the panel under the viewport center), so page and panel scrolls share one code path.
// Without mode it only measures the element the last scroll used.
// ---------------------------------------------------------------------------
const SCROLL_RUN = async ({ el, axis, mode, px, sign }) => {
  const K = Symbol.for('surf.q'), S = Symbol.for('surf.scroller');
  let q = window[K];
  if (!q) { q = window[K] = { n: 0, t: 0 }; new MutationObserver(() => { q.n++; q.t = performance.now(); }).observe(document, { subtree: true, childList: true, attributes: true, characterData: true }); }
  const x = axis === 'x';
  const root = document.scrollingElement || document.documentElement;
  const on = (n) => { const ov = x ? getComputedStyle(n).overflowX : getComputedStyle(n).overflowY; return /auto|scroll|overlay/.test(ov) && (x ? n.scrollWidth > n.clientWidth : n.scrollHeight > n.clientHeight); };
  const up = (n) => { for (; n && n !== document.body && n !== document.documentElement; n = n.parentElement) if (on(n)) return n; return null; };
  const measure = (e) => ({
    pos: Math.round(x ? e.scrollLeft : e.scrollTop),
    max: Math.max(0, Math.round(x ? e.scrollWidth - e.clientWidth : e.scrollHeight - e.clientHeight)),
    view: x ? e.clientWidth : e.clientHeight,
    d: e === root ? 'page' : `${e.tagName.toLowerCase()}${e.id ? '#' + e.id : ''}`,
  });
  if (!mode) { const e = window[S] && window[S].isConnected ? window[S] : root; return { m1: measure(e) }; }
  let e = el ? up(el) : root;
  if (!e) return { none: true };
  let m0 = measure(e);
  if (!el && m0.max === 0) { // apps with overflow:hidden on the body scroll an inner panel
    const c = up(document.elementFromPoint(innerWidth / 2, innerHeight / 2));
    if (c) { e = c; m0 = measure(e); }
  }
  window[S] = e;
  const n0 = q.n;
  const max = x ? e.scrollWidth - e.clientWidth : e.scrollHeight - e.clientHeight;
  const to = mode === 'start' ? 0 : mode === 'end' ? max : m0.pos + (px ?? Math.round(m0.view * 0.8) * sign);
  e.scrollTo({ [x ? 'left' : 'top']: Math.max(0, Math.min(max, to)), behavior: 'instant' }); // instant: scroll-behavior:smooth would animate
  // Scroll events and IntersectionObserver callbacks run with the next frame (16ms cap: rAF stalls in a background tab).
  await new Promise((r) => { requestAnimationFrame(r); setTimeout(r, 16); });
  await new Promise((r) => setTimeout(r, 0));
  return { m0, m1: measure(e), moved: q.n !== n0 };
};

async function toggle(s, t, f, on) {
  return act(s, f, async (page, info) => {
    const T = timeout(f);
    // A visible, uncovered checkbox or radio: the fast click. Styled ones and role=checkbox go through Playwright below.
    const r = await fast.click(page, t, pst(page), on ? 'check' : 'uncheck');
    if (r.done) {
      if (r.unchanged) throw new Error(`${t}: clicking it did not change its state (the page may block it).`);
      if (r.noop) info.idle = true; else info.fast = r;
      return;
    }
    const el = await target(s, t, f);
    try { await (on ? el.check({ timeout: T }) : el.uncheck({ timeout: T })); }
    catch (e) {
      // Styled checkboxes hide the real input behind a label. Click it from inside the page.
      const isBox = await el.evaluate((x) => x.tagName === 'INPUT' && /checkbox|radio/.test(x.type)).catch(() => false);
      if (!isBox || !/not visible|intercepts|outside/.test(e.message)) throw explain(e, t, T);
      await el.evaluate((x, want) => { if (x.checked !== want) x.click(); }, on);
      info.notes.push('js click, input is hidden behind a custom control');
    }
  });
}

export { PROBE, JS_CLICK, clickEl, KIND, INNER, CE_FOCUS, FOCUS_END, typeText, editText, CLICK_HOST, selectOpt, fillEl, SCROLL_RUN, toggle };
