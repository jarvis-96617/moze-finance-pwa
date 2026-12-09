const CACHE_NAME = "finance-pwa-v37";
const CDN_CACHE = "finance-cdn-v2";
const CORE_ASSETS = [
  "./index.html",
  "./manifest.json",
  "./quick-entry.js?v=24",
  "./stage3-addons.js?v=26",
  "./modern-theme.css?v=19",
  "./themes.css?v=3",
  "./themes.js?v=1",
  "./layout.js?v=1",
  "./features.js?v=5",
  "./push-config.js?v=1",
  "./tailwind.css?v=1",
  "./icon-192x192.png",
  "./icon-512x512.png"
];

const CDN_ASSETS = [
  { url: "https://unpkg.com/lucide@0.460.0/dist/umd/lucide.min.js", mode: "no-cors" },
  { url: "https://www.gstatic.com/firebasejs/10.9.0/firebase-app.js", mode: "cors" },
  { url: "https://www.gstatic.com/firebasejs/10.9.0/firebase-auth.js", mode: "cors" },
  { url: "https://www.gstatic.com/firebasejs/10.9.0/firebase-firestore.js", mode: "cors" }
];

function isCdn(url) {
  return url.hostname === "unpkg.com" ||
         (url.hostname === "www.gstatic.com" && url.pathname.startsWith("/firebasejs/"));
}

self.addEventListener("install", (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME);
    const cdn = await caches.open(CDN_CACHE);
    await Promise.all([
      ...CORE_ASSETS.map(async (asset) => {
        try {
          const res = await fetch(asset, { cache: "reload" });
          if (res && res.ok) await cache.put(asset, res);
        } catch (e) {}
      }),
      ...CDN_ASSETS.map(async (a) => {
        try {
          const res = await fetch(a.url, { mode: a.mode });
          if (res && (res.ok || res.type === "opaque")) await cdn.put(a.url, res);
        } catch (e) {}
      })
    ]);
    await self.skipWaiting();
  })());
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME && k !== CDN_CACHE).map((k) => caches.delete(k)))
    ).then(() => self.clients.claim())
  );
});

const NAV_KEY = new URL("./index.html", self.registration.scope).href;

function fetchWithTimeout(req, ms) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("timeout")), ms);
    fetch(req).then((r) => { clearTimeout(t); resolve(r); }, (e) => { clearTimeout(t); reject(e); });
  });
}

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);

  if (isCdn(url)) {
    event.respondWith((async () => {
      const cache = await caches.open(CDN_CACHE);
      const hit = await cache.match(req);
      const net = fetch(req).then((res) => {
        if (res && (res.ok || res.type === "opaque")) cache.put(req, res.clone());
        return res;
      }).catch(() => null);
      if (hit) { event.waitUntil(net); return hit; }
      return (await net) || Response.error();
    })());
    return;
  }

  if (
    url.hostname.includes("googleapis.com") ||
    url.hostname.includes("gstatic.com") ||
    url.hostname.includes("er-api.com") ||
    url.hostname.includes("script.google.com")
  ) {
    return;
  }

  if (url.origin === location.origin) {
    /* 先用快取立刻回應，同時在背景更新（stale-while-revalidate）。
       頁面本體統一用 index.html 當快取鍵，不受 ?src=pwa 之類參數影響；
       JS/CSS 依 ?v= 版本號精確比對，改版後會自動抓新的。 */
    const isNav = req.mode === "navigate" || url.pathname.endsWith("/") || url.pathname.endsWith("/index.html");
    const key = isNav ? NAV_KEY : req;
    event.respondWith((async () => {
      const cache = await caches.open(CACHE_NAME);
      const hit = await cache.match(key);
      const update = fetch(req).then((res) => {
        if (res && res.ok) cache.put(key, res.clone());
        return res;
      }).catch(() => null);
      if (hit) { event.waitUntil(update); return hit; }
      try {
        const res = await Promise.race([
          update.then((r) => { if (!r) throw new Error("net"); return r; }),
          new Promise((_, rej) => setTimeout(() => rej(new Error("timeout")), 8000))
        ]);
        return res;
      } catch (e) {
        return (await caches.match(req, { ignoreSearch: true })) ||
               (await cache.match(NAV_KEY)) ||
               Response.error();
      }
    })());
  }
});

// ===== 手機推播（Web Push） =====
self.addEventListener("push", (event) => {
  let d = {};
  try { d = event.data ? event.data.json() : {}; } catch (e) { d = { title: "財務管家", body: event.data ? event.data.text() : "" }; }
  event.waitUntil(self.registration.showNotification(d.title || "財務管家", {
    body: d.body || "",
    icon: "./icon-192x192.png",
    badge: "./icon-192x192.png",
    tag: d.tag || "finance",
    data: { url: d.url || "./index.html?src=push" }
  }));
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const target = (event.notification.data && event.notification.data.url) || "./index.html";
  event.waitUntil(self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((list) => {
    for (const c of list) { if ("focus" in c) return c.focus(); }
    return self.clients.openWindow(target);
  }));
});
