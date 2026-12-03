// surf gate / surf approve: two-level chat approval gate commands.
//   surf gate request <cmd> [target] [--level confirm|human] [--note "..."] [--ttl s]
//   surf gate list
//   surf gate approve <id> [--token <tok>] [--secret-file <path>]
//   surf approve <id> [--token <tok>] [--secret-file <path>]
//   surf gate reject <id> [--reason "..."]
//   surf gate set-pin --secret-file <path>
//
// "gate" is in noBrowser so list, approve, reject and set-pin never launch Chrome;
// request/preview starts the browser only when capturing a live preview card.
import { HOME } from '../paths.js';
import { hookContext } from './shared.js';
import {
  DEFAULT_TTL_MS,
  createGate,
  approveGate,
  rejectGate,
  listGates,
  consumeApproval,
  setApprovalPin,
  formatGateSummary,
} from '../approve.js';

const VALUE_KEYS = ['level', 'note', 'token', 'reason', 'ttl', 'secret-file'];
const KNOWN_SUBS = new Set(['request', 'preview', 'list', 'approve', 'reject', 'set-pin', 'consume']);

const USAGE = [
  'usage:',
  '  surf gate request <cmd> [target] [--level confirm|human] [--note "..."] [--ttl s]',
  '  surf gate list',
  '  surf gate approve <id> [--token <tok>] [--secret-file <path>]',
  '  surf gate reject <id> [--reason "..."]',
  '  surf gate set-pin --secret-file <path>',
].join('\n');

// Support older clients that do not yet recognize a value flag and send flag=true + trailing arg.
function takeValues(args, flags, min = 0) {
  const want = Object.keys(flags).filter((k) => VALUE_KEYS.includes(k) && flags[k] === true);
  if (want.length && want.length > args.length - min) {
    throw new Error(`--${want[want.length - 1]} needs a value, for example --${want[want.length - 1]}=VALUE`);
  }
  const pos = args.slice(0, args.length - want.length);
  const extra = args.slice(args.length - want.length);
  const f = { ...flags };
  want.forEach((k, i) => { f[k] = extra[i]; });
  return { pos, f };
}

function formatList(items) {
  if (!items.length) return 'no pending approvals';
  const now = Date.now();
  return items.map((g) => {
    const left = Math.max(0, Math.round((g.expiresAt - now) / 1000));
    const act = `${g.cmd}${g.target ? ` ${g.target}` : ''}`;
    const note = g.note ? `  "${g.note}"` : '';
    const extra = g.status === 'rejected' && g.rejectReason ? ` (${g.rejectReason})` : '';
    return `${g.id}  [${g.level}]  ${g.status}${extra}  ${act}  (${left}s left)${note}`;
  }).join('\n');
}

export const commands = {
  async gate(s, args, flags = {}) {
    const home = HOME;
    const rawSub = args[0];

    // Handle `surf approve <id> [--token <tok>] [--secret-file <path>]` (alias -> gate)
    // where <id> arrives as args[0] rather than args[1].
    if (rawSub && !KNOWN_SUBS.has(rawSub) && (rawSub.startsWith('gate_') || flags.token !== undefined || flags['secret-file'] !== undefined)) {
      const { pos, f } = takeValues(args, flags, 1);
      const id = pos[0];
      const res = await approveGate({
        home,
        id,
        token: typeof f.token === 'string' ? f.token : undefined,
        secretFile: typeof f['secret-file'] === 'string' ? f['secret-file'] : undefined,
      });
      if (f.json) return res;
      return `approved ${res.id} (${res.level}): ${res.action.cmd}${res.action.target ? ` ${res.action.target}` : ''}`;
    }

    const sub = rawSub || 'list';
    const rest = args.slice(1);

    if (sub === 'list') {
      const items = listGates(home);
      if (flags.json) return items;
      return formatList(items);
    }

    if (sub === 'request' || sub === 'preview') {
      const { pos, f } = takeValues(rest, flags, 1);
      const [cmd, target = ''] = pos;
      if (!cmd) throw new Error(`missing <cmd>.\n${USAGE}`);
      const level = typeof f.level === 'string' ? f.level : 'confirm';
      const note = typeof f.note === 'string' ? f.note : '';
      let ttlMs = DEFAULT_TTL_MS;
      if (f.ttl !== undefined && f.ttl !== true && f.ttl !== '') {
        const secs = Number(f.ttl);
        if (!Number.isFinite(secs) || secs <= 0) throw new Error('--ttl must be a positive number of seconds');
        ttlMs = Math.round(secs * 1000);
      }

      // Only start Chrome when request/preview needs the live tab for the visual preview card.
      await s.ensure();
      hookContext(s);
      if (s.agent) await s.page();

      const gate = await createGate(s, { level, cmd, target, note, home, ttlMs });
      if (f.json) return gate;
      return formatGateSummary(gate);
    }

    if (sub === 'approve') {
      const { pos, f } = takeValues(rest, flags, 1);
      const id = pos[0];
      if (!id) throw new Error('usage: surf gate approve <id> [--token <tok>] [--secret-file <path>]');
      const res = await approveGate({
        home,
        id,
        token: typeof f.token === 'string' ? f.token : undefined,
        secretFile: typeof f['secret-file'] === 'string' ? f['secret-file'] : undefined,
      });
      if (f.json) return res;
      return `approved ${res.id} (${res.level}): ${res.action.cmd}${res.action.target ? ` ${res.action.target}` : ''}`;
    }

    if (sub === 'reject') {
      const { pos, f } = takeValues(rest, flags, 1);
      const id = pos[0];
      if (!id) throw new Error('usage: surf gate reject <id> [--reason "..."]');
      const reason = typeof f.reason === 'string' ? f.reason : pos.slice(1).join(' ');
      const res = await rejectGate({ home, id, reason });
      if (f.json) return res;
      return `rejected ${res.id}${res.reason ? ` (${res.reason})` : ''}`;
    }

    if (sub === 'set-pin') {
      const { pos, f } = takeValues(rest, flags, 0);
      const secretFile = typeof f['secret-file'] === 'string' ? f['secret-file'] : pos[0];
      if (!secretFile) throw new Error('usage: surf gate set-pin --secret-file <path>');
      const res = setApprovalPin({ home, secretFile });
      if (f.json) return res;
      return `approval PIN saved (scrypt hash) in ${res.profileConfig}`;
    }

    if (sub === 'consume') {
      const { pos, f } = takeValues(rest, flags, 1);
      const [id, cmd, target] = pos;
      if (!id) throw new Error('usage: surf gate consume <id> [cmd] [target]');
      const res = consumeApproval({ home, id, cmd, target });
      if (f.json) return res;
      return `consumed ${res.id} (${res.level}): ${res.cmd}${res.target ? ` ${res.target}` : ''}`;
    }

    throw new Error(`unknown gate subcommand "${sub}".\n${USAGE}`);
  },
};

export const aliases = { approve: 'gate' };
export const noBrowser = ['gate'];
