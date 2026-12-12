// Kill-switch for origins that once served the previous Fathom app (spec 14 §2). That app registered a worker at /sw.js, which answers every page from
// its own cache, so a returning browser would keep getting the old app. The browser re-fetches this script when a page of the origin opens; this
// worker replaces the old one, deletes the old app's caches (never the new app's own `fathom-shell-*`), unregisters itself and reloads open pages from
// the network, which then register the new app's worker (/service-worker.js). It stays for a few releases and does nothing on an origin that never had
// the old app. It is plain JavaScript, not built, so it is exactly what the old browsers fetch.
self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      try {
        for (const key of await caches.keys()) if (!key.startsWith('fathom-shell-')) await caches.delete(key);
      } catch {
        // Unregistering matters more than the caches.
      }
      await self.registration.unregister();
      const pages = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      for (const page of pages) {
        try {
          await page.navigate(page.url);
        } catch {
          // A page that cannot be navigated is reloaded by its person.
        }
      }
    })(),
  );
});

// While it waits to be unregistered it answers nothing itself: every request goes to the network.
self.addEventListener('fetch', () => {});
