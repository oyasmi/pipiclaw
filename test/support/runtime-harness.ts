import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";
import type { HumanEvent, WakeEvent } from "../../src/channel/channel-event.js";
import { loadBindings, writeBindings } from "../../src/desk/bindings.js";
import { allocateConversation, createDeskRecord } from "../../src/desk/registry.js";
import type { DeskConversation } from "../../src/desk/types.js";
import { DingTalkTransport } from "../../src/dingtalk/transport.js";
import { waitFor } from "../e2e/helpers/wait.js";
import { type CapturedDelivery, HarnessDingTalkBot } from "./harness-bot.js";
import type { CapturedRequest } from "./mock-provider/script.js";
import { startMockProvider, summarizeProviderRequests } from "./mock-provider/server.js";
import { cleanupE2ETestHome, createDeterministicHome, createE2ETestHome, type E2ETestHome } from "./setup.js";

export { reply } from "./mock-provider/script.js";
export type { MockProvider } from "./mock-provider/server.js";

export interface E2ERuntimeHarness {
	/** Wake the lane after seeding a task directly, just as the event spawner does. */
	notifyTasks(): void;
	homeDir: string;
	workspaceDir: string;
	channelId: string;
	/** The desk the channel is bound to (`e2e`), its directory, and the channel's conversation in it. */
	desk: string;
	deskDir: string;
	conversationDir: string;
	deliveries: CapturedDelivery[];
	sendUserMessage(text: string, overrides?: Partial<HumanEvent>): Promise<void>;
	/**
	 * Reads back the model the runner actually resolved (via `/status`) and throws
	 * if it does not match `expectedModelId`. Guards F4: a "tests the real
	 * model" suite that silently ran a different model than it declared. Call it after
	 * at least one real turn so the session runtime has settled.
	 */
	assertResolvedModel(expectedModelId: string): Promise<void>;
	shutdown(): Promise<void>;
}

/** The desk every harness channel is bound to unless a case asks for another one. */
export const E2E_DESK = "e2e";

/**
 * What `/desk new` + `/desk bind` leave on disk, written before the runtime boots:
 * the desk (if new), the channel's conversation, and the binding.
 */
export async function bindChannelOnDisk(
	workspaceDir: string,
	channelId: string,
	desk: string = E2E_DESK,
): Promise<DeskConversation> {
	createDeskRecord(workspaceDir, desk, new Date());
	const kind = channelId.startsWith("dingtalk:group:") ? "group" : "dm";
	const conversation = await allocateConversation(workspaceDir, desk, channelId, kind, new Date());
	const bindings = await loadBindings(workspaceDir);
	bindings.bindings[channelId] = { desk, boundAt: new Date().toISOString() };
	await writeBindings(workspaceDir, bindings);
	return conversation;
}

