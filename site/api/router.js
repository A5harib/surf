// The site's only function. vercel.json rewrites /v1/<route> here as ?r=<route>.
//
// Three kinds of caller:
//   the signed-in person   (__Host-surf cookie, Google account allowed by SURF_ALLOWED_EMAILS)
//   a paired computer      (every call signed with its api key, see lib/sign.js)
//   a computer that wants to pair (pair/start and pair/poll only, guarded by a one-time poll secret)
import crypto from 'node:crypto';
import {
  json, html, HttpError, readBody, parseJson, origin, clientIp, q, m, allowed, sessionCookie, clearCookie, sessionInfo,
  SESSION_REFRESH_MS, requireSession, requireDevice, sessionsKey, newDeviceKey, liveToken, LIVE_TTL, pairCode, normCode, sha256, vapidPublic, pushTo,
} from '../lib/core.js';
import { MAX_PAYLOAD, PROFILE_RE, listSessions, getSession, putSession, saveEmail, emailOf } from '../lib/sessions.js';
import { googleReady, verifiedEmail, signInPage } from '../lib/google.js';

const str = (v, n = 200) => (typeof v === 'string' ? v.slice(0, n) : '');

const routes = {
  // ---- sign-in ----
  'GET auth/google': async (req) => {
    if (!googleReady()) return html(503, 'Google sign-in is not set up.');
    const next = new URL(req.url).searchParams.get('next') || '/';
    const { body, csp } = signInPage(next.startsWith('/') && !next.startsWith('//') ? next : '/');
    return html(200, body, { 'content-security-policy': csp });
  },
  'POST auth/complete': async (req) => {
    if (req.headers.get('origin') !== origin(req)) throw new HttpError(403, 'This request came from another site.');
    const { token } = parseJson(await readBody(req));
    if (typeof token !== 'string') throw new HttpError(400, 'No sign-in token was sent. Try again.');
    let email;
    try { email = await verifiedEmail(token, origin(req)); } catch (e) { console.error('clerk check failed', e?.message); throw new HttpError(401, 'Your Google sign-in could not be checked. Try again.'); }
    if (!email || !allowed(email)) {
      console.warn('refused sign-in', email ? email.replace(/(.).*@/, '$1***@') : 'unverified');
      throw new HttpError(403, "That Google account can't use this surf site. You have been signed out.");
    }
    await m('signIn', { email });
    return json(200, { ok: true }, { 'set-cookie': sessionCookie(email) });
  },
  'POST auth/logout': async () => json(200, { ok: true }, { 'set-cookie': clearCookie() }),
  'GET me': async (req) => {
    const s = sessionInfo(req);
    if (!s) return json(401, { error: 'sign in first', google: googleReady() });
    const me = await q('me', { email: s.email });
    const headers = Date.now() - s.iat > SESSION_REFRESH_MS ? { 'set-cookie': sessionCookie(s.email) } : {};
    return json(200, { ...me, push: await q('pushCount', { email: s.email }), vapid: vapidPublic() }, headers);
  },

  // ---- dashboard ----
  'GET devices': async (req) => json(200, { devices: await q('devices', { email: requireSession(req) }) }),
  'GET takeovers': async (req) => json(200, { takeovers: await q('takeovers', { email: requireSession(req), limit: 40 }) }),
  'GET audit': async (req) => json(200, { audit: await q('auditList', { email: requireSession(req), limit: 60 }) }),
  'POST devices/remove': async (req) => {
    const email = requireSession(req, { write: true });
    const { deviceId } = parseJson(await readBody(req));
    return json(200, await m('deviceRemove', { email, deviceId: str(deviceId, 64) }));
  },

  // ---- pairing ----
  // The computer asks for a code. Nothing here is secret except the poll secret, which only the computer knows.
  'POST pair/start': async (req) => {
    const b = parseJson(await readBody(req, 4096));
    const pollSecret = crypto.randomBytes(32).toString('base64url');
    for (let i = 0; i < 4; i++) {
      const code = pairCode();
      const r = await m('pairStart', { code, pollHash: sha256(pollSecret), name: str(b.name, 60) || 'computer', platform: str(b.platform, 20) || 'unknown', ip: clientIp(req) });
      if (r.error === 'retry') continue;
      if (r.error) throw new HttpError(429, r.error);
      return json(200, { pairingId: r.id, code, pollSecret, expiresAt: r.expiresAt, site: origin(req) });
    }
    throw new HttpError(503, 'could not make a code, try again');
  },
  'POST pair/poll': async (req) => {
    const { pairingId, pollSecret } = parseJson(await readBody(req, 4096));
    if (typeof pairingId !== 'string' || typeof pollSecret !== 'string') throw new HttpError(400, 'pairingId and pollSecret');
    const r = await m('pairPoll', { pairingId: pairingId.slice(0, 64), pollHash: sha256(pollSecret) });
    if (r.status !== 'paired') return json(r.status === 'pending' ? 202 : 410, { status: r.status });
    return json(200, { status: 'paired', deviceId: r.deviceId, deviceKey: newDeviceKey(r.deviceId, r.keyVersion), name: r.name, site: origin(req) });
  },
  'POST pair/claim': async (req) => {
    const email = requireSession(req, { write: true });
    const code = normCode(parseJson(await readBody(req)).code);
    if (!code) throw new HttpError(400, 'The code has 8 letters and digits, like ABCD-2345.');
    const r = await m('pairClaim', { email, code });
    if (r.error) throw new HttpError(400, r.error);
    const me = await q('me', { email });
    await saveEmail(me.account.id, email).catch((e) => console.error('email row', e?.message)); // only a label
    return json(200, r);
  },

  // ---- a paired computer ----
  'POST device/heartbeat': async (req) => {
    const body = await readBody(req, 256 * 1024);
    const d = await requireDevice(req, '/v1/device/heartbeat', body);
    const b = parseJson(body);
    const status = b.status ?? null;
    if (status && status.tunnel && !/^https:\/\/[^\s/]+(:\d+)?\/?$/.test(String(status.tunnel))) throw new HttpError(400, 'tunnel must be an https origin');
    return json(200, await m('heartbeat', { deviceId: d.deviceId, status, offline: b.offline === true }));
  },
  'POST device/takeover': async (req) => {
    const body = await readBody(req, 16 * 1024);
    const d = await requireDevice(req, '/v1/device/takeover', body);
    const b = parseJson(body);
    if (b.op === 'end') return json(200, await m('takeoverEnd', { deviceId: d.deviceId, remoteId: str(b.id, 64), reason: str(b.reason, 200), by: str(b.by, 120) }));
    if (b.op !== 'start') throw new HttpError(400, 'op is start or end');
    const r = await m('takeoverStart', { deviceId: d.deviceId, remoteId: str(b.id, 64), profile: str(b.profile, 40) || 'default', msg: str(b.msg, 300) || 'surf needs you', agent: str(b.agent, 40), tabTitle: str(b.title, 200), tabUrl: str(b.url, 500) });
    if (r.error) throw new HttpError(403, r.error);
    let sent = 0;
    if (r.isNew) {
      const url = `/live.html?device=${encodeURIComponent(d.deviceId)}&profile=${encodeURIComponent(str(b.profile, 40) || 'default')}&takeover=${encodeURIComponent(r.id)}`;
      sent = await pushTo(r.accountId, { title: str(b.msg, 120) || 'surf needs you', body: `${r.device}${b.agent ? ` · ${str(b.agent, 40)}` : ''} · tap to take over`, url, tag: `t-${r.id}` }).catch((e) => { console.error('push', e?.message); return 0; });
      await m('takeoverPushed', { id: r.id, sent }).catch(() => {});
    }
    return json(200, { id: r.id, pushed: sent });
  },

  'POST device/unpair': async (req) => {
    const body = await readBody(req, 4096);
    const d = await requireDevice(req, '/v1/device/unpair', body);
    return json(200, await m('deviceSelfRemove', { deviceId: d.deviceId }));
  },

  // ---- the shared browser ----
  // Every computer on one Google account reads and writes the same rows. The account comes from the signature,
  // never from the request, so a computer cannot name someone else's.
  'POST device/account': async (req) => {
    const body = await readBody(req, 4096);
    const d = await requireDevice(req, '/v1/device/account', body);
    return json(200, { key: sessionsKey(d.accountId), account: d.accountId, email: await emailOf(d.accountId).catch(() => null), name: d.name });
  },
  'POST device/sessions': async (req) => {
    const body = await readBody(req, 4096);
    const d = await requireDevice(req, '/v1/device/sessions', body);
    return json(200, { sessions: await listSessions(d.accountId) });
  },
  'POST device/session/get': async (req) => {
    const body = await readBody(req, 4096);
    const d = await requireDevice(req, '/v1/device/session/get', body);
    const b = parseJson(body);
    if (!PROFILE_RE.test(b.profile)) throw new HttpError(400, 'bad profile name');
    return json(200, await getSession(d.accountId, b.profile, str(b.known, 100)));
  },
  'POST device/session/put': async (req) => {
    const body = await readBody(req, MAX_PAYLOAD + 4096);
    const d = await requireDevice(req, '/v1/device/session/put', body);
    const b = parseJson(body);
    if (!PROFILE_RE.test(b.profile)) throw new HttpError(400, 'bad profile name');
    if (typeof b.payload !== 'string' || !b.payload || !/^[a-f0-9]{32,64}$/.test(b.rev)) throw new HttpError(400, 'payload and rev');
    const saved = await putSession(d.accountId, b.profile, { base: str(b.base, 100) || null, rev: b.rev, payload: b.payload, by: d.name, cookies: Number.isInteger(b.cookies) ? b.cookies : 0 });
    if (!saved) throw new HttpError(409, 'another computer saved first');
    return json(200, { ok: true });
  },

  // ---- live view ----
  // A short-lived token for one computer and one profile. The computer checks it on every request.
  'POST live/token': async (req) => {
    const email = requireSession(req, { write: true });
    const b = parseJson(await readBody(req));
    const profile = str(b.profile, 40) || 'default';
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/.test(profile)) throw new HttpError(400, 'bad profile name');
    const scope = b.scope === 'control' ? 'control' : 'view';
    const t = await q('liveTarget', { email, deviceId: str(b.deviceId, 64) }).catch(() => null);
    if (!t) throw new HttpError(404, 'no such computer');
    if (t.error) throw new HttpError(409, t.error);
    let takeover = null;
    if (!b.refresh) {
      const r = await m('liveOpened', { email, deviceId: t.deviceId, profile, takeoverId: b.takeover ? str(b.takeover, 64) : undefined, scope });
      takeover = r.remoteId;
    } else if (typeof b.remoteTakeover === 'string') takeover = b.remoteTakeover.slice(0, 64);
    const token = liveToken({ deviceId: t.deviceId, keyVersion: t.keyVersion, email, profile, takeover, scope });
    return json(200, { url: t.tunnel, token, ttl: LIVE_TTL, device: t.name, takeover });
  },
  'POST live/note': async (req) => {
    const email = requireSession(req, { write: true });
    const b = parseJson(await readBody(req));
    await m('note', { email, deviceId: str(b.deviceId, 64), kind: str(b.kind, 30) || 'note', detail: str(b.detail, 300) });
    return json(200, { ok: true });
  },

  // ---- push ----
  'POST push/subscribe': async (req) => {
    const email = requireSession(req, { write: true });
    const s = parseJson(await readBody(req)).subscription || {};
    if (typeof s.endpoint !== 'string' || !/^https:\/\//.test(s.endpoint) || !s.keys?.p256dh || !s.keys?.auth) throw new HttpError(400, 'bad subscription');
    await m('pushSave', { email, endpoint: s.endpoint.slice(0, 1000), p256dh: str(s.keys.p256dh, 200), auth: str(s.keys.auth, 100), ua: str(req.headers.get('user-agent'), 200) });
    return json(200, { ok: true });
  },
  'POST push/test': async (req) => {
    const email = requireSession(req, { write: true });
    const me = await q('me', { email });
    const sent = await pushTo(me.account.id, { title: 'surf', body: 'Notifications work on this device.', url: '/', tag: 'test' });
    return json(200, { sent });
  },
};

async function handle(req) {
  const r = new URL(req.url).searchParams.get('r') || '';
  const fn = routes[`${req.method} ${r.replace(/^\/+|\/+$/g, '')}`];
  if (!fn) return json(404, { error: 'not found' });
  try {
    return await fn(req);
  } catch (e) {
    if (e instanceof HttpError) return json(e.status, { error: e.message });
    console.error('route', r, e?.stack || e);
    return json(500, { error: 'server error' });
  }
}

export const GET = handle;
export const POST = handle;
