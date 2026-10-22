// Offline test for src/agents.js. Builds a fake home in the OS temp dir and never touches the real one.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setup, insertBlock, removeBlock, instructionBody, plan } from '../../src/agents.js';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'surf-agents-home-'));
assert.notEqual(path.resolve(home), path.resolve(os.homedir()));
const w = (rel, text) => { const f = path.join(home, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); return f; };
const r = (rel) => fs.readFileSync(path.join(home, rel), 'utf8');
const exists = (rel) => fs.existsSync(path.join(home, rel));

const gemini = '# My rules\r\n\r\nBe terse.\r\nNo emojis.\r\n';        // CRLF on purpose
const opencode = '# opencode notes\n\nkeep this';                      // LF, no trailing newline
w('.gemini/GEMINI.md', gemini);
w('.config/opencode/AGENTS.md', opencode);
fs.mkdirSync(path.join(home, '.codex'), { recursive: true });         // no AGENTS.md yet
fs.mkdirSync(path.join(home, '.claude/skills'), { recursive: true });
// no .cursor: must be skipped

const env = { ...process.env, PATH: '' };                              // surf is "not on PATH", exercises the absolute-command note
const quiet = { home, env, out() {} };
let pass = 0;
const ok = (name, fn) => { fn(); pass++; console.log('ok  ' + name); };

ok('dry run writes nothing', () => {
  const res = setup({ ...quiet, dryRun: true });
  assert.equal(res.claude, 'would write');
  assert.equal(exists('.claude/skills/surf/SKILL.md'), false);
  assert.equal(r('.gemini/GEMINI.md'), gemini);
  assert.equal(exists('.gemini/GEMINI.md.surf.bak'), false);
});

ok('first run writes, skips what is not installed', () => {
  const res = setup(quiet);
  assert.deepEqual(res, { claude: 'written', gemini: 'written', codex: 'written', opencode: 'written', cursor: 'skipped' });
  assert.equal(exists('.cursor'), false);
});

ok('claude skill has frontmatter and the command', () => {
  const s = r('.claude/skills/surf/SKILL.md');
  assert.match(s, /^---\nname: surf\n/);
  assert.match(s, /surf\.(exe|js)/);
});

ok('shared files keep other content and line endings', () => {
  const g = r('.gemini/GEMINI.md');
  assert.ok(g.startsWith(gemini), 'original content must stay a prefix');
  assert.ok(!/(?<!\r)\n/.test(g), 'CRLF file must stay all CRLF');
  assert.equal(g.split('<!-- surf:start -->').length, 2);
  assert.ok(r('.config/opencode/AGENTS.md').startsWith(opencode));
  assert.match(r('.codex/AGENTS.md'), /^<!-- surf:start -->/);
});

ok('backup made once, only for pre-existing files', () => {
  assert.equal(r('.gemini/GEMINI.md.surf.bak'), gemini);
  assert.equal(r('.config/opencode/AGENTS.md.surf.bak'), opencode);
  assert.equal(exists('.codex/AGENTS.md.surf.bak'), false);
});

const snapshot = () => ['.gemini/GEMINI.md', '.codex/AGENTS.md', '.config/opencode/AGENTS.md', '.claude/skills/surf/SKILL.md'].map(r).join('\0');

ok('second run is idempotent', () => {
  const before = snapshot();
  const res = setup(quiet);
  assert.deepEqual(res, { claude: 'unchanged', gemini: 'unchanged', codex: 'unchanged', opencode: 'unchanged', cursor: 'skipped' });
  assert.equal(snapshot(), before);
  assert.equal(r('.gemini/GEMINI.md.surf.bak'), gemini, 'backup not overwritten');
});

ok('stale block is replaced in place, not duplicated', () => {
  const f = path.join(home, '.gemini/GEMINI.md');
  fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replace(/surf\.(exe|js)/g, 'OLD'));
  assert.equal(setup(quiet).gemini, 'written');
  const g = r('.gemini/GEMINI.md');
  assert.equal(g.split('<!-- surf:start -->').length, 2);
  assert.ok(!g.includes('OLD'));
});

ok('cursor is written when ~/.cursor exists', () => {
  fs.mkdirSync(path.join(home, '.cursor'));
  assert.equal(setup(quiet).cursor, 'written');
  assert.match(r('.cursor/rules/surf.mdc'), /alwaysApply: true/);
});

ok('remove restores originals and deletes what we created', () => {
  const res = setup({ ...quiet, remove: true });
  assert.equal(res.claude, 'removed');
  assert.equal(r('.gemini/GEMINI.md'), gemini);
  assert.equal(r('.config/opencode/AGENTS.md'), opencode);
  assert.equal(exists('.codex/AGENTS.md'), false, 'file we created is deleted when empty');
  assert.equal(exists('.claude/skills/surf'), false);
  assert.equal(exists('.cursor/rules/surf.mdc'), false);
  assert.ok(exists('.claude/skills'), 'skills folder itself stays');
});

ok('remove twice is a no-op', () => {
  const res = setup({ ...quiet, remove: true });
  assert.ok(Object.values(res).every((v) => v === 'unchanged' || v === 'skipped'));
});

ok('insert/remove round trip is exact', () => {
  for (const t of ['', 'a', 'a\n', 'a\r\n\r\nb\r\n', '\n\n# x\n']) assert.equal(removeBlock(insertBlock(t, 'body\nline2')), t);
});

ok('instruction body names an absolute surf command when not on PATH', () => {
  assert.match(instructionBody(undefined, env), /is not found in your shell/);
});

ok('do: --agent picks the cli, prompt carries the task, no shell needed', () => {
  const p = plan({ task: 'open example.com, say "hi" & report', agent: 'claude', model: 'haiku', env: process.env });
  assert.equal(p.name, 'claude');
  assert.ok(p.args.includes('--allowedTools') && p.args.includes('haiku'));
  assert.ok(p.stdin.includes('Task: open example.com, say "hi" & report'));
  assert.throws(() => plan({ task: 'x', agent: 'nope' }), /unknown agent/);
  assert.throws(() => plan({ task: 'x', env: { PATH: '' } }), /no agent CLI/);
});

fs.rmSync(home, { recursive: true, force: true });
console.log(`\n${pass} passed`);
