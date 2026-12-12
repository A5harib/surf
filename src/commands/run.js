// surf run <file.surf> [--var k=v] [k=v ...] [--dry-run] [--continue]
//
// Runs a .surf script (src/script.js) step by step through the same handlers the CLI uses, with the same settle
// between steps. "expect" lines check the page and stop the run at the first drift, naming the line. Every step is
// checked against the profile's policy on its own, so a script cannot do what its commands could not.
//
// The daemon reads the file, so a relative path resolves against the daemon's folder: pass an absolute path when
// in doubt. Give long scripts a bigger budget with --timeout <ms> (the whole run counts as one command).
import fs from 'node:fs';
import path from 'node:path';
import { registry, settled, survive, sleep, clip, oneLine } from './shared.js';
import { parseScript, collectVars, urlMatches, normText } from '../script.js';
import { hasOnPage } from '../reads.js';
import { loadSpec, ALIASES } from '../spec.js';
import { HOME } from '../paths.js';
import { splitBatch } from '../client.js';

const policy = await import('../policy.js').catch(() => ({}));

const SPEC = loadSpec();
const LOCAL = new Set(SPEC.commands.filter((c) => c.local).flatMap((c) => [c.name, ...c.aliases]));
const SURVIVES = new Set(SPEC.commands.filter((c) => c.survivesNav).map((c) => c.name));
// Not inside a script: nesting, and commands that end the session or the browser under it.
const BLOCKED = new Set(['run', 'act', 'batch', 'stop', 'done', 'kill-agent']);
const USAGE = 'usage: surf run <file.surf> [--var name=value] [name=value ...] [--dry-run] [--continue]';

export async function runScript(s, args, f) {
  const [file, ...rest] = args;
  if (!file) throw new Error(USAGE);
  const vars = collectVars(f.var, rest);
  const abs = path.resolve(file);
  let text;
  try { text = fs.readFileSync(abs, 'utf8'); } catch (e) {
    throw new Error(`cannot read script ${abs}: ${e.code || e.message}.${path.isAbsolute(file) ? '' : ' The daemon resolved a relative path; pass an absolute one.'}`);
  }
  const { steps, errors } = parseScript(text, vars);
  for (const st of steps) {
    if (!st.cmd) continue;
    const name = ALIASES[st.cmd] || st.cmd;
    if (BLOCKED.has(name)) errors.push(`line ${st.line}: "${st.cmd}" is not allowed inside a script`);
    else if (LOCAL.has(st.cmd) || LOCAL.has(name)) errors.push(`line ${st.line}: "${st.cmd}" runs in the client, not in a script`);
    else if (!Object.hasOwn(registry, name)) errors.push(`line ${st.line}: unknown command "${st.cmd}". Run "surf help".`);
  }
  const base = path.basename(abs);
  // An error reaches the agent as one line, so every problem goes on it.
  if (errors.length) throw new Error(`${base}: ${errors.length} problem${errors.length === 1 ? '' : 's'}, nothing ran: ${errors.join('; ')}`);
  if (!steps.length) throw new Error(`${base} has no steps (only comments or blank lines)`);
  if (f['dry-run']) return [`${base}: ${steps.length} steps, dry run (nothing ran)`, ...steps.map((st) => `  ${String(st.line).padStart(3)}  ${st.src}`)].join('\n');

  const log = [], fails = [];
  let failed = 0, lastOut = '';
  const t0 = Date.now();
  for (const st of steps) {
    const t = Date.now();
    try {
      await settled(s);
      const out = st.expect ? await expect(s, st) : await step(s, st);
      lastOut = typeof out === 'string' ? out : JSON.stringify(out);
      log.push(`ok   ${String(st.line).padStart(3)}  ${clip(st.src, 80)}${summary(lastOut)}  (${Date.now() - t}ms)`);
    } catch (e) {
      failed++;
      log.push(`FAIL ${String(st.line).padStart(3)}  ${clip(st.src, 80)}: ${oneLine(e)}`);
      fails.push(`line ${st.line} (${clip(st.src, 60)}): ${oneLine(e)}`);
      if (!f.continue) {
        const before = steps.indexOf(st);
        throw new Error(`${base} line ${st.line} failed: ${oneLine(e)}. Stopped there, ${before} of ${steps.length} steps passed before it; --continue runs the rest anyway.`);
      }
    }
  }
  const head = `${base}: ${steps.length - failed}/${steps.length} steps passed in ${Date.now() - t0}ms`;
  if (failed) throw new Error(`${head}, ${failed} failed: ${fails.join('; ')}`);
  // The last step's full output is usually the point of the script (a snap, a text, an eval).
  const tail = lastOut && lastOut.includes('\n') ? `\n--- output of the last step ---\n${lastOut}` : '';
  return `${log.join('\n')}\n${head}${tail}`;
}

// One command line, as the dispatcher would run it (aliases, policy, reads that survive a navigation).
async function step(s, st) {
  const name = ALIASES[st.cmd] || st.cmd;
  const flags = { ...st.flags };
  if (st.cmd === 'dblclick') flags.double = true;
  if (st.cmd === 'rightclick') flags.button = 'right';
  if (policy.checkPolicy) {
    const pol = await policy.checkPolicy({ home: HOME, agent: s.agent || '', cmd: st.cmd, args: st.args, flags, capToken: s.capToken, currentUrl: undefined });
    if (pol && pol.allowed === false) throw new Error(pol.reason || `"${st.cmd}" blocked by policy`);
    if (pol && pol.requireGate) throw new Error(`policy wants a confirmation before "${st.cmd}" (${pol.requireGate.rule}), which a script cannot give. Run that step yourself.`);
  }
  const fn = registry[name];
  const go = () => fn(s, [...st.args], flags);
  return SURVIVES.has(name) && name !== 'eval' ? survive(s, name, go) : go();
}

