/* Pipiclaw Web Console Service Worker — App Shell & hashed static asset cache only.
 * Derives its mount prefix from registration scope so subpath reverse proxies work identically
 * to root deployments. Never intercepts or caches `/v1/*` API, auth, media, WebSocket, or SSE.
 */
const CACHE_PREFIX = "pipiclaw-shell-";
const CACHE_NAME = `${CACHE_PREFIX}v3`;
const SCOPE_PATH = new URL(self.registration.scope).pathname.replace(/\/?$/, "/");
const SHELL_ASSETS = [
  SCOPE_PATH,
  `${SCOPE_PATH}manifest.webmanifest`,
  `${SCOPE_PATH}brand-mark.svg`,
  `${SCOPE_PATH}theme-init.js`,
];

const OFFLINE_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta name="color-scheme" content="light dark" />
  <title>连接中断 · Pipiclaw</title>
  <style>
    body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", system-ui, sans-serif; display: grid; place-items: center; min-height: 100dvh; background: #fff; color: #1d1f23; padding: 24px; }
    @media (prefers-color-scheme: dark) { body { background: #1e2022; color: #f2f3f5; } .card { background: #26292d; border-color: #363a40; } .muted { color: #a6aab2; } }
    .card { max-width: 380px; width: 100%; border: 1px solid #e5e7eb; border-radius: 16px; padding: 24px; text-align: center; }
    h1 { margin: 0 0 8px; font-size: 16px; font-weight: 600; }
    .muted { margin: 0 0 18px; font-size: 13px; line-height: 1.6; color: #666b75; }
    button { height: 34px; padding: 0 16px; border-radius: 8px; border: 0; background: #1470e4; color: #fff; font-size: 13px; cursor: pointer; }
  </style>
</head>
<body>
  <div class="card">
    <h1>Pipiclaw 服务暂时不可达</h1>
    <p class="muted">本地服务可能正在重启或尚未启动，请确认 <code>pipiclaw status</code> 运行正常后重试。</p>
    <button type="button" onclick="location.reload()">重新连接</button>
  </div>
</body>
</html>`;

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => cache.addAll(SHELL_ASSETS))
      .catch(() => undefined)
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(keys.filter((k) => k.startsWith(CACHE_PREFIX) && k !== CACHE_NAME).map((k) => caches.delete(k))),
      )
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (!url.pathname.startsWith(SCOPE_PATH)) return;
  const relPath = url.pathname.slice(SCOPE_PATH.length);
  // Never intercept API, auth, media, WebSocket, or SSE paths.
  if (relPath === "v1" || relPath.startsWith("v1/")) return;

  // Page navigations: network-first so upgrades load immediately; fall back to cached shell when offline.
  if (request.mode === "navigate") {
    event.respondWith(
      fetch(request)
        .then((response) => {
          // Only cache the root mount HTML so deep-route `<base href="../">` shells never poison it.
          if (response.ok && url.pathname === SCOPE_PATH) {
            const copy = response.clone();
            void caches.open(CACHE_NAME).then((cache) => cache.put(SCOPE_PATH, copy));
          }
          return response;
        })
        .catch(async () => {
          const cached = await caches.match(SCOPE_PATH);
          if (cached) return cached;
          return new Response(OFFLINE_HTML, {
            status: 503,
            headers: { "content-type": "text/html; charset=utf-8" },
          });
        }),
    );
    return;
  }

  // Content-hashed Vite assets: cache-first.
  // Normalize nested deep-link asset requests (e.g. `/c/assets/index-xxx.js`) back to root `${SCOPE_PATH}assets/...`.
  const assetsMarkerIdx = relPath.startsWith("assets/") ? 0 : relPath.indexOf("/assets/");
  if (assetsMarkerIdx !== -1) {
    const normalizedRel = assetsMarkerIdx === 0 ? relPath : relPath.slice(assetsMarkerIdx + 1);
    const canonicalAssetUrl = `${self.location.origin}${SCOPE_PATH}${normalizedRel}${url.search}`;
    event.respondWith(
      caches.match(canonicalAssetUrl).then(
        (cached) =>
          cached ??
          fetch(canonicalAssetUrl).then((response) => {
            if (response.ok) {
              const copy = response.clone();
              void caches.open(CACHE_NAME).then((cache) => cache.put(canonicalAssetUrl, copy));
            }
            return response;
          }),
      ),
    );
  }
});
