import { mutation, query, QueryCtx, MutationCtx } from "./_generated/server";
import { v } from "convex/values";
import { Doc, Id } from "./_generated/dataModel";

// Every function here takes `secret`, which must equal SURF_SERVER_SECRET. Only the site's server code
// (site/api) knows it, so the Convex URL alone opens nothing. The site checks who is signed in or which
// computer signed a call; these functions trust the email or device id the site passes after that check.

function check(secret: string) {
  const want = process.env.SURF_SERVER_SECRET;
  if (!want || secret.length !== want.length || secret !== want) throw new Error("unauthorized");
}

const ONLINE_MS = 12 * 60_000;
const PAIR_TTL_MS = 10 * 60_000;

// What a plan may do. The takeover flow is the part a paid tier could gate later.
const PLANS: Record<string, string[]> = { personal: ["takeover", "live", "push"] };
function entitled(account: Doc<"accounts">, feature: string) {
  return (PLANS[account.plan] ?? []).includes(feature);
}

async function memberOf(ctx: QueryCtx | MutationCtx, email: string) {
  const m = await ctx.db.query("members").withIndex("by_email", (q) => q.eq("email", email.toLowerCase())).first();
  if (!m) throw new Error("not a member");
  const account = await ctx.db.get(m.accountId);
  if (!account) throw new Error("no account");
  return { member: m, account };
}

async function ownDevice(ctx: QueryCtx | MutationCtx, email: string, deviceId: string) {
  const { member, account } = await memberOf(ctx, email);
  const id = ctx.db.normalizeId("devices", deviceId);
  const device = id ? await ctx.db.get(id) : null;
  if (!device || device.accountId !== account._id || device.revoked) throw new Error("no such computer");
  return { member, account, device };
}

async function log(ctx: MutationCtx, row: { accountId?: Id<"accounts">; kind: string; email?: string; deviceId?: Id<"devices">; detail: string }) {
  await ctx.db.insert("audit", { ...row, at: Date.now() });
}

// ---- sign-in ---------------------------------------------------------------

// The site has already checked the Google account and the allow list. First sign-in makes the account.
export const signIn = mutation({
  args: { secret: v.string(), email: v.string() },
  handler: async (ctx, { secret, email }) => {
    check(secret);
    email = email.toLowerCase();
    let m = await ctx.db.query("members").withIndex("by_email", (q) => q.eq("email", email)).first();
    if (!m) {
      const accountId = await ctx.db.insert("accounts", { name: email.split("@")[0], plan: "personal", createdAt: Date.now() });
      const id = await ctx.db.insert("members", { accountId, email, role: "owner", createdAt: Date.now() });
      m = (await ctx.db.get(id))!;
    }
    await log(ctx, { accountId: m.accountId, kind: "sign-in", email, detail: "Google" });
    return { accountId: m.accountId, role: m.role };
  },
});

export const me = query({
  args: { secret: v.string(), email: v.string() },
  handler: async (ctx, { secret, email }) => {
    check(secret);
    const { member, account } = await memberOf(ctx, email);
    return { email: member.email, role: member.role, account: { id: account._id, name: account.name, plan: account.plan } };
  },
});

// ---- pairing ---------------------------------------------------------------

export const pairStart = mutation({
  args: { secret: v.string(), code: v.string(), pollHash: v.string(), name: v.string(), platform: v.string(), ip: v.string() },
  handler: async (ctx, a) => {
    check(a.secret);
    const now = Date.now();
    const recent = await ctx.db.query("pairings").withIndex("by_created", (q) => q.gt("createdAt", now - PAIR_TTL_MS)).collect();
    if (recent.length >= 40) return { error: "too many pairing requests right now, try again in a few minutes" };
    if (recent.filter((p) => p.ip === a.ip).length >= 6) return { error: "too many pairing requests from this address, try again in a few minutes" };
    if (recent.some((p) => p.code === a.code)) return { error: "retry" };
    const id = await ctx.db.insert("pairings", { code: a.code, pollHash: a.pollHash, name: a.name.slice(0, 60), platform: a.platform.slice(0, 20), ip: a.ip, status: "pending", createdAt: now, expiresAt: now + PAIR_TTL_MS });
    return { id, expiresAt: now + PAIR_TTL_MS };
  },
});

