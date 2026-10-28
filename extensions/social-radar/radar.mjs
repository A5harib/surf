#!/usr/bin/env node
// social-radar: drives surf (a5harib profile) and the three agent-made extensions
// (radar-ig, radar-x, radar-yt) to research Moxel's niche, then writes data/report.md.
//
//   node radar.mjs ig-collect [--tags a,b] [--users a,b] [--creators 8] [--scrolls 4]
//   node radar.mjs ig-feed [--scrolls 15]                  sample the home feed for sponsored posts
//   node radar.mjs ig-hooks [--limit 15]                   first 3 seconds: frames + Groq Whisper transcript
//   node radar.mjs ig-screen <code> "<on-screen text>"     save what the frames show (an agent reads the sheet)
//   node radar.mjs x-collect [--users a,b] [--search "q1|q2"] [--scrolls 5]
//   node radar.mjs x-feed [--scrolls 15]                   home feed: promoted tweets + bookmark data
//   node radar.mjs x-winners <tweet url> [--scrolls 6]     the replies and quotes that beat the tweet
//   node radar.mjs yt-collect [--search "q1|q2"] [--watch 5] [--comments 8]
//   node radar.mjs yt-history [--watch 20]                 open videos from your watch history
//   node radar.mjs yt-grep "<words>"                       search every saved transcript
//   node radar.mjs report                                  write data/report.md
//
// Groq key: GROQ_API_KEY, else read from GROQ_ENV_FILE (default: Desktop/html/next/jarvis-web/.env.local). Never printed.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DATA = path.join(HERE, 'data');
fs.mkdirSync(DATA, { recursive: true });

// Seeds from moxel/research: privacy-first analytics, checkout and form conversion, Shopify and indie builders.
const SEED = {
  igTags: ['conversionrateoptimization', 'cro', 'shopifytips', 'ecommercetips', 'webanalytics', 'landingpagedesign'],
  xUsers: ['saviomartin', 'bryantchou', 'Kratik_ag', 'posthog', 'plausiblehq'],
  xSearch: ['checkout conversion', 'form abandonment', 'GA4 confusing', 'privacy analytics'],
  ytSearch: ['shopify checkout conversion rate', 'landing page conversion teardown', 'GA4 explained small business', 'privacy friendly analytics'],
};

// A caption in the niche: conversion, checkout, e-commerce, analytics, funnels, marketing for small stores.
const NICHE = /convers|checkout|\bcart\b|\bcro\b|shopify|e-?com|landing page|funnel|analytics|\bga4\b|website|online store|\bads?\b|marketing|copywrit|email list|\bsaas\b|startup|founder|customers?\b|\bsales\b|dropship/i;

