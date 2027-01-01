// Shared by the site's one function (api/router.js): config, replies, the Convex client, the sign-in cookie,
// computer signatures, live tokens and push.
import crypto from 'node:crypto';
import { ConvexHttpClient } from 'convex/browser';
import { anyApi } from 'convex/server';
import webpush from 'web-push';
import { accountKey } from './sessions.js';
import { seal, unseal, deviceKey, apiKey, liveKey, sessionKey, requestSig, safeEqual, MAX_SKEW_MS } from './sign.js';

const env = (n) => {
  const v = process.env[n];
  if (!v) throw new Error(`${n} is not set`);
  return v;
};

export const SESSION_COOKIE = '__Host-surf';
export const SESSION_DAYS = 365;
export const SESSION_REFRESH_MS = 24 * 60 * 60 * 1000;
export const LIVE_TTL = 90; // seconds. The live page asks for a fresh one every 45 s while it is open.

export function origin(req) {
  if (process.env.SURF_PUBLIC_URL) return process.env.SURF_PUBLIC_URL.replace(/\/$/, '');
  const u = new URL(req.url);
  const host = req.headers.get('x-forwarded-host') || req.headers.get('host') || u.host;
  return `${req.headers.get('x-forwarded-proto') || 'https'}://${host}`;
}

const NO_STORE = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' };
export const json = (status, body, headers = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...NO_STORE, ...headers } });
export const html = (status, body, headers = {}) => new Response(body, { status, headers: { 'content-type': 'text/html; charset=utf-8', ...NO_STORE, 'x-frame-options': 'DENY', 'referrer-policy': 'no-referrer', ...headers } });
export class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }

export async function readBody(req, max = 64 * 1024) {
  const text = await req.text();
  if (text.length > max) throw new HttpError(413, 'request too large');
  return text;
}
export function parseJson(text) {
  try { const v = JSON.parse(text || '{}'); return v && typeof v === 'object' ? v : {}; } catch { throw new HttpError(400, 'bad JSON'); }
}

export function clientIp(req) {
  return (req.headers.get('x-forwarded-for') || '').split(',')[0].trim() || req.headers.get('x-real-ip') || 'unknown';
}

// ---- Convex ----------------------------------------------------------------
let convex;
const db = () => (convex ||= new ConvexHttpClient(env('CONVEX_URL')));
const secret = () => env('SURF_SERVER_SECRET');
export const q = (name, args = {}) => db().query(anyApi.surf[name], { secret: secret(), ...args });
export const m = (name, args = {}) => db().mutation(anyApi.surf[name], { secret: secret(), ...args });

// ---- sign-in cookie ---------------------------------------------------------
const master = () => env('SURF_REMOTE_MASTER');

// "*" in the list opens the site to everyone: each Google account gets its own computers and sessions.
export function allowed(email) {
  const list = (process.env.SURF_ALLOWED_EMAILS || '').toLowerCase().split(/[\s,]+/).filter(Boolean);
  return !!email && (list.includes('*') || list.includes(String(email).toLowerCase()));
}

export function sessionCookie(email) {
  const token = seal(sessionKey(master()), { p: 'session', email: email.toLowerCase(), iat: Date.now() }, SESSION_DAYS * 86400);
  return `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${SESSION_DAYS * 86400}`;
}
export const clearCookie = () => `${SESSION_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;

// -> { email, iat } or null. The allow list is checked again on every request, so removing an email locks it out at once.
export function sessionInfo(req) {
  const c = req.headers.get('cookie') || '';
  const mm = c.match(/(?:^|;\s*)__Host-surf=([^;]+)/);
  const s = mm ? unseal(sessionKey(master()), mm[1], 'session') : null;
  return s && allowed(s.email) ? { email: s.email, iat: typeof s.iat === 'number' ? s.iat : 0 } : null;
}

export function sessionEmail(req) {
  return sessionInfo(req)?.email || null;
}

// Session calls that change something must come from a page on this site.
export function requireSession(req, { write = false } = {}) {
  const email = sessionEmail(req);
  if (!email) throw new HttpError(401, 'sign in first');
  if (write && req.headers.get('origin') !== origin(req)) throw new HttpError(403, 'this request came from another site');
  return email;
}

// ---- computers --------------------------------------------------------------
// A computer signs each call with its api key. -> { deviceId, accountId, name }
export async function requireDevice(req, path, body) {
  const deviceId = req.headers.get('x-surf-device') || '';
  const ts = Number(req.headers.get('x-surf-ts'));
  const sig = req.headers.get('x-surf-sig') || '';
  if (!deviceId || !Number.isFinite(ts) || !sig) throw new HttpError(401, 'unsigned');
  if (Math.abs(Date.now() - ts) > MAX_SKEW_MS) throw new HttpError(401, 'clock off by more than two minutes, or a replayed call');
  const d = await q('deviceAuth', { deviceId }).catch(() => null);
  if (!d) throw new HttpError(401, 'unknown or removed computer. Run "surf remote connect" to pair again.');
  const want = requestSig(apiKey(deviceKey(master(), d.deviceId, d.keyVersion)), { method: req.method, path, ts, body });
  if (!safeEqual(want, sig)) throw new HttpError(401, 'bad signature');
  return d;
}

export const sessionsKey = (accountId) => accountKey(master(), accountId);
export const newDeviceKey = (deviceId, keyVersion) => deviceKey(master(), deviceId, keyVersion);

export function liveToken({ deviceId, keyVersion, email, profile, takeover, scope }) {
  const key = liveKey(deviceKey(master(), deviceId, keyVersion));
  return seal(key, { p: 'live', d: deviceId, prof: profile, tk: takeover || null, sc: scope, sub: email, jti: crypto.randomBytes(12).toString('base64url') }, LIVE_TTL);
}

// ---- pairing ------------------------------------------------------------------
const CODE_ABC = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // no I, L, O, 0, 1
export function pairCode() {
  const b = crypto.randomBytes(8);
  let s = '';
  for (let i = 0; i < 8; i++) s += CODE_ABC[b[i] % CODE_ABC.length];
  return `${s.slice(0, 4)}-${s.slice(4)}`;
}
export const normCode = (c) => {
  const s = String(c || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  return s.length === 8 ? `${s.slice(0, 4)}-${s.slice(4)}` : null;
};
export const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest('base64url');

// ---- push -------------------------------------------------------------------------
let vapid = false;
export function vapidPublic() { return process.env.VAPID_PUBLIC_KEY || null; }
export async function pushTo(accountId, payload) {
  if (!vapid) { webpush.setVapidDetails(env('VAPID_SUBJECT'), env('VAPID_PUBLIC_KEY'), env('VAPID_PRIVATE_KEY')); vapid = true; }
  const subs = await q('pushList', { accountId });
  let sent = 0;
  await Promise.all(subs.map(async (s) => {
    try {
      await webpush.sendNotification(s, JSON.stringify(payload), { TTL: 900, urgency: 'high', topic: payload.tag?.slice(0, 32) });
      sent++;
    } catch (e) {
      if (e?.statusCode === 404 || e?.statusCode === 410) await m('pushDrop', { endpoint: s.endpoint }).catch(() => {});
      else console.error('push failed', e?.statusCode || '', e?.body || e?.message);
    }
  }));
  return sent;
}
