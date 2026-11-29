// Minimal service worker: makes the app installable and keeps the UI shell available offline.
// API calls, the login page and everything else go straight to the network and are never cached.
// The page, scripts, styles and icons are network-first, with the last good copy as the offline fallback.
const CACHE = 'vlt-shell-v1';

self.addEventListener('install', () => self.skipWaiting());

self.addEventListener('activate', e => e.waitUntil((async () => {
  for (const k of await caches.keys()) if (k !== CACHE) await caches.delete(k);
  await self.clients.claim();
})()));

const isShell = p => p === '/' || p === '/favicon.svg' || p === '/manifest.webmanifest' || p.startsWith('/static/') || p.startsWith('/icons/');

self.addEventListener('fetch', e => {
  const req = e.request;
  const url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== location.origin || !isShell(url.pathname)) return;
  e.respondWith((async () => {
    try {
      const res = await fetch(req);
      // a redirect means "not logged in": never cache that as the app page
      if (res.ok && res.type === 'basic' && !res.redirected) (await caches.open(CACHE)).put(req, res.clone());
      return res;
    } catch (err) {
      const hit = await caches.match(req, { ignoreSearch: true });
      if (hit) return hit;
      throw err;
    }
  })());
});
