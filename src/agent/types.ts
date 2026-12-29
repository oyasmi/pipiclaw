import type { ChannelContext } from "../channel/channel-context.js";
import type { InboundImage } from "../channel/channel-event.js";
import type { ToolPickupReceipt, WakeInjectionItem } from "../channel/dispatch-port.js";
import type { PrivateInputPort } from "../channel/private-input.js";
import type { ChannelStore } from "../channel/store.js";
import type { GroupMessenger, SendMedia, TriggerEndpointInfo, TurnInfo } from "../channel/transport.js";
import type { RunnerBuiltInCommand } from "../commands/catalog.js";
import type { PipiclawSettingsManager } from "../config/settings.js";
import type { DeskConversation } from "../desk/types.js";
import type { Executor } from "../executor.js";
import type { FileStore } from "../file-store.js";
import type { DeskJobManager } from "../jobs/manager.js";
import type { McpManagerPort } from "../mcp/types.js";
import type { MemoryMaintenanceRuntimeContext } from "../memory/scheduler.js";
import type { LoadedSecurityConfig } from "../security/config.js";
import type { SubAgentRunManager } from "../subagents/runs.js";
import type { SubAgentDiscoveryResult } from "../subagents/types.js";
import type { TaskBrief } from "../tasks/brief.js";
import type { TaskControl, TaskSessionContext } from "../tasks/control.js";
import { createEmptyUsageTotals, type UsageTotals } from "../usage/totals.js";
import type { TurnOutput } from "./turn/turn-output.js";

export interface RunnerStatusSnapshot {
	model: string;
	/** False when the active model currently has no configured credentials. */
	modelConfigured?: boolean;
	contextTokens?: number;
	contextWindow: number;
	thinkingLevel: string;
	availableThinkingLevels?: string[];
	cacheHitRate?: number;
	/** Present only while running on the backup model. */
	fallback?: { primary: string; cooldownUntilMs: number };
}

export interface RunnerContextSnapshot {
	markdown: string;
	totalUnits: number;
	runtimeAuthoredUnits: number;
	estimatedTokens: number;
	toolSchemaUnits: number;
	toolSchemaTargetUnits: number;
	toolCount: number;
	tools: string[];
	skills: Array<{ name: string; description: string }>;
	sections: Array<{
		id: string;
		source: string;
		cacheClass: string;
		injectedUnits: number;
		truncated: boolean;
	}>;
	lastTurn?: {
		durableMemoryUnits: number;
		taskDigestUnits: number;
		channelCapsuleUnits: number;
		userMessageChars: number;
	};
	sessionUsage?: {
		input: number;
		cacheRead: number;
		cacheWrite: number;
		cacheHitRate?: number;
	};
}

export interface RunnerRuntimePatch {
	model?: string;
	thinking?: string;
	setDefault?: boolean;
}

export interface RunnerCompactResult {
	summary?: string;
	tokensBefore?: number;
	estimatedTokensAfter?: number;
}

/**
 * Phases of a single turn. The runner is the single owner of this state; every
 * other "is this channel busy?" question (transport busy-routing, scheduler
 * idle checks, /status) derives from it instead of keeping a parallel flag.
 *
 * idle → dispatching (beginTurn: transport accepted a message; archive/command
 * routing may still be ahead) → preparing (run() is assembling the prompt;
 * steer is queued into the session) → streaming (agent loop started; steer
 * allowed while the session streams) → finishing (run() epilogue: delivery
 * flush, ledger) → idle (endTurn).
 */
export type TurnPhase = "idle" | "dispatching" | "preparing" | "streaming" | "finishing";

export interface TurnStatus {
	/** Monotonic identity within a runner; a watchdog never follows a later turn. */
	generation?: number;
	phase: TurnPhase;
	stopRequested: boolean;
	/** The message text this turn is processing (set by beginTurn). */
	taskText?: string;
}

export interface HumanSteerOptions {
	/** Transport correlation reference (e.g. Web API successor response id). */
	ref?: string;
	/** Called on non-cancelled turn end if this human steer was never consumed by the SDK loop. */
	onUnapplied?: () => void;
}

