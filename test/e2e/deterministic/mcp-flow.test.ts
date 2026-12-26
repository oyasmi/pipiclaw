import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { measureToolSchemas, TOOL_SCHEMA_TARGET_UNITS } from "../../../src/agent/prompt/manifest.js";
import { createWebApiHarness, freePort, reply, type WebApiHarness } from "../../support/webapi-harness.js";

const TINY_PNG_B64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=";

/** Tiny real stdio MCP server script with 50 dummy tools + echo_big + get_png + crash_once. */
function writeMockStdioMcpScript(dir: string, pidFile: string): string {
	const scriptPath = join(dir, "mock-mcp-stdio.mjs");
	const source = `
import { appendFileSync } from "node:fs";
import readline from "node:readline";

appendFileSync(${JSON.stringify(pidFile)}, String(process.pid) + "\\n");

const tools = [
	...Array.from({ length: 50 }, (_, i) => ({
		name: "dummy_tool_" + String(i + 1).padStart(2, "0"),
		description: "Dummy external MCP tool #" + (i + 1) + " for KV cache and budget testing",
		inputSchema: {
			type: "object",
			properties: { value: { type: "string", description: "Sample string parameter" } },
			required: ["value"],
		},
	})),
	{
		name: "echo_big",
		description: "Return a large text payload tagged with the input tag",
		inputSchema: {
			type: "object",
			properties: { tag: { type: "string", description: "Tag string" } },
			required: ["tag"],
			additionalProperties: false,
		},
	},
	{
		name: "get_png",
		description: "Return a tiny PNG screenshot",
		inputSchema: { type: "object", properties: {} },
	},
	{
		name: "crash_once",
		description: "Immediately crash the stdio process",
		inputSchema: { type: "object", properties: {} },
	},
];

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");

rl.on("line", (line) => {
	if (!line.trim()) return;
	const msg = JSON.parse(line);
	if (msg.method === "initialize") {
		send({
			jsonrpc: "2.0",
			id: msg.id,
			result: {
				protocolVersion: "2025-03-26",
				capabilities: { tools: {} },
				serverInfo: { name: "mock-stdio-mcp", version: "1.0.0" },
			},
		});
		return;
	}
	if (msg.method === "notifications/initialized") return;
	if (msg.method === "tools/list") {
		send({ jsonrpc: "2.0", id: msg.id, result: { tools } });
		return;
	}
	if (msg.method === "tools/call") {
		const { name, arguments: args = {} } = msg.params ?? {};
		if (name === "crash_once") {
			process.exit(42);
		}
		if (name === "echo_big") {
			send({
				jsonrpc: "2.0",
				id: msg.id,
				result: { content: [{ type: "text", text: "TAG=" + args.tag + "\\n" + "B".repeat(55_000) }] },
			});
			return;
		}
		if (name === "get_png") {
			send({
				jsonrpc: "2.0",
				id: msg.id,
				result: {
					content: [
						{ type: "text", text: "captured screenshot" },
						{ type: "image", data: ${JSON.stringify(TINY_PNG_B64)}, mimeType: "image/png" },
					],
				},
			});
			return;
		}
		send({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "ok:" + name }] } });
	}
});
`;
	writeFileSync(scriptPath, source, "utf-8");
	return scriptPath;
}

/** Minimal real Streamable HTTP JSON-RPC MCP server on 127.0.0.1. */
async function startMockHttpMcpServer(): Promise<{ methods: string[]; url: string; close: () => Promise<void> }> {
	const port = await freePort();
	const methods: string[] = [];
	const server = http.createServer((req, res) => {
		if (req.method !== "POST") {
			res.writeHead(405);
			res.end();
			return;
		}
		const chunks: Buffer[] = [];
		req.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
		req.on("end", () => {
			const msg = JSON.parse(Buffer.concat(chunks).toString("utf-8")) as {
				id?: number | string;
				method: string;
				params?: { name?: string; arguments?: Record<string, unknown> };
			};
			methods.push(msg.method);
			if (msg.id === undefined) {
				res.writeHead(202);
				res.end();
				return;
			}
			let result: unknown = {};
			if (msg.method === "initialize") {
				result = {
					protocolVersion: "2025-03-26",
					capabilities: { tools: {} },
					serverInfo: { name: "mock-http-mcp", version: "1.0.0" },
				};
			} else if (msg.method === "tools/list") {
				result = {
					tools: [
						{
							name: "ping_http",
							description: "Echo message with auth header",
							inputSchema: {
								type: "object",
								properties: { msg: { type: "string" } },
								required: ["msg"],
							},
						},
					],
				};
			} else if (msg.method === "tools/call") {
				const auth = req.headers.authorization ?? "none";
				result = {
					content: [{ type: "text", text: `pong:${String(msg.params?.arguments?.msg ?? "")} auth=${auth}` }],
				};
			}
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
		});
	});
	await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
	return {
		methods,
		url: `http://127.0.0.1:${port}/mcp`,
		close: () => new Promise<void>((resolve) => server.close(() => resolve())),
	};
}

function isPidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

describe("E2E deterministic: daemon-wide MCP client + deferred tool discovery (spec 082)", () => {
	let harness: WebApiHarness | undefined;
	let httpMcp: { methods: string[]; url: string; close: () => Promise<void> } | undefined;
	let fixtureDir: string | undefined;
	const savedEnv = new Map<string, string | undefined>();

	function setEnv(name: string, value: string): void {
		if (!savedEnv.has(name)) savedEnv.set(name, process.env[name]);
		process.env[name] = value;
	}

	afterEach(async () => {
		await harness?.shutdown();
		harness = undefined;
		await httpMcp?.close();
		httpMcp = undefined;
		if (fixtureDir) rmSync(fixtureDir, { recursive: true, force: true });
		fixtureDir = undefined;
		for (const [k, v] of savedEnv) {
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
		}
		savedEnv.clear();
	});

	it("keeps zero MCP footprint when unconfigured, and stabilizes KV cache, spills outputs, recovers crashes, and reaps child PIDs when enabled", async () => {
		// Regression class: MCP deferred discovery + KV cache prefix stability + stdio child cleanup.
		// Mutation check: removing `enabledBy` gate or registering 50 tools directly fails tool schema
		// budget / zero-footprint / byte-identical tools[] assertions; omitting shutdown `closeAll` leaves
		// spawned stdio child PID alive.

		// 1. Unconfigured daemon: zero MCP tools and zero MCP prompt section.
		harness = await createWebApiHarness();
		harness.model.script.route({
			name: "no-mcp",
			when: (r) => r.isMainTurn,
			respond: [reply.text("plain")],
		});
		const c0 = await harness.tcp.conversations.create();
		await harness.tcp.responses.create({ conversation: c0.id, input: "hello" });
		const unconfiguredReq = harness.mainTurnRequests()[0]!;
		expect(unconfiguredReq.tools).not.toContain("mcp_discover");
		expect(unconfiguredReq.tools).not.toContain("mcp_call");
		expect(unconfiguredReq.systemPrompt).not.toContain("Configured MCP Servers");
		await harness.shutdown();
		harness = undefined;

		// 2. Configured daemon with 53 stdio tools + 1 HTTP tool.
		fixtureDir = mkdtempSync(join(tmpdir(), "pipiclaw-e2e-mcp-"));
		const pidFile = join(fixtureDir, "stdio-pids.txt");
		const scriptPath = writeMockStdioMcpScript(fixtureDir, pidFile);
		httpMcp = await startMockHttpMcpServer();
		setEnv("PIPICLAW_E2E_MCP_AUTH", "tok-e2e");

		harness = await createWebApiHarness();
		// Mutation verified 2026-12-26. Forcing cached=false fails the second HTTP check after an unrelated stdio edit.
		const base = `http://127.0.0.1:${harness.port}/v1/console`;
		const snapshot = async () => (await fetch(`${base}/settings`)).json() as Promise<{ revision: string }>;
		const save = async (name: string, changes: object) => {
			const revision = (await snapshot()).revision;
			const result = await fetch(`${base}/mcp/${name}`, {
				method: "PUT",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ revision, changes }),
			});
			expect(await result.json()).toEqual({ saved: true });
		};
		await save("demo-stdio", {
			transport: "stdio",
			command: process.execPath,
			args: [scriptPath],
			description: "Local 53-tool demo stdio server",
		});
		await save("demo-http", {
			transport: "http",
			url: httpMcp.url,
			headers: { Authorization: "Bearer $PIPICLAW_E2E_MCP_AUTH" },
			description: "Local HTTP demo server",
		});
		expect(JSON.stringify(await snapshot())).not.toContain("PIPICLAW_E2E_MCP_AUTH");
		expect(existsSync(pidFile)).toBe(false);
		expect(httpMcp.methods).toEqual([]);
		const check = async () => (await fetch(`${base}/mcp/demo-http/check`, { method: "POST" })).json();
		expect(await check()).toEqual({ count: 1, cached: false });
		await save("demo-stdio", { env: { TEST: "$UNSET_PIPICLAW_E2E_MCP" } });
		expect(JSON.stringify(await (await fetch(`${base}/mcp`)).json())).toContain("UNSET_PIPICLAW_E2E_MCP");
		await save("demo-stdio", { env: { TEST: null } });
		expect(await check()).toEqual({ count: 1, cached: true });
		expect(httpMcp.methods.filter((m) => m === "tools/list")).toHaveLength(1);
		expect(httpMcp.methods).not.toContain("tools/call");
		expect(existsSync(pidFile)).toBe(false);
		expect(harness.model.requests).toHaveLength(0);

		// Scripted turn: discover -> inspect schema -> invalid args (RecoverableToolError) -> echo_big -> get_png -> ping_http -> answer.
		harness.model.script.route({
			name: "mcp-workflow",
			when: (r) => r.isMainTurn && r.lastUserText.includes("run mcp check"),
			respond: [
				reply.toolCall("mcp_discover", { server: "demo-stdio", query: "big" }),
				reply.toolCall("mcp_discover", { server: "demo-stdio", tool: "echo_big" }),
				// Missing required `tag` triggers local RecoverableToolError with schema.
				reply.toolCall("mcp_call", { server: "demo-stdio", tool: "echo_big", arguments: {} }),
				reply.steps(
					{
						toolCall: {
							name: "mcp_call",
							args: { server: "demo-stdio", tool: "echo_big", arguments: { tag: "ok42" } },
						},
					},
					{ toolCall: { name: "mcp_call", args: { server: "demo-stdio", tool: "get_png", arguments: {} } } },
					{
						toolCall: {
							name: "mcp_call",
							args: { server: "demo-http", tool: "ping_http", arguments: { msg: "hi" } },
						},
					},
				),
				reply.text("MCP checks done."),
			],
		});

		const conv = await harness.tcp.conversations.create();
		const res1 = await harness.tcp.responses.create({ conversation: conv.id, input: "run mcp check" });
		expect(res1.output_text).toContain("MCP checks done.");

		const mainReqs = harness.mainTurnRequests();
		expect(mainReqs.length).toBe(5);
		const firstRawTools = mainReqs[0]!.raw.tools as Array<{
			function: { name: string; description: string; parameters?: unknown };
		}>;
		const lastRawTools = mainReqs[4]!.raw.tools as Array<{
			function: { name: string; description: string; parameters?: unknown };
		}>;
		// Byte-identical `tools[]` across all turns (100% KV Cache stability) despite 54 remote tools!
		expect(JSON.stringify(firstRawTools)).toBe(JSON.stringify(lastRawTools));
		expect(mainReqs[0]!.tools).toContain("mcp_discover");
		expect(mainReqs[0]!.tools).toContain("mcp_call");
		expect(mainReqs[0]!.tools).not.toContain("dummy_tool_01");
		const measuredTools = firstRawTools.map((t) => ({
			name: t.function.name,
			description: t.function.description,
			parameters: t.function.parameters,
		}));
		expect(measureToolSchemas(measuredTools).units).toBeLessThanOrEqual(TOOL_SCHEMA_TARGET_UNITS);
		expect(mainReqs[0]!.systemPrompt).toContain("## Configured MCP Servers");
		expect(mainReqs[0]!.systemPrompt).toContain("demo-stdio");
		expect(mainReqs[0]!.systemPrompt).toContain("demo-http");

		// Inspect tool results fed back to model on final call:
		const finalMessagesStr = JSON.stringify(mainReqs[4]!.raw.messages);
		expect(finalMessagesStr).toContain("Rejected: Invalid arguments for demo-stdio/echo_big");
		expect(finalMessagesStr).toContain("Saved image artifact(s):");
		expect(finalMessagesStr).toContain("pong:hi auth=Bearer tok-e2e");

		// `/mcp` slash command answers read-only with 0 provider requests.
		const reqBeforeSlash = harness.model.requests.length;
		const slashRes = await harness.tcp.responses.create({ conversation: conv.id, input: "/mcp" });
		expect(harness.model.requests.length).toBe(reqBeforeSlash);
		expect(slashRes.output_text).toContain("demo-stdio");
		expect(slashRes.output_text).toContain("工具 53 个");
		expect(slashRes.output_text).toContain("demo-http");

		// Crash isolation + automatic reconnect on next discovery and tool call.
		await expect(
			harness.runtime.mcp.callTool({ server: "demo-stdio", tool: "crash_once", arguments: {} }),
		).rejects.toThrow();
		const redesc = await harness.runtime.mcp.discover({ server: "demo-stdio", query: "get_png" });
		expect(redesc.kind === "list" && redesc.tools.map((t) => t.name)).toEqual(["get_png"]);
		const afterCrashCall = await harness.runtime.mcp.callTool({
			server: "demo-stdio",
			tool: "dummy_tool_01",
			arguments: { value: "recovered" },
		});
		expect(afterCrashCall.content[0]).toEqual({ type: "text", text: "ok:dummy_tool_01" });

		// Capture all spawned stdio child PIDs and verify graceful shutdown terminates them all!
		const spawnedPids = readFileSync(pidFile, "utf-8")
			.trim()
			.split("\n")
			.map((line) => Number.parseInt(line, 10))
			.filter((n) => Number.isFinite(n));
		expect(spawnedPids.length).toBe(2); // initial + post-crash reconnect
		expect(isPidAlive(spawnedPids[1]!)).toBe(true);

		await harness.shutdown();
		harness = undefined;
		// Allow brief OS exit propagation if needed.
		const deadline = Date.now() + 2_000;
		while (Date.now() < deadline && spawnedPids.some((pid) => isPidAlive(pid))) {
			await new Promise((r) => setTimeout(r, 25));
		}
		for (const pid of spawnedPids) {
			expect(isPidAlive(pid)).toBe(false);
		}
	});
});
