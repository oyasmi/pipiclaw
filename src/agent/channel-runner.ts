/**
 * The per-channel agent runner: the public API the transports drive (turn lifecycle, steering, status,
 * retire/dispose), delegating the SDK session to `session/session-host.ts` and the steps of a turn to
 * `turn/`. Owns the turn state machine.
 */
import { type AgentSession, SessionManager } from "@earendil-works/pi-coding-agent";
import { mkdirSync } from "fs";
import { mkdir } from "fs/promises";
import { dirname, join } from "path";
import { resolveActiveSessionFile } from "../channel/active-session-store.js";
import type { ChannelContext } from "../channel/channel-context.js";
import type { InboundImage } from "../channel/channel-event.js";
import type { ToolPickupReceipt, WakeInjectionItem } from "../channel/dispatch-port.js";
import type { PrivateInputPort } from "../channel/private-input.js";
import type { ChannelStore } from "../channel/store.js";
import type { GroupMessenger, SendMedia, TurnInfo } from "../channel/transport.js";
import { isKnownCommandName, type RunnerBuiltInCommand, slashCommandName } from "../commands/catalog.js";
import type { PipiclawSettingsManager } from "../config/settings.js";
import type { DeskConversation } from "../desk/types.js";
import type { Executor } from "../executor.js";
import type { FileStore } from "../file-store.js";
import type { DeskJobManager } from "../jobs/manager.js";
import * as log from "../log.js";
import { MemoryLifecycle } from "../memory/lifecycle.js";
import {
	createMemoryActivityRecorder,
	type MemoryActivityEvent,
	type MemoryActivityRecorder,
} from "../memory/maintenance-state.js";
import { getMemoryMaintenanceTuning } from "../memory/maintenance-tuning.js";
import type { MemoryMaintenanceRuntimeContext } from "../memory/scheduler.js";
import { runPromptWithFallback } from "../models/fallback.js";
import { formatModelReference } from "../models/reference.js";
import { defaultModel } from "../models/runtime.js";
import type { LoadedSecurityConfig } from "../security/config.js";
import { formatLocalTime, parseLocalTime } from "../shared/local-time.js";
import { errorMessage } from "../shared/text-utils.js";
import { loadPipiclawSkills } from "../skills/loader.js";
import type { SubAgentRunManager } from "../subagents/runs.js";
import type { SubAgentDiscoveryResult } from "../subagents/types.js";
import type { TaskBrief } from "../tasks/brief.js";
import { getUsageLedger } from "../usage/ledger.js";
import { handleBuiltinCommand, requireQueuedMessage } from "./builtin-commands.js";
import { measureToolSchemas, type PromptTurnContextStats, renderContextReport } from "./prompt/manifest.js";
import { ModelSelection } from "./session/model-selection.js";
import {
	applyRunnerRuntimePatch,
	buildRunnerContextSnapshot,
	runRunnerCompaction,
	runRunnerReload,
} from "./session/runtime-control.js";
import { tagWakeMessage } from "./session/session-events.js";
import { SessionHost } from "./session/session-host.js";
import { reportSettingsDiagnostics } from "./session/settings-diagnostics.js";
import { createRunQueue } from "./turn/run-queue.js";
import { TurnFinisher } from "./turn/turn-finish.js";
import { TurnOutput } from "./turn/turn-output.js";
import { createTurnProgress, TurnPipeline } from "./turn/turn-pipeline.js";
import { recoverInterruptedTurn } from "./turn/turn-recovery.js";
import { TurnStateMachine } from "./turn/turn-state.js";
import type { RunnerDeps, RunnerFactoryPaths } from "./types.js";
import {
	type AgentRunner,
	createEmptyRunState,
	type RunnerActivity,
	type RunnerProfile,
	type RunnerStatusSnapshot,
	type RunState,
	type TurnStatus,
} from "./types.js";

