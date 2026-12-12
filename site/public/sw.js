// Push notifications for takeovers, and opening the takeover when one is tapped.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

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
