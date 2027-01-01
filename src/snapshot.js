// Page -> compact text an agent can read, with @refs for anything it can act on.
//
// Contract used by commands.js:
//   snapshot(page, opts)      -> string   full page (or opts.selector subtree)
//   snapshotDiff(page, opts)  -> string   only lines added/removed since the last snapshot of this page
//   find(page, query, opts)   -> string   ref lines for elements matching a word
//   links(page, opts)         -> string   "@ref text -> full url" for every link
//   resolveRef(page, ref)     -> ElementHandle   (throws a readable error when stale)
//   pageText(page, opts)      -> string   readable markdown-ish text, no refs
//
// Refs live in a Map inside each frame (window.__surfRefs: id -> Element, ids
// are 'e3' in the main frame and 'f1e3' in child frame 1). The id of an element
// is remembered in a WeakMap, so it keeps its ref between snapshots.
//
// opts: max, selector (css/playwright selector or @ref), interactive, viewport,
// urls (full hrefs), hrefs=false (never show hrefs on inline links).

const MARK = '\u0001';

// Runs inside the page, one call per frame. Serialized by Playwright, so it must
// stay self-contained: no imports, no references to module scope.
function engine([o, root]) {
  const mode = o.mode; // snap | text | find | links
  const MARK = String.fromCharCode(1);
  const text = mode === 'text';
  const collect = mode === 'find' || mode === 'links';
  const lite = !!o.interactive && mode === 'snap';
  const structural = !lite && !collect;
  const vp = !!o.viewport && !text && !collect;
  const fullUrls = !!o.urls;
  const showHref = o.hrefs !== false;
  const prefix = o.prefix || '';
  const MAXC = o.max || (text ? 40000 : 15000);
  const vw = innerWidth, vh = innerHeight;
  // Matching key for find: NFKC, no zero-width, bidi or private-use (icon font) characters, punctuation as
  // spaces, lowercase. "Discard draft‪ (Ctrl-Shift-D)‬" contains "discard draft"; "Sign-in" matches "sign in".
  const fkey = (s) => {
    const f = (s || '').normalize('NFKC').replace(/[\p{Cf}\p{Co}]/gu, '').toLowerCase();
    return f.replace(/[^\p{L}\p{N}]+/gu, ' ').trim() || f.replace(/\s+/g, ' ').trim();
  };
  const q = mode === 'find' ? fkey(String(o.query)) : '';
  const qWords = q ? [...new Set(q.split(' ').filter(Boolean))] : [];
  const filter = mode === 'links' && o.filter ? String(o.filter).toLowerCase() : '';

  // Per-frame state. A WeakMap keeps ids on elements that survive between snapshots.
  const K = Symbol.for('surf.state');
  let S = window[K];
  if (!S) {
    S = { refs: new Map(), ids: new WeakMap(), n: 0, iframes: [] };
    Object.defineProperty(window, K, { value: S });
  }
  window.__surfRefs = S.refs; // src/vision.js reads this
  S.iframes = [];
  if (!text) for (const [id, el] of S.refs) if (!el.isConnected) S.refs.delete(id);

  const SKIP = new Set(['script', 'style', 'noscript', 'template', 'head', 'meta', 'link', 'canvas', 'object', 'embed', 'datalist', 'map', 'option', 'optgroup', 'audio', 'source', 'track', 'title', 'base']);
  // Tags whose content flows inside a line of text. Everything else is a block.
  const INLINE = new Set(['a', 'abbr', 'acronym', 'b', 'bdi', 'bdo', 'big', 'cite', 'code', 'data', 'del', 'dfn', 'em', 'font', 'i', 'ins', 'kbd', 'label', 'mark', 'q', 's', 'samp', 'small', 'span', 'strike', 'strong', 'sub', 'sup', 'time', 'tt', 'u', 'var', 'wbr', 'img', 'input', 'button', 'select', 'textarea', 'slot', 'picture', 'nobr', 'output', 'meter', 'progress']);
  // Formatting tags that can sit mid-word, so no space is added at their edges.
  const FORMAT = new Set(['b', 'i', 'em', 'strong', 'u', 's', 'small', 'sub', 'sup', 'mark', 'code', 'abbr', 'cite', 'q', 'kbd', 'var', 'samp', 'font', 'big', 'tt', 'wbr', 'del', 'ins', 'strike', 'acronym', 'dfn']);
  const ROLES = new Set(['button', 'link', 'checkbox', 'radio', 'tab', 'menuitem', 'option', 'switch', 'textbox', 'combobox', 'searchbox', 'slider', 'spinbutton', 'menuitemcheckbox', 'menuitemradio', 'treeitem']);
  const NOPTR = new Set(['html', 'body', 'main', 'table', 'tbody', 'thead', 'tfoot', 'tr', 'ul', 'ol', 'form', 'p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'label', 'br', 'hr', 'b', 'i', 'em', 'strong', 'small', 'sub', 'sup', 'code']);
  const LM = { nav: 'nav', main: 'main', header: 'header', footer: 'footer', aside: 'aside', form: 'form', dialog: 'dialog', fieldset: 'fieldset' };
  const LMR = { navigation: 'nav', main: 'main', banner: 'header', contentinfo: 'footer', complementary: 'aside', search: 'search', dialog: 'dialog', alertdialog: 'dialog', form: 'form', alert: 'alert' };
  const FOLD = { nav: 12, header: 8, footer: 6 };
  const SEL_INTER = 'a[href],button,input:not([type=hidden]),select,textarea,summary,[role=button],[role=link],[role=checkbox],[role=tab],[role=menuitem],[role=switch],[role=textbox],[role=option],[onclick],[contenteditable]:not([contenteditable=false])';
  const VIS = { checkOpacity: true, checkVisibilityCSS: true };
  const CSSVIS = { checkVisibilityCSS: true };
  const TRACK = /^(utm_|fbclid$|gclid$|msclkid$|mc_|ref$|ref_|_ga|igshid|spm$|scid$|cid$|pd_rd|pf_rd|psc$|qid$|sr$|sprefix$|crid$|dib|dchild$|th$|linkcode$|tag$|hvadid|hvdev|hvlocphy|hvnetw|hvqmt|hvrand|hvtargid|hydadcr|smid$|goto$)/i;

  const clip = (s, n = 100) => (s.length > n ? s.slice(0, n - 1) + '…' : s);
  const clean = (s, n = 100) => clip((s || '').replace(/\s+/g, ' ').trim(), n);
  // Comparison key: lowercase, no punctuation, so "Email *" equals "email".
  const norm = (s) => (s || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  const meaningless = (s) => !/[\p{L}\p{N}]/u.test(s);

  // An image link and a title link to the same place with the same name (a product grid): keep the one with text.
  const dupLoser = new WeakSet();
  if (!o.noDup) {
    const byHref = new Map();
    for (const a of (root || document).querySelectorAll('a[href]')) {
      const h = a.href;
      if (!byHref.has(h)) byHref.set(h, []);
      byHref.get(h).push(a);
    }
    for (const list of byHref.values()) {
      if (list.length < 2) continue;
      const texts = list.filter((a) => a.textContent.trim()).map((a) => norm(a.textContent)).filter(Boolean);
      if (!texts.length) continue;
      for (const a of list) {
        if (a.textContent.trim()) continue;
        const img = a.querySelector('img[alt]');
        const alt = img ? norm(img.getAttribute('alt')) : norm(a.getAttribute('aria-label') || a.getAttribute('title'));
        if (alt && texts.some((t) => t === alt || t.includes(alt) || alt.includes(t))) dupLoser.add(a);
      }
    }
  }

  // ---- hrefs -------------------------------------------------------------
  function shortHref(raw) {
    if (!raw) return '';
    raw = raw.trim();
    if (!raw || raw[0] === '#' || /^javascript:/i.test(raw)) return '';
    if (/^(mailto|tel):/i.test(raw)) return clean(raw, 60);
    let u;
    try { u = new URL(raw, location.href); } catch { return clean(raw, 90); }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return clean(raw, 60);
    if (fullUrls) return u.href;
    if (u.origin === location.origin && u.pathname === location.pathname && u.search === location.search && u.hash) return '';
    const path = u.pathname.replace(/\/ref=[^/?#]*/, '');
    const keep = [];
    for (const [k, v] of u.searchParams) if (!TRACK.test(k)) keep.push(k + '=' + v);
    let s = path + (keep.length ? '?' + keep.join('&') : '');
    if (/^#[/!]/.test(u.hash)) s += u.hash;
    if (u.origin !== location.origin) s = u.host.replace(/^www\./, '') + (s === '/' ? '' : s);
    return clip(s, 90);
  }
  const hrefOf = (el) => shortHref(el.getAttribute('href'));
  // Inline links show their href only when it leaves the site; same-site paths are just navigation.
  const external = (el) => fullUrls || (/^https?:/.test(el.href) && !el.href.startsWith(location.origin + '/'));

  // ---- element facts -----------------------------------------------------
  function role(el, tag) {
    const r = el.getAttribute('role');
    if (r) return r.split(/\s+/)[0];
    if (tag === 'a' || tag === 'area') return 'link';
    if (tag === 'button' || tag === 'summary') return 'button';
    if (tag === 'select') return 'combobox';
    if (tag === 'textarea') return 'textbox';
    if (tag === 'input') {
      const ty = (el.type || 'text').toLowerCase();
      if (['button', 'submit', 'reset', 'image'].includes(ty)) return 'button';
      if (ty === 'checkbox' || ty === 'radio') return ty;
      if (ty === 'file') return 'file';
      if (ty === 'range') return 'slider';
      if (ty === 'search') return 'searchbox';
      return 'textbox';
    }
    const ce = el.getAttribute('contenteditable');
    if (ce !== null && ce !== 'false') return 'textbox';
    return null;
  }

  function isInter(el, tag, rl) {
    if (tag === 'input') return el.type !== 'hidden';
    if (tag === 'button' || tag === 'select' || tag === 'textarea' || tag === 'summary') return true;
    if ((tag === 'a' || tag === 'area') && el.hasAttribute('href')) return true;
    if (rl && ROLES.has(rl.split(/\s+/)[0])) return true;
    const ce = el.getAttribute('contenteditable');
    if (ce !== null && ce !== 'false') return true;
    return el.hasAttribute('onclick');
  }

  const isLink = (el) => (el.localName === 'a' || el.localName === 'area') && el.hasAttribute('href');

  // Visible text of a subtree with a space at every element boundary, so
  // <span>Star</span><span>98.2k</span> reads "Star 98.2k", not "Star98.2k".
  function pieces(el, acc, lim) {
    const list = el.shadowRoot ? el.shadowRoot.childNodes : el.childNodes;
    for (let i = 0; i < list.length && acc.n < lim; i++) {
      const c = list[i];
      if (c.nodeType === 3) {
        const s = c.data.replace(/\s+/g, ' ').trim();
        if (s) { acc.p.push(s); acc.n += s.length + 1; }
      } else if (c.nodeType === 1) {
        const t = c.localName;
        if (t === 'img') { const a = c.getAttribute('alt'); if (a && a.trim()) { acc.p.push(a.trim()); acc.n += a.length; } continue; }
        if (t === 'svg' || SKIP.has(t) || !c.checkVisibility(CSSVIS)) continue;
        pieces(c, acc, lim);
      }
    }
  }
  function txt(el, lim = 300) {
    const acc = { p: [], n: 0 };
    pieces(el, acc, lim);
    let p = acc.p;
    if (p.length > 1 && p.length < 40) {
      // Drop pieces repeated inside another piece: "98.2k" and "(98.2k)", alt equal to caption.
      const keys = p.map(norm);
      p = p.filter((_, i) => !keys[i] || !keys.some((k, j) => j !== i && (' ' + k + ' ').includes(' ' + keys[i] + ' ') && (k.length > keys[i].length || j < i)));
    }
    return p.join(' ');
  }

  function nameOf(el) {
    const tag = el.localName;
    let v = el.getAttribute('aria-labelledby');
    if (v) {
      const rt = el.getRootNode();
      const t = v.split(/\s+/).map((id) => { const e = (rt.getElementById && rt.getElementById(id)) || document.getElementById(id); return e ? txt(e, 120) : ''; }).join(' ');
      if (t.trim()) return clean(t);
    }
    v = el.getAttribute('aria-label');
    if (v && v.trim()) return clean(v);
    if (el.labels && el.labels.length) {
      const t = [...el.labels].map((l) => txt(l, 120)).join(' ').trim();
      if (t) return clean(t.replace(/\s*[*:]+$/, ''));
    }
    if (tag === 'input') {
      const ty = el.type;
      if (ty === 'submit' || ty === 'button' || ty === 'reset') return clean(el.value || (ty === 'submit' ? 'Submit' : ty === 'reset' ? 'Reset' : ''));
      if (ty === 'image') return clean(el.alt || el.title || 'image');
    } else if (tag !== 'textarea' && tag !== 'select') {
      const t = txt(el);
      if (t) return clean(t);
    }
    const sub = el.querySelector && el.querySelector('[title]');
    const near = nearLabel(el, tag).replace(/\s*[*:]+$/, '');
    const nmv = clean(el.getAttribute('title') || near || el.getAttribute('placeholder') || (sub && sub.getAttribute('title')) || el.getAttribute('name') || '');
    // An image link with no alt (the HN logo) would read link "link": name it after where it goes.
    if (!nmv && !text && isLink(el) && /^https?:/.test(el.href)) {
      const u = new URL(el.href);
      return clean((u.host.replace(/^www\./, '') + u.pathname).replace(/\/$/, ''), 60);
    }
    return nmv;
  }

  // A subtree a person cannot see although CSS says it is visible: a single-page app's cached view parked
  // far off the top or left edge (absolute or transformed), or a zero-size box that clips its content.
  // Gmail keeps old views like this, and without the check their stale counts and rows repeat in snap and find.
  function parked(el) {
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) {
      if (!el.firstElementChild && !el.textContent.trim()) return false;
      const cs = getComputedStyle(el);
      return (r.width === 0 && cs.overflowX !== 'visible') || (r.height === 0 && cs.overflowY !== 'visible');
    }
    if (r.right + scrollX > -20 && r.bottom + scrollY > -20) return false; // reachable by scrolling
    const cs = getComputedStyle(el);
    return cs.position === 'absolute' || cs.position === 'fixed' || cs.transform !== 'none';
  }

  // A field whose label is plain text beside it, not a <label for>: "First Name:" in the cell to the left,
  // or the text just before the field in the same parent. Without this the name falls back to a code-ish name="customer.firstName".
  function nearLabel(el, tag) {
    if (tag === 'input') {
      if (['checkbox', 'radio', 'button', 'submit', 'reset', 'image', 'hidden', 'file'].includes((el.type || 'text').toLowerCase())) return '';
    } else if (tag !== 'select' && tag !== 'textarea') return '';
    const grab = (n) => {
      if (n.nodeType === 3) return n.data.replace(/\s+/g, ' ').trim();
      if (n.nodeType !== 1 || SKIP.has(n.localName) || n.querySelector('input,select,textarea,button') || !n.checkVisibility(CSSVIS)) return '';
      return txt(n, 120);
    };
    const cell = el.closest('td,th');
    if (cell && cell.previousElementSibling) {
      const t = grab(cell.previousElementSibling);
      if (t && t.length <= 60) return t;
    }
    for (let n = el.previousSibling, i = 0; n && i < 5; n = n.previousSibling, i++) {
      if (n.nodeType === 1 && /^(input|select|textarea|button)$/.test(n.localName)) break;
      if (n.nodeType === 1 && n.localName === 'br') continue;
      const t = grab(n);
      if (t) return t.length <= 60 ? t : '';
    }
    return '';
  }

  function refId(el) {
    let id = S.ids.get(el);
    if (id && S.refs.get(id) === el) return id;
    id = prefix + 'e' + (++S.n);
    S.ids.set(el, id);
    S.refs.set(id, el);
    return id;
  }

  function states(el, tag, nm) {
    let s = '';
    if (tag === 'input' || tag === 'textarea') {
      const ty = el.type;
      if (ty === 'checkbox' || ty === 'radio') s += el.checked ? ' [checked]' : ' [unchecked]';
      else if (ty === 'password' || el.hasAttribute('data-surf-redacted')) s += el.value ? ' value=•••' : '';
      else if (el.value && !['submit', 'button', 'reset', 'image', 'file'].includes(ty)) s += ` value="${clean(el.value, 60)}"`;
      if (el.placeholder && norm(el.placeholder) !== norm(nm)) s += ` placeholder="${clean(el.placeholder, 40)}"`;
      if (ty === 'file') {
        const names = el.files ? [...el.files].map((x) => x.name) : [];
        if (el.accept) s += ` accept="${clean(el.accept, 40)}"`;
        if (el.multiple) s += ' multiple';
        s += names.length ? ` files="${clean(names.join(', '), 60)}"` : ' [no file chosen]';
      } else if (ty && !['text', 'checkbox', 'radio', 'submit', 'button', 'reset', 'image', 'textarea'].includes(ty)) s += ` type=${ty}`;
    } else if (el.isContentEditable && el.getAttribute('contenteditable') !== null && el.getAttribute('contenteditable') !== 'false') {
      // A rich editor or compose box: its text is the value (the name is usually an aria-label like "Message body").
      const v = clean(el.innerText || el.textContent, 80);
      const a = norm(v), b = norm(nm);
      if (v && !(b && (a === b || a.startsWith(b)))) s += ` value="${v}"`;
    } else if (tag === 'select') {
      const sel = el.selectedOptions[0];
      if (sel) s += ` value="${clean(sel.text, 40)}"`;
      s += ` options=[${[...el.options].slice(0, 8).map((x) => clean(x.text, 20)).join(', ')}${el.options.length > 8 ? ', …' : ''}]`;
    }
    const ac = el.getAttribute('aria-checked');
    if (ac) s += ac === 'true' ? ' [checked]' : ac === 'mixed' ? ' [mixed]' : ' [unchecked]';
    if (el.getAttribute('aria-pressed') === 'true') s += ' [pressed]';
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') s += ' [disabled]';
    if (el.required || el.getAttribute('aria-required') === 'true') s += ' [required]';
    let exp = el.getAttribute('aria-expanded');
    if (!exp && tag === 'summary' && el.parentElement && el.parentElement.localName === 'details') exp = el.parentElement.open ? 'true' : 'false';
    if (exp) s += exp === 'true' ? ' [expanded]' : ' [collapsed]';
    if (el.getAttribute('aria-selected') === 'true' || el.getAttribute('aria-current')) s += ' [selected]';
    if (el === document.activeElement) s += ' [focused]';
    return s;
  }
  const hasState = (el) => el.hasAttribute('aria-expanded') || el.hasAttribute('aria-current') || el.hasAttribute('aria-selected') || el.hasAttribute('aria-disabled') || el.hasAttribute('aria-pressed') || el === document.activeElement;

  // Full descriptor: @e3 button "Save" [disabled]
  function describe(t) {
    if (t.k === 'img') return `img "${t.alt}"`;
    const el = t.el, tag = el.localName;
    const nm = t.name ?? (t.name = nameOf(el));
    let s = '@' + refId(el) + ' ' + (t.clickable ? 'clickable' : role(el, tag) || 'clickable');
    if (nm) s += ` "${nm}"`;
    s += states(el, tag, nm);
    if (isLink(el)) { const h = hrefOf(el); if (h) s += ' -> ' + h; }
    if (t.hover) s += ' [hover]';
    if (t.hidFile) s += ' [hidden input, upload works on it]';
    return s;
  }

  // ---- output state ------------------------------------------------------
  let TL = 400, lastCtl, preDepth = 0;
  let lines, size, limit, truncated, run, pend, pending, gap, depth, listLevel, lists, ptr, lastLine, lastPlain, cellMode, skipEl, above, below, fold, hoverLeft;
  const found = [];

  function push(line) {
    if (size + line.length + 1 > limit) { truncated = true; return false; }
    lines.push(line);
    size += line.length + 1;
    return true;
  }
  const pad = () => (lite ? '' : '  '.repeat(Math.min(text ? Math.max(0, listLevel - 1) : depth + Math.max(0, listLevel - 1), 6)));

  // weight: how many refs the line carries, for folding long nav lists.
  function emitLine(s, weight = 1, plainOnly = false) {
    if (truncated || !s) return;
    if (s === lastLine) return;
    if (fold) {
      if (fold.n >= fold.max) { fold.hidden += weight; return; }
      fold.n += weight;
    }
    while (pend.length) { const h = pend.shift(); if (!push(h.line)) return; }
    const own = pending;
    pending = '';
    if (text && gap && lines.length && lines[lines.length - 1] !== '') push('');
    gap = false;
    if (!push(pad() + own + s)) return;
    lastLine = s;
    lastPlain = plainOnly && !own ? { idx: lines.length - 1, key: norm(s) } : null;
  }

  // ---- runs of inline content -------------------------------------------
  function inlineTok(t, withHref) {
    if (t.k === 'img') return `[img "${t.alt}"]`;
    const el = t.el;
    const nm = t.name ?? (t.name = nameOf(el));
    if (text) {
      const h = hrefOf(el);
      if (!nm) return '';
      if (!h || /^\[?\d+\]?$/.test(nm) || norm(nm) === norm(h)) return nm;
      return '[' + nm + '](' + h + ')';
    }
    if (isLink(el) && !t.clickable && !t.hover && !hasState(el)) {
      const h = withHref && external(el) ? hrefOf(el) : '';
      return '@' + refId(el) + '[' + (nm || 'link') + ']' + (h ? '(' + h + ')' : '');
    }
    return '[' + describe(t) + ']';
  }

  function compose(items, withHref) {
    let s = '';
    let sp = false;
    for (const it of items) {
      if (typeof it === 'string') {
        if (sp && !/^[\s,.;:!?)\]'’]/.test(it)) s += ' ';
        sp = false;
        s += it;
      } else {
        const t = inlineTok(it, withHref);
        if (!t) continue;
        if (s && !/[\s(\[]$/.test(s)) s += ' ';
        s += t;
        sp = true;
      }
    }
    return s.replace(/\s+/g, ' ').trim().replace(/ ([,.;:!?)\]])/g, '$1').replace(/([(\[]) /g, '$1');
  }

  // A text line that only repeats the control just above it (a label after its radio) is dropped.
  function plainLine(plain) {
    if (lastCtl && lastCtl.idx === lines.length - 1 && norm(plain) === lastCtl.key) return;
    emitLine(clip(plain, TL), 1, true);
  }

  function flush() {
    if (!run.length) return;
    const items = run;
    run = [];
    if (collect) return;
    if (lite) { for (const it of items) if (typeof it !== 'string' && it.k !== 'img') emitLine(describe(it)); return; }
    if (text) { const s = compose(items, true); if (s) emitLine(s); return; }
    let plain = '';
    let toks = [];
    for (const it of items) if (typeof it === 'string') plain += it; else toks.push(it);
    plain = plain.replace(/\s+/g, ' ').trim();
    if (!toks.length) { if (plain) plainLine(plain); return; }
    // An image whose alt repeats a nearby name or sentence adds nothing.
    for (const t of toks) if (t.k !== 'img') t.name ??= nameOf(t.el);
    const pl = norm(plain);
    const names = toks.filter((t) => t.k !== 'img').map((t) => norm(t.name)).filter(Boolean);
    const drop = new Set();
    for (const t of toks) {
      if (t.k !== 'img') continue;
      const a = norm(t.alt);
      if (a.length < 3 || (pl && pl.includes(a)) || names.some((n) => n.includes(a) || (n.length >= 3 && a.includes(n)))) drop.add(t);
    }
    toks = toks.filter((t) => !drop.has(t));
    const its = items.filter((it) => !drop.has(it));
    if (!toks.length) { if (plain) plainLine(plain); return; }
    const one = toks.length === 1 ? toks[0] : null;
    const label = one && one.k !== 'img' && (pl === norm(one.name) || (pl && norm(one.name).includes(pl)));
    if (one && (meaningless(plain) || label)) {
      if (one.k !== 'img' && lastPlain && lastPlain.idx === lines.length - 1 && !pending && (' ' + norm(one.name) + ' ').includes(' ' + lastPlain.key + ' ')) {
        size -= lines.pop().length + 1; // the label above is the control's own name
        lastLine = '';
        lastPlain = null;
      }
      const own = one.h && !pending ? `[h${one.h}] ` : '';
      emitLine(own + describe(one));
      lastCtl = one.k !== 'img' ? { idx: lines.length - 1, key: norm(one.name) } : null;
      return;
    }
    // Hrefs only where the line is mostly links; inside prose they are noise.
    const withHref = showHref && plain.length <= 30;
    const refs = toks.filter((t) => t.k !== 'img').length;
    emitLine(clip(compose(its, withHref), Math.round(TL * 1.5)), Math.max(1, refs));
  }

  // ---- tokens ------------------------------------------------------------
  function outside(r) { return r.bottom <= 0 || r.top >= vh || r.right <= 0 || r.left >= vw; }

  function addToken(t) {
    const el = t.el;
    if (!text && !t.hover && !t.hidFile) {
      const r = el.getBoundingClientRect();
      if (r.width === 0 && r.height === 0) return;
      if (vp && outside(r)) { (r.bottom <= 0 ? above : below).r++; return; }
    }
    if (!collect && isLink(el) && el.textContent.length <= 6 && /^\[[\w ]{1,4}\]$/.test(el.textContent.trim())) { run.push(el.textContent.trim()); return; }
    if (collect) {
      if (t.k === 'img') return;
      if (mode === 'find') {
        const nm = t.name ?? (t.name = nameOf(el));
        // Rank: exact name, name starts with the query, query as whole words in the name, anywhere in the name,
        // in another attribute (title, href...), then every word somewhere. "Releases" beats "Changelog -> /releases".
        const n = fkey(nm);
        // The name is clipped at 100 chars; a mail row's checkbox is labelled by the whole row, so match the full text.
        const lb = el.getAttribute('aria-labelledby');
        const rt = el.getRootNode();
        const long = [
          /^(input|select|textarea)$/.test(el.localName) ? '' : txt(el, 600),
          lb ? lb.split(/\s+/).map((id) => { const e = (rt.getElementById && rt.getElementById(id)) || document.getElementById(id); return e ? txt(e, 600) : ''; }).join(' ') : '',
          el.getAttribute('aria-label') || '',
        ].join(' ');
        const full = fkey(long);
        const w = (s) => (' ' + s + ' ').includes(' ' + q + ' ');
        let rank = n === q ? 0 : n.startsWith(q + ' ') ? 1 : w(n) ? 2 : n.includes(q) ? 3 : w(full) ? 3 : full.includes(q) ? 4 : -1;
        if (rank < 0) {
          const hay = fkey([el.getAttribute('title'), el.getAttribute('placeholder'), el.getAttribute('aria-label'), el.getAttribute('alt'), el.getAttribute('name'), el.id, el.localName === 'input' ? el.value : '', isLink(el) ? hrefOf(el) : ''].join(' '));
          const all = n + ' ' + full + ' ' + hay;
          rank = hay.includes(q) ? 5 : qWords.length > 1 && qWords.every((x) => all.includes(x)) ? 6 : -1;
        }
        if (rank < 0) return;
        found.push({ line: describe(t), rank });
      } else if (isLink(el)) {
        const nm = t.name ?? (t.name = nameOf(el));
        const href = el.href;
        if (!href || /^javascript:/i.test(href)) return;
        if (filter && !(nm.toLowerCase().includes(filter) || fkey(nm).includes(fkey(filter)) || href.toLowerCase().includes(filter))) return;
        found.push({ key: nm + '\0' + href, line: `@${refId(el)} ${nm || '(no text)'} -> ${href}` });
      }
      return;
    }
    if (!t.hover && structural && t.k !== 'img' && el.firstElementChild) {
      // A card that is one big link keeps its heading level: [h3] @e5 link "Title"
      const h = el.querySelector('h1,h2,h3,h4,h5,h6');
      if (h && h.textContent.trim().length * 1.5 >= el.textContent.trim().length) t.h = +h.localName[1];
    }
    // Form fields get their own line so labels, values and states read cleanly.
    const own = !cellMode && t.k !== 'img' && (/^(input|select|textarea)$/.test(el.localName) || /^(textbox|combobox|checkbox|radio|switch|slider|searchbox)$/.test(el.getAttribute('role') || ''));
    if (own) flush();
    run.push(t);
    if (own) flush();
  }

  // ---- structure ---------------------------------------------------------
  function childList(el) {
    if (el.shadowRoot) return el.shadowRoot.childNodes;
    if (el.localName === 'slot') { const a = el.assignedNodes({ flatten: true }); return a.length ? a : el.childNodes; }
    return el.childNodes;
  }

  function children(el) {
    const list = childList(el);
    let tiny = null; // 1px clipped text is screen-reader-only, not something a person sees
    for (let i = 0; i < list.length && !truncated; i++) {
      const c = list[i];
      if (c.nodeType === 1) visit(c);
      else if (c.nodeType === 3 && !lite && !collect) {
        if (tiny === null) {
          if (!/\S/.test(c.data)) { run.push(c.data); continue; }
          const r = el.getBoundingClientRect();
          tiny = r.width <= 1 && r.height <= 1 && getComputedStyle(el).display !== 'contents';
        }
        if (!tiny) run.push(c.data);
      }
    }
  }

  function cellComplex(c) { return c.querySelector('table,ul,ol,dl,form,pre,h1,h2,h3,h4,h5,h6,blockquote,details,iframe'); }

  // A table row of simple cells becomes one line: a | b | c
  function row(tr) {
    const cells = [];
    for (const c of tr.children) if ((c.localName === 'td' || c.localName === 'th') && c.checkVisibility(VIS)) cells.push(c);
    if (cells.length < 2) return false;
    for (const c of cells) if (cellComplex(c)) return false;
    const parts = [];
    let plainLen = 0;
    let refs = 0;
    for (const c of cells) {
      const saved = run;
      run = [];
      cellMode++;
      children(c);
      cellMode--;
      const items = run;
      run = saved;
      for (const it of items) if (typeof it === 'string') plainLen += it.trim().length; else refs++;
      parts.push(items);
    }
    const withHref = showHref && plainLen <= 30;
    const cellText = parts.map((p) => compose(p, withHref)).filter(Boolean);
    if (cellText.length) emitLine(clip(cellText.join(' | '), Math.round(TL * 1.5)), Math.max(1, refs));
    return true;
  }

  // An icon-only button inside a visible list row or table row: the delete/edit button that appears on hover.
  function hoverRow(el) {
    const row = el.closest('li,tr,article');
    return !!row && row.checkVisibility(VIS);
  }

  function skippedCount(el, r) {
    const b = r.bottom <= 0 ? above : below;
    b.c += el.textContent.length;
    b.r += el.querySelectorAll(SEL_INTER).length;
  }

  function visit(el) {
    if (truncated) return;
    const tag = el.localName;
    if (el === skipEl) return;
    if (tag === 'svg') {
      if (el.getAttribute('role') === 'img' && !cellMode && !text && !lite && !collect) {
        const l = el.getAttribute('aria-label');
        if (l && l.trim() && el.checkVisibility(VIS)) run.push({ k: 'img', alt: clean(l, 80) });
      }
      return;
    }
    if (SKIP.has(tag)) return;
    if (el.getAttribute('aria-hidden') === 'true') return;
    if (tag === 'a' && dupLoser.has(el)) return;
    const rl = el.getAttribute('role');

    // Visibility. Opacity 0 hides an element from people but not from a click,
    // so interactive elements (custom checkboxes) still count.
    let tok = null;
    if (!el.checkVisibility(VIS)) {
      if (el.checkVisibility(CSSVIS)) {
        if (text || !isInter(el, tag, rl)) return;
        // A custom checkbox hides its own input (or its wrapper). A whole faded-out container is a hidden view.
        let hiddenAbove = false;
        for (let n = el, i = 0; n && n !== document.documentElement && i < 80; n = n.parentElement || (n.getRootNode() && n.getRootNode().host), i++) {
          if (getComputedStyle(n).opacity === '0') { hiddenAbove = n !== el && n !== el.parentElement; break; }
        }
        if (hiddenAbove) return;
        tok = { el, k: 'ref' };
      } else {
        if (getComputedStyle(el).display === 'contents') { children(el); return; }
        // A file input is usually hidden behind a styled button; the agent can still upload to it.
        if (tag === 'input' && el.type === 'file' && !text && !el.closest('[hidden]:not(input)')) { addToken({ el, k: 'ref', hidFile: true }); return; }
        // A button that is display:none under a visible parent is usually hover-only.
        if (tag === 'button' && !text && !lite && hoverLeft > 0 && !el.hidden && !cellMode && !el.textContent.trim() && hoverRow(el)) {
          hoverLeft--;
          addToken({ el, k: 'ref', hover: true });
          return;
        }
        // visibility:hidden (unlike display:none) hides only this box: a child can set
        // visibility:visible again. Gmail's compose window sits under ten such wrappers.
        if (el.checkVisibility()) for (const c of childList(el)) if (c.nodeType === 1) visit(c);
        return;
      }
    }

    if (!INLINE.has(tag) && !cellMode && el !== document.body && el !== document.documentElement && parked(el)) return;

    let rect = null;
    if (vp && !INLINE.has(tag) && !cellMode) {
      rect = el.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0 && outside(rect)) { skippedCount(el, rect); return; }
    }

    // Interactive element: a leaf for us, its text is its name.
    if (!tok) {
      if (text) {
        if (tag === 'input' || tag === 'select' || tag === 'textarea') return;
        if (tag === 'a' && el.hasAttribute('href')) tok = { el, k: 'ref' };
      } else if (isInter(el, tag, rl)) tok = { el, k: 'ref' };
    }
    let childPtr = ptr;
    if (!tok && !text && !ptr && !NOPTR.has(tag) && getComputedStyle(el).cursor === 'pointer') {
      // Divs acting as buttons. Only the outermost one, and only when nothing inside is a real control.
      childPtr = true;
      if (!el.querySelector(SEL_INTER)) {
        const tl = el.textContent.length;
        const r = rect || el.getBoundingClientRect();
        const big = r.width * r.height > 0.6 * vw * vh;
        const small = r.width <= 160 && r.height <= 160;
        if ((tl > 0 || small || el.querySelector('img[alt]') || el.hasAttribute('aria-label') || el.hasAttribute('title')) && !(tl > 300 && big)) tok = { el, k: 'ref', clickable: true };
      }
    }
    if (tok) { addToken(tok); return; }

    if (tag === 'img') {
      if (text || lite || collect) return;
      const a = (el.getAttribute('alt') || '').trim();
      if (a.length < 2) return;
      const r = el.getBoundingClientRect();
      if (r.width < 12 || r.height < 12) return;
      if (vp && outside(r)) { (r.bottom <= 0 ? above : below).c += a.length; return; }
      run.push({ k: 'img', alt: clean(a, 80) });
      return;
    }
    if (tag === 'br') { if (cellMode) run.push(' '); else flush(); return; }
    if (tag === 'iframe' || tag === 'frame') {
      if (cellMode || collect) return;
      const r = el.getBoundingClientRect();
      if (r.width < 20 || r.height < 20) return;
      flush();
      const idx = S.iframes.push(el) - 1;
      const src = shortHref(el.getAttribute('src') || '');
      const title = clean(el.getAttribute('title') || '', 60);
      emitLine(`iframe${title ? ` "${title}"` : ''}${src ? ' ' + src : ''}${MARK}${idx}`);
      return;
    }
    if (tag === 'video') { if (!text && !lite && !collect && !cellMode) { flush(); emitLine('[video]'); } return; }

    // Inline content flows into the current run. Spans and links get a space at
    // their edges because flex/grid layouts hide the gap in plain text.
    if (INLINE.has(tag)) {
      // <label>Remember <input> me</label>: the control's name already holds the label text.
      if (tag === 'label' && el.control && el.contains(el.control)) { visit(el.control); return; }
      const sp = !FORMAT.has(tag) && !preDepth;
      if (sp) run.push(' ');
      const sv = ptr; ptr = childPtr;
      children(el);
      ptr = sv;
      if (sp) run.push(' ');
      return;
    }
    if (cellMode) {
      run.push(' ');
      const sv = ptr; ptr = childPtr;
      children(el);
      ptr = sv;
      run.push(' ');
      return;
    }

    // ---- block ----
    flush();
    const isPre = tag === 'pre';
    if (isPre) preDepth++;
    if (tag === 'tr' && !lite && !collect && row(el)) return;
    if (tag === 'hr') { if (text) emitLine('---'); return; }
    if (isPre && text) {
      preDepth--;
      gap = true;
      emitLine('```\n' + clip(el.innerText.replace(/\n\s*\n/g, '\n').replace(/\s+$/, ''), 3000) + '\n```');
      gap = true;
      return;
    }

    const sPending = pending, sDepth = depth, sList = listLevel;
    let own = '';
    let hdr = null;
    let owner = false;
    let gapAround = false;
    let listed = false;
    if (structural || text) {
      const hm = /^h([1-6])$/.exec(tag) || (rl === 'heading' ? [0, el.getAttribute('aria-level') || '2'] : null);
      if (hm) {
        own = text ? '#'.repeat(+hm[1]) + ' ' : `[h${hm[1]}] `;
        gapAround = true;
      } else if (tag === 'li' || rl === 'listitem') {
        const l = lists[lists.length - 1];
        own = l && l.ol ? `${++l.n}. ` : '- ';
      } else if (tag === 'ul' || tag === 'ol') {
        lists.push({ ol: tag === 'ol', n: el.start > 1 ? el.start - 1 : 0 });
        listed = true;
        listLevel++;
        gapAround = text && listLevel === 1;
      } else if (tag === 'blockquote') {
        if (text) own = '> ';
        gapAround = true;
      } else if (tag === 'p' || tag === 'table' || tag === 'figure' || tag === 'dl') {
        gapAround = true;
      }
    }
    if (structural && !text) {
      let lm = LM[tag] || (rl && LMR[rl.split(/\s+/)[0]]);
      if (!lm && (tag === 'section' || tag === 'article') && el.getAttribute('aria-label')) lm = tag;
      if (lm) {
        let label = el.getAttribute('aria-label') || '';
        if (!label && tag === 'fieldset') { const lg = el.querySelector('legend'); label = lg ? lg.textContent : ''; }
        hdr = { line: pad() + '[' + lm + (label.trim() ? ' ' + clean(label, 40) : '') + ']' };
        pend.push(hdr);
        depth++;
        // Site chrome shrinks to its first few lines so main content gets the budget.
        if (!fold && !o.scoped && FOLD[lm] && !el.closest('main,article,section,[role=main]')) {
          fold = { name: lm, sel: LM[tag] ? tag : '[role=' + rl.split(/\s+/)[0] + ']', n: 0, max: FOLD[lm], hidden: 0 };
          owner = true;
        }
      } else if (tag === 'table' && el.querySelector('th,caption')) {
        const cap = el.querySelector('caption');
        hdr = { line: pad() + '[table' + (cap && cap.textContent.trim() ? ' ' + clean(cap.textContent, 40) : '') + ']' };
        pend.push(hdr);
      } else if (tag === 'details' && el.open) {
        depth++;
      }
    }
    if (own) pending += own;
    if (gapAround) gap = true;

    const sv = ptr; ptr = childPtr;
    children(el);
    flush();
    ptr = sv;
    if (isPre) preDepth--;

    if (own && pending === sPending + own) pending = sPending;
    if (hdr) { const i = pend.indexOf(hdr); if (i >= 0) pend.splice(i, 1); }
    if (owner) {
      const f = fold;
      fold = null;
      if (f.hidden) {
        let sel = f.sel;
        const idx = [...document.querySelectorAll(sel)].indexOf(el);
        if (idx > 0) sel += ' >> nth=' + idx;
        depth = sDepth + 1;
        emitLine(`… ${f.hidden} more links in ${f.name} (surf snap "${sel}")`);
      }
    }
    depth = sDepth;
    if (listed) lists.pop();
    listLevel = sList;
    if (gapAround) gap = true;
  }

  // No control names the query well: it may be plain text ("buy milk" beside its checkbox, a mail row's subject
  // split over <b> and <span>). Report the smallest visible elements whose text contains it, with the control
  // that holds the text or the controls beside it.
  function plainText() {
    const hits = [];
    const visible = (el) => el.checkVisibility(VIS) && !parked(el) && el.getAttribute('aria-hidden') !== 'true';
    const kids = (el) => [...(el.shadowRoot ? el.shadowRoot.children : el.children)].filter((c) => !SKIP.has(c.localName) && c.localName !== 'svg');
    const hunt = (el) => {
      if (hits.length >= 3) return;
      const inner = kids(el).filter((c) => fkey(c.textContent).includes(q));
      const shown = inner.filter((c) => c.checkVisibility(CSSVIS));
      if (shown.length) { for (const c of shown) if (!parked(c)) hunt(c); return; }
      if (!inner.length && el !== document.body && visible(el)) hits.push(el);
    };
    hunt(document.body || document.documentElement);
    for (const el of hits) {
      const holder = el.closest(SEL_INTER);
      const line = `text "${clean(txt(el, 200) || el.textContent, 80)}"`;
      if (holder && holder.checkVisibility(CSSVIS) && holder.getBoundingClientRect().width > 0) {
        found.push({ rank: 5.5, line: `${line} inside ${describe({ el: holder, k: 'ref' })}` });
        continue;
      }
      let box = el.parentElement;
      let ctl = [];
      for (let d = 0; d < 4 && box && box !== document.body && !ctl.length; d++, box = box.parentElement) {
        ctl = [...box.querySelectorAll(SEL_INTER)].filter((e) => e.checkVisibility(CSSVIS) && e.getBoundingClientRect().width > 0);
      }
      if (ctl.length > 4) ctl = []; // climbed into a whole section: those controls are not "beside" the text
      found.push({ rank: 5.5, line: ctl.length ? `${line} is not a control. Controls beside it:` : `${line} (plain text, no control near it)` });
      for (const e of ctl.slice(0, 4)) found.push({ rank: 5.5, line: '  ' + describe({ el: e, k: 'ref' }) });
    }
  }

  function walkAll(start, lim, skip) {
    lines = []; size = 0; limit = lim; truncated = false; run = []; pend = []; pending = ''; gap = false; depth = 0; listLevel = 0; lists = [];
    ptr = false; lastLine = ''; lastPlain = null; cellMode = 0; skipEl = skip || null; fold = null; hoverLeft = 8; lastCtl = null; preDepth = 0;
    above = { c: 0, r: 0 }; below = { c: 0, r: 0 };
    visit(start);
    flush();
  }

  const body = document.body || document.documentElement;
  let start = root || body;
  let mainEl = null;
  if (text && !root) {
    mainEl = document.querySelector('main,[role=main]');
    if (!mainEl) { const a = document.querySelectorAll('article'); if (a.length === 1) mainEl = a[0]; }
    if (mainEl && !mainEl.checkVisibility(VIS)) mainEl = null;
    if (mainEl) start = mainEl;
  }
  walkAll(start, MAXC, null);
  // Over budget: shorten long lines before dropping whole regions, so the page's later parts still show.
  if (truncated && structural) for (const t of [160, 70]) { TL = t; walkAll(start, MAXC, null); if (!truncated) break; }
  const shortened = TL < 400;
  let out = lines;
  const cut = truncated;
  const ab = above, be = below;
  if (mainEl) {
    walkAll(body, 1500, mainEl);
    if (lines.some((l) => l.trim())) out = out.concat(['', '--- outside main content ---'], lines);
  }
  if (mode === 'find' && !found.some((f) => f.rank < 5)) plainText();
  const res = { lines: out, truncated: cut, above: ab, below: be, shortened };
  if (collect) res.found = found;
  if (o.head) {
    const se = document.scrollingElement || document.documentElement;
    const maxScroll = Math.max(0, se.scrollHeight - vh);
    const pct = maxScroll ? Math.round((se.scrollTop / maxScroll) * 100) : 0;
    res.head = [
      `# ${document.title || '(untitled)'}`,
      `url: ${location.href}`,
      `viewport ${innerWidth}x${vh}, scroll ${Math.round(se.scrollTop)}/${maxScroll}px (${pct}%)`,
    ];
  }
  return res;
}

// ---- Node side: frames, scoping, assembly ---------------------------------

const REF = /^@?(?:f(\d+))?e(\d+)$/;
const frameNums = new WeakMap(); // Page -> Map<Frame, n>; main frame is 0
const lastSnap = new WeakMap(); // Page -> { text, key }
const MAX_FRAMES = 25;

const flag = (v) => v === true || v === 'true' || v === '1' || v === 1;

function frameNo(page, frame) {
  if (frame === page.mainFrame()) return 0;
  let m = frameNums.get(page);
  if (!m) frameNums.set(page, (m = new Map()));
  if (!m.has(frame)) m.set(frame, m.size + 1);
  return m.get(frame);
}
const prefixOf = (n) => (n ? 'f' + n : '');

function withTimeout(p, ms, what) {
  let t;
  return Promise.race([p, new Promise((_, rej) => { t = setTimeout(() => rej(new Error(what + ' timed out')), ms); })]).finally(() => clearTimeout(t));
}

// Scope handle for opts.selector: a ref or any Playwright selector.
async function rootFor(page, selector) {
  if (!selector) return null;
  const s = String(selector).trim();
  if (REF.test(s)) return resolveRef(page, s);
  const h = await page.locator(s).first().elementHandle({ timeout: 3000 }).catch(() => null);
  if (!h) throw new Error(`no element matches "${s}". Run "surf snap" to see the page.`);
  return h;
}

function engineOpts(opts) {
  return {
    max: opts.max ? Number(opts.max) : undefined,
    interactive: flag(opts.interactive),
    viewport: flag(opts.viewport),
    urls: flag(opts.urls),
    hrefs: opts.hrefs === false || opts.hrefs === 'false' ? false : undefined,
    scoped: !!(opts.selector || opts.within),
  };
}

// Evaluate the engine in one frame and inline child frames under their iframe lines.
async function frameLines(page, frame, o, root, ctx, level) {
  const no = frameNo(page, frame);
  const res = await frame.evaluate(engine, [{ ...o, prefix: prefixOf(no) }, root]);
  const marks = [];
  res.lines.forEach((l, i) => { if (l.includes(MARK)) marks.push(i); });
  if (!marks.length) return res;

  const kids = new Map();
  if (level < 3) {
    await Promise.all(frame.childFrames().map(async (kid) => {
      try {
        const h = await withTimeout(kid.frameElement(), 2000, 'frameElement');
        const idx = await h.evaluate((el) => (window[Symbol.for('surf.state')]?.iframes || []).indexOf(el));
        await h.dispose();
        if (idx >= 0) kids.set(idx, kid);
      } catch {}
    }));
  }
  const used = res.lines.reduce((n, l) => n + l.length + 1, 0);
  const subs = await Promise.all(marks.map(async (i) => {
    const idx = +res.lines[i].split(MARK)[1];
    const kid = kids.get(idx);
    if (!kid || ctx.frames >= MAX_FRAMES) return null;
    ctx.frames++;
    const left = (o.max || (o.mode === 'text' ? 40000 : 15000)) - used;
    if (left < 300) return null;
    try { return await withTimeout(frameLines(page, kid, { ...o, max: left, head: false, scoped: true }, null, ctx, level + 1), 4000, 'frame'); } catch { return null; }
  }));
  const out = [];
  res.lines.forEach((l, i) => {
    const m = marks.indexOf(i);
    if (m < 0) { out.push(l); return; }
    const line = l.split(MARK)[0];
    const sub = subs[m];
    if (o.mode === 'text') {
      if (sub && sub.lines.some((x) => x.trim())) out.push('', '[embedded frame]', ...sub.lines);
      return;
    }
    if (sub && sub.lines.length) {
      const lead = line.match(/^ */)[0];
      out.push(line);
      for (const s of sub.lines) out.push(s ? lead + '  ' + s : s);
      if (sub.truncated) res.truncated = true;
    } else if (!sub) out.push(line + ' (unreadable)');
    // A frame with nothing in it (tracking pixel, empty ad slot) is dropped.
  });
  res.lines = out;
  return res;
}

const kfmt = (n) => (n >= 1000 ? (n / 1000).toFixed(1) + 'k' : String(n));

async function build(page, opts) {
  const o = engineOpts(opts);
  const grep = grepOf(opts.grep);
  // A grep reads the whole page (chrome unfolded, a large budget), then cuts to --max after filtering.
  if (grep) { o.max = Math.max(o.max || 0, 200000); o.scoped = true; }
  const { root, note } = await scopeFor(page, opts);
  const frame = root ? (await root.ownerFrame()) || page.mainFrame() : page.mainFrame();
  const res = await frameLines(page, frame, { ...o, mode: 'snap', head: frame === page.mainFrame() }, root, { frames: 0 }, 0);
  if (root) await root.dispose();
  const head = res.head || [`# ${(await page.title().catch(() => '')) || '(untitled)'}`, `url: ${page.url()}`, 'viewport (scoped to a frame)'];
  const body = res.lines.slice();
  if (o.viewport) {
    const { above, below } = res;
    if (above.c || above.r) body.unshift(`… above: ~${kfmt(above.c)} chars, ${above.r} refs (scroll up)`);
    if (below.c || below.r) body.push(`… below: ~${kfmt(below.c)} chars, ${below.r} refs (scroll down)`);
  }
  if (grep) return head.concat(note ? [note] : [], grepLines(body, grep, opts)).join('\n');
  const max = o.max || 15000;
  let size = 0, cut = res.truncated, keep = body.length;
  for (let i = 0; i < body.length; i++) { size += body[i].length + 1; if (size > max) { keep = i; cut = true; break; } }
  const outLines = body.slice(0, keep);
  if (res.shortened) outLines.unshift('(page is long: lines shortened to fit; use "surf text" to read prose)');
  if (cut) outLines.push(`… truncated at ${max} chars. Use "surf snap --max N", "surf snap <selector>" or "surf snap --viewport" to narrow.`);
  return head.concat(note ? [note] : [], outLines).join('\n');
}

// --within <target>: like a selector, but a target that is not on the page falls back to the body with a note
// ("main" on a page with no <main> still gives a snapshot instead of an error). A plain selector keeps failing loudly.
async function scopeFor(page, opts) {
  const within = typeof opts.within === 'string' && opts.within.trim() ? opts.within.trim() : '';
  if (!within || opts.selector) return { root: await rootFor(page, opts.selector), note: '' };
  try { return { root: await rootFor(page, within), note: '' }; } catch (e) {
    if (REF.test(within)) throw e; // a stale ref is a real mistake, say so
    // "main" also matches role=main before giving up.
    const alt = /^main$/i.test(within) ? await rootFor(page, '[role=main]').catch(() => null) : null;
    if (alt) return { root: alt, note: '' };
    return { root: await rootFor(page, 'body').catch(() => null), note: `note: "${within}" not found, snapped body` };
  }
}

// --grep word | /regex/flags -> a line test. Plain words match case-insensitively as a substring.
function grepOf(g) {
  if (g === undefined || g === null || g === true || g === false || String(g) === '') return null;
  const src = String(g);
  const m = /^\/(.+)\/([a-z]*)$/.exec(src);
  if (m) {
    let re;
    try { re = new RegExp(m[1], m[2].includes('i') ? m[2].replace(/g/g, '') : m[2].replace(/g/g, '') + 'i'); } catch (e) { throw new Error(`invalid --grep regex ${src}: ${e.message}`); }
    return { src, test: (l) => re.test(l) };
  }
  const q = src.toLowerCase();
  return { src, test: (l) => l.toLowerCase().includes(q) };
}

// Keep the lines that match plus their context: every enclosing line (less indented, such as [main] or [form Login])
// and the nearest heading above. Gaps between kept runs print as "…".
function grepLines(body, grep, opts) {
  const ind = (l) => l.match(/^ */)[0].length;
  const isHead = (l) => /^\s*(#{1,6} |\[h[1-6]\])/.test(l);
  const hits = [];
  body.forEach((l, i) => { if (l.trim() && grep.test(l)) hits.push(i); });
  if (!hits.length) return [`no lines match "${grep.src}" (${body.filter((l) => l.trim()).length} lines). Try a shorter word, a /regex/, or "surf find".`];
  const keep = new Set();
  for (const i of hits) {
    keep.add(i);
    let need = ind(body[i]), heading = isHead(body[i]);
    for (let j = i - 1; j >= 0 && (need > 0 || !heading); j--) {
      const l = body[j];
      if (!l.trim()) continue;
      const d = ind(l);
      if (d < need) { keep.add(j); need = d; if (isHead(l)) heading = true; continue; }
      if (!heading && isHead(l)) { keep.add(j); heading = true; }
    }
  }
  const max = opts.max ? Number(opts.max) : 15000;
  const out = [`(grep "${grep.src}": ${hits.length} matching line${hits.length === 1 ? '' : 's'})`];
  let prev = -2, size = 0;
  for (const i of [...keep].sort((a, b) => a - b)) {
    if (prev >= 0 && i !== prev + 1) out.push('…');
    size += body[i].length + 1;
    if (size > max) { out.push(`… truncated at ${max} chars. Narrow the --grep pattern or add --within <selector>.`); break; }
    out.push(body[i]);
    prev = i;
  }
  return out;
}

const keyOf = (opts) => JSON.stringify([opts.selector || opts.within || '', flag(opts.interactive), flag(opts.viewport), flag(opts.urls), opts.max || '', opts.grep || '']);

export async function snapshot(page, opts = {}) {
  const text = await build(page, opts);
  lastSnap.set(page, { text, key: keyOf(opts) });
  return text;
}

// Lines added (+) and removed (-) since the last snapshot of this page.
export async function snapshotDiff(page, opts = {}) {
  const prev = lastSnap.get(page);
  const text = await build(page, opts);
  lastSnap.set(page, { text, key: keyOf(opts) });
  if (!prev) return text + '\n(no earlier snapshot, showing everything)';
  if (prev.key !== keyOf(opts)) return text + '\n(options changed since the last snapshot, showing everything)';
  const split = (t) => { const l = t.split('\n'); return { head: l.slice(0, 3), body: l.slice(3) }; };
  const a = split(prev.text), b = split(text);
  if (a.head[1] !== b.head[1]) return text + '\n(page navigated, showing everything)';
  const count = new Map();
  for (const l of a.body) count.set(l, (count.get(l) || 0) + 1);
  const added = [];
  for (const l of b.body) { const c = count.get(l); if (c > 0) count.set(l, c - 1); else added.push(l); }
  const removed = [];
  for (const l of a.body) { const c = count.get(l); if (c > 0) { count.set(l, c - 1); removed.push(l); } }
  if (b.body.length > 30 && added.length + removed.length > b.body.length * 0.6) return text + '\n(large change, showing everything)';
  const out = [];
  if (a.head[0] !== b.head[0]) out.push(`title: ${b.head[0].slice(2)}`);
  if (a.head[2] !== b.head[2]) out.push(b.head[2]);
  for (const l of removed) out.push('- ' + l.trim());
  for (const l of added) out.push('+ ' + l.trim());
  return out.length ? out.join('\n') : 'no changes';
}

const framesOf = (page) => page.frames().filter((f) => !f.isDetached()).slice(0, MAX_FRAMES);

// Elements whose name, text, label, placeholder or title contain the query.
export async function find(page, query, opts = {}) {
  const q = String(query || '').trim();
  if (!q) throw new Error('missing query');
  const o = engineOpts(opts);
  const root = await rootFor(page, opts.selector);
  const frames = root ? [(await root.ownerFrame()) || page.mainFrame()] : framesOf(page);
  const all = [];
  await Promise.all(frames.map(async (f, fi) => {
    try {
      const r = await withTimeout(f.evaluate(engine, [{ ...o, mode: 'find', query: q, prefix: prefixOf(frameNo(page, f)) }, root]), 4000, 'find');
      for (const m of r.found) all.push({ ...m, order: fi });
    } catch {}
  }));
  if (root) await root.dispose();
  if (!all.length) return `no interactive element matches "${q}". Try a shorter word, or "surf snap".`;
  all.sort((a, b) => a.rank - b.rank || a.order - b.order);
  const max = opts.max ? Number(opts.max) : 20;
  const lines = all.slice(0, max).map((m) => m.line);
  if (all.length > max) lines.push(`… ${all.length - max} more matches, use a longer query`);
  return lines.join('\n');
}

// Every link with its full url, refs assigned so the agent can click any of them.
export async function links(page, opts = {}) {
  const o = engineOpts(opts);
  const root = await rootFor(page, opts.selector);
  const frames = root ? [(await root.ownerFrame()) || page.mainFrame()] : framesOf(page);
  const results = await Promise.all(frames.map(async (f) => {
    try { return (await withTimeout(f.evaluate(engine, [{ ...o, mode: 'links', filter: opts.filter, prefix: prefixOf(frameNo(page, f)) }, root]), 4000, 'links')).found; } catch { return []; }
  }));
  if (root) await root.dispose();
  const rows = [];
  const seen = new Set();
  for (const found of results) for (const m of found) if (!seen.has(m.key)) { seen.add(m.key); rows.push(m.line); }
  if (!rows.length) return opts.filter ? `no links match "${opts.filter}"` : '(no links)';
  const max = opts.max ? Number(opts.max) : 200;
  const out = rows.slice(0, max);
  if (rows.length > max) out.push(`… ${rows.length - max} more, narrow with a filter or --max N`);
  return out.join('\n');
}

export async function resolveRef(page, ref) {
  const m = REF.exec(String(ref).trim());
  if (!m) throw new Error(`"${ref}" is not a ref. Refs look like @e3 or @f1e3.`);
  const fnum = m[1] ? Number(m[1]) : 0;
  const id = (fnum ? 'f' + fnum : '') + 'e' + m[2];
  let frame = page.mainFrame();
  if (fnum) {
    frame = null;
    for (const [f, n] of frameNums.get(page) || []) if (n === fnum && !f.isDetached()) frame = f;
    if (!frame) throw new Error(`ref @${id} points at frame ${fnum}, which is not on this page. Run "surf snap" for fresh refs.`);
  }
  let h;
  try {
    h = await frame.evaluateHandle((id) => {
      const S = window[Symbol.for('surf.state')];
      if (!S) return { err: 'nosnap' };
      const el = S.refs.get(id);
      if (el && el.isConnected) return el;
      const n = Number(id.slice(id.lastIndexOf('e') + 1));
      return { err: n > S.n ? 'never' : 'gone', max: S.n };
    }, id);
  } catch {
    throw new Error(`ref @${id} is gone (page navigated). Run "surf snap" for fresh refs.`);
  }
  const el = h.asElement();
  if (el) return el;
  const info = await h.jsonValue().catch(() => ({}));
  await h.dispose();
  if (info.err === 'nosnap') throw new Error(`ref @${id}: no snapshot of this page yet (or it navigated since). Run "surf snap" for fresh refs.`);
  if (info.err === 'never') throw new Error(`ref @${id} was never issued; the last snapshot had e1..e${info.max}. Run "surf snap" for fresh refs.`);
  throw new Error(`ref @${id} is gone (the element was removed or the page changed). Run "surf snap" for fresh refs.`);
}

// Readable text: headings as #, lists as -, links as [text](href), main content first.
export async function pageText(page, opts = {}) {
  const o = engineOpts(opts);
  const root = await rootFor(page, opts.selector);
  const frame = root ? (await root.ownerFrame()) || page.mainFrame() : page.mainFrame();
  const res = await frameLines(page, frame, { ...o, mode: 'text' }, root, { frames: 0 }, 0);
  if (root) await root.dispose();
  const body = res.lines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  const max = o.max || 40000;
  const cut = res.truncated || body.length > max;
  const title = (await page.title().catch(() => '')) || '(untitled)';
  return `# ${title}\nurl: ${page.url()}\n\n${cut ? body.slice(0, max) + `\n… truncated at ${max} chars. Use --max N or a selector to narrow.` : body}`;
}