// The computer asks whether its code was entered. A claimed pairing is handed over once, then never again.
export const pairPoll = mutation({
  args: { secret: v.string(), pairingId: v.string(), pollHash: v.string() },
  handler: async (ctx, { secret, pairingId, pollHash }) => {
    check(secret);
    const id = ctx.db.normalizeId("pairings", pairingId);
    const p = id ? await ctx.db.get(id) : null;
    if (!p || p.pollHash !== pollHash) return { status: "unknown" };
    if (p.status === "pending") return { status: Date.now() > p.expiresAt ? "expired" : "pending" };
    if (p.status !== "claimed" || !p.deviceId) return { status: "used" };
    const device = await ctx.db.get(p.deviceId);
    if (!device) return { status: "unknown" };
    await ctx.db.patch(p._id, { status: "delivered" });
    return { status: "paired", deviceId: device._id, keyVersion: device.keyVersion, name: device.name };
  },
});

export const pairClaim = mutation({
  args: { secret: v.string(), email: v.string(), code: v.string() },
  handler: async (ctx, { secret, email, code }) => {
    check(secret);
    const { account } = await memberOf(ctx, email);
    const now = Date.now();
    const fails = await ctx.db.query("audit").withIndex("by_account", (q) => q.eq("accountId", account._id).gt("at", now - PAIR_TTL_MS)).collect();
    if (fails.filter((r) => r.kind === "pair-fail").length >= 10) return { error: "Too many wrong codes. Wait ten minutes and try again." };
    const p = await ctx.db.query("pairings").withIndex("by_code", (q) => q.eq("code", code)).order("desc").first();
    if (!p || p.status !== "pending" || now > p.expiresAt) {
      await log(ctx, { accountId: account._id, kind: "pair-fail", email, detail: "wrong or expired code" });
      return { error: "That code is wrong or has expired. Run surf remote connect again for a new one." };
    }
    const deviceId = await ctx.db.insert("devices", { accountId: account._id, name: p.name, platform: p.platform, keyVersion: 1, createdAt: now, pairedBy: email, lastSeen: 0, revoked: false });
    await ctx.db.patch(p._id, { status: "claimed", accountId: account._id, deviceId });
    await log(ctx, { accountId: account._id, kind: "pair", email, deviceId, detail: `paired ${p.name}` });
    return { deviceId, name: p.name };
  },
});

// ---- computers -------------------------------------------------------------

// For checking a computer's signature: the site derives the key from keyVersion.
export const deviceAuth = query({
  args: { secret: v.string(), deviceId: v.string() },
  handler: async (ctx, { secret, deviceId }) => {
    check(secret);
    const id = ctx.db.normalizeId("devices", deviceId);
    const d = id ? await ctx.db.get(id) : null;
    if (!d || d.revoked) return null;
    return { deviceId: d._id, accountId: d.accountId, keyVersion: d.keyVersion, name: d.name };
  },
});

