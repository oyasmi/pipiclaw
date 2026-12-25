/**
 * Shared vocabulary and shapes for delegation: role configs, the options the composition root
 * hands in, the per-run context, the worker surface, and the details payload every dispatch
 * returns. Leaf module within `subagents/` so `discovery`, `resolve`, `dispatch`, `task-envelope`,
 * `internal`, and `external` can all import it without forming a cycle.
 */
import type { AgentEvent, AgentMessage, AgentState, AgentTool } from "@earendil-works/pi-agent-core";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { PipiclawWebToolsConfig } from "../config/tools.js";
import type { Executor } from "../executor.js";
import type { FileStore } from "../file-store.js";
import type { ModelRequests } from "../models/requests.js";
import type { SecurityConfig, SecurityRuntimeContext } from "../security/types.js";
import type { SubAgentToolName } from "../tools/contract/names.js";
import type { UsageTotals } from "../usage/totals.js";
import type { ManagedWorktreeSummary, RunHarness, SubAgentThinkingLevel } from "./run-record.js";
import type { SubAgentRunManager } from "./runs.js";

export const DEFAULT_SUB_AGENT_TOOLS = ["read", "grep", "glob"] as const;
export const DEFAULT_MAX_TURNS = 32;
export const DEFAULT_MAX_TOOL_CALLS = 96;
export const DEFAULT_MAX_WALL_TIME_SEC = 600;
export const DEFAULT_BASH_TIMEOUT_SEC = 120;
/** External runs have no turn/tool-call budget; wall time is their only lever. */
export const DEFAULT_EXTERNAL_MAX_WALL_TIME_SEC = 3600;
export const ALLOWED_CONTEXT_MODES = ["isolated", "contextual"] as const;
export const ALLOWED_MEMORY_MODES = ["none", "index"] as const;
export const ALLOWED_RUNTIMES = ["internal", "external"] as const;
export const ALLOWED_WORKLOADS = ["light", "heavy"] as const;
export const ALLOWED_MUTATES = ["read", "write"] as const;

/** Internal work/verify default, aligned with the main agent's DEFAULT_MAIN_THINKING_LEVEL
 *  (channel-runner.ts). External work leaves thinkingLevel unset instead (see `resolve.ts`):
 *  pipiclaw has no standing to pick a reasoning effort for another CLI's own configuration. */
export const DEFAULT_THINKING_LEVEL: SubAgentThinkingLevel = "medium";

export type SubAgentContextMode = (typeof ALLOWED_CONTEXT_MODES)[number];
export type SubAgentMemoryMode = (typeof ALLOWED_MEMORY_MODES)[number];
export type SubAgentRoleRuntime = (typeof ALLOWED_RUNTIMES)[number];
export type SubAgentWorkload = (typeof ALLOWED_WORKLOADS)[number];
export type SubAgentMutates = (typeof ALLOWED_MUTATES)[number];

interface SubAgentConfigFields {
	name: string;
	description: string;
	systemPrompt: string;
	tools: SubAgentToolName[];
	model?: Model<Api>;
	modelRef?: string;
	maxTurns: number;
	maxToolCalls: number;
	maxWallTimeSec: number;
	bashTimeoutSec: number;
	contextMode: SubAgentContextMode;
	memory: SubAgentMemoryMode;
	paths: string[];
	/** Unset means "apply the purpose-based default at resolution time". */
	thinkingLevel?: SubAgentThinkingLevel;
	filePath?: string;
	source: "predefined" | "inline";
	/** True for code-shipped built-in default roles (overrideable in `workspace/sub-agents/`). */
	builtin?: boolean;
	/** Defaults to "internal"; existing role files therefore parse unchanged. */
	runtime: SubAgentRoleRuntime;
	/** External only. */
	harness?: RunHarness;
	/** External only: the raw, unvalidated command line. Tokenized by the harness at invocation
	 *  time, never by discovery — discovery only checks that it is non-empty. */
	command?: string;
	/** exec harness only: run `command` through `/bin/sh -lc` instead of argv-direct spawn. */
	shell?: boolean;
	/** External only: env vars appended to (and overriding) the inherited environment. */
	env?: Record<string, string>;
	/** Drives system-prompt directory grouping; defaults by runtime when unset. */
	workload?: SubAgentWorkload;
	/** Required for external (an explicit declaration); optional for internal (inferred from `tools`). */
	mutates?: SubAgentMutates;
	/** External only: the harness's own model string, passed through unresolved — never
	 *  looked up in `models.json`, because pipiclaw cannot validate another CLI's model names. */
	externalModelRef?: string;
	/** Set when the role is otherwise valid but currently cannot be invoked (e.g. missing binary).
	 *  The role is still listed — never silently dropped — and invocation must explain why. */
	unavailable?: string;
}

