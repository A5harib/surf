// One line per site per mode from run.js output files: node test/stealth/summarize.js out/r1.json [out/r2.json ...]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const verdict = {
  sannysoft: (a) => [a.failedCount === 0, `${a.passedCount} passed, ${a.failedCount} failed`],
  browserscan: (a) => [a.testResults === 'Normal', a.testResults],
  creepjs: (a) => { const l = a.lines.join(' | '); const h = Number(l.match(/(\d+)% like headless/)?.[1]); return [h < 30, l]; },
  nowsecure: (a) => [!/just a moment|verify you are human|checking your browser/i.test(a.title + a.text) && /nowsecure/i.test(a.title), `${a.title}: ${a.text.slice(0, 60)}`],
  amazon: (a) => [a.results > 0, `${a.results} results${a.captcha ? ', captcha' : ''} (${a.title})`],
  amazonp: (a) => [a.product, `${a.product ? 'product' : 'no product'} ${a.price || ''}${a.captcha ? ', captcha' : ''} (${a.title.slice(0, 40)})`],
  reddit: (a) => [a.posts > 0, `${a.posts} posts (${a.title})`],
  ebay: (a) => [a.items > 0 && !/Pardon/.test(a.title), `${a.items} items (${a.title})`],
  daraz: (a) => [a.items > 0, `${a.items} items${a.punish ? ', punish page' : ''} (${a.title.slice(0, 40)})`],
};
for (const f of process.argv.slice(2)) {
  const j = JSON.parse(fs.readFileSync(path.resolve(HERE, f), 'utf8'));
  console.log(`## ${f} ${j.at}`);
  for (const r of j.results) {
    if (r.fatal) { console.log(`${r.mode} FATAL ${r.fatal.split('\n')[0]}`); continue; }
    const p = r.probe || {};
    console.log(`${r.mode} probe: wd=${p.webdriver} ua=${(p.ua || '').includes('Headless') ? 'HEADLESS' : 'ok'} hints=${p.uadFull ? 'full' : 'empty'} raf=${p.raf1s} ${p.window} lang=${p.languages}`);
    for (const [name, s] of Object.entries(r.sites)) {
      const a = s.analysis;
      const [ok, why] = a && verdict[name] ? verdict[name](a) : [false, s.analysisError || 'no analysis'];
      console.log(`  ${name.padEnd(11)} ${ok ? 'PASS' : 'FAIL'}  ${s.status ?? s.navError ?? ''}  ${String(why).slice(0, 140)}${s.cdn ? `\n      cdn: ${s.cdn.join(' ; ').slice(0, 400)}` : ''}`);
    }
  }
}