export async function createRuntimeHarness(options?: {
	channelId?: string;
	enableDebug?: boolean;
	home?: E2ETestHome;
	startServices?: boolean;
	memoryMaintenanceSchedulerIntervalMs?: number;
}): Promise<E2ERuntimeHarness> {
	const home = options?.home ?? createE2ETestHome({ enableDebug: options?.enableDebug });
	process.env.PIPICLAW_HOME = home.homeDir;

	const { createRuntimeContext } = await import("../../src/runtime/bootstrap.js");
	const channelId = options?.channelId ?? "dingtalk:dm:e2e_user";
	const { conversationDir, deskDir } = await bindChannelOnDisk(home.workspaceDir, channelId);
	const deliveries: CapturedDelivery[] = [];
	const dingtalkConfig = {
		clientId: "e2e-client-id",
		clientSecret: "e2e-client-secret",
		robotCode: "e2e-client-id",
		cardTemplateId: "e2e-card-template",
		cardTemplateKey: "content",
		allowFrom: ["*"],
	};
	const stateDir = join(home.homeDir, "state");
	const runtime: Awaited<ReturnType<typeof createRuntimeContext>> = await createRuntimeContext({
		paths: {
			appName: "pipiclaw",
			appHomeDir: home.homeDir,
			workspaceDir: home.workspaceDir,
			authConfigPath: join(home.homeDir, "auth.json"),
			channelConfigPath: join(home.homeDir, "channel.json"),
			modelsConfigPath: join(home.homeDir, "models.json"),
			settingsConfigPath: join(home.homeDir, "settings.json"),
			toolsConfigPath: join(home.homeDir, "tools.json"),
			securityConfigPath: join(home.homeDir, "security.json"),
			eventHistoryPath: join(home.homeDir, "state", "events", "history.jsonl"),
		},
		transports: [
			new DingTalkTransport({
				config: dingtalkConfig,
				stateDir,
				archiveBotResponse: (id, text) => runtime.store.logBotResponse(id, text, Date.now().toString()),
				createBot: (ingress, config, opts) => new HarnessDingTalkBot(ingress, config, deliveries, opts),
			}),
		],
		registerSignalHandlers: false,
		startServices: options?.startServices ?? false,
		memoryMaintenanceSchedulerIntervalMs: options?.memoryMaintenanceSchedulerIntervalMs,
		createEventsWatcher: () => ({ start() {}, stop() {} }),
	});

	return {
		notifyTasks: () => runtime.taskLane.notify(),
		homeDir: home.homeDir,
		workspaceDir: home.workspaceDir,
		channelId,
		desk: E2E_DESK,
		deskDir,
		conversationDir,
		deliveries,
		async sendUserMessage(text: string, overrides?: Partial<HumanEvent>): Promise<void> {
			await runtime.ingress.handleEvent({
				source: "human",
				channelId,
				ts: Date.now().toString(),
				user: "e2e_user",
				userName: "E2E Tester",
				text,
				...overrides,
			});
		},
		async assertResolvedModel(expectedModelId: string): Promise<void> {
			const status = await runtime.ingress.runRuntimeCommand(
				{
					source: "human",
					channelId,
					ts: Date.now().toString(),
					user: "e2e_user",
					userName: "E2E Tester",
					text: "/status",
				},
				"status",
				"",
			);
			if (!status.includes(expectedModelId)) {
				throw new Error(
					`E2E model mismatch: settings.json declares "${expectedModelId}" but the runner resolved a different model.\n${status}`,
				);
			}
		},
		async shutdown(): Promise<void> {
			await runtime.shutdown("manual");
			cleanupE2ETestHome(home.homeDir);
		},
	};
}

export interface DeterministicHarness {
	readonly runtime: import("../../src/runtime/bootstrap.js").RuntimeContext;
	/** The DingTalk bot behind the transport: real inbound parsing, captured outbound calls. */
	readonly bot: HarnessDingTalkBot;
	homeDir: string;
	workspaceDir: string;
	channelId: string;
	/** The desk `channelId` is bound to (`e2e`), its directory, and the channel's conversation in it. */
	desk: string;
	deskDir: string;
	conversationDir: string;
	deliveries: CapturedDelivery[];
	/** The in-process mock provider. Register routes on `model.script` before sending. */
	model: import("./mock-provider/server.js").MockProvider;
	/** Send a message and wait for the channel queue + turn to fully settle. */
	sendUserMessage(text: string, overrides?: Partial<HumanEvent>): Promise<void>;
	/** Enqueue a message but return immediately — for stacking messages during a `hold`. */
	sendUserMessageNoWait(text: string, overrides?: Partial<HumanEvent>): Promise<void>;
	/** Deliver an internal wake (task driver / job / delegation), not a user message. Stamped with `desk`. */
	sendWake(text: string, overrides?: Partial<WakeEvent>): Promise<void>;
	/** Queue an internal wake on the real channel queue, as production dispatch does, and return. */
	enqueueWake(text: string, overrides?: Partial<WakeEvent>): boolean;
	/** Run an idle runtime command directly (`/tasks`, `/events` …), the TUI/busy path. */
	runCommand(name: string, args?: string): Promise<string>;
	/** Wait until no channel queue has pending/in-flight work and the runner is idle. */
	waitForIdle(): Promise<void>;
	/** Wait for a captured delivery matching `predicate`. */
	waitForDelivery(label: string, predicate: (d: CapturedDelivery) => boolean): Promise<CapturedDelivery>;
	/** Gracefully reinitialize the runtime in this process; does not prove process/crash recovery. */
	restart(): Promise<void>;
	/** Count of chat-completions requests the provider has received so far. */
	modelRequestCount(): number;
	/** Just the main-turn requests (those carrying tools). */
	mainTurnRequests(): CapturedRequest[];
	/** The most recent main-turn request body the provider received. */
	lastMainTurnRequest(): CapturedRequest | undefined;
	/** Throws if the provider saw an unmatched request. Also checked after shutdown maintenance. */
	assertNoUnmatchedRequests(): void;
	/** Contents of the security audit log, or "" if it does not exist yet. */
	readAuditLog(): string;
	shutdown(): Promise<void>;
}

