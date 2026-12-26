const CACHE_NAME = 'ankiclone-v4';

// Core PWA assets only (all relative paths for GitHub Pages subpath hosting).
// converter.html and CDN scripts are intentionally excluded so core offline install stays minimal.
const CORE_ASSETS = [
  './',
  './index.html',
  './manifest.webmanifest',
  './css/styles.css',
  './js/app.js',
  './js/buildInfo.js',
  './js/updater.js',
  './js/scheduler.js',
  './js/db.js',
  './js/backup.js',
  './js/importer.js',
  './js/ui/helpers.js',
  './js/ui/decks.js',
  './js/ui/study.js',
  './js/ui/cards.js',
  './js/ui/importView.js',
  './js/ui/settings.js',
  './icons/icon.svg',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/apple-touch-icon.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) =>
        Promise.all(
          CORE_ASSETS.map((url) =>
            fetch(new Request(url, { cache: 'reload' })).then((res) => {
              if (!res.ok) throw new Error(`Failed to cache ${url}: ${res.status}`);
              return cache.put(url, res);
            })
          )
        )
      )
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  // Do not intercept cross-origin requests (e.g. converter CDN libs)
  if (url.origin !== self.location.origin) return;

  // Keep converter.html and version.json network-only / uncached by core PWA
  if (
    url.pathname.endsWith('/version.json') ||
    url.pathname.endsWith('/converter.html') ||
    url.pathname.endsWith('/js/converter.js') ||
    url.pathname.endsWith('/js/ankiFields.js')
  ) {
    return;
  }

  event.respondWith(
    caches.match(req).then((cached) => {
      if (cached) return cached;
      return fetch(req)
        .then((res) => {
          if (res && res.ok && res.type === 'basic') {
            const copy = res.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(req, copy));
          }
          return res;
        })
        .catch(() => {
          if (req.mode === 'navigate') {
            return caches.match('./index.html');
          }
          return new Response('Offline', { status: 503, statusText: 'Offline' });
        });
    })
  );
});
