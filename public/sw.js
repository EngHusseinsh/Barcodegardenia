/* Cosmetic Gardenia service worker: offline shell + push notifications */
var V = 'cg-v3';
var SHELL = ['/', '/ext.js', '/manifest.json', '/icon-192.png', '/icon.svg'];
self.addEventListener('install', function (e) {
  e.waitUntil(caches.open(V).then(function (c) { return Promise.all(SHELL.map(function (u) { return c.add(u).catch(function () {}); })); }).then(function () { return self.skipWaiting(); }));
});
self.addEventListener('activate', function (e) {
  e.waitUntil(caches.keys().then(function (ks) { return Promise.all(ks.filter(function (k) { return k !== V; }).map(function (k) { return caches.delete(k); })); }).then(function () { return self.clients.claim(); }));
});
self.addEventListener('fetch', function (e) {
  var req = e.request, url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== location.origin) return;
  if (url.pathname.indexOf('/api/') === 0) return;
  if (/^\/(photo|pphoto)\//.test(url.pathname)) {
    e.respondWith(caches.open(V).then(function (c) {
      return c.match(req).then(function (hit) {
        if (hit) return hit;
        return fetch(req).then(function (r) { if (r.ok) c.put(req, r.clone()); return r; });
      });
    }));
    return;
  }
  // network first, fall back to cache (pages + scripts)
  e.respondWith(fetch(req).then(function (r) {
    if (r.ok && (req.mode === 'navigate' || /\.(js|json|png|svg|html)$/.test(url.pathname))) {
      var copy = r.clone(); caches.open(V).then(function (c) { c.put(req.mode === 'navigate' ? (url.pathname === '/shop' || url.pathname === '/catalog' ? req : '/') : req, copy); });
    }
    return r;
  }).catch(function () {
    return caches.match(req).then(function (hit) { return hit || (req.mode === 'navigate' ? caches.match('/') : Response.error()); });
  }));
});
self.addEventListener('push', function (e) {
  var d = {};
  try { d = e.data ? e.data.json() : {}; } catch (x) { d = { title: 'كوزمتك كاردينيا', body: e.data ? e.data.text() : '' }; }
  e.waitUntil(self.registration.showNotification(d.title || 'كوزمتك كاردينيا', {
    body: d.body || '', tag: d.tag || 'cg', icon: '/icon-192.png', badge: '/icon-192.png', dir: 'rtl', lang: 'ar', data: { url: d.url || '/' }, renotify: true
  }));
});
self.addEventListener('notificationclick', function (e) {
  e.notification.close();
  var url = (e.notification.data && e.notification.data.url) || '/';
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(function (cs) {
    for (var i = 0; i < cs.length; i++) { if ('focus' in cs[i]) { cs[i].postMessage({ type: 'orders' }); return cs[i].focus(); } }
    return self.clients.openWindow(url);
  }));
});