export interface QueuedHumanSteerEntry {
	message: object;
	ref?: string;
	onUnapplied?: () => void;
}
export interface TaskSteerScope {
	seq: number;
	/** Synchronous final validation after preparation, immediately before SDK submission. */
	isCurrent(): boolean;
}

export interface AgentRunner {
	/** In-process identity used to correlate task submissions with provider requests. */
	readonly generation?: string;
	/** The (desk, channel) pairing this runner serves; fixed for the runner's lifetime. */
	readonly conversation: DeskConversation;
	/** Run one turn for `turn`, writing its progress and answer to `ctx`. */
	run(
		turn: TurnInfo,
		ctx: ChannelContext,
		store: ChannelStore,
		taskContract?: TaskBrief["contract"],
	): Promise<{
		stopReason: string;
		errorMessage?: string;
		usage?: UsageTotals;
		/** False when any model used by the turn omitted pricing metadata. */
		costKnown?: boolean;
		durationMs?: number;
		silent?: boolean;
		/** The text of the turn's last assistant message that had any (a task step's note). */
		finalText?: string;
		/** Tools the turn completed successfully, in call order (a task step's idle evidence). */
		toolsUsed?: string[];
		/** The turn's own model cost: assistant usage only, sub-agents are accounted when they settle. */
		assistantCost?: { usd: number; estimated: boolean; known?: boolean };
	}>;
	/** The reply to a runner-handled built-in command (`/help`, `/context`, …), failures included. */
	handleBuiltinCommand(command: RunnerBuiltInCommand): Promise<string>;
	/** True if `text` is a slash command the runtime or session layer can handle. */
	isKnownSlashCommand(text: string): boolean;
	queueSteer(
		text: string,
		userName?: string,
		images?: InboundImage[],
		scope?: TaskSteerScope,
		humanSteer?: HumanSteerOptions,
	): Promise<void> | Promise<"queued" | "stale">;
	/** Only the task lane calls this after submissions have drained and before another step. */
	clearTaskStepQueue?(seq: number): void;
	/**
	 * Inject a coalesced background completion wake directly into the currently streaming turn.
	 * Returns false if the turn is no longer in a safe streaming window so the caller falls back
	 * to queueing a normal turn.
	 */
	injectWake?(text: string, items: readonly WakeInjectionItem[]): Promise<boolean>;
	/**
	 * Drain injected wake consumption tracking after a turn completes, purging unconsumed internal
	 * wakes from the SDK steering queue without dropping unapplied human steers.
	 */
	takeInjectedWakeSettlement?(): {
		consumed: WakeInjectionItem[];
		unconsumed: WakeInjectionItem[];
		unappliedHumanSteers?: Array<() => void>;
	};
	/**
	 * Drain `job op=output` pickup receipts after a turn completes, partitioned into those whose
	 * non-error toolResult actually entered SDK session history vs those that must be released.
	 */
	takeJobPickupSettlement?(): { confirmed: ToolPickupReceipt[]; unconfirmed: ToolPickupReceipt[] };
	/** True when this task step already confirmed an inline `job op=output` pickup for `jobId`. */
	hasConfirmedTaskJobPickup?(jobId: string): boolean;
	flushMemoryForShutdown(): Promise<void>;
	getMemoryMaintenanceContext(): Promise<MemoryMaintenanceRuntimeContext>;
	/** `undefined` while the SDK session is still being built. */
	getStatusSnapshot(): RunnerStatusSnapshot | undefined;
	/** `/context`: prompt/tool-schema accounting for the live session. */
	renderContextReport(args?: string): Promise<string>;
	/** Structured context report for Web Console. */
	getContextSnapshot?(): Promise<RunnerContextSnapshot>;
	/** Switch active model / thinking level (and optionally persist global default) while idle. */
	updateRuntimeSettings?(patch: RunnerRuntimePatch): Promise<void>;
	/** Trigger manual compaction while idle. */
	compactNow?(instructions?: string): Promise<RunnerCompactResult>;
	/** Reload skills, tools, MCP, models, and config while idle. */
	reloadNow?(): Promise<{ warnings: string[] }>;
	/** `/subagents list`'s role-directory health tail: whatever this runner has
	 *  already discovered, without forcing a rescan. */
	getSubAgentDiscoverySnapshot(): SubAgentDiscoveryResult;
	abort(): Promise<void>;
	/** True when the SDK is currently summarizing context. */
	isCompacting(): boolean;
	/** Cancel context summarization synchronously; returns whether one was active. */
	interruptCompaction(): boolean;
	/** What the running turn is doing right now: the tool calls in flight and how many finished. */
	getActivity(): RunnerActivity;
	/**
	 * Whether the session's canonical context (what the model would see now — after compaction too)
	 * contains `needle`; waits for the session to be built. The task lane asks it whether the current contract is already in context
	 * instead of keeping a flag of its own.
	 */
	contextIncludes(needle: string): Promise<boolean>;
	/** Permanently retire this runner generation after an out-of-band `/new`. */
	retireForNewSession(): void;
	/** Fence an unresponsive generation without changing the active session reference. */
	retireForRecovery(): void;
	/**
	 * Synchronously reserve the turn for a message. Transports MUST call this in
	 * the same tick they dequeue the message, before any await, so a concurrent
	 * arrival never observes a stale idle state.
	 */
	beginTurn(taskText: string): void;
	/** Release the turn (idempotent). Transports call this after all per-message work. */
	endTurn(): void;
	/**
	 * Release a turn whose owner is wedged (a stalled epilogue: delivery drain,
	 * resource reload, memory flush) so the channel stops reporting busy. The
	 * wedged turn keeps running to completion; its later `endTurn` is ignored.
	 * Returns false when the runner was already idle. `/stop`'s last resort — a
	 * normal stop goes through `requestStop` + `abort`.
	 */
	forceEndTurn(reason: string): boolean;
	/** True from beginTurn until endTurn. */
	isBusy(): boolean;
	/** Mark the current turn as user-stopped (no-op when idle). */
	requestStop(): void;
	getTurnStatus(): TurnStatus;
	/**
	 * Release this runner's resources: flush pending memory, unsubscribe from session events, and
	 * dispose the underlying SDK session. A no-op (memory still flushed) while `isBusy()` — disposing
	 * the SDK session aborts in-flight work, so a caller must never call this on a busy runner and
	 * expect the turn to survive. The owning cache (daemon runtime map, TUI's single runner) must
	 * drop its own reference after calling this; a disposed runner is not reusable.
	 */
	dispose(): Promise<void>;
}

