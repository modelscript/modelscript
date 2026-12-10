// SPDX-License-Identifier: AGPL-3.0-or-later
// ModelScript Service Worker - Offline Caching & PWA Support

const CACHE_NAME = "modelscript-v2";
const ASSETS_CACHE_NAME = "modelscript-assets-v1";
const MAX_ASSETS_CACHE_ENTRIES = 150;
const ACTIVE_CACHES = new Set([CACHE_NAME, ASSETS_CACHE_NAME]);
const STATIC_ASSETS = [
  "/",
  "/maintenance.html",
  "/ms-logo.png",
  "/ms-logo-on-dark.png",
  "/favicon.ico",
  "/manifest.webmanifest",
  "/robots.txt",
];

// Evict oldest /assets/ entries once the cache exceeds the bounded cap
async function pruneAssetsCache(cache, maxEntries = MAX_ASSETS_CACHE_ENTRIES) {
  const keys = await cache.keys();
  if (keys.length <= maxEntries) return;
  const overflow = keys.length - maxEntries;
  await Promise.all(keys.slice(0, overflow).map((req) => cache.delete(req)));
}

let lastAssetsPruneTime = 0;
let pendingAssetsPrune = null;
const ASSETS_PRUNE_DEBOUNCE_MS = 5000;

function schedulePruneAssetsCache(cache) {
  const now = Date.now();
  if (pendingAssetsPrune || now - lastAssetsPruneTime < ASSETS_PRUNE_DEBOUNCE_MS) {
    return pendingAssetsPrune || Promise.resolve();
  }
  pendingAssetsPrune = new Promise((resolve) => {
    setTimeout(() => {
      lastAssetsPruneTime = Date.now();
      pruneAssetsCache(cache)
        .catch(() => {})
        .finally(() => {
          pendingAssetsPrune = null;
          resolve();
        });
    }, 250);
  });
  return pendingAssetsPrune;
}

// Allow the web app to purge user-scoped cached API responses on logout
self.addEventListener("message", (event) => {
  if (event.data && event.data.type === "CLEAR_API_CACHE") {
    event.waitUntil(
      caches.open(CACHE_NAME).then((cache) =>
        cache.keys().then((keys) =>
          Promise.all(
            keys
              .filter((req) => {
                const p = new URL(req.url).pathname;
                return (
                  p.startsWith("/api/v1/social/") ||
                  p.startsWith("/api/v1/libraries/") ||
                  p.startsWith("/api/v1/packages/")
                );
              })
              .map((req) => cache.delete(req)),
          ),
        ),
      ),
    );
  }
});

// Install event: Pre-cache static shell assets
self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => cache.addAll(STATIC_ASSETS))
      .then(() => self.skipWaiting()),
  );
});

// Activate event: Clean up stale caches, migrate legacy /assets/ entries, and cap asset cache size
self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((cacheNames) =>
        Promise.all(cacheNames.filter((name) => !ACTIVE_CACHES.has(name)).map((name) => caches.delete(name))),
      )
      .then(() =>
        caches.open(CACHE_NAME).then((cache) =>
          cache.keys().then((keys) =>
            Promise.all(
              keys
                .filter((req) => {
                  try {
                    return new URL(req.url).pathname.startsWith("/assets/");
                  } catch {
                    return false;
                  }
                })
                .map((req) => cache.delete(req)),
            ),
          ),
        ),
      )
      .then(() => caches.open(ASSETS_CACHE_NAME).then((cache) => pruneAssetsCache(cache)))
      .then(() => self.clients.claim()),
  );
});

