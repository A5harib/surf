import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";

// One account owns computers. Members sign in with Google; today the only member is the owner, and the
// site refuses every email that is not in SURF_ALLOWED_EMAILS. Teams later means more member rows.
// plan is where a paid tier would hang its entitlements (see entitled() in surf.ts). Nothing bills today.
export default defineSchema({
  accounts: defineTable({
    name: v.string(),
    plan: v.string(), // "personal"
    createdAt: v.number(),
  }),

  members: defineTable({
    accountId: v.id("accounts"),
    email: v.string(), // lower case
    role: v.string(), // "owner" | "member"
    createdAt: v.number(),
  })
    .index("by_email", ["email"])
    .index("by_account", ["accountId"]),

  // A paired computer. keyVersion feeds the device key derivation; bumping it revokes the computer.
  devices: defineTable({
    accountId: v.id("accounts"),
    name: v.string(),
    platform: v.string(),
    keyVersion: v.number(),
    createdAt: v.number(),
    pairedBy: v.string(),
    lastSeen: v.number(),
    revoked: v.boolean(),
    // Last heartbeat, overwritten each time: tunnel URL, surf version, profiles with their tabs and agents.
    status: v.optional(v.any()),
  }).index("by_account", ["accountId"]),

  pairings: defineTable({
    code: v.string(), // "ABCD-2345"
    pollHash: v.string(), // sha256 of the computer's poll secret
    name: v.string(),
    platform: v.string(),
    ip: v.string(),
    status: v.string(), // pending | claimed | delivered
    createdAt: v.number(),
    expiresAt: v.number(),
    accountId: v.optional(v.id("accounts")),
    deviceId: v.optional(v.id("devices")),
  })
    .index("by_code", ["code"])
    .index("by_created", ["createdAt"]),

  // A person taking over a tab. remoteId is the computer's own id for it.
  takeovers: defineTable({
    accountId: v.id("accounts"),
    deviceId: v.id("devices"),
    remoteId: v.string(),
    profile: v.string(),
    msg: v.string(),
    agent: v.string(),
    tabTitle: v.string(),
    tabUrl: v.string(),
    status: v.string(), // open | ended
    startedAt: v.number(),
    endedAt: v.optional(v.number()),
    endReason: v.optional(v.string()),
    endedBy: v.optional(v.string()),
    viewers: v.array(v.object({ email: v.string(), at: v.number() })),
    pushed: v.number(),
  })
    .index("by_account", ["accountId", "startedAt"])
    .index("by_remote", ["deviceId", "remoteId"])
    .index("by_device_status", ["deviceId", "status"]),

  // Audit log: sign-ins, pairings, live views, stops, takeovers.
  audit: defineTable({
    accountId: v.optional(v.id("accounts")),
    kind: v.string(),
    email: v.optional(v.string()),
    deviceId: v.optional(v.id("devices")),
    detail: v.string(),
    at: v.number(),
  }).index("by_account", ["accountId", "at"]),

  pushSubs: defineTable({
    accountId: v.id("accounts"),
    email: v.string(),
    endpoint: v.string(),
    p256dh: v.string(),
    auth: v.string(),
    ua: v.string(),
    createdAt: v.number(),
  })
    .index("by_account", ["accountId"])
    .index("by_endpoint", ["endpoint"]),
});
