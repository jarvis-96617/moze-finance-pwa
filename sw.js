const CACHE_NAME = "finance-pwa-v16";
const CORE_ASSETS = [
  "./",
  "./index.html",
  "./manifest.json",
  "./quick-entry.js?v=12",
  "./stage3-addons.js?v=13",
  "./modern-theme.css?v=9",
  "./icon-192x192.png",
  "./icon-512x512.png"
];

const EXTERNAL_CDN_ASSETS = [
  "https://cdn.tailwindcss.com",
  "https://unpkg.com/lucide@0.460.0/dist/umd/lucide.min.js"
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then(async (cache) => {
      await cache.addAll(CORE_ASSETS);
      await Promise.allSettled(
        EXTERNAL_CDN_ASSETS.map((url) =>
          fetch(new Request(url, { mode: "no-cors" }))
            .then((res) => (res ? cache.put(url, res) : null))
            .catch(() => null)
        )
      );
    }).then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    ).then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);

  if (
    url.hostname.includes("googleapis.com") ||
    url.hostname.includes("gstatic.com") ||
    url.hostname.includes("er-api.com") ||
    url.hostname.includes("script.google.com")
  ) {
    return;
  }

  if (url.origin === location.origin) {
    event.respondWith(
      fetch(req)
        .then((res) => {
          if (res && res.ok) {
            const clone = res.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(req, clone));
          }
          return res;
        })
        .catch(() => caches.match(req, { ignoreSearch: true }).then((cached) => cached || caches.match("./index.html")))
    );
    return;
  }

  if (url.hostname === "cdn.tailwindcss.com" || url.hostname === "unpkg.com") {
    event.respondWith(
      caches.match(req, { ignoreSearch: true }).then((cached) => {
        const netFetch = fetch(new Request(req.url, { mode: "no-cors" }))
          .then((res) => {
            if (res) {
              const clone = res.clone();
              caches.open(CACHE_NAME).then((cache) => cache.put(req, clone));
            }
            return res;
          })
          .catch(() => cached);
        return cached || netFetch;
      })
    );
  }
});
```[cite: 26]