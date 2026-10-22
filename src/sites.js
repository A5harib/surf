// Site adapters: pages whose real content is not in the DOM.
//
// Google Docs, Sheets and Slides draw text on a canvas, so the DOM walk in
// snapshot.js finds almost nothing. Each has an export URL that returns the
// content as plain text, and fetching it from the page sends the same cookies.
//
// Contract used by commands.js:
//   exportFor(url)          -> { app, url, format } | null   pure, no browser
//   siteText(page, opts)    -> string        the export, ready to print
//                           |  { note }      adapter matched but the export failed: print note + DOM text
//                           |  null          no adapter for this page

const GOOGLE = /^https:\/\/docs\.google\.com(\/(?:document|spreadsheets|presentation)(?:\/u\/\d+)?\/d\/([\w-]{20,}))(?:[/?#]|$)/;

export function exportFor(raw) {
  let u;
  try { u = new URL(raw); } catch { return null; }
  const m = GOOGLE.exec(u.origin + u.pathname + u.search + u.hash);
  if (!m) return null;
  const base = u.origin + m[1];
  if (m[1].startsWith('/document')) return { app: 'Google Docs', url: base + '/export?format=txt', format: 'txt' };
  if (m[1].startsWith('/presentation')) return { app: 'Google Slides', url: base + '/export/txt', format: 'txt' };
  // Sheets: export the tab on screen. The gid is in the hash (#gid=123) or the query.
  const gid = /[#&?]gid=(\d+)/.exec(u.hash)?.[1] || u.searchParams.get('gid') || '0';
  return { app: 'Google Sheets', url: base + `/export?format=csv&gid=${gid}`, format: 'csv' };
}

// Runs in the page, so the request carries the signed-in user's cookies.
// Not credentials:'include': the export redirects to a googleusercontent.com URL
// that carries its own token, and a credentialed cross-origin redirect fails CORS.
async function fetchText(url) {
  try {
    const r = await fetch(url, { credentials: 'same-origin' });
    return { status: r.status, type: r.headers.get('content-type') || '', body: await r.text() };
  } catch (e) {
    return { status: 0, type: '', body: '', error: String(e && e.message || e) };
  }
}

export async function siteText(page, opts = {}) {
  const ex = exportFor(page.url());
  if (!ex) return null;
  const title = (await page.title().catch(() => '')) || '(untitled)';
  const head = `# ${title}\nurl: ${page.url()}`;
  const r = await page.evaluate(fetchText, ex.url).catch((e) => ({ status: 0, body: '', error: e.message }));
  // A sign-in page or error page comes back as HTML; plain text or CSV is the real export.
  if (r.status !== 200 || /text\/html/i.test(r.type)) {
    return { note: `(${ex.app} export failed: ${r.error || 'status ' + r.status}${/text\/html/i.test(r.type) ? ', got html' : ''}. Showing the page text, which may be empty.)` };
  }
  const body = r.body.replace(/^﻿/, '').replace(/\r\n?/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  const max = opts.max ? Number(opts.max) : 40000;
  const cut = body.length > max;
  const note = `(${ex.app} draws text on a canvas, so this is its ${ex.format} export. "surf text --dom" reads the page instead.)`;
  return `${head}\n${note}\n\n${cut ? body.slice(0, max) + `\n… truncated at ${max} chars. Use --max N.` : body || '(the export is empty)'}`;
}
