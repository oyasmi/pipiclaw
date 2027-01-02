import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentRunner } from "../src/agent/types.js";
import type { BootstrapPaths } from "../src/app/home.js";
import { createLazyWebConsolePort, createRuntimeConsolePort } from "../src/runtime/console-port.js";
import { createCommandHandlers } from "../src/runtime/ingress-commands.js";
import type { IngressDeps } from "../src/runtime/ingress-deps.js";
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

			// SPA deep links containing dots in task/run IDs fall back to index.html instead of 404.
			const dottedTaskGet = await app.inject({ method: "GET", url: "/tasks/release-1.0" });
			expect(dottedTaskGet.statusCode).toBe(200);
			expect(dottedTaskGet.body).toContain('<base href="../">');

			const dottedRunGet = await app.inject({ method: "GET", url: "/runs/run_1.2" });
			expect(dottedRunGet.statusCode).toBe(200);
			expect(dottedRunGet.body).toContain('<base href="../">');

			const missingAsset = await app.inject({ method: "GET", url: "/assets/missing.js" });
			expect(missingAsset.statusCode).toBe(404);

			const deepGet = await app.inject({ method: "GET", url: "/a/b/c" });
			expect(deepGet.body).toContain('<base href="../../">');

			// Rebuilding index.html on disk refreshes the cached SPA shell immediately.
			const indexPath = join(staticDir, "index.html");
			writeFileSync(indexPath, "<!doctype html><html><head><title>App v2</title></head><body>rebuilt</body></html>");
			const future = new Date(Date.now() + 2_000);
			utimesSync(indexPath, future, future);
			const refreshedGet = await app.inject({ method: "GET", url: "/" });
			expect(refreshedGet.statusCode).toBe(200);
			expect(refreshedGet.body).toContain("<title>App v2</title>");
			const refreshedHead = await app.inject({ method: "HEAD", url: "/" });
			expect(Number(refreshedHead.headers["content-length"])).toBe(Buffer.byteLength(refreshedGet.body, "utf8"));

			// Deleting index.html clears the cache and returns 404.
			rmSync(indexPath);
			const missingRes = await app.inject({ method: "GET", url: "/" });
			expect(missingRes.statusCode).toBe(404);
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

	it("serializes rewind on sessionResetChains, rejects non-idle queues, and cancels durable wakes", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pipiclaw-rewind-cmd-"));
		temps.push(dir);
		const convDir = join(dir, "conv");
		mkdirSync(convDir, { recursive: true });

		const retireForNewSession = vi.fn();
		const fakeRunner = {
			getTurnStatus: () => ({ phase: "idle" as const, stopRequested: false }),
			isBusy: () => false,
			isCompacting: () => false,
			retireForNewSession,
		} as unknown as AgentRunner;
		const channelRunners = new Map<string, AgentRunner>([["webapi:conv_1", fakeRunner]]);
		const sessionResetChains = new Map<string, Promise<void>>();
		const activeTasks = new Set<Promise<void>>();
		const resetChannelQueue = vi.fn(() => 0);
		const discardQueuedClaims = vi.fn();
		const cancelChannel = vi.fn(async () => undefined);
		let queueIdle = false;

		const handlers = createCommandHandlers(
			{
				channelRunners,
				sessionResetChains,
				activeTasks,
				isShuttingDown: () => false,
				resolveChannel: () => ({
					kind: "bound" as const,
					conversation: {
						channelId: "webapi:conv_1",
						desk: "default",
						deskDir: dir,
						cwd: dir,
						conversationDir: convDir,
					},
				}),
				getDurableDispatch: () => ({ discardQueuedClaims, cancelChannel }) as never,
			} as unknown as IngressDeps,
			{
				resetChannelQueue,
				isChannelQueueIdle: () => queueIdle,
			},
		);

		// Rejects when the channel queue has pending work even if the runner looks idle.
		const busyOutcome = await handlers.rewindChannelSession({ channelId: "webapi:conv_1" });
		expect(busyOutcome).toEqual({ kind: "busy" });
		expect(retireForNewSession).not.toHaveBeenCalled();
		expect(cancelChannel).not.toHaveBeenCalled();

		// When idle, commits the rewound session, retires old runner, resets queue, and cancels durable wakes.
		queueIdle = true;
		const okOutcome = await handlers.rewindChannelSession({ channelId: "webapi:conv_1" });
		expect(okOutcome.kind).toBe("ok");
		expect(retireForNewSession).toHaveBeenCalledTimes(1);
		expect(channelRunners.has("webapi:conv_1")).toBe(false);
		expect(resetChannelQueue).toHaveBeenCalledWith("webapi:conv_1");
		expect(discardQueuedClaims).toHaveBeenCalledWith("webapi:conv_1");
		expect(cancelChannel).toHaveBeenCalledWith("webapi:conv_1");
		expect(sessionResetChains.size).toBe(0);
		expect(activeTasks.size).toBe(0);
	});

	it("reflects channels.web.autoTitle changes live via fileStamp without daemon restart", () => {
		const dir = mkdtempSync(join(tmpdir(), "pipiclaw-autotitle-live-"));
		temps.push(dir);
		const configPath = join(dir, "config.jsonc");
		writeFileSync(configPath, JSON.stringify({ channels: { web: { enabled: true } } }));

		const runtimePort = createRuntimeConsolePort({
			paths: { appHomeDir: dir, workspaceDir: join(dir, "workspace"), configPath } as BootstrapPaths,
			deskRuntime: {} as never,
			channelRunners: new Map(),
			getRunner: () => undefined,
			settingsManager: {} as never,
			jobs: {} as never,
			runs: {} as never,
			transports: { all: () => [], triggerEndpoints: () => ({}) } as never,
			cliVersion: "0.0.0",
			webEnabled: true,
		});
		const lazyPort = createLazyWebConsolePort(() => runtimePort);

		// Omitting `autoTitle` enables automatic conversation titling by default.
		expect(lazyPort.isAutoTitleEnabled?.()).toBe(true);

		writeFileSync(configPath, JSON.stringify({ channels: { web: { enabled: true, autoTitle: false } } }));
		const t1 = new Date(Date.now() + 2_000);
		utimesSync(configPath, t1, t1);
		expect(lazyPort.isAutoTitleEnabled?.()).toBe(false);

		writeFileSync(configPath, JSON.stringify({ channels: { web: { enabled: true, autoTitle: true } } }));
		const t2 = new Date(Date.now() + 4_000);
		utimesSync(configPath, t2, t2);
		expect(lazyPort.isAutoTitleEnabled?.()).toBe(true);
	});
});
