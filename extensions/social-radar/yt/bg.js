// radar-yt background worker.
//   v:<id>  video: title, channel, views, publish date, and every thumbnail+title variant seen (by image hash)
//   x:<id>  transcript segments [[seconds, text], ...] for videos opened in the tab
//   c:<id>  comments seen on that video's page
// Agents:  surf ext call radar-yt "return await surf.search('checkout')"

function walk(o, fn, d = 0) {
  if (!o || typeof o !== 'object' || d > 120) return;
  if (Array.isArray(o)) { for (const x of o) walk(x, fn, d + 1); return; }
  fn(o);
  for (const k in o) walk(o[k], fn, d + 1);
}
const txt = (t) => (t == null ? null : typeof t === 'string' ? t : t.simpleText || t.content || (t.runs || []).map((r) => r.text).join('') || null);
const count = (s) => {
  if (s == null) return null;
  const m = String(s).replace(/,/g, '').match(/([\d.]+)\s*([KMB])?/i);
  if (!m) return null;
  return Math.round(parseFloat(m[1]) * ({ k: 1e3, m: 1e6, b: 1e9 }[(m[2] || '').toLowerCase()] || 1));
};
const vidOf = (page) => { try { const u = new URL(page); return u.searchParams.get('v') || (u.pathname.match(/^\/shorts\/([\w-]{11})/) || [])[1] || null; } catch { return null; } };

// Thumbnail variants: YouTube's Test & Compare serves test images as hqdefault_custom_1.jpg,
// _custom_2 ... (seen live on 5rOIS7GHD5Y). Size versions (hq720, maxresdefault, mqdefault) are the
// same image, so the variant key is the custom number, or "main". Title tests show up as new titles.
async function thumbHash(url) {
  const m = url.split('?')[0].match(/_custom_(\d+)\./);
  return m ? 'custom_' + m[1] : 'main';
}

function cards(j) {
  const out = [];
  walk(j, (o) => {
    if (typeof o.videoId === 'string' && o.videoId.length === 11 && o.thumbnail?.thumbnails?.length && (o.title || o.headline)) {
      out.push({ id: o.videoId, title: txt(o.title) || txt(o.headline), thumb: o.thumbnail.thumbnails.at(-1).url, channel: txt(o.ownerText) || txt(o.shortBylineText) || txt(o.longBylineText), views: count(txt(o.viewCountText)), age: txt(o.publishedTimeText) });
    } else if (o.contentId && o.contentType === 'LOCKUP_CONTENT_TYPE_VIDEO') {
      const src = o.contentImage?.thumbnailViewModel?.image?.sources;
      const meta = o.metadata?.lockupMetadataViewModel;
      const rows = (meta?.metadata?.contentMetadataViewModel?.metadataRows || []).flatMap((r) => (r.metadataParts || []).map((p) => p.text?.content)).filter(Boolean);
      if (src?.length) out.push({ id: o.contentId, title: meta?.title?.content || null, thumb: src.at(-1).url, channel: rows[0] || null, views: count(rows.find((r) => /view/i.test(r))), age: rows.find((r) => /ago/i.test(r)) || null });
    }
  });
  return out;
}