export class ChannelRunner implements AgentRunner {
	// --- Constructed once ---
	private readonly executor: Executor;
	private readonly jobManager: DeskJobManager;
	private readonly runManager: SubAgentRunManager;
	private readonly fileStore: FileStore;
	readonly conversation: DeskConversation;
	private readonly channelId: string;
	/** This channel's conversation directory inside the desk: sessions, active pointer, archive. */
	private readonly conversationDir: string;
	private readonly appHomeDir: string;
	private readonly authConfigPath: string;
	private readonly modelsConfigPath: string;
	private readonly onSessionEvent?: (event: unknown, channelId: string) => void;
	private readonly sendMedia?: SendMedia;
	private readonly privateInput?: PrivateInputPort;
	private readonly groupMessenger?: GroupMessenger;
	private readonly workspaceDir: string;
	/** Re-read per use, not captured once: an edited security.json takes effect without a restart. */
	private readonly loadSecurityConfig: () => LoadedSecurityConfig;
	private readonly settingsManager: PipiclawSettingsManager;
	private readonly host: SessionHost;
	private readonly turnFinisher: TurnFinisher;
	private readonly pipeline: TurnPipeline;
	private readonly memoryLifecycle: MemoryLifecycle;
	private readonly profile: RunnerProfile;
	private readonly ledger = getUsageLedger();
	private readonly memoryActivityRecorder: MemoryActivityRecorder;
	// --- Mutable across runs ---
	private readonly models: ModelSelection;
	private lastTurnContextStats?: PromptTurnContextStats;
	/** Single owner of turn state; see TurnPhase in types.ts and TurnStateMachine in turn-state.ts. */
	private readonly turnState = new TurnStateMachine((message, detail) =>
		log.logWarn("agent.session.warning", message, { channelId: this.channelId, reason: detail }),
	);
	/** Set once transport-level `/new` replaces this generation. A retired runner is never reused. */
	private retired = false;
	private readonly userSteerListeners = new Set<() => void>();

	// --- Per run ---
	private runState: RunState = createEmptyRunState();