// expect ...: poll until it holds, up to --timeout ms (default 3000), then fail with what the page shows instead.
async function expect(s, st) {
  const to = st.flags.timeout ? Number(st.flags.timeout) : 3000;
  const end = Date.now() + to;
  let last = '';
  for (;;) {
    const page = await s.page();
    let ok = false;
    try {
      switch (st.expect) {
        case 'text': ok = await page.evaluate((needle) => String(document.body?.innerText || '').replace(/\s+/g, ' ').toLowerCase().includes(needle), normText(st.value)); last = 'the text is not on the page'; break;
        case 'has': ok = await hasOnPage(page, st.value, st.flags); last = 'not on the page'; break;
        case 'not': ok = !(await hasOnPage(page, st.value, st.flags)); last = 'it is still on the page'; break;
        case 'url': ok = urlMatches(page.url(), st.value); last = `url is ${page.url()}`; break;
        case 'title': { const t = await page.title(); ok = normText(t).includes(normText(st.value)); last = `title is "${t}"`; break; }
      }
    } catch (e) {
      // Mid-navigation the context is replaced under the check: look again.
      if (!/Execution context was destroyed|navigat|Target closed|detached/i.test(e.message)) throw e;
      last = oneLine(e);
    }
    if (ok) return 'ok';
    if (Date.now() >= end) break;
    await sleep(100);
  }
  const page = await s.page().catch(() => null);
  throw new Error(`expect ${st.expect} "${st.value}" failed after ${to}ms: ${last}${page && st.expect !== 'url' ? ` (at ${page.url()})` : ''}`);
}

const summary = (out) => {
  const first = String(out || '').split('\n')[0];
  return !first || first === 'ok' ? '' : `  -> ${clip(first, 100)}`;
};

// surf act "fill @e1 a@b.co ;; click @e3" [--no-snap] [--continue] [--max N] [--diff] [--viewport] [--within sel]
//
// Runs known steps in one call and answers once: a plain "ok" from a step is dropped, anything worth knowing
// (navigated, new tab, dialog, download, a wall hint) is kept under the step's line, and one snapshot of the page
// they left ends the reply. Lives in the daemon so the Rust client, the Node client and MCP all get it.
const ACT_USAGE = 'usage: surf act "cmd ;; cmd" [--no-snap] [--continue] [--max N] [--diff] [--viewport] [--within sel]';
const SNAP_FLAGS = ['max', 'diff', 'viewport', 'within', 'grep', 'interactive', 'urls'];

export async function actSteps(s, args, f) {
  const text = args.join(' ').trim();
  if (!text) throw new Error(ACT_USAGE);
  const steps = splitBatch(text).map((c, i) => ({ ...c, line: i + 1, src: [c.cmd, ...c.args].join(' ') }));
  const errors = [];
  for (const st of steps) {
    const name = ALIASES[st.cmd] || st.cmd;
    if (BLOCKED.has(name)) errors.push(`step ${st.line}: "${st.cmd}" is not allowed inside act`);
    else if (LOCAL.has(st.cmd) || LOCAL.has(name)) errors.push(`step ${st.line}: "${st.cmd}" runs in the client, not inside act`);
    else if (!Object.hasOwn(registry, name)) errors.push(`step ${st.line}: unknown command "${st.cmd}"`);
  }
  if (errors.length) throw new Error(`act: nothing ran: ${errors.join('; ')}`);

  const notes = [];
  let failed = 0;
  for (const st of steps) {
    st.flags.quiet = true;
    try {
      await settled(s);
      const out = await step(s, st);
      const o = typeof out === 'string' ? out : JSON.stringify(out);
      if (o && o.trim() && o.trim() !== 'ok') notes.push(`${st.line}. ${o.includes('\n') ? '\n' : ''}${o}`);
    } catch (e) {
      failed++;
      const msg = `step ${st.line} (${clip(st.src, 60)}) failed: ${oneLine(e)}`;
      if (!f.continue) throw new Error(`act ${msg}. ${st.line - 1} of ${steps.length} steps ran before it; run "surf snap" to see the page.`);
      notes.push(msg);
    }
  }
  if (failed) notes.unshift(`${failed} of ${steps.length} steps failed (--continue ran the rest)`);
  if (f['no-snap']) return notes.length ? notes.join('\n') : `ok (${steps.length} step${steps.length === 1 ? '' : 's'})`;
  await settled(s);
  const sf = {};
  for (const k of SNAP_FLAGS) if (f[k] !== undefined) sf[k] = f[k];
  const snapOut = await survive(s, 'snap', () => registry.snap(s, [], sf));
  const tail = typeof snapOut === 'string' ? snapOut : JSON.stringify(snapOut);
  return notes.length ? `${notes.join('\n')}\n${tail}` : tail;
}

export const commands = { run: runScript, act: actSteps };
