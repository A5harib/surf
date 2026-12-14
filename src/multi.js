// Several agents on one profile. Each agent id (--agent / SURF_AGENT) gets its own tabs and its own
// current tab, so two agents never switch each other's page. Requests from one agent run in order;
// different agents run side by side on separate pages. Commands that change the browser for everyone
// (show, hide, handoff --window, stop, fast) run alone and are refused while another agent is mid-command.
// A plain handoff is live (src/liveview.js): it touches only the agent's own tab and runs like any command.
// Callers with no id share one lane, exactly the old one-at-a-time behaviour.
import fs from 'node:fs';
import path from 'node:path';
import { HOME } from './paths.js';
import { emit } from './events.js';

export const AGENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/;
export const GLOBAL = new Set(['show', 'headed', 'hide', 'headless', 'handoff', 'stop', 'fast', 'ext']);

const OWNER = new WeakMap(); // page -> agent id. Pages with no entry belong to callers without an id.
const PREV = new WeakMap();  // new page -> what the no-id caller's current tab was just before it appeared

const who = (id) => (id ? `agent "${id}"` : 'a caller without an agent id');
const isPersistableUrl = (u) => typeof u === 'string' && /^(https?|file|ftp):/i.test(u);
const race = (p, ms) => {
  let t;
  return Promise.race([Promise.resolve(p).catch(() => undefined), new Promise((r) => { t = setTimeout(r, ms); })]).finally(() => clearTimeout(t));
};
const readJSON = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };

export class Agents {
  constructor(session, { idleMs = 5 * 60000, home = HOME } = {}) {
    this.s = session;
    this.idleMs = idleMs;
    this.home = home;
    this.tabsFile = path.join(this.home, 'agent-tabs.json');
    this.agents = new Map(); // id -> { id, cur, used, view }
    this.lanes = new Map();  // id ('' for no id) -> { tail, running, cmd, startedAt, lastUsed, current }
    this.global = null;      // { id, cmd, done, end } while a global command runs
    this.hooked = new WeakSet();
    this.trackedPages = new WeakSet();
    this._saveTimer = null;

    // Load persisted { url -> agentId } map from a previous daemon run (restored on first page list).
    const saved = readJSON(this.tabsFile);
    this._savedTabs = saved && typeof saved === 'object' && !Array.isArray(saved) && Object.keys(saved).length
      ? { ...saved }
      : null;

    // The no-id caller owns every page no agent claimed. With no agents that is every page, as before.
    session.owns = (p) => !OWNER.has(p);
    session.ownerOf = (p) => this.ownerOf(p);
    this._rawPages = session.pages.bind(session);
    session.pages = () => {
      this.#restoreTabs();
      return this._rawPages();
    };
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

  #trackPage(p) {
    if (!p || this.trackedPages.has(p)) return;
    this.trackedPages.add(p);
    p.on('framenavigated', (f) => {
      try { if (f === p.mainFrame() && OWNER.has(p)) this.#scheduleSave(); } catch {}
    });
    p.once('close', () => {
      this.#scheduleSave();
    });
  }

  #restoreTabs() {
    if (!this._savedTabs || !this.s.context) return;
    const pages = this._rawPages();
    if (!pages.length) return;
    let hasRealPage = false;
    let matched = false;
    for (const p of pages) {
      if (p.isClosed()) continue;
      let u = '';
      try { u = p.url(); } catch {}
      if (isPersistableUrl(u)) hasRealPage = true;
      if (OWNER.has(p)) continue;
      const agentId = this._savedTabs[u];
      if (agentId && AGENT_RE.test(agentId)) {
        OWNER.set(p, agentId);
        const a = this.#agent(agentId);
        if (!a.cur || a.cur.isClosed()) a.cur = p;
        this.#trackPage(p);
        delete this._savedTabs[u];
        matched = true;
      }
    }
    if (hasRealPage && !this.s.launching) {
      this._savedTabs = null;
      if (matched) this.#scheduleSave();
    }
  }

  #scheduleSave() {
    clearTimeout(this._saveTimer);
    this._saveTimer = setTimeout(() => this.#saveTabs(), 200);
    this._saveTimer.unref();
  }

