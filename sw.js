/* アプリのファイルだけを控えておく（家計のデータは扱わない）。更新したら VERSION を上げる */
const VERSION = 'hb-0.4.3';
const FILES = ['./', 'index.html', 'style.css', 'core.js', 'store.js', 'app.js', 'manifest.webmanifest', 'icons/icon-192.png', 'icons/icon-512.png', 'fonts/ZenMaruGothic-Bold.woff2'];
self.addEventListener('install', (e) => e.waitUntil(caches.open(VERSION).then((c) => c.addAll(FILES.map((f) => new Request(f, { cache: 'reload' })))).then(() => self.skipWaiting())));
self.addEventListener('activate', (e) => e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k.startsWith('hb-') && k !== VERSION).map((k) => caches.delete(k)))).then(() => self.clients.claim())));
self.addEventListener('fetch', (e) => {
  if (e.request.method !== 'GET' || !e.request.url.startsWith(self.registration.scope)) return;
  e.respondWith(fetch(e.request, { cache: 'no-cache' }).catch(async () => (await caches.match(e.request, { ignoreSearch: true })) || Response.error()));
});