export const heartbeat = mutation({
  args: { secret: v.string(), deviceId: v.string(), status: v.any(), offline: v.optional(v.boolean()) },
  handler: async (ctx, { secret, deviceId, status, offline }) => {
    check(secret);
    const id = ctx.db.normalizeId("devices", deviceId);
    const d = id ? await ctx.db.get(id) : null;
    if (!d || d.revoked) return { ok: false };
    if (offline) {
      await ctx.db.patch(d._id, { lastSeen: 0, status: null });
      await log(ctx, { accountId: d.accountId, kind: "offline", deviceId: d._id, detail: `${d.name} went offline` });
      return { ok: true };
    }
    const wasOnline = Date.now() - d.lastSeen < ONLINE_MS;
    await ctx.db.patch(d._id, { lastSeen: Date.now(), status: status ?? null });
    if (!wasOnline) await log(ctx, { accountId: d.accountId, kind: "online", deviceId: d._id, detail: `${d.name} came online` });
    // Takeovers this computer still has open on the site but no longer runs end here, so the dashboard
    // never keeps a stale "needs you" card after a restart.
    const open = new Set<string>(((status?.profiles ?? []) as any[]).flatMap((p) => (p.takeovers ?? []).map((t: any) => String(t.id))));
    const rows = await ctx.db
      .query("takeovers")
      .withIndex("by_device_status", (q) => q.eq("deviceId", d._id).eq("status", "open"))
      .collect();
    for (const t of rows) if (!open.has(t.remoteId) && Date.now() - t.startedAt > 30_000) {
      await ctx.db.patch(t._id, { status: "ended", endedAt: Date.now(), endReason: "gone from the computer" });
    }
    return { ok: true };
  },
});

export const devices = query({
  args: { secret: v.string(), email: v.string() },
  handler: async (ctx, { secret, email }) => {
    check(secret);
    const { account } = await memberOf(ctx, email);
    const list = await ctx.db.query("devices").withIndex("by_account", (q) => q.eq("accountId", account._id)).collect();
    const now = Date.now();
    return list.filter((d) => !d.revoked).map((d) => ({
      id: d._id,
      name: d.name,
      platform: d.platform,
      online: now - d.lastSeen < ONLINE_MS,
      lastSeen: d.lastSeen,
      createdAt: d.createdAt,
      status: d.status ? { ...d.status, tunnel: undefined } : null, // the tunnel address only goes out with a live token
    }));
  },
});

