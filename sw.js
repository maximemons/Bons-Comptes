// Service worker de Bons Comptes : rappels des retours en retard, appli hors ligne.
//  - "push" : message envoyé chaque matin par la Cloud Function (Firebase Cloud Messaging) ;
//  - "periodicsync" : Chrome/Android, appli installée, le navigateur réveille le SW de temps en temps ;
//  - "notificationclick" : ouvre le prêt concerné.

importScripts("./js/loans-core.js");

const L = self.BCLoans;
const SHELL = "bc-shell-v2";
const SHELL_FILES = [
  "./", "./index.html", "./css/style.css", "./manifest.webmanifest", "./favicon.svg",
  "./js/app.js", "./js/firebase-config.js", "./js/loans-core.js", "./js/notifications.js",
  "./js/signature-pad.js", "./js/images.js", "./js/receipt-pdf.js", "./js/vendor/jspdf.umd.min.js",
  "./icons/icon-192.png", "./icons/badge-96.png"
];

self.addEventListener("install", e => {
  e.waitUntil(caches.open(SHELL).then(c => c.addAll(SHELL_FILES)).catch(() => {}).then(() => self.skipWaiting()));
});

self.addEventListener("activate", e => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) if (k !== SHELL) await caches.delete(k);
    await self.clients.claim();
  })());
});

// Réseau d'abord pour nos propres fichiers, cache en secours (hors ligne)
self.addEventListener("fetch", e => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET" || url.origin !== self.location.origin) return;
  e.respondWith((async () => {
    try {
      const res = await fetch(e.request);
      if (res.ok) {
        const copy = res.clone();
        caches.open(SHELL).then(c => c.put(e.request, copy)).catch(() => {});
      }
      return res;
    } catch {
      return (await caches.match(e.request)) || (await caches.match("./index.html")) || Response.error();
    }
  })());
});

async function markSeenToday() {
  const seen = new Set((await L.kvGet("seen").catch(() => null)) || []);
  seen.add(L.dayKey());
  await L.kvSet("seen", [...seen].slice(-60)).catch(() => {});
}

async function checkLate() {
  const list = (await L.kvGet("snapshot").catch(() => null)) || [];
  if (!list.length) return;
  const seen = new Set((await L.kvGet("seen").catch(() => null)) || []);
  const due = L.dueReminder(list, Date.now(), seen);
  if (!due) return;
  seen.add(due.key);
  await self.registration.showNotification(due.notification.title, due.notification.options);
  await L.kvSet("seen", [...seen].slice(-60));
}

self.addEventListener("periodicsync", e => {
  if (e.tag === "bc-late") e.waitUntil(checkLate());
});

// Message FCM "data" : { title, body, url, tag }
self.addEventListener("push", e => {
  let payload = {};
  try { payload = e.data ? e.data.json() : {}; } catch { payload = { body: e.data ? e.data.text() : "" }; }
  const d = payload.data || payload.notification || payload;
  e.waitUntil((async () => {
    await self.registration.showNotification(d.title || "Bons Comptes", {
      body: d.body || "",
      tag: d.tag || "bc-late",
      icon: "icons/icon-192.png",
      badge: "icons/badge-96.png",
      data: { url: d.url || "./#/" }
    });
    await markSeenToday();
  })());
});

self.addEventListener("notificationclick", e => {
  e.notification.close();
  const url = new URL(e.notification.data?.url || "./#/", self.registration.scope).href;
  e.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    for (const w of wins) {
      if (w.url.startsWith(self.registration.scope)) {
        await w.focus();
        if ("navigate" in w) return w.navigate(url);
        return;
      }
    }
    return self.clients.openWindow(url);
  })());
});
