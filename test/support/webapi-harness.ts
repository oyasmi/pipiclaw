import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import net, { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import OpenAI from "openai";
import { ResponsesWS } from "openai/resources/responses/ws";
import { Agent, fetch as undiciFetch } from "undici";
import { generateWebApiKey as generateKey, hashWebApiKey as hashKey } from "../../src/channel/config.js";
import { createDeskRecord } from "../../src/desk/registry.js";
import { createLazyWebConsolePort } from "../../src/runtime/console-port.js";
import type { WebApiConfig } from "../../src/webapi/config.js";
import { WebApiTransport } from "../../src/webapi/transport.js";
import { waitFor } from "../e2e/helpers/wait.js";
import type { CapturedRequest } from "./mock-provider/script.js";
import { startMockProvider, summarizeProviderRequests } from "./mock-provider/server.js";
import { cleanupE2ETestHome, createDeterministicHome } from "./setup.js";

export { reply } from "./mock-provider/script.js";

/** The desk a key (and the harness's socket conversations) works in. */
export const WEBAPI_DESK = "e2e";

export async function freePort(): Promise<number> {
	return new Promise((resolve, reject) => {
		const server = createServer();
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => {
			const { port } = server.address() as net.AddressInfo;
			server.close(() => resolve(port));
		});
	});
}

export interface WebApiHarness {
	homeDir: string;
	workspaceDir: string;
	stateDir: string;
	socketPath: string;
	port: number;
	/** The bearer key the TCP listener accepts. */
	key: string;
	runtime: import("../../src/runtime/bootstrap.js").RuntimeContext;
	model: import("./mock-provider/server.js").MockProvider;
	/** The official SDK over loopback TCP with the key. */
	tcp: OpenAI;
	/** The official SDK over the local unix socket (no key). */
	socket: OpenAI;
	/** A WebSocket-mode connection, over TCP with the key or over the socket. */
	openWebSocket(over?: "tcp" | "socket"): ResponsesWS;
	/** Wait until the runtime has no queued or running turn and every response has ended. */
	waitForIdle(): Promise<void>;
	mainTurnRequests(): CapturedRequest[];
	/** Shut the runtime down and boot a new one on the same home (in this process). */
	restart(): Promise<void>;
	shutdown(): Promise<void>;
}