// Fetch event: Apply caching strategies based on URL pattern
self.addEventListener("fetch", (event) => {
  const request = event.request;
  const url = new URL(request.url);

  // Skip non-GET requests, extension schemes, WebSocket handshakes, and VS Code Web workbench routes
  if (
    request.method !== "GET" ||
    !url.protocol.startsWith("http") ||
    url.pathname.startsWith("/vscode/") ||
    url.pathname.startsWith("/vscode-static/")
  ) {
    return;
  }

  // 1a. Content-hashed build assets (CacheFirst in bounded cache, guarding against SPA HTML fallbacks)
  if (url.pathname.startsWith("/assets/")) {
    event.respondWith(
      caches.open(ASSETS_CACHE_NAME).then((cache) =>
        cache.match(request).then((cachedResponse) => {
          const cachedType = (cachedResponse && cachedResponse.headers.get("content-type")) || "";
          if (cachedResponse && !cachedType.includes("text/html")) {
            return cachedResponse;
          }
          if (cachedResponse && cachedType.includes("text/html")) {
            event.waitUntil(cache.delete(request).catch(() => {}));
          }
          return fetch(request).then((networkResponse) => {
            const contentType = (networkResponse && networkResponse.headers.get("content-type")) || "";
            if (networkResponse && networkResponse.status === 200 && !contentType.includes("text/html")) {
              const responseToCache = networkResponse.clone();
              event.waitUntil(
                cache
                  .put(request, responseToCache)
                  .then(() => schedulePruneAssetsCache(cache))
                  .catch(() => {}),
              );
            }
            return networkResponse;
          });
        }),
      ),
    );
    return;
  }

  // 1b. Unhashed WASM parsers & LSP server bundles (NetworkFirst with cache fallback so deploys stay consistent)
  if (url.pathname.endsWith(".wasm") || url.pathname.startsWith("/lsp/server/dist/")) {
    event.respondWith(
      caches.open(CACHE_NAME).then((cache) =>
        fetch(request)
          .then((networkResponse) => {
            if (networkResponse && networkResponse.status === 200) {
              const responseToCache = networkResponse.clone();
              event.waitUntil(cache.put(request, responseToCache).catch(() => {}));
            }
            return networkResponse;
          })
          .catch(() => cache.match(request).then((cached) => cached || Response.error())),
      ),
    );
    return;
  }

  // 1c. Pre-baked binary symbol tables (.sym.bin, symbols.bin) for air-gapped offline rehydration
  if (
    url.pathname.endsWith(".sym.bin") ||
    url.pathname.includes("/symbols.bin") ||
    url.pathname.startsWith("/api/v1/libraries/")
  ) {
    event.respondWith(
      caches.open(CACHE_NAME).then((cache) =>
        cache.match(request).then((cachedResponse) => {
          const fetchPromise = fetch(request)
            .then((networkResponse) => {
              if (networkResponse && networkResponse.status === 200) {
                const responseToCache = networkResponse.clone();
                event.waitUntil(cache.put(request, responseToCache).catch(() => {}));
              }
              return networkResponse;
            })
            .catch(() => cachedResponse);
          return cachedResponse || fetchPromise;
        }),
      ),
    );
    return;
  }

  // 2. Timeline & Artifact Views API (NetworkFirst with Cache Fallback for offline resilience)
  if (url.pathname.startsWith("/api/v1/social/timeline") || url.pathname.startsWith("/api/v1/social/artifact-views/")) {
    event.respondWith(
      fetch(request)
        .then((networkResponse) => {
          if (networkResponse && networkResponse.status === 200) {
            const responseToCache = networkResponse.clone();
            event.waitUntil(
              caches
                .open(CACHE_NAME)
                .then((cache) => cache.put(request, responseToCache))
                .catch(() => {}),
            );
          }
          return networkResponse;
        })
        .catch(() => caches.match(request).then((c) => c || Response.error())),
    );
    return;
  }

  // 3. Navigation requests (NetworkFirst with offline fallback)
  if (request.mode === "navigate") {
    event.respondWith(
      fetch(request)
        .then((networkResponse) => {
          if (networkResponse && networkResponse.ok && url.pathname === "/") {
            const responseToCache = networkResponse.clone();
            event.waitUntil(
              caches
                .open(CACHE_NAME)
                .then((cache) => cache.put("/", responseToCache))
                .catch(() => {}),
            );
          }
          return networkResponse;
        })
        .catch(() => {
          return caches.match("/").then((cached) => cached || Response.error());
        }),
    );
    return;
  }
});

// ── Web Push Event Handling (RFC 8030 / RFC 8292) ───────────────────
self.addEventListener("push", (event) => {
  let data = {};
  if (event.data) {
    try {
      data = event.data.json();
    } catch {
      data = { body: event.data.text() };
    }
  }

  const title = data.title || "ModelScript Notification";
  const options = {
    body: data.body || "New engineering event in ModelScript.",
    icon: data.icon || "/favicon.ico",
    badge: data.badge || "/favicon.ico",
    data: data.data || { url: "/notifications" },
    tag: data.tag || undefined,
    renotify: Boolean(data.tag),
  };

  event.waitUntil(self.registration.showNotification(title, options));
});

// ── Notification Click Event Handling ───────────────────────────────
self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const targetUrl = (event.notification.data && event.notification.data.url) || "/notifications";

  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((clientList) => {
      // Focus existing tab if open
      for (const client of clientList) {
        if (client.url && "focus" in client) {
          const clientUrl = new URL(client.url);
          const target = new URL(targetUrl, self.location.origin);
          if (clientUrl.pathname === target.pathname) {
            return client.focus();
          }
        }
      }
      // Otherwise open new window
      if (self.clients.openWindow) {
        return self.clients.openWindow(targetUrl);
      }
    }),
  );
});