	constructor(conversation: DeskConversation, paths: RunnerFactoryPaths, deps: RunnerDeps) {
		this.profile = paths.profile ?? { kind: "chat" };
		const { channelId, conversationDir } = conversation;
		this.conversation = conversation;
		this.channelId = channelId;
		this.conversationDir = conversationDir;
		this.appHomeDir = paths.appHomeDir;
		this.authConfigPath = paths.authConfigPath;
		this.modelsConfigPath = paths.modelsConfigPath;
		this.onSessionEvent = paths.onSessionEvent;
		this.sendMedia = paths.sendMedia;
		this.privateInput = paths.privateInput;
		this.groupMessenger = paths.groupMessenger;

		this.executor = deps.executor;
		this.jobManager = paths.jobManager;
		this.runManager = paths.runManager;
		this.fileStore = deps.fileStore;
		this.loadSecurityConfig = deps.loadSecurityConfig;
		this.workspaceDir = paths.workspaceDir;

		// Initial skill summaries
		const initialSkills = loadPipiclawSkills({
			workspaceDir: this.workspaceDir,
			securityConfig: this.loadSecurityConfig().config,
			securityContext: { agentWorkspaceDir: this.workspaceDir, cwd: conversation.cwd, appHomeDir: this.appHomeDir },
		});

		// Create session manager, opening whichever session this conversation's active-session ref
		// (or the context.jsonl default, for a conversation that has never run a topology op) names
		//. The cwd override is the desk's working directory: `desk.json` can change
		// its `cwd` after a session was created, so the header's cwd may be stale.
		const sessionFile = this.openSessionFile();
		const sessionManager = this.openSessionManager(sessionFile);

		// Per-runner recovery barrier: repairs must run against this exact SessionManager instance
		// before anything else touches it — a second `open()` of the same file would mutate a
		// branch this instance never sees, silently desyncing the two. The daemon's own startup
		// scan (bootstrap.ts) covers channels with no live runner yet; this covers lazy channels,
		// the TUI, and a channel whose file was fixed by hand after the scan already ran.
		const recoveryOutcome = recoverInterruptedTurn(sessionManager, {
			api: defaultModel.api,
			provider: defaultModel.provider,
			model: defaultModel.id,
		});
		if (recoveryOutcome.kind === "blocked") {
			throw new Error(
				`[${channelId}] Cannot start channel: session left in an unrecoverable state after a restart (${recoveryOutcome.reason}). ` +
					`Back up ${sessionFile} on the host, move it aside, then use /new to start a fresh session.`,
			);
		}
		if (recoveryOutcome.kind === "repaired") {
			log.logWarn("agent.turn.repaired", "Interrupted turn repaired on restart", {
				channelId: channelId,
				fields: {
					toolResults: recoveryOutcome.appendedToolResults,
					abortedAssistant: recoveryOutcome.appendedAbortedAssistant,
				},
			});
		}
		this.settingsManager = paths.settingsManager;
		reportSettingsDiagnostics(this.settingsManager, this.channelId, this.appHomeDir);
		this.memoryActivityRecorder = createMemoryActivityRecorder({
			appHomeDir: this.appHomeDir,
			onError: (ref, error) =>
				log.logWarn("memory.state.record_failed", "Memory maintenance state record failed", {
					channelId: ref.channelId,
					reason: errorMessage(error),
				}),
		});

		this.models = new ModelSelection({
			channelId: this.channelId,
			settingsManager: this.settingsManager,
			getSession: () => this.session,
			getSessionSettingsManager: () => this.host.sessionSettingsManager,
			getModelRegistry: () => this.host.modelRegistry,
			getModelRuntime: () => this.host.modelRuntime,
		});

		this.memoryLifecycle = new MemoryLifecycle({
			enabled: this.profile.kind === "chat",
			conversation,
			workspaceDir: this.workspaceDir,
			appHomeDir: this.appHomeDir,
			getMessages: () => this.session.messages,
			getSessionEntries: () => this.sessionManager.getBranch(),
			getModel: () => this.session.model ?? this.models.activeModel,
			modelRequests: {
				ensureAuth: (model, signal) => this.host.modelRequests.ensureAuth(model, signal),
				stream: (model, context, options) => this.host.modelRequests.stream(model, context, options),
			},
			resolveFallbackModel: () => this.models.resolveFallbackModel(),
			recordMemoryActivity: (event) => this.recordMemoryActivity(event),
		});

		this.host = new SessionHost({
			profile: this.profile,
			getTaskControl: paths.getTaskControl,
			conversation,
			workspaceDir: this.workspaceDir,
			appHomeDir: this.appHomeDir,
			authConfigPath: this.authConfigPath,
			modelsConfigPath: this.modelsConfigPath,
			onSessionEvent: this.onSessionEvent,
			sendMedia: this.sendMedia,
			privateInput: this.privateInput,
			groupMessenger: this.groupMessenger,
			// The working directory: the desk directory unless `desk.json` sets `cwd`.
			cwd: conversation.cwd,
			describeConversation: paths.describeConversation,
			mcpManager: paths.mcpManager,
			triggerEndpoints: paths.triggerEndpoints,
			settingsManager: this.settingsManager,
			loadSecurityConfig: this.loadSecurityConfig,
			executor: this.executor,
			fileStore: this.fileStore,
			jobManager: this.jobManager,
			runManager: this.runManager,
			memoryLifecycle: this.memoryLifecycle,
			models: this.models,
			ledger: this.ledger,
			initialSkills,
			getRunState: () => this.runState,
			markStreaming: () => this.turnState.markStreaming(),
			onUserSteer: (listener) => {
				this.userSteerListeners.add(listener);
				return () => this.userSteerListeners.delete(listener);
			},
		});
		this.pipeline = new TurnPipeline({
			profile: this.profile,
			conversation,
			workspaceDir: this.workspaceDir,
			describeChannel: paths.describeChannel,
			host: this.host,
			models: this.models,
			turnState: this.turnState,
			isRetired: () => this.retired,
			getRunState: () => this.runState,
		});
		this.turnFinisher = new TurnFinisher({
			profile: this.profile,
			conversation,
			host: this.host,
			models: this.models,
			ledger: this.ledger,
			turnState: this.turnState,
			getRunState: () => this.runState,
			flushMemoryActivity: () => this.flushMemoryActivity(),
			endTurn: () => this.endTurn(),
		});
		this.host.start(sessionManager);
		void this.host.sessionReady
			.then(() => this.memoryLifecycle.resumeBoundaryReflect())
			.catch((error: unknown) => {
				log.logWarn("memory.boundary.resume_failed", "Boundary memory resume failed", {
					channelId,
					reason: errorMessage(error),
				});
			});
	}

