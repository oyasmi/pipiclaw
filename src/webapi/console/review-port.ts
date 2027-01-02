/**
 * Narrow L11 port for orchestration, managed worktree review, and desk-assets projections.
 *
 * Kept separate from `port.ts` so the core workbench contract stays small and L11 routes
 * never import L12 `src/runtime/`. Implemented by `src/runtime/console-review-port.ts`.
 */
import type { WakeEvent } from "../../channel/channel-event.js";
import type { EventHistoryRecord } from "../../events/types.js";
import type { JobStatus } from "../../jobs/record.js";
import type { McpServerStatus } from "../../mcp/types.js";
import type { MemoryType } from "../../memory/store.js";
import type { SkillDiagnostic } from "../../skills/types.js";
import type { RunStatus } from "../../subagents/run-record.js";
import type { TaskItem } from "../../tasks/contract.js";
import type { TaskCancelOutcome, TaskControlOutcome, TaskMessageOutcome } from "../../tasks/control.js";
import type { TaskBudget, TaskFrontmatter, TaskMode } from "../../tasks/frontmatter.js";
import type { TaskLogRecord } from "../../tasks/loop-log.js";
import type { OptimizeLedgerRecord } from "../../tasks/optimize-ledger.js";
import type {
	ConsoleDiffResult,
	ConsoleEventHistoryResultWire,
	ConsoleEventItem,
	ConsoleEventListResult,
	ConsoleEventTriggerInfo,
	ConsoleJobSummary,
	ConsoleJournalDayResult,
	ConsoleJournalListResult,
	ConsoleMcpResult as ConsoleMcpResultWire,
	ConsoleMemoryDetail,
	ConsoleMemoryEntrySummary,
	ConsoleMemoryListResult,
	ConsoleMemoryOverview,
	ConsoleOutputSlice,
	ConsoleRunArtifact,
	ConsoleRunDetail,
	ConsoleRunSummary,
	ConsoleRunTextPreview,
	ConsoleRunUsage,
	ConsoleSkillDetail,
	ConsoleSkillItem,
	ConsoleSkillsResult as ConsoleSkillsResultWire,
	ConsoleTaskAttention,
	ConsoleTaskDetailWire,
	ConsoleTaskListResult,
	ConsoleTaskLogPageWire,
	ConsoleTaskOptimizeSummary,
	ConsoleTaskSummary,
	ConsoleTaskVerdictRef,
	ConsoleTaskWorktreeRef,
} from "./wire-types.js";
import type {
	ConsoleDeskSearchResult,
	ConsoleEventTriggerResult,
	ConsoleMemorySaveInput,
	ConsoleMemorySaveResult,
	ConsoleSubAgentRolesResult,
} from "./workbench-types.js";

export type {
	ConsoleEventItem,
	ConsoleEventListResult,
	ConsoleEventTriggerInfo,
	ConsoleJobSummary,
	ConsoleJournalDayResult,
	ConsoleJournalListResult,
	ConsoleMemoryDetail,
	ConsoleMemoryEntrySummary,
	ConsoleMemoryListResult,
	ConsoleMemoryOverview,
	ConsoleOutputSlice,
	ConsoleRunArtifact,
	ConsoleRunDetail,
	ConsoleRunSummary,
	ConsoleRunTextPreview,
	ConsoleRunUsage,
	ConsoleSkillDetail,
	ConsoleSkillItem,
	ConsoleTaskAttention,
	ConsoleTaskListResult,
	ConsoleTaskOptimizeSummary,
	ConsoleTaskSummary,
	ConsoleTaskVerdictRef,
	ConsoleTaskWorktreeRef,
};

export interface ConsoleTaskDetail extends Omit<ConsoleTaskDetailWire, "fields" | "items" | "optimizeLedger"> {
	fields: TaskFrontmatter;
	items: TaskItem[];
	optimizeLedger?: OptimizeLedgerRecord[];
}

export interface ConsoleTaskLogEntry {
	index: number;
	record: TaskLogRecord;
}

export interface ConsoleTaskLogPage extends Omit<ConsoleTaskLogPageWire, "entries"> {
	entries: ConsoleTaskLogEntry[];
}

export interface ConsoleEventHistoryResult extends Omit<ConsoleEventHistoryResultWire, "records"> {
	records: EventHistoryRecord[];
}

export interface ConsoleSkillsResult extends Omit<ConsoleSkillsResultWire, "diagnostics"> {
	diagnostics: SkillDiagnostic[];
}

export interface ConsoleMcpResult extends Omit<ConsoleMcpResultWire, "servers"> {
	servers: McpServerStatus[];
}

