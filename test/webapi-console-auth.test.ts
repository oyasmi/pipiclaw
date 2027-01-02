import { mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { generateWebApiKey, hashWebApiKey } from "../src/channel/config.js";
import {
	authenticateSessionCookie,
	LoginRateLimiter,
	loadOrCreateSessionSecret,
	mintSessionCookieToken,
	sessionCookieName,
} from "../src/webapi/console/auth-cookie.js";
import { WebApiServer } from "../src/webapi/server.js";
import { WebApiService } from "../src/webapi/service.js";
import { WebApiStore } from "../src/webapi/store.js";
import { useTempDirs } from "./helpers/fixtures.js";

describe("Web Console cookie authentication, instant revocation, and CSRF protection", () => {
	const tempDir = useTempDirs("pipiclaw-web-auth-");

	it("scopes cookies by authority, expires old cookies, and revokes instantly when key is removed or rotated", async () => {
		const secretPath = join(tempDir(), "web-session.secret");
		const secret = await loadOrCreateSessionSecret(secretPath);
		const reloaded = await loadOrCreateSessionSecret(secretPath);
		expect(reloaded.equals(secret)).toBe(true);

		const rawKey = generateWebApiKey();
		const keyEntry = { name: "web", sha256: hashWebApiKey(rawKey), desks: ["default"] };
		const authorityA = "http://127.0.0.1:8787";
		const authorityB = "http://127.0.0.1:9797";
		expect(sessionCookieName(authorityA)).not.toBe(sessionCookieName(authorityB));

		const minted = mintSessionCookieToken(secret, {
			key: keyEntry,
			authority: authorityA,
			nowSec: 1_000,
			ttlSec: 60,
		});
		const cookieHeader = `${sessionCookieName(authorityA)}=${minted.token}`;

		// Valid within TTL & authority
		expect(
			authenticateSessionCookie(cookieHeader, { secret, authority: authorityA, keys: [keyEntry], nowSec: 1_010 }),
		).toEqual({ name: "web", desks: ["default"], local: false });

		// Wildcard "*" key unlocks unrestricted desks on cookie principal
		const wildcardKey = { ...keyEntry, desks: ["*"] };
		expect(
			authenticateSessionCookie(cookieHeader, { secret, authority: authorityA, keys: [wildcardKey], nowSec: 1_010 }),
		).toEqual({ name: "web", desks: undefined, local: false });

		// Cross-authority cookie ignored
		expect(
			authenticateSessionCookie(cookieHeader, { secret, authority: authorityB, keys: [keyEntry], nowSec: 1_010 }),
		).toBeUndefined();

		// Expired cookie rejected
		expect(
			authenticateSessionCookie(cookieHeader, { secret, authority: authorityA, keys: [keyEntry], nowSec: 1_061 }),
		).toBeUndefined();

		// Key removed -> instant revocation
		expect(
			authenticateSessionCookie(cookieHeader, { secret, authority: authorityA, keys: [], nowSec: 1_010 }),
		).toBeUndefined();

		// Key rotated (same name, different sha256) -> instant revocation
		const rotatedKey = { name: "web", sha256: hashWebApiKey(generateWebApiKey()), desks: ["default"] };
		expect(
			authenticateSessionCookie(cookieHeader, { secret, authority: authorityA, keys: [rotatedKey], nowSec: 1_010 }),
		).toBeUndefined();
	});

	it("enforces login rate limits, instant key removal on live server, and same-origin CSRF on cookie writes", async () => {
		const dir = tempDir();
		const stateDir = join(dir, "state");
		const webDir = join(dir, "web");
		mkdirSync(stateDir, { recursive: true });
		mkdirSync(webDir, { recursive: true });
		writeFileSync(join(webDir, "index.html"), "<!doctype html><html><body>OK</body></html>");

		const rawKey = generateWebApiKey();
		const initialKeys = [{ name: "web", sha256: hashWebApiKey(rawKey), desks: ["default"] }];
		const keysPath = join(stateDir, "keys.json");
		writeFileSync(keysPath, JSON.stringify({ version: 1, keys: initialKeys }));

		const secret = await loadOrCreateSessionSecret(join(stateDir, "web-session.secret"));
		const store = await WebApiStore.open(stateDir);
		const service = new WebApiService({ store });
		const audited: Array<{ reason?: string; path?: string }> = [];
		const app = await WebApiServer.build("tcp", {
			config: { socket: false, tcp: { host: "127.0.0.1", port: 8787, loopback: true }, keys: initialKeys },
			service,
			socketPath: join(stateDir, "api.sock"),
			keysPath,
			web: { enabled: true, staticDir: webDir },
			sessionSecret: secret,
			audit: (event) => {
				if (event.type === "webapi-auth") {
					audited.push({ reason: event.reason, path: event.path });
				}
			},
		});

		try {
			// Static shell is accessible without auth
			const htmlRes = await app.inject({ method: "GET", url: "/", headers: { host: "127.0.0.1:8787" } });
			expect(htmlRes.statusCode).toBe(200);
			expect(htmlRes.headers["x-frame-options"]).toBe("DENY");

			// Direct local loopback skips key login and authenticates immediately as `local`.
			const localSession = await app.inject({
				method: "GET",
				url: "/v1/console/auth/session",
				headers: { host: "127.0.0.1:8787" },
			});
			expect(localSession.statusCode).toBe(200);
			expect(localSession.json()).toMatchObject({
				authenticated: true,
				principal: { name: "local", desks: null, local: true },
			});
			const localCmds = await app.inject({
				method: "GET",
				url: "/v1/console/commands",
				headers: { host: "127.0.0.1:8787" },
			});
			expect(localCmds.statusCode).toBe(200);

			// Proxied / remote session probe before login returns authenticated: false (200).
			const before = await app.inject({
				method: "GET",
				url: "/v1/console/auth/session",
				headers: { host: "127.0.0.1:8787", "x-forwarded-for": "203.0.113.10" },
			});
			expect(before.statusCode).toBe(200);
			expect(before.json()).toMatchObject({ authenticated: false });

			// Additional proxy headers (`x-forwarded-host`, `x-forwarded-proto`, `via`) also block loopback bypass.
			for (const proxyHeader of ["x-forwarded-host", "x-forwarded-proto", "via"] as const) {
				const proxied = await app.inject({
					method: "GET",
					url: "/v1/console/commands",
					headers: { host: "127.0.0.1:8787", [proxyHeader]: "proxy.internal" },
				});
				expect(proxied.statusCode).toBe(401);
			}

			// Remote IP without key is rejected on protected console routes.
			const remoteUnauth = await app.inject({
				method: "GET",
				url: "/v1/console/commands",
				remoteAddress: "192.168.1.50",
				headers: { host: "127.0.0.1:8787" },
			});
			expect(remoteUnauth.statusCode).toBe(401);

			// Login sets HttpOnly SameSite=Strict cookie
			const login = await app.inject({
				method: "POST",
				url: "/v1/console/auth/login",
				headers: { host: "127.0.0.1:8787", "content-type": "application/json" },
				payload: { key: rawKey },
			});
			expect(login.statusCode).toBe(200);
			const setCookie = String(login.headers["set-cookie"] ?? "");
			expect(setCookie).toContain("HttpOnly");
			expect(setCookie).toContain("SameSite=Strict");
			expect(setCookie).not.toContain("Secure");
			const cookiePair = setCookie.split(";")[0]!;

			// Cookie GET succeeds
			const cmdRes = await app.inject({
				method: "GET",
				url: "/v1/console/commands",
				headers: { host: "127.0.0.1:8787", cookie: cookiePair },
			});
			expect(cmdRes.statusCode).toBe(200);
			expect(cmdRes.json().builtIn.length).toBeGreaterThan(0);

			// Cookie POST from cross-origin rejected with 403 CSRF
			const crossOriginPost = await app.inject({
				method: "POST",
				url: "/v1/conversations",
				headers: {
					host: "127.0.0.1:8787",
					cookie: cookiePair,
					origin: "https://evil.example",
					"content-type": "application/json",
				},
				payload: {},
			});
			expect(crossOriginPost.statusCode).toBe(403);
			expect(crossOriginPost.json().error.code).toBe("csrf_origin_mismatch");

			// Cookie POST from same origin succeeds
			const sameOriginPost = await app.inject({
				method: "POST",
				url: "/v1/conversations",
				headers: {
					host: "127.0.0.1:8787",
					cookie: cookiePair,
					origin: "http://127.0.0.1:8787",
					"content-type": "application/json",
				},
				payload: {},
			});
			expect(sameOriginPost.statusCode).toBe(200);

			// Desk-scoped keys cannot mutate desk cwd or create a desk with a custom cwd (requires settings access).
			const scopedCwdPatch = await app.inject({
				method: "PATCH",
				url: "/v1/console/desks/default/cwd",
				headers: {
					host: "127.0.0.1:8787",
					cookie: cookiePair,
					origin: "http://127.0.0.1:8787",
					"content-type": "application/json",
				},
				payload: { cwd: "/tmp" },
			});
			expect(scopedCwdPatch.statusCode).toBe(403);
			expect(scopedCwdPatch.json().error.code).toBe("settings_forbidden");

			const scopedDeskCreateWithCwd = await app.inject({
				method: "POST",
				url: "/v1/console/desks",
				headers: {
					host: "127.0.0.1:8787",
					cookie: cookiePair,
					origin: "http://127.0.0.1:8787",
					"content-type": "application/json",
				},
				payload: { name: "default", cwd: "/tmp" },
			});
			expect(scopedDeskCreateWithCwd.statusCode).toBe(403);
			expect(scopedDeskCreateWithCwd.json().error.code).toBe("settings_forbidden");

			// HTTPS-terminating reverse proxy: same-host `https://` Origin with `Sec-Fetch-Site: same-origin`
			// is accepted when the backend listener runs plaintext HTTP behind TLS termination.
			const tlsProxyPost = await app.inject({
				method: "POST",
				url: "/v1/conversations",
				headers: {
					host: "127.0.0.1:8787",
					cookie: cookiePair,
					origin: "https://127.0.0.1:8787",
					"sec-fetch-site": "same-origin",
					"content-type": "application/json",
				},
				payload: {},
			});
			expect(tlsProxyPost.statusCode).toBe(200);

			// Malformed percent-encoding uses the canonical OpenAI 400 error envelope
			const badUrl = await app.inject({
				method: "GET",
				url: "/v1/models/%zz",
				headers: { host: "127.0.0.1:8787" },
			});
			expect(badUrl.statusCode).toBe(400);
			expect(badUrl.json().error).toMatchObject({ code: "invalid_url", type: "invalid_request_error" });
			expect(badUrl.headers["x-content-type-options"]).toBe("nosniff");
			expect(badUrl.headers["cache-control"]).toBe("no-store");

			// Wildcard CORS does not bleed onto static shell or console routes
			const rootCors = await app.inject({
				method: "GET",
				url: "/",
				headers: { host: "127.0.0.1:8787", origin: "https://evil.example" },
			});
			expect(rootCors.statusCode).toBe(200);
			expect(rootCors.headers["access-control-allow-origin"]).toBeUndefined();

			const consolePreflight = await app.inject({
				method: "OPTIONS",
				url: "/v1/console/desks",
				headers: {
					host: "127.0.0.1:8787",
					origin: "https://evil.example",
					"access-control-request-method": "POST",
				},
			});
			expect(consolePreflight.statusCode).toBe(403);

			// Cross-origin logout is rejected to prevent CSRF session clearing
			const crossOriginLogout = await app.inject({
				method: "POST",
				url: "/v1/console/auth/logout",
				headers: {
					host: "127.0.0.1:8787",
					origin: "https://evil.example",
					"sec-fetch-site": "cross-site",
				},
			});
			expect(crossOriginLogout.statusCode).toBe(403);
			expect(crossOriginLogout.json().error.code).toBe("csrf_origin_mismatch");

			// Static shell & auth session probe do not consume TCP rate limit bucket
			expect(htmlRes.headers["x-ratelimit-limit"]).toBeUndefined();
			expect(localSession.headers["x-ratelimit-limit"]).toBeUndefined();

			// Loopback Host header with mismatched port is rejected (403 on loopback listener)
			const wrongPortSession = await app.inject({
				method: "GET",
				url: "/v1/console/auth/session",
				headers: { host: "127.0.0.1:9999" },
			});
			expect(wrongPortSession.statusCode).toBe(403);
			expect(wrongPortSession.json().error.code).toBe("host_not_allowed");

			// API JSON responses include nosniff, no-referrer, and no-store
			expect(localCmds.headers["x-content-type-options"]).toBe("nosniff");
			expect(localCmds.headers["referrer-policy"]).toBe("no-referrer");
			expect(localCmds.headers["cache-control"]).toBe("no-store");

			// Removing key from keys.json immediately revokes the cookie on the next request
			writeFileSync(keysPath, JSON.stringify({ version: 1, keys: [] }));
			const future = new Date(Date.now() + 2_000);
			utimesSync(keysPath, future, future);
			const revokedRes = await app.inject({
				method: "GET",
				url: "/v1/console/commands",
				headers: { host: "127.0.0.1:8787", cookie: cookiePair },
			});
			expect(revokedRes.statusCode).toBe(401);

			// Forged / revoked session cookie probes on GET /v1/console/auth/session are audited and rate-limited.
			const forgedCookie = `${sessionCookieName("http://127.0.0.1:8787")}=v1.Zm9yZ2Vk.invalidsig`;
			const auditedBefore = audited.length;
			for (let i = 0; i < 15; i++) {
				const probe = await app.inject({
					method: "GET",
					url: "/v1/console/auth/session",
					remoteAddress: "198.51.100.77",
					headers: { host: "127.0.0.1:8787", cookie: forgedCookie },
				});
				expect(probe.statusCode).toBe(200);
				expect(probe.json()).toMatchObject({ authenticated: false });
			}
			const cookieAuditEvents = audited
				.slice(auditedBefore)
				.filter((e) => e.path === "/v1/console/auth/session" && e.reason === "invalid_key");
			expect(cookieAuditEvents.length).toBe(15);

			const throttledProbe = await app.inject({
				method: "GET",
				url: "/v1/console/auth/session",
				remoteAddress: "198.51.100.77",
				headers: { host: "127.0.0.1:8787", cookie: forgedCookie },
			});
			expect(throttledProbe.statusCode).toBe(429);
		} finally {
			await app.close();
			await store.close();
		}

		// Unit test login rate limiter boundary and bounded maxBuckets capacity
		const limiter = new LoginRateLimiter(15, 60_000);
		for (let i = 0; i < 15; i++) {
			expect(limiter.check("127.0.0.1", 10_000).allowed).toBe(true);
		}
		expect(limiter.check("127.0.0.1", 10_000).allowed).toBe(false);
		expect(limiter.check("127.0.0.1", 70_001).allowed).toBe(true);

		const capped = new LoginRateLimiter(1, 60_000, 2);
		expect(capped.check("10.0.0.1", 1_000).allowed).toBe(true);
		expect(capped.check("10.0.0.2", 1_000).allowed).toBe(true);
		expect(capped.check("10.0.0.1", 1_000).allowed).toBe(false);
		// A 3rd distinct IP evicts the oldest bucket (10.0.0.1) while keeping 10.0.0.2 tracked.
		expect(capped.check("10.0.0.3", 1_000).allowed).toBe(true);
		expect(capped.check("10.0.0.2", 1_000).allowed).toBe(false);
		expect(capped.check("10.0.0.1", 1_000).allowed).toBe(true);
	});
});
