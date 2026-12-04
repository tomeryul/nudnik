// נודניק service worker: offline shell, push notifications, app badge.
const VERSION = "nudnik-v16";
const SHELL = [
  "./", "./index.html", "./styles.css", "./theme.js", "./config.js", "./app.js", "./ui.js", "./api.js",
  "./mock-api.js", "./parse-heuristic.js", "./voice.js", "./push.js",
  "./manifest.webmanifest", "./icons/icon-192.png", "./icons/apple-touch-icon.png",
  "./fonts/assistant-hebrew.woff2", "./fonts/assistant-latin.woff2", "./fonts/frankruhl-hebrew.woff2",
  "./fonts/frankruhl-latin.woff2", "./fonts/gveretlevin-hebrew.woff2", "./fonts/gveretlevin-latin.woff2",
];

self.addEventListener("install", (event) => {
  event.waitUntil(caches.open(VERSION).then((c) => c.addAll(SHELL)).catch(() => {}));
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    for (const key of await caches.keys()) if (key !== VERSION) await caches.delete(key);
    await self.clients.claim();
  })());
});

// Same-origin GETs: network first (so updates land fast), cache as fallback.
self.addEventListener("fetch", (event) => {
  const req = event.request;
  const url = new URL(req.url);
  if (req.method !== "GET" || url.origin !== self.location.origin || url.pathname.includes("/functions/")) return;
  event.respondWith((async () => {
    try {
      const res = await fetch(req);
      if (res.ok) {
        const copy = res.clone();
        caches.open(VERSION).then((c) => c.put(req, copy)).catch(() => {});
      }
      return res;
    } catch {
      const cached = await caches.match(req, { ignoreSearch: req.mode === "navigate" });
      return cached || (req.mode === "navigate" ? caches.match("./index.html") : Response.error());
    }
  })());
});

self.addEventListener("push", (event) => {
  let data = {};
  try { data = event.data ? event.data.json() : {}; } catch { data = { title: "נודניק", body: event.data?.text() }; }
  const title = data.title || "נודניק";
  const options = {
    body: data.body || "",
    tag: data.tag || undefined,
    renotify: Boolean(data.tag),
    dir: "rtl",
    lang: "he",
    icon: "icons/icon-192.png",
    badge: "icons/badge-96.png",
    data: { url: data.url || "./", id: data.id || null, kind: data.kind },
    requireInteraction: data.kind === "nag",
    actions: data.kind === "nag"
      ? [{ action: "done", title: "✓ בוצע" }, { action: "snooze", title: "עוד 10 דק׳" }]
      : [],
  };
  event.waitUntil((async () => {
    await self.registration.showNotification(title, options);
    if (typeof data.badge === "number" && self.navigator.setAppBadge) {
      try {
        if (data.badge > 0) await self.navigator.setAppBadge(data.badge);
        else await self.navigator.clearAppBadge();
      } catch { /* ignore */ }
    }
  })());
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const d = event.notification.data || {};
  let url = new URL(d.url || "./", self.registration.scope);
  if (event.action && d.id) url.searchParams.set("action", event.action);
  event.waitUntil((async () => {
    const all = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    for (const client of all) {
      if (new URL(client.url).origin === url.origin) {
        client.postMessage({ type: "open", url: url.href });
        try { await client.focus(); } catch { /* ignore */ }
        return;
      }
    }
    await self.clients.openWindow(url.href);
  })());
});