export interface InternalSubAgentConfig extends SubAgentConfigFields {
	runtime: "internal";
}

export interface ExternalSubAgentConfig extends SubAgentConfigFields {
	runtime: "external";
	harness: RunHarness;
	command: string;
	mutates: SubAgentMutates;
	model?: never;
	modelRef?: never;
}

export type SubAgentConfig = InternalSubAgentConfig | ExternalSubAgentConfig;

export interface ResolvedInternalSubAgentConfig extends InternalSubAgentConfig {
	model: Model<Api>;
	modelRef: string;
}

export type ResolvedSubAgentConfig = ResolvedInternalSubAgentConfig | ExternalSubAgentConfig;

export interface SubAgentDiscoveryResult {
	directory: string;
	agents: SubAgentConfig[];
	warnings: string[];
}

/**
 * Fields every delegation dispatch returns as its tool-result details. `kind` is not among them: `withToolDetails`
 * stamps it from the registration name when the tool set is built (see `tools/contract/details.ts`; `tools/subagent.ts` exports the stamped `SubAgentToolDetails`).
 */
export interface SubAgentToolFields {
	agent: string;
	source: "predefined" | "inline";
	model: string;
	tools: string[];
	turns: number;
	toolCalls: number;
	durationMs: number;
	failed: boolean;
	failureReason?: string;
	usage: UsageTotals;
	runId: string;
	purpose: "work" | "verify";
	taskId?: string;
	verificationVerdict?: "pass" | "fail";
	/** Always populated: the full output is saved to `${artifactDir}/output.md`. */
	artifactDir: string;
	/** True when the reply text was truncated against MAX_SUBAGENT_RESULT_UNITS; the full text is still on disk. */
	resultTruncated: boolean;
	/**
	 * True only for the "still running" placeholder returned once the sync grace window elapses
	 *. The run keeps executing; its eventual result arrives as a completion wake,
	 * not as another tool result.
	 */
	dispatched?: boolean;
	/** Structured worktree details when `worktree: true` was requested. */
	worktree?: ManagedWorktreeSummary;
}

/** Paths and task scope prepared for a new delegation. */
export interface SubAgentRunContext {
	runId: string;
	purpose: "work" | "verify";
	taskId?: string;
	taskDigest?: string;
	item?: string;
	workingDirectory: string;
	artifactDir: string;
	managedWorktree?: {
		path: string;
		baseDir: string;
		branch: string | null;
		baseHead: string;
	};
}

/** Read-only snapshot of the parent chat session captured for `fork: true` internal sub-agents. */
export interface ParentForkSnapshot {
	/** SDK-generated session-level system message content (stripped on role-isolated forks). */
	readonly sessionSystemPrompt: string;
	/** Request-time final system prompt (may include runtime boundary footer beyond the session shell). */
	readonly finalSystemPrompt?: string;
	readonly tools: readonly AgentTool<any>[];
	readonly messages: readonly AgentMessage[];
	readonly model: Model<Api>;
	readonly thinkingLevel: SubAgentThinkingLevel;
}

/** The delegation parameters both invocation surfaces share (`task` plus routing). */
export interface DelegationParams {
	task: string;
	workingDirectory?: string;
	worktree?: boolean;
	purpose?: "work" | "verify";
	item?: string;
	/** Internal roles only: inherit completed parent chat turns while preserving this role's prompt and tools. */
	fork?: boolean;
}

export interface SubAgentWorker {
	state: {
		messages: AgentMessage[];
		tools: AgentTool<any>[];
		model?: Model<Api>;
		thinkingLevel?: AgentState["thinkingLevel"];
		isStreaming?: boolean;
	};
	subscribe(listener: (event: AgentEvent) => void): () => void;
	abort(): void;
	prompt(input: string): Promise<void>;
	/** Inject mid-run steering guidance into a running internal worker. */
	steer?(message: AgentMessage): void;
	/** True while the SDK agent still holds queued steering/follow-up messages. */
	hasQueuedMessages?(): boolean;
	/** Resume from the current transcript (last message a user or tool result). Without it a
	 *  provider error cannot be retried in place, so the run fails as before. */
	continue?(): Promise<void>;
	waitForIdle(): Promise<void>;
}

