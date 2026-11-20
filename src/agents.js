#!/usr/bin/env node
// "Works from any agent": `surf setup` teaches installed coding agents that surf exists,
// `surf do "<task>"` runs a browsing task through one of them on its own subscription.
// No API keys anywhere: we only write instruction files and spawn the agents' own CLIs.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const START = '<!-- surf:start -->';
const END = '<!-- surf:end -->';
const BLOCK_RE = /(?:\r?\n)?[ \t]*<!-- surf:start -->[\s\S]*?<!-- surf:end -->[ \t]*(?:\r?\n)?/;

const FRONTMATTER = `---
name: surf
description: Drive a fast, persistent, logged-in Chrome from the shell with the surf CLI. Use whenever a task needs a real browser, a website that needs a login, a page that needs JavaScript, filling forms, clicking, scraping or screenshots.
---`;

// Used until the docs agent's SKILL.md lands. Keep it agent-neutral: no tool names, just shell commands.
const FALLBACK = `# surf: a persistent, logged-in Chrome for agents

Use surf when a task needs a real browser: sites you must be logged in to, pages that need
JavaScript, forms, clicks, screenshots. It keeps one Chrome profile warm, so logins survive
between runs and each command takes a fraction of a second. No API keys.

## Loop

1. \`surf open <url> --snap\` opens the page and prints it as text. Interactive elements get refs like \`@e3\`.
2. Act with a ref or a selector: \`surf click @e3 --snap\`, \`surf fill @e5 "text" --enter --snap\`.
3. Read again with \`surf snap\`, \`surf snap --diff\` (only what changed) or \`surf text\`.

Refs are valid until the next snap. After navigation, snap again before using a ref.

## Commands

    surf open <url> [--snap] [--new]     surf snap [--max N]       surf text [target]
    surf click <target>                  surf fill <target> <text> [--enter]
    surf type [target] <text>            surf press <key>          surf select <target> <option>
    surf check|uncheck|hover <target>    surf upload <target> <file...>
    surf scroll [down|up|top|bottom|@ref] [px]
    surf wait <ms|target> | --text "..." | --url "**/x" | --load networkidle
    surf eval <js>                       surf screenshot [file] [--full]
    surf back | forward | reload | url | title | tabs | tab <n>
    surf batch "open x.com ;; snap"      many commands in one call

Targets are \`@e3\` refs or selectors: \`#id\`, \`text=Sign in\`, \`role=button[name=Save]\`.
Add \`--json\` for machine output. Run \`surf help\` for the full list.

## Logins

If a page needs a login you do not have, run \`surf show\`. It opens the profile in a normal
window. Ask the user to sign in, then \`surf hide\`. The login is saved for every later run.

## Rules

- Never type passwords or secrets the user did not give you for this task.
- Prefer one \`surf batch\` over many separate calls when the steps are known.
- When your browsing task is done, run \`surf done\` (same \`--profile\` / \`--agent\`) to close your tabs and stop headless Chrome when no other agent or visible window needs it. Run \`surf stop\` only when asked.
`;

// ---- instruction text -------------------------------------------------------------------

// Returns { frontmatter, body } from SKILL.md when it carries the markers, else the built-ins.
export function loadInstructions(root = ROOT) {
  try {
    const t = fs.readFileSync(path.join(root, 'SKILL.md'), 'utf8').replace(/\r\n/g, '\n');
    const s = t.indexOf(START), e = t.indexOf(END);
    if (s >= 0 && e > s) {
      const fm = /^---\n[\s\S]*?\n---/.exec(t);
      return { frontmatter: fm ? fm[0] : FRONTMATTER, body: t.slice(s + START.length, e).trim() };
    }
  } catch {}
  return { frontmatter: FRONTMATTER, body: FALLBACK.trim() };
}

