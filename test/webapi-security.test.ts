import { existsSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { generateWebApiKey as generateKey, hashWebApiKey as hashKey } from "../src/channel/config.js";
import type { Ingress } from "../src/channel/ingress.js";
import { StartupRefusal } from "../src/desk/startup-error.js";
import type { WebApiConfig } from "../src/webapi/config.js";
import { RATE_LIMIT_PER_MINUTE } from "../src/webapi/limits.js";
import { WebApiServer } from "../src/webapi/server.js";
import type { WebApiService } from "../src/webapi/service.js";
import { WebApiTransport } from "../src/webapi/transport.js";

const key = generateKey();
const otherKey = generateKey();
const config: WebApiConfig = {
	socket: true,
	tcp: { host: "127.0.0.1", port: 8787, loopback: true },
	keys: [
		{ name: "ci", sha256: hashKey(key), desks: ["default"] },
		{ name: "other", sha256: hashKey(otherKey), desks: ["default"] },
	],
};
const HOST = "127.0.0.1:8787";

describe("webapi door guards", () => {
	const audited: Array<{ type: string; reason?: string }> = [];
	const apps: Array<{ close(): Promise<unknown> }> = [];
	afterEach(async () => {
		audited.length = 0;
		await Promise.all(apps.splice(0).map((app) => app.close()));
	});

	async function app(listener: "tcp" | "socket", keysPath?: string) {
		const instance = await WebApiServer.build(listener, {
			config,
			service: {} as WebApiService,
			socketPath: "/unused",
			keysPath,
			audit: (event) => audited.push(event as never),
		});
		apps.push(instance);
		return instance;
	}
	const bearer = { authorization: `Bearer ${key}`, host: HOST };

	it("turns away a bad caller before reading its body, and hot-reloads keys when state/webapi/keys.json changes", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pipiclaw-keys-"));
		const keysPath = join(dir, "keys.json");
		writeFileSync(keysPath, JSON.stringify({ version: 1, keys: config.keys }));
		try {
			const tcp = await app("tcp", keysPath);
			// A malformed body would be a 400 if it were parsed; 401 proves the door shut first (INV-6).
			const garbage = {
				method: "POST",
				url: "/v1/responses",
				payload: "{not json",
				headers: { host: HOST, "content-type": "application/json", origin: "https://client.example" },
			} as const;
			for (const headers of [garbage.headers, { ...garbage.headers, authorization: "Bearer wrong" }]) {
				const res = await tcp.inject({ ...garbage, headers });
				expect(res.statusCode).toBe(401);
				expect(res.headers["access-control-allow-origin"]).toBe("*");
				expect(res.json().error).toMatchObject({
					type: "invalid_request_error",
					code: "invalid_api_key",
					param: null,
				});
			}
			expect(audited.filter((e) => e.type === "webapi-auth").map((e) => e.reason)).toEqual([
				"missing_key",
				"invalid_key",
			]);

			// Adding a new key to state/webapi/keys.json takes effect immediately without restarting the server.
			const dynamicKey = generateKey();
			expect(
				(await tcp.inject({ url: "/v1/models", headers: { host: HOST, authorization: `Bearer ${dynamicKey}` } }))
					.statusCode,
			).toBe(401);
			writeFileSync(
				keysPath,
				JSON.stringify({
					version: 1,
					keys: [...config.keys, { name: "added", sha256: hashKey(dynamicKey), desks: ["default"] }],
				}),
			);
			const future = new Date(Date.now() + 5_000);
			utimesSync(keysPath, future, future);
			expect(
				(await tcp.inject({ url: "/v1/models", headers: { host: HOST, authorization: `Bearer ${dynamicKey}` } }))
					.statusCode,
			).toBe(200);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("allows browser requests and unauthenticated preflight, but a foreign Host only on the socket", async () => {
		const tcp = await app("tcp");
		const socket = await app("socket");
		// Removing only the Origin refusal still breaks browsers: preflight has no bearer key,
		// and the official SDK asks for its own headers as well as Authorization and Content-Type.
		const requestedHeaders = "authorization,content-type,x-stainless-lang";
		for (const instance of [tcp, socket]) {
			for (const origin of ["https://client.example", "null"]) {
				const preflight = await instance.inject({
					method: "OPTIONS",
					url: "/v1/responses",
					headers: {
						host: HOST,
						origin,
						"access-control-request-method": "POST",
						"access-control-request-headers": requestedHeaders,
					},
				});
				expect(preflight.statusCode).toBe(204);
				expect(preflight.body).toBe("");
				expect(preflight.headers["access-control-allow-origin"]).toBe("*");
				expect(preflight.headers["access-control-allow-methods"]).toContain("POST");
				expect(preflight.headers["access-control-allow-headers"]).toBe(requestedHeaders);
				expect(preflight.headers.vary).toBe("Access-Control-Request-Headers");
				const response = await instance.inject({ url: "/v1/models", headers: { ...bearer, origin } });
				expect(response.statusCode).toBe(200);
				expect(response.headers["access-control-allow-origin"]).toBe("*");
				expect(response.headers["access-control-allow-credentials"]).toBeUndefined();
				expect(response.headers["access-control-expose-headers"]).toContain("Retry-After");
			}
		}
		// DNS rebinding: the browser sends the attacker's name as Host.
		expect(
			(await tcp.inject({ url: "/v1/models", headers: { ...bearer, host: "evil.example:8787" } })).statusCode,
		).toBe(403);
		expect(
			(
				await tcp.inject({
					method: "OPTIONS",
					url: "/v1/responses",
					headers: {
						host: "evil.example:8787",
						origin: "https://client.example",
						"access-control-request-method": "POST",
					},
				})
			).statusCode,
		).toBe(403);
		expect((await tcp.inject({ url: "/v1/models", headers: bearer })).statusCode).toBe(200);
		// The socket has no Host to trust and needs no key.
		expect((await socket.inject({ url: "/v1/models", headers: { host: "localhost" } })).statusCode).toBe(200);
		// Direct local loopback without Authorization/Origin/proxy headers skips key auth as `local`.
		expect((await tcp.inject({ url: "/v1/models", headers: { host: HOST } })).statusCode).toBe(200);
		expect(
			(await tcp.inject({ url: "/v1/models", remoteAddress: "::ffff:127.0.0.1", headers: { host: HOST } }))
				.statusCode,
		).toBe(200);
		// Remote peer, reverse-proxied request, cross-site browser fetch, and explicit invalid Bearer key still fail closed.
		expect(
			(await tcp.inject({ url: "/v1/models", remoteAddress: "192.168.1.50", headers: { host: HOST } })).statusCode,
		).toBe(401);
		expect(
			(await tcp.inject({ url: "/v1/models", headers: { host: HOST, "x-forwarded-for": "203.0.113.10" } }))
				.statusCode,
		).toBe(401);
		expect(
			(await tcp.inject({ url: "/v1/models", headers: { host: HOST, "sec-fetch-site": "cross-site" } })).statusCode,
		).toBe(401);
		// An ordinary remote OPTIONS request must not bypass authentication.
		expect(
			(
				await tcp.inject({
					method: "OPTIONS",
					url: "/v1/models",
					remoteAddress: "192.168.1.50",
					headers: { host: HOST },
				})
			).statusCode,
		).toBe(401);
	});

	it("rejects prototype-poisoned and oversized bodies in the API's error format", async () => {
		const tcp = await app("tcp");
		const post = (payload: string) =>
			tcp.inject({
				method: "POST",
				url: "/v1/responses",
				payload,
				headers: { ...bearer, "content-type": "application/json" },
			});
		const poisoned = await post('{"input":"x","__proto__":{"admin":true}}');
		expect(poisoned.statusCode).toBe(400);
		expect(poisoned.json().error.type).toBe("invalid_request_error");
		const huge = await post(JSON.stringify({ input: "x".repeat(31 * 1024 * 1024) }));
		expect(huge.statusCode).toBe(413);
		expect(huge.json().error.code).toBe("request_too_large");
		const text = await tcp.inject({
			method: "POST",
			url: "/v1/responses",
			payload: "hi",
			headers: { ...bearer, "content-type": "text/plain" },
		});
		expect(text.statusCode).toBe(415);
	});

	// Failure mode: the limit was keyed by address and ran after the key check only by accident of
	// hook order, so behind a reverse proxy (every caller is 127.0.0.1) one busy key locked out all others.
	it("rate-limits each key on its own, even when every caller shares the proxy's address", async () => {
		const tcp = await app("tcp");
		const viaProxy = (bearerKey: string) =>
			tcp.inject({
				url: "/v1/models",
				remoteAddress: "127.0.0.1",
				headers: { host: HOST, authorization: `Bearer ${bearerKey}` },
			});
		for (let i = 0; i < RATE_LIMIT_PER_MINUTE; i++) expect((await viaProxy(key)).statusCode).toBe(200);
		const limited = await viaProxy(key);
		expect(limited.statusCode).toBe(429);
		expect(limited.json().error.code).toBe("rate_limit_exceeded");
		expect(Number(limited.headers["retry-after"])).toBeGreaterThan(0);
		expect((await viaProxy(otherKey)).statusCode).toBe(200);
	});

	// Failure mode: a TCP bind failure after the socket was already listening left the socket
	// serving, with nothing holding a reference that `stop()` could close.
	it("opens every listener or none when one fails to start", async () => {
		const busy = createServer();
		await new Promise<void>((resolve) => busy.listen(0, "127.0.0.1", resolve));
		const port = (busy.address() as { port: number }).port;
		const dir = mkdtempSync(join(tmpdir(), "pipiclaw-ws-"));
		const socketPath = join(dir, "api.sock");
		try {
			const server = new WebApiServer({
				config: { ...config, tcp: { host: "127.0.0.1", port, loopback: true } },
				service: {} as WebApiService,
				socketPath,
				audit: () => undefined,
			});
			await expect(server.start()).rejects.toMatchObject({ code: "EADDRINUSE" });
			expect(existsSync(socketPath)).toBe(false);

			// Transport boundary translates port conflicts into a clean StartupRefusal instead of a stack trace.
			const transport = new WebApiTransport({
				config: { ...config, tcp: { host: "127.0.0.1", port, loopback: true } },
				stateDir: dir,
				configPath: "/tmp/config.jsonc",
				audit: () => undefined,
			});
			await expect(transport.start({} as Ingress)).rejects.toBeInstanceOf(StartupRefusal);
			expect(existsSync(socketPath)).toBe(false);
		} finally {
			busy.close();
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
