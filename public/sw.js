const CACHE_NAME = 'dropbeam-static-v1';
const SHELL_ASSETS = [
  '/',
  '/styles.css',
  '/js/app.js',
  '/js/webrtc.js',
  '/js/protocol.js',
  '/js/sha256.js',
  '/js/history.js',
  '/js/qr.js',
  '/js/ui-state.js',
  '/js/turn-config.js',
  '/favicon.svg',
  '/icon-192.svg',
  '/icon-512.svg',
  '/og-image.svg',
  '/manifest.webmanifest',
];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE_NAME).then((cache) => cache.addAll(SHELL_ASSETS)));
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((key) => key.startsWith('dropbeam-static-') && key !== CACHE_NAME).map((key) => caches.delete(key))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET' || request.headers.get('upgrade')?.toLowerCase() === 'websocket') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin || !['http:', 'https:'].includes(url.protocol)) return;
  if (url.pathname === '/health' || url.pathname.startsWith('/api/')) return;

  const networkFirst = request.mode === 'navigate' || /\.(?:html|js|css)$/.test(url.pathname);
  if (networkFirst) {
    event.respondWith((async () => {
      const cache = await caches.open(CACHE_NAME);
      try {
        const response = await fetch(request);
        if (response.ok) {
          const cacheKey = request.mode === 'navigate' ? '/' : request;
          await cache.put(cacheKey, response.clone());
        }
        return response;
      } catch {
        return (await cache.match(request)) || (request.mode === 'navigate' ? await cache.match('/') : undefined) || Response.error();
      }
    })());
    return;
  }

  event.respondWith((async () => {
    const cache = await caches.open(CACHE_NAME);
    const cached = await cache.match(request);
    if (cached) return cached;
    const response = await fetch(request);
    if (response.ok) await cache.put(request, response.clone());
    return response;
  })());
});
