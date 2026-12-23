const C = 'duo-trip-v1';
const FILES = ['./', 'index.html', 'style.css', 'phrases.js', 'app.js', 'manifest.webmanifest', 'icon-192.png', 'icon-512.png', 'jua-korean-400-normal.woff2', 'jua-latin-400-normal.woff2', 'gaegu-korean-700-normal.woff2', 'gaegu-latin-700-normal.woff2'];
self.addEventListener('install', e => e.waitUntil(caches.open(C).then(async c => { await c.addAll(FILES); await c.add('trip.enc.json').catch(() => {}); self.skipWaiting(); })));
self.addEventListener('activate', e => e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k.startsWith('duo-trip-') && k !== C).map(k => caches.delete(k)))).then(() => clients.claim())));
// 인터넷이 되면 새 파일을, 느리거나 끊기면 저장해 둔 파일을 씁니다.
self.addEventListener('fetch', e => {
  const u = new URL(e.request.url);
  if (e.request.method !== 'GET' || u.origin !== location.origin) return;
  e.respondWith((async () => {
    const c = await caches.open(C), hit = await c.match(e.request, { ignoreSearch: true });
    if (hit && u.pathname.endsWith('.woff2')) return hit;
    const net = fetch(e.request).then(r => { if (r.ok) c.put(u.origin + u.pathname, r.clone()); return r; });
    if (!hit) return net;
    net.catch(() => {});
    return Promise.race([net.then(r => r.ok ? r : hit).catch(() => hit), new Promise(r => setTimeout(() => r(hit), 2500))]);
  })());
});
