// Sanity checks: the blocklist never touches login, captcha or payment hosts.
import assert from 'node:assert/strict';
import { BLOCK_HOSTS, isNeverBlocked, MODES, setFastMode, getFastMode, fastCommands } from '../../src/fast.js';

const mustPass = ['https://accounts.google.com/signin', 'https://www.google.com/recaptcha/api2/anchor', 'https://www.recaptcha.net/recaptcha/api.js',
  'https://newassets.hcaptcha.com/captcha/v1/x.png', 'https://challenges.cloudflare.com/turnstile/v0/api.js', 'https://js.stripe.com/v3/',
  'https://www.paypal.com/sdk/js', 'https://login.microsoftonline.com/x', 'https://github.com/login', 'https://auth.example.com/a.png',
  'https://sso.corp.com/x', 'https://idp.example.com/x', 'https://example.com/oauth/authorize'];
for (const u of mustPass) assert.ok(isNeverBlocked(u), `should never block ${u}`);
for (const h of BLOCK_HOSTS) assert.ok(!isNeverBlocked(`https://${h}/x`) && !isNeverBlocked(`https://www.${h}/x`), `blocklist entry ${h} hits the never-block list`);
assert.ok(BLOCK_HOSTS.length >= 60);

// Idempotence with a fake context.
let on = 0, off = 0;
const fake = { pages: () => [], on: () => { on++; }, off: () => { off++; }, newCDPSession: async () => { throw new Error('no pages'); } };
await setFastMode(fake, 'lite'); await setFastMode(fake, 'lite'); await setFastMode(fake, 'text');
assert.equal(on - off, 1, 'exactly one page handler registered');
await setFastMode(fake, 'off');
assert.equal(on - off, 0, 'off removes the handler');
assert.equal(getFastMode(), 'off');
assert.match(await fastCommands.fast({ context: fake }, [], {}), /off/);
await assert.rejects(setFastMode(fake, 'bogus'));
console.log('unit ok,', BLOCK_HOSTS.length, 'hosts,', MODES.join('/'));