	private get session(): AgentSession {
		return this.host.session;
	}

	private get sessionManager(): SessionManager {
		return this.host.sessionManager;
	}

	// === Public API ===

	beginTurn(taskText: string): void {
		this.turnState.begin(taskText);
	}

	endTurn(): void {
		this.turnState.end();
	}

	forceEndTurn(reason: string): boolean {
		return this.turnState.forceEnd(reason);
	}

	isBusy(): boolean {
		return this.turnState.isBusy();
	}

	requestStop(): void {
		this.host.compaction.cancel("stop");
		this.turnState.requestStop();
		// The user stopped this turn: the channel hears it at once, and whatever the aborted
		// provider still emits is dropped (the abort itself may take a moment to unwind).
		this.cancelOutput();
	}

	getTurnStatus(): TurnStatus {
		return this.turnState.status();
	}

	async run(
		info: TurnInfo,
		channel: ChannelContext,
		store: ChannelStore,
		taskContract?: TaskBrief["contract"],
	): ReturnType<AgentRunner["run"]> {
		const startedAt = Date.now();
		const ctx = new TurnOutput(channel, this.channelId);
		this.resetRunState(info, ctx, store);
		// Direct callers (tests) may skip the transport's beginTurn/endTurn wrapper;
		// then run() owns the whole turn itself.
		const implicitTurn = !this.turnState.isBusy();
		if (implicitTurn) {
			this.beginTurn(info.text);
		}
		// Every later phase write goes through this reference: once `forceEndTurn`
		// has released this turn, the machine's current turn may already belong to the next one.
		const ownTurn = this.turnState.current();
		this.turnState.setPhase(ownTurn, "preparing");

		const runQueue = createRunQueue();
		this.runState.queue = runQueue.queue;
		const turn = createTurnProgress();

		try {
			await this.host.ensureSessionReady();
			this.host.assertContextHealthy();
			await this.models.maybeRestorePrimaryModel();
			this.memoryLifecycle.noteUserTurnStarted();
			const input = info.context?.messages.length
				? { clippedInput: info.text, userMessage: info.text, preserveRawInput: true }
				: await this.pipeline.prepareUserInput(info, ctx);

			// Ensure the conversation directory (and with it the desk directory) exists.
			if (this.profile.kind === "chat") await mkdir(this.conversationDir, { recursive: true });

			const channelCapsule = await this.pipeline.gatherTurnContext(input.preserveRawInput, turn, info.groupContext);
			// Count supported images in the compaction budget. Fallback rechecks image support.
			turn.images = await this.pipeline.prepareTurnImages(info, ctx);
			this.lastTurnContextStats = await this.pipeline.preparePrompt(input, turn, channelCapsule, taskContract);

			turn.fallbackAttempted = await runPromptWithFallback(
				turn.promptText,
				this.pipeline.buildFallbackDeps(info, ctx, turn, ownTurn),
			);
			if (this.runState.stopReason === "error") {
				log.logEvent("error", "agent.turn.failed", "Runner failed", {
					ctx: this.runState.logCtx ?? { channelId: this.channelId },
					fields: {
						error: this.runState.errorMessage,
						...(turn.fallbackAttempted ? { fallbackAttempted: true } : {}),
					},
				});
			}
		} catch (err) {
			this.runState.stopReason = "error";
			this.runState.errorMessage = errorMessage(err);
			log.logEvent("error", "agent.turn.failed", "Runner failed", {
				ctx: this.runState.logCtx ?? { channelId: this.channelId },
				fields: { error: this.runState.errorMessage },
			});
		} finally {
			await this.turnFinisher.finish({
				ctx,
				ownTurn,
				implicitTurn,
				promptSubmitted: turn.promptSubmitted,
				runQueue,
				fallbackAttempted: turn.fallbackAttempted,
				fallbackTargetRef: turn.fallbackTargetRef,
				promptText: turn.promptText,
				durableMemoryBootstrapText: turn.durableMemoryBootstrapText,
				taskDigestText: turn.taskDigestText,
			});
		}

		return {
			stopReason: this.runState.stopReason,
			errorMessage: this.runState.errorMessage,
			usage: { ...this.runState.totalUsage, cost: { ...this.runState.totalUsage.cost } },
			costKnown: this.runState.usageSources > 0 && this.runState.costKnown,
			durationMs: Date.now() - startedAt,
			silent: this.runState.finalOutcome.kind === "silent",
			finalText: this.runState.lastAssistantText,
			toolsUsed: [...this.runState.toolsUsed],
			assistantCost: {
				usd: this.runState.assistantUsage.cost.total,
				estimated: false,
				known: this.runState.assistantUsageSources > 0 && this.runState.assistantCostKnown,
			},
		};
	}

