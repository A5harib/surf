// Lean background tab lifecycle manager for headless Chrome.
//
// Two tiers, both strictly off in headed/person mode and during remote live view:
//   Tier 1 (lossless): freeze inactive background tabs via CDP Page.setWebLifecycleState('frozen')
//           so background JS timers and CSS animations consume 0% CPU while preserving 100% of
//           DOM/JS state. Unfreezes in ~1ms on access (instant tab switching).
//   Tier 2 (hibernation): when live tabs exceed SURF_HOT_TABS (default 2, 0 disables), hibernate
//           the oldest unprotected background tab in place ({ url, title, agent }) and close its
//           Chrome target to reclaim 100% of renderer RAM. Remaining background tabs in the hot
//           pool stay frozen for instant switching and auto-hibernate down to 1 tab once untouched
//           for SURF_IDLE_HIBERNATE_MS (default 30000ms, 0 disables). `surf tab <n>` transparently
//           restores hibernated tabs at the same 1-based slot.
//
// Env knobs:
//   SURF_TAB_LIFECYCLE=0      disable all tiers
//   SURF_HOT_TABS=N           max resident tabs before hibernating oldest background tabs (default 2; 0 = never hibernate)
//   SURF_IDLE_HIBERNATE_MS=M  hibernate remaining hot background tabs after M ms untouched (default 30000; 0 = disable)

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const restorable = (u) => /^https?:/i.test(u || '');

export function hotTabLimit() {
  if (process.env.SURF_TAB_LIFECYCLE === '0') return 0;
  const raw = process.env.SURF_HOT_TABS;
  if (raw === undefined || raw === '') return 2;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 2;
}

export function idleHibernateMs() {
  if (process.env.SURF_TAB_LIFECYCLE === '0') return 0;
  const raw = process.env.SURF_IDLE_HIBERNATE_MS;
  if (raw === undefined || raw === '') return 30000;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 30000;
}

export function lifecycleEnabled() {
  return process.env.SURF_TAB_LIFECYCLE !== '0';
}

export class TabLifecycle {
  constructor(session) {
    this.s = session;
    this.slots = [];              // ordered [{ kind: 'live', page } | { kind: 'hibernated', url, title, agent }]
    this.frozen = new WeakSet();  // live pages currently frozen via CDP
    this.animPaused = new WeakSet(); // live pages with CSS/Web animations paused while headless & idle
    this.animEnabled = new WeakSet();
    this.lastUsed = new WeakMap();// page -> timestamp
    this.titles = new WeakMap();  // page -> last known title
    this.cdpCache = new WeakMap();// page -> CDPSession
    this.closing = new WeakSet(); // pages being closed by hibernation (not user close / crash)
    this.lastPressure = 0;
    this.busy = false;
    this.reconcileTimer = null;
    this.idleAnimTimer = null;
    this.idleHibernateTimer = null;
  }

  reset() {
    clearTimeout(this.reconcileTimer);
    clearTimeout(this.idleAnimTimer);
    clearTimeout(this.idleHibernateTimer);
    this.reconcileTimer = null;
    this.idleAnimTimer = null;
    this.idleHibernateTimer = null;
    this.slots = [];
    this.frozen = new WeakSet();
    this.animPaused = new WeakSet();
    this.animEnabled = new WeakSet();
    this.cdpCache = new WeakMap();
    this.closing = new WeakSet();
  }

  // Keep slot list synchronized with Chrome's live pages without disturbing hibernated placeholders.
  syncLive() {
    const livePages = this.s.context ? this.s.context.pages().filter((p) => !p.isClosed()) : [];
    const liveSet = new Set(livePages);
    const seen = new Set();
    const next = [];
    for (const e of this.slots) {
      if (e.kind === 'hibernated') {
        next.push(e);
      } else if (liveSet.has(e.page)) {
        seen.add(e.page);
        next.push(e);
      }
    }
    for (const p of livePages) {
      if (!seen.has(p)) {
        this.lastUsed.set(p, this.lastUsed.get(p) || Date.now());
        next.push({ kind: 'live', page: p });
      }
    }
    this.slots = next;
    return this.slots;
  }

  // All tab entries (live + hibernated) visible to caller `agent`.
  // Matches src/multi.js: named agents see only their own tabs; no-id callers and --all see every tab.
  entries(agent = '', all = false) {
    this.syncLive();
    if (all || !agent) return [...this.slots];
    const ownerOf = this.s.ownerOf ? (p) => this.s.ownerOf(p) : () => '';
    return this.slots.filter((e) => {
      const owner = e.kind === 'live' ? ownerOf(e.page) : (e.agent || '');
      return owner === agent;
    });
  }

