// CrowdShield push service worker: shows an alert when the attendee page is closed.
// No fetch handler, so it never caches or changes how pages load.

self.addEventListener('push', (event) => {
  let alert;
  try {
    alert = event.data.json();
  } catch {
    alert = { title: 'CrowdShield alert', body: 'Open CrowdShield for instructions.', url: '/display' };
  }
  const tag = alert.incidentId || 'crowdshield';
  event.waitUntil(
    self.registration.getNotifications({ tag }).then((shown) => {
      // Push services do not promise order: never let an older step replace a newer one.
      const newer = shown.find((n) => (n.data?.revision ?? -1) > (alert.revision ?? -1));
      const pick = newer ? { title: newer.title, body: newer.body, ...newer.data } : alert;
      return self.registration.showNotification(pick.title, {
        body: pick.body,
        tag,
        renotify: !newer,
        requireInteraction: !pick.cleared,
        data: { revision: pick.revision, cleared: pick.cleared, url: pick.url || '/display' },
      });
    }),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const url = event.notification.data?.url || '/display';
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((open) => {
      const page = open.find((c) => new URL(c.url).pathname === '/display');
      return page ? page.focus() : self.clients.openWindow(url);
    }),
  );
});