	async handleBuiltinCommand(command: RunnerBuiltInCommand): Promise<string> {
		return handleBuiltinCommand(
			{
				channelId: this.channelId,
				ensureSessionReady: () => this.host.ensureSessionReady(),
				promptTemplates: () => this.session.promptTemplates,
				renderContextReport: (args) => this.renderContextReport(args),
			},
			command,
		);
	}

	/**
	 * True if `text` is a slash command the runtime or session layer can handle:
	 * a built-in, a session command (`/model` …), a skill (`/skill:name`), or a
	 * file-based prompt template registered on the live session. Unknown slash
	 * commands are rejected at dispatch so a typo like `/modle` never becomes a
	 * full LLM turn.
	 */
	isKnownSlashCommand(text: string): boolean {
		const name = slashCommandName(text);
		if (!name) {
			return false;
		}
		if (
			isKnownCommandName(
				name,
				this.host.currentSkills.skills.map((skill) => skill.name.toLowerCase()),
			)
		) {
			return true;
		}
		// Synchronous dispatch-path call: before the session runtime finishes building,
		// fall back to the static catalog + skills only. Misclassifying a prompt template
		// as "unknown" for the first few hundred ms after a runner is created is far
		// cheaper than throwing on the dispatch main path.
		if (!this.host.sessionInitialized) {
			return false;
		}
		return this.session.promptTemplates.some((template) => template.name.toLowerCase() === name);
	}

	private taskQueueSeq?: number;

	get generation(): string {
		return this.host.trace.generation;
	}

	async queueSteer(
		text: string,
		userName?: string,
		images?: InboundImage[],
		scope?: import("./types.js").TaskSteerScope,
		humanSteer?: import("./types.js").HumanSteerOptions,
	): Promise<"queued" | "stale"> {
		const result = await this.pipeline.queueBusyMessage(
			requireQueuedMessage(text, "steer"),
			userName,
			images,
			scope,
			humanSteer,
		);
		if (result === "queued") {
			if (scope) this.taskQueueSeq = scope.seq;
			for (const listener of [...this.userSteerListeners]) listener();
		}
		return result;
	}

	clearTaskStepQueue(seq: number): void {
		if (this.retired || this.profile.kind !== "task" || !this.host.sessionInitialized) return;
		try {
			if (this.profile.session.seq() !== seq) return;
		} catch {
			// A stopped step still owns this runner until the lane finishes its teardown.
			if (this.taskQueueSeq !== seq) return;
		}
		this.session.clearQueue();
	}

	async injectWake(text: string, items: readonly WakeInjectionItem[]): Promise<boolean> {
		if (
			this.retired ||
			this.profile.kind !== "chat" ||
			!this.host.sessionInitialized ||
			this.turnState.phase() !== "streaming" ||
			this.turnState.status().stopRequested ||
			this.isCompacting()
		) {
			return false;
		}
		return this.host.runPrompt(async () => {
			if (
				this.retired ||
				this.turnState.phase() !== "streaming" ||
				this.turnState.status().stopRequested ||
				this.isCompacting() ||
				!this.session.isStreaming
			) {
				return false;
			}
			const dispatchIds = items.map((item) => item.dispatchId);
			const message = {
				role: "user" as const,
				content: [{ type: "text" as const, text }],
				timestamp: Date.now(),
			};
			tagWakeMessage(message, dispatchIds);
			this.runState.injectedWakeItems.push(...items);
			this.session.agent.steer(message);
			return true;
		});
	}

