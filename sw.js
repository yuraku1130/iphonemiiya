const VERSION = "1.0.0",
  CACHE = "manga-shell-" + VERSION;
const ASSETS = [
  "./",
  "./index.html",
  "./style.css",
  "./manifest.webmanifest",
  "./icons/icon.svg",
  "./icons/icon-192.png",
  "./icons/icon-512.png",
  "./icons/apple-touch-icon.png",
  "./js/app.js",
  "./js/core.js",
  "./js/db.js",
  "./js/sha256.js",
  "./js/worker.js",
  "./js/rpc.js",
  "./js/images.js",
  "./js/reader.js",
  "./vendor/zip-2.8.11.js",
];
self.addEventListener("install", (e) =>
  e.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE);
      await cache.addAll(ASSETS);
    })(),
  ),
);
// No automatic skipWaiting and no deletion of data or previous shell caches.
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));
self.addEventListener("fetch", (e) => {
  if (
    e.request.method !== "GET" ||
    new URL(e.request.url).origin !== location.origin
  )
    return;
  e.respondWith(
    (async () => {
      const cache = await caches.open(CACHE);
      const cached = await cache.match(e.request);
      if (cached) return cached;
      if (e.request.mode === "navigate") {
        try {
          return await fetch(e.request);
        } catch {
          return (await cache.match("./index.html")) || Response.error();
        }
      }
      return fetch(e.request);
    })(),
  );
});
const queries = new Map();
self.addEventListener("message", (e) => {
  if (e.data?.type === "BUSY_REPLY") {
    const q = queries.get(e.data.token);
    if (q && e.source) q.replies.set(e.source.id, !!e.data.busy);
    return;
  }
  if (e.data?.type !== "APPLY_UPDATE") return;
  e.waitUntil(
    (async () => {
      const clients = await self.clients.matchAll({
        type: "window",
        includeUncontrolled: true,
      });
      const scope = new URL(self.registration.scope);
      const own = clients.filter((c) => c.url.startsWith(scope.href));
      const token = crypto.randomUUID(),
        q = { replies: new Map() };
      queries.set(token, q);
      for (const c of own) c.postMessage({ type: "QUERY_BUSY", token });
      await new Promise((r) => setTimeout(r, 1500));
      queries.delete(token);
      if (own.some((c) => !q.replies.has(c.id) || q.replies.get(c.id))) {
        e.ports[0]?.postMessage({
          error:
            "閲覧・取り込み中、または応答しないタブがあります。すべて本棚に戻してから再試行してください。",
        });
        return;
      }
      await self.skipWaiting();
    })(),
  );
});
