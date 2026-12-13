// 通知を出すためだけの Service Worker (キャッシュはしない)
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

// 通知を押したら、このサイト (アプリ) を開く。すでに開いていればそれを前に出す
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const appUrl = new URL('./', self.registration.scope).href;
  e.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const mine = wins.find((w) => w.url.startsWith(appUrl));
    if (mine) {
      await mine.focus();
      return;
    }
    await self.clients.openWindow(appUrl);
  })());
});
