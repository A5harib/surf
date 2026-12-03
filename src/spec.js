// The command spec: spec/*.json at the repo root, one file per command group, merged at runtime.
// Each file is { group, valueFlags: [flag], commands: [{ name, aliases, capability, usage, summary, local,
// noBrowser?, survivesNav?, daemon? }] }. A new group is a new file; nothing here needs an edit.
//
// Imported by the client on every call, so it stays cheap: sync reads, no playwright, never throws.
// A missing or broken spec dir yields an empty spec plus `problems`; callers keep their own fallback.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

export const SPEC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'spec');
// read/act/submit/eval/cookies/net/upload for page work, admin for the browser and the profile.
export const CAPABILITIES = ['read', 'act', 'submit', 'eval', 'cookies', 'net', 'upload', 'admin'];

// -> { commands, valueFlags, aliases, capabilities, reservedNames, specHash, groups, problems }
//   commands       [{ ...entry, group }] in file order
//   valueFlags     Set of flags that take a value
//   aliases        { alias: name }
//   capabilities   Map of name and alias -> capability
//   reservedNames  Set of every name and alias, plus the words the client handles itself
//   specHash       first 12 hex chars of SHA-256 over the merged spec, for the /health version handshake
export function loadSpec(dir = SPEC_DIR) {
  const problems = [];
  const groups = [];
  let files = [];
  try { files = fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort(); } catch (e) { problems.push(`no spec dir ${dir}: ${e.code || e.message}`); }
  for (const f of files) {
    try {
      const g = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
      if (!g || typeof g.group !== 'string' || !Array.isArray(g.commands)) { problems.push(`${f}: needs "group" and "commands"`); continue; }
      groups.push({ file: f, ...g });
    } catch (e) { problems.push(`${f}: ${e.message}`); }
  }

  const commands = [], aliases = {}, capabilities = new Map(), valueFlags = new Set(), owner = new Map();
  const claim = (word, by) => {
    if (owner.has(word)) problems.push(`"${word}" is defined twice: ${owner.get(word)} and ${by}`);
    else owner.set(word, by);
  };
  for (const g of groups) {
    for (const v of g.valueFlags || []) valueFlags.add(v);
    for (const c of g.commands) {
      if (!c || typeof c.name !== 'string') { problems.push(`${g.file}: a command has no name`); continue; }
      if (!CAPABILITIES.includes(c.capability)) problems.push(`${g.file}: ${c.name} has capability "${c.capability}", expected one of ${CAPABILITIES.join(', ')}`);
      claim(c.name, `${g.file}:${c.name}`);
      commands.push({ ...c, aliases: c.aliases || [], group: g.group });
      capabilities.set(c.name, c.capability);
      for (const a of c.aliases || []) {
        claim(a, `${g.file}:${c.name}`);
        aliases[a] = c.name;
        capabilities.set(a, c.capability);
      }
    }
  }

  const reservedNames = new Set(owner.keys());
  const canon = JSON.stringify(groups.map(({ file, ...g }) => g));
  const specHash = createHash('sha256').update(canon).digest('hex').slice(0, 12);
  return { commands, valueFlags, aliases, capabilities, reservedNames, specHash, groups, problems };
}

const SPEC = loadSpec();
export const SPEC_HASH = SPEC.specHash;
export const VALUE_FLAGS = SPEC.valueFlags;
export const CAPABILITY_OF = SPEC.capabilities;
export const RESERVED_NAMES = SPEC.reservedNames;
export const ALIASES = SPEC.aliases;
