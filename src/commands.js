// Every CLI verb. Each handler gets (session, args, flags) and returns a string
// (printed as-is) or an object (printed as JSON). Throw to report an error.
//
// This file is only the dispatcher. Handlers live in src/commands/*.js, one file per group, with shared
// state and helpers in src/commands/shared.js. A new command group is a new file in src/commands/ listed in
// LANES below: it never needs an edit anywhere else in this file.
import { registry, hookContext, settled, survive, liveRun } from './commands/shared.js';
import { restoreKept } from './commands/handoff.js';
import * as nav from './commands/nav.js';
import * as reads from './commands/reads.js';
import * as acts from './commands/act.js';
import * as shot from './commands/shot.js';
import * as wait from './commands/wait.js';
import * as handoff from './commands/handoff.js';

// Sibling modules are optional: a missing or broken one must not stop the daemon booting.
// Defined here, not imported: import() resolves paths against the file it is written in.
const optional = (f) => import(f).catch(() => ({}));
const { visionCommands } = await optional('./vision.js');
import { extCommands } from './extensions.js';
const { fastCommands } = await optional('./fast.js');
// Feature modules, each owns its file and exports one handler map.
const { netCommands } = await optional('./net.js');
const { stateCommands } = await optional('./state.js');
const { emulateCommands } = await optional('./emulate.js');
const { readCommands } = await optional('./reads.js');

// Command group modules that may or may not exist yet. Each one drops a file in src/commands/ and exports:
//   commands   { name: async (s, args, flags) => string | object }   required
//   aliases    { alias: name }                                         optional
//   noBrowser  [name, ...]   answered without launching a browser      optional
//   reads      [name, ...]   safe to re-run when the page navigates     optional
const LANES = ['sync', 'fetch', 'auth', 'login', 'run', 'gate', 'doctor', 'agents-cmd'];
const lanes = await Promise.all(LANES.map((n) => optional(`./commands/${n}.js`)));

// Core groups first, then the feature modules, then the lanes: a later map wins on a name clash.
export const commands = registry;
Object.assign(commands, nav.commands, reads.commands, acts.commands, shot.commands, wait.commands, handoff.commands);
// Vision (marks, clickxy, at) and fast mode (fast) live in their own modules.
Object.assign(commands, visionCommands, fastCommands, netCommands, stateCommands, emulateCommands, readCommands, extCommands);
for (const m of lanes) Object.assign(commands, m.commands);

// Reads that can lose their context to a navigation. Actions are not here: repeating a click is not safe.
export const READS = new Set(['snap', 'text', 'html', 'find', 'links', 'eval', 'get', 'is', 'count', 'title', 'url']);
// An eval that does something to the page (click, submit, location change, history) is not repeated.
const EFFECT = /\.\s*(click|submit|requestSubmit|dispatchEvent|reload)\s*\(|\blocation\b|\bhistory\s*\.|\.\s*href\s*=[^=]|\bwindow\.name\s*=|sendBeacon/;

export const ALIASES = { extension: 'ext', extensions: 'ext', goto: 'open', navigate: 'open', go: 'open', snapshot: 'snap', shot: 'screenshot', ss: 'screenshot', js: 'eval', key: 'press', dblclick: 'click', rightclick: 'click', headed: 'show', headless: 'hide', logs: 'console', cookie: 'cookies', link: 'links' };
// These must not launch a browser just to answer.
export const NO_BROWSER = new Set(['status', 'stop', 'show', 'hide', 'dialog', 'ext']);

for (const m of lanes) {
  Object.assign(ALIASES, m.aliases);
  for (const n of m.noBrowser || []) NO_BROWSER.add(n);
  for (const n of m.reads || []) READS.add(n);
}

export async function run(s, { cmd, args, flags }) {
  const name = ALIASES[cmd] || cmd;
  if (cmd === 'dblclick') flags.double = true;
  if (cmd === 'rightclick') flags.button = 'right';
  const fn = Object.hasOwn(commands, name) ? commands[name] : null;
  if (!fn) throw new Error(`unknown command "${cmd}". Run "surf help".`);
  if (!NO_BROWSER.has(name)) { await s.ensure(); hookContext(s); await restoreKept(s); if (!(name === 'wait' && /^\d+$/.test(args[0] || '') && !['gone', 'idle', 'text', 'url', 'load', 'fn'].some((k) => flags[k]))) await settled(s); }
  const handles = [];
  try {
    const go = () => fn(s, args, flags);
    const what = name === 'eval' ? 'eval' : name;
    return await liveRun.run(handles, READS.has(name) ? () => survive(s, what, go, !(name === 'eval' && EFFECT.test(args.join(' ')))) : go);
  } finally {
    for (const h of handles) h.dispose().catch(() => {});
  }
}