function which(name, env = process.env) {
  const win = process.platform === 'win32';
  // On Windows the extensionless file next to an npm shim is a sh script, so only PATHEXT names count.
  const exts = win ? (env.PATHEXT || '.EXE;.CMD;.BAT').split(';').filter(Boolean) : [''];
  for (const dir of (env.PATH || env.Path || '').split(path.delimiter).filter(Boolean)) {
    for (const ext of exts) {
      const f = path.join(dir, name + ext);
      try {
        if (!fs.statSync(f).isFile()) continue;
        if (!win) fs.accessSync(f, fs.constants.X_OK);
        return f;
      } catch {}
    }
  }
  return null;
}

const fwd = (p) => p.replace(/\\/g, '/');
const quote = (p) => (/\s/.test(p) ? `"${p}"` : p);

// The command an agent should type. Forward slashes survive Git Bash, cmd and PowerShell alike.
export function surfCommand(root = ROOT, env = process.env) {
  if (which('surf', env)) return 'surf';
  const exe = path.join(root, 'bin', 'surf.exe');
  if (fs.existsSync(exe)) return quote(fwd(exe));
  return `node ${quote(fwd(path.join(root, 'bin', 'surf.js')))}`;
}

// When surf is not on PATH, say once how to spell it instead of rewriting the body,
// so the body stays identical across agents and across SKILL.md updates.
export function instructionBody(root = ROOT, env = process.env) {
  const { body } = loadInstructions(root);
  const cmd = surfCommand(root, env);
  if (cmd === 'surf') return body;
  // Shells started before install, or tools with their own PATH, may not find `surf` yet.
  return `> If \`surf\` is not found in your shell, run \`${cmd} <args>\` wherever this guide says \`surf <args>\`.\n\n${body}`;
}

// ---- file editing -----------------------------------------------------------------------

const eolOf = (text) => ((text.match(/\r\n/g) || []).length > (text.match(/(?<!\r)\n/g) || []).length ? '\r\n' : '\n');

export function insertBlock(text, body) {
  const eol = text ? eolOf(text) : '\n';
  const block = [START, ...body.split('\n'), END].join(eol);
  if (BLOCK_RE.test(text)) {
    // Replace in place, keeping whatever whitespace surrounded the old block.
    return text.replace(BLOCK_RE, (m) => {
      const lead = /^\r?\n/.exec(m), trail = /\r?\n$/.exec(m);
      return (lead ? lead[0] : '') + block + (trail ? trail[0] : '');
    });
  }
  if (!text) return block + eol;
  // Always one eol before the block: a blank line when the file ended in a newline, and
  // exactly what removeBlock strips again, so setup then remove restores the bytes.
  return text + eol + block + eol;
}

export const removeBlock = (text) => text.replace(BLOCK_RE, '');

// ---- setup ------------------------------------------------------------------------------

// Each target: the config dir that must exist, and the file we own (whole) or share (block).
function targets(home, body, fm) {
  const j = (...p) => path.join(home, ...p);
  return [
    { id: 'claude', label: 'Claude Code', dir: j('.claude'), file: j('.claude', 'skills', 'surf', 'SKILL.md'), whole: `${fm}\n\n${body}\n`, skillDir: j('.claude', 'skills', 'surf') },
    { id: 'gemini', label: 'Gemini CLI / Antigravity', dir: j('.gemini'), file: j('.gemini', 'GEMINI.md'), block: body },
    { id: 'codex', label: 'Codex', dir: j('.codex'), file: j('.codex', 'AGENTS.md'), block: body },
    { id: 'opencode', label: 'opencode', dir: j('.config', 'opencode'), file: j('.config', 'opencode', 'AGENTS.md'), block: body },
    { id: 'cursor', label: 'Cursor', dir: j('.cursor'), file: j('.cursor', 'rules', 'surf.mdc'),
      whole: `---\ndescription: Use the surf CLI for anything that needs a real, logged-in browser\nalwaysApply: true\n---\n\n${body}\n` },
  ];
}

const isDir = (d) => { try { return fs.statSync(d).isDirectory(); } catch { return false; } };
const readOr = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch { return null; } };

