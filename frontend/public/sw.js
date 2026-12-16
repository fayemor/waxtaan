/* Waxtaan : service worker. Rend l’app installable et utilisable hors ligne (historique compris).
   Il ne touche jamais au trafic Socket.io (autre domaine : le serveur Render). */
const VERSION = 'waxtaan-v1';
const COQUILLE = ['/', '/config.js', '/manifest.webmanifest', '/icons/icon-192.png', '/icons/icon-512.png'];
const CDN = ['cdn.tailwindcss.com', 'unpkg.com', 'cdn.jsdelivr.net', 'fonts.googleapis.com', 'fonts.gstatic.com'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(VERSION).then((c) => c.addAll(COQUILLE)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((cles) => Promise.all(cles.filter((k) => k !== VERSION).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

function garder(req, res) {
  if (res && (res.ok || res.type === 'opaque')) {
    const copie = res.clone();
    caches.open(VERSION).then((c) => c.put(req, copie));
  }
  return res;
}

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);

  // Notre site : le réseau d’abord (les mises à jour arrivent tout de suite), le cache en secours.
  if (url.origin === self.location.origin) {
    e.respondWith(
      fetch(req)
        .then((res) => garder(req, res))
        .catch(() => caches.match(req, { ignoreSearch: true }).then((r) => r || caches.match('/')))
    );
    return;
  }

  // Bibliothèques et polices externes : le cache d’abord, rafraîchi en arrière-plan.
  if (CDN.includes(url.hostname)) {
    e.respondWith(
      caches.match(req).then((enCache) => {
        const reseau = fetch(req).then((res) => garder(req, res)).catch(() => enCache);
        return enCache || reseau;
      })
    );
  }
  // Tout le reste (dont le serveur Socket.io) : on ne s’en mêle pas.
});
