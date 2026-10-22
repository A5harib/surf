// Page -> compact text an agent can read, with @refs for anything it can act on.
// Refs live in a Map inside the page, so resolving one is a single evaluate.
//
// Contract used by commands.js:
//   snapshot(page, opts) -> string
//   resolveRef(page, ref) -> ElementHandle   (throws a readable error when stale)
//   pageText(page, opts) -> string           (readable text, no refs)

function inPageSnapshot(opts) {
  const refs = new Map();
  window.__surfRefs = refs;
  let n = 0;
  const lines = [];
  const MAX = opts.max || 15000;
  let size = 0;
  let truncated = false;

  const INTERACTIVE = new Set(['A', 'BUTTON', 'INPUT', 'SELECT', 'TEXTAREA', 'SUMMARY', 'DETAILS']);
  const ROLES = new Set(['button', 'link', 'checkbox', 'radio', 'tab', 'menuitem', 'option', 'switch', 'textbox', 'combobox', 'searchbox', 'slider', 'menuitemcheckbox', 'menuitemradio', 'treeitem']);
  const SKIP = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'SVG', 'HEAD', 'META', 'LINK']);

  const clean = (s, len = 100) => {
    s = (s || '').replace(/\s+/g, ' ').trim();
    return s.length > len ? s.slice(0, len - 1) + '…' : s;
  };

  function visible(el) {
    if (el.checkVisibility && !el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 || r.height > 0;
  }

  function role(el) {
    const r = el.getAttribute('role');
    if (r) return r;
    const t = el.tagName;
    if (t === 'A') return el.hasAttribute('href') ? 'link' : null;
    if (t === 'BUTTON' || t === 'SUMMARY') return 'button';
    if (t === 'SELECT') return 'combobox';
    if (t === 'TEXTAREA') return 'textbox';
    if (t === 'INPUT') {
      const ty = (el.type || 'text').toLowerCase();
      if (ty === 'hidden') return null;
      if (['button', 'submit', 'reset', 'image'].includes(ty)) return 'button';
      if (ty === 'checkbox' || ty === 'radio') return ty;
      if (ty === 'range') return 'slider';
      if (ty === 'search') return 'searchbox';
      return 'textbox';
    }
    if (el.isContentEditable && el.getAttribute('contenteditable') !== null) return 'textbox';
    return null;
  }

  function name(el) {
    const by = el.getAttribute('aria-labelledby');
    if (by) {
      const t = by.split(/\s+/).map((id) => document.getElementById(id)?.innerText || '').join(' ');
      if (t.trim()) return clean(t);
    }
    const aria = el.getAttribute('aria-label');
    if (aria) return clean(aria);
    if (el.labels && el.labels.length) return clean([...el.labels].map((l) => l.innerText).join(' '));
    if (el.tagName === 'INPUT' && ['submit', 'button', 'reset'].includes(el.type)) return clean(el.value);
    const alt = el.getAttribute('alt') || el.querySelector?.('img[alt]')?.getAttribute('alt');
    const text = clean(el.innerText);
    if (text) return text;
    return clean(alt || el.getAttribute('title') || el.getAttribute('placeholder') || el.getAttribute('name') || '');
  }

  function isInteractive(el) {
    if (INTERACTIVE.has(el.tagName)) return el.tagName !== 'A' || el.hasAttribute('href');
    const r = el.getAttribute('role');
    if (r && ROLES.has(r)) return true;
    if (el.isContentEditable && el.getAttribute('contenteditable') !== null) return true;
    if (el.hasAttribute('onclick')) return true;
    return false;
  }

  function emit(line) {
    if (truncated) return;
    if (size + line.length > MAX) { truncated = true; return; }
    lines.push(line);
    size += line.length + 1;
  }

  function describe(el) {
    const id = 'e' + (++n);
    refs.set(id, el);
    const r = role(el) || el.tagName.toLowerCase();
    let s = `@${id} ${r}`;
    const nm = name(el);
    if (nm) s += ` "${nm}"`;
    if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') {
      const ty = el.type;
      if (ty === 'checkbox' || ty === 'radio') s += el.checked ? ' [checked]' : ' [unchecked]';
      else if (ty === 'password') s += el.value ? ' value=•••' : '';
      else if (el.value) s += ` value="${clean(el.value, 60)}"`;
      if (el.placeholder && el.placeholder !== nm) s += ` placeholder="${clean(el.placeholder, 40)}"`;
      if (ty && !['text', 'checkbox', 'radio', 'submit', 'button', 'textarea'].includes(ty)) s += ` type=${ty}`;
    }
    if (el.tagName === 'SELECT') {
      const o = el.selectedOptions[0];
      if (o) s += ` value="${clean(o.text, 40)}"`;
      s += ` options=[${[...el.options].slice(0, 8).map((o) => clean(o.text, 20)).join(', ')}${el.options.length > 8 ? ', …' : ''}]`;
    }
    if (el.tagName === 'A' && el.href && !el.href.startsWith('javascript:')) s += ` -> ${clean(el.getAttribute('href'), 80)}`;
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') s += ' [disabled]';
    const exp = el.getAttribute('aria-expanded');
    if (exp) s += exp === 'true' ? ' [expanded]' : ' [collapsed]';
    if (el.getAttribute('aria-selected') === 'true' || el.getAttribute('aria-current')) s += ' [selected]';
    if (el === document.activeElement) s += ' [focused]';
    return s;
  }

  function walk(node, depth) {
    if (truncated) return;
    for (const el of node.children) {
      if (SKIP.has(el.tagName)) continue;
      if (!visible(el)) continue;
      const pad = '  '.repeat(Math.min(depth, 6));
      if (isInteractive(el)) { emit(pad + describe(el)); continue; }
      const tag = el.tagName;
      if (/^H[1-6]$/.test(tag)) { emit(`${pad}[${tag.toLowerCase()}] ${clean(el.innerText, 150)}`); continue; }
      if (tag === 'IMG') { const a = el.getAttribute('alt'); if (a) emit(`${pad}img "${clean(a, 80)}"`); continue; }
      if (tag === 'IFRAME') { emit(`${pad}iframe ${clean(el.src, 80)}`); continue; }
      // Leaf-ish text blocks: emit their text once instead of descending.
      const hasElementKids = [...el.children].some((c) => !['B', 'I', 'EM', 'STRONG', 'SPAN', 'BR', 'SMALL', 'CODE', 'SUP', 'SUB', 'ABBR', 'TIME', 'MARK'].includes(c.tagName) || isInteractive(c));
      if (!hasElementKids) {
        const t = clean(el.innerText, 300);
        if (t) emit(`${pad}${t}`);
        continue;
      }
      const lm = { NAV: 'nav', MAIN: 'main', HEADER: 'header', FOOTER: 'footer', FORM: 'form', ASIDE: 'aside', DIALOG: 'dialog', TABLE: 'table', UL: null, OL: null }[tag] ?? el.getAttribute('role');
      if (lm && ['nav', 'main', 'header', 'footer', 'form', 'aside', 'dialog', 'table', 'navigation', 'banner', 'contentinfo', 'search', 'alertdialog'].includes(lm)) {
        const lbl = el.getAttribute('aria-label');
        emit(`${pad}[${lm}${lbl ? ' ' + clean(lbl, 40) : ''}]`);
        walk(el, depth + 1);
      } else {
        // Loose text nodes sitting directly inside a container.
        for (const c of el.childNodes) if (c.nodeType === 3 && c.textContent.trim().length > 1) emit(pad + clean(c.textContent, 300));
        walk(el, depth);
      }
      if (el.shadowRoot) walk(el.shadowRoot, depth);
    }
  }

  const se = document.scrollingElement || document.documentElement;
  const vh = innerHeight;
  const maxScroll = Math.max(0, se.scrollHeight - vh);
  const pct = maxScroll ? Math.round((se.scrollTop / maxScroll) * 100) : 0;
  const head = [
    `# ${document.title || '(untitled)'}`,
    `url: ${location.href}`,
    `viewport ${innerWidth}x${vh}, scroll ${Math.round(se.scrollTop)}/${maxScroll}px (${pct}%)`,
  ];
  if (document.body) walk(document.body, 0);
  if (truncated) lines.push(`… truncated at ${MAX} chars. Use "surf snap --max N" or "surf snap <selector>" to narrow.`);
  return head.concat(lines).join('\n');
}

export async function snapshot(page, opts = {}) {
  return page.evaluate(inPageSnapshot, { max: opts.max ? Number(opts.max) : undefined });
}

export async function resolveRef(page, ref) {
  const id = ref.replace(/^@/, '');
  const h = await page.evaluateHandle((id) => {
    const el = window.__surfRefs?.get(id);
    return el && el.isConnected ? el : null;
  }, id);
  const el = h.asElement();
  if (!el) {
    await h.dispose();
    throw new Error(`ref @${id} is gone (page changed or navigated). Run "surf snap" for fresh refs.`);
  }
  return el;
}

export async function pageText(page) {
  return page.evaluate(() => {
    const t = (document.body?.innerText || '').replace(/\n{3,}/g, '\n\n').trim();
    return `# ${document.title}\nurl: ${location.href}\n\n${t}`;
  });
}