async function ingest(text, page, tabId, url) {
  if (/\/api\/timedtext/.test(url || '')) return saveCaptions(url, text);
  let j; try { j = JSON.parse(text); } catch { return 0; }
  const now = Date.now();
  const put = {};
  const get = async (k) => put[k] || (await chrome.storage.local.get(k))[k];

  // The video playing in the tab.
  const vd = j.videoDetails;
  if (vd?.videoId) {
    const k = 'v:' + vd.videoId;
    const prev = (await get(k)) || { id: vd.videoId, thumbs: [], first_seen: now };
    const mf = j.microformat?.playerMicroformatRenderer;
    const tracks = j.captions?.playerCaptionsTracklistRenderer?.captionTracks || [];
    put[k] = { ...prev, title: vd.title, channel: vd.author, channelId: vd.channelId, views: count(vd.viewCount), length: +vd.lengthSeconds || null, published: mf?.publishDate || prev.published || null, description: (vd.shortDescription || '').slice(0, 1500), watched: true, captions: tracks.map((t) => t.languageCode + (t.kind === 'asr' ? '(auto)' : '')).join(','), last_seen: now };
  }

  // Thumbnail and title variants from every list on the page.
  for (const c of cards(j)) {
    const h = await thumbHash(c.thumb);
    if (!h) continue;
    const k = 'v:' + c.id;
    const prev = (await get(k)) || { id: c.id, thumbs: [], first_seen: now };
    const thumbs = prev.thumbs.slice();
    const t = thumbs.find((x) => x.hash === h && x.title === c.title);
    if (t) { t.last = now; t.seen++; } else thumbs.push({ hash: h, title: c.title, url: c.thumb, first: now, last: now, seen: 1 });
    put[k] = { ...prev, title: prev.title || c.title, channel: prev.channel || c.channel, views: c.views ?? prev.views ?? null, age: c.age || prev.age || null, thumbs, last_seen: now };
  }

  // Comments (new entity format and the older renderer).
  const vid = vidOf(page);
  if (vid) {
    const found = {};
    walk(j, (o) => {
      const p = o.commentEntityPayload;
      if (p?.properties?.commentId) found[p.properties.commentId] = { text: p.properties.content?.content || '', likes: count(p.toolbar?.likeCountNotliked) || 0, author: p.author?.displayName || null, when: p.properties.publishedTime || null };
      if (o.commentRenderer?.commentId) { const r = o.commentRenderer; found[r.commentId] = { text: txt(r.contentText) || '', likes: count(txt(r.voteCount)) || 0, author: txt(r.authorText), when: txt(r.publishedTimeText) }; }
    });
    if (Object.keys(found).length) {
      const k = 'c:' + vid;
      put[k] = { ...((await get(k)) || {}), ...found };
    }
  }

  if (Object.keys(put).length) await chrome.storage.local.set(put);
  return Object.keys(put).length;
}

// Captions as the player fetched them: json3 (events[].segs[].utf8) or XML (<text start="">).
async function saveCaptions(url, text) {
  const u = new URL(url);
  const id = u.searchParams.get('v');
  if (!id || !text) return 0;
  const segs = [];
  try {
    for (const e of JSON.parse(text).events || []) {
      const t = (e.segs || []).map((s) => s.utf8).join('').replace(/\s+/g, ' ').trim();
      if (t) segs.push([Math.round((e.tStartMs || 0) / 1000), t]);
    }
  } catch {
    for (const m of text.matchAll(/<(?:text|p)[^>]*?(?:start="([\d.]+)"|t="(\d+)")[^>]*>([\s\S]*?)<\/(?:text|p)>/g)) {
      const t = m[3].replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/\s+/g, ' ').trim();
      if (t) segs.push([m[1] ? Math.round(+m[1]) : Math.round(+m[2] / 1000), t]);
    }
  }
  // Auto captions repeat lines as they roll; drop exact repeats of the previous line.
  const clean = segs.filter((s, i) => i === 0 || s[1] !== segs[i - 1][1]);
  if (!clean.length) return 0;
  await chrome.storage.local.set({ ['x:' + id]: { id, lang: u.searchParams.get('lang') || null, auto: u.searchParams.get('kind') === 'asr' || u.searchParams.get('caps') === 'asr', segs: clean, saved: Date.now() } });
  return clean.length;
}

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (msg?.kind === 'payload') { ingest(msg.text, msg.page, sender.tab?.id, msg.url).then((n) => reply({ n }), () => reply({ n: 0 })); return true; }
});

async function all(prefix) {
  const s = await chrome.storage.local.get(null);
  return Object.entries(s).filter(([k]) => k.startsWith(prefix)).map(([k, v]) => [k.slice(prefix.length), v]);
}
const link = (id, t) => `https://www.youtube.com/watch?v=${id}${t ? `&t=${t}s` : ''}`;
const mmss = (t) => `${Math.floor(t / 60)}:${String(t % 60).padStart(2, '0')}`;
const TS = /(?<![\d:])(?:(\d{1,2}):)?(\d{1,2}):(\d{2})(?![\d:])/g;

