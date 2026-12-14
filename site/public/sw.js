// Push notifications for takeovers, opening them when tapped, and stale-while-revalidate caching of the
// static app shell so cold opens on slow or spotty mobile networks paint immediately.
const SHELL_CACHE = 'surf-shell-v1';
const SHELL_ASSETS = ['/', '/index.html', '/live.html', '/app.css', '/common.js', '/openurl.js', '/live.js', '/app.js', '/icon.svg', '/manifest.webmanifest'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(SHELL_CACHE).then((c) => c.addAll(SHELL_ASSETS).catch(() => {})).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) if (k !== SHELL_CACHE) await caches.delete(k);
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const u = new URL(req.url);
  if (u.origin !== self.location.origin || u.pathname.startsWith('/v1/')) return;
  if (!SHELL_ASSETS.includes(u.pathname)) return;
  // Stale-while-revalidate: serve cached shell immediately on bad mobile internet, refresh in background.
  const cacheKey = u.pathname === '/live.html' ? '/live.html' : u.pathname;
  e.respondWith((async () => {
    const cache = await caches.open(SHELL_CACHE);
    const cached = await cache.match(cacheKey);
    const net = fetch(req).then((res) => {
      if (res && res.ok) cache.put(cacheKey, res.clone()).catch(() => {});
      return res;
    }).catch(() => null);
    return cached || (await net) || new Response('Offline', { status: 503 });
  })());
});

self.addEventListener('push', (e) => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch { d = { title: 'surf', body: e.data && e.data.text() }; }
  const url = typeof d.url === 'string' && d.url.startsWith('/') ? d.url : '/';
  e.waitUntil((async () => {
    await self.registration.showNotification(d.title || 'surf needs you', {
      body: d.body || '', tag: d.tag || 'surf', renotify: true, requireInteraction: true,
      icon: '/icon-192.png', badge: '/badge-96.png', data: { url },
    });
    // Open pages hear about it too (the dashboard refreshes; tests listen here).
    for (const c of await self.clients.matchAll({ type: 'window', includeUncontrolled: true })) c.postMessage({ type: 'push', title: d.title, body: d.body, url });
  })());
});

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const url = new URL(e.notification.data?.url || '/', self.location.origin).href;
  e.waitUntil((async () => {
    const all = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const same = all.find((c) => c.url === url);
    if (same) return same.focus();
    return self.clients.openWindow(url);
  })());
});
