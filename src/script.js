// .surf scripts: a fixed list of surf commands with assertions, so a flow that worked once runs the same way again.
//
//   # comment lines and blank lines are skipped
//   open {{base}}/login
//   fill #email {{email}}
//   click "text=Sign in"
//   expect url "*/dashboard*"
//   expect text "Welcome back"
//   expect has ".avatar"
//   expect not "Invalid password"
//
// {{name}} is replaced from --var name=value (or name=value after the file). An undefined name fails the whole
// script before anything runs, with its line number. Words are split like a shell: "double" or 'single' quotes.
// Only whole lines starting with # are comments, so selectors like #email stay intact.
//
// Pure parsing and matching: no browser, no daemon. src/commands/run.js executes the steps.
import { VALUE_FLAGS } from './spec.js';

export const EXPECT_KINDS = ['text', 'not', 'url', 'has', 'title'];
const EXPECT_USAGE = 'expect text "..." | expect not "..." | expect url "*pattern*" | expect has "<selector or text>" | expect title "..."';

// "a b" 'c d' e -> ['a b', 'c d', 'e']. Backslash escapes work inside double quotes.
export function words(line) {
  const out = [];
  const re = /"((?:[^"\\]|\\.)*)"|'([^']*)'|(\S+)/g;
  for (let m; (m = re.exec(line));) {
    if (m[1] !== undefined) out.push(m[1].replace(/\\(.)/g, '$1'));
    else if (m[2] !== undefined) out.push(m[2]);
    else out.push(m[3]);
  }
  return out;
}

// {{name}} -> value. Returns { text, missing: [names] }.
export function substitute(text, vars) {
  const missing = [];
  const out = text.replace(/\{\{\s*([A-Za-z_][\w.-]*)\s*\}\}/g, (all, name) => {
    if (Object.hasOwn(vars, name)) return String(vars[name]);
    missing.push(name);
    return all;
  });
  return { text: out, missing };
}

// Same rules as the client: --k=v, --k v for value flags, else --k is true. "--" ends the flags.
export function parseArgs(argv, valueFlags = VALUE_FLAGS) {
  const args = [], flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') { args.push(...argv.slice(i + 1)); break; }
    if (a.startsWith('--') && a.length > 2) {
      const eq = a.indexOf('=');
      if (eq > 0) flags[a.slice(2, eq)] = a.slice(eq + 1);
      else if (valueFlags.has(a.slice(2)) && i + 1 < argv.length && !argv[i + 1].startsWith('--')) flags[a.slice(2)] = argv[++i];
      else flags[a.slice(2)] = true;
    } else args.push(a);
  }
  return { args, flags };
}

// --var k=v (string, or an array when the caller collects repeats) plus bare k=v words -> { k: v }.
export function collectVars(flagVar, extra = []) {
  const vars = {};
  const list = [...(Array.isArray(flagVar) ? flagVar : typeof flagVar === 'string' ? [flagVar] : []), ...extra];
  for (const kv of list) {
    const m = /^([A-Za-z_][\w.-]*)=([\s\S]*)$/.exec(String(kv));
    if (!m) throw new Error(`bad variable "${kv}": use name=value, e.g. --var email=a@b.co`);
    vars[m[1]] = m[2];
  }
  return vars;
}

// Script text -> { steps, errors }. A step is { line, src, cmd, args, flags } or { line, src, expect, value, flags }.
// errors: every problem found, each "line N: ...", so one dry run shows all of them.
export function parseScript(text, vars = {}) {
  const steps = [], errors = [];
  const lines = String(text).replace(/^﻿/, '').split(/\r?\n/);
  lines.forEach((raw, i) => {
    const n = i + 1;
    const src = raw.trim();
    if (!src || src.startsWith('#')) return;
    const toks = words(src).map((w) => {
      const r = substitute(w, vars);
      for (const name of r.missing) errors.push(`line ${n}: undefined variable {{${name}}}. Pass it with --var ${name}=...`);
      return r.text;
    });
    if (!toks.length) return;
    const show = toks.map(quote).join(' '); // the line as it runs, variables filled in
    const [head, ...rest] = toks;
    if (head === 'expect') {
      const { args, flags } = parseArgs(rest);
      const [kind, ...val] = args;
      if (!EXPECT_KINDS.includes(kind)) { errors.push(`line ${n}: unknown expectation "${kind || ''}". Use ${EXPECT_USAGE}`); return; }
      const value = val.join(' ');
      if (!value) { errors.push(`line ${n}: "expect ${kind}" needs a value. Use ${EXPECT_USAGE}`); return; }
      steps.push({ line: n, src: show, expect: kind, value, flags });
      return;
    }
    if (head.startsWith('-')) { errors.push(`line ${n}: a line starts with a command, not a flag: ${src}`); return; }
    const { args, flags } = parseArgs(rest);
    steps.push({ line: n, src: show, cmd: head, args, flags });
  });
  return { steps, errors };
}

// A word back into script syntax: quoted when it has spaces or quotes, so a printed step can be pasted back.
const quote = (w) => (w === '' || /[\s"']/.test(w) ? JSON.stringify(w) : w);

// url glob: * matches anything; no * means "contains". Case-sensitive like URLs, except the host.
export function urlMatches(url, pattern) {
  if (!pattern.includes('*')) return url.includes(pattern);
  const re = new RegExp('^' + pattern.split('*').map((p) => p.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$');
  return re.test(url);
}

// Collapse whitespace, lower case: how text expectations compare.
export const normText = (s) => String(s ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
