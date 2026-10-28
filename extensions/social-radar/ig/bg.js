// radar-ig background worker. Parses what the page loaded into reel and ad records.
// Agents read them with:  surf ext call radar-ig "return await surf.stats()"
// Records live in chrome.storage.local: "r:<shortcode>" for posts and reels, "a:<shortcode>" for sponsored ones.

function walk(o, fn, d = 0) {
  if (!o || typeof o !== 'object' || d > 80) return;
  if (Array.isArray(o)) { for (const x of o) walk(x, fn, d + 1); return; }
  fn(o);
  for (const k in o) walk(o[k], fn, d + 1);
}

function parse(text) {
  const t = text.replace(/^for \(;;\);/, '').trim();
  try { return JSON.parse(t); } catch {}
  // Some endpoints stream several JSON objects separated by newlines.
  const out = [];
  for (const line of t.split('\n')) { try { out.push(JSON.parse(line)); } catch {} }
  return out.length ? out : null;
}

const num = (...v) => { for (const x of v) if (typeof x === 'number' && isFinite(x)) return x; return null; };

function media(o) {
  // Grid items (a creator's Reels tab) carry play_count but no taken_at, so either is enough.
  if (typeof o.code !== 'string' || !/^[\w-]{8,}$/.test(o.code) || (typeof o.taken_at !== 'number' && o.product_type == null && o.media_type == null)) return null;
  const vids = Array.isArray(o.video_versions) ? o.video_versions.filter((v) => v && v.url) : [];
  const small = vids.slice().sort((a, b) => (a.width || 9999) - (b.width || 9999))[0];
  const music = o.clips_metadata?.music_info?.music_asset_info;
  const orig = o.clips_metadata?.original_sound_info;
  const ad = !!(o.ad_id || o.is_ad === true || o.ad_action || o.ad_header_style != null || o.ad_metadata?.length);
  return {
    code: o.code,
    user: o.user?.username || o.owner?.username || null,
    followers: num(o.user?.follower_count, o.owner?.edge_followed_by?.count),
    taken_at: o.taken_at,
    type: o.product_type || (vids.length ? 'video' : o.media_type === 8 ? 'carousel' : 'photo'),
    plays: num(o.play_count, o.ig_play_count, o.view_count, o.video_view_count),
    likes: num(o.like_count, o.edge_media_preview_like?.count),
    comments: num(o.comment_count, o.edge_media_to_comment?.count),
    caption: (o.caption?.text || o.edge_media_to_caption?.edges?.[0]?.node?.text || '').slice(0, 2200),
    audio: music ? `${music.title} - ${music.display_artist}` : orig ? `original: ${orig.original_audio_title || orig.ig_artist?.username || ''}` : null,
    audio_id: music?.audio_cluster_id || orig?.audio_asset_id || null,
    duration: num(o.video_duration),
    video: small?.url || null,
    ad,
    advertiser: ad ? (o.user?.username || null) : null,
    cta: ad ? (o.link_text || o.ad_action || o.overlay_text || null) : null,
    paid_partner: !!o.is_paid_partnership,
  };
}

