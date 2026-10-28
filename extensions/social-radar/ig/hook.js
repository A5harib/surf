// Runs in the page's own JS world. Copies the API responses Instagram already loads and posts them
// to relay.js. It never changes a request or a response.
(() => {
  const TAG = '__radar';
  const MATCH = /\/graphql\/query|\/api\/v1\/|\/api\/graphql/;
  const post = (url, text) => { if (text && text.length < 30e6 && (text.includes('taken_at') || text.includes('play_count') || text.includes('"code"'))) window.postMessage({ [TAG]: 1, url, text }, location.origin); };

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

  const open = XMLHttpRequest.prototype.open, send = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function (m, u, ...r) { this.__radarUrl = String(u); return open.call(this, m, u, ...r); };
  XMLHttpRequest.prototype.send = function (...a) {
    if (MATCH.test(this.__radarUrl || '')) this.addEventListener('load', () => {
      try { post(this.__radarUrl, this.responseType === 'json' ? JSON.stringify(this.response) : this.responseText); } catch {}
    });
    return send.apply(this, a);
  };

  // The first screen of posts comes inside <script type="application/json"> blobs, not from an API call.
  const blobs = () => document.querySelectorAll('script[type="application/json"]').forEach((s) => post(location.href, s.textContent));
  document.addEventListener('DOMContentLoaded', blobs);
})();
