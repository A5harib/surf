// Two computers on one Google account act as one browser. Real Chrome and CLI, temp homes.
//   node test/account/run.js [1|2]   each half stands alone, run them side by side
import fs from 'node:fs';
import path from 'node:path';
import { world, tester, ok, has, sleep, until } from './world.mjs';
const { test, done } = tester();
const w = await world('account');
const A = w.pc('LAPTOP', 'ann'), B = w.pc('DESKTOP', 'ann'), C = w.pc('STRANGER', 'bob');
const signIn = async (pc, host, email) => {
  await pc.S('open', w.url(host));
  await pc.S('fill', 'input[name=email]', email); await pc.S('fill', 'input[name=password]', 'hunter2');
  await pc.S('click', 'button'); await pc.S('wait', '300');
  has(await pc.S('text'), `Signed in as ${email}`);
};
const rev = (p = 'default') => w.rows.get(`u/ann/${p}`)?.hash;
const saved = async (pc, act) => { const r = rev(); await act(); await until(() => rev() !== r, 12000, `${pc.name} to save`); await pc.S('sync', 'push'); }; // the save came on its own; the push is for a second change right behind it
const half = process.argv[2];
try {
  if (half !== '2') {
  await test('sign in with email and password on one computer, open on the other: signed in', async () => {
    await saved(A, () => signIn(A, 'shop', 'ann@x.test'));
    has(await B.see(w.url('shop')), 'Signed in as ann@x.test');
  });
  await test('a login kept in localStorage follows too', async () => {
    await saved(A, async () => { await A.see(w.url('app', '/tlogin?who=ann')); });
    await B.S('stop');
    has(await B.see(w.url('app', '/token')), 'token user: ann');
  });
  await test('a second login reaches the other computer while both are running', async () => {
    await B.S('open', w.url('news'));
    await saved(A, () => signIn(A, 'news', 'ann@news.test'));
    await B.S('sync', 'pull');
    has(await B.see(w.url('news')), 'Signed in as ann@news.test');
  });
  await test('sign out on one: the cookie is gone on the other', async () => {
    await saved(B, () => B.S('open', w.url('shop', '/logout')));
    await A.S('sync', 'pull');
    has(await A.see(w.url('shop')), 'Signed out');
    ok(!/"sid"/.test(JSON.stringify(JSON.parse(JSON.stringify(await A.S('cookies', 'get', '--url', w.url('shop')).catch(() => ''))))), 'the cookie is still there');
    has(await A.see(w.url('news')), 'Signed in as ann@news.test');
  });
  await test('sign out of a localStorage login on one: out on the other', async () => {
    await saved(A, () => A.S('open', w.url('app', '/tlogout')));
    await B.S('stop');
    has(await B.see(w.url('app', '/token')), 'token user: nobody');
  });
  await test('both change at once: both changes survive', async () => {
    await Promise.all([signIn(A, 'one', 'a@one.test'), signIn(B, 'two', 'b@two.test')]);
    await Promise.all([A.S('sync', 'push'), B.S('sync', 'push')]);
    await Promise.all([A.S('sync', 'pull'), B.S('sync', 'pull')]);
    const [x, y] = await Promise.all([A.see(w.url('two')), B.see(w.url('one'))]);
    has(x, 'b@two.test'); has(y, 'a@one.test');
  });
  }
  if (half !== '1') {
  if (half) { await signIn(A, 'one', 'a@one.test'); await signIn(A, 'news', 'ann@news.test'); await A.S('sync', 'push'); await B.S('sync', 'pull'); }
  await test('sign in and out in the window a person uses, with its tabs', async () => {
    await A.S('show', w.url('one'), w.url('news'));
    await sleep(4000);
    const r = rev();
    await A.S('hide');
    ok(!/failed/.test(A.log().split('\n').slice(-6).join('\n')), A.log().slice(-600));
    ok(rev() !== r, 'the tabs were not saved');
    await B.S('show'); await sleep(4000); await B.S('hide');
    const tabs = await B.S('tabs');
    has(tabs, w.url('one')); has(tabs, w.url('news'));
  });
  await test('no internet: the browser works, and the login goes out later', async () => {
    w.state.down = true;
    await A.S('stop');
    await signIn(A, 'later', 'a@later.test');
    await A.S('stop');
    w.state.down = false;
    await A.S('open', w.url('later'));
    has(await A.S('text'), 'a@later.test');
    await B.S('sync', 'pull');
    has(await B.see(w.url('later')), 'a@later.test');
  });
  await test('a wiped profile comes back and signs nobody out', async () => {
    await A.S('stop');
    fs.rmSync(path.join(A.HOME, 'profile'), { recursive: true, force: true, maxRetries: 20, retryDelay: 200 });
    fs.rmSync(path.join(A.HOME, 'account-base.json'));
    has(await A.see(w.url('news')), 'ann@news.test');
    await B.S('sync', 'pull');
    has(await B.see(w.url('news')), 'ann@news.test');
  });
  await test('the account lists each site with the computer it came from', async () => {
    const v = await A.S('sync', 'list');
    const all = w.rows.get('u/ann/default');
    ok(all.updated_by && !/ann@|sid/.test(all.payload_b64), 'readable row');
    ok(v.email === 'ann@test' && v.profiles.join() === 'default', JSON.stringify(v));
  });
  await test('another Google account sees none of it', async () => {
    has(await C.see(w.url('news')), 'Signed out');
    ok((await C.S('sync', 'list')).email === 'bob@test');
    await C.S('stop');
    ok(w.api.accountKey(w.MASTER, 'ann') !== w.api.accountKey(w.MASTER, 'bob'));
  });
  await test('a removed computer is refused and told so, its browser still works', async () => {
    w.devices.get('dev-DESKTOP').removed = true;
    await B.S('stop');
    const e = await B.S('sync', 'pull').catch((x) => x.message);
    has(e, 'no longer linked');
    has(await B.see(w.url('news')), 'ann@news.test');
  });
  await test('no database key or decryption key on either computer', async () => {
    const key = w.api.accountKey(w.MASTER, 'ann');
    for (const p of [A, B]) for (const f of fs.readdirSync(p.HOME)) {
      const full = path.join(p.HOME, f);
      if (fs.statSync(full).isFile()) { const t = fs.readFileSync(full, 'utf8'); ok(!t.includes(key) && !t.includes('db-key'), `${p.name}/${f}`); }
    }
  });
  }
} finally { await w.close([A, B, C]); }
done();
