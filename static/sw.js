// App-shell cache so the app opens with no network. API calls are never cached.
const CACHE = 'boloregister-v17';
// Other languages' files are cached the first time they are fetched.
const SHELL = ['/', '/index.html', '/app.js', '/rules.js', '/rules.json', '/styles.css', '/i18n/en.json'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)));
  self.skipWaiting();
});

self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))));
  self.clients.claim();
});

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin || url.pathname.startsWith('/api/')) return;
  // Network first so new deploys show up; cache only as the offline fallback.
  e.respondWith(
    fetch(e.request, { cache: 'no-cache' }) // revalidate (cheap 304), else the HTTP cache can serve an old app.js
      .then((res) => {
        const copy = res.clone();
        caches.open(CACHE).then((c) => c.put(e.request, copy));
        return res;
      })
      .catch(() => caches.match(e.request).then((hit) => hit || caches.match('/index.html')))
  );
});
