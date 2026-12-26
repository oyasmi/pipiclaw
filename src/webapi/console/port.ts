/**
 * Narrow L11 port for Web Console operations that reach into daemon runtime state.
 *
 * Defined in `src/webapi/console/` so L11 never imports L12 `src/runtime/`; implemented by
 * `src/runtime/console-port.ts` and injected at daemon bootstrap.
 */
import type { TurnPhase } from "../../agent/types.js";
import type { BindOutcome } from "../../desk/commands.js";
import type {
	ArchiveDeskOutcome,
	CreateDeskOutcome,
	DeskAvailability,
	DeskCwdOutcome,
	UnarchiveDeskOutcome,
} from "../../desk/types.js";
import type { SecurityConfig } from "../../security/types.js";
import type { UsageSummary } from "../../usage/ledger.js";
import type { WebConsoleReviewPort } from "./review-port.js";
import type { ConsoleSettingsPort, SettingsInstanceSnapshot } from "./settings-types.js";

export interface ConsoleDeskSummary {
	name: string;
	deskDir: string;
	cwd: string;
	customCwd?: string;
	archived: boolean;
	archivedAt?: string;
	availability: DeskAvailability;
	reason?: string;
	boundChannels: number;
	activeTasks: number;
	waitingDecisionTasks: number;
	runningRuns: number;
	runningJobs: number;
}

export interface ConsoleModelOption {
	ref: string;
	provider: string;
	id: string;
	name: string;
	reasoning: boolean;
	vision: boolean;
	contextWindow: number;
	configured: boolean;
}

export interface ConsoleModelsCatalog {
	defaultModel: string | null;
	automaticModel?: string | null;
	defaultThinking: string;
	availableThinkingLevels: string[];
	models: ConsoleModelOption[];
}

export interface ConsoleRuntimeSnapshot {
	channelId: string;
	desk: string;
	deskDir: string;
	cwd: string;
	model: string;
	modelConfigured: boolean;
	thinkingLevel: string;
	availableThinkingLevels: string[];
	contextTokens?: number;
	contextWindow: number;
	fallback?: { primary: string; cooldownUntilMs: number };
	turnPhase: TurnPhase;
	stopRequested: boolean;
	isCompacting: boolean;
	activeRunner: boolean;
	cacheHitRate?: number;
	background: {
		activeTasks: number;
		waitingDecisionTasks: number;
		runningRuns: number;
		runningJobs: number;
	};
}

export interface ConsoleContextSection {
	id: string;
	source: string;
	cacheClass: string;
	injectedUnits: number;
	truncated: boolean;
}

export interface ConsoleContextReport {
	markdown: string;
	totalUnits: number;
	runtimeAuthoredUnits: number;
	estimatedTokens: number;
	toolSchemaUnits: number;
	toolSchemaTargetUnits: number;
	toolCount: number;
	tools: string[];
	skills: Array<{ name: string; description: string }>;
	sections: ConsoleContextSection[];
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

export interface ConsoleUsageWindowReport {
	title: string;
	since: string;
	until: string;
	desk: UsageSummary;
	conversation?: UsageSummary;
	global?: UsageSummary;
}

export interface ConsoleUsageReport {
	mode: "default" | "7d" | "month";
	desk?: string;
	channelId?: string;
	windows: ConsoleUsageWindowReport[];
}

export type ConsoleGlobalEvent =
	| { type: "conversation.updated"; conversationId: string; desk?: string; owner?: string; reason: string }
	| { type: "desk.updated"; desk: string; reason: string }
	| {
			type: "task.updated";
			desk: string;
			taskId: string;
			state?: string;
			waitingKind?: string;
			paused?: boolean;
			archived?: boolean;
			reason: string;
	  }
	| {
			type: "run.updated";
			desk: string;
			runId: string;
			taskId?: string;
			status?: string;
			stalled?: boolean;
			progressStep?: number;
			reason?: string;
	  }
	| { type: "job.updated"; desk: string; jobId: string; taskId?: string; status?: string; reason?: string }
	| { type: "assets.updated"; desk?: string; kind: "memory" | "journal" | "events" | "skills" | "mcp" }
	| { type: "runtime.notice"; desk?: string; level: "info" | "warn" | "error"; message: string };

export interface ConsoleDeskPaths {
	deskDir: string;
	cwd: string;
	workspaceDir: string;
	appHomeDir: string;
}

export interface WebConsolePort {
	readonly settings?: ConsoleSettingsPort;
	readonly review?: WebConsoleReviewPort;
	listDesks(allowedDesks?: readonly string[]): Promise<ConsoleDeskSummary[]>;
	createDesk(name: string, cwd?: string): Promise<CreateDeskOutcome>;
	setDeskCwd(desk: string, cwd: string | null): Promise<DeskCwdOutcome>;
	archiveDesk(desk: string): Promise<ArchiveDeskOutcome>;
	unarchiveDesk(desk: string): Promise<UnarchiveDeskOutcome>;
	resolveChannelDesk(channelId: string): { desk: string; deskDir: string; cwd: string } | undefined;
	bindChannelDesk(channelId: string, desk: string, allowedDesks?: readonly string[]): Promise<BindOutcome>;
	getTurnPhase(channelId: string): TurnPhase;
	getConversationRuntime(channelId: string, allowedDesks?: readonly string[]): Promise<ConsoleRuntimeSnapshot>;
	getConversationContext(channelId: string, allowedDesks?: readonly string[]): Promise<ConsoleContextReport>;
	listAvailableModels(): Promise<ConsoleModelsCatalog>;
	updateConversationRuntime(
		channelId: string,
		patch: { model?: string; thinking?: string; setDefault?: boolean },
		allowedDesks?: readonly string[],
	): Promise<ConsoleRuntimeSnapshot>;
	startNewSession(channelId: string, allowedDesks?: readonly string[]): Promise<{ sessionId: string }>;
	compactSession(
		channelId: string,
		instructions?: string,
		allowedDesks?: readonly string[],
	): Promise<{ summary?: string; tokensBefore?: number; estimatedTokensAfter?: number }>;
	reloadSession(channelId: string, allowedDesks?: readonly string[]): Promise<{ warnings: string[] }>;
	getUsage(query: {
		desk?: string;
		channelId?: string;
		mode: "default" | "7d" | "month";
		includeGlobal?: boolean;
	}): Promise<ConsoleUsageReport>;
	resolveDeskPaths(desk: string): ConsoleDeskPaths | undefined;
	getSecurityConfig(): SecurityConfig;
	getCapabilities(): { dingtalkEnabled: boolean; webEnabled: boolean; version: string };
	getInstanceInfo?(): Omit<SettingsInstanceSnapshot, "mcp"> | undefined;
	subscribeConsoleEvents(listener: (event: ConsoleGlobalEvent) => void): () => void;
}
