/**
 * Authority-scoped HMAC-SHA256 browser session cookies for Web Console.
 *
 * Security invariants:
 * - Cookie names are derived from the request authority (`http(s)://<host>`) so multiple local
 *   instances on different ports never clobber one another.
 * - Cookies carry `keyName` and `keyHashPrefix` (first 16 hex chars of the key's SHA-256). Every
 *   request re-validates against live `resolveKeys()`, so `pipiclaw webapi key remove <name>`
 *   immediately revokes all cookies minted by that key.
 * - `Secure` is set strictly from the listener's own TLS config, never from untrusted proxy headers.
 * - State-changing requests and WebSocket upgrades authenticated via cookie must pass same-origin
 *   checks (`Origin` / `Sec-Fetch-Site`).
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { chmod, mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { FastifyRequest } from "fastify";
import { writeFileAtomically } from "../../shared/atomic-file.js";
import { isPlainObject } from "../../shared/type-guards.js";
import { type Principal, principalDesksOf } from "../auth.js";
import type { WebApiKey } from "../config.js";

const COOKIE_VERSION = 1;
const COOKIE_PREFIX = "pipiclaw_web_";
export const SESSION_TTL_SECONDS = 30 * 24 * 60 * 60;
const KEY_HASH_PREFIX_LEN = 16;
const SECRET_BYTES = 32;
const LOGIN_WINDOW_MS = 60_000;
const LOGIN_MAX_PER_IP = 15;
const LOGIN_MAX_BUCKETS = 4_096;

export interface SessionCookiePayload {
	v: number;
	keyName: string;
	keyHashPrefix: string;
	authority: string;
	issuedAt: number;
	expiresAt: number;
}

/** Load or atomically mint the 32-byte HMAC signing key (mode 0600) so sessions survive restarts. */
export async function loadOrCreateSessionSecret(secretPath: string): Promise<Buffer> {
	try {
		const raw = (await readFile(secretPath, "utf-8")).trim();
		const buf = Buffer.from(raw, "hex");
		if (buf.length === SECRET_BYTES) {
			await chmod(secretPath, 0o600).catch(() => undefined);
			return buf;
		}
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
	const generated = randomBytes(SECRET_BYTES);
	await mkdir(dirname(secretPath), { recursive: true, mode: 0o700 });
	await writeFileAtomically(secretPath, `${generated.toString("hex")}\n`);
	await chmod(secretPath, 0o600).catch(() => undefined);
	return generated;
}

export function authorityOfRequest(request: FastifyRequest, tlsEnabled: boolean): string {
	const host = String(request.headers.host ?? "localhost")
		.trim()
		.toLowerCase();
	const raw = `${tlsEnabled ? "https" : "http"}://${host}`;
	try {
		return new URL(raw).origin;
	} catch {
		return raw;
	}
}

export function sessionCookieName(authority: string): string {
	const digest = createHash("sha256").update(authority).digest("hex").slice(0, 12);
	return `${COOKIE_PREFIX}${digest}`;
}

function signTokenBody(secret: Buffer, body: string): string {
	return createHmac("sha256", secret).update(`v${COOKIE_VERSION}.${body}`).digest("base64url");
}

export function mintSessionCookieToken(
	secret: Buffer,
	input: { key: WebApiKey; authority: string; nowSec?: number; ttlSec?: number },
): { token: string; expiresAt: number } {
	const issuedAt = input.nowSec ?? Math.floor(Date.now() / 1000);
	const expiresAt = issuedAt + (input.ttlSec ?? SESSION_TTL_SECONDS);
	const payload: SessionCookiePayload = {
		v: COOKIE_VERSION,
		keyName: input.key.name,
		keyHashPrefix: input.key.sha256.slice(0, KEY_HASH_PREFIX_LEN),
		authority: input.authority,
		issuedAt,
		expiresAt,
	};
	const body = Buffer.from(JSON.stringify(payload), "utf-8").toString("base64url");
	const sig = signTokenBody(secret, body);
	return { token: `v${COOKIE_VERSION}.${body}.${sig}`, expiresAt };
}

export function parseCookieHeader(header: string | undefined): Map<string, string> {
	const result = new Map<string, string>();
	if (!header) return result;
	for (const part of header.split(";")) {
		const eq = part.indexOf("=");
		if (eq <= 0) continue;
		const name = part.slice(0, eq).trim();
		const value = part.slice(eq + 1).trim();
		if (name && !result.has(name)) result.set(name, value);
	}
	return result;
}

/** True when the request explicitly presented this authority's Web Console session cookie. */
export function hasSessionCookie(cookieHeader: string | undefined, authority: string): boolean {
	return parseCookieHeader(cookieHeader).has(sessionCookieName(authority));
}

function safeStringEqual(a: string, b: string): boolean {
	const left = Buffer.from(a, "utf-8");
	const right = Buffer.from(b, "utf-8");
	if (left.length !== right.length) return false;
	return timingSafeEqual(left, right);
}

/** Verify a browser session cookie against `secret`, request authority, expiry, and live keys. */
export function authenticateSessionCookie(
	cookieHeader: string | undefined,
	options: {
		secret: Buffer;
		authority: string;
		keys: readonly WebApiKey[];
		nowSec?: number;
	},
): Principal | undefined {
	const cookies = parseCookieHeader(cookieHeader);
	const token = cookies.get(sessionCookieName(options.authority));
	if (!token) return undefined;

	const parts = token.split(".");
	if (parts.length !== 3 || parts[0] !== `v${COOKIE_VERSION}`) return undefined;
	const [, body, sig] = parts;
	if (!body || !sig) return undefined;

	const expectedSig = signTokenBody(options.secret, body);
	if (!safeStringEqual(sig, expectedSig)) return undefined;

	let parsed: unknown;
	try {
		parsed = JSON.parse(Buffer.from(body, "base64url").toString("utf-8"));
	} catch {
		return undefined;
	}
	if (
		!isPlainObject(parsed) ||
		parsed.v !== COOKIE_VERSION ||
		typeof parsed.keyName !== "string" ||
		typeof parsed.keyHashPrefix !== "string" ||
		typeof parsed.authority !== "string" ||
		typeof parsed.expiresAt !== "number"
	) {
		return undefined;
	}

	const nowSec = options.nowSec ?? Math.floor(Date.now() / 1000);
	if (parsed.authority !== options.authority) return undefined;
	if (parsed.expiresAt <= nowSec) return undefined;

	// Live lookup ensures removed or rotated keys revoke existing cookies immediately.
	const key = options.keys.find((candidate) => candidate.name === parsed.keyName);
	if (!key) return undefined;
	const expectedPrefix = key.sha256.slice(0, KEY_HASH_PREFIX_LEN);
	if (!safeStringEqual(parsed.keyHashPrefix, expectedPrefix)) return undefined;

	return { name: key.name, desks: principalDesksOf(key.desks), local: false };
}

export function buildSetCookieHeader(options: {
	authority: string;
	value: string;
	tlsEnabled: boolean;
	maxAgeSec: number;
}): string {
	const attrs = [
		`${sessionCookieName(options.authority)}=${options.value}`,
		"Path=/",
		"HttpOnly",
		"SameSite=Strict",
		`Max-Age=${Math.max(0, Math.floor(options.maxAgeSec))}`,
	];
	if (options.tlsEnabled) attrs.push("Secure");
	return attrs.join("; ");
}

/**
 * Verify that a cookie-authenticated state-changing HTTP request or WebSocket upgrade comes
 * from the same origin. Bearer-header requests bypass this check.
 *
 * When running plaintext behind an HTTPS-terminating reverse proxy (`!tlsEnabled`), browsers
 * send `Origin: https://<host>` and `Sec-Fetch-Site: same-origin` for the exact same host.
 * Downgrades (`http://` origin when `tlsEnabled === true`) are always rejected.
 */
export function isSameOriginCookieRequest(request: FastifyRequest, tlsEnabled: boolean): boolean {
	const expectedOrigin = authorityOfRequest(request, tlsEnabled);
	let expectedUrl: URL;
	try {
		expectedUrl = new URL(expectedOrigin);
	} catch {
		return false;
	}
	const origin = typeof request.headers.origin === "string" ? request.headers.origin.trim() : "";
	const secFetchSite =
		typeof request.headers["sec-fetch-site"] === "string"
			? request.headers["sec-fetch-site"].trim().toLowerCase()
			: "";

	if (secFetchSite && secFetchSite !== "same-origin" && secFetchSite !== "none") {
		return false;
	}
	if (origin) {
		try {
			const parsed = new URL(origin);
			if (parsed.origin === expectedUrl.origin) return true;
			if (
				!tlsEnabled &&
				secFetchSite === "same-origin" &&
				parsed.protocol === "https:" &&
				parsed.host.toLowerCase() === expectedUrl.host.toLowerCase()
			) {
				return true;
			}
			return false;
		} catch {
			return false;
		}
	}
	// If Origin is absent, only allow when browser explicitly marks same-origin.
	return secFetchSite === "same-origin";
}

/** Per-IP fixed-window rate limiter dedicated to login and invalid-credential probes. */
export class LoginRateLimiter {
	private readonly buckets = new Map<string, { count: number; resetAt: number }>();

	constructor(
		private readonly maxAttempts = LOGIN_MAX_PER_IP,
		private readonly windowMs = LOGIN_WINDOW_MS,
		private readonly maxBuckets = LOGIN_MAX_BUCKETS,
	) {}

	check(ip: string, now = Date.now()): { allowed: true } | { allowed: false; retryAfterSec: number } {
		const current = this.buckets.get(ip);
		if (current && current.resetAt > now) {
			if (current.count >= this.maxAttempts) {
				return { allowed: false, retryAfterSec: Math.max(1, Math.ceil((current.resetAt - now) / 1000)) };
			}
			current.count += 1;
			return { allowed: true };
		}
		if (current) {
			this.buckets.delete(ip);
		}
		const cap = Math.max(1, this.maxBuckets);
		if (this.buckets.size >= cap || this.buckets.size > 1_000) {
			for (const [key, entry] of this.buckets) {
				if (entry.resetAt <= now) this.buckets.delete(key);
			}
		}
		// Bound memory under IP-spray attacks by evicting the oldest entries once expired cleanup is insufficient.
		while (this.buckets.size >= cap) {
			const oldest = this.buckets.keys().next().value;
			if (oldest === undefined) break;
			this.buckets.delete(oldest);
		}
		this.buckets.set(ip, { count: 1, resetAt: now + this.windowMs });
		return { allowed: true };
	}
}
