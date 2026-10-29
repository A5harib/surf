// Element reads that would otherwise need an eval: get, is, count.
//
//   get text|value|html|box|styles <target>   get attr <name> <target>   get title|url
//   is visible|enabled|checked|editable|focused <target>                 count <selector>
//
// Each read is one evaluate (or one Playwright state check) on the element. Targets are the same
// as everywhere else: @e3 / @f1e2 refs from the last snapshot, CSS, text=..., role=...
// Answers print as plain values. false is an answer, not an error: only a bad target fails.
import { resolveRef } from './snapshot.js';

const REF = /^@?(f\d+)?e\d+$/;
const sec = (ms) => `${Math.round(ms / 100) / 10}s`;
const timeout = (f) => (f.timeout ? Number(f.timeout) : 5000);
// The page changed documents under a read: Playwright reports it as a destroyed context or a detached frame.
// commands.js catches these around every read, waits for the new document and runs the read again.
export const navLost = (e) => /Execution context was destroyed|most likely because of a navigation|Cannot find context with specified id|Inspected target navigated|frame was detached|Navigation .*interrupted by another navigation|page is navigating and changing the content/i.test(e?.message || String(e));
const oneLine = (m) => String(m?.message ?? m).split('\n')[0].replace(/^[A-Za-z]+\.[A-Za-z]+: /, '');

