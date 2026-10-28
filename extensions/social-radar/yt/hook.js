// Runs in YouTube's own JS world. Copies the innertube responses the page already loads (player,
// next, browse, search) plus the data YouTube inlines on a fresh load. Never changes a request.
(() => {
  const TAG = '__radar';
  const MATCH = /\/youtubei\/v1\/(player|next|browse|search|reel)/;
  const post = (url, text) => { if (text && text.length < 30e6) window.postMessage({ [TAG]: 1, url, text }, location.origin); };

  const of = window.fetch;
  const fetch = function (...a) {
    const p = of.apply(this, a);
    try {
      const url = typeof a[0] === 'string' ? a[0] : a[0]?.url || String(a[0]);
      if (MATCH.test(url)) p.then((r) => r.clone().text()).then((t) => post(url, t)).catch(() => {});
    } catch {}
    return p;
  };
  fetch.toString = () => of.toString();
  window.fetch = fetch;

  const inline = () => {
    try { if (window.ytInitialPlayerResponse) post(location.href + '#player', JSON.stringify(window.ytInitialPlayerResponse)); } catch {}
    try { if (window.ytInitialData) post(location.href + '#data', JSON.stringify(window.ytInitialData)); } catch {}
  };
  document.addEventListener('DOMContentLoaded', inline);

  // Captions: the player fetches /api/timedtext itself, with tokens only it can make, when captions
  // are on. Its XHR comes from a clean frame that a patch here never sees, so watch resource timing
  // for that URL and fetch it once more. Captions are switched on for a moment on each new video.
  const fetched = new Set();
  new PerformanceObserver((list) => {
    for (const e of list.getEntries()) {
      if (!e.name.includes('/api/timedtext') || fetched.has(e.name)) continue;
      fetched.add(e.name);
      of(e.name, { credentials: 'include' }).then((r) => r.text()).then((t) => post(e.name, t)).catch(() => {});
    }
  }).observe({ type: 'resource', buffered: true });
  let done = '';
  const captions = async () => {
    const id = new URLSearchParams(location.search).get('v');
    if (!id || id === done) return;
    done = id;
    const p = document.getElementById('movie_player');
    if (!p?.loadModule) { done = ''; return; }
    const wasOn = !!p.getOption?.('captions', 'track')?.languageCode;
    p.loadModule('captions');
    await new Promise((r) => setTimeout(r, 1200));
    const list = p.getOption?.('captions', 'tracklist') || [];
    const pick = list.find((t) => !t.kind) || list[0];
    p.setOption('captions', 'track', pick ? { languageCode: pick.languageCode } : { languageCode: 'en' });
    if (!wasOn) setTimeout(() => { try { p.unloadModule('captions'); } catch {} }, 4000);
  };
  document.addEventListener('yt-navigate-finish', () => setTimeout(captions, 1500));
  window.addEventListener('load', () => setTimeout(captions, 1500));
})();
