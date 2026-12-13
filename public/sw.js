// 通知用の Service Worker (キャッシュはしない)
importScripts('relay-config.js');

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

// ロック画面の通知 (Web プッシュ)。中継役からは空の合図だけ届くので、中身を取りに行って表示する
self.addEventListener('push', (e) => {
  e.waitUntil((async () => {
    let items = [];
    try {
      const sub = await self.registration.pushManager.getSubscription();
      if (RELAY_URL && sub) {
        const r = await fetch(`${RELAY_URL}/api/batch`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ endpoint: sub.endpoint }),
        });
        items = (await r.json()).items || [];
      }
    } catch {
      /* 取れなかった時は下の汎用の通知 */
    }
    // iPhone などは、プッシュを受けたら必ず通知を出す決まりがある
    if (!items.length) {
      await self.registration.showNotification('VCR 配信一覧', { body: '☆ の配信者の配信が始まりました', tag: 'vcr-generic' });
      return;
    }
    for (const i of items.slice(0, 5)) {
      await self.registration.showNotification(`${i.member} が配信開始`, {
        body: i.title,
        icon: i.icon || undefined,
        tag: i.id,
        data: { url: i.url },
      });
    }
  })());
});

// 通知を押したら、その配信 (YouTube / Twitch) を開く。スマホはアプリが入っていればアプリで開く
// 配信の URL が無い通知 (まとめの通知など) は、このサイトを開く。すでに開いていればそれを前に出す
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const streamUrl = e.notification.data?.url;
  if (streamUrl && /^https:\/\/(www\.youtube\.com|youtube\.com|www\.twitch\.tv|twitch\.tv)\//.test(streamUrl)) {
    e.waitUntil(self.clients.openWindow(streamUrl));
    return;
  }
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