/**
 * The deterministic e2e harness: a real `DingTalkBot` (real
 * `ChannelQueue`, real busy / `/steer` / `/stop` / `/new` routing) with captured
 * delivery and no socket, plus the in-process mock provider as the model. Full
 * runtime, real memory, real persistence — no network, no cost.
 */
export async function createDeterministicHarness(options?: {
	channelId?: string;
	registerSidecarDefaults?: boolean;
	/** Transport default for a plain message that arrives mid-turn. Default: "followup". */
	busyMessageDefault?: "steer" | "followup";
	/** Enable the network guard and the `web_*` tools (A20). */
	web?: boolean;
	/** Start background services (durable dispatch, task driver, job sweep) — A16/A17. */
	services?: boolean;
	jobSweepIntervalMs?: number;
	dispatchIntervalMs?: number;
	observer?: (event: unknown, channelId: string) => void;
	/** Use the production event watcher as well as the real driver/outbox. */
	events?: boolean;
	/** Shorten the sub-agent sync grace window so the detached-settlement + wake path is
	 *  reachable without a multi-minute wait (A14/A15 trusted half/A16 notice). */
	subagentSyncGraceMs?: number;
	/** Gives the named default model(s) `input: ["text", "image"]` (spec 049's inbound-image
	 *  tests need at least one model declaring vision support). */
	visionModels?: Array<"mock-main" | "mock-fallback">;
	/** Seed historical state before the first runtime is constructed. */
	seed?: (paths: { homeDir: string; deskDir: string; conversationDir: string }) => void | Promise<void>;
	/** More channels bound before boot, each to `E2E_DESK` unless it names another desk. */
	extraChannels?: Array<{ channelId: string; desk?: string }>;
}): Promise<DeterministicHarness> {
	const model = await startMockProvider({
		registerDefaults: options?.registerSidecarDefaults,
		// Auth regression: exercise the real bootstrap → main/child/sidecar/summary producers.
		// An API-key-only stream cannot pass this gateway, even when its model wording looks correct.
		// Mutation 2026-11-17: use compat streamSimple + key; A22 fails with __auth_rejected. Restored green.
		requiredHeaders: { "x-pipiclaw-auth": "fixture" },
	});
	const preHome = mkdtempSync(join(tmpdir(), "pipiclaw-e2e-det-"));
	let securityJson: Record<string, unknown> | undefined;
	let toolsJson: unknown;
	if (options?.web) {
		securityJson = {
			pathGuard: { enabled: true },
			commandGuard: { enabled: true },
			networkGuard: { enabled: true, allowedHosts: [], allowedCidrs: [] },
			audit: { logBlocked: true },
		};
		toolsJson = { tools: { web: { enabled: true } } };
	}
	const home = createDeterministicHome({
		mockBaseUrl: model.baseUrl,
		homeDir: preHome,
		securityJson,
		toolsJson,
		visionModels: options?.visionModels,
	});
	const channelId = options?.channelId ?? "dingtalk:dm:e2e_user";
	const { conversationDir, deskDir } = await bindChannelOnDisk(home.workspaceDir, channelId);
	for (const extra of options?.extraChannels ?? []) {
		await bindChannelOnDisk(home.workspaceDir, extra.channelId, extra.desk);
	}
	await options?.seed?.({ homeDir: home.homeDir, deskDir, conversationDir });
	const deliveries: CapturedDelivery[] = [];

	const { createRuntimeContext } = await import("../../src/runtime/bootstrap.js");
	const dingtalkConfig = {
		clientId: "e2e-client-id",
		clientSecret: "e2e-client-secret",
		robotCode: "e2e-client-id",
		cardTemplateId: "e2e-card-template",
		cardTemplateKey: "content",
		allowFrom: ["*"],
		busyMessageDefault: options?.busyMessageDefault ?? "followup",
	};
	const stateDir = join(home.homeDir, "state");
	const paths = {
		appName: "pipiclaw",
		appHomeDir: home.homeDir,
		workspaceDir: home.workspaceDir,
		authConfigPath: join(home.homeDir, "auth.json"),
		channelConfigPath: join(home.homeDir, "channel.json"),
		modelsConfigPath: join(home.homeDir, "models.json"),
		settingsConfigPath: join(home.homeDir, "settings.json"),
		toolsConfigPath: join(home.homeDir, "tools.json"),
		securityConfigPath: join(home.homeDir, "security.json"),
		eventHistoryPath: join(home.homeDir, "state", "events", "history.jsonl"),
	};

	let bot!: HarnessDingTalkBot;
	let runtime!: Awaited<ReturnType<typeof createRuntimeContext>>;

	if (options?.subagentSyncGraceMs) {
		process.env.PIPICLAW_TEST_SUBAGENT_SYNC_GRACE_MS = String(options.subagentSyncGraceMs);
	}

	// SessionHost and detached maintenance create their registries lazily, after boot. Keep
	// catalog refresh offline for this fixture's whole lifetime, then restore the host setting.
	const previousOffline = process.env.PI_OFFLINE;
	process.env.PI_OFFLINE = "1";
	const restoreOffline = () => {
		if (previousOffline === undefined) delete process.env.PI_OFFLINE;
		else process.env.PI_OFFLINE = previousOffline;
	};
	async function boot(): Promise<void> {
		process.env.PIPICLAW_HOME = home.homeDir;
		runtime = await createRuntimeContext({
			paths,
			registerSignalHandlers: false,
			startServices: options?.services ?? false,
			jobSweepIntervalMs: options?.jobSweepIntervalMs ?? (options?.services ? 150 : undefined),
			dispatchIntervalMs: options?.dispatchIntervalMs,
			observer: options?.observer,
			createEventsWatcher: options?.events ? undefined : () => ({ start() {}, stop() {} }),
			transports: [
				new DingTalkTransport({
					config: dingtalkConfig as never,
					stateDir,
					archiveBotResponse: (id, text) => runtime.store.logBotResponse(id, text, Date.now().toString()),
					createBot: (ingress, config, opts) => {
						bot = new HarnessDingTalkBot(ingress, config, deliveries, opts);
						return bot;
					},
				}),
			],
		});
		// Background services start the transports themselves; otherwise inbound parsing still needs its ingress.
		if (!options?.services) await runtime.transports.startAll(runtime.ingress);
	}
	try {
		await boot();
	} catch (error) {
		restoreOffline();
		await model.close();
		cleanupE2ETestHome(home.homeDir);
		throw error;
	}

	function buildEvent(text: string, overrides?: Partial<HumanEvent>): HumanEvent {
		return {
			source: "human",
			channelId,
			ts: Date.now().toString(),
			user: "e2e_user",
			userName: "E2E Tester",
			text,
			...overrides,
		};
	}

	function buildWake(text: string, overrides?: Partial<WakeEvent>): WakeEvent {
		return {
			source: "wake",
			channelId,
			ts: Date.now().toString(),
			producer: "E2E",
			desk: E2E_DESK,
			text,
			...overrides,
		};
	}

	function describeTurn(): string {
		const recent = deliveries.slice(-8).map(({ method, channelId }) => `${channelId}:${method}`);
		return `${summarizeProviderRequests(model.requests)}\nDeliveries: ${deliveries.length}; last: ${recent.join(", ") || "none"}`;
	}

	async function waitForIdle(): Promise<void> {
		await waitFor(
			"channel idle",
			() => runtime.ingress.isIdle() && !bot.hasPendingIngest() && !runtime.ingress.isRunning(channelId),
			{
				timeoutMs: 30_000,
				intervalMs: 25,
				describeLastObservation: () =>
					`Queue idle: ${runtime.ingress.isIdle()}; pending ingest: ${bot.hasPendingIngest()}; channel running: ${runtime.ingress.isRunning(channelId)}\n${describeTurn()}`,
			},
		);
	}

	function assertNoUnmatchedRequests(): void {
		const bad = model.unmatched();
		if (bad.length > 0) {
			const lines = bad
				.slice(-5)
				.map((r) => `  - ${r.isMainTurn ? "main" : "sidecar"}: ${(r.lastUserText || r.systemPrompt).slice(0, 200)}`)
				.join("\n");
			throw new Error(`mock provider received ${bad.length} unmatched request(s):\n${lines}\n${describeTurn()}`);
		}
	}

	return {
		homeDir: home.homeDir,
		workspaceDir: home.workspaceDir,
		channelId,
		desk: E2E_DESK,
		deskDir,
		conversationDir,
		deliveries,
		get runtime() {
			return runtime;
		},
		get bot() {
			return bot;
		},
		model,
		async sendUserMessage(text, overrides): Promise<void> {
			await runtime.ingress.routeEvent(buildEvent(text, overrides));
			await waitForIdle();
		},
		async sendUserMessageNoWait(text, overrides): Promise<void> {
			await runtime.ingress.routeEvent(buildEvent(text, overrides));
		},
		async sendWake(text, overrides): Promise<void> {
			// The durable-dispatch / task-driver path: an internal event, not a user
			// message. `_isEvent = true` so background wakes get progressStyle "none".
			// Every in-process producer stamps the desk it produced the wake for (D7).
			await runtime.ingress.handleEvent(buildWake(text, overrides));
			await waitForIdle();
		},
		enqueueWake(text, overrides): boolean {
			return runtime.ingress.enqueueEvent(buildWake(text, overrides));
		},
		async runCommand(name, args = ""): Promise<string> {
			// The direct idle-runtime-command path the TUI and the busy DingTalk switch use
			// (`handler.runRuntimeCommand`) — no turn is reserved for it.
			return runtime.ingress.runRuntimeCommand(buildEvent(`/${name} ${args}`), name as never, args);
		},
		waitForIdle,
		async waitForDelivery(label, predicate) {
			try {
				return await bot.whenDelivered(predicate);
			} catch (cause) {
				throw new Error(`Waiting for ${label} failed\n${describeTurn()}`, { cause });
			}
		},
		async restart(): Promise<void> {
			await runtime.shutdown("manual");
			await boot();
		},
		modelRequestCount: () => model.requests.length,
		mainTurnRequests: () => model.requests.filter((r) => r.isMainTurn),
		lastMainTurnRequest: () => [...model.requests].reverse().find((r) => r.isMainTurn),
		readAuditLog(): string {
			const path = join(home.homeDir, "state", "logs", "security.jsonl");
			return existsSync(path) ? readFileSync(path, "utf-8") : "";
		},
		assertNoUnmatchedRequests,
		async shutdown(): Promise<void> {
			try {
				await runtime.shutdown("manual");
				// Include requests issued by the final reflect pass, not just those seen by afterEach.
				assertNoUnmatchedRequests();
			} finally {
				console.info(describeTurn());
				await model.close();
				delete process.env.PIPICLAW_TEST_SUBAGENT_SYNC_GRACE_MS;
				restoreOffline();
				cleanupE2ETestHome(home.homeDir);
			}
		},
	};
}

