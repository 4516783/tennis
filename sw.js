// Court Sense — service worker.
// Network-first for our own files so updates always show when online, with a
// cache fallback so the app still runs offline at the court. Bump CACHE to
// force older installs to drop their old cache.
const CACHE = "court-sense-v76";
const ASSETS = [
  "./",
  "index.html",
  "styles.css",
  "app.js",
  "engine.js",
  "store.js",
  "tournaments.js",
  "config.js",
  "sync.js",
  "tennis.js",
  "entrants.js",
  "swupdate.js",
  "umpire.html",
  "umpire.js",
  "manifest.webmanifest",
  "icon.svg",
];

self.addEventListener("install", e => {
  // Fetch install assets with cache:"reload" so a fresh deploy isn't seeded from the
  // browser's stale HTTP cache (GitHub Pages serves assets with a ~10-min max-age).
  e.waitUntil(
    caches.open(CACHE)
      .then(c => Promise.all(ASSETS.map(u =>
        fetch(u, { cache: "reload" }).then(r => { if (r && r.ok) return c.put(u, r); }).catch(() => {})
      )))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", e => {
  e.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", e => {
  const req = e.request;
  if (req.method !== "GET") return;
  if (new URL(req.url).origin !== location.origin) return; // let fonts etc. hit the network directly
  // Network-first, bypassing the browser HTTP cache (cache:"reload") so a new deploy
  // shows immediately instead of waiting out GitHub Pages' max-age; fall back to cache offline.
  e.respondWith(
    fetch(req, { cache: "reload" })
      .then(res => {
        if (res && res.ok) { const copy = res.clone(); caches.open(CACHE).then(c => c.put(req, copy)); }
        return res;
      })
      .catch(() => caches.match(req).then(hit => hit || (req.mode === "navigate" ? caches.match("index.html") : Response.error())))
  );
});
