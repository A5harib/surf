// Several agents on one profile. Each agent id (--agent / SURF_AGENT) gets its own tabs and its own
// current tab, so two agents never switch each other's page. Requests from one agent run in order;
// different agents run side by side on separate pages. Commands that change the browser for everyone
// (show, hide, handoff --window, stop, fast) run alone and are refused while another agent is mid-command.
// A plain handoff is live (src/liveview.js): it touches only the agent's own tab and runs like any command.
// Callers with no id share one lane, exactly the old one-at-a-time behaviour.

export const AGENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/;
export const GLOBAL = new Set(['show', 'headed', 'hide', 'headless', 'handoff', 'stop', 'fast', 'ext']);

const OWNER = new WeakMap(); // page -> agent id. Pages with no entry belong to callers without an id.
const PREV = new WeakMap();  // new page -> what the no-id caller's current tab was just before it appeared

const who = (id) => (id ? `agent "${id}"` : 'a caller without an agent id');

export class Agents {
  constructor(session, { idleMs = 5 * 60000 } = {}) {
    this.s = session;
    this.idleMs = idleMs;
    this.agents = new Map(); // id -> { id, cur, used, view }
    this.lanes = new Map();  // id ('' for no id) -> { tail, running, cmd }
    this.global = null;      // { id, cmd, done } while a global command runs
    this.hooked = new WeakSet();
    // The no-id caller owns every page no agent claimed. With no agents that is every page, as before.
    session.owns = (p) => !OWNER.has(p);
    session.ownerOf = (p) => this.ownerOf(p);
    const page = session.page.bind(session);
    // If its tab closed, fall back to one of its own tabs, never an agent's.
    session.page = async () => {
      const cur = session.current;
      if (cur && !cur.isClosed()) return cur;
      await session.ensure();
      const mine = session.pages().filter((p) => !OWNER.has(p));
      if (mine.length) { session.current = mine[mine.length - 1]; return session.current; }
      return page();
    };
    const tick = Math.max(1000, Math.min(30000, idleMs / 2));
    setInterval(() => this.reap().catch(() => {}), tick).unref();
  }

  ownerOf(p) { return OWNER.get(p) || ''; }

