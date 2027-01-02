/**
 * Static asset host and SPA history fallback for Web Console (`dist/web-ui/`).
 *
 * Mounted on the TCP Fastify instance only when `channels.web.enabled === true`. Serves static
 * UI shells with zero user data so the login view can load before a session cookie exists.
 */
import { createReadStream, realpathSync } from "node:fs";
import { readFile, realpath, stat } from "node:fs/promises";
import { extname, isAbsolute, join, relative, resolve } from "node:path";
import type { FastifyInstance, FastifyReply } from "fastify";
import { fileStamp } from "../../shared/format.js";
import { notFound } from "../errors.js";
import { sendError } from "../http.js";

const STATIC_MIME: Record<string, string> = {
	".html": "text/html; charset=utf-8",
	".js": "text/javascript; charset=utf-8",
	".mjs": "text/javascript; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".json": "application/json; charset=utf-8",
	".webmanifest": "application/manifest+json; charset=utf-8",
	".svg": "image/svg+xml",
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".webp": "image/webp",
	".ico": "image/x-icon",
	".woff": "font/woff",
	".woff2": "font/woff2",
	".map": "application/json; charset=utf-8",
};

/** Paths served by the static SPA host without requiring API authentication. */
export function isStaticWebPath(method: string, pathname: string): boolean {
	if (method !== "GET" && method !== "HEAD") return false;
	if (pathname === "/v1" || pathname.startsWith("/v1/")) return false;
	return true;
}

function isWithin(candidate: string, root: string): boolean {
	const rel = relative(root, candidate);
	return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

const SPA_CSP =
	"default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self' ws: wss:; manifest-src 'self'; worker-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'";

function applyShellSecurityHeaders(reply: FastifyReply, isHtml: boolean): void {
	reply.header("x-content-type-options", "nosniff");
	reply.header("referrer-policy", "no-referrer");
	if (isHtml) {
		reply.header("x-frame-options", "DENY");
		reply.header("cache-control", "no-cache");
		reply.header("content-security-policy", SPA_CSP);
	}
}

function computeBaseHref(rawPath: string): string {
	const cleaned = rawPath.replace(/^\/+/, "");
	if (!cleaned) return "./";
	const segments = cleaned.split("/").filter(Boolean);
	const depth = rawPath.endsWith("/") ? segments.length : Math.max(0, segments.length - 1);
	return depth === 0 ? "./" : "../".repeat(depth);
}

function injectBaseHref(html: string, baseHref: string): string {
	const tag = `<base href="${baseHref}">`;
	if (/<base\s/i.test(html)) {
		return html.replace(/<base\s[^>]*>/i, tag);
	}
	return html.replace(/<head([^>]*)>/i, `<head$1>\n    ${tag}`);
}

export function registerStaticWebRoutes(app: FastifyInstance, staticDir: string): void {
	let rootReal: string;
	try {
		rootReal = realpathSync(staticDir);
	} catch {
		rootReal = resolve(staticDir);
	}
	const indexPath = join(rootReal, "index.html");
	// Cache the SPA shell in memory keyed by file change token so unauthenticated fallback
	// requests avoid hitting readFile while still picking up rebuilds immediately.
	let cachedIndexStamp = "";
	let cachedIndexHtml: string | undefined;

	const loadIndexHtml = async (): Promise<string | undefined> => {
		const stamp = fileStamp(indexPath);
		if (!stamp) {
			cachedIndexStamp = "";
			cachedIndexHtml = undefined;
			return undefined;
		}
		if (cachedIndexHtml !== undefined && stamp === cachedIndexStamp) {
			return cachedIndexHtml;
		}
		const indexStat = await stat(indexPath).catch(() => undefined);
		if (!indexStat?.isFile()) {
			cachedIndexStamp = "";
			cachedIndexHtml = undefined;
			return undefined;
		}
		const rawHtml = await readFile(indexPath, "utf8").catch(() => undefined);
		if (rawHtml === undefined) {
			cachedIndexStamp = "";
			cachedIndexHtml = undefined;
			return undefined;
		}
		cachedIndexStamp = stamp;
		cachedIndexHtml = rawHtml;
		return rawHtml;
	};

	const serveFile = async (reply: FastifyReply, filePath: string, immutable: boolean, headOnly: boolean) => {
		const ext = extname(filePath).toLowerCase();
		const isHtml = ext === ".html";
		const isServiceWorker = filePath.endsWith("/sw.js") || filePath.endsWith("\\sw.js");
		const isManifest = ext === ".webmanifest";
		const mime = STATIC_MIME[ext] ?? "application/octet-stream";
		applyShellSecurityHeaders(reply, isHtml);
		reply.header("content-type", mime);
		if (isServiceWorker) {
			reply.header("cache-control", "no-cache");
			reply.header("service-worker-allowed", "/");
		} else if (isManifest) {
			reply.header("cache-control", "no-cache");
		} else if (!isHtml) {
			reply.header("cache-control", immutable ? "public, max-age=31536000, immutable" : "public, max-age=300");
		}
		if (headOnly) {
			const info = await stat(filePath);
			reply.header("content-length", String(info.size));
			return reply.code(200).send();
		}
		return reply.code(200).send(createReadStream(filePath));
	};

	app.route({
		method: ["GET", "HEAD"],
		url: "/*",
		handler: async (request, reply) => {
			const rawPath = (request.url.split("?")[0] ?? "/").replace(/^\/+/, "");
			if (rawPath === "v1" || rawPath.startsWith("v1/")) {
				return sendError(reply, notFound("The requested endpoint", "not_found"));
			}
			const headOnly = request.method === "HEAD";

			if (rawPath) {
				let decoded: string;
				try {
					decoded = decodeURIComponent(rawPath);
				} catch {
					return sendError(reply, notFound("The requested asset", "not_found"));
				}
				if (decoded.includes("\0") || decoded.includes("\\")) {
					return sendError(reply, notFound("The requested asset", "not_found"));
				}
				const candidate = resolve(rootReal, decoded);
				if (isWithin(candidate, rootReal)) {
					const resolved = await realpath(candidate).catch(() => undefined);
					if (resolved && isWithin(resolved, rootReal)) {
						const info = await stat(resolved).catch(() => undefined);
						if (info?.isFile()) {
							const isHashedAsset = rawPath.startsWith("assets/");
							return serveFile(reply, resolved, isHashedAsset, headOnly);
						}
					}
				}
				// SPA deep links (e.g. `/tasks/release-1.0`) may contain dots in IDs and must fall back to index.html.
				const isSpaDeepLink = /^(?:c|tasks|runs)\/[^/]+$/.test(rawPath);
				// Missing explicit asset paths (e.g. /assets/missing.js or /foo.png) return 404 rather than HTML.
				if (!isSpaDeepLink && (rawPath.startsWith("assets/") || /\.[a-z0-9]{1,8}$/i.test(rawPath))) {
					return sendError(reply, notFound("The requested asset", "not_found"));
				}
			}

			const rawHtml = await loadIndexHtml();
			if (rawHtml === undefined) {
				return sendError(reply, notFound("Web Console static bundle", "not_found"));
			}
			const html = injectBaseHref(rawHtml, computeBaseHref(rawPath));
			const bodyBytes = Buffer.byteLength(html, "utf8");
			applyShellSecurityHeaders(reply, true);
			reply.header("content-type", STATIC_MIME[".html"]);
			reply.header("content-length", String(bodyBytes));
			if (headOnly) {
				return reply.code(200).send();
			}
			return reply.code(200).send(html);
		},
	});
}