export interface RunnerActivity {
	pendingTools: PendingTool[];
	toolsDone: number;
}

export type FinalOutcome = { kind: "none" } | { kind: "silent" } | { kind: "final"; text: string };

export interface PendingTool {
	toolName: string;
	args: unknown;
	startTime: number;
}

export interface RunQueue {
	enqueue(fn: () => Promise<void>, errorContext: string): void;
}

export interface RunLogContext {
	channelId: string;
	userName?: string;
}

export interface RunState {
	ctx: TurnOutput | null;
	logCtx: RunLogContext | null;
	store: ChannelStore | null;
	queue: RunQueue | null;
	pendingTools: Map<string, PendingTool>;
	totalUsage: UsageTotals;
	/** Main-loop assistant usage only (excludes sub-agents). Feeds the turn ledger entry. */
	assistantUsage: UsageTotals;
	/** True only while every observed assistant/sub-agent usage source has known model pricing. */
	costKnown: boolean;
	usageSources: number;
	/** Assistant-only pricing, so an unknown delegation is not charged to the task twice. */
	assistantCostKnown: boolean;
	assistantUsageSources: number;
	stopReason: string;
	errorMessage: string | undefined;
	lastCompactionError: string | undefined;
	finalOutcome: FinalOutcome;
	/** User-side messages the SDK has started in this turn: the prompt is the first; any later one was injected. */
	userMessagesStarted: number;
	/** An `answer` event was emitted this turn (the transport owns whether it reached the user). */
	answerEmitted: boolean;
	/**
	 * Names of the tools this turn actually completed, in call order. The task lane writes them
	 * into its `step_end` record so idle-step detection relies on observed tool execution.
	 */
	toolsUsed: string[];
	/** The text of the latest assistant message that had any, tool-calling messages included. */
	lastAssistantText: string;
	/** Buffered leading text of the current assistant message until we know it does not start with `[SILENT]`. */
	streamingTextBuffer: string;
	streamingTextFlushed: boolean;
	/** Durable wake items injected mid-turn via `injectWake` (settled independently in `finishTurn`). */
	injectedWakeItems: WakeInjectionItem[];
	/** Subset of injected wake dispatch ids actually observed at SDK `message_start`. */
	consumedWakeDispatchIds: Set<string>;
	/** Human steer message objects queued into the SDK steering queue during this turn (FIFO order). */
	queuedHumanSteers: QueuedHumanSteerEntry[];
	/** Human steer message objects actually observed at SDK `message_start`. */
	consumedHumanSteerMessages: Set<object>;
	/** Job output pickup receipts registered by `job op=output` during this turn. */
	pendingJobPickups: ToolPickupReceipt[];
	/** `toolCallId`s whose non-error `toolResult` message was observed at SDK `message_end`. */
	confirmedToolResultIds: Set<string>;
	/** Task job ids whose terminal `job op=output` toolResult was confirmed in this step. */
	confirmedTaskJobPickupIds: Set<string>;
}

