// The live view's ?url= check (site/public/openurl.js).  node test/remote/openurl.js
// Runs the file the way the browser does: as a plain script, in a fresh global scope.
import fs from 'node:fs';
import vm from 'node:vm';
const box = { URL };
vm.runInNewContext(fs.readFileSync(new URL('../../site/public/openurl.js', import.meta.url), 'utf8'), box);
const { safeOpenUrl } = box;

const cases = [
  ['google.com', 'https://google.com/'],
  ['example.com/a?b=1#c', 'https://example.com/a?b=1#c'],
  ['http://example.com', 'http://example.com/'],
  ['HTTPS://Example.com/x', 'https://example.com/x'],
  ['  github.com/login  ', 'https://github.com/login'],
  ['localhost:3000/x', 'https://localhost:3000/x'],
  ['example.com:8080', 'https://example.com:8080/'],
  ['javascript:alert(1)', null],
  ['JavaScript:alert(1)', null],
  ['file:///C:/Windows/win.ini', null],
  ['chrome://settings', null],
  ['chrome-extension://abc/x.html', null],
  ['data:text/html,<b>x</b>', null],
  ['about:blank', null],
  ['view-source:https://example.com', null],
  ['//evil.example', null],
  ['\\\\evil.example', null],
  ['https://bank.com@evil.example', null],
  ['https://user:pass@example.com', null],
  ['java\tscript:alert(1)', null],
  ['https://exa mple.com', null],
  ['notaurl', null],
  ['', null],
  [null, null],
  ['x'.repeat(2001) + '.com', null],
];

let failed = 0;
for (const [input, want] of cases) {
  const got = safeOpenUrl(input);
  const ok = got === want;
  if (!ok) failed++;
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${JSON.stringify(input)?.slice(0, 50)} -> ${JSON.stringify(got)}${ok ? '' : ` (want ${JSON.stringify(want)})`}`);
}
console.log(`\n${cases.length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
