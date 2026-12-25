self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('push', (event) => {
  let payload = {};
  if (event.data) {
    try {
      payload = event.data.json();
    } catch {
      payload = { body: event.data.text() };
    }
  }
  const title = typeof payload.title === 'string' && payload.title.trim()
    ? payload.title.trim()
    : 'SchedUED';
  const body = typeof payload.body === 'string' ? payload.body : '';
  const url = typeof payload.url === 'string' && (payload.url.startsWith('#') || payload.url.startsWith('/'))
    ? payload.url
    : '#notifications';
  const tag = typeof payload.id === 'string' && payload.id ? payload.id : undefined;

  event.waitUntil(
    self.registration.showNotification(title, {
      body,
      icon: '/icon.svg',
      badge: '/icon.svg',
      tag,
      data: { url },
    }),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const rawUrl = event.notification?.data?.url;
  const targetUrl = typeof rawUrl === 'string' && (rawUrl.startsWith('#') || rawUrl.startsWith('/'))
    ? rawUrl
    : '#notifications';

  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((windowClients) => {
      for (const client of windowClients) {
        if ('focus' in client) {
          client.postMessage({ type: 'NAVIGATE', url: targetUrl });
          return client.focus();
        }
      }
      if (self.clients.openWindow) {
        const absolute = targetUrl.startsWith('#') ? `/${targetUrl}` : targetUrl;
        return self.clients.openWindow(absolute);
      }
      return undefined;
    }),
  );
});