// ---------- surf ----------
const env = { ...process.env, SURF_AGENT: process.env.SURF_AGENT || 'radar' };
function surf(...args) {
  try { return execFileSync('surf', args, { env, encoding: 'utf8', maxBuffer: 512 * 1024 * 1024, timeout: 180000 }).trim(); }
  catch (e) { const out = String(e.stdout || '') + String(e.stderr || ''); throw new Error(`surf ${args[0]} ${args[1] || ''}: ${out.trim().split('\n').pop()}`); }
}
const call = (ext, js) => { const out = surf('ext', 'call', ext, js); try { return JSON.parse(out); } catch { return out; } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function visit(url, scrolls = 3, pause = 2200) {
  try { surf('open', url); } catch (e) { console.log('  skip', url, e.message); return false; }
  await sleep(2500);
  for (let i = 0; i < scrolls; i++) { try { surf('scroll', 'down', '2800'); } catch {} await sleep(pause); }
  return true;
}

// ---------- args ----------
const [cmd, ...rest] = process.argv.slice(2);
const flag = (name, def) => { const i = rest.indexOf('--' + name); return i >= 0 ? rest[i + 1] : def; };
const list = (name, def) => { const v = flag(name); return v ? v.split(/[|,]/).map((s) => s.trim()).filter(Boolean) : def; };
const int = (name, def) => +(flag(name) ?? def);

// ---------- groq ----------
function groqKey() {
  if (process.env.GROQ_API_KEY) return process.env.GROQ_API_KEY;
  const file = process.env.GROQ_ENV_FILE || path.resolve(HERE, '..', '..', '..', 'next', 'jarvis-web', '.env.local');
  const m = fs.readFileSync(file, 'utf8').match(/^GROQ_API_KEY=["']?([^"'\r\n]+)/m);
  if (!m) throw new Error(`GROQ_API_KEY not found in ${file}`);
  return m[1].trim();
}
async function whisper(file) {
  const fd = new FormData();
  fd.append('file', new Blob([fs.readFileSync(file)]), path.basename(file));
  fd.append('model', 'whisper-large-v3-turbo');
  fd.append('response_format', 'verbose_json');
  const r = await fetch('https://api.groq.com/openai/v1/audio/transcriptions', { method: 'POST', headers: { Authorization: `Bearer ${groqKey()}` }, body: fd });
  const j = await r.json();
  if (j.error) throw new Error(`Groq: ${j.error.message}`);
  return { text: (j.text || '').trim(), lang: j.language || null };
}

// ---------- commands ----------
const cmds = {
  async 'ig-collect'() {
    if (flag('tags') !== 'none') for (const t of list('tags', SEED.igTags)) { console.log('tag', t); await visit(`https://www.instagram.com/explore/search/keyword/?q=%23${t}`, int('scrolls', 4)); }
    // Creators who post in the niche most often, skipping ones whose Reels tab was already read.
    // (Ranking by likes picked huge general accounts on the first run.)
    const reels = call('radar-ig', 'return await surf.reels({limit: 5000})');
    const score = {}, done = {};
    for (const r of reels) if (r.user) {
      if (NICHE.test(r.caption || '')) score[r.user] = (score[r.user] || 0) + 1;
      if (r.plays != null) done[r.user] = (done[r.user] || 0) + 1;
    }
    const creators = list('users', Object.entries(score).filter(([u]) => (done[u] || 0) < 3).sort((a, b) => b[1] - a[1]).slice(0, int('creators', 8)).map(([u]) => u));
    for (const u of creators) { console.log('creator', u); await visit(`https://www.instagram.com/${u}/reels/`, int('scrolls', 4)); }
    console.log(call('radar-ig', 'return await surf.stats()'));
  },
  async 'ig-feed'() { await visit('https://www.instagram.com/', int('scrolls', 15), 1800); console.log(call('radar-ig', 'return await surf.stats()')); },

  async 'ig-hooks'() {
    // Niche reels that beat their creator's median the most (x_median), from creators with 3+ reels
    // measured. --all drops the niche filter.
    const reels = call('radar-ig', `return await surf.reels({limit: 5000, user: ${JSON.stringify(flag('user') || null)}})`);
    // Reels-tab items carry no caption, so a creator who posts niche captions makes all their reels count.
    const n = {}, nicheUser = {};
    for (const r of reels) { if (r.plays != null) n[r.user] = (n[r.user] || 0) + 1; if (NICHE.test(r.caption || '')) nicheUser[r.user] = true; }
    const todo = reels.filter((r) => r.plays != null && !r.hook && n[r.user] >= 3 && (rest.includes('--all') || nicheUser[r.user]))
      .sort((a, b) => (b.x_median || 0) - (a.x_median || 0)).slice(0, int('limit', 15));
    console.log(`${todo.length} reels to read`);
    for (const r of todo) {
      let video = r.video;
      const dir = path.join(DATA, 'hooks', r.code);
      try {
        if (!video) { // grid items carry no video URL; the reel page does
          surf('open', `https://www.instagram.com/reel/${r.code}/`); await sleep(3000);
          video = call('radar-ig', `return ((await chrome.storage.local.get('r:${r.code}'))['r:${r.code}'] || {}).video || ''`);
        }
        if (!video) { console.log('  no video', r.code); continue; }
        fs.mkdirSync(dir, { recursive: true });
        const ff = (args) => execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args], { timeout: 90000 });
        ff(['-t', '3', '-i', video, '-vf', 'fps=4/3,scale=360:-2', path.join(dir, 'f%d.jpg'), '-t', '3', '-vn', '-ac', '1', '-ar', '16000', '-b:a', '48k', path.join(dir, 'a.mp3')]);
        ff(['-i', path.join(dir, 'f%d.jpg'), '-vf', 'tile=4x1', '-frames:v', '1', path.join(dir, 'sheet.jpg')]);
        const w = await whisper(path.join(dir, 'a.mp3'));
        const hook = { said: w.text, lang: w.lang, sheet: path.join(dir, 'sheet.jpg'), at: Date.now() };
        call('radar-ig', `return await surf.setHook(${JSON.stringify(r.code)}, ${JSON.stringify(hook)})`);
        console.log(`  ${r.code} ${r.user} ${r.plays} plays | "${w.text.slice(0, 80)}"`);
      } catch (e) { console.log('  fail', r.code, e.message.split('\n')[0]); }
    }
  },
  async 'ig-screen'() {
    const [code, text] = rest;
    const rec = call('radar-ig', `return (await chrome.storage.local.get('r:${code}'))['r:${code}']`);
    if (!rec?.hook) throw new Error('run ig-hooks for that reel first');
    console.log(call('radar-ig', `return await surf.setHook(${JSON.stringify(code)}, ${JSON.stringify({ ...rec.hook, screen: text })})`));
  },

  async 'x-collect'() {
    for (const u of list('users', SEED.xUsers)) { console.log('user', u); await visit(`https://x.com/${u}`, int('scrolls', 5)); }
    for (const q of list('search', SEED.xSearch)) { console.log('search', q); await visit(`https://x.com/search?q=${encodeURIComponent(q)}&src=typed_query&f=top`, int('scrolls', 5)); }
    console.log(call('radar-x', 'return await surf.stats()'));
  },
  async 'x-feed'() { await visit('https://x.com/home', int('scrolls', 15), 1800); console.log(call('radar-x', 'return await surf.stats()')); },
  async 'x-winners'() {
    const url = rest[0];
    const id = (url || '').match(/status\/(\d+)/)?.[1];
    if (!id) throw new Error('give a tweet URL: node radar.mjs x-winners https://x.com/user/status/123');
    const base = url.split('?')[0].replace(/\/(quotes|retweets|likes)$/, '');
    await visit(base, int('scrolls', 6), 1800);
    await visit(base + '/quotes', int('scrolls', 6), 1800);
    const w = call('radar-x', `return await surf.winners(${JSON.stringify(id)})`);
    const saved = path.join(DATA, 'winners.json');
    const all = fs.existsSync(saved) ? JSON.parse(fs.readFileSync(saved, 'utf8')) : {};
    all[id] = { ...w, at: Date.now() };
    fs.writeFileSync(saved, JSON.stringify(all, null, 2));
    console.log(`original: @${w.original?.user} ${w.original?.likes} likes | seen ${w.seen_replies} replies, ${w.seen_quotes} quotes | ${w.beat_original.length} beat it`);
    for (const t of w.top.slice(0, 8)) console.log(`  ${t.kind} @${t.user} ${t.likes} likes (${t.vs_original}x) | ${t.text.replace(/\s+/g, ' ').slice(0, 110)}`);
  },

  async 'yt-collect'() {
    for (const q of list('search', SEED.ytSearch)) { console.log('search', q); await visit(`https://www.youtube.com/results?search_query=${encodeURIComponent(q)}`, 2); }
    const vids = call('radar-yt', 'return await surf.videos()').filter((v) => v.title && !v.watched).sort((a, b) => (b.views || 0) - (a.views || 0)).slice(0, int('watch', 5));
    for (const v of vids) { console.log('watch', v.id, v.title.slice(0, 60)); await visit(`https://www.youtube.com/watch?v=${v.id}`, int('comments', 8), 1600); }
    console.log(call('radar-yt', 'return await surf.stats()'));
  },
  async 'yt-history'() {
    await visit('https://www.youtube.com/feed/history', 4);
    const ids = surf('eval', 'return [...new Set([...document.querySelectorAll("a[href*=\\"watch?v=\\"]")].map(a=>new URL(a.href).searchParams.get("v")).filter(Boolean))].join(",")').split(',').filter(Boolean).slice(0, int('watch', 20));
    for (const id of ids) { console.log('watch', id); await visit(`https://www.youtube.com/watch?v=${id}`, 1, 1500); }
    console.log(call('radar-yt', 'return await surf.stats()'));
  },
  async 'yt-grep'() {
    for (const h of call('radar-yt', `return await surf.search(${JSON.stringify(rest.join(' '))}, {limit: 40})`)) console.log(`${h.at}  ${h.video.slice(0, 50)}  ${h.url}\n      ${h.text}`);
  },

  async report() { fs.writeFileSync(path.join(DATA, 'report.md'), buildReport()); console.log('wrote', path.join(DATA, 'report.md')); },
};

// ---------- report ----------
const median = (a) => { const s = a.filter((x) => x != null && x > 0).sort((x, y) => x - y); return s.length ? s[Math.floor(s.length / 2)] : null; };
const clip = (s, n) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, n);
const md = (s) => clip(s, 400).replace(/\|/g, '\\|');
const TZ = Intl.DateTimeFormat().resolvedOptions().timeZone;
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