export type ConsoleSteerRunResult =
	| { kind: "accepted"; runId: string }
	| { kind: "not_found" }
	| { kind: "not_supported"; reason: string };

export interface WebConsoleReviewPort {
	// Tasks
	listTasks(
		desk: string,
		query: { status?: "active" | "archived" | "all"; mode?: TaskMode; limit?: number; offset?: number },
	): Promise<ConsoleTaskListResult>;
	getTaskDetail(desk: string, id: string): Promise<ConsoleTaskDetail | undefined>;
	getTaskLog(
		desk: string,
		id: string,
		query: { beforeSeq?: number; limit?: number; kinds?: readonly TaskLogRecord["kind"][] },
	): Promise<ConsoleTaskLogPage | undefined>;
	getTaskDiff(
		desk: string,
		id: string,
		query: { source?: string; rev?: string; file?: string; context?: number },
	): Promise<ConsoleDiffResult | undefined>;
	messageTask(
		desk: string,
		id: string,
		input: { from: string; channel?: string; text: string },
	): Promise<TaskMessageOutcome>;
	pauseTask(desk: string, id: string, reason: string): Promise<TaskControlOutcome>;
	resumeTask(desk: string, id: string, grants: Partial<TaskBudget>): Promise<TaskControlOutcome>;
	adoptTask(desk: string, id: string, channelId: string): Promise<TaskControlOutcome>;
	cancelTask(desk: string, id: string, note: string, channelId?: string): Promise<TaskCancelOutcome>;

	// SubAgents & Jobs
	listRuns(desk: string, query: { status?: RunStatus; taskId?: string; limit?: number }): Promise<ConsoleRunSummary[]>;
	getRunDetail(desk: string, runId: string): Promise<ConsoleRunDetail | undefined>;
	readRunOutput(
		desk: string,
		runId: string,
		query: { stream: "output" | "stderr"; offset?: number; maxBytes?: number },
	): Promise<ConsoleOutputSlice | undefined>;
	steerRun(desk: string, runId: string, text: string): Promise<ConsoleSteerRunResult>;
	cancelRun(desk: string, runId: string): Promise<{ kind: "ok"; status: RunStatus } | { kind: "not_found" }>;
	listJobs(desk: string, query: { status?: JobStatus; taskId?: string }): Promise<ConsoleJobSummary[]>;
	/** Strictly read-only: NEVER touches `modelCursor` or completion wake pickup. */
	readJobOutput(
		desk: string,
		jobId: string,
		query: { offset?: number; maxBytes?: number },
	): Promise<ConsoleOutputSlice | undefined>;
	cancelJob(desk: string, jobId: string): Promise<{ kind: "ok"; status: JobStatus } | { kind: "not_found" }>;

	// Desk Assets & Global Capabilities
	searchDesk?(desk: string, query: { query: string; limit?: number }): Promise<ConsoleDeskSearchResult>;
	listMemory(desk: string, query: { type?: MemoryType; q?: string }): Promise<ConsoleMemoryListResult>;
	getMemoryEntry(desk: string, name: string): Promise<ConsoleMemoryDetail | undefined>;
	saveMemoryEntry?(
		desk: string,
		name: string,
		input: ConsoleMemorySaveInput,
		actor: string,
	): Promise<ConsoleMemorySaveResult>;
	retryMemoryBoundary?(desk: string): Promise<{ requeued: number }>;
	forgetMemoryEntry(desk: string, name: string, actor: string): Promise<{ kind: "deleted" } | { kind: "not_found" }>;
	listJournal(desk: string): Promise<ConsoleJournalListResult>;
	getJournalDay(desk: string, date: string): Promise<ConsoleJournalDayResult | undefined>;
	listEvents(desk: string, originBaseUrl?: string): Promise<ConsoleEventListResult>;
	getEventHistory(desk: string, query: { name?: string; limit?: number }): Promise<ConsoleEventHistoryResult>;
	triggerEvent?(
		desk: string,
		name: string,
		options?: { enqueueWake?: (event: WakeEvent) => boolean },
	): Promise<ConsoleEventTriggerResult | { kind: "not_found" }>;
	deleteEvent(desk: string, name: string): Promise<{ kind: "deleted"; name: string } | { kind: "not_found" }>;
	listSkills(): Promise<ConsoleSkillsResult>;
	getSkillDetail(name: string): Promise<ConsoleSkillDetail | undefined>;
	listSubAgentRoles?(): Promise<ConsoleSubAgentRolesResult>;
	getMcpStatus(): ConsoleMcpResult;
	reloadMcp(): Promise<ConsoleMcpResult>;
}
