// Navigation and tabs: open, back, forward, reload, url, title, tabs, tab.
import * as fast from '../fastact.js';
import {
  registry, fastReady, netReady, NAV_CAP, race, until, oneLine, shortUrl, clip, normalizeUrl, TITLES, events, eventLines, takeEvents,
  QUIET_CLOSE, pst, tabNo, defer, survive, usable, snapOf, brief, hintFor, popupLines,
} from './shared.js';

export const commands = {
  async open(s, [url], f) {
    const t0 = Date.now();
    const page = f.new ? await (await s.page(), s.context.newPage()) : await s.page();
    s.current = page;
    pst(page).lastActAt = t0;
    await fastReady?.(); // a blocklist for this page may still be installing
    await netReady?.().catch(() => {}); // and request routes (src/net.js)
    try {
      await page.goto(normalizeUrl(url), { waitUntil: f.wait || 'domcontentloaded', timeout: f.timeout ? Number(f.timeout) : 30000 });
    } catch (e) {
      // A URL that is a file download aborts the navigation by design.
      if (/interrupted by another navigation/.test(e.message)) {
        // A client redirect (location.replace, meta refresh, a bot check) cut in before the load finished. Follow it.
        await fast.settleNav(page, pst(page), { cap: NAV_CAP }).catch(() => {});
      } else if (/Download is starting/.test(e.message)) {
        await until(() => events.some((x) => x.kind === 'download' && x.t >= t0), 2000);
      } else throw new Error(oneLine(e));
    }
    // The page may redirect again while we look at it (a client redirect, a bot check that reloads itself). If a
    // navigation started or finished meanwhile, wait for that document and report where the page landed, not where it began.
    return survive(s, 'open', async () => {
      const st = pst(page);
      for (let i = 0; ; i++) {
        const mark = st.navCount, docs = st.docLoads;
        // docLoads counts a document request the moment it starts; navCount only moves at the commit, and
        // navPending drops when the headers arrive. Between those two the page is still the old one.
        const moved = () => st.navCount !== mark || st.navPending > 0 || st.docLoads !== docs;
        const follow = async () => {
          await until(() => st.navCount !== mark || (st.navPending === 0 && st.docLoads === docs), 1500);
          if (st.docLoads !== docs) await until(() => st.navCount !== mark, 1000);
          await fast.settleNav(page, st, { cap: NAV_CAP });
        };
        const pre = await usable(page, st);
        if (moved() && i < 3) { await follow(); continue; }
        const extra = await eventLines(takeEvents(t0, s), s);
        const body = f.snap || f.diff ? await snapOf(page, f) : await brief(page, pre);
        if (moved() && i < 3) { await follow(); continue; }
        return [body, ...extra, await hintFor(page, s, pre)].filter(Boolean).join('\n');
      }
    });
  },

  // Playwright's goBack never resolves when Chrome restores the page from its back/forward
  // cache (no lifecycle events fire), so drive history from the page and watch for the commit.
  async back(s) { return history(s, -1); },
  async forward(s) { return history(s, 1); },
  // Like open: settle on DOMContentLoaded. A page whose load event never fires (a hung image or ad) must not time out.
  async reload(s, a, f) {
    const p = await s.page();
    await p.reload({ waitUntil: f.wait || 'domcontentloaded', timeout: f.timeout ? Number(f.timeout) : 30000 });
    return brief(p, await usable(p, pst(p)));
  },
  async url(s) { return (await s.page()).url(); },
  async title(s) { return (await s.page()).title(); },

  // Tabs are numbered from 1.
  // An agent (--agent) sees only its own tabs; --all lists every tab with its owner.
  async tabs(s, a, f = {}) {
    await s.ensure();
    const root = s.root || s;
    const all = f.all && s.ownerOf;
    const list = root.lifecycle ? root.lifecycle.entries(s.agent || '', !!all) : (all ? root.pages() : s.pages()).map((p) => ({ kind: 'live', page: p }));
    const rows = await Promise.all(list.map(async (e, i) => {
      if (e.kind === 'hibernated') {
        const title = e.title || '(untitled)';
        return `  ${i + 1}  ${clip(title, 80)}  ${shortUrl(e.url)}  [hibernated]${all ? `  [${e.agent || 'no agent'}]` : ''}`;
      }
      const p = e.page;
      // A busy or frozen background tab can be slow to answer: use cached title if frozen, else wait briefly.
      const frozen = root.lifecycle?.frozen?.has(p);
      const t = frozen ? (TITLES.get(p) || root.lifecycle.titles.get(p) || '') : await race(p.title().catch(() => ''), p === s.current ? 400 : 1200);
      if (t) { TITLES.set(p, t); root.lifecycle?.titles.set(p, t); }
      const title = t || TITLES.get(p) || root.lifecycle?.titles.get(p) || '';
      return `${p === s.current ? '*' : ' '} ${i + 1}  ${clip(title || '(untitled)', 80)}  ${shortUrl(p.url())}${all ? `  [${s.ownerOf(p) || 'no agent'}]` : ''}`;
    }));
    if (!rows.length) rows.push('no tabs');
    return [...rows, ...popupLines(s)].join('\n');
  },

  // tab <n> | tab new [url] | tab close [n]
  async tab(s, [a, b], f) {
    await s.ensure();
    const root = s.root || s;
    const getEntries = () => (root.lifecycle ? root.lifecycle.entries(s.agent || '', false) : s.pages().map((p) => ({ kind: 'live', page: p })));
    const pickEntry = (n) => {
      const e = getEntries()[Number(n) - 1];
      if (!e) throw new Error(`no tab ${n}. Tabs are numbered from 1, run "surf tabs".`);
      return e;
    };
    if (a === 'new') {
      s.current = await s.context.newPage();
      if (b) await netReady?.().catch(() => {});
      if (b) await s.current.goto(normalizeUrl(b), { waitUntil: 'domcontentloaded' });
      const title = await race(s.current.title().catch(() => ''), 400);
      if (title) { TITLES.set(s.current, title); root.lifecycle?.titles.set(s.current, title); }
      root.lifecycle?.touch(s.current);
      root.lifecycle?.scheduleReconcile(100);
      return registry.tabs(s);
    }
    if (a === 'close') {
      const before = getEntries();
      const target = b !== undefined ? pickEntry(b) : before.find((e) => e.kind === 'live' && e.page === s.current) || before.at(-1);
      if (!target) throw new Error('no tab to close.');
      const i = before.indexOf(target);
      if (target.kind === 'hibernated') {
        root.lifecycle.removeEntry(target);
        const now = s.current && !s.current.isClosed() ? s.current : s.pages()[0];
        return `closed tab ${i + 1}${now ? `, now on tab ${tabNo(s, now)} -> ${shortUrl(now.url())}` : ''}`;
      }
      const p = target.page;
      const wasCurrent = p === s.current;
      QUIET_CLOSE.add(p);
      await p.close({ runBeforeUnload: false });
      const rest = s.pages();
      // Choose the neighbour ourselves; s.page() would wait on a slow tab or relaunch.
      if (!rest.length) s.current = await s.context.newPage();
      else if (wasCurrent) {
        const next = rest[Math.min(Math.max(i, 0), rest.length - 1)];
        await root.lifecycle?.wake(next);
        s.current = next;
      }
      const now = s.current;
      return `closed tab ${i + 1}, now on tab ${tabNo(s, now)} -> ${shortUrl(now.url())}`;
    }
    const entry = pickEntry(a);
    let p;
    if (entry.kind === 'hibernated') {
      p = await root.lifecycle.restoreEntry(entry, s);
      if (!p) throw new Error(`could not restore tab ${a}`);
    } else {
      p = entry.page;
      await root.lifecycle?.wake(p);
    }
    s.current = p;
    await p.bringToFront();
    root.lifecycle?.scheduleReconcile(100);
    return brief(p);
  },
};

async function history(s, delta) {
  const page = await s.page();
  const st = pst(page);
  const mark = st.navCount, before = page.url();
  await page.evaluate((d) => history.go(d), delta).catch(() => {});
  if (!await until(() => st.navCount !== mark || page.url() !== before, 2500)) return `${delta < 0 ? 'no earlier' : 'no later'} page in history`;
  // Reply at the commit and DOMContentLoaded (or a back/forward cache restore); the quiet window runs as the pending settle.
  await fast.navCommit(page, st, mark);
  defer(page, fast.settleNav(page, st).catch(() => {}));
  return brief(page);
}
