const BUILD_VERSION = "__VOICENOTE_BUILD_VERSION__";
const SHELL_CACHE_PREFIX = "voicenote-shell-";
const CACHE = `${SHELL_CACHE_PREFIX}${BUILD_VERSION}`;
const SHELL = [
  "./",
  "./manifest.webmanifest",
  "./icon.svg",
  "./icon.png",
  "./fonts/Vazirmatn[wght].woff2",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE).then((cache) => cache.addAll(SHELL))
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key.startsWith(SHELL_CACHE_PREFIX) && key !== CACHE)
            .map((key) => caches.delete(key))
        )
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener("message", (event) => {
  const data = event.data;
  if (!data || typeof data !== "object") return;
  if (data.type === "SKIP_WAITING") {
    void self.skipWaiting();
    return;
  }
  if (data.type === "GET_VERSION" && event.ports && event.ports[0]) {
    event.ports[0].postMessage({ version: BUILD_VERSION });
  }
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (
    url.pathname.includes("/api/") ||
    url.pathname.endsWith("/sw.js") ||
    url.pathname.endsWith("/denoise_voice_core_bg.wasm") ||
    url.pathname.endsWith("/ort-wasm-simd-threaded.wasm")
  ) {
    // Never cache sw.js; large AI WASM binaries are managed directly in voicenote-ai-models-v1
    // to avoid double-caching and Service Worker stream-clone stalls on tablets.
    return;
  }

  event.respondWith(
    fetch(request)
      .then((response) => {
        if (response.ok && response.type === "basic") {
          const copy = response.clone();
          void caches.open(CACHE).then((cache) => cache.put(request, copy));
        }
        return response;
      })
      .catch(async () => {
        const cached = await caches.match(request);
        if (cached) return cached;
        if (request.mode === "navigate") {
          const fallback = await caches.match("./");
          if (fallback) return fallback;
        }
        return Response.error();
      })
  );
});
