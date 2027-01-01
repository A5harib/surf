// Every CLI verb. Each handler gets (session, args, flags) and returns a string
// (printed as-is) or an object (printed as JSON). Throw to report an error.
//
// Core groups load eagerly; optional feature modules and lanes load lazily on first
// invocation of any command they own, while keeping `commands`, `ALIASES`, `NO_BROWSER`
// and `READS` complete synchronously (so spec checks and daemon routing see every verb).
import { registry, hookContext, settled, survive, liveRun } from './commands/shared.js';
import { restoreKept } from './commands/handoff.js';
import * as nav from './commands/nav.js';
import * as reads from './commands/reads.js';
import * as acts from './commands/act.js';
import * as shot from './commands/shot.js';
import * as wait from './commands/wait.js';
import * as handoff from './commands/handoff.js';
import { extCommands } from './extensions.js';

export const commands = registry;
Object.assign(commands, nav.commands, reads.commands, acts.commands, shot.commands, wait.commands, handoff.commands, extCommands);

// Lazy-loaded feature modules and command lanes: [modulePath, exportKey, commandNames].
const LAZY_SPECS = [
  ['./vision.js', 'visionCommands', ['marks', 'clickxy', 'at']],
  ['./fast.js', 'fastCommands', ['fast']],
  ['./net.js', 'netCommands', ['route', 'routes', 'unroute', 'body', 'har', 'request']],
  ['./state.js', 'stateCommands', ['state', 'cookie-set', 'cookie-rm', 'storage-set', 'storage-rm', 'storage-clear']],
  ['./emulate.js', 'emulateCommands', ['device', 'geolocation', 'permissions', 'timezone', 'locale', 'offline', 'media', 'emulate', 'geo']],
  ['./reads.js', 'readCommands', ['get', 'is', 'count']],
  ['./commands/sync.js', 'commands', ['sync']],
  ['./commands/fetch.js', 'commands', ['fetch']],
  ['./commands/auth.js', 'commands', ['auth']],
  ['./commands/login.js', 'commands', ['login']],
  ['./commands/run.js', 'commands', ['run', 'act']],
  ['./commands/gate.js', 'commands', ['gate']],
  ['./commands/doctor.js', 'commands', ['doctor']],
  ['./commands/agents-cmd.js', 'commands', ['agents', 'kill-agent']],
  ['./commands/engine.js', 'commands', ['engine', 'read']],
  ['./commands/vault.js', 'commands', ['vault', 'homescreen']],
];

const loadedMods = new Map();
async function loadLazy(modPath, exportKey) {
  let p = loadedMods.get(modPath);
  if (!p) {
    p = import(modPath).then((mod) => {
      const map = mod[exportKey] || {};
      Object.assign(commands, map);
      return map;
    });
    loadedMods.set(modPath, p);
  }
  return p;
}

for (const [modPath, exportKey, names] of LAZY_SPECS) {
  for (const n of names) {
    if (Object.hasOwn(commands, n)) continue;
    commands[n] = async (s, args, flags) => {
      const map = await loadLazy(modPath, exportKey);
      const fn = map[n];
      if (!fn) throw new Error(`command "${n}" is unavailable in ${modPath}`);
      return fn(s, args, flags);
    };
  }
}

// Reads that can lose their context to a navigation. Actions are not here: repeating a click is not safe.
export const READS = new Set(['snap', 'text', 'html', 'find', 'links', 'eval', 'get', 'is', 'count', 'title', 'url']);
// An eval that does something to the page (click, submit, location change, history) is not repeated.
const EFFECT = /\.\s*(click|submit|requestSubmit|dispatchEvent|reload)\s*\(|\blocation\b|\bhistory\s*\.|\.\s*href\s*=[^=]|\bwindow\.name\s*=|sendBeacon/;

export const ALIASES = {
  extension: 'ext', extensions: 'ext', goto: 'open', navigate: 'open', go: 'open',
  snapshot: 'snap', shot: 'screenshot', ss: 'screenshot', js: 'eval', key: 'press',
  dblclick: 'click', rightclick: 'click', headed: 'show', headless: 'hide',
  logs: 'console', cookie: 'cookies', link: 'links', approve: 'gate',
};
// These must not launch a browser just to answer.
export const NO_BROWSER = new Set(['status', 'stop', 'show', 'hide', 'dialog', 'ext', 'sync', 'auth', 'login', 'gate', 'doctor', 'agents', 'kill-agent', 'engine', 'read', 'vault', 'homescreen']);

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