function applyTarget(t, { dryRun, remove }) {
  const old = readOr(t.file);
  let next;
  if (remove) {
    if (old === null) return 'unchanged';
    if (t.whole) {
      if (!dryRun) {
        if (t.skillDir) fs.rmSync(t.skillDir, { recursive: true, force: true });
        else fs.rmSync(t.file, { force: true });
      }
      return dryRun ? 'would remove' : 'removed';
    }
    if (!BLOCK_RE.test(old)) return 'unchanged';
    next = removeBlock(old);
  } else {
    next = t.whole ?? insertBlock(old ?? '', t.block);
    if (t.whole && old !== null) next = next.replace(/\n/g, eolOf(old));
    if (next === old) return 'unchanged';
  }
  if (dryRun) return remove ? 'would remove block' : 'would write';
  // One pristine backup of a file we did not create, before our first edit.
  if (old !== null && !t.whole && !fs.existsSync(t.file + '.surf.bak')) fs.writeFileSync(t.file + '.surf.bak', old);
  if (remove && !next.trim()) fs.rmSync(t.file, { force: true });
  else { fs.mkdirSync(path.dirname(t.file), { recursive: true }); fs.writeFileSync(t.file, next); }
  return remove ? 'removed' : 'written';
}

export function setup({ home = os.homedir(), dryRun = false, remove = false, root = ROOT, env = process.env, out = (s) => console.log(s) } = {}) {
  const { frontmatter } = loadInstructions(root);
  const results = {};
  for (const t of targets(home, instructionBody(root, env), frontmatter)) {
    if (!isDir(t.dir)) { results[t.id] = 'skipped'; out(`${t.label}: skipped (not installed)`); continue; }
    const r = applyTarget(t, { dryRun, remove });
    results[t.id] = r;
    out(`${t.label}: ${r} (${t.file})`);
  }
  if (results.claude === 'written') {
    out('Note: ~/.claude/skills is a git repo you sync. Push the new skill with:\n  bash ~/.claude/skills/.sync.sh push "add surf skill"');
  }
  return results;
}

// ---- do ---------------------------------------------------------------------------------

// npm installs .cmd shims, which Node cannot spawn without a shell (and a shell mangles quotes).
// Read the shim, find the real exe or script, and spawn that directly.
export function resolveBin(name, env = process.env) {
  const f = which(name, env);
  if (!f) return null;
  if (!/\.(cmd|bat)$/i.test(f)) return { file: f, pre: [] };
  const m = /"%dp0%\\([^"]+)"/i.exec(fs.readFileSync(f, 'utf8'));
  if (!m) return null;
  const target = path.join(path.dirname(f), m[1].replace(/\\/g, path.sep));
  return /\.[cm]?js$/i.test(target) ? { file: process.execPath, pre: [target] } : { file: target, pre: [] };
}

export const ORDER = ['claude', 'gemini', 'codex', 'opencode', 'agy'];

// Flags verified against --help for claude 2.1.304, opencode 1.19.3 and agy.
// gemini and codex are not installed here: their flags come from the documented headless modes.
// stdin carries the prompt wherever the CLI reads it, which dodges Windows quoting and length limits.
const SPECS = {
  // dontAsk denies whatever is not allowed instead of stalling on a prompt nobody can answer.
  claude: ({ model, cmd }) => ({
    args: ['-p', '--permission-mode', 'dontAsk', '--allowedTools', `Bash(${cmd}:*)`, ...(model ? ['--model', model] : [])],
    stdin: true,
  }),
  gemini: ({ model }) => ({ args: ['--yolo', ...(model ? ['-m', model] : []), '-p', 'Complete the task described on stdin.'], stdin: true }),
  // danger-full-access: the default sandbox blocks network and localhost, which surf needs.
  codex: ({ model }) => ({ args: ['exec', '--sandbox', 'danger-full-access', '--skip-git-repo-check', ...(model ? ['-m', model] : []), '-'], stdin: true }),
  opencode: ({ model, prompt }) => ({ args: ['run', '--auto', ...(model ? ['-m', model] : []), prompt], stdin: false }),
  agy: ({ model, prompt }) => ({ args: ['--dangerously-skip-permissions', ...(model ? ['--model', model] : []), '-p', prompt], stdin: false }),
};

