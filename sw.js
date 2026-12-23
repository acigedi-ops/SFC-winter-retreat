// Keeps a copy of the site on the phone so it opens without signal.
// Online: always the newest page. Slow or no signal: the saved copy.
const CACHE = 'retreat-v1', PAGE = './', WAIT = 4000;
const FILES = [PAGE, 'fonts/overpass-latin.woff2', 'fonts/overpass-cyrillic.woff2'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(FILES.map(u => new Request(u, {cache:'reload'})))).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k.startsWith('retreat-') && k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});

const save = async (key, res) => { if (res.ok && res.type === 'basic') await (await caches.open(CACHE)).put(key, res.clone()); return res; };

self.addEventListener('fetch', e => {
  const url = new URL(e.request.url), root = new URL(PAGE, self.registration.scope);
  if (e.request.method !== 'GET' || url.origin !== root.origin || !url.pathname.startsWith(root.pathname)) return;
  if (url.pathname === root.pathname || url.pathname === root.pathname + 'index.html') {
    const net = fetch(root, {cache:'no-cache'}).then(r => save(root, r));
    e.waitUntil(net.catch(() => {}));
    e.respondWith((async () => {
      const saved = await caches.match(root);
      if (!saved) return net;
      const late = new Promise(ok => setTimeout(ok, WAIT));
      const res = await Promise.race([net.catch(() => null), late]);
      return res && res.ok ? res : saved;
    })());
  } else {
    e.respondWith(caches.match(e.request).then(hit => hit || fetch(e.request).then(r => save(e.request, r))));
  }
});
