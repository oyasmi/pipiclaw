import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { hashWebApiKey } from "../src/channel/config.js";
import type { InboundTriggerRequest, TriggerAuthMetadata, TriggerIngressPort } from "../src/events/types.js";
import type { SecurityLogEvent } from "../src/security/types.js";
import { WebApiServer } from "../src/webapi/server.js";
import { WebApiService } from "../src/webapi/service.js";
import { WebApiStore } from "../src/webapi/store.js";

const dirs: string[] = [];

function makeTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "pipiclaw-wa-trig-"));
	dirs.push(dir);
	return dir;
}

afterEach(() => {
	while (dirs.length > 0) {
		rmSync(dirs.pop()!, { recursive: true, force: true });
	}
});

function sign(secret: string, body: string): string {
	return `sha256=${createHmac("sha256", secret).update(Buffer.from(body, "utf-8")).digest("hex")}`;
}

async function buildTriggerApp(listener: "socket" | "tcp", metas: TriggerAuthMetadata[], env?: NodeJS.ProcessEnv) {
	const dir = makeTempDir();
	const store = await WebApiStore.open(dir);
	const service = new WebApiService({ store });
	const handled: InboundTriggerRequest[] = [];
	const audits: SecurityLogEvent[] = [];
	const triggerIngress: TriggerIngressPort = {
		lookupAuth: (desk, name) => metas.find((m) => m.desk === desk && m.name === name),
		handleTrigger: async (req) => {
			handled.push(req);
			return { status: "accepted", deliveryId: "deliv-1", outcome: "delivered" };
		},
	};
	const apiKey = "pc_test_key_alpha";
	const app = await WebApiServer.build(listener, {
		config: {
			socket: true,
			tcp: { host: "127.0.0.1", port: 8787, loopback: true },
			keys: [{ name: "alpha-key", sha256: hashWebApiKey(apiKey), desks: ["alpha"] }],
		},
		service,
		triggerIngress,
		triggerEnv: env ?? {},
		socketPath: join(dir, "api.sock"),
		audit: (e) => audits.push(e),
	});
	return { app, store, service, handled, audits, apiKey };
}