// Lift = this post's number / the same account's median. Removes "big accounts win" from timing and hook tables.
function lift(rows, key, val) {
  const by = {};
  for (const r of rows) (by[r[key]] ||= []).push(val(r));
  return rows.map((r) => { const m = median(by[r[key]]); return { ...r, lift: m && val(r) ? val(r) / m : null, n_account: by[r[key]].length }; });
}

function buildReport() {
  const ig = call('radar-ig', 'return await surf.dump()');
  const x = call('radar-x', 'return await surf.dump()');
  const yt = call('radar-yt', 'return await surf.dump()');
  const out = [`# Social radar: Moxel niche`, ``, `Generated ${new Date().toISOString().slice(0, 16)} (${TZ}). Lift means a post's number divided by the same account's median, so big accounts do not dominate.`, ``];

  // 1. Instagram hook genome
  const reels = lift(ig.posts.filter((r) => r.plays != null && (r.type === 'clips' || r.video)), 'user', (r) => r.plays);
  // Only creators who post niche captions; the rest are listed as a count.
  const nicheUser = {};
  for (const p of ig.posts) if (NICHE.test(p.caption || '')) nicheUser[p.user] = true;
  const allHooked = reels.filter((r) => r.hook);
  const hooked = allHooked.filter((r) => nicheUser[r.user]).sort((a, b) => (b.lift || 0) - (a.lift || 0));
  const spoken = (s) => (s || '').trim().split(/\s+/).filter((w) => /\w{2,}/.test(w)).length >= 3;
  out.push(`## Instagram hook genome (first 3 seconds)`, ``, `${reels.length} reels with play counts from ${new Set(reels.map((r) => r.user)).size} creators. ${hooked.length} niche hooks read (${allHooked.length - hooked.length} off-niche left out).`, ``);
  if (hooked.length) {
    out.push(`| Lift | Plays | Creator | Said in 0-3s | On screen | Reel |`, `|---|---|---|---|---|---|`);
    for (const r of hooked) out.push(`| ${r.lift?.toFixed(1) ?? '-'}x | ${r.plays} | @${r.user} | ${spoken(r.hook.said) ? md(r.hook.said) : '(music or no speech)'} | ${md(r.hook.screen || '(not read yet)')} | [${r.code}](https://www.instagram.com/reel/${r.code}/) |`);
    out.push('');
  }

  // 2. X reply that won
  const wf = path.join(DATA, 'winners.json');
  out.push(`## X: the reply that won`, ``);
  if (fs.existsSync(wf)) {
    for (const w of Object.values(JSON.parse(fs.readFileSync(wf, 'utf8')))) {
      if (!w.original) continue;
      out.push(`**@${w.original.user}** (${w.original.likes} likes): ${md(clip(w.original.text, 160))} [link](${w.original.url})`, ``);
      out.push(`Seen ${w.seen_replies} replies and ${w.seen_quotes} quotes. ${w.beat_original.length} beat the original.`, ``);
      for (const t of w.top.slice(0, 5)) out.push(`- ${t.kind} @${t.user}, ${t.likes} likes (${t.vs_original}x): ${md(clip(t.text, 200))} [link](${t.url})`);
      out.push('');
    }
  } else out.push(`None yet. Run: node radar.mjs x-winners <tweet url>`, ``);

  // 3. YouTube grep (summary; the search itself is interactive)
  out.push(`## YouTube: grep your YouTube`, ``, `${yt.transcripts.length} transcripts saved. Search them: \`node radar.mjs yt-grep "checkout form"\` or \`surf ext call radar-yt "return await surf.search('checkout form')"\`.`, ``);

  // 4. YouTube thumbnail spy
  const tests = yt.videos.filter((v) => new Set((v.thumbs || []).map((t) => t.hash + '|' + t.title)).size > 1);
  out.push(`## YouTube: thumbnail and title tests`, ``, `${tests.length} of ${yt.videos.length} videos were shown with more than one thumbnail or title.`, ``);
  for (const v of tests) {
    out.push(`- [${md(v.title || v.id)}](https://www.youtube.com/watch?v=${v.id}) (${v.channel || '?'})`);
    for (const t of v.thumbs) out.push(`  - ${t.hash}: "${md(t.title)}" seen ${t.seen}x, first ${new Date(t.first).toISOString().slice(0, 10)} ([image](${t.url}))`);
  }
  out.push('');

  // 5. X bookmark bait
  const tw = x.tweets.filter((t) => !t.reply_to && !t.promoted && t.bookmarks != null && (t.likes || 0) >= 30);
  const bait = tw.map((t) => ({ ...t, ratio: t.bookmarks / Math.max(1, t.likes) })).sort((a, b) => b.ratio - a.ratio).slice(0, 15);
  out.push(`## X: bookmark bait (saved more than liked)`, ``, `From ${tw.length} original tweets with 30+ likes. Ratio = bookmarks / likes.`, ``, `| Ratio | Bookmarks | Likes | Who | Tweet |`, `|---|---|---|---|---|`);
  for (const t of bait) out.push(`| ${t.ratio.toFixed(2)} | ${t.bookmarks} | ${t.likes} | @${t.user} | [${md(clip(t.text, 140))}](https://x.com/${t.user}/status/${t.id}) |`);
  out.push('');

  // 6. YouTube timestamp crowd
  out.push(`## YouTube: timestamp crowd`, ``);
  const crowd = [];
  for (const v of yt.videos.filter((v) => v.watched)) {
    const c = call('radar-yt', `return await surf.crowd(${JSON.stringify(v.id)})`);
    if (c.with_timestamps) crowd.push({ v, c });
  }
  if (!crowd.length) out.push(`No timestamped comments yet. They show up on longer videos with busy comment sections.`, ``);
  for (const { v, c } of crowd.sort((a, b) => b.c.with_timestamps - a.c.with_timestamps).slice(0, 10)) {
    out.push(`**${md(v.title)}** (${c.with_timestamps} timestamps in ${c.comments} comments)`);
    for (const m of c.moments.slice(0, 4)) out.push(`- [${m.at}](${m.url}) ${m.mentions} mention${m.mentions > 1 ? 's' : ''}, ${m.likes} likes: ${md(clip(m.sample, 140))}`);
    out.push('');
  }

  // 7. Hook swipe file across platforms
  out.push(`## Hook swipe file (all three)`, ``, `Openers ranked by lift against the same account's median.`, ``, `| Platform | Lift | Who | Opener |`, `|---|---|---|---|`);
  const xLift = lift(x.tweets.filter((t) => !t.reply_to && !t.promoted && t.likes != null), 'user', (t) => t.likes);
  const ytVids = Object.fromEntries(yt.videos.map((v) => [v.id, v]));
  const ytOpen = lift(yt.transcripts.map((t) => ({ id: t.id, channel: ytVids[t.id]?.channel, views: ytVids[t.id]?.views, opener: t.segs.filter((s) => s[0] < 15).map((s) => s[1]).join(' ') })).filter((r) => r.channel), 'channel', (r) => r.views);
  const swipe = [
    // Song lyrics come back as "speech" too; keep spoken openers in the audience's languages.
    ...hooked.filter((r) => (spoken(r.hook.said) && /english|urdu|hindi/i.test(r.hook.lang || '')) || r.hook.screen).map((r) => ({ p: 'Instagram', lift: r.lift, who: '@' + r.user, text: (spoken(r.hook.said) ? r.hook.said : '') + (r.hook.screen ? ` [screen: ${r.hook.screen}]` : ''), url: `https://www.instagram.com/reel/${r.code}/` })),
    ...xLift.filter((t) => t.n_account >= 3).map((t) => ({ p: 'X', lift: t.lift, who: '@' + t.user, text: t.text.split('\n')[0], url: `https://x.com/${t.user}/status/${t.id}` })),
    ...ytOpen.map((r) => ({ p: 'YouTube', lift: r.lift, who: r.channel, text: r.opener, url: `https://www.youtube.com/watch?v=${r.id}` })),
  ].filter((s) => s.lift != null && s.text).sort((a, b) => b.lift - a.lift).slice(0, 30);
  for (const s of swipe) out.push(`| ${s.p} | ${s.lift.toFixed(1)}x | ${md(s.who)} | [${md(clip(s.text, 160))}](${s.url}) |`);
  out.push('');

  // 8. Ad mirror
  out.push(`## Ad mirror`, ``, `Sponsored posts the agent was shown, most repeated first. An ad that keeps running is usually one that works.`, ``);
  const ads = [
    ...ig.ads.map((a) => ({ p: 'Instagram', who: a.advertiser || a.user, seen: a.seen, text: a.caption, cta: a.cta, url: `https://www.instagram.com/p/${a.code}/`, first: a.first_seen, last: a.last_seen })),
    ...x.ads.map((a) => ({ p: 'X', who: a.advertiser || a.user, seen: a.seen, text: a.text, cta: a.disclosure, url: a.user ? `https://x.com/${a.user}/status/${a.id}` : '', first: a.first_seen, last: a.last_seen })),
  ].sort((a, b) => b.seen - a.seen);
  out.push(`| Platform | Advertiser | Times shown | Days running (seen) | Copy |`, `|---|---|---|---|---|`);
  for (const a of ads.slice(0, 40)) out.push(`| ${a.p} | ${md(a.who)} | ${a.seen} | ${Math.max(1, Math.round((a.last - a.first) / 864e5))} | [${md(clip(a.text, 150))}](${a.url}) |`);
  out.push('');

  // 9. Win windows
  out.push(`## Win windows (when posts beat their account's median)`, ``, `Times in ${TZ}. Cells show the median lift and the post count. Blank means fewer than 3 posts. YouTube often gives only a date, not a time, so its table stays thin.`, ``);
  const when = [
    ...reels.filter((r) => r.taken_at && r.lift).map((r) => ({ p: 'Instagram', t: r.taken_at * 1000, lift: r.lift })),
    ...xLift.filter((t) => t.created && t.lift).map((t) => ({ p: 'X', t: t.created * 1000, lift: t.lift })),
    ...lift(yt.videos.filter((v) => v.published && /T/.test(v.published) && v.views), 'channel', (v) => v.views).filter((v) => v.lift).map((v) => ({ p: 'YouTube', t: Date.parse(v.published), lift: v.lift })),
  ];
  for (const p of ['Instagram', 'X', 'YouTube']) {
    const rows = when.filter((w) => w.p === p);
    out.push(`### ${p} (${rows.length} posts)`, ``, `| Day | 00-04 | 04-08 | 08-12 | 12-16 | 16-20 | 20-24 |`, `|---|---|---|---|---|---|---|`);
    for (let d = 0; d < 7; d++) {
      const cells = [];
      for (let b = 0; b < 6; b++) {
        const hit = rows.filter((w) => { const dt = new Date(w.t); return dt.getDay() === d && Math.floor(dt.getHours() / 4) === b; });
        cells.push(hit.length >= 3 ? `${median(hit.map((w) => w.lift)).toFixed(1)}x (${hit.length})` : '');
      }
      out.push(`| ${DAYS[d]} | ${cells.join(' | ')} |`);
    }
    out.push('');
  }
  return out.join('\n');
}

if (!cmds[cmd]) { console.log(fs.readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').slice(1, 17).map((l) => l.replace(/^\/\/ ?/, '')).join('\n')); process.exit(cmd ? 1 : 0); }
cmds[cmd]().catch((e) => { console.error('error:', e.message); process.exit(1); });
