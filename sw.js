// 離線快取：先回快取（離線可用），同時在背景更新。
// 發佈新版時請把 CACHE 版本號加一。
// 快取名稱以 ai- 開頭，與同網域的工程小白板（wb-）分開；更新時只清除自己的舊快取。
const PREFIX = 'ai-';
const CACHE = PREFIX + 'v2';
const ASSETS = [
  './',
  'index.html',
  'css/app.css',
  'js/app.js',
  'js/addr.js',
  'js/api.js',
  'js/config.js',
  'js/db.js',
  'js/render.js',
  'js/sign.js',
  'js/sigs.js',
  'js/sync.js',
  'js/util.js',
  'manifest.webmanifest',
  'icons/icon-192.png',
  'icons/icon-512.png',
  'icons/apple-touch-icon.png',
  'icons/logo.png',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(ASSETS)));
  self.skipWaiting();
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k.startsWith(PREFIX) && k !== CACHE).map((k) => caches.delete(k))))
  );
  self.clients.claim();
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== location.origin) return;
  // 同網域其他 App（例如工程小白板）的檔案不經過這裡
  if (!new URL(req.url).pathname.startsWith(new URL(self.registration.scope).pathname)) return;
  e.respondWith(
    caches.open(CACHE).then(async (cache) => {
      const key = req.mode === 'navigate' ? 'index.html' : req;
      const cached = await cache.match(key, { ignoreSearch: true });
      const network = fetch(req)
        .then((res) => {
          if (res.ok) cache.put(key, res.clone());
          return res;
        })
        .catch(() => cached);
      return cached || network;
    })
  );
});