// The live view needs the computer's current tunnel address. Only after the member check.
export const liveTarget = query({
  args: { secret: v.string(), email: v.string(), deviceId: v.string() },
  handler: async (ctx, { secret, email, deviceId }) => {
    check(secret);
    const { account, device } = await ownDevice(ctx, email, deviceId);
    if (!entitled(account, "live")) return { error: "Live view is not part of this plan." };
    if (Date.now() - device.lastSeen > ONLINE_MS) return { error: `${device.name} is offline.` };
    const tunnel = device.status?.tunnel;
    if (typeof tunnel !== "string" || !/^https:\/\//.test(tunnel)) return { error: `${device.name} has no tunnel open.` };
    return { deviceId: device._id, keyVersion: device.keyVersion, tunnel, accountId: account._id, name: device.name };
  },
});

export const deviceRemove = mutation({
  args: { secret: v.string(), email: v.string(), deviceId: v.string() },
  handler: async (ctx, { secret, email, deviceId }) => {
    check(secret);
    const { account, device } = await ownDevice(ctx, email, deviceId);
    await ctx.db.patch(device._id, { revoked: true, keyVersion: device.keyVersion + 1, status: null });
    await log(ctx, { accountId: account._id, kind: "unpair", email, deviceId: device._id, detail: `removed ${device.name}` });
    return { ok: true };
  },
});

// "surf remote unpair" on the computer itself.
export const deviceSelfRemove = mutation({
  args: { secret: v.string(), deviceId: v.string() },
  handler: async (ctx, { secret, deviceId }) => {
    check(secret);
    const id = ctx.db.normalizeId("devices", deviceId);
    const d = id ? await ctx.db.get(id) : null;
    if (!d || d.revoked) return { ok: false };
    await ctx.db.patch(d._id, { revoked: true, keyVersion: d.keyVersion + 1, status: null, lastSeen: 0 });
    await log(ctx, { accountId: d.accountId, kind: "unpair", deviceId: d._id, detail: `${d.name} unpaired itself` });
    return { ok: true };
  },
});

// ---- takeovers ---------------------------------------------------------------

export const takeoverStart = mutation({
  args: { secret: v.string(), deviceId: v.string(), remoteId: v.string(), profile: v.string(), msg: v.string(), agent: v.string(), tabTitle: v.string(), tabUrl: v.string() },
  handler: async (ctx, a) => {
    check(a.secret);
    const id = ctx.db.normalizeId("devices", a.deviceId);
    const d = id ? await ctx.db.get(id) : null;
    if (!d || d.revoked) return { error: "no such computer" };
    const account = (await ctx.db.get(d.accountId))!;
    if (!entitled(account, "takeover")) return { error: "Takeovers are not part of this plan." };
    const old = await ctx.db.query("takeovers").withIndex("by_remote", (q) => q.eq("deviceId", d._id).eq("remoteId", a.remoteId)).first();
    if (old) return { id: old._id, isNew: false, accountId: d.accountId, device: d.name };
    const tid = await ctx.db.insert("takeovers", {
      accountId: d.accountId, deviceId: d._id, remoteId: a.remoteId.slice(0, 64), profile: a.profile.slice(0, 40), msg: a.msg.slice(0, 300),
      agent: a.agent.slice(0, 40), tabTitle: a.tabTitle.slice(0, 200), tabUrl: a.tabUrl.slice(0, 500), status: "open", startedAt: Date.now(), viewers: [], pushed: 0,
    });
    await log(ctx, { accountId: d.accountId, kind: "takeover-start", deviceId: d._id, detail: `${a.msg.slice(0, 120)} (${a.profile}, ${a.tabUrl.slice(0, 120)})` });
    return { id: tid, isNew: true, accountId: d.accountId, device: d.name };
  },
});

export const takeoverPushed = mutation({
  args: { secret: v.string(), id: v.id("takeovers"), sent: v.number() },
  handler: async (ctx, { secret, id, sent }) => {
    check(secret);
    await ctx.db.patch(id, { pushed: sent });
  },
});

export const takeoverEnd = mutation({
  args: { secret: v.string(), deviceId: v.string(), remoteId: v.string(), reason: v.string(), by: v.string() },
  handler: async (ctx, a) => {
    check(a.secret);
    const id = ctx.db.normalizeId("devices", a.deviceId);
    if (!id) return { ok: false };
    const t = await ctx.db.query("takeovers").withIndex("by_remote", (q) => q.eq("deviceId", id).eq("remoteId", a.remoteId)).first();
    if (!t || t.status !== "open") return { ok: false };
    await ctx.db.patch(t._id, { status: "ended", endedAt: Date.now(), endReason: a.reason.slice(0, 200), endedBy: a.by.slice(0, 120) || undefined });
    await log(ctx, { accountId: t.accountId, kind: "takeover-end", email: a.by || undefined, deviceId: id, detail: `${t.msg.slice(0, 80)}: ${a.reason.slice(0, 120)}` });
    return { ok: true };
  },
});

export const takeovers = query({
  args: { secret: v.string(), email: v.string(), limit: v.optional(v.number()) },
  handler: async (ctx, { secret, email, limit }) => {
    check(secret);
    const { account } = await memberOf(ctx, email);
    const rows = await ctx.db.query("takeovers").withIndex("by_account", (q) => q.eq("accountId", account._id)).order("desc").take(Math.min(limit ?? 30, 100));
    const names = new Map<string, string>();
    for (const r of rows) if (!names.has(r.deviceId)) names.set(r.deviceId, (await ctx.db.get(r.deviceId))?.name ?? "removed computer");
    return rows.map((r) => ({
      id: r._id, deviceId: r.deviceId, device: names.get(r.deviceId), profile: r.profile, msg: r.msg, agent: r.agent, tabTitle: r.tabTitle, tabUrl: r.tabUrl,
      status: r.status, startedAt: r.startedAt, endedAt: r.endedAt ?? null, endReason: r.endReason ?? null, endedBy: r.endedBy ?? null, viewers: r.viewers, pushed: r.pushed,
    }));
  },
});

// Logs who opened a live view, and of which takeover if any.
export const liveOpened = mutation({
  args: { secret: v.string(), email: v.string(), deviceId: v.string(), profile: v.string(), takeoverId: v.optional(v.string()), scope: v.string() },
  handler: async (ctx, a) => {
    check(a.secret);
    const { account, device } = await ownDevice(ctx, a.email, a.deviceId);
    let remoteId: string | null = null;
    if (a.takeoverId) {
      const tid = ctx.db.normalizeId("takeovers", a.takeoverId);
      const t = tid ? await ctx.db.get(tid) : null;
      if (t && t.deviceId === device._id) {
        remoteId = t.remoteId;
        if (!t.viewers.some((x) => x.email === a.email && Date.now() - x.at < 60_000)) await ctx.db.patch(t._id, { viewers: [...t.viewers.slice(-19), { email: a.email, at: Date.now() }] });
      }
    }
    await log(ctx, { accountId: account._id, kind: a.scope === "control" ? "control" : "live-open", email: a.email, deviceId: device._id, detail: `${a.profile}${remoteId ? ` takeover ${remoteId}` : ""}` });
    return { remoteId };
  },
});

export const note = mutation({
  args: { secret: v.string(), email: v.string(), deviceId: v.string(), kind: v.string(), detail: v.string() },
  handler: async (ctx, a) => {
    check(a.secret);
    const { account, device } = await ownDevice(ctx, a.email, a.deviceId);
    await log(ctx, { accountId: account._id, kind: a.kind.slice(0, 30), email: a.email, deviceId: device._id, detail: a.detail.slice(0, 300) });
  },
});

export const auditList = query({
  args: { secret: v.string(), email: v.string(), limit: v.optional(v.number()) },
  handler: async (ctx, { secret, email, limit }) => {
    check(secret);
    const { account } = await memberOf(ctx, email);
    const rows = await ctx.db.query("audit").withIndex("by_account", (q) => q.eq("accountId", account._id)).order("desc").take(Math.min(limit ?? 40, 200));
    return rows.map((r) => ({ kind: r.kind, email: r.email ?? null, deviceId: r.deviceId ?? null, detail: r.detail, at: r.at }));
  },
});

// ---- push ------------------------------------------------------------------

export const pushSave = mutation({
  args: { secret: v.string(), email: v.string(), endpoint: v.string(), p256dh: v.string(), auth: v.string(), ua: v.string() },
  handler: async (ctx, a) => {
    check(a.secret);
    const { account } = await memberOf(ctx, a.email);
    const old = await ctx.db.query("pushSubs").withIndex("by_endpoint", (q) => q.eq("endpoint", a.endpoint)).first();
    if (old) await ctx.db.delete(old._id);
    await ctx.db.insert("pushSubs", { accountId: account._id, email: a.email, endpoint: a.endpoint, p256dh: a.p256dh, auth: a.auth, ua: a.ua.slice(0, 200), createdAt: Date.now() });
    await log(ctx, { accountId: account._id, kind: "push-on", email: a.email, detail: a.ua.slice(0, 120) });
    return { ok: true };
  },
});

export const pushList = query({
  args: { secret: v.string(), accountId: v.id("accounts") },
  handler: async (ctx, { secret, accountId }) => {
    check(secret);
    const rows = await ctx.db.query("pushSubs").withIndex("by_account", (q) => q.eq("accountId", accountId)).collect();
    return rows.map((r) => ({ endpoint: r.endpoint, keys: { p256dh: r.p256dh, auth: r.auth } }));
  },
});

export const pushCount = query({
  args: { secret: v.string(), email: v.string() },
  handler: async (ctx, { secret, email }) => {
    check(secret);
    const { account } = await memberOf(ctx, email);
    return (await ctx.db.query("pushSubs").withIndex("by_account", (q) => q.eq("accountId", account._id)).collect()).length;
  },
});

export const pushDrop = mutation({
  args: { secret: v.string(), endpoint: v.string() },
  handler: async (ctx, { secret, endpoint }) => {
    check(secret);
    const old = await ctx.db.query("pushSubs").withIndex("by_endpoint", (q) => q.eq("endpoint", endpoint)).first();
    if (old) await ctx.db.delete(old._id);
  },
});