export function writeWorkspaceFile(
	harness: Pick<E2ERuntimeHarness, "workspaceDir">,
	relativePath: string,
	content: string,
): string {
	const path = join(harness.workspaceDir, relativePath);
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, content, "utf-8");
	return path;
}

/** Write a minimal workspace skill so `/<name>` is a known slash command. */
export function writeWorkspaceSkill(
	harness: Pick<E2ERuntimeHarness, "workspaceDir">,
	name: string,
	body = "Reply with the word SKILL_RAN and nothing else.",
): void {
	const dir = join(harness.workspaceDir, "skills", name);
	mkdirSync(dir, { recursive: true });
	writeFileSync(
		join(dir, "SKILL.md"),
		`---\nname: ${name}\ndescription: e2e fixture skill ${name}\n---\n\n${body}\n`,
		"utf-8",
	);
}

/** A file of the harness channel's conversation (`context.jsonl`, `log.jsonl` …). */
export function getConversationFile(harness: Pick<E2ERuntimeHarness, "conversationDir">, filename: string): string {
	return join(harness.conversationDir, filename);
}

/** Relocate the old writer's fixed cwd when installing a portable session fixture. */
export function seedLegacySession(name: string, destination: string, cwd: string): void {
	const lines = readFileSync(new URL(`../fixtures/pi-0.84.3/${name}.jsonl`, import.meta.url), "utf8")
		.trim()
		.split("\n");
	const header = JSON.parse(lines[0]!);
	lines[0] = JSON.stringify({ ...header, cwd });
	mkdirSync(dirname(destination), { recursive: true });
	writeFileSync(destination, `${lines.join("\n")}\n`);
}
