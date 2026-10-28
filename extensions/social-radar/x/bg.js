// radar-x background worker. Parses X's GraphQL responses into tweet and promoted-tweet records.
// Agents read them with:  surf ext call radar-x "return await surf.winners('<tweet id>')"
// Storage keys: "t:<id>" tweets, "a:<id>" promoted tweets (with how often they were shown).

function walk(o, fn, d = 0) {
  if (!o || typeof o !== 'object' || d > 90) return;
  if (Array.isArray(o)) { for (const x of o) walk(x, fn, d + 1); return; }
  fn(o);
  for (const k in o) walk(o[k], fn, d + 1);
}

const n = (v) => (v == null || v === '' ? null : Number(v));

function tweet(o) {
  if (o?.__typename === 'TweetWithVisibilityResults') o = o.tweet;
  if (!o || o.__typename !== 'Tweet' || !o.rest_id || !o.legacy) return null;
  const L = o.legacy;
  const u = o.core?.user_results?.result;
  return {
    id: o.rest_id,
    user: u?.core?.screen_name || u?.legacy?.screen_name || null,
    followers: n(u?.legacy?.followers_count ?? u?.relationship_counts?.followers),
    text: (o.note_tweet?.note_tweet_results?.result?.text || L.full_text || '').slice(0, 4000),
    created: L.created_at ? Math.floor(Date.parse(L.created_at) / 1000) : null,
    likes: n(L.favorite_count), rts: n(L.retweet_count), replies: n(L.reply_count),
    quotes: n(L.quote_count), bookmarks: n(L.bookmark_count), views: n(o.views?.count),
    reply_to: L.in_reply_to_status_id_str || null,
    quoted: L.quoted_status_id_str || o.quoted_status_result?.result?.rest_id || null,
    conv: L.conversation_id_str || null,
    lang: L.lang || null,
    media: (L.extended_entities?.media || []).map((m) => m.type).join(',') || null,
  };
}

async function ingest(text, page) {
  let j; try { j = JSON.parse(text); } catch { return 0; }
  const found = new Map(), promoted = new Map();
  walk(j, (o) => {
    const t = tweet(o);
    if (t) found.set(t.id, { ...(found.get(t.id) || {}), ...Object.fromEntries(Object.entries(t).filter(([, v]) => v != null)) });
    if (o.promotedMetadata) { // a timeline item X paid to insert
      let id = null;
      walk(o, (x) => { const tt = tweet(x); if (tt && !id) id = tt.id; });
      const adv = o.promotedMetadata.advertiser_results?.result;
      if (id) promoted.set(id, { advertiser: adv?.core?.screen_name || adv?.legacy?.screen_name || null, disclosure: o.promotedMetadata.disclosureType || null });
    }
  });
  if (!found.size) return 0;
  const keys = [...found.keys()].map((id) => 't:' + id).concat([...promoted.keys()].map((id) => 'a:' + id));
  const old = await chrome.storage.local.get(keys);
  const now = Date.now(), put = {};
  for (const [id, t] of found) {
    const prev = old['t:' + id] || { first_seen: now, seen: 0 };
    put['t:' + id] = { ...prev, ...t, promoted: prev.promoted || promoted.has(id), last_seen: now, seen: prev.seen + 1 };
  }
  for (const [id, p] of promoted) {
    const prev = old['a:' + id] || { first_seen: now, seen: 0 };
    const t = found.get(id) || {};
    put['a:' + id] = { ...prev, id, user: t.user, text: (t.text || prev.text || '').slice(0, 500), ...p, last_seen: now, seen: prev.seen + 1, page };
  }
  await chrome.storage.local.set(put);
  return found.size;
}

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (msg?.kind === 'payload') { ingest(msg.text, msg.page).then((c) => reply({ n: c }), () => reply({ n: 0 })); return true; }
});

async function all(prefix) {
  const s = await chrome.storage.local.get(null);
  return Object.entries(s).filter(([k]) => k.startsWith(prefix)).map(([, v]) => v);
}
const short = (t) => ({ id: t.id, user: t.user, likes: t.likes, bookmarks: t.bookmarks, views: t.views, created: t.created, url: `https://x.com/${t.user}/status/${t.id}`, text: (t.text || '').slice(0, 280) });

self.surf = {
  async stats() {
    const t = await all('t:'), a = await all('a:');
    return { tweets: t.length, users: new Set(t.map((x) => x.user)).size, with_bookmarks: t.filter((x) => x.bookmarks != null).length, promoted: a.length };
  },
  // Replies and quote tweets that got more likes than the tweet they answer.
  async winners(id) {
    const t = await all('t:');
    const orig = t.find((x) => x.id === id);
    const kids = t.filter((x) => (x.reply_to === id || x.quoted === id) && x.id !== id && x.user !== orig?.user);
    const rank = kids.map((x) => ({ ...short(x), kind: x.quoted === id ? 'quote' : 'reply', vs_original: orig?.likes ? +(x.likes / orig.likes).toFixed(2) : null }))
      .sort((a, b) => (b.likes || 0) - (a.likes || 0));
    return { original: orig ? short(orig) : null, seen_replies: kids.filter((x) => x.reply_to === id).length, seen_quotes: kids.filter((x) => x.quoted === id).length, beat_original: rank.filter((x) => orig && x.likes > orig.likes), top: rank.slice(0, 10) };
  },
  // Tweets people save more than they like: bookmarks / likes.
  async bookmarkBait({ minLikes = 30, limit = 25, user = null } = {}) {
    return (await all('t:')).filter((x) => !x.reply_to && !x.promoted && x.bookmarks != null && (x.likes || 0) >= minLikes && (!user || x.user === user))
      .map((x) => ({ ...short(x), ratio: +(x.bookmarks / Math.max(1, x.likes)).toFixed(2) }))
      .sort((a, b) => b.ratio - a.ratio).slice(0, limit);
  },
  async ads() { return (await all('a:')).sort((a, b) => b.seen - a.seen); },
  async tweets({ user = null, limit = 2000 } = {}) { return (await all('t:')).filter((x) => !user || x.user === user).slice(0, limit); },
  async dump() { return { tweets: await all('t:'), ads: await all('a:') }; },
  async clear() { await chrome.storage.local.clear(); return 'cleared'; },
};
