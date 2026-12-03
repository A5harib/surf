// Agent introspection and control: surf agents, surf kill-agent <id>.
import { HOME } from '../paths.js';

const optional = (f) => import(f).catch(() => ({}));
const ledgerMod = await optional('../ledger.js');

export const noBrowser = ['agents', 'kill-agent'];

function fmtDur(ms) {
  if (!(ms > 0)) return '0s';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const s = ms / 1000;
  if (s < 60) return `${s.toFixed(1)}s`;
  const m = Math.floor(s / 60);
  return `${m}m${Math.round(s % 60)}s`;
}

function fmtCooldowns(summary) {
  if (!summary) return [];
  if (typeof summary === 'string') return summary.trim() ? summary.trim().split('\n') : [];
  const items = Array.isArray(summary) ? summary : Array.isArray(summary.cooldowns) ? summary.cooldowns : null;
  if (items) {
    return items.map((item) => {
      if (typeof item === 'string') return item;
      const dom = item.domain || item.host || 'unknown';
      const rem = item.leftMs ?? item.remainingMs ?? (item.until ? Math.max(0, item.until - Date.now()) : null);
      const kind = item.kind ? `  ${item.kind}` : '';
      const by = item.agent ? `  by ${item.agent}` : '';
      const reason = item.reason ? ` (${item.reason})` : '';
      return `  ${dom}${rem != null ? `  ${fmtDur(rem)} left` : ''}${kind}${by}${reason}`;
    });
  }
  if (typeof summary === 'object') {
    const entries = Object.entries(summary);
    if (!entries.length) return [];
    return entries.map(([k, v]) => `  ${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`);
  }
  return [];
}

export const commands = {
  // surf agents: list active agents, running commands, tab counts and domain cooldowns.
  async agents(s) {
    const root = s.root || s;
    const mgr = root._agents;
    const list = mgr ? mgr.list() : [];
    const lines = [];
    if (!list.length) {
      lines.push('no active agents');
    } else {
      for (const a of list) {
        const label = a.id || '(default)';
        const state = a.running
          ? `running (${a.cmd || 'cmd'}, ${fmtDur(a.runningMs)})`
          : a.lastUsed ? `idle (${fmtDur(Date.now() - a.lastUsed)} ago)` : 'idle';
        const tabs = `${a.tabCount} tab${a.tabCount === 1 ? '' : 's'}`;
        const urlSample = a.urls?.length ? `  ${a.urls[0]}` : '';
        lines.push(`${label}  ${state}  ${tabs}${urlSample}`);
      }
    }

    try {
      const cd = await ledgerMod.ledgerSummary?.({ home: HOME });
      const cdLines = fmtCooldowns(cd);
      if (cdLines.length) {
        lines.push('');
        lines.push('domain cooldowns:');
        lines.push(...cdLines);
      }
    } catch {}

    return lines.join('\n');
  },

  // surf kill-agent <id>: abort a stuck agent command and close its tabs.
  async 'kill-agent'(s, [id]) {
    if (!id) throw new Error('usage: surf kill-agent <id>');
    const root = s.root || s;
    const mgr = root._agents;
    if (!mgr) throw new Error('agent manager is not available');
    const r = await mgr.killAgent(id);
    const what = r.wasRunning ? ` (aborted ${r.cmd || 'running command'})` : '';
    return `killed agent "${r.id}"${what}, closed ${r.closed} tab${r.closed === 1 ? '' : 's'}`;
  },
};