/**
 * Everything the tool registry needs to build one sub-agent's tool set. Declared here, not
 * imported, so `subagents/` never depends on `tools/`: the composition root injects
 * `buildWorkerTools`. Structurally a subset of `ToolBuildContext`.
 */
export interface WorkerToolRequest {
	executor: Executor;
	fileStore: FileStore;
	securityConfig: SecurityConfig;
	securityContext: SecurityRuntimeContext;
	channelId: string;
	deskDir: string;
	workspaceDir: string;
	webConfig?: PipiclawWebToolsConfig;
	bashDefaultTimeoutSeconds: number;
	leaseOwnerRunId?: string;
}

/** Builds a sub-agent's scoped tool set from the shared registry; injected by `tools/index.ts`. */
export type BuildWorkerTools = (request: WorkerToolRequest) => AgentTool<any>[];

export interface SubAgentToolOptions {
	/** Builds a sub-agent's scoped tool set from the shared registry; injected by `tools/index.ts`. */
	buildWorkerTools: BuildWorkerTools;
	executor: Executor;
	fileStore: FileStore;
	/** Default working directory for a run: the parent's cwd. Defaults to process.cwd(). */
	workingDirectory?: string;
	getCurrentModel: () => Model<Api>;
	getAvailableModels: () => Model<Api>[];
	modelRequests: ModelRequests;
	workspaceDir: string;
	appHomeDir?: string;
	deskDir: string;
	getSubAgentDiscovery?: () => SubAgentDiscoveryResult;
	/** `settings.subagentModel`; null/undefined means unset. */
	getSubAgentModelReference?: () => string | null;
	securityConfig?: SecurityConfig;
	webConfig?: PipiclawWebToolsConfig;
	runtimeContext: {
		workspaceDir: string;
		/** The desk the delegating turn belongs to, and its directory (tasks, memory). */
		desk: string;
		deskDir: string;
		channelId: string;
	};
	createWorker?: (config: { subAgent: ResolvedInternalSubAgentConfig; tools: AgentTool<any>[] }) => SubAgentWorker;
	/** Test seam for failures while constructing the scoped tool set after durable registration. */
	buildTools?: BuildSubagentTools;
	/** Test-only override for the D6 convergence-turn wall clock; defaults to CONVERGENCE_WALL_CLOCK_MS. */
	convergenceWallClockMs?: number;
	/** Test-only override for the D2 sync grace window; defaults to CHAT_SYNC_GRACE_MS for chat; task dispatch never waits for the worker. */
	syncGraceMs?: number;
	/** Test-only override for the transient-error retry backoff base; defaults to RETRY_BASE_DELAY_MS. */
	retryBaseDelayMs?: number;
	/**
	 * `settings.fallbackModel`, resolved the way the main agent resolves it: `null` when
	 * unset, unresolvable or missing a key. An internal run that still fails after its transient
	 * retries switches to it once, like the main turn does.
	 */
	resolveFallbackModel?: () => Promise<Model<Api> | null>;
	/** Channel manager owned by the application; also a seam for admission failures. */
	getRunManager: (channelId: string) => SubAgentRunManager;
	/** Present only inside a task session: every delegation is bound to this task automatically. */
	boundTaskId?: string;
	/** Chat only: captures a read-only parent session snapshot for `fork: true` internal delegations. */
	captureParentForkSnapshot?: () => ParentForkSnapshot | undefined;
}

/** What a dispatch hands back to the tool wrapper: the text for the model plus the structured details. */
export interface DelegationResult {
	content: Array<{ type: "text"; text: string }>;
	details: SubAgentToolFields;
}

/** Builds the tool set one internal run's worker gets (default: `internal/worker.ts`'s `buildSubagentTools`). */
export type BuildSubagentTools = (
	executor: Executor,
	bashTimeoutSec: number,
	options: SubAgentToolOptions,
	runContext: SubAgentRunContext,
) => AgentTool<any>[];