export function createEmptyRunState(): RunState {
	return {
		ctx: null,
		logCtx: null,
		store: null,
		queue: null,
		pendingTools: new Map(),
		totalUsage: createEmptyUsageTotals(),
		assistantUsage: createEmptyUsageTotals(),
		costKnown: true,
		usageSources: 0,
		assistantCostKnown: true,
		assistantUsageSources: 0,
		stopReason: "stop",
		errorMessage: undefined,
		lastCompactionError: undefined,
		finalOutcome: { kind: "none" },
		userMessagesStarted: 0,
		toolsUsed: [],
		lastAssistantText: "",
		streamingTextBuffer: "",
		streamingTextFlushed: false,
		answerEmitted: false,
		injectedWakeItems: [],
		consumedWakeDispatchIds: new Set(),
		queuedHumanSteers: [],
		consumedHumanSteerMessages: new Set(),
		pendingJobPickups: [],
		confirmedToolResultIds: new Set(),
		confirmedTaskJobPickupIds: new Set(),
	};
}

export interface AssistantUsage {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	total?: number;
	totalTokens?: number;
	cost: {
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
		total: number;
		totalFromProvider?: boolean;
	};
}

export type AssistantContentPart =
	| { type: "thinking"; thinking: string }
	| { type: "text"; text: string }
	| { type: "toolCall" }
	| { type: string; [key: string]: unknown };

export interface AssistantEventMessage {
	role: "assistant";
	content: AssistantContentPart[];
	provider?: string;
	model?: string;
	stopReason?: string;
	errorMessage?: string;
	usage?: AssistantUsage;
	diagnostics?: unknown[];
}

export interface AssistantUsageMessage {
	role: "assistant";
	stopReason?: string;
	usage: AssistantUsage;
	responseModel?: string;
}

export type SessionEvent =
	| { type: "tool_execution_start"; toolCallId: string; toolName: string; args: unknown }
	| { type: "tool_execution_update"; toolCallId: string; toolName: string; args: unknown; partialResult: unknown }
	| { type: "tool_execution_end"; toolCallId: string; toolName: string; result: unknown; isError: boolean }
	| { type: "message_start"; message: unknown }
	| { type: "message_update"; message: unknown; assistantMessageEvent: { type: string; delta?: string } }
	| { type: "message_end"; message: unknown }
	| { type: "turn_end"; message: unknown; toolResults: unknown[] }
	| { type: "compaction_start"; reason: "manual" | "threshold" | "overflow" }
	| {
			type: "compaction_end";
			reason?: "manual" | "threshold" | "overflow";
			result?: { tokensBefore: number };
			aborted?: boolean;
			errorMessage?: string;
			willRetry?: boolean;
	  }
	| { type: "auto_retry_start"; attempt: number; maxAttempts: number; delayMs?: number; errorMessage: string };

