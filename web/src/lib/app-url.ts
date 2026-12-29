/**
 * Relative-base URL helpers enabling subpath reverse-proxy hosting (e.g. `/pipiclaw/`)
 * with zero daemon configuration changes.
 *
 * Reads the injected `<base href="...">` / `document.baseURI` once per lookup so root (`/`)
 * and subpath (`/pipiclaw/`) deployments share identical code paths.
 */

function normalizeBasePath(rawPathname: string): string {
  const withLead = rawPathname.startsWith("/") ? rawPathname : `/${rawPathname}`;
  const withTrail = withLead.endsWith("/") ? withLead : `${withLead}/`;
  return withTrail.replace(/\/{2,}/g, "/");
}

export function getAppBasePath(): string {
  if (typeof document === "undefined") return "/";
  try {
    const base = new URL(document.baseURI || "/", window.location.origin);
    return normalizeBasePath(base.pathname);
  } catch {
    return "/";
  }
}

/** Resolve an API or asset path (e.g. `/v1/console/models` or `sw.js`) against the app base path. */
export function resolveAppUrl(path: string): string {
  if (/^(?:https?:|wss?:|data:|blob:)/i.test(path)) return path;
  const trimmed = path.replace(/^\/+/, "");
  const basePath = getAppBasePath();
  return `${basePath}${trimmed}`;
}

/** Resolve a WebSocket endpoint path against the current origin and app base path. */
export function resolveAppWsUrl(path: string): string {
  if (typeof window === "undefined") return path;
  const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
  return `${protocol}//${window.location.host}${resolveAppUrl(path)}`;
}

/** Strip the mounted app base path prefix from `location.pathname` for SPA route parsing. */
export function stripAppBasePath(pathname: string, basePath = getAppBasePath()): string {
  const normalizedBase = normalizeBasePath(basePath);
  if (normalizedBase === "/") return pathname.startsWith("/") ? pathname : `/${pathname}`;
  const withoutTrailing = normalizedBase.slice(0, -1);
  if (pathname === withoutTrailing || pathname === normalizedBase) return "/";
  if (pathname.startsWith(normalizedBase)) {
    return `/${pathname.slice(normalizedBase.length)}`;
  }
  return pathname.startsWith("/") ? pathname : `/${pathname}`;
}

/** Prepend the mounted app base path to a normalized internal SPA route (e.g. `/tasks/t1`). */
export function withAppBasePath(routePath: string, basePath = getAppBasePath()): string {
  const normalizedBase = normalizeBasePath(basePath);
  const rel = routePath.replace(/^\/+/, "");
  if (normalizedBase === "/") return rel ? `/${rel}` : "/";
  return rel ? `${normalizedBase}${rel}` : normalizedBase;
}
