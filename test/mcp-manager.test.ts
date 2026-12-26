import { existsSync, readFileSync } from "node:fs";
import { type McpPipe, type McpPipeHandlers, PipeTransport } from "@earendil-works/pi-mcp";
import { describe, expect, it } from "vitest";
import { handleMcpCommand } from "../src/mcp/commands.js";
import { McpManager, validateMcpArguments } from "../src/mcp/manager.js";
import { createGuardedMcpFetch, type McpTransportFactory } from "../src/mcp/transport.js";
import { DEFAULT_SECURITY_CONFIG } from "../src/security/config.js";
import { RecoverableToolError } from "../src/shared/recoverable-error.js";
import { formatMcpDirectCallError } from "../src/tools/mcp.js";
import { useTempDirs } from "./helpers/fixtures.js";

const makeTempDir = useTempDirs("pipiclaw-mcp-manager-");

interface MockServerBehavior {
	tools: Array<{
		name: string;
		description?: string;
		inputSchema: Record<string, unknown>;
		annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
	}>;
	onCall?: (
		name: string,
		args: Record<string, unknown>,
		ctl: { dropConnection: () => void; notifyListChanged: () => void },
	) =>
		| { content: Array<Record<string, unknown>>; isError?: boolean }
		| Promise<{ content: Array<Record<string, unknown>>; isError?: boolean }>;
	failConnect?: boolean;
	dropOnFirstListTools?: boolean;
}

interface MockServerHandle {
	connectCount: number;
	listToolsCount: number;
	callCount: number;
	closeCount: number;
	notifyListChanged(): void;
	dropActiveConnection(): void;
	setTools(tools: MockServerBehavior["tools"]): void;
}

function createInMemoryMcpHarness(servers: Record<string, MockServerBehavior>): {
	factory: McpTransportFactory;
	handles: Record<string, MockServerHandle>;
} {
	const handles: Record<string, MockServerHandle> = {};
	const activeEmitters = new Map<string, { send: (msg: object) => void; drop: () => void }>();

	for (const [name, behavior] of Object.entries(servers)) {
		handles[name] = {
			connectCount: 0,
			listToolsCount: 0,
			callCount: 0,
			closeCount: 0,
			notifyListChanged: () => {
				activeEmitters.get(name)?.send({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });
			},
			dropActiveConnection: () => {
				activeEmitters.get(name)?.drop();
			},
			setTools: (tools) => {
				behavior.tools = tools;
			},
		};
	}

	const factory: McpTransportFactory = async (resolved) => {
		const behavior = servers[resolved.name];
		const handle = handles[resolved.name];
		if (!behavior || !handle) throw new Error(`No mock server for ${resolved.name}`);
		if (behavior.failConnect) throw new Error(`Simulated connect failure for ${resolved.name}`);
		handle.connectCount += 1;

		return new PipeTransport({
			closeTimeoutMs: 100,
			open: async (handlers: McpPipeHandlers): Promise<McpPipe> => {
				let resolveExit!: () => void;
				let exited = false;
				const exitedPromise = new Promise<void>((r) => {
					resolveExit = r;
				});
				const endPipe = () => {
					if (exited) return;
					exited = true;
					handle.closeCount += 1;
					if (activeEmitters.get(resolved.name)?.drop === endPipe) {
						activeEmitters.delete(resolved.name);
					}
					resolveExit();
				};
				const emit = (msg: object) => {
					if (exited) return;
					handlers.onStdout(Buffer.from(`${JSON.stringify(msg)}\n`, "utf-8"));
				};
				activeEmitters.set(resolved.name, { send: emit, drop: endPipe });

				let buffer = "";
				const handleLine = async (line: string) => {
					if (!line.trim()) return;
					const req = JSON.parse(line) as {
						id?: number | string;
						method: string;
						params?: Record<string, unknown>;
					};
					if (req.method === "initialize") {
						emit({
							jsonrpc: "2.0",
							id: req.id,
							result: {
								protocolVersion: "2025-03-26",
								capabilities: { tools: { listChanged: true } },
								serverInfo: { name: resolved.name, version: "1.0.0" },
							},
						});
						return;
					}
					if (req.method === "notifications/initialized") return;
					if (req.method === "tools/list") {
						handle.listToolsCount += 1;
						if (behavior.dropOnFirstListTools && handle.listToolsCount === 1) {
							endPipe();
							return;
						}
						emit({ jsonrpc: "2.0", id: req.id, result: { tools: behavior.tools } });
						return;
					}
					if (req.method === "tools/call") {
						handle.callCount += 1;
						const params = (req.params ?? {}) as { name: string; arguments?: Record<string, unknown> };
						const out = behavior.onCall
							? await behavior.onCall(params.name, params.arguments ?? {}, {
									dropConnection: endPipe,
									notifyListChanged: () =>
										emit({ jsonrpc: "2.0", method: "notifications/tools/list_changed" }),
								})
							: { content: [{ type: "text", text: `ok:${params.name}` }] };
						if (!exited) {
							emit({ jsonrpc: "2.0", id: req.id, result: out });
						}
					}
				};

				return {
					write(data) {
						buffer += typeof data === "string" ? data : Buffer.from(data).toString("utf-8");
						let idx = buffer.indexOf("\n");
						while (idx !== -1) {
							const line = buffer.slice(0, idx);
							buffer = buffer.slice(idx + 1);
							void handleLine(line);
							idx = buffer.indexOf("\n");
						}
					},
					closeStdin() {
						endPipe();
					},
					close() {
						endPipe();
					},
					exited: exitedPromise,
				};
			},
		});
	};

	return { factory, handles };
}

