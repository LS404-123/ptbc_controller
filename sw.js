const CACHE_PREFIX = "ptbc-a01-";
const CACHE = `${CACHE_PREFIX}v26`;
const SCOPE = new URL(self.registration.scope);
const APP_PAGE = new URL("index.html", SCOPE).href;
const PAGE_TYPES = ["text/html"];
const REQUIRED = scopedAssets([
  ["manifest.json", ["application/manifest+json", "application/json"]],
  ["icon.svg", ["image/svg+xml"]],
]);
const WALLPAPERS = scopedAssets([
  ["gengar_bg.png", ["image/png"]],
  ["gengar_art1.jpg", ["image/jpeg"]],
  ["gengar_art2.png", ["image/png"]],
  ["gengar_art3.png", ["image/png"]],
]);
const WALLPAPER_TIMEOUT_MS = 10_000;

function scopedAssets(entries) {
  return new Map(entries.map(([path, types]) => [new URL(path, SCOPE).href, types]));
}

function isPreviousCache(name) {
  return name.startsWith(CACHE_PREFIX) && name !== CACHE;
}

self.addEventListener("install", (e) => {
  e.waitUntil((async () => {
    const page = await fetchVerified(APP_PAGE, PAGE_TYPES);
    const cache = await caches.open(CACHE);
    await Promise.all([...REQUIRED].map(async ([url, types]) => cache.put(url, await fetchVerified(url, types))));
    await cache.put(APP_PAGE, page);
    const previous = (await caches.keys()).filter(isPreviousCache).reverse();
    const downloads = new AbortController();
    const timer = setTimeout(() => downloads.abort(), WALLPAPER_TIMEOUT_MS);
    try {
      await Promise.allSettled([...WALLPAPERS].map(([url, types]) =>
        cacheWallpaper(cache, url, types, previous, downloads.signal)
      ));
    } finally {
      clearTimeout(timer);
    }
    await self.skipWaiting();
  })());
});

self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys().then((keys) => Promise.all(
      keys.filter(isPreviousCache).map((k) => caches.delete(k))
    )).then(() => self.clients.claim())
  );
});

function matchesType(response, types) {
  if (response?.status !== 200) return false;
  const type = response.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase();
  return types.includes(type);
}

async function fetchVerified(url, types, signal) {
  const response = await fetch(url, { cache: "no-cache", redirect: "error", signal });
  if (!matchesType(response, types)) throw new Error(`Invalid response for ${url}`);
  if (url === APP_PAGE) {
    const html = await response.clone().text();
    if (!html.includes('id="btnConn"') || !html.trimEnd().endsWith("</html>")) throw new Error("Invalid controller page");
  }
  return response;
}

async function cacheWallpaper(cache, url, types, previous, signal) {
  try {
    await cache.put(url, await fetchVerified(url, types, signal));
  } catch {
    for (const cacheName of previous) {
      const saved = await caches.match(url, { cacheName });
      if (matchesType(saved, types)) {
        await cache.put(url, saved);
        return;
      }
    }
  }
}

async function loadResource(url, types) {
  const response = await fetchVerified(url, types).catch(() => null);
  if (!response) return (await caches.match(url, { cacheName: CACHE })) || Response.error();
  await caches.open(CACHE).then((cache) => cache.put(url, response.clone())).catch(() => {});
  return response;
}

self.addEventListener("fetch", (e) => {
  if (e.request.method !== "GET") return;
  const url = new URL(e.request.url);
  if (url.origin !== SCOPE.origin || !url.pathname.startsWith(SCOPE.pathname)) return;
  url.search = "";
  const resource = url.href === SCOPE.href ? APP_PAGE : url.href;
  const types = resource === APP_PAGE ? PAGE_TYPES : REQUIRED.get(resource) || WALLPAPERS.get(resource);
  if (types) e.respondWith(loadResource(resource, types));
});
