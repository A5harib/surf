// Comparison implementation: context.route('**/*'). Not used by surf. Kept so the
// benchmark in run.js can show why src/fast.js uses CDP blocking instead.
import { BLOCK_HOSTS, isNeverBlocked } from '../../src/fast.js';

const HOSTS = new Set(BLOCK_HOSTS);
const FONT = /\.(woff2?|ttf|otf|eot)(\?|$)/i;
const MEDIA = /\.(mp4|webm|m3u8|mpd|m4s|mov|m4v|mkv|flv)(\?|$)/i;

function hostBlocked(host) {
  for (let h = host; h.includes('.'); h = h.slice(h.indexOf('.') + 1)) if (HOSTS.has(h)) return true;
  return false;
}

export async function routeMode(context, mode) {
  await context.unroute('**/*').catch(() => {});
  if (mode === 'off') return;
  await context.route('**/*', (route) => {
    const req = route.request();
    const url = req.url();
    const type = req.resourceType();
    let u;
    try { u = new URL(url); } catch { return route.continue(); }
    if (isNeverBlocked(url)) return route.continue();
    const block = hostBlocked(u.hostname) || type === 'font' || type === 'media' || FONT.test(u.pathname) || MEDIA.test(u.pathname)
      || (mode === 'text' && type === 'image');
    return block ? route.abort('blockedbyclient') : route.continue();
  });
}