describe("Web API /v1/triggers/:desk/:name routes", () => {
	it("bypasses HMAC signature verification on local Unix socket", async () => {
		const { app, store, handled } = await buildTriggerApp("socket", [
			{
				desk: "alpha",
				name: "gh-pr",
				auth: "hmac-sha256",
				secretEnv: "UNSET_SECRET",
				signatureHeader: "x-hub-signature-256",
			},
		]);
		try {
			const res = await app.inject({
				method: "POST",
				url: "/v1/triggers/alpha/gh-pr",
				headers: { "content-type": "application/json" },
				payload: JSON.stringify({ action: "opened" }),
			});
			expect(res.statusCode).toBe(202);
			expect(res.json()).toEqual({ status: "accepted", delivery_id: "deliv-1", outcome: "delivered" });
			expect(handled).toHaveLength(1);
			expect(handled[0]!.principalName).toBe("local");
		} finally {
			await app.close();
			await store.close();
		}
	});

	it("enforces Bearer auth and allowedDesks for TCP webapi triggers without affecting /v1/models", async () => {
		const { app, store, handled, apiKey } = await buildTriggerApp("tcp", [
			{ desk: "alpha", name: "deploy", auth: "webapi", signatureHeader: "x-hub-signature-256" },
			{ desk: "beta", name: "deploy", auth: "webapi", signatureHeader: "x-hub-signature-256" },
		]);
		try {
			// Existing /v1/models still requires Bearer auth for remote TCP callers.
			const modelsNoAuth = await app.inject({
				method: "GET",
				url: "/v1/models",
				remoteAddress: "192.168.1.50",
				headers: { host: "127.0.0.1:8787" },
			});
			expect(modelsNoAuth.statusCode).toBe(401);

			// Missing key -> 401.
			const noAuth = await app.inject({
				method: "POST",
				url: "/v1/triggers/alpha/deploy",
				headers: { host: "127.0.0.1:8787", "content-type": "application/json" },
				payload: JSON.stringify({ ok: true }),
			});
			expect(noAuth.statusCode).toBe(401);

			// Wrong desk -> 403.
			const wrongDesk = await app.inject({
				method: "POST",
				url: "/v1/triggers/beta/deploy",
				headers: {
					host: "127.0.0.1:8787",
					authorization: `Bearer ${apiKey}`,
					"content-type": "application/json",
				},
				payload: JSON.stringify({ ok: true }),
			});
			expect(wrongDesk.statusCode).toBe(403);

			// Authorized desk -> 202.
			const ok = await app.inject({
				method: "POST",
				url: "/v1/triggers/alpha/deploy",
				headers: {
					host: "127.0.0.1:8787",
					authorization: `Bearer ${apiKey}`,
					"content-type": "application/json",
				},
				payload: JSON.stringify({ ok: true }),
			});
			expect(ok.statusCode).toBe(202);
			expect(handled).toHaveLength(1);
			expect(handled[0]!.principalName).toBe("alpha-key");
		} finally {
			await app.close();
			await store.close();
		}
	});

	it("verifies raw-body HMAC-SHA256 on TCP, fails closed when secret unset, and enforces 256 KiB cap", async () => {
		const secret = "super-secret-webhook-key";
		const { app, store, handled } = await buildTriggerApp(
			"tcp",
			[
				{
					desk: "alpha",
					name: "gh-pr",
					auth: "hmac-sha256",
					secretEnv: "GH_SECRET",
					signatureHeader: "x-hub-signature-256",
				},
				{
					desk: "alpha",
					name: "unset-secret",
					auth: "hmac-sha256",
					secretEnv: "MISSING_ENV",
					signatureHeader: "x-hub-signature-256",
				},
			],
			{ GH_SECRET: secret },
		);
		try {
			// Exact raw bytes with non-canonical whitespace: must verify raw wire bytes, not re-serialized JSON.
			const rawPayload = '{  "pr" : 42,  "action": "synchronize" }';
			const validRes = await app.inject({
				method: "POST",
				url: "/v1/triggers/alpha/gh-pr",
				headers: {
					host: "127.0.0.1:8787",
					"content-type": "application/json",
					"x-hub-signature-256": sign(secret, rawPayload),
				},
				payload: rawPayload,
			});
			expect(validRes.statusCode).toBe(202);
			expect(handled).toHaveLength(1);
			expect(handled[0]!.rawBody.toString("utf-8")).toBe(rawPayload);

			// Tampered 1 byte -> 401.
			const tamperedRes = await app.inject({
				method: "POST",
				url: "/v1/triggers/alpha/gh-pr",
				headers: {
					host: "127.0.0.1:8787",
					"content-type": "application/json",
					"x-hub-signature-256": sign(secret, rawPayload),
				},
				payload: rawPayload.replace("42", "43"),
			});
			expect(tamperedRes.statusCode).toBe(401);

			// Unset secret env -> fail-closed 401.
			const unsetRes = await app.inject({
				method: "POST",
				url: "/v1/triggers/alpha/unset-secret",
				headers: {
					host: "127.0.0.1:8787",
					"content-type": "application/json",
					"x-hub-signature-256": sign("anything", "{}"),
				},
				payload: "{}",
			});
			expect(unsetRes.statusCode).toBe(401);

			// Over 256 KiB -> 413.
			const huge = JSON.stringify({ data: "x".repeat(270 * 1024) });
			const hugeRes = await app.inject({
				method: "POST",
				url: "/v1/triggers/alpha/gh-pr",
				headers: {
					host: "127.0.0.1:8787",
					"content-type": "application/json",
					"x-hub-signature-256": sign(secret, huge),
				},
				payload: huge,
			});
			expect(hugeRes.statusCode).toBe(413);
		} finally {
			await app.close();
			await store.close();
		}
	});

	it("returns uniform 401 trigger credentials error across auth modes and normalizes desk names", async () => {
		const { app, store } = await buildTriggerApp(
			"tcp",
			[
				{ desk: "default", name: "webapi-trig", auth: "webapi", signatureHeader: "x-hub-signature-256" },
				{
					desk: "default",
					name: "hmac-trig",
					auth: "hmac-sha256",
					secretEnv: "TRIG_SECRET",
					signatureHeader: "x-hub-signature-256",
				},
			],
			{ TRIG_SECRET: "secret-123" },
		);
		try {
			const expected = {
				code: "invalid_api_key",
				message: "Missing or invalid trigger credentials.",
			};
			for (const url of [
				"/v1/triggers/default/nonexistent",
				"/v1/triggers/default/webapi-trig",
				"/v1/triggers/default/hmac-trig",
				"/v1/triggers/DEFAULT/webapi-trig",
			]) {
				const res = await app.inject({
					method: "POST",
					url,
					headers: { host: "127.0.0.1:8787", "content-type": "application/json" },
					payload: "{}",
				});
				expect(res.statusCode).toBe(401);
				expect(res.json().error).toMatchObject(expected);
			}

			const badDesk = await app.inject({
				method: "POST",
				url: "/v1/triggers/BAD!DESK/foo",
				headers: { host: "127.0.0.1:8787", "content-type": "application/json" },
				payload: "{}",
			});
			expect(badDesk.statusCode).toBe(400);
			expect(badDesk.json().error.code).toBe("invalid_desk_name");
		} finally {
			await app.close();
			await store.close();
		}
	});
});