	takeInjectedWakeSettlement(): {
		consumed: WakeInjectionItem[];
		unconsumed: WakeInjectionItem[];
		unappliedHumanSteers: Array<() => void>;
	} {
		const injected = this.runState.injectedWakeItems.splice(0);
		const queuedHuman = this.runState.queuedHumanSteers.splice(0);
		const consumedHuman = this.runState.consumedHumanSteerMessages;
		const consumed: WakeInjectionItem[] = [];
		const unconsumed: WakeInjectionItem[] = [];
		for (const item of injected) {
			if (this.runState.consumedWakeDispatchIds.has(item.dispatchId)) consumed.push(item);
			else unconsumed.push(item);
		}
		this.runState.consumedWakeDispatchIds.clear();

		const unappliedEntries = queuedHuman.filter((entry) => !consumedHuman.has(entry.message));
		consumedHuman.clear();
		const stoppedOrRetired = this.retired || this.turnState.status().stopRequested;
		const unappliedHumanSteers: Array<() => void> = [];

		if (this.host.sessionInitialized && (unconsumed.length > 0 || unappliedEntries.length > 0)) {
			// Clear the SDK steering queue to purge unconsumed internal wakes (and cancelled steers
			// on /stop or retirement), then hand any non-cancelled unapplied human steers back to
			// their owning transport handoff path — or re-enqueue them if no callback was registered.
			this.session.agent.clearSteeringQueue();
			if (!stoppedOrRetired) {
				for (const entry of unappliedEntries) {
					if (entry.onUnapplied) {
						unappliedHumanSteers.push(entry.onUnapplied);
					} else {
						this.session.agent.steer(entry.message as never);
					}
				}
			}
		}

		return { consumed, unconsumed, unappliedHumanSteers };
	}

	hasConfirmedTaskJobPickup(jobId: string): boolean {
		return this.runState.confirmedTaskJobPickupIds.has(jobId);
	}

	takeJobPickupSettlement(): { confirmed: ToolPickupReceipt[]; unconfirmed: ToolPickupReceipt[] } {
		const pending = this.runState.pendingJobPickups.splice(0);
		if (pending.length === 0) return { confirmed: [], unconfirmed: [] };
		const committedIds = new Set<string>();
		if (this.host.sessionInitialized) {
			for (const entry of this.sessionManager.getBranch()) {
				if (entry.type !== "message") continue;
				const msg = entry.message as { role?: unknown; toolCallId?: unknown; isError?: unknown };
				if (msg.role === "toolResult" && msg.isError !== true && typeof msg.toolCallId === "string") {
					committedIds.add(msg.toolCallId);
				}
			}
		}
		const confirmed: ToolPickupReceipt[] = [];
		const unconfirmed: ToolPickupReceipt[] = [];
		for (const receipt of pending) {
			if (this.runState.confirmedToolResultIds.has(receipt.toolCallId) && committedIds.has(receipt.toolCallId)) {
				confirmed.push(receipt);
			} else {
				unconfirmed.push(receipt);
			}
		}
		return { confirmed, unconfirmed };
	}

	async flushMemoryForShutdown(): Promise<void> {
		this.host.compaction.cancel("shutdown");
		await this.host.ensureSessionReady();
		await this.flushMemoryActivity();
		await this.memoryLifecycle.flushForShutdown();
	}

	async dispose(): Promise<void> {
		await this.flushMemoryForShutdown();
		if (this.isBusy()) {
			// `session.dispose()` aborts in-flight work; a busy runner keeps its session and
			// subscription until whoever holds it calls dispose() again once idle.
			log.logWarn("agent.session.dispose_skipped", "Dispose skipped while busy; session left intact", {
				channelId: this.channelId,
			});
			return;
		}
		await this.host.disposeSession();
	}

