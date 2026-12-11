// Service worker DayaliCompagnon — cache de l'app shell uniquement.
//
// Périmètre volontairement minimal : rendre la PWA
// installable et ouvrir l'écran même hors ligne. Aucune donnée utilisateur
// n'est mise en cache ici (les réponses Supabase ne sont jamais interceptées :
// seules les requêtes GET de même origine le sont). La clé de déchiffrement
// vit en mémoire de la page, et dans IndexedDB seulement si l'utilisateur a
// coché l'opt-in « Rester déverrouillé sur cet appareil » (clé non
// extractible, voir src/lib/device-key.ts) ; ce service worker n'y touche
// pas. Le déchiffrage des notifications push viendra en phase 3.
//
// Les URL sont relatives au scope du service worker pour fonctionner aussi
// bien à la racine (dev) que sous /Dayali/ (GitHub Pages).

const CACHE_NAME = "dayali-companion-shell-v3";
const APP_SHELL = [
  "./",
  "./index.html",
  "./manifest.webmanifest",
  "./appearance-boot.js",
  "./icons/icon-192.png",
  "./icons/icon-512.png",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => cache.addAll(APP_SHELL))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(keys.filter((key) => key !== CACHE_NAME).map((key) => caches.delete(key))),
      )
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return; // Supabase & co : réseau direct, jamais de cache.

  // Navigation : réseau d'abord (nouvelle version dès qu'elle existe),
  // repli sur l'app shell en cache hors ligne.
  if (request.mode === "navigate") {
    event.respondWith(
      fetch(request).catch(() =>
        caches.match("./index.html", { ignoreSearch: true }).then(
          (cached) => cached ?? new Response("Hors ligne", { status: 503 }),
        ),
      ),
    );
    return;
  }

  // Assets statiques (JS/CSS hashés, icônes) : cache d'abord, réseau en
  // arrière-plan pour rafraîchir (stale-while-revalidate).
  event.respondWith(
    caches.match(request, { ignoreSearch: true }).then((cached) => {
      const network = fetch(request)
        .then((response) => {
          if (response.ok) {
            const copy = response.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(request, copy));
          }
          return response;
        })
        .catch(() => cached);
      return cached ?? network;
    }),
  );
});
