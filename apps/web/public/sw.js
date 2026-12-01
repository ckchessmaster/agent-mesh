/* AgentMesh v3 Service Worker — Web Push + Click-to-Focus */

self.addEventListener('install', (event) => {
  event.waitUntil(self.skipWaiting());
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('push', (event) => {
  let payload = {
    title: 'AgentMesh',
    body: 'Session update available',
    url: '/',
    tag: 'agentmesh-notification',
    sessionId: null,
  };

  if (event.data) {
    try {
      const parsed = event.data.json();
      payload = {
        ...payload,
        ...parsed,
      };
    } catch {
      payload.body = event.data.text() || payload.body;
    }
  }

  const targetUrl =
    payload.url || (payload.sessionId ? `/?session=${encodeURIComponent(payload.sessionId)}` : '/');

  event.waitUntil(
    self.registration.showNotification(payload.title || 'AgentMesh', {
      body: payload.body || '',
      icon: '/icon.svg',
      badge: '/icon.svg',
      tag: payload.tag || (payload.sessionId ? `session-${payload.sessionId}` : 'agentmesh'),
      renotify: true,
      data: {
        url: targetUrl,
        sessionId: payload.sessionId || null,
      },
    }),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const data = event.notification.data || {};
  const targetUrl = data.url || '/';

  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clientList) => {
      const resolvedUrl = new URL(targetUrl, self.location.origin).href;
      for (const client of clientList) {
        if ('focus' in client) {
          client.focus();
          if ('navigate' in client) {
            return client.navigate(resolvedUrl);
          }
          client.postMessage({ type: 'agentmesh:navigate', url: resolvedUrl, sessionId: data.sessionId });
          return client;
        }
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow(resolvedUrl);
      }
      return undefined;
    }),
  );
});