export type ToolExecutionStartEvent = Extract<SessionEvent, { type: "tool_execution_start" }>;
export type ToolExecutionUpdateEvent = Extract<SessionEvent, { type: "tool_execution_update" }>;
export type ToolExecutionEndEvent = Extract<SessionEvent, { type: "tool_execution_end" }>;
export type MessageStartEvent = Extract<SessionEvent, { type: "message_start" }>;
export type MessageUpdateEvent = Extract<SessionEvent, { type: "message_update" }>;
export type MessageEndEvent = Extract<SessionEvent, { type: "message_end" }>;
export type TurnEndEvent = Extract<SessionEvent, { type: "turn_end" }>;
export type AutoCompactionStartEvent = Extract<SessionEvent, { type: "compaction_start" }>;
export type AutoCompactionEndEvent = Extract<SessionEvent, { type: "compaction_end" }>;
export type AutoRetryStartEvent = Extract<SessionEvent, { type: "auto_retry_start" }>;

export const MAX_USER_MESSAGE_CHARS = 12_000;

/**
 * What a runner serves, fixed when it is built: the channel's chat, one Web API
 * request, or one task. The profile decides the session it opens, whether memory is maintained, the
 * tool set and whether the turn gets a task agenda — nothing switches at run time.
 */
export type RunnerProfile =
	| { kind: "chat" }
	/** Request-owned in-memory session: no persistent transcript or automatic memory maintenance. */
	| { kind: "request" }
	/**
	 * One task's own session (`tasks/.sessions/<id>.jsonl`): read-only memory bootstrap, no boundary
	 * reflection, the task-session tool set. Its `channelId` is the task's report channel.
	 */
	| { kind: "task"; sessionPath: string; session: TaskSessionContext };

export interface RunnerFactoryPaths {
	fileStore?: FileStore;
	/** Shared host executor. The runtime owns it so one process does not grow a second, unobserved one. */
	executor?: Executor;
	profile?: RunnerProfile;
	/** Chat only: resolves the task lane's control port (the lane is built after the runners' factory). */
	getTaskControl?: () => TaskControl | undefined;
	jobManager: DeskJobManager;
	runManager: SubAgentRunManager;
	appHomeDir: string;
	/** The shared workspace (`SOUL.md`, `skills/`, `sub-agents/` …); never derived from the desk directory. */
	workspaceDir: string;
	authConfigPath: string;
	modelsConfigPath: string;
	/**
	 * The single app-level settings manager (from `prepareAppServices`), shared across every
	 * channel's runner rather than each constructing its own. Keeps `drainErrors()`/diagnostics
	 * ordering and `reload()`'s file-stamp guard meaningful instead of racing N independent copies.
	 */
	settingsManager: PipiclawSettingsManager;
	/** Optional, side-effect-free observer used by the behavior-eval harness. */
	onSessionEvent?: (event: unknown, channelId: string) => void;
	/**
	 * How the channel's transport delivers a file attachment.
	 * Present enables the `send_media` tool; absent, the tool is not built.
	 */
	sendMedia?: SendMedia;
	/**
	 * Optional inline secret entry port (Web Console main chat only).
	 * Present enables the `request_private_input` tool; absent, it is not built.
	 */
	privateInput?: PrivateInputPort;
	/**
	 * Cross-transport proactive group messaging port.
	 * Present enables `send_group_message`; absent, the tool is not built.
	 */
	groupMessenger?: GroupMessenger;
	/** How the channel is named to the user (群「名」/ 私聊「名」), for the per-turn context; absent when it has no name. */
	describeChannel?: (channelId: string) => string | undefined;
	/** A conversation directory's channel name, for labelling `session_search` hits. */
	describeConversation?: (conversation: string) => string | undefined;
	/** Daemon-wide MCP connection pool; enables `mcp_discover` and `mcp_call` when servers are configured. */
	mcpManager?: McpManagerPort;
	/** Read-only inbound trigger endpoint reachability forwarded to `event_manage`. */
	triggerEndpoints?: TriggerEndpointInfo;
}

/**
 * The collaborators a runner uses but does not build. Composing them here rather than inside
 * `ChannelRunner`'s constructor keeps the "which implementation" decision at the one place that
 * already owns wiring, and is what makes `Executor`/`FileStore` real ports (a remote executor is
 * a different value passed in, not a different branch inside the runner).
 */
export interface RunnerDeps {
	executor: Executor;
	fileStore: FileStore;
	/**
	 * Called per use, not resolved once: the runner re-reads security policy on every tool rebuild
	 * so an edited `security.json` takes effect without restarting the daemon.
	 */
	loadSecurityConfig: () => LoadedSecurityConfig;
}