	async getMemoryMaintenanceContext(): Promise<MemoryMaintenanceRuntimeContext> {
		await this.host.ensureSessionReady();
		this.settingsManager.reload();
		return {
			conversation: this.conversation,
			workspaceDir: this.workspaceDir,
			// Snapshot only when a maintenance job actually needs the transcript; most ticks
			// stop at a schedule gate and never call these.
			messages: () => [...this.session.messages],
			sessionEntries: () => [...this.sessionManager.getBranch()],
			model: this.session.model ?? this.models.activeModel,
			modelRequests: this.host.modelRequests,
			resolveFallbackModel: () => this.models.resolveFallbackModel(),
			settings: { memoryMaintenance: this.settingsManager.getMemoryMaintenanceSettings() },
		};
	}

	getStatusSnapshot(): RunnerStatusSnapshot | undefined {
		// The runner exists before its SDK session does (first message of a fresh channel).
		if (!this.host.sessionInitialized) return undefined;
		const model = this.session.model ?? this.models.activeModel;
		const availableModels = this.host.modelRegistry.getAvailable();
		const modelConfigured = availableModels.some(
			(candidate) => candidate.provider === model.provider && candidate.id === model.id,
		);
		const contextTokens = this.session.getContextUsage()?.tokens;
		const sessionTokens = this.session.getSessionStats().tokens;
		const totalInput = sessionTokens.input + sessionTokens.cacheRead + sessionTokens.cacheWrite;
		const cacheHitRate = totalInput > 0 ? sessionTokens.cacheRead / totalInput : undefined;
		return {
			model: formatModelReference(model),
			modelConfigured,
			contextTokens: typeof contextTokens === "number" ? contextTokens : undefined,
			contextWindow: model.contextWindow || 200000,
			thinkingLevel: this.session.thinkingLevel,
			availableThinkingLevels: this.session.getAvailableThinkingLevels(),
			...(cacheHitRate !== undefined ? { cacheHitRate } : {}),
			fallback: this.models.fallbackStatus(model),
		};
	}

	async abort(): Promise<void> {
		await this.host.ensureSessionReady();
		await this.session.abort();
	}

	isCompacting(): boolean {
		return this.session?.isCompacting ?? false;
	}

	interruptCompaction(): boolean {
		if (!this.session?.isCompacting || this.host.compaction.isUrgentCompacting()) return false;
		this.session.abortCompaction();
		return true;
	}

	retireForNewSession(): void {
		const keepModelRuntime = this.host.sessionInitialized;
		if (!this.retireGeneration(keepModelRuntime)) return;
		if (keepModelRuntime) {
			void this.memoryLifecycle.resumeBoundaryReflect({ maxBatches: 5 }).finally(() => {
				this.host.retireModelRuntime();
			});
		}
	}

	retireForRecovery(): void {
		this.retireGeneration(false);
	}

	private retireGeneration(keepModelRuntime: boolean): boolean {
		if (this.retired) return false;
		this.retired = true;
		this.requestStop();
		// requestStop() above ended the turn's output synchronously, so late events from the old
		// provider cannot overwrite the new session's response.
		this.forceEndTurn("runner generation retired");

		this.host.retireLiveSession({ keepModelRuntime });
		return true;
	}

	/**
	 * `/context` — read-only prompt accounting, no LLM cost. Reports the section
	 * breakdown of the system prompt, the tool schemas (billed on top of it, and
	 * often the larger half), and the last turn's dynamic context.
	 */
	async renderContextReport(args = ""): Promise<string> {
		await this.host.ensureSessionReady();
		const build = this.host.lastPromptBuild ?? this.host.buildSystemPrompt();
		return renderContextReport({
			build,
			skills: this.host.currentSkills.skills.map((skill) => ({ name: skill.name, description: skill.description })),
			finalPrompt: this.host.lastFinalPrompt,
			toolNames: this.host.currentTools.map((tool) => tool.name),
			toolSchemas: measureToolSchemas(this.host.currentTools),
			soul: this.host.lastWorkspaceResources?.soul,
			agents: this.host.lastWorkspaceResources?.agents,
			lastTurn: this.lastTurnContextStats,
			sessionUsage: this.session.getSessionStats().tokens,
			detail: args.trim().toLowerCase() === "detail",
		});
	}

