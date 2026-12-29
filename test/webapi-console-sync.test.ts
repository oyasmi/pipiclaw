import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import type { WebConsolePort } from "../src/webapi/console/port.js";
import { ConversationReadStateStore } from "../src/webapi/console/read-state.js";
import { registerStaticWebRoutes } from "../src/webapi/console/static-web.js";
import { ConversationStreamHub } from "../src/webapi/conversation-stream.js";
import { WebApiServer } from "../src/webapi/server.js";
import { WebApiService } from "../src/webapi/service.js";
import { WebApiStore } from "../src/webapi/store.js";

describe("Web Console sync watermark, snapshot, and subpath static base injection", () => {
	const temps: string[] = [];

	afterEach(() => {
		for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	it("allocates monotonic per-conversation streamSeq under a stable process streamEpoch", () => {
		const hub = new ConversationStreamHub();
		expect(hub.getCursor("conv_a")).toEqual({ streamEpoch: hub.streamEpoch, streamSeq: 0 });
		expect(hub.nextSeq("conv_a")).toBe(1);
		expect(hub.nextSeq("conv_a")).toBe(2);
		expect(hub.nextSeq("conv_b")).toBe(1);
		expect(hub.getCursor("conv_a")).toEqual({ streamEpoch: hub.streamEpoch, streamSeq: 2 });
	});

	it("serves atomic conversation /snapshot and readCatalogId + completionOrder on list", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pipiclaw-sync-snap-"));
		temps.push(dir);
		const store = await WebApiStore.open(dir);
		const readState = await ConversationReadStateStore.open(dir);
		const service = new WebApiService({
			store,
			onTerminalArrival: (convId) => {
				void readState.noteArrival(convId);
			},
		});
		const app = await WebApiServer.build("tcp", {
			config: { socket: false, tcp: { host: "127.0.0.1", port: 8787, loopback: true }, keys: [] },
			service,
			readState,
			socketPath: join(dir, "api.sock"),
			audit: () => undefined,
		});

		try {
			const conv = await store.createConversation("local", { title: "Sync test" });
			service.conversationStream.nextSeq(conv.id);
			service.conversationStream.nextSeq(conv.id);
			await readState.noteArrival(conv.id);

			const listRes = await app.inject({
				method: "GET",
				url: "/v1/console/conversations",
				headers: { host: "127.0.0.1:8787" },
			});
			expect(listRes.statusCode).toBe(200);
			const listBody = listRes.json() as {
				readCatalogId: string;
				conversations: Array<{ id: string; completionOrder: number; unread: boolean }>;
			};
			expect(listBody.readCatalogId).toBe(readState.getCatalogId());
			expect(listBody.conversations[0]).toMatchObject({ id: conv.id, completionOrder: 1, unread: true });

			const snapRes = await app.inject({
				method: "GET",
				url: `/v1/console/conversations/${conv.id}/snapshot?limit=50`,
				headers: { host: "127.0.0.1:8787" },
			});
			expect(snapRes.statusCode).toBe(200);
			expect(snapRes.json()).toMatchObject({
				conversationId: conv.id,
				streamEpoch: service.conversationStream.streamEpoch,
				streamSeq: 2,
				items: [],
				hasMore: false,
				activeResponseIds: [],
				queuedResponses: [],
			});
		} finally {
			await app.close();
			await store.close();
		}
	});

	it("injects depth-aware <base href> on SPA HTML routes with matching HEAD content-length", async () => {
		const staticDir = mkdtempSync(join(tmpdir(), "pipiclaw-static-base-"));
		temps.push(staticDir);
		mkdirSync(join(staticDir, "assets"), { recursive: true });
		writeFileSync(
			join(staticDir, "index.html"),
			"<!doctype html><html><head><title>App</title></head><body>ok</body></html>",
		);

		const app = Fastify({ logger: false });
		registerStaticWebRoutes(app, staticDir);
		await app.ready();

		try {
			const rootGet = await app.inject({ method: "GET", url: "/" });
			expect(rootGet.body).toContain('<base href="./">');
			const rootHead = await app.inject({ method: "HEAD", url: "/" });
			expect(Number(rootHead.headers["content-length"])).toBe(Buffer.byteLength(rootGet.body, "utf8"));

			const nestedGet = await app.inject({ method: "GET", url: "/c/conv_123" });
			expect(nestedGet.body).toContain('<base href="../">');

			const deepGet = await app.inject({ method: "GET", url: "/a/b/c" });
			expect(deepGet.body).toContain('<base href="../../">');
		} finally {
			await app.close();
		}
	});

	it("awaits async getConversationRuntime and avoids cancelling active turn on stale targeted responseId", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pipiclaw-sync-runtime-"));
		temps.push(dir);
		const store = await WebApiStore.open(dir);
		const service = new WebApiService({ store });
		const consolePort = {
			getConversationRuntime: async () => ({
				desk: "default",
				model: "openai-codex/gpt-6-luna",
				thinking: "off",
				turnPhase: "idle" as const,
				busy: false,
				queuedCount: 0,
				supportsPrivateInput: true,
			}),
		} as unknown as WebConsolePort;
		const app = await WebApiServer.build("tcp", {
			config: { socket: false, tcp: { host: "127.0.0.1", port: 8787, loopback: true }, keys: [] },
			service,
			consolePort,
			socketPath: join(dir, "api.sock"),
			audit: () => undefined,
		});

		try {
			const conv = await store.createConversation("local", { title: "Runtime await test" });
			const runtimeRes = await app.inject({
				method: "GET",
				url: `/v1/console/conversations/${conv.id}/runtime`,
				headers: { host: "127.0.0.1:8787" },
			});
			expect(runtimeRes.statusCode).toBe(200);
			expect(runtimeRes.json()).toMatchObject({
				desk: "default",
				model: "openai-codex/gpt-6-luna",
				queuedResponses: [],
			});

			// A targeted cancel for an unknown/already-dequeued responseId must return empty instead of cancelling active turns.
			const cancelRes = await app.inject({
				method: "POST",
				url: `/v1/console/conversations/${conv.id}/cancel`,
				headers: { host: "127.0.0.1:8787", "content-type": "application/json" },
				payload: JSON.stringify({ responseId: "resp_already_dequeued" }),
			});
			expect(cancelRes.statusCode).toBe(200);
			expect(cancelRes.json()).toEqual({ id: conv.id, cancelledResponseIds: [] });
		} finally {
			await app.close();
			await store.close();
		}
	});
});