describe("McpManager", () => {
	it("connects lazily, caches tools/list, invalidates on list_changed, and isolates broken servers", async () => {
		const { factory, handles } = createInMemoryMcpHarness({
			alpha: {
				tools: [
					{
						name: "search_docs",
						description: "Search internal docs",
						inputSchema: {
							type: "object",
							properties: {
								query: { type: "string", description: "Search term" },
								limit: { type: "integer" },
							},
							required: ["query"],
							additionalProperties: false,
						},
						annotations: { readOnlyHint: true },
					},
				],
			},
			broken: {
				tools: [],
				failConnect: true,
			},
		});

		const manager = new McpManager({
			initialConfig: {
				enabled: true,
				servers: {
					alpha: { enabled: true, transport: "stdio", command: "mock-alpha", description: "Docs MCP" },
					broken: { enabled: true, transport: "stdio", command: "mock-broken" },
				},
			},
			transportFactory: factory,
		});

		// Construction and `/mcp` inspection never trigger network or process connects.
		expect(handles.alpha.connectCount).toBe(0);
		expect(handleMcpCommand({ args: "", mcpManager: manager })).toContain("待连接");
		expect(handles.alpha.connectCount).toBe(0);

		// Concurrent discover across all servers shares a single connect for alpha and isolates broken.
		const [res1, res2] = await Promise.all([manager.discover({}), manager.discover({ server: "alpha" })]);
		expect(handles.alpha.connectCount).toBe(1);
		expect(handles.alpha.listToolsCount).toBe(1);
		expect(res1.kind === "list" && res1.tools.map((t) => t.name)).toEqual(["search_docs"]);
		expect(res1.kind === "list" && res1.unavailable).toHaveLength(1);
		expect(res1.kind === "list" && res1.unavailable[0]?.server).toBe("broken");
		expect(res1.kind === "list" && res1.unavailable[0]?.reason).not.toContain("Simulated connect failure");
		expect(res2.kind === "list" && res2.tools).toHaveLength(1);

		// Notification invalidates cached tool catalog.
		handles.alpha.setTools([
			{
				name: "search_docs",
				description: "Search internal docs",
				inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
			},
			{
				name: "list_spaces",
				description: "List spaces",
				inputSchema: { type: "object", properties: {} },
			},
		]);
		handles.alpha.notifyListChanged();
		await new Promise((r) => setTimeout(r, 20));
		const afterNotify = await manager.discover({ server: "alpha" });
		expect(handles.alpha.listToolsCount).toBe(2);
		expect(afterNotify.kind === "list" && afterNotify.tools.map((t) => t.name)).toEqual([
			"search_docs",
			"list_spaces",
		]);

		// Schema inspection returns full tool metadata.
		const schemaOutcome = await manager.discover({ server: "alpha", tool: "search_docs" });
		expect(schemaOutcome.kind).toBe("schema");
		if (schemaOutcome.kind === "schema") {
			expect(schemaOutcome.tool.name).toBe("search_docs");
		}

		expect(handleMcpCommand({ args: "show alpha", mcpManager: manager })).toContain("已发现工具数：2");
		await manager.closeAll(1_000);
	});

	it("pre-validates arguments locally with RecoverableToolError, spills large text and saves images", async () => {
		const deskDir = makeTempDir();
		const tinyPngBase64 =
			"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=";
		const { factory, handles } = createInMemoryMcpHarness({
			media: {
				tools: [
					{
						name: "render",
						description: "Render view",
						inputSchema: {
							type: "object",
							properties: {
								mode: { type: "string", enum: ["big", "image", "err"] },
								count: { type: "integer" },
							},
							required: ["mode"],
							additionalProperties: false,
						},
					},
				],
				onCall: (_name, args) => {
					if (args.mode === "big") {
						return { content: [{ type: "text", text: "X".repeat(60_000) }] };
					}
					if (args.mode === "image") {
						return {
							content: [
								{ type: "text", text: "Screenshot ready" },
								{ type: "image", data: tinyPngBase64, mimeType: "image/png" },
							],
						};
					}
					return { isError: true, content: [{ type: "text", text: "selector not found" }] };
				},
			},
		});

		const manager = new McpManager({
			initialConfig: {
				enabled: true,
				servers: { media: { enabled: true, transport: "stdio", command: "mock-media" } },
			},
			transportFactory: factory,
		});

		// Missing required arg -> RecoverableToolError without hitting server tools/call!
		await expect(
			manager.callTool({ server: "media", tool: "render", arguments: {}, deskDir }),
		).rejects.toBeInstanceOf(RecoverableToolError);
		// Wrong enum / unexpected property -> RecoverableToolError without hitting server!
		await expect(
			manager.callTool({ server: "media", tool: "render", arguments: { mode: "bad", extra: 1 }, deskDir }),
		).rejects.toThrow(/enum|unexpected/);
		expect(handles.media.callCount).toBe(0);

		// Large text spills to deskDir/inbox/mcp/.
		const big = await manager.callTool({ server: "media", tool: "render", arguments: { mode: "big" }, deskDir });
		expect(big.truncated).toBe(true);
		expect(big.savedFiles.length).toBeGreaterThanOrEqual(1);
		expect(existsSync(big.savedFiles[0]!)).toBe(true);
		expect(readFileSync(big.savedFiles[0]!, "utf-8")).toContain("XXXX");

		// Image artifact saved to deskDir/inbox/mcp/*.png with send_media hint.
		const img = await manager.callTool({ server: "media", tool: "render", arguments: { mode: "image" }, deskDir });
		expect(img.isError).toBe(false);
		expect(img.savedFiles.some((p) => p.endsWith(".png") && existsSync(p))).toBe(true);
		expect(img.content.some((b) => b.type === "text" && b.text.includes("send_media"))).toBe(true);

		// Tool-level isError propagates cleanly.
		const errRes = await manager.callTool({ server: "media", tool: "render", arguments: { mode: "err" }, deskDir });
		expect(errRes.isError).toBe(true);
		await manager.closeAll(1_000);
	});

	it("retries read-only discovery once after disconnect, never replays callTool, and supports incremental reload", async () => {
		const { factory, handles } = createInMemoryMcpHarness({
			flaky: {
				dropOnFirstListTools: true,
				tools: [{ name: "mutate", inputSchema: { type: "object", properties: {} } }],
				onCall: (_name, _args, ctl) => {
					ctl.dropConnection();
					return { content: [{ type: "text", text: "never-sent" }] };
				},
			},
			steady: {
				tools: [{ name: "ping", inputSchema: { type: "object", properties: {} } }],
			},
		});

		const manager = new McpManager({
			initialConfig: {
				enabled: true,
				servers: {
					flaky: { enabled: true, transport: "stdio", command: "mock-flaky" },
					steady: { enabled: true, transport: "stdio", command: "mock-steady" },
				},
			},
			transportFactory: factory,
		});

		// Read-only discover retries once after first listTools drop.
		const discovered = await manager.discover({ server: "flaky" });
		expect(discovered.kind).toBe("list");
		expect(handles.flaky.connectCount).toBe(2);

		// callTool dropping mid-call MUST fail without auto-replaying (callCount stays 1).
		await expect(manager.callTool({ server: "flaky", tool: "mutate", arguments: {} })).rejects.toThrow();
		expect(handles.flaky.callCount).toBe(1);

		// Connect steady, then reload: keep steady untouched, update flaky, drop nothing else.
		await manager.discover({ server: "steady" });
		expect(handles.steady.connectCount).toBe(1);
		await manager.reload({
			enabled: true,
			servers: {
				steady: { enabled: true, transport: "stdio", command: "mock-steady" },
				flaky: { enabled: true, transport: "stdio", command: "mock-flaky", args: ["--v2"] },
			},
		});
		// Steady stayed connected (no reconnect, no close).
		expect(handles.steady.closeCount).toBe(0);
		expect(manager.getServerStatuses().find((s) => s.name === "steady")?.state).toBe("connected");
		// Flaky reset to idle on config change.
		expect(manager.getServerStatuses().find((s) => s.name === "flaky")?.state).toBe("idle");

		// Removing steady closes it.
		await manager.reload({ enabled: true, servers: {} });
		expect(handles.steady.closeCount).toBe(1);
		expect(manager.hasEnabledServers()).toBe(false);
		await manager.closeAll(1_000);
	});

	it("provides actionable direct-call hints for MCP server/tool names without hitting the network", async () => {
		const { factory } = createInMemoryMcpHarness({
			"my-docs": {
				tools: [{ name: "searchPages", inputSchema: { type: "object", properties: {} } }],
			},
		});
		const manager = new McpManager({
			initialConfig: {
				enabled: true,
				servers: {
					"my-docs": { enabled: true, transport: "stdio", command: "mock-docs" },
				},
			},
			transportFactory: factory,
		});

		expect(manager.resolveDirectCallHint("mcp__my_docs__searchPages")).toEqual({
			server: "my-docs",
			tool: "searchPages",
		});
		expect(manager.resolveDirectCallHint("my-docs/searchPages")).toEqual({
			server: "my-docs",
			tool: "searchPages",
		});
		expect(manager.resolveDirectCallHint("my-docs")).toEqual({ server: "my-docs" });
		expect(manager.resolveDirectCallHint("searchPages")).toBeUndefined();
		expect(formatMcpDirectCallError("mcp__my_docs__searchPages", manager)).toContain("mcp_call");
		expect(formatMcpDirectCallError("my-docs", manager)).toContain("mcp_discover");
		expect(formatMcpDirectCallError("completely_unknown", manager)).toBeUndefined();

		// After discovery caches tool metadata, a bare tool name resolves with canonical casing.
		await manager.discover({ server: "my-docs" });
		expect(manager.resolveDirectCallHint("searchpages")).toEqual({
			server: "my-docs",
			tool: "searchPages",
		});
		await manager.closeAll(1_000);
	});

	it("validates prototype property names safely, avoids retrying initial connect failures, and guards redirects", async () => {
		expect(validateMcpArguments({ type: "object", required: ["toString"] }, {})).toContain(
			'missing required argument "toString"',
		);

		let attempts = 0;
		let releaseConnect!: () => void;
		const connectStarted = new Promise<void>((r) => {
			releaseConnect = r;
		});
		let closeCalled = 0;
		const manager = new McpManager({
			initialConfig: {
				enabled: true,
				servers: {
					failing: { enabled: true, transport: "stdio", command: "mock-fail" },
					slow: { enabled: true, transport: "stdio", command: "mock-slow" },
				},
			},
			transportFactory: async (resolved) => {
				if (resolved.name === "failing") {
					attempts += 1;
					throw new Error("boom");
				}
				return new PipeTransport({
					closeTimeoutMs: 50,
					open: async (handlers) => {
						releaseConnect();
						let resolveExit!: () => void;
						const exited = new Promise<void>((r) => {
							resolveExit = r;
						});
						return {
							write: (bytes) => {
								const req = JSON.parse(String(bytes)) as { id?: number; method?: string };
								if (req.method === "initialize") {
									setTimeout(() => {
										handlers.onStdout(
											Buffer.from(
												`${JSON.stringify({
													jsonrpc: "2.0",
													id: req.id,
													result: {
														protocolVersion: "2025-03-26",
														capabilities: { tools: {} },
														serverInfo: { name: "slow", version: "1.0.0" },
													},
												})}\n`,
											),
										);
									}, 25);
								}
							},
							closeStdin: () => {
								closeCalled += 1;
								resolveExit();
							},
							close: async () => {
								closeCalled += 1;
								resolveExit();
							},
							exited,
						};
					},
				});
			},
		});

		await expect(manager.discover({ server: "failing" })).rejects.toThrow("boom");
		expect(attempts).toBe(1);

		const slowDiscover = manager.discover({ server: "slow" });
		await connectStarted;
		await manager.closeAll(500);
		await expect(slowDiscover).rejects.toThrow(/shutting down|closed/i);
		expect(closeCalled).toBe(1);
		expect(manager.getServerStatuses().find((s) => s.name === "slow")?.state).toBe("closed");

		const calls: Array<{ url: string; method: string; auth: string | null; body: unknown }> = [];
		let cancelled = 0;
		const guardedFetch = createGuardedMcpFetch(
			() => ({
				...DEFAULT_SECURITY_CONFIG,
				enabled: true,
				networkGuard: { enabled: true, allowedHosts: ["origin.example", "other.example"], allowedCidrs: [] },
			}),
			async (url, init) => {
				const h = new Headers(init?.headers);
				calls.push({
					url: String(url),
					method: init?.method ?? "GET",
					auth: h.get("authorization"),
					body: init?.body,
				});
				if (calls.length === 1) {
					const resp = new Response("redirect", {
						status: 303,
						headers: { location: "https://other.example/target" },
					});
					const origCancel = resp.body!.cancel.bind(resp.body);
					resp.body!.cancel = () => {
						cancelled += 1;
						return origCancel();
					};
					return resp;
				}
				return new Response("ok", { status: 200 });
			},
		);
		const res = await guardedFetch("https://origin.example/mcp", {
			method: "POST",
			headers: { authorization: "Bearer secret", "content-type": "application/json" },
			body: "{}",
		});
		expect(res.status).toBe(200);
		expect(cancelled).toBe(1);
		expect(calls[1]).toEqual({ url: "https://other.example/target", method: "GET", auth: null, body: undefined });

		const loopFetch = createGuardedMcpFetch(
			() => ({
				...DEFAULT_SECURITY_CONFIG,
				enabled: true,
				networkGuard: { enabled: true, allowedHosts: ["loop.example"], allowedCidrs: [] },
			}),
			async () => new Response(null, { status: 302, headers: { location: "https://loop.example/next" } }),
		);
		await expect(loopFetch("https://loop.example/start")).rejects.toThrow(/maximum redirects/i);
	});
});
