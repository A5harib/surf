// Drift check for spec/*.json against the code that still has its own tables:
// the dispatcher (src/commands.js), both clients' VALUE_FLAGS, the local commands and help.txt.
// No browser, no daemon: node test/spec/run.js
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadSpec, VALUE_FLAGS, CAPABILITY_OF, RESERVED_NAMES, SPEC_HASH } from '../../src/spec.js';
import { commands, ALIASES, NO_BROWSER, READS } from '../../src/commands.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
let fails = 0;
const check = (name, bad) => {
  const list = [...bad];
  console.log(`${list.length ? 'FAIL' : 'ok  '} ${name}${list.length ? ': ' + list.join(', ') : ''}`);
  if (list.length) fails++;
};
const minus = (a, b) => [...a].filter((x) => !b.has(x));

const spec = loadSpec();
check('spec loads without problems', spec.problems);
check('spec hash is 12 hex chars', /^[0-9a-f]{12}$/.test(SPEC_HASH) ? [] : [SPEC_HASH]);

// Value flags: spec and client.js fallback list must agree; Rust generates VALUE_FLAGS from spec/*.json in build.rs.
const jsList = new Set([...read('src/client.js').match(/new Set\(\[([^\]]*)\]\)/)[1].matchAll(/'([^']+)'/g)].map((m) => m[1]));
check('valueFlags missing from spec (client.js)', minus(jsList, VALUE_FLAGS));
check('valueFlags in spec but not client.js', minus(VALUE_FLAGS, jsList));
const buildRs = read('client/build.rs');
check('client/build.rs generates VALUE_FLAGS and SPEC_HASH', buildRs.includes('VALUE_FLAGS') && buildRs.includes('SPEC_HASH') ? [] : ['missing codegen markers']);

// Commands: every handler is in the spec, every daemon command in the spec has a handler.
const names = new Set(spec.commands.map((c) => c.name));
const known = new Set([...names, ...Object.keys(spec.aliases)]);
const daemonSide = spec.commands.filter((c) => !c.local && !c.daemon).map((c) => c.name);
check('handlers missing from spec', minus(Object.keys(commands), known));
check('spec commands with no handler', daemonSide.filter((n) => !Object.hasOwn(commands, n)));
check('dispatcher aliases missing or different in spec', Object.entries(ALIASES).filter(([a, n]) => spec.aliases[a] !== n).map(([a, n]) => `${a}->${n}`));
check('noBrowser differs (dispatcher vs spec)', [...minus(NO_BROWSER, new Set(spec.commands.filter((c) => c.noBrowser).map((c) => c.name))), ...minus(new Set(spec.commands.filter((c) => c.noBrowser).map((c) => c.name)), NO_BROWSER)]);
check('survivesNav differs (dispatcher READS vs spec)', [...minus(READS, new Set(spec.commands.filter((c) => c.survivesNav).map((c) => c.name))), ...minus(new Set(spec.commands.filter((c) => c.survivesNav).map((c) => c.name)), READS)]);
check('every name and alias has a capability', [...known].filter((n) => !CAPABILITY_OF.has(n)));

// Local commands: bin/surf.js LOCAL are local in the spec; Rust reads LOCAL_COMMANDS from generated spec.
const local = new Set(spec.commands.filter((c) => c.local).flatMap((c) => [c.name, ...c.aliases]));
const binLocal = Object.keys(JSON.parse(read('bin/surf.js').match(/const LOCAL = (\{[^}]*\})/)[1].replace(/(\w+):/g, '"$1":').replace(/'/g, '"')));
check('bin/surf.js local commands missing from spec', [...binLocal, 'help', 'batch'].filter((n) => !local.has(n)));
check('client/build.rs generates LOCAL_COMMANDS', buildRs.includes('LOCAL_COMMANDS') ? [] : ['missing LOCAL_COMMANDS']);

// help.txt: every "surf <word>" that starts a usage line is a reserved name.
const helpWords = new Set([...read('src/help.txt').matchAll(/^\s+surf ([a-z][a-z-]*)/gm)].map((m) => m[1]));
check('help.txt commands missing from spec', minus(helpWords, RESERVED_NAMES));

console.log(`\nspec ${SPEC_HASH}: ${spec.commands.length} commands, ${Object.keys(spec.aliases).length} aliases, ${VALUE_FLAGS.size} value flags, ${spec.groups.length} groups`);
console.log(fails ? `${fails} check(s) failed` : 'all checks passed');
process.exitCode = fails ? 1 : 0;