  // All URLs (live + hibernated) for persistence / surf show / crash restore.
  allUrls() {
    this.syncLive();
    const out = [];
    for (const e of this.slots) {
      if (e.kind === 'live') {
        try { if (!e.page.isClosed()) out.push(e.page.url()); } catch {}
      } else if (e.url) {
        out.push(e.url);
      }
    }
    return out;
  }

  hibernatedCount() {
    return this.slots.filter((e) => e.kind === 'hibernated').length;
  }

  // Snapshot hibernated entries with their slot index so a daemon restart that reattaches to
  // running Chrome preserves every hibernated tab in place.
  exportHibernated() {
    this.syncLive();
    const out = [];
    this.slots.forEach((e, idx) => {
      if (e.kind === 'hibernated' && e.url) {
        out.push({ idx, url: e.url, title: e.title || '', agent: e.agent || '' });
      }
    });
    return out;
  }

  importHibernated(list) {
    if (!Array.isArray(list) || !list.length) return;
    this.syncLive();
    const liveUrls = new Set(this.slots.filter((e) => e.kind === 'live').map((e) => { try { return e.page.url(); } catch { return ''; } }));
    const sorted = [...list].sort((a, b) => (a.idx ?? 0) - (b.idx ?? 0));
    for (const h of sorted) {
      if (!h?.url || liveUrls.has(h.url)) continue;
      if (this.slots.some((e) => e.kind === 'hibernated' && e.url === h.url)) continue;
      const entry = { kind: 'hibernated', url: h.url, title: h.title || '', agent: h.agent || '' };
      const pos = Math.max(0, Math.min(this.slots.length, Number.isInteger(h.idx) ? h.idx : this.slots.length));
      this.slots.splice(pos, 0, entry);
    }
  }

  touch(page) {
    if (!page || page.isClosed()) return;
    this.lastUsed.set(page, Date.now());
    this.syncLive();
  }