  // New tabs: a popup belongs to whoever owns the page that opened it. Session and commands.js both make
  // every new tab the no-id caller's current; for an agent's popup we put that back.
  #hook() {
    const ctx = this.s.context;
    if (!ctx || this.hooked.has(ctx)) return;
    this.hooked.add(ctx);
    ctx.prependListener('page', (p) => {
      PREV.set(p, this.s.current);
      let opener = null;
      try { opener = p._opener || null; } catch {}
      const id = opener && OWNER.get(opener);
      if (!id) return;
      OWNER.set(p, id);
      queueMicrotask(() => {
        const a = this.agents.get(id);
        if (a) a.cur = p;
        this.#unclobber(p);
      });
    });
  }

  #unclobber(p) {
    if (this.s.current !== p) return;
    const prev = PREV.get(p);
    this.s.current = prev && !prev.isClosed() ? prev : this.s.pages().filter((x) => !OWNER.has(x)).pop() || null;
  }

  #agent(id) {
    let a = this.agents.get(id);
    if (!a) { a = { id, cur: null, used: Date.now() }; a.view = this.#view(a); this.agents.set(id, a); }
    return a;
  }

  // What commands.js sees as `s` for one agent: the real session, with current, page(), pages() and
  // newPage() scoped to that agent's tabs. Everything else passes straight through.
  #view(a) {
    const s = this.s, self = this;
    const owns = (p) => OWNER.get(p) === a.id;
    const claim = (p) => { if (p && !OWNER.has(p)) OWNER.set(p, a.id); return p; };
    let ctxProxy = null, ctxFor = null;
    const context = () => {
      const ctx = s.context;
      if (!ctx) return ctx;
      if (ctxFor !== ctx) {
        ctxFor = ctx;
        ctxProxy = new Proxy(ctx, {
          get(t, k) {
            if (k === 'newPage') return async (...x) => { const p = claim(await t.newPage(...x)); self.#unclobber(p); return p; };
            const v = Reflect.get(t, k, t);
            return typeof v === 'function' ? v.bind(t) : v;
          },
        });
      }
      return ctxProxy;
    };
    const own = {
      root: s,
      agent: a.id,
      owns,
      ownerOf: (p) => self.ownerOf(p),
      pages: () => s.pages().filter(owns),
      page: async () => {
        await s.ensure();
        self.#hook();
        if (a.cur && !a.cur.isClosed() && owns(a.cur)) return a.cur;
        const mine = s.pages().filter(owns);
        a.cur = mine.length ? mine[mine.length - 1] : await context().newPage();
        return a.cur;
      },
    };
    return new Proxy(s, {
      get(t, k) {
        if (k === 'current') return a.cur && !a.cur.isClosed() ? a.cur : null;
        if (k === 'context') return context();
        if (Object.hasOwn(own, k)) return own[k];
        const v = Reflect.get(t, k, t);
        return typeof v === 'function' ? v.bind(t) : v;
      },
      set(t, k, v) {
        if (k === 'current') { a.cur = claim(v); return true; }
        return Reflect.set(t, k, v, t);
      },
    });
  }

  // Runs fn(s) for this request in the agent's lane. fn gets the session to hand to commands.
  // Returns fn's result, or { refused } when a global command cannot run (or cannot be waited for).
  schedule(id, cmds, fn) {
    // status is read-only metadata: answer immediately even while handoff or another command is running on this lane.
    if (cmds.length === 1 && cmds[0].cmd === 'status') {
      const existing = id ? this.agents.get(id) : null;
      return Promise.resolve().then(() => fn(existing ? existing.view : this.s));
    }
    if (!this.lanes.has(id)) this.lanes.set(id, { tail: Promise.resolve(), running: 0, cmd: '' });
    const lane = this.lanes.get(id);
    // A live handoff (the default while headless) only shows one of this agent's own tabs to a person: nothing
    // restarts, so the other agents keep working and it never has to wait for a gap between their commands.
    // Only the old window handoff, which restarts Chrome, is global.
    const liveHandoff = (c) => c.cmd === 'handoff' && !c.flags?.window && process.env.SURF_HANDOFF !== 'window' && !this.s.headed;
    const glob = cmds.find((c) => (GLOBAL.has(c.cmd) && !liveHandoff(c)) || String(c.cmd).startsWith('_'));
    const job = lane.tail.then(async () => {
      if (id) this.#agent(id).used = Date.now();
      if (glob) {
        const busy = [...this.lanes].find(([k, l]) => k !== id && l.running);
        if (busy) return { refused: `refused: ${who(busy[0])} is mid-command (${busy[1].cmd}). "${glob.cmd}" changes the browser for every agent, so it only runs when no other agent is busy. Try again in a moment.` };
        if (this.global) return { refused: `refused: ${who(this.global.id)} is running "${this.global.cmd}". Try again when it ends.` };
      }
      // Another agent's global command: wait for it, except a handoff, which waits on a person.
      while (this.global && this.global.id !== id) {
        if (this.global.cmd === 'handoff') return { refused: `refused: ${who(this.global.id)} is running handoff (a person is finishing a step in a visible window). Try again when it ends.` };
        await this.global.done.catch(() => {});
      }
      lane.running++;
      lane.cmd = cmds.map((c) => c.cmd).join(' ');
      let g = null;
      if (glob) { g = { id, cmd: glob.cmd }; g.done = new Promise((r) => (g.end = r)); this.global = g; }
      try {
        if (!id) return await fn(this.s);
        const a = this.#agent(id);
        if (!glob) return await fn(a.view);
        return await this.#asGlobal(a, () => fn(this.s));
      } finally {
        lane.running--;
        if (id && this.agents.has(id)) this.agents.get(id).used = Date.now();
        if (g) { this.global = null; g.end(); }
      }
    });
    lane.tail = job.catch(() => {});
    return job;
  }

  // Global commands run on the whole session, with the caller's tab as the current one. A relaunch
  // (hide, handoff) replaces every page, so tabs are handed back to their agents by URL afterwards.
  async #asGlobal(a, fn) {
    const s = this.s;
    const before = s.pages().map((p) => ({ p, url: p.url(), id: OWNER.get(p) }));
    const curs = [...this.agents.values()].map((x) => ({ x, url: x.cur && !x.cur.isClosed() ? x.cur.url() : null, p: x.cur }));
    const baseCur = s.current;
    if (a.cur && !a.cur.isClosed()) s.current = a.cur;
    try {
      return await fn();
    } finally {
      const now = s.pages();
      const fresh = now.filter((p) => !before.some((b) => b.p === p));
      if (fresh.length) {
        const free = new Set(fresh);
        for (const b of before) {
          if (!b.id || !b.p.isClosed()) continue;
          const m = [...free].find((p) => p.url() === b.url);
          if (!m) continue;
          free.delete(m);
          OWNER.set(m, b.id);
          for (const c of curs) if (c.p === b.p) c.x.cur = m;
        }
      }
      if (s.current && OWNER.get(s.current) === a.id) a.cur = s.current;
      if (OWNER.has(s.current) && baseCur && !baseCur.isClosed()) s.current = baseCur;
      else if (OWNER.has(s.current)) s.current = now.filter((p) => !OWNER.has(p)).pop() || s.current;
    }
  }

  // Any agent lane currently mid-command (excluding optional caller id).
  busy(exceptId = null) {
    for (const [k, l] of this.lanes) if (k !== exceptId && l.running > 0) return true;
    return false;
  }

  // Other agent ids that still have tracked state/tabs or a running command.
  others(exceptId = '') {
    const out = new Set();
    for (const k of this.agents.keys()) if (k && k !== exceptId) out.add(k);
    for (const [k, l] of this.lanes) if (k !== exceptId && l.running > 0) out.add(k || 'no-agent');
    return [...out];
  }

  // Close all tabs belonging to `id` (or unnamed tabs when headless) and drop `id` from active agents.
  // Never closes unnamed tabs in a visible window (those belong to the user). Returns { closed, others }.
  async finish(id = '') {
    const all = this.s.pages();
    let closed = 0;
    if (id) {
      this.agents.delete(id);
      const mine = all.filter((p) => OWNER.get(p) === id);
      const keep = mine.length && mine.length === all.length ? mine.pop() : null;
      if (keep) { OWNER.delete(keep); await keep.goto('about:blank').catch(() => {}); closed++; }
      for (const p of mine) { await p.close({ runBeforeUnload: false }).catch(() => {}); closed++; }
    } else if (!this.s.personActive() && !this.s.headed) {
      const mine = all.filter((p) => !OWNER.has(p));
      const keep = mine.length && mine.length === all.length ? mine.pop() : null;
      if (keep) { await keep.goto('about:blank').catch(() => {}); closed++; }
      for (const p of mine) { await p.close({ runBeforeUnload: false }).catch(() => {}); closed++; }
    }
    const others = this.others(id);
    return { closed, others };
  }

  // Close the tabs of agents idle longer than idleMs. Chrome keeps at least one tab.
  async reap(now = Date.now()) {
    if (this.global) return;
    for (const [id, a] of this.agents) {
      const lane = this.lanes.get(id);
      if (lane?.running || now - a.used < this.idleMs) continue;
      this.agents.delete(id);
      const all = this.s.pages();
      const mine = all.filter((p) => OWNER.get(p) === id);
      // Closing Chrome's last tab would end headless Chrome, so that one is blanked and handed to the no-id caller.
      const keep = mine.length && mine.length === all.length ? mine.pop() : null;
      if (keep) { OWNER.delete(keep); await keep.goto('about:blank').catch(() => {}); }
      for (const p of mine) await p.close({ runBeforeUnload: false }).catch(() => {});
      console.log(`[${new Date().toISOString()}] agent "${id}" idle for ${Math.round((now - a.used) / 1000)}s, closed its tabs`);
    }
  }
}
