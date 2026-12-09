/* UnderForum service worker: rende il sito installabile come app e
   velocizza i caricamenti successivi. Le pagine vengono sempre prese
   dalla rete quando c'è connessione (così gli aggiornamenti arrivano),
   con la cache come riserva offline; icone e manifest stanno in cache. */
var CACHE = "underforum-v1";
var SHELL = [
  "/",
  "/index.html",
  "/manifest.json",
  "/icons/icon-192.PNG",
  "/icons/icon-512.PNG",
  "/icons/icon-180.PNG",
  "/icons/icon-maskable-512.PNG",
  "/icons/icon.svg"
];

self.addEventListener("install", function (e) {
  /* Ogni file viene messo in cache da solo: se un'icona manca ancora,
     l'installazione non deve fallire per quello. */
  e.waitUntil(
    caches.open(CACHE).then(function (c) {
      return Promise.all(SHELL.map(function (u) { return c.add(u).catch(function () {}); }));
    })
  );
  self.skipWaiting();
});

self.addEventListener("activate", function (e) {
  e.waitUntil(
    caches.keys().then(function (keys) {
      return Promise.all(keys.filter(function (k) { return k !== CACHE; }).map(function (k) { return caches.delete(k); }));
    })
  );
  self.clients.claim();
});

self.addEventListener("fetch", function (e) {
  if (e.request.method !== "GET") return;
  var url = new URL(e.request.url);
  if (url.origin !== self.location.origin) return;
  if (e.request.mode === "navigate") {
    e.respondWith(
      fetch(e.request).then(function (r) {
        var copy = r.clone();
        caches.open(CACHE).then(function (c) { c.put("/index.html", copy); });
        return r;
      }).catch(function () { return caches.match("/index.html"); })
    );
    return;
  }
  e.respondWith(
    caches.match(e.request).then(function (hit) {
      return hit || fetch(e.request).then(function (r) {
        if (r && r.ok) {
          var copy = r.clone();
          caches.open(CACHE).then(function (c) { c.put(e.request, copy); });
        }
        return r;
      });
    })
  );
});