let samples = [];
async function ingest(text, page) {
  if (/"ad_id":"\d/.test(text) || text.includes('play_count')) samples = [...samples.slice(-4), text.slice(0, 3e6)];
  const j = parse(text);
  if (!j) return 0;
  const found = new Map();
  // Feed ads come wrapped: node.ad = { ad_id, ad_title, items: [the post] }. The post itself looks normal.
  const adOf = new Map();
  walk(j, (o) => {
    if (typeof o.ad_id === 'string' && o.ad_id && Array.isArray(o.items)) {
      const info = { advertiser: o.ad_title || o.display_fb_page_name || null, label: o.label || 'Sponsored' };
      walk(o.items, (x) => { if (typeof x.code === 'string') adOf.set(x.code, info); });
    }
    const m = media(o);
    if (m) found.set(m.code, { ...(found.get(m.code) || {}), ...Object.fromEntries(Object.entries(m).filter(([, v]) => v != null)) });
  });
  for (const [code, info] of adOf) { const m = found.get(code); if (m) Object.assign(m, { ad: true, advertiser: info.advertiser || m.user, cta: m.cta || info.label }); }
  if (!found.size) return 0;
  const keys = [...found.values()].map((m) => (m.ad ? 'a:' : 'r:') + m.code);
  const old = await chrome.storage.local.get(keys);
  const now = Date.now();
  const put = {};
  for (const m of found.values()) {
    const k = (m.ad ? 'a:' : 'r:') + m.code;
    const prev = old[k] || { first_seen: now, seen: 0 };
    const rec = { ...prev, ...m, last_seen: now, seen: (prev.seen || 0) + 1, page: page || prev.page };
    if (prev.hook) rec.hook = prev.hook; // results written back by the hook genome script
    put[k] = rec;
  }
  await chrome.storage.local.set(put);
  return found.size;
}

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (msg?.kind === 'payload') { ingest(msg.text, msg.page).then((n) => reply({ n }), () => reply({ n: 0 })); return true; }
});

async function all(prefix) {
  const s = await chrome.storage.local.get(null);
  return Object.entries(s).filter(([k]) => k.startsWith(prefix)).map(([, v]) => v);
}

const median = (a) => { const s = a.filter((x) => x != null).sort((x, y) => x - y); return s.length ? s[Math.floor(s.length / 2)] : null; };

self.surf = {
  async stats() {
    const r = await all('r:'), a = await all('a:');
    return { posts: r.length, reels: r.filter((x) => x.video).length, with_plays: r.filter((x) => x.plays != null).length, users: new Set(r.map((x) => x.user)).size, hooks_done: r.filter((x) => x.hook).length, ads: a.length };
  },
  // Reels with how far each beats its creator's median plays (x_median).
  async reels({ user, limit = 1000, minPlays = 0 } = {}) {
    const isReel = (x) => x.type === 'clips' || !!x.video;
    let r = (await all('r:')).filter((x) => isReel(x) && (!user || x.user === user));
    const byUser = {};
    for (const x of r) (byUser[x.user] ||= []).push(x.plays);
    r = r.filter((x) => (x.plays || 0) >= minPlays).map((x) => ({ ...x, x_median: x.plays && median(byUser[x.user]) ? +(x.plays / median(byUser[x.user])).toFixed(2) : null }));
    return r.sort((a, b) => (b.plays || 0) - (a.plays || 0)).slice(0, limit);
  },
  async needHooks(limit = 30, user = null) {
    // Reels with a play count and no hook yet. video may be null (grid items): open instagram.com/reel/<code>/ to get it.
    return (await all('r:')).filter((x) => (x.type === 'clips' || x.video) && x.plays != null && !x.hook && (!user || x.user === user)).sort((a, b) => (b.plays || 0) - (a.plays || 0)).slice(0, limit).map((x) => ({ code: x.code, user: x.user, plays: x.plays, video: x.video || null }));
  },
  async setHook(code, hook) {
    const k = 'r:' + code;
    const { [k]: rec } = await chrome.storage.local.get(k);
    if (!rec) return 'no such reel';
    await chrome.storage.local.set({ [k]: { ...rec, hook } });
    return 'ok';
  },
  async ads() {
    return (await all('a:')).sort((a, b) => b.seen - a.seen).map(({ code, advertiser, caption, cta, seen, first_seen, last_seen, type, paid_partner }) => ({ code, advertiser, caption: (caption || '').slice(0, 300), cta, seen, first_seen, last_seen, type, paid_partner }));
  },
  samples() { return samples; },
  async dump() { return { posts: await all('r:'), ads: await all('a:') }; },
  async clear() { await chrome.storage.local.clear(); return 'cleared'; },
};