export async function createWebApiHarness(options?: {
	/** Start the background services (durable dispatch, task driver, job sweep). */
	services?: boolean;
	/** Start real per-desk EventsWatchers (needed by inbound trigger E2E tests). */
	eventsWatcher?: boolean;
	/** Optional hook to adjust files in `homeDir` (e.g. `config.jsonc`) before runtime boot. */
	beforeBoot?: (homeDir: string) => void;
	config?: Partial<WebApiConfig>;
	/** Optional Web Console static bundle + cookie auth enablement. */
	web?: { enabled: boolean; staticDir: string };
	/** When true, writes `state/webapi/keys.json` so live key revocation tests can mutate it on disk. */
	persistKeysFile?: boolean;
	/** Optional MCP transport factory override for deterministic offline MCP tests. */
	mcpTransportFactory?: import("../../src/mcp/transport.js").McpTransportFactory;
	maxWebSocketMs?: number;
}): Promise<WebApiHarness> {
	const model = await startMockProvider();
	const homeDir = mkdtempSync(join(tmpdir(), "pipiclaw-e2e-wa-"));
	const home = createDeterministicHome({ mockBaseUrl: model.baseUrl, homeDir });
	createDeskRecord(home.workspaceDir, WEBAPI_DESK, new Date());
	options?.beforeBoot?.(homeDir);
	const stateDir = join(homeDir, "state", "webapi");
	mkdirSync(stateDir, { recursive: true });
	const socketPath = join(stateDir, "api.sock");
	const key = generateKey();
	const port = await freePort();
	const config: WebApiConfig = {
		socket: true,
		tcp: { host: "127.0.0.1", port, loopback: true },
		keys: [{ name: "test", sha256: hashKey(key), desks: [WEBAPI_DESK] }],
		...options?.config,
	};
	const keysPath = options?.persistKeysFile ? join(stateDir, "keys.json") : undefined;
	if (keysPath) {
		writeFileSync(keysPath, `${JSON.stringify({ version: 1, keys: config.keys }, null, 2)}\n`, { mode: 0o600 });
	}
	const paths = {
		appName: "pipiclaw",
		appHomeDir: homeDir,
		workspaceDir: home.workspaceDir,
		configPath: join(homeDir, "config.jsonc"),
		authConfigPath: join(homeDir, "auth.json"),
		modelsConfigPath: join(homeDir, "models.json"),
		eventHistoryPath: join(homeDir, "state", "events", "history.jsonl"),
	};

	const previousOffline = process.env.PI_OFFLINE;
	process.env.PI_OFFLINE = "1";
	process.env.PIPICLAW_HOME = homeDir;
	const { createRuntimeContext } = await import("../../src/runtime/bootstrap.js");
	let runtime!: WebApiHarness["runtime"];
	const boot = async () => {
		process.env.PIPICLAW_HOME = homeDir;
		let triggerRef: import("../../src/events/types.js").TriggerIngressPort | undefined;
		let consoleRef: import("../../src/webapi/console/port.js").WebConsolePort | undefined;
		const lazyConsole = createLazyWebConsolePort(() => consoleRef);
		runtime = await createRuntimeContext({
			paths,
			transports: [
				new WebApiTransport({
					config,
					stateDir,
					...(keysPath ? { keysPath } : {}),
					...(options?.web ? { web: options.web } : {}),
					consolePort: lazyConsole,
					audit: () => undefined,
					triggerIngress: {
						lookupAuth: (desk, name) => triggerRef?.lookupAuth(desk, name),
						handleTrigger: (req) =>
							triggerRef ? triggerRef.handleTrigger(req) : Promise.resolve({ status: "not_found" }),
					},
					...(options?.maxWebSocketMs ? { maxWebSocketMs: options.maxWebSocketMs } : {}),
				}),
			],
			registerSignalHandlers: false,
			startServices: options?.services ?? false,
			jobSweepIntervalMs: options?.services ? 150 : undefined,
			...(options?.mcpTransportFactory ? { mcpTransportFactory: options.mcpTransportFactory } : {}),
			...(options?.eventsWatcher ? {} : { createEventsWatcher: () => ({ start() {}, stop() {} }) }),
		});
		triggerRef = runtime.triggers;
		consoleRef = runtime.consolePort;
		// Flush any SSE listeners registered during `startServices` before `consoleRef` was assigned.
		lazyConsole.getCapabilities();
		// Background services start the transports themselves; otherwise they are started here.
		if (!options?.services) await runtime.transports.startAll(runtime.ingress);
	};
	try {
		await boot();
	} catch (error) {
		try {
			await model.close();
		} finally {
			if (previousOffline === undefined) delete process.env.PI_OFFLINE;
			else process.env.PI_OFFLINE = previousOffline;
			cleanupE2ETestHome(homeDir);
		}
		throw error;
	}

	const dispatcher = new Agent({ connect: { socketPath } });
	const tcp = new OpenAI({ apiKey: key, baseURL: `http://127.0.0.1:${port}/v1`, maxRetries: 0 });
	const socket = new OpenAI({
		apiKey: "unused-on-the-socket",
		baseURL: "http://localhost/v1",
		maxRetries: 0,
		fetch: undiciFetch as never,
		fetchOptions: { dispatcher },
	});

	return {
		homeDir,
		workspaceDir: home.workspaceDir,
		stateDir,
		socketPath,
		port,
		key,
		get runtime() {
			return runtime;
		},
		model,
		tcp,
		socket,
		openWebSocket(over = "tcp") {
			return over === "tcp"
				? new ResponsesWS(tcp)
				: new ResponsesWS(socket, { createConnection: () => net.connect(socketPath) });
		},
		async waitForIdle() {
			await waitFor("webapi idle", () => runtime.ingress.isIdle(), {
				timeoutMs: 30_000,
				intervalMs: 20,
				describeLastObservation: () => summarizeProviderRequests(model.requests),
			});
		},
		mainTurnRequests: () => model.requests.filter((request) => request.isMainTurn),
		async restart() {
			await runtime.shutdown("manual");
			await boot();
		},
		async shutdown() {
			try {
				await runtime.shutdown("manual");
				// Shutdown may issue the last reflect request. Include it in the offline oracle,
				// as the DingTalk harness does, instead of silently accepting a background 502.
				const unmatched = model.unmatched();
				if (unmatched.length > 0) {
					throw new Error(
						`Web API mock provider received ${unmatched.length} unmatched request(s)\n${summarizeProviderRequests(model.requests)}`,
					);
				}
			} finally {
				console.info(summarizeProviderRequests(model.requests));
				await dispatcher.close().catch(() => undefined);
				try {
					await model.close();
				} finally {
					if (previousOffline === undefined) delete process.env.PI_OFFLINE;
					else process.env.PI_OFFLINE = previousOffline;
					cleanupE2ETestHome(homeDir);
				}
			}
		},
	};
}

/** The text of the model's last main-turn request, for assertions about what the agent was shown. */
export function readJsonl(path: string): unknown[] {
	return readFileSync(path, "utf-8")
		.split("\n")
		.filter((line) => line.trim())
		.map((line) => JSON.parse(line));
}