function missing(t, ms) {
  const plain = /^[^#.\[\]>:=*@\/()]+$/.test(t);
  return new Error(`no element matches "${t}" after ${sec(ms)}.${plain ? ` For visible text use "text=${t}".` : ''} Try "surf find" or "surf snap".`);
}

// Run fn(element, arg) in the page on the target, once. Refs resolve through the snapshot map;
// selectors go through a Playwright locator, which waits up to --timeout for the element to attach.
async function onEl(s, t, fn, arg, f) {
  if (!t) throw new Error('missing target. Pass a ref like @e3 or a selector.');
  const page = await s.page();
  if (REF.test(t)) {
    const h = await resolveRef(page, t);
    try { return await h.evaluate(fn, arg); } finally { h.dispose().catch(() => {}); }
  }
  const T = timeout(f);
  try { return await page.locator(t).first().evaluate(fn, arg, { timeout: T }); }
  catch (e) { throw selectorError(e, t, T); }
}

// Playwright's own state checks (same meaning as in its actionability rules).
async function state(s, t, how, f) {
  if (!t) throw new Error('missing target. Pass a ref like @e3 or a selector.');
  const page = await s.page();
  const T = timeout(f);
  if (REF.test(t)) {
    const h = await resolveRef(page, t);
    try { return await h[how](); } catch (e) { throw stateError(e, t, how); } finally { h.dispose().catch(() => {}); }
  }
  const loc = page.locator(t).first();
  try { return how === 'isVisible' ? await loc.isVisible() : await loc[how]({ timeout: T }); }
  catch (e) { throw /Timeout/.test(e.message) ? missing(t, T) : stateError(selectorError(e, t, T), t, how); }
}

function selectorError(e, t, T) {
  const m = e?.message || String(e);
  if (/Timeout/.test(m)) return missing(t, T);
  if (/Unexpected token|Unknown engine|is not a valid selector|while parsing|SyntaxError/i.test(m)) {
    return new Error(`invalid selector "${t}": ${oneLine(e)}.${/^role=/.test(t) ? ' Quote names with spaces: role=button[name="Sign in"]' : ''}`);
  }
  if (navLost(e)) return e; // run() waits for the new document and reads again
  return new Error(oneLine(e));
}

function stateError(e, t, how) {
  const m = e?.message || String(e);
  if (/Not a checkbox or radio button/i.test(m)) return new Error(`${t} is not a checkbox, radio or switch, so "is checked" has no answer. Use "surf get value ${t}" or "surf get attr aria-pressed ${t}".`);
  if (/not attached|detached/i.test(m)) return new Error(`${t} is gone from the page. Run "surf snap" for fresh refs.`);
  return e instanceof Error ? e : new Error(oneLine(e));
}

// ---- in-page readers (serialized, keep them self-contained) ----

function readValue(el) {
  if (el instanceof HTMLSelectElement) {
    const v = [...el.selectedOptions].map((o) => o.value);
    return el.multiple ? v.join(',') : (v[0] ?? '');
  }
  if ('value' in el && (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLOutputElement || el instanceof HTMLButtonElement)) {
    if (el instanceof HTMLInputElement && (el.type === 'checkbox' || el.type === 'radio') && !el.hasAttribute('value')) return el.checked ? 'on' : '';
    return el.value;
  }
  if (el.isContentEditable) return el.innerText;
  if (el.hasAttribute('aria-valuenow')) return el.getAttribute('aria-valuenow');
  return null;
}

function readBox(el) {
  const r = el.getBoundingClientRect();
  const q = (n) => Math.round(n * 10) / 10;
  return { x: q(r.x), y: q(r.y), w: q(r.width), h: q(r.height), sx: q(scrollX), sy: q(scrollY) };
}

function readStyles(el, props) {
  const cs = getComputedStyle(el);
  return props.map((p) => [p, cs.getPropertyValue(p)]);
}

const STYLES = ['display', 'visibility', 'opacity', 'position', 'z-index', 'width', 'height', 'color', 'background-color',
  'font-family', 'font-size', 'font-weight', 'line-height', 'text-align', 'cursor', 'pointer-events', 'overflow'];

const GET_USAGE = 'usage: surf get text|value|html|box|styles <target> | get attr <name> <target> | get title | get url';
const IS_USAGE = 'usage: surf is visible|enabled|disabled|checked|editable|focused <target>';

export const readCommands = {
  async get(s, args, f) {
    const [what, ...rest] = args;
    switch ((what || '').toLowerCase()) {
      case 'text': {
        const v = await onEl(s, rest[0], (el) => (el.innerText ?? el.textContent ?? ''), null, f);
        return String(v).trim();
      }
      case 'value': {
        const v = await onEl(s, rest[0], readValue, null, f);
        if (v === null) throw new Error(`${rest[0]} has no value (not an input, select, textarea or editable element). Use "surf get text ${rest[0]}".`);
        return v;
      }
      case 'attr': case 'attribute': {
        let [name, t] = rest;
        if (REF.test(name || '') && t && !REF.test(t)) [name, t] = [t, name]; // agent-browser order: get attr @e3 href
        if (!name || !t) throw new Error('usage: surf get attr <name> <target>, e.g. surf get attr href @e3');
        const v = await onEl(s, t, (el, n) => el.getAttribute(n), name, f);
        return v === null ? 'null' : v;
      }
      case 'html': {
        return onEl(s, rest[0], (el, inner) => (inner ? el.innerHTML : el.outerHTML), !!f.inner, f);
      }
      case 'box': case 'bbox': case 'rect': {
        const b = await onEl(s, rest[0], readBox, null, f);
        const off = b.w === 0 && b.h === 0 ? ' (zero size: hidden or display:none)' : '';
        return `x=${b.x} y=${b.y} w=${b.w} h=${b.h}${off}`;
      }
      case 'styles': case 'style': case 'css': {
        const [t, ...props] = rest;
        const rows = await onEl(s, t, readStyles, props.length ? props : STYLES, f);
        return rows.map(([p, v]) => `${p}: ${v || '(none)'}`).join('\n');
      }
      case 'title': {
        // Mid-navigation the old document is gone and the new one has no title yet: title() gives "" without throwing.
        const p = await s.page();
        const t = await p.title();
        if (t) return t;
        await p.waitForLoadState('domcontentloaded', { timeout: 2000 }).catch(() => {});
        return p.title();
      }
      case 'url': return (await s.page()).url();
      case '': throw new Error(GET_USAGE);
      default: throw new Error(`unknown "get ${what}". ${GET_USAGE}`);
    }
  },

  async is(s, [what, t], f) {
    const how = { visible: 'isVisible', hidden: 'isHidden', enabled: 'isEnabled', disabled: 'isDisabled', checked: 'isChecked', editable: 'isEditable' }[(what || '').toLowerCase()];
    if (how) return String(await state(s, t, how, f));
    if (/^focus(ed)?$/i.test(what || '')) {
      return String(await onEl(s, t, (el) => {
        let a = document.activeElement;
        while (a && a.shadowRoot && a.shadowRoot.activeElement) a = a.shadowRoot.activeElement;
        return a === el;
      }, null, f));
    }
    throw new Error(what ? `unknown "is ${what}". ${IS_USAGE}` : IS_USAGE);
  },

  async count(s, args, f) {
    const sel = args.join(' ');
    if (!sel) throw new Error('usage: surf count <selector>, e.g. surf count "li.result" or surf count "text=Add to cart"');
    const page = await s.page();
    if (REF.test(sel)) return resolveRef(page, sel).then((h) => { h.dispose().catch(() => {}); return '1'; }, () => '0');
    try { return String(await page.locator(sel).count()); }
    catch (e) { throw selectorError(e, sel, 0); }
  },
};