export function buildPrompt(task, root = ROOT, env = process.env) {
  return `${instructionBody(root, env)}\n\nTask: ${task}\n\nUse surf for all browsing. When finished, reply with the result only.\n`;
}

// Only claude can be limited to the surf command. The rest run headless with every
// permission check off, so they are never picked automatically, only by --agent.
export const SCOPED = new Set(['claude']);

export function plan({ task, agent, model, root = ROOT, env = process.env }) {
  if (agent && !SPECS[agent]) throw new Error(`unknown agent "${agent}". Choose one of: ${ORDER.join(', ')}`);
  for (const name of agent ? [agent] : ORDER.filter((n) => SCOPED.has(n))) {
    const bin = resolveBin(name, env);
    if (!bin) { if (agent) throw new Error(`${name} is not installed or not on PATH`); continue; }
    const prompt = buildPrompt(task, root, env);
    const spec = SPECS[name]({ model, prompt, cmd: surfCommand(root, env) });
    return { name, scoped: SCOPED.has(name), file: bin.file, args: [...bin.pre, ...spec.args], stdin: spec.stdin ? prompt : null };
  }
  const others = ORDER.filter((n) => !SCOPED.has(n) && resolveBin(n, env));
  throw new Error(others.length
    ? `claude not found. Installed: ${others.join(', ')}. They run with all permission checks off, so pick one explicitly: --agent ${others[0]}`
    : `no agent CLI found. Install one of: ${ORDER.join(', ')}`);
}

export function run(opts) {
  const p = plan(opts);
  if (opts.dryRun) {
    console.log(`${p.file} ${p.args.map((a) => (a.length > 80 ? JSON.stringify(a.slice(0, 60) + '...') : /\s/.test(a) ? JSON.stringify(a) : a)).join(' ')}`);
    if (p.stdin) console.log(`(prompt on stdin, ${p.stdin.length} chars)`);
    return Promise.resolve(0);
  }
  console.error(`surf do: running through ${p.name}`);
  if (!p.scoped) console.error(`surf do: warning: ${p.name} runs with all permission checks off. It can run any command, not only surf.`);
  return new Promise((resolve) => {
    const child = spawn(p.file, p.args, { stdio: [p.stdin ? 'pipe' : 'ignore', 'inherit', 'inherit'], env: opts.env || process.env, windowsHide: true });
    if (p.stdin) child.stdin.on('error', () => {}), child.stdin.end(p.stdin);
    child.on('error', (e) => { console.error(`error: ${e.message}`); resolve(1); });
    child.on('exit', (code) => resolve(code ?? 1));
  });
}

// ---- cli --------------------------------------------------------------------------------

function parseArgs(argv) {
  const args = [], flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') { args.push(...argv.slice(i + 1)); break; }
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq > 0) flags[a.slice(2, eq)] = a.slice(eq + 1);
      else if (a === '--agent' || a === '--model') flags[a.slice(2)] = argv[++i];
      else flags[a.slice(2)] = true;
    } else args.push(a);
  }
  return { args, flags };
}

const USAGE = `usage:
  surf setup [--dry-run] [--remove]   teach installed agents (Claude Code, Gemini, Codex, opencode, Cursor) about surf
  surf do "<task>" [--agent claude|gemini|codex|opencode|agy] [--model m] [--dry-run]
`;

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  const { args, flags } = parseArgs(rest);
  if (cmd === 'setup') { setup({ dryRun: !!flags['dry-run'], remove: !!flags.remove }); return; }
  if (cmd === 'do') {
    const task = args.join(' ').trim();
    if (!task) throw new Error('missing task. Example: surf do "open example.com and report the h1"');
    process.exitCode = await run({ task, agent: flags.agent, model: flags.model, dryRun: !!flags['dry-run'] });
    return;
  }
  process.stdout.write(USAGE);
  if (cmd && cmd !== 'help') process.exitCode = 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === fs.realpathSync(process.argv[1])) {
  main().catch((e) => { console.error(`error: ${e.message}`); process.exitCode = 1; });
}
