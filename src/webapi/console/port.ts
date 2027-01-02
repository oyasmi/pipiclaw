/**
 * Narrow L11 port for Web Console operations that reach into daemon runtime state.
 *
 * Defined in `src/webapi/console/` so L11 never imports L12 `src/runtime/`; implemented by
 * `src/runtime/console-port.ts` and injected at daemon bootstrap.
 */
import type { RunnerContextSnapshot, TurnPhase } from "../../agent/types.js";
import type { ContextRef } from "../../channel/channel-context.js";
import type { BindOutcome } from "../../desk/commands.js";
import type { ArchiveDeskOutcome, CreateDeskOutcome, DeskCwdOutcome, UnarchiveDeskOutcome } from "../../desk/types.js";
import type { SecurityConfig } from "../../security/types.js";
import type { WebConsoleReviewPort } from "./review-port.js";
import type { ConsoleReloadAllResult, ConsoleSettingsPort, SettingsInstanceSnapshot } from "./settings-types.js";
import type {
	ConsoleContextReport as ConsoleContextReportWire,
	ConsoleContextSection,
	ConsoleDeskSummary,
	ConsoleGlobalEvent as ConsoleGlobalEventWire,
	ConsoleModelOption,
	ConsoleModelsCatalog,
	ConsoleRuntimeSnapshot,
	ConsoleUsageReport,
	ConsoleUsageWindowReport,
} from "./wire-types.js";
import type { ConsoleImmediateCommandResult } from "./workbench-types.js";

export type {
	ConsoleContextSection,
	ConsoleDeskSummary,
	ConsoleModelOption,
	ConsoleModelsCatalog,
	ConsoleRuntimeSnapshot,
	ConsoleUsageReport,
	ConsoleUsageWindowReport,
};

export type ConsoleContextReport = RunnerContextSnapshot & ConsoleContextReportWire;

export type ConsoleGlobalEvent =
	| { type: "conversation.updated"; conversationId: string; desk?: string; owner?: string; reason: string }
	| Exclude<ConsoleGlobalEventWire, { type: "conversation.updated" }>;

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
	forkChannelSession?(input: {
		targetChannelId: string;
		desk: string;
		contextRef: ContextRef;
		allowedDesks?: readonly string[];
	}): Promise<{ sessionId: string; sessionFile: string; leafId: string; entryIds: ReadonlySet<string> }>;
	rewindChannelSession?(input: {
		channelId: string;
		targetContextRef?: ContextRef;
		requireMatchingActiveFile?: boolean;
		allowedDesks?: readonly string[];
	}): Promise<{ sessionId: string; sessionFile?: string; leafId?: string; entryIds?: ReadonlySet<string> }>;
	compactSession(
		channelId: string,
		instructions?: string,
		allowedDesks?: readonly string[],
	): Promise<{ summary?: string; tokensBefore?: number; estimatedTokensAfter?: number }>;
	reloadSession(channelId: string, allowedDesks?: readonly string[]): Promise<{ warnings: string[] }>;
	reloadAllSessions?(): Promise<ConsoleReloadAllResult>;
	executeImmediateCommand?(
		channelId: string,
		text: string,
		allowedDesks?: readonly string[],
	): Promise<ConsoleImmediateCommandResult>;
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
	isAutoTitleEnabled?(): boolean;
	generateConversationTitle?(input: {
		channelId: string;
		desk: string;
		userText: string;
		assistantText: string;
	}): Promise<string | undefined>;
	subscribeConsoleEvents(listener: (event: ConsoleGlobalEvent) => void): () => void;
}