self.surf = {
  async stats() {
    const v = await all('v:'), x = await all('x:'), c = await all('c:');
    return { videos: v.length, watched: v.filter(([, r]) => r.watched).length, transcripts: x.length, thumb_variants: v.filter(([, r]) => new Set(r.thumbs.map((t) => t.hash)).size > 1).length, comment_videos: c.length, comments: c.reduce((n, [, r]) => n + Object.keys(r).length, 0) };
  },
  // grep across every transcript saved. Words are matched within a 2-segment window.
  async search(q, { limit = 30 } = {}) {
    const words = q.toLowerCase().split(/\s+/).filter(Boolean);
    const vids = Object.fromEntries(await all('v:'));
    const hits = [];
    for (const [id, x] of await all('x:')) {
      for (let i = 0; i < x.segs.length; i++) {
        const win = (x.segs[i][1] + ' ' + (x.segs[i + 1]?.[1] || '')).toLowerCase();
        if (words.every((w) => win.includes(w))) { hits.push({ video: vids[id]?.title || id, channel: vids[id]?.channel || null, at: mmss(x.segs[i][0]), url: link(id, x.segs[i][0]), text: x.segs[i][1] + ' ' + (x.segs[i + 1]?.[1] || '') }); i++; }
      }
    }
    return hits.slice(0, limit);
  },
  // Videos shown with more than one thumbnail image or title.
  async thumbs({ all: everything = false } = {}) {
    return (await all('v:')).map(([, r]) => r).filter((r) => everything || new Set(r.thumbs.map((t) => t.hash + '|' + t.title)).size > 1)
      .map((r) => ({ id: r.id, channel: r.channel, url: link(r.id), variants: r.thumbs.map((t) => ({ hash: t.hash, title: t.title, seen: t.seen, first: new Date(t.first).toISOString().slice(0, 16), thumb: t.url })) }));
  },
  // Timestamps viewers type in comments, clustered within 10s and ranked by mentions, then likes.
  async crowd(id) {
    const c = (await chrome.storage.local.get('c:' + id))['c:' + id] || {};
    const marks = [];
    // A comment with 3+ times is a chapter list (often AI-made), not a viewer pointing at a moment.
    for (const r of Object.values(c)) if ([...r.text.matchAll(TS)].length <= 2) for (const m of r.text.matchAll(TS)) marks.push({ t: (+(m[1] || 0)) * 3600 + +m[2] * 60 + +m[3], likes: r.likes, text: r.text.slice(0, 160) });
    marks.sort((a, b) => a.t - b.t);
    const groups = [];
    for (const m of marks) { const g = groups.at(-1); if (g && m.t - g.start <= 10) { g.items.push(m); } else groups.push({ start: m.t, items: [m] }); }
    return { comments: Object.keys(c).length, with_timestamps: marks.length, moments: groups.map((g) => ({ at: mmss(g.start), url: link(id, g.start), mentions: g.items.length, likes: g.items.reduce((n, x) => n + x.likes, 0), sample: g.items.sort((a, b) => b.likes - a.likes)[0].text })).sort((a, b) => b.mentions - a.mentions || b.likes - a.likes).slice(0, 15) };
  },
  // The opening line of each saved transcript, for the hook swipe file.
  async openers() {
    const vids = Object.fromEntries(await all('v:'));
    return (await all('x:')).map(([id, x]) => ({ id, url: link(id), channel: vids[id]?.channel, title: vids[id]?.title, views: vids[id]?.views, published: vids[id]?.published, opener: x.segs.filter((s) => s[0] < 15).map((s) => s[1]).join(' ').slice(0, 400) }));
  },
  async videos() { return (await all('v:')).map(([, r]) => ({ id: r.id, title: r.title, channel: r.channel, views: r.views, published: r.published, age: r.age, watched: !!r.watched })); },
  async dump() { return { videos: (await all('v:')).map(([, r]) => r), transcripts: (await all('x:')).map(([, r]) => r) }; },
  async clear() { await chrome.storage.local.clear(); return 'cleared'; },
};