	async getContextSnapshot() {
		return buildRunnerContextSnapshot(this.host, this.lastTurnContextStats);
	}

	async updateRuntimeSettings(patch: { model?: string; thinking?: string; setDefault?: boolean }): Promise<void> {
		if (this.isBusy())
			throw new Error("Channel is busy; wait for the current turn to end before changing runtime settings.");
		await applyRunnerRuntimePatch(this.host, this.models, this.settingsManager, patch);
	}

	async compactNow(instructions?: string) {
		if (this.isBusy()) throw new Error("Channel is busy; wait for the current turn to end before compacting.");
		return runRunnerCompaction(this.host, instructions);
	}

	async reloadNow(): Promise<{ warnings: string[] }> {
		if (this.isBusy()) throw new Error("Channel is busy; wait for the current turn to end before reloading.");
		return runRunnerReload(this.host);
	}

	/** `/subagents list`'s role-directory health tail — whatever this runner already discovered. */
	getSubAgentDiscoverySnapshot(): SubAgentDiscoveryResult {
		return this.host.subAgentDiscovery;
	}

	getActivity(): RunnerActivity {
		return { pendingTools: [...this.runState.pendingTools.values()], toolsDone: this.runState.toolsUsed.length };
	}

	async contextIncludes(needle: string): Promise<boolean> {
		await this.host.ensureSessionReady();
		return this.host.contextIncludes((text) => text.includes(needle));
	}

	/** The session file this profile opens: the channel's active chat session, a task's own, or none (a request lives in memory). */
	private openSessionFile(): string {
		switch (this.profile.kind) {
			case "chat":
				return join(this.conversationDir, resolveActiveSessionFile(this.conversationDir));
			case "task":
				return this.profile.sessionPath;
			case "request":
				return "context.jsonl";
		}
	}

	private openSessionManager(sessionFile: string): SessionManager {
		const { cwd } = this.conversation;
		if (this.profile.kind === "request") return SessionManager.inMemory(cwd);
		// The cwd override is the desk's working directory: `desk.json` can change its `cwd` after a
		// session was created, so the header's cwd may be stale.
		if (this.profile.kind === "task") mkdirSync(dirname(sessionFile), { recursive: true });
		return SessionManager.open(
			sessionFile,
			this.profile.kind === "task" ? dirname(sessionFile) : this.conversationDir,
			cwd,
		);
	}

	// === Private helpers ===

	/**
	 * Buffer one activity event. The write itself is batched by the recorder (see
	 * `createMemoryActivityRecorder`); `run()` flushes at the end of every turn, which is the
	 * point the maintenance gates actually start looking at this state.
	 */
	private recordMemoryActivity(event: MemoryActivityEvent): void {
		if (this.profile.kind !== "chat") return;
		const eventTime = parseLocalTime(event.timestamp);
		const eligibleAfter =
			eventTime !== undefined
				? formatLocalTime(
						new Date(eventTime + Math.max(0, getMemoryMaintenanceTuning().minIdleMinutesBeforeLlmWork) * 60_000),
					)
				: undefined;
		this.memoryActivityRecorder.record({ ...event, eligibleAfter });
	}

	/** Best-effort: a lost activity counter delays maintenance, it never breaks a turn. */
	private async flushMemoryActivity(): Promise<void> {
		try {
			await this.memoryActivityRecorder.flush(this.conversation);
		} catch (error) {
			log.logWarn("memory.state.flush_failed", "Memory maintenance state flush failed", {
				channelId: this.channelId,
				reason: errorMessage(error),
			});
		}
	}

	private cancelOutput(): void {
		const output = this.runState.ctx;
		if (!output || output.isFinished) return;
		void output.cancel({ usage: { ...this.runState.totalUsage, cost: { ...this.runState.totalUsage.cost } } });
	}

	private resetRunState(info: TurnInfo, ctx: TurnOutput, store: ChannelStore): void {
		this.runState = createEmptyRunState();
		this.runState.ctx = ctx;
		this.runState.logCtx = {
			channelId: info.channelId,
			userName: info.userName,
		};
		this.runState.store = store;
	}
}