  async #cdpFor(page) {
    if (!this.s.context || !page || page.isClosed()) return null;
    let c = this.cdpCache.get(page);
    if (c) return c;
    try {
      c = await this.s.context.newCDPSession(page);
      this.cdpCache.set(page, c);
      const onNav = (f) => {
        if (f !== page.mainFrame()) return;
        // Cross-process navigation swaps the renderer; drop the old CDP session so Animation/Lifecycle
        // commands target the new renderer process cleanly.
        const old = this.cdpCache.get(page);
        drop();
        if (old) old.detach().catch(() => {});
      };
      const drop = () => {
        this.cdpCache.delete(page);
        this.frozen.delete(page);
        this.animPaused.delete(page);
        this.animEnabled.delete(page);
        page.off?.('framenavigated', onNav);
        page.off?.('close', drop);
      };
      c.once?.('close', drop);
      page.once('close', drop);
      page.on('framenavigated', onNav);
      return c;
    } catch {
      return null;
    }
  }

  async wake(page) {
    if (!page || page.isClosed()) return;
    this.lastUsed.set(page, Date.now());
    const wasFrozen = this.frozen.has(page);
    const wasPaused = this.animPaused.has(page);
    if (!wasFrozen && !wasPaused) return;
    this.frozen.delete(page);
    this.animPaused.delete(page);
    const c = await this.#cdpFor(page);
    if (!c) return;
    if (wasFrozen) {
      try { await c.send('Page.setWebLifecycleState', { state: 'active' }); } catch {}
    }
    if (wasPaused) {
      try { await c.send('Animation.setPlaybackRate', { playbackRate: 1 }); } catch {}
    }
  }

  // Called when the daemon begins handling a command or remote/handoff view: resume paused animations immediately.
  async onActive() {
    clearTimeout(this.idleAnimTimer);
    this.idleAnimTimer = null;
    if (!this.s.context) return;
    const tasks = [];
    for (const p of this.s.context.pages()) {
      if (p.isClosed() || !this.animPaused.has(p)) continue;
      this.animPaused.delete(p);
      tasks.push(this.#cdpFor(p).then((c) => c?.send('Animation.setPlaybackRate', { playbackRate: 1 }).catch(() => {})));
    }
    if (tasks.length) await Promise.all(tasks);
  }

  // Called when the daemon goes idle (no commands in flight, headless, no handoff/remote view):
  // pause invisible headless CSS/Web animations so idle pages do not software-paint at 60 FPS.
  // JS timers, fetches and WebSockets keep running normally.
  scheduleIdlePause(delayMs = 400) {
    if (!lifecycleEnabled() || this.s.headed || this.s.handoff || this.s.closing) return;
    clearTimeout(this.idleAnimTimer);
    this.idleAnimTimer = setTimeout(() => {
      this.idleAnimTimer = null;
      this.#pauseActiveAnimations().catch(() => {});
    }, delayMs);
    this.idleAnimTimer.unref();
  }

  async #pauseActiveAnimations() {
    if (!lifecycleEnabled() || this.s.headed || this.s.handoff || this.s.closing || !this.s.context) return;
    for (const p of this.s.context.pages()) {
      if (p.isClosed() || this.frozen.has(p) || this.animPaused.has(p)) continue;
      const c = await this.#cdpFor(p);
      if (!c) continue;
      try {
        if (!this.animEnabled.has(p)) {
          await c.send('Animation.enable');
          this.animEnabled.add(p);
        }
        await c.send('Animation.setPlaybackRate', { playbackRate: 0 });
        this.animPaused.add(p);
      } catch {}
    }
  }

  async freeze(page) {
    if (!lifecycleEnabled() || this.s.headed || !page || page.isClosed() || this.frozen.has(page)) return;
    const c = await this.#cdpFor(page);
    if (!c) return;
    try {
      await c.send('Page.setWebLifecycleState', { state: 'frozen' });
      this.frozen.add(page);
    } catch {}
  }

  async pressure(page) {
    const now = Date.now();
    if (now - this.lastPressure < 1500) return;
    this.lastPressure = now;
    const target = page && !page.isClosed() ? page : this.s.context?.pages().find((p) => !p.isClosed());
    if (!target) return;
    const c = await this.#cdpFor(target);
    if (!c) return;
    try {
      await c.send('Memory.simulatePressureNotification', { level: 'moderate' });
    } catch {}
  }

  // Protected live pages: current tab, every active agent's current tab, plus any popup and its opener
  // (freezing an opener or popup in the same browsing context group can stall or crash the active tab).
  #protectedSet() {
    const prot = new Set();
    if (this.s._cur && !this.s._cur.isClosed()) prot.add(this.s._cur);
    const agents = this.s._agents;
    if (agents?.agents) {
      for (const a of agents.agents.values()) {
        if (a.cur && !a.cur.isClosed()) prot.add(a.cur);
      }
    }
    if (this.s.context) {
      for (const p of this.s.context.pages()) {
        if (p.isClosed()) continue;
        let op = null;
        try { op = p._opener || null; } catch {}
        if (op && !op.isClosed()) {
          prot.add(p);
          prot.add(op);
        }
      }
    }
    return prot;
  }

  scheduleReconcile(delayMs = 350) {
    if (!lifecycleEnabled() || this.s.headed) return;
    clearTimeout(this.reconcileTimer);
    this.reconcileTimer = setTimeout(() => {
      this.reconcileTimer = null;
      this.reconcile().catch(() => {});
    }, delayMs);
    this.reconcileTimer.unref();
  }

  // Freeze inactive background tabs and hibernate oldest unprotected tabs beyond SURF_HOT_TABS.
  async reconcile() {
    if (!lifecycleEnabled() || this.s.headed || this.s.closing || this.s.handoff || this.busy || !this.s.context) return;
    this.busy = true;
    try {
      this.syncLive();
      const prot = this.#protectedSet();
      const liveSlots = this.slots.filter((e) => e.kind === 'live' && !e.page.isClosed());
      if (liveSlots.length <= 1) return;

      const hot = hotTabLimit();
      const idleMs = idleHibernateMs();
      const now = Date.now();
      clearTimeout(this.idleHibernateTimer);
      this.idleHibernateTimer = null;

      // Candidates for hibernation: unprotected, restorable http(s) URL, not a popup with a live opener.
      const candidates = [];
      for (const e of liveSlots) {
        if (prot.has(e.page)) continue;
        let url = '';
        try { url = e.page.url(); } catch { continue; }
        let hasOpener = false;
        try { hasOpener = !!(e.page._opener && !e.page._opener.isClosed()); } catch {}
        candidates.push({ entry: e, url, hasOpener, used: this.lastUsed.get(e.page) || now });
      }
      // Oldest first
      candidates.sort((a, b) => a.used - b.used);

      let liveCount = liveSlots.length;
      let hibernatedAny = false;
      let nextIdleDelay = Infinity;
      if (hot > 0) {
        const ownerOf = this.s.ownerOf ? (p) => this.s.ownerOf(p) : () => '';
        for (const c of candidates) {
          if (liveCount <= 1) break;
          if (!restorable(c.url) || c.hasOpener) continue;
          const overHot = liveCount > hot;
          const age = now - c.used;
          const expired = idleMs > 0 && age >= idleMs;
          if (!overHot && !expired) {
            if (idleMs > 0) nextIdleDelay = Math.min(nextIdleDelay, idleMs - age);
            continue;
          }
          const p = c.entry.page;
          if (p.isClosed()) continue;
          let title = this.titles.get(p) || '';
          if (!title) {
            try {
              title = await Promise.race([p.title().catch(() => ''), sleep(200).then(() => '')]);
            } catch {}
          }
          const agent = ownerOf(p) || '';
          const idx = this.slots.indexOf(c.entry);
          if (idx < 0) continue;
          // Flip slot in place before closing so tab numbering never shifts.
          this.slots[idx] = { kind: 'hibernated', url: c.url, title, agent };
          this.closing.add(p);
          this.frozen.delete(p);
          const cdp = this.cdpCache.get(p);
          this.cdpCache.delete(p);
          if (cdp) await cdp.detach().catch(() => {});
          await Promise.race([p.close({ runBeforeUnload: false }).catch(() => {}), sleep(1500)]);
          liveCount--;
          hibernatedAny = true;
        }
      }

      // Schedule a low-priority timer to hibernate remaining hot background tabs once they go stale.
      if (Number.isFinite(nextIdleDelay) && nextIdleDelay < Infinity) {
        this.idleHibernateTimer = setTimeout(() => {
          this.idleHibernateTimer = null;
          this.reconcile().catch(() => {});
        }, Math.max(50, nextIdleDelay + 50));
        this.idleHibernateTimer.unref();
      }

      // Freeze any remaining inactive background tabs (Tier 1), skipping tabs that share an origin
      // with a protected active tab (shared AgentCluster in a consolidated renderer process).
      // Ensure the active tab is brought to front first so background tabs transition to hidden
      // (Chromium only allows Page.setWebLifecycleState('frozen') on hidden pages).
      const protOrigins = new Set();
      for (const p of prot) {
        try { protOrigins.add(new URL(p.url()).origin); } catch {}
      }
      const toFreeze = [];
      for (const e of this.slots) {
        if (e.kind !== 'live' || prot.has(e.page) || e.page.isClosed()) continue;
        let orig = '';
        try { orig = new URL(e.page.url()).origin; } catch {}
        if (orig && protOrigins.has(orig)) continue;
        toFreeze.push(e.page);
      }
      if (toFreeze.length && this.s._cur && !this.s._cur.isClosed()) {
        await this.s._cur.bringToFront().catch(() => {});
      }
      for (const p of toFreeze) await this.freeze(p);

      if (hibernatedAny) {
        this.s.onTabsChanged?.();
      }
      if (hibernatedAny || toFreeze.length) {
        await this.pressure(this.s._cur);
      }
    } finally {
      this.busy = false;
    }
  }

  // Wake a hibernated slot entry in place, restoring its URL and agent ownership.
  async restoreEntry(entry, sView) {
    const idx = this.slots.indexOf(entry);
    if (idx < 0 || entry.kind !== 'hibernated') return null;
    const ctx = sView?.context || this.s.context;
    const page = await ctx.newPage();
    // Replace placeholder in place and remove any duplicate entry added by syncLive/page event.
    this.slots = this.slots.filter((x) => !(x.kind === 'live' && x.page === page));
    const slotIdx = this.slots.indexOf(entry);
    if (slotIdx >= 0) this.slots[slotIdx] = { kind: 'live', page };
    else this.slots.push({ kind: 'live', page });
    this.lastUsed.set(page, Date.now());
    await page.goto(entry.url, { waitUntil: 'domcontentloaded', timeout: 15000 }).catch(() => {});
    if (entry.title) this.titles.set(page, entry.title);
    this.s.onTabsChanged?.();
    return page;
  }

  removeEntry(entry) {
    const i = this.slots.indexOf(entry);
    if (i >= 0) {
      this.slots.splice(i, 1);
      this.s.onTabsChanged?.();
    }
  }

  clearAgent(agent = '') {
    let removed = 0;
    this.slots = this.slots.filter((e) => {
      if (e.kind !== 'hibernated') return true;
      const match = agent ? e.agent === agent : !e.agent;
      if (match) removed++;
      return !match;
    });
    return removed;
  }
}
