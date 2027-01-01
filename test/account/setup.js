// First run on a new, updated and reinstalled computer, the home page, and the reminder.   node test/account/setup.js
import fs from 'node:fs';
import path from 'node:path';
import { world, tester, ok, has, until } from './world.mjs';
const { test, done } = tester();
const w = await world('setup');
const ON = { SURF_ONBOARD: '1' };
const OLD = w.pc('OLD-PC', 'ann'), NEW = w.pc('NEW-PC', null, ON), UPD = w.pc('UPDATED', 'ann', ON), R = w.pc('REMIND', null, ON);
const json = (pc, f) => { try { return JSON.parse(fs.readFileSync(path.join(pc.HOME, f), 'utf8')); } catch { return null; } };
const opened = (pc) => { try { return fs.readFileSync(path.join(pc.HOME, 'opened.txt'), 'utf8'); } catch { return ''; } };
const log = (pc) => { try { return fs.readFileSync(path.join(pc.HOME, 'remote.log'), 'utf8'); } catch { return ''; } };
const bitwarden = (pc) => fs.writeFileSync(path.join(pc.HOME, 'onepassword.json'), JSON.stringify({ configured: true, mode: 'bitwarden' }));
const W = (pc, ...a) => pc.S('--profile', 'work', ...a);
try {
  await W(OLD, 'open', w.url('shop'));
  await W(OLD, 'fill', 'input[name=email]', 'ann@x.test'); await W(OLD, 'fill', 'input[name=password]', 'hunter2'); await W(OLD, 'click', 'button');
  await W(OLD, 'cookies', 'set', 'reddit_session', 'r1', '--domain', '.reddit.com', '--expires', String(Math.floor(Date.now() / 1000) + 864000));
  await W(OLD, 'sync', 'push');

  await test('a new computer: the first command opens the sign-in page with the code in it', async () => {
    const r = await NEW.S('open', w.url('shop'));
    has(r.notice, 'Surf just opened its sign-in page');
    await until(() => opened(NEW), 20000, 'the page');
    has(opened(NEW), `${w.SITE}/#pair=ABCD-2345`);
  });
  await test('after signing in: the logins arrive, the profile used last is open, then Bitwarden', async () => {
    const [id] = [...w.state.pairs.keys()].slice(-1);
    w.state.pairs.set(id, w.pair('NEW-PC', 'ann'));
    await until(() => json(NEW, 'setup.json')?.synced, 40000, `sync: ${log(NEW)}`);
    ok(fs.readFileSync(path.join(NEW.HOME, 'current'), 'utf8').trim() === 'work');
    ok(json(NEW, 'setup.json').synced.sites === 1, JSON.stringify(json(NEW, 'setup.json')));
    await until(() => /opened the Surf window/.test(log(NEW)), 40000, `the window: ${log(NEW)}`);
    has(String(await W(NEW, 'status')), 'open for the person');
    await W(NEW, 'hide');
    has(await (async () => { await W(NEW, 'open', w.url('shop')); await W(NEW, 'wait', '400'); return String(await W(NEW, 'text')); })(), 'Signed in as ann@x.test');
  });
  await test('the site hears that the sessions are synced', async () => {
    const b = await until(() => w.state.beats.find((x) => x.status?.synced), 30000, 'a heartbeat');
    ok(b.status.synced.sites === 1 && b.status.synced.bitwarden === false, JSON.stringify(b.status.synced));
  });
  await test('the home page: one list, with the computer each login came from', async () => {
    const url = new URL(String(await W(NEW, 'homescreen', '--url-only')).trim());
    const api = async (p, k = url.searchParams.get('k')) => (await fetch(url.origin + p, { headers: { 'x-surf-setup': k } })).json();
    ok((await api('/setup/api/sessions', 'nope')).ok === false, 'answered without its key');
    const v = await api('/setup/api/sessions');
    ok(v.linked && v.sites.length === 1 && v.sites[0].name === 'Reddit' && v.sites[0].as[0].by === 'OLD-PC' && v.sites[0].as[0].open, JSON.stringify(v));
  });
  await test('an update on a computer that was already linked: no sign-in page, its logins get saved', async () => {
    await UPD.S('open', w.url('news'));
    await until(() => json(UPD, 'setup.json')?.synced, 40000, `sync: ${log(UPD)}`);
    ok(!opened(UPD), 'a sign-in page opened');
  });
  await test('a reinstall asks again, once', async () => {
    fs.mkdirSync(R.HOME, { recursive: true });
    fs.writeFileSync(path.join(R.HOME, 'setup.json'), JSON.stringify({ flow: 1, sessions: 7 }));
    // Not scripts/install.js itself: that edits the real PATH of whoever runs this.
    const { out } = await R.run('test/account/reinstall.mjs');
    has(out, 'opening the Surf website');
    await until(() => opened(R), 20000, 'the page');
  });
  await test('the reminder: quiet counter at 8 and 9, ask at 10, counter again at 11', async () => {
    for (const [n, want] of [[8, 'surf session 8, ask the user at 10'], [9, 'surf session 9, ask the user at 10'], [10, 'ASK THE USER NOW (surf session 10)'], [11, 'ask the user at 20']]) {
      const r = await R.S('open', 'about:blank');
      has(r.notice, want);
      if (n === 10) { has(String(await R.S('status')), 'ASK THE USER NOW'); ok(!(await R.S('open', 'about:blank')).notice, 'said twice in one session'); }
      await R.S('stop');
    }
  });
  await test('one of the two done: only the other is asked for. Both done: silence', async () => {
    bitwarden(R);
    const r = await R.S('open', 'about:blank'); has(r.notice, 'Surf sign-in missing'); ok(!/Bitwarden/.test(r.notice), r.notice); await R.S('stop');
    fs.writeFileSync(path.join(R.HOME, 'remote.json'), JSON.stringify({ site: w.SITE, ...w.pair('REMIND', 'ann') }));
    const s = await R.S('open', 'about:blank'); ok(!s.notice, s.notice); ok(!/setup not/.test(String(await R.S('status'))));
  });
  await test('linked to another Google account: the first one\'s logins leave', async () => {
    has(await (async () => { await W(OLD, 'open', w.url('shop')); return String(await W(OLD, 'text')); })(), 'Signed in as');
    await W(OLD, 'stop');
    fs.writeFileSync(path.join(OLD.HOME, 'remote.json'), JSON.stringify({ site: w.SITE, ...w.pair('OLD-PC', 'bob') }));
    await W(OLD, 'open', w.url('shop')); has(String(await W(OLD, 'text')), 'Signed out');
    ok(![...w.rows.keys()].some((k) => k.startsWith('u/bob/') && w.rows.get(k).cookie_count > 0), 'ann\'s logins went to bob');
  });
} finally {
  await Promise.all([NEW, UPD, R].map((p) => p.run('src/remote.js', 'stop')));
  await Promise.all([OLD, NEW].map((p) => W(p, 'stop').catch(() => {})));
  await w.close([OLD, NEW, UPD, R]);
}
done();
