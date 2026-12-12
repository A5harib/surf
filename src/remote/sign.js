// Tokens and request signatures shared by the surf site and a paired computer.
//
// site/lib/sign.js is a byte-for-byte copy (test/remote/run.js checks), because the site deploys on its own.
// No dependencies, Node crypto only.
//
// Keys:
//   master          SURF_REMOTE_MASTER, only the site knows it.
//   device key      HMAC(master, "surf/device/<id>/<version>"). The site derives it, the computer gets it once at
//                   pairing and keeps it in remote.json. Bumping the version on the site revokes the computer.
//   api key         HMAC(device key, "surf/api"): the computer signs its calls to the site with it.
//   live key        HMAC(device key, "surf/live"): the site signs short-lived live tokens with it, the computer
//                   checks them on every HTTP request and WebSocket connect.
//   session key     HMAC(master, "surf/session"): the site's sign-in cookie. Never leaves the site.
//
// A sealed token is base64url(JSON) + "." + base64url(HMAC-SHA256). Each payload carries p (purpose), so a token
// made for one thing never verifies as another, and exp in seconds.
import crypto from 'node:crypto';

export const b64u = (b) => Buffer.from(b).toString('base64url');
// key: a Buffer, or a string used as UTF-8 bytes.
export const hmac = (key, data) => crypto.createHmac('sha256', Buffer.isBuffer(key) ? key : Buffer.from(String(key), 'utf8')).update(data).digest();

export function safeEqual(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

export const deviceKey = (master, deviceId, version = 1) => b64u(hmac(master, `surf/device/${deviceId}/${version}`));
export const apiKey = (devKey) => hmac(Buffer.from(devKey, 'base64url'), 'surf/api');
export const liveKey = (devKey) => hmac(Buffer.from(devKey, 'base64url'), 'surf/live');
export const sessionKey = (master) => hmac(master, 'surf/session');

export function seal(key, payload, ttlSeconds) {
  const body = { ...payload };
  if (ttlSeconds) body.exp = Math.floor(Date.now() / 1000) + ttlSeconds;
  const data = b64u(JSON.stringify(body));
  return `${data}.${b64u(hmac(key, data))}`;
}

// -> payload, or null for a bad signature, wrong purpose, expired token or junk. skew: seconds of clock slack.
export function unseal(key, token, purpose, { now = Date.now(), skew = 0 } = {}) {
  if (typeof token !== 'string' || token.length > 4096) return null;
  const dot = token.indexOf('.');
  if (dot < 1 || dot !== token.lastIndexOf('.')) return null;
  const data = token.slice(0, dot), sig = token.slice(dot + 1);
  if (!safeEqual(sig, b64u(hmac(key, data)))) return null;
  let body;
  try { body = JSON.parse(Buffer.from(data, 'base64url').toString('utf8')); } catch { return null; }
  if (!body || typeof body !== 'object' || body.p !== purpose) return null;
  if (typeof body.exp !== 'number' || body.exp + skew < now / 1000) return null;
  return body;
}

// Signature over one HTTP call from a computer to the site. ts in ms. The site refuses a ts more than
// two minutes away from its own clock, so a captured call cannot be replayed later.
export function requestSig(key, { method, path, ts, body = '' }) {
  const h = crypto.createHash('sha256').update(body).digest('base64url');
  return b64u(hmac(key, `${String(method).toUpperCase()}\n${path}\n${ts}\n${h}`));
}

export const MAX_SKEW_MS = 120000;
