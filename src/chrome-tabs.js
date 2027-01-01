// The tabs a person had open when they closed the Surf window. That window runs without a debug port, so nobody
// watched it; Chrome's own files (SNSS: a log of commands) are the only record. Closing the last window moves its
// tabs to the "recently closed" file (Tabs_*); after a crash they are still in the session file (Session_*).
import fs from 'node:fs';
import path from 'node:path';

function* commands(buf) {
  if (buf.length < 8 || buf.toString('latin1', 0, 4) !== 'SNSS') return;
  for (let o = 8; o + 3 <= buf.length;) {
    const size = buf.readUInt16LE(o), p = o + 3, end = o + 2 + size;
    if (!size || end > buf.length) return;
    yield { id: buf[o + 2], int: (at) => (p + at + 4 <= end ? buf.readInt32LE(p + at) : 0), str: (at, len) => (len > 0 && p + at + len <= end ? buf.toString('utf8', p + at, p + at + len) : '') };
    o = end;
  }
}
// A page visit: payload size, tab, index, url length, url.
const visit = (t, c) => { const u = c.str(16, c.int(12)); if (u) t.urls.set(c.int(8), u); };
const urlsOf = (tabs) => tabs.map((t) => t.urls.get(t.sel) || [...t.urls.values()].at(-1)).filter((u) => /^https?:/i.test(u || ''));

export function parseSession(buf) {
  const tabs = new Map(), tab = (id) => { let t = tabs.get(id); if (!t) tabs.set(id, t = { urls: new Map(), sel: -1, at: 0, win: 0 }); return t; };
  const winGone = new Set();
  for (const c of commands(buf)) {
    if (c.id === 0) tab(c.int(4)).win = c.int(0);
    else if (c.id === 2) tab(c.int(0)).at = c.int(4);
    else if (c.id === 6) visit(tab(c.int(4)), c);
    else if (c.id === 7) tab(c.int(0)).sel = c.int(4);
    else if (c.id === 16) tabs.delete(c.int(0));
    else if (c.id === 17) winGone.add(c.int(0));
  }
  return urlsOf([...tabs.values()].filter((t) => !winGone.has(t.win)).sort((a, b) => a.win - b.win || a.at - b.at));
}

// The last thing closed: a window with its tabs, or a window of one tab, which Chrome writes as that tab alone.
export function parseClosed(buf) {
  let last = [], room = 0;
  for (const c of commands(buf)) {
    if (c.id === 9) { last = []; room = c.int(12); }
    else if (c.id === 4) { if (room > 0) room--; else last = []; last.push({ urls: new Map(), sel: c.int(4) }); }
    else if (c.id === 1 && last.length) visit(last.at(-1), c);
  }
  return urlsOf(last);
}

// -> urls, or null when Chrome left no record since `since`.
export function lastTabs(profileDir, since = 0) {
  const dir = path.join(profileDir, 'Default', 'Sessions');
  for (const [re, parse] of [[/^Session_\d+$/, parseSession], [/^Tabs_\d+$/, parseClosed]]) {
    try {
      const f = fs.readdirSync(dir).filter((n) => re.test(n)).map((n) => path.join(dir, n)).map((n) => [n, fs.statSync(n).mtimeMs]).sort((a, b) => b[1] - a[1])[0];
      const urls = f && f[1] >= since ? parse(fs.readFileSync(f[0])) : [];
      if (urls.length) return urls;
    } catch {}
  }
  return null;
}
