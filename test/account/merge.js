// The merge rules, without a browser.   node test/account/merge.js
import { toItems, fromItems, makeBase, merge, diff, siteOf } from '../../src/merge.js';
let pass = 0, failed = 0;
const test = (n, f) => { try { f(); pass++; console.log(`  ok   ${n}`); } catch (e) { failed++; console.log(`  FAIL ${n}\n       ${e.message}`); } };
const ok = (v, m = 'not true') => { if (!v) throw new Error(m); };
const KEY = 'k', NOW = Date.now() / 1000, LATER = NOW + 90 * 86400;
const ck = (domain, name, value, o = {}) => ({ domain, name, value, path: '/', httpOnly: true, expires: LATER, ...o });
const I = (cookies, origins) => toItems({ cookies, origins });
const names = (m) => [...m.values()].map((i) => (i.kind === 'c' ? `${i.cookie.name}=${i.cookie.value}` : `${i.key}=${i.value}`)).sort().join();
const go = (base, local, remote, o = {}) => merge({ key: KEY, base: base && makeBase(KEY, base), local, remote, ...o });
const S = ck('.a.com', 's', '1'), S2 = ck('.a.com', 's', '2'), T = ck('b.com', 't', '1');

test('a login elsewhere arrives, a login here goes out', () => {
  let r = go(I([S]), I([S]), I([S, T])); ok(names(r.merged) === 's=1,t=1' && !r.push);
  r = go(I([S]), I([S, T]), I([S])); ok(names(r.merged) === 's=1,t=1' && r.push);
});
test('a logout elsewhere signs out here, and here signs out elsewhere', () => {
  let r = go(I([S, T]), I([S, T]), I([S])); ok(names(r.merged) === 's=1' && !r.push);
  ok(diff(I([S, T]), r.merged).remove.length === 1);
  r = go(I([S, T]), I([S]), I([S, T])); ok(names(r.merged) === 's=1' && r.push);
});
test('a logout holds even when the other computer refreshed the cookie', () => {
  ok(names(go(I([S]), I([S2]), I([])).merged) === ''); ok(names(go(I([S]), I([]), I([S2])).merged) === '');
});
test('an expired cookie is not a logout', () => {
  const old = makeBase(KEY, I([S])); for (const e of Object.values(old)) e[1] = NOW - 5;
  ok(names(merge({ key: KEY, base: old, local: I([]), remote: I([S2]) }).merged) === 's=2');
});
test('two different changes: both are kept, the same one changed twice: this computer', () => {
  const U = ck('c.com', 'u', '1');
  ok(names(go(I([S]), I([S, T]), I([S, U])).merged) === 's=1,t=1,u=1');
  ok(names(go(I([S]), I([S2]), I([ck('.a.com', 's', '3')])).merged) === 's=2');
});
const many = Array.from({ length: 12 }, (_, i) => ck(`s${i % 4}.com`, `c${i}`, 'x'));
test('a wiped profile is restored, not copied to everyone', () => {
  const r = go(I(many), I([]), I(many)); ok(r.merged.size === 12 && !r.push);
});
test('after a crash nothing counts as a logout', () => {
  ok(names(go(I([S, T]), I([S]), I([S, T]), { unclean: true }).merged) === 's=1,t=1');
});
test('all cookies without an expiry gone at once: Chrome dropped them', () => {
  const sess = [0, 1, 2].map((i) => ck(`x${i}.com`, 'sid', 'v', { expires: 0 }));
  ok(go(I([...many, ...sess]), I(many), I([...many, ...sess])).merged.size === 15);
  ok(go(I([...many, ...sess]), I([...many, ...sess.slice(1)]), I([...many, ...sess])).merged.size === 14, 'one alone is a logout');
});
test('storage of a page nobody has open is left alone', () => {
  const ls = (v) => ({ 'https://a.com': { token: v } });
  let r = go(I([], ls('1')), I([]), I([], ls('1')), { unread: () => true }); ok(names(r.merged) === 'token=1' && !r.push);
  r = go(I([], ls('1')), I([]), I([], ls('2')), { unread: () => true }); ok(names(r.merged) === 'token=2');
  r = go(I([], ls('1')), I([]), I([], ls('1'))); ok(r.merged.size === 0 && r.push, 'read and gone is a logout');
});
test('first join: whole sites, the signed-in side, never a mix', () => {
  const local = I([ck('.reddit.com', 'reddit_session', 'mine'), ck('.reddit.com', 'x', 'mine'), ck('.a.com', 's', 'old'), ck('.a.com', 'extra', 'old'), T]);
  const remote = I([ck('.reddit.com', 'x', 'junk'), ck('.reddit.com', 'y', 'junk'), ck('.a.com', 's', 'acct'), ck('.a.com', 's2', 'acct')]);
  const r = go(null, local, remote);
  ok(names(r.merged) === 'reddit_session=mine,s2=acct,s=acct,t=1,x=mine', names(r.merged)); ok(r.push);
});
test('first join, signed in on both sides: the login used last', () => {
  const r = (v, days) => ck('.reddit.com', 'reddit_session', v, { expires: NOW + days * 86400 });
  ok(names(go(null, I([r('mine', 90)]), I([r('acct', 30)])).merged) === 'reddit_session=mine');
  ok(names(go(null, I([r('mine', 30)]), I([r('acct', 90)])).merged) === 'reddit_session=acct');
});
test('first join, the same login on both sides: this computer, unless the account used it later', () => {
  const s = (v, days) => ck('app.x.com', 'session', v, { expires: NOW + days * 86400 }), id = ck('app.x.com', 'device', 'same', { expires: NOW + 10 * 86400 });
  const extra = ck('app.x.com', 'more', 'acct', { expires: NOW + 5 * 86400 });
  ok(names(go(null, I([id, s('mine', 30)]), I([id, s('acct', 30), extra])).merged) === 'device=same,session=mine');
  ok(names(go(null, I([id, s('mine', 30)]), I([id, s('acct', 60)])).merged) === 'device=same,session=acct');
  const r = (v) => ck('.reddit.com', 'reddit_session', v);
  ok(names(go(null, I([r('mine')]), I([r('acct')])).merged) === 'reddit_session=mine');
});
test('a Google login is neither sent, taken nor removed', () => {
  const g = (v) => ck('.google.com', 'SID', v), y = ck('.youtube.com', 'SID', 'y'), pk = ck('.google.com.pk', 'SID', 'p'), via = ck('app.notgoogle.com', 's', 'via');
  let r = go(I([S]), I([S, g('here'), y, pk, via]), I([S])); ok(names(r.merged) === 's=1,s=via' && r.push, names(r.merged));
  ok(!diff(I([S, g('here')]), go(I([S]), I([S, g('here')]), I([S, g('there')])).merged).set.length);
  ok(!diff(I([S, g('here')]), go(I([S]), I([S, g('here')]), I([S])).merged).remove.length);
  ok(!I([], { 'https://mail.google.com': { k: 'v' } }).size);
});
test('round trip and site names', () => {
  const x = I([S, T], { 'https://a.com': { k: 'v' } }); ok(names(toItems(fromItems(x))) === names(x));
  ok(siteOf('.www.bbc.co.uk') === 'bbc.co.uk' && siteOf('mail.google.com') === 'google.com' && siteOf('127.0.0.1') === '127.0.0.1');
});
console.log(`\n${pass} passed, ${failed} failed`); process.exit(failed ? 1 : 0);
