const CACHE_NAME = "finance-pwa-v28";
const CDN_CACHE = "finance-cdn-v1";
const CORE_ASSETS = [
  "./",
  "./index.html",
  "./manifest.json",
  "./quick-entry.js?v=19",
  "./stage3-addons.js?v=19",
  "./modern-theme.css?v=12",
  "./themes.css?v=3",
  "./themes.js?v=1",
  "./layout.js?v=1",
  "./features.js?v=2",
  "./push-config.js?v=1",
  "./tailwind.css?v=1",
  "./icon-192x192.png",
  "./icon-512x512.png"
];

// 離線必備的第三方元件（Tailwind、圖示、Firebase 模組）。
// 舊版 SW 會略過這些請求，離線時程式整個載入失敗 → 黑畫面。
const CDN_ASSETS = [
  { url: "https://cdn.tailwindcss.com", mode: "no-cors" },
  { url: "https://unpkg.com/lucide@0.460.0/dist/umd/lucide.min.js", mode: "no-cors" },
  { url: "https://www.gstatic.com/firebasejs/10.9.0/firebase-app.js", mode: "cors" },
  { url: "https://www.gstatic.com/firebasejs/10.9.0/firebase-auth.js", mode: "cors" },
  { url: "https://www.gstatic.com/firebasejs/10.9.0/firebase-firestore.js", mode: "cors" }
];

function isCdn(url) {
  return url.hostname === "cdn.tailwindcss.com" ||
    url.hostname === "unpkg.com" ||
    (url.hostname === "www.gstatic.com" && url.pathname.startsWith("/firebasejs/"));
}

self.addEventListener("install", (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME);
    for (const asset of CORE_ASSETS) {
      try {
        const res = await fetch(asset, { cache: "reload" });
        if (res && res.ok) await cache.put(asset, res);
      } catch (e) {}
    }
    const cdn = await caches.open(CDN_CACHE);
    for (const a of CDN_ASSETS) {
      try {
        const res = await fetch(a.url, { mode: a.mode });
        if (res && (res.ok || res.type === "opaque")) await cdn.put(a.url, res);
      } catch (e) {}
    }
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

  // 第三方元件：快取優先 + 背景更新（離線也能載入）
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

  // Firebase / Google API / 匯率 / GAS：不攔截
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
      fetchWithTimeout(req, 4000)
        .then((res) => {
          if (res && res.ok) {
            const clone = res.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(req, clone));
          }
          return res;
        })
        .catch(() =>
          caches.match(req, { ignoreSearch: true })
            .then((cached) => cached || caches.match("./index.html", { ignoreSearch: true }))
        )
    );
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
