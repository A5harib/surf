// Every CLI verb. Each handler gets (session, args, flags) and returns a string
// (printed as-is) or an object (printed as JSON). Throw to report an error.
import fs from 'node:fs';
import path from 'node:path';
import { snapshot, resolveRef, pageText } from './snapshot.js';
import { SHOTS, HOME, PROFILE } from './paths.js';

const REF = /^@?e\d+$/;

// "@e3" / "e3" -> the element from the last snapshot. Anything else is a
// Playwright selector: CSS, "text=Sign in", "role=button[name=Save]", xpath=...
async function target(s, t) {
  if (!t) throw new Error('missing target. Pass a ref like @e3 or a selector.');
  const page = await s.page();
  if (REF.test(t)) return resolveRef(page, t);
  return page.locator(t).first();
}

const timeout = (f) => (f.timeout ? Number(f.timeout) : 10000);

function normalizeUrl(u) {
  if (!u) throw new Error('missing url');
  if (/^[a-z][a-z0-9+.-]*:/i.test(u)) return u;
  if (/^(localhost|127\.|\d+\.\d+\.\d+\.\d+)/.test(u)) return 'http://' + u;
  return 'https://' + u;
}

async function brief(page) {
  return `${await page.title() || '(untitled)'}\n${page.url()}`;
}

// Actions report what changed so the agent rarely needs a second call.
async function after(s, f, before) {
  const page = await s.page();
  if (f.snap) return snapshot(page, f);
  const url = page.url();
  return url !== before ? `navigated -> ${url}` : 'ok';
}

async function act(s, f, fn) {
  const page = await s.page();
  const before = page.url();
  await fn(page);
  // Give click-triggered navigations a moment to start before reporting.
  await page.waitForLoadState('domcontentloaded', { timeout: 3000 }).catch(() => {});
  return after(s, f, before);
}