  #saveTabs() {
    clearTimeout(this._saveTimer);
    this._saveTimer = null;
    if (this._savedTabs) {
      this.#restoreTabs();
      if (this._savedTabs) return; // wait until initial restore completes before overwriting
    }
    if (!this.s.context) return;
    const map = {};
    for (const p of this._rawPages()) {
      if (p.isClosed()) continue;
      const id = OWNER.get(p);
      if (!id) continue;
      let u = '';
      try { u = p.url(); } catch {}
      if (isPersistableUrl(u)) map[u] = id;
    }
    try {
      fs.mkdirSync(this.home, { recursive: true });
      fs.writeFileSync(this.tabsFile, JSON.stringify(map, null, 2));
    } catch {}
  }

  flushTabs() {
    this.#saveTabs();
  }

  // New tabs: a popup belongs to whoever owns the page that opened it. Session and commands.js both make
  // every new tab the no-id caller's current; for an agent's popup we put that back.
  #hook() {
    const ctx = this.s.context;
    if (!ctx || this.hooked.has(ctx)) return;
    this.hooked.add(ctx);
    this.#restoreTabs();
    ctx.prependListener('page', (p) => {
      PREV.set(p, this.s.current);
      let opener = null;
      try { opener = p._opener || null; } catch {}
      const id = opener && OWNER.get(opener);
      if (!id) return;
      OWNER.set(p, id);
      this.#trackPage(p);
      this.#scheduleSave();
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
    this.s.current = prev && !prev.isClosed() ? prev : this._rawPages().filter((x) => !OWNER.has(x)).pop() || null;
  }

  #agent(id) {
    let a = this.agents.get(id);
    if (!a) { a = { id, cur: null, used: Date.now() }; a.view = this.#view(a); this.agents.set(id, a); }
    return a;
  }

  #lane(id) {
    let lane = this.lanes.get(id);
    if (!lane) {
      lane = { tail: Promise.resolve(), running: 0, cmd: '', startedAt: 0, lastUsed: 0, current: null };
      this.lanes.set(id, lane);
    }
    return lane;
  }

  // What commands.js sees as `s` for one agent: the real session, with current, page(), pages() and
  // newPage() scoped to that agent's tabs. Everything else passes straight through.
  #view(a) {
    const s = this.s, self = this;
    const owns = (p) => OWNER.get(p) === a.id;
    const claim = (p) => {
      if (p && !OWNER.has(p)) {
        OWNER.set(p, a.id);
        self.#trackPage(p);
        self.#scheduleSave();
      }
      return p;
    };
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
        if (a.cur && !a.cur.isClosed() && owns(a.cur)) { await s.lifecycle?.wake(a.cur); return a.cur; }
        const mine = s.pages().filter(owns);
        a.cur = mine.length ? mine[mine.length - 1] : await context().newPage();
        await s.lifecycle?.wake(a.cur);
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

  #makeRunCtx(id, cmd) {
    const controller = new AbortController();
    let rejectAbort;
    const abortPromise = new Promise((_, rej) => { rejectAbort = rej; });
    abortPromise.catch(() => {}); // avoid unhandled rejection if never awaited
    const ctx = {
      id,
      cmd,
      startedAt: Date.now(),
      aborted: false,
      released: false,
      signal: controller.signal,
      abortPromise,
      cancel(reason = `agent "${id || 'default'}" was killed`) {
        if (ctx.aborted) return;
        ctx.aborted = true;
        const err = Object.assign(new Error(reason), { code: 'SURF_AGENT_KILLED' });
        controller.abort(err);
        rejectAbort(err);
      },
      release: () => {},
    };
    return ctx;
  }

  // Runs fn(s, runCtx) for this request in the agent's lane. fn gets the session to hand to commands.
  // Returns fn's result, or { refused } when a global command cannot run (or cannot be waited for).
  schedule(id, cmds, fn) {
    this.#restoreTabs();

    // Read-only introspection, kill-agent, and live handoff url/cancel must answer immediately even while a command or handoff is running.
    const handoffControl = cmds.length === 1 && cmds[0].cmd === 'handoff'
      && cmds[0].args?.length === 1 && ['url', 'status', 'cancel', 'stop'].includes(cmds[0].args[0]);
    if (cmds.length === 1 && (cmds[0].cmd === 'status' || cmds[0].cmd === 'agents' || cmds[0].cmd === 'kill-agent' || handoffControl)) {
      const existing = id ? this.agents.get(id) : null;
      const runCtx = this.#makeRunCtx(id, cmds[0].cmd);
      return Promise.resolve().then(() => fn(existing ? existing.view : this.s, runCtx));
    }

    // stop --force immediately tears down even if another lane thinks it is running.
    if (cmds.some((c) => c.cmd === 'stop' && c.flags?.force)) {
      for (const l of this.lanes.values()) {
        if (l.current) {
          l.current.cancel('daemon force-stopped');
          l.current.release();
        }
        l.running = 0;
        l.cmd = '';
        l.startedAt = 0;
        l.current = null;
        l.gen = (l.gen || 0) + 1;
        l.tail = Promise.resolve();
      }
      if (this.global) { const g = this.global; this.global = null; g.end(); }
      const runCtx = this.#makeRunCtx(id, 'stop');
      return Promise.resolve().then(() => fn(this.s, runCtx));
    }

    const lane = this.#lane(id);
    const myGen = lane.gen || 0;
    // A live handoff (the default while headless) only shows one of this agent's own tabs to a person: nothing
    // restarts, so the other agents keep working and it never has to wait for a gap between their commands.
    // Only the old window handoff, which restarts Chrome, is global.
    const liveHandoff = (c) => c.cmd === 'handoff' && (
      c.args?.[0] === 'start'
      || (c.args?.length === 1 && ['wait', 'url', 'status', 'cancel', 'stop'].includes(c.args[0]))
      || !!c.flags?.['no-wait']
      || (!!c.flags?.['url-only'] && !c.flags?.window)
      || (!c.flags?.window && process.env.SURF_HANDOFF !== 'window' && !this.s.headed)
    );
    const glob = cmds.find((c) => (GLOBAL.has(c.cmd) && !liveHandoff(c)) || String(c.cmd).startsWith('_'));
    const job = lane.tail.then(async () => {
      if ((lane.gen || 0) !== myGen) return { refused: `refused: agent "${id || 'default'}" was killed` };
      if (id) this.#agent(id).used = Date.now();
      if (glob) {
        const busy = [...this.lanes].find(([k, l]) => k !== id && l.running > 0);
        if (busy) return { refused: `refused: ${who(busy[0])} is mid-command (${busy[1].cmd}). "${glob.cmd}" changes the browser for every agent, so it only runs when no other agent is busy. Try again in a moment.` };
        if (this.global) return { refused: `refused: ${who(this.global.id)} is running "${this.global.cmd}". Try again when it ends.` };
      }
      // Another agent's global command: wait for it, except a handoff, which waits on a person.
      while (this.global && this.global.id !== id) {
        if (this.global.cmd === 'handoff') return { refused: `refused: ${who(this.global.id)} is running handoff (a person is finishing a step in a visible window). Try again when it ends.` };
        await this.global.done.catch(() => {});
      }

      const cmdLabel = cmds.map((c) => c.cmd).join(' ');
      const runCtx = this.#makeRunCtx(id, cmdLabel);
      lane.running++;
      lane.cmd = cmdLabel;
      lane.startedAt = runCtx.startedAt;
      lane.lastUsed = runCtx.startedAt;
      lane.current = runCtx;

      let g = null;
      if (glob) { g = { id, cmd: glob.cmd }; g.done = new Promise((r) => (g.end = r)); this.global = g; }

      const release = () => {
        if (runCtx.released) return;
        runCtx.released = true;
        lane.running = Math.max(0, lane.running - 1);
        if (lane.current === runCtx) {
          lane.current = null;
          lane.cmd = '';
          lane.startedAt = 0;
        }
        lane.lastUsed = Date.now();
        if (id && this.agents.has(id)) this.agents.get(id).used = Date.now();
        if (g && this.global === g) { this.global = null; g.end(); }
      };
      runCtx.release = release;

      try {
        if (!id) return await fn(this.s, runCtx);
        const a = this.#agent(id);
        if (!glob) return await fn(a.view, runCtx);
        return await this.#asGlobal(a, () => fn(this.s, runCtx));
      } finally {
        release();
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
          this.#trackPage(m);
          for (const c of curs) if (c.p === b.p) c.x.cur = m;
        }
        this.#scheduleSave();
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

  // Detailed state for every tracked or currently running agent.
  list() {
    this.#restoreTabs();
    const all = this.s.pages();
    const ids = new Set();
    for (const k of this.agents.keys()) ids.add(k);
    for (const [k, l] of this.lanes) {
      if (k || l.running > 0) ids.add(k);
    }
    const unnamedTabs = all.filter((p) => !OWNER.has(p));
    if (unnamedTabs.length) ids.add('');

    const now = Date.now();
    const out = [];
    for (const id of ids) {
      const a = this.agents.get(id);
      const lane = this.lanes.get(id);
      const tabs = all.filter((p) => (id ? OWNER.get(p) === id : !OWNER.has(p)));
      const running = Boolean(lane && lane.running > 0);
      if (!id && !running && !tabs.length) continue;
      if (id && !a && !running && !tabs.length) continue;
      const urls = tabs.map((p) => { try { return p.url(); } catch { return ''; } }).filter(Boolean);
      out.push({
        id,
        running,
        cmd: running ? (lane.cmd || '') : '',
        runningMs: running && lane.startedAt ? Math.max(0, now - lane.startedAt) : 0,
        tabCount: tabs.length,
        urls,
        lastUsed: a?.used || lane?.lastUsed || 0,
      });
    }
    out.sort((x, y) => {
      if (x.running !== y.running) return x.running ? -1 : 1;
      if (!x.id && y.id) return 1;
      if (x.id && !y.id) return -1;
      return x.id.localeCompare(y.id);
    });
    return out;
  }

  // Abort a running or stuck agent, release its lane, close its tabs, and emit agent-killed.
  async killAgent(id) {
    const key = id === '(default)' || id === 'default' ? '' : id;
    const lane = this.lanes.get(key) || (key !== id ? this.lanes.get(id) : null);
    const actualId = this.agents.has(id) || this.lanes.has(id) ? id : key;
    const activeLane = this.lanes.get(actualId);
    const hasAgent = this.agents.has(actualId);
    const all = this.s.pages();
    const mine = all.filter((p) => (actualId ? OWNER.get(p) === actualId : !OWNER.has(p)));

    if (!hasAgent && !(activeLane && activeLane.running > 0) && !mine.length) {
      throw new Error(`no active agent "${id}"`);
    }

    let wasCmd = '';
    if (activeLane) {
      wasCmd = activeLane.running > 0 ? (activeLane.cmd || 'running') : '';
      if (activeLane.current) {
        activeLane.current.cancel(`agent "${actualId || 'default'}" was killed`);
        activeLane.current.release();
      }
      activeLane.running = 0;
      activeLane.cmd = '';
      activeLane.startedAt = 0;
      activeLane.current = null;
      activeLane.gen = (activeLane.gen || 0) + 1;
      activeLane.tail = Promise.resolve();
    }
    if (this.global && this.global.id === actualId) {
      const g = this.global;
      this.global = null;
      g.end();
    }

    if (actualId) this.agents.delete(actualId);

    // If any of the agent's tabs is stuck in JS, interrupt V8 before closing so close does not hang.
    if (wasCmd && this.s.context) {
      await Promise.all(mine.map((p) => race((async () => {
        if (p.isClosed()) return;
        const cdp = await this.s.context.newCDPSession(p);
        try { await cdp.send('Runtime.terminateExecution'); }
        finally { await cdp.detach().catch(() => {}); }
      })(), 1000)));
    }

    let closed = 0;
    const freshAll = this.s.pages();
    const toClose = freshAll.filter((p) => (actualId ? OWNER.get(p) === actualId : !OWNER.has(p)));
    const keep = toClose.length && toClose.length === freshAll.length ? toClose.pop() : null;
    if (keep) {
      OWNER.delete(keep);
      await race(keep.goto('about:blank'), 1500);
      closed++;
    }
    for (const p of toClose) {
      OWNER.delete(p);
      await race(p.close({ runBeforeUnload: false }), 1500);
      closed++;
    }
    closed += this.s.lifecycle?.clearAgent(actualId) || 0;

    this.#saveTabs();
    emit('agent-killed', { agent: actualId, closed, cmd: wasCmd });
    return { id: actualId || '(default)', closed, wasRunning: Boolean(wasCmd), cmd: wasCmd };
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
      closed += this.s.lifecycle?.clearAgent(id) || 0;
    } else if (!this.s.personActive() && !this.s.headed) {
      const mine = all.filter((p) => !OWNER.has(p));
      const keep = mine.length && mine.length === all.length ? mine.pop() : null;
      if (keep) { await keep.goto('about:blank').catch(() => {}); closed++; }
      for (const p of mine) { await p.close({ runBeforeUnload: false }).catch(() => {}); closed++; }
      closed += this.s.lifecycle?.clearAgent('') || 0;
    }
    this.#saveTabs();
    const others = this.others(id);
    return { closed, others };
  }

  // Close the tabs of agents idle longer than idleMs. Chrome keeps at least one tab.
  async reap(now = Date.now()) {
    if (this.global) return;
    let reaped = false;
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
      this.s.lifecycle?.clearAgent(id);
      reaped = true;
      console.log(`[${new Date().toISOString()}] agent "${id}" idle for ${Math.round((now - a.used) / 1000)}s, closed its tabs`);
    }
    if (reaped) this.#saveTabs();
  }
}