export const commands = {
  async open(s, [url], f) {
    const page = f.new ? await (await s.page(), s.context.newPage()) : await s.page();
    s.current = page;
    await page.goto(normalizeUrl(url), { waitUntil: f.wait || 'domcontentloaded', timeout: f.timeout ? Number(f.timeout) : 30000 });
    return f.snap ? snapshot(page, f) : brief(page);
  },

  async snap(s, [sel], f) {
    const page = await s.page();
    return snapshot(page, { ...f, selector: sel });
  },

  async text(s, [sel], f) {
    const page = await s.page();
    if (sel) return (await target(s, sel)).innerText();
    return pageText(page, f);
  },

  async html(s, [sel], f) {
    const page = await s.page();
    const html = sel ? await (await target(s, sel)).evaluate((e) => e.outerHTML) : await page.content();
    if (f.out) { fs.writeFileSync(f.out, html); return `${f.out} (${html.length} chars)`; }
    return html;
  },

  async click(s, [t], f) {
    return act(s, f, async () => {
      const el = await target(s, t);
      const opts = { timeout: timeout(f), button: f.button || 'left' };
      if (f.double) await el.dblclick(opts); else await el.click(opts);
    });
  },

  async fill(s, [t, ...text], f) {
    return act(s, f, async () => {
      const el = await target(s, t);
      await el.fill(text.join(' '), { timeout: timeout(f) });
      if (f.enter) await el.press('Enter');
    });
  },

  // type "text" -> into the focused element; type @e3 "text" -> focus that first.
  async type(s, args, f) {
    return act(s, f, async (page) => {
      let text = args.join(' ');
      if (args.length > 1 && (REF.test(args[0]) || f.into)) {
        const el = await target(s, args[0]);
        await el.click({ timeout: timeout(f) });
        text = args.slice(1).join(' ');
      }
      await page.keyboard.type(text, { delay: f.delay ? Number(f.delay) : 0 });
      if (f.enter) await page.keyboard.press('Enter');
    });
  },

  async press(s, [key], f) {
    return act(s, f, async (page) => { await page.keyboard.press(key); });
  },

  async select(s, [t, ...vals], f) {
    return act(s, f, async () => {
      const el = await target(s, t);
      await el.selectOption(vals.map((v) => ({ label: v })), { timeout: timeout(f) })
        .catch(() => el.selectOption(vals, { timeout: timeout(f) }));
    });
  },

  async check(s, [t], f) { return act(s, f, async () => (await target(s, t)).check({ timeout: timeout(f) })); },
  async uncheck(s, [t], f) { return act(s, f, async () => (await target(s, t)).uncheck({ timeout: timeout(f) })); },
  async hover(s, [t], f) { return act(s, f, async () => (await target(s, t)).hover({ timeout: timeout(f) })); },

  async upload(s, [t, ...files], f) {
    return act(s, f, async () => (await target(s, t)).setInputFiles(files.map((p) => path.resolve(p))));
  },

  // scroll [down|up|top|bottom] [px] | scroll @e3
  async scroll(s, [dir = 'down', amount], f) {
    const page = await s.page();
    if (REF.test(dir) || !['down', 'up', 'top', 'bottom', 'left', 'right'].includes(dir)) {
      await (await target(s, dir)).scrollIntoViewIfNeeded({ timeout: timeout(f) });
    } else if (dir === 'top' || dir === 'bottom') {
      await page.evaluate((d) => {
        const se = document.scrollingElement || document.documentElement;
        se.scrollTo(0, d === 'top' ? 0 : se.scrollHeight);
      }, dir);
    } else {
      const vp = page.viewportSize() || await page.evaluate(() => ({ width: innerWidth, height: innerHeight }));
      const px = amount ? Number(amount) : Math.round(vp.height * 0.8);
      await page.mouse.move(vp.width / 2, vp.height / 2);
      const dx = dir === 'right' ? px : dir === 'left' ? -px : 0;
      const dy = dir === 'down' ? px : dir === 'up' ? -px : 0;
      await page.mouse.wheel(dx, dy);
      await page.waitForTimeout(80);
    }
    if (f.snap) return snapshot(page, f);
    return page.evaluate(() => {
      const se = document.scrollingElement || document.documentElement;
      const max = Math.max(0, se.scrollHeight - innerHeight);
      return `scroll ${Math.round(se.scrollTop)}/${max}px (${max ? Math.round(se.scrollTop / max * 100) : 0}%)`;
    });
  },

  async screenshot(s, [out], f) {
    const page = await s.page();
    fs.mkdirSync(SHOTS, { recursive: true });
    const type = f.jpeg || (out && /\.jpe?g$/i.test(out)) ? 'jpeg' : 'png';
    const file = path.resolve(out || path.join(SHOTS, `shot-${Date.now()}.${type === 'jpeg' ? 'jpg' : 'png'}`));
    const opts = { path: file, type, fullPage: !!f.full, timeout: 30000 };
    if (type === 'jpeg') opts.quality = f.quality ? Number(f.quality) : 70;
    if (f.el) await (await target(s, f.el)).screenshot(opts);
    else await page.screenshot(opts);
    return file;
  },

  async eval(s, args, f) {
    const page = await s.page();
    const code = args.join(' ');
    // Accept both expressions ("document.title") and statement bodies ("return 1+1").
    const fn = /\breturn\b/.test(code) ? `(async () => { ${code} })()` : `(async () => (${code}))()`;
    const v = await page.evaluate(fn);
    return typeof v === 'string' ? v : JSON.stringify(v, null, 2) ?? 'undefined';
  },

  // wait 500 | wait <selector> | wait --text "Done" | wait --url "**/dashboard" | wait --load networkidle
  async wait(s, [what], f) {
    const page = await s.page();
    const to = f.timeout ? Number(f.timeout) : 15000;
    if (f.text) await page.getByText(f.text).first().waitFor({ timeout: to });
    else if (f.url) await page.waitForURL(f.url, { timeout: to });
    else if (f.load) await page.waitForLoadState(f.load === true ? 'load' : f.load, { timeout: to });
    else if (what && /^\d+$/.test(what)) await page.waitForTimeout(Number(what));
    else if (what) await (await target(s, what)).waitFor?.({ timeout: to });
    else await page.waitForLoadState('load', { timeout: to });
    return f.snap ? snapshot(page, f) : 'ok';
  },

  async back(s, a, f) { const p = await s.page(); await p.goBack({ timeout: timeout(f) }); return brief(p); },
  async forward(s, a, f) { const p = await s.page(); await p.goForward({ timeout: timeout(f) }); return brief(p); },
  async reload(s, a, f) { const p = await s.page(); await p.reload({ timeout: 30000 }); return brief(p); },
  async url(s) { return (await s.page()).url(); },
  async title(s) { return (await s.page()).title(); },

  async tabs(s) {
    await s.ensure();
    const ps = s.pages();
    const rows = await Promise.all(ps.map(async (p, i) => `${p === s.current ? '*' : ' '} ${i}  ${(await p.title().catch(() => '')) || '(untitled)'}  ${p.url()}`));
    return rows.join('\n');
  },

  // tab <n> | tab new [url] | tab close [n]
  async tab(s, [a, b], f) {
    await s.ensure();
    if (a === 'new') {
      s.current = await s.context.newPage();
      if (b) await s.current.goto(normalizeUrl(b), { waitUntil: 'domcontentloaded' });
      return commands.tabs(s);
    }
    if (a === 'close') {
      const p = b !== undefined ? s.pages()[Number(b)] : s.current;
      if (!p) throw new Error(`no tab ${b}`);
      await p.close();
      s.current = null;
      await s.page();
      return commands.tabs(s);
    }
    const p = s.pages()[Number(a)];
    if (!p) throw new Error(`no tab ${a}. Run "surf tabs".`);
    s.current = p;
    await p.bringToFront();
    return brief(p);
  },

  // Open the same profile in a normal visible window, so a person can sign in.
  async show(s) {
    if (s.headed && s.browser?.isConnected()) return 'already visible';
    await s.relaunch(true);
    return 'visible window open on the surf profile. Sign in to anything, then run "surf hide" or just close the window.';
  },

  async hide(s) {
    if (!s.headed) return 'already headless';
    await s.relaunch(false);
    return 'headless';
  },

  async status(s) {
    const up = !!s.browser?.isConnected();
    return [
      `browser: ${up ? (s.headed ? 'visible' : 'headless') : 'not started'}`,
      up ? `tabs: ${s.pages().length}` : null,
      up && s.current ? `current: ${s.current.url()}` : null,
      `home: ${HOME}`,
      `profile: ${PROFILE}`,
      `daemon pid: ${process.pid}`,
    ].filter(Boolean).join('\n');
  },

  async stop(s) {
    return 'stopped';
  },
};

const ALIASES = { goto: 'open', navigate: 'open', go: 'open', snapshot: 'snap', shot: 'screenshot', ss: 'screenshot', js: 'eval', key: 'press', dblclick: 'click', headed: 'show', headless: 'hide' };

export async function run(s, { cmd, args, flags }) {
  const name = ALIASES[cmd] || cmd;
  if (cmd === 'dblclick') flags.double = true;
  const fn = Object.hasOwn(commands, name) ? commands[name] : null;
  if (!fn) throw new Error(`unknown command "${cmd}". Run "surf help".`);
  return fn(s, args, flags);
}
