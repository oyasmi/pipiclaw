/**
 * Narrow L11 port for orchestration, managed worktree review, and desk-assets projections.
 *
 * Kept separate from `port.ts` so the core workbench contract stays small and L11 routes
 * never import L12 `src/runtime/`. Implemented by `src/runtime/console-review-port.ts`.
 */
import type { EventHistoryRecord, ScheduledEvent } from "../../events/types.js";
import type { JobSnapshot, JobStatus } from "../../jobs/record.js";
import type { McpServerStatus } from "../../mcp/types.js";
import type { MemorySource, MemoryType } from "../../memory/store.js";
import type { SkillDiagnostic, SkillSource } from "../../skills/types.js";
import type {
	ExternalFailureKind,
	ManagedWorktreeSummary,
	RunHarness,
	RunRuntime,
	RunStatus,
} from "../../subagents/run-record.js";
import type { TaskItem, TaskItemStatus } from "../../tasks/contract.js";
import type {
	TaskCancelOutcome,
	TaskControlOutcome,
	TaskLiveStep,
	TaskMessageOutcome,
	TaskPendingWork,
} from "../../tasks/control.js";
import type {
	OptimizeDirection,
	TaskArchiveOutcome,
	TaskBudget,
	TaskFrontmatter,
	TaskMode,
	TaskPaused,
	TaskState,
	TaskUsage,
	TaskWaiting,
} from "../../tasks/frontmatter.js";
import type { TaskLogRecord } from "../../tasks/loop-log.js";
import type { OptimizeLedgerRecord } from "../../tasks/optimize-ledger.js";
import type { ConsoleDiffResult } from "./worktree-diff.js";

export type ConsoleTaskAttention = "ask" | "paused" | "frozen" | "stalled";

export interface ConsoleTaskOptimizeSummary {
	direction: OptimizeDirection;
	baselineScore?: number;
	incumbentScore?: number;
	incumbentRound?: number;
	incumbentSha?: string;
	targetScore?: number;
	targetReached?: boolean;
	trials: { total: number; kept: number; reverted: number; evalErrors: number };
	plateau: number;
	maxPlateau: number;
	pivots: number;
	maxPivots: number;
	pivotPending?: boolean;
}

export interface ConsoleTaskSummary {
	id: string;
	title: string;
	mode: TaskMode;
	archived: boolean;
	readable: boolean;
	state: TaskState | TaskArchiveOutcome;
	waiting?: TaskWaiting;
	paused?: TaskPaused;
	outcome?: TaskArchiveOutcome;
	closedAt?: string;
	frozen: boolean;
	closing: boolean;
	channel?: string;
	channelLabel?: string;
	origin?: string;
	usage: TaskUsage;
	budget: TaskBudget;
	step?: TaskLiveStep;
	pending: TaskPendingWork[];
	items?: {
		total: number;
		done: number;
		blocked: number;
		current?: { id: string; status: TaskItemStatus; text: string };
	};
	latestStall?: { ref: string; silentMinutes: number; ts: string };
	optimize?: ConsoleTaskOptimizeSummary;
	attention: ConsoleTaskAttention | null;
}

export interface ConsoleTaskListResult {
	desk: string;
	active: ConsoleTaskSummary[];
	archived: ConsoleTaskSummary[];
	archivedTotal: number;
	archivedHasMore: boolean;
}

export interface ConsoleTaskWorktreeRef {
	source: string;
	label: string;
	runId?: string;
	agent?: string;
	item?: string;
	purpose?: "work" | "verify";
	repoRoot?: string;
	worktreePath: string;
	branch: string | null;
	baseHead?: string;
	headSha?: string;
	changedFileCount?: number;
	dirty?: boolean;
	cleaned?: boolean;
	exists: boolean;
}

export interface ConsoleTaskVerdictRef {
	ref: string;
	agent?: string;
	item?: string;
	verdict?: "pass" | "fail";
	verdictMissing?: boolean;
	status: string;
	ts: string;
}

export interface ConsoleTaskDetail {
	desk: string;
	summary: ConsoleTaskSummary;
	fields: TaskFrontmatter;
	body: string;
	items: TaskItem[];
	contractRawUrl: string;
	boundRuns: ConsoleRunSummary[];
	boundJobs: ConsoleJobSummary[];
	worktrees: ConsoleTaskWorktreeRef[];
	optimizeLedger?: OptimizeLedgerRecord[];
	verdicts: ConsoleTaskVerdictRef[];
}

export interface ConsoleTaskLogEntry {
	index: number;
	record: TaskLogRecord;
}

export interface ConsoleTaskLogPage {
	desk: string;
	taskId: string;
	archived: boolean;
	total: number;
	hasMore: boolean;
	nextBeforeSeq?: number;
	entries: ConsoleTaskLogEntry[];
}

export interface ConsoleRunSummary {
	runId: string;
	channelId: string;
	runtime: RunRuntime;
	harness?: RunHarness;
	agent: string;
	label: string;
	source: "predefined" | "inline";
	model?: string;
	purpose: "work" | "verify";
	taskId?: string;
	item?: string;
	status: RunStatus;
	startedAt: number;
	finishedAt?: number;
	durationMs: number;
	durationEstimated?: boolean;
	stalled: boolean;
	cpuActive?: boolean;
	canSteer: boolean;
	turns?: number;
	toolCalls?: number;
	usd?: number;
	costKnown: boolean;
	usageKnown: boolean;
	failureKind?: ExternalFailureKind;
	failureReason?: string;
	failurePreExecution?: boolean;
	verificationVerdict?: "pass" | "fail";
	verdictMissing?: boolean;
	executionSummary?: string;
	latestProgressNote?: { seq: number; summary: string; at: number };
	worktree?: ManagedWorktreeSummary;
	resumedFrom?: string;
	outputRawUrl?: string;
}

export interface ConsoleRunArtifact {
	name: string;
	bytes: number;
	rawUrl?: string;
}

export interface ConsoleRunDetail {
	desk: string;
	run: ConsoleRunSummary;
	tools: string[];
	workingDirectory: string;
	artifactDir: string;
	workspaceSummary?: string;
	invocationWarnings?: string[];
	cliVersion?: string;
	parserVersion?: number;
	sessionId?: string;
	resumable?: boolean;
	mutates?: string;
	artifacts: ConsoleRunArtifact[];
}

export interface ConsoleOutputSlice {
	id: string;
	stream: "output" | "stderr" | "job";
	filePath?: string;
	rawUrl?: string;
	text: string;
	offset: number;
	nextOffset: number;
	totalBytes: number;
	truncated: boolean;
	hasMore: boolean;
	fromTail: boolean;
}

export type ConsoleJobSummary = JobSnapshot;

export interface ConsoleMemoryOverview {
	total: number;
	byType: Record<MemoryType, number>;
	probationaryCount: number;
	earliestExpires?: string;
	staleCount: number;
	malformedCount: number;
	lastReflectAt?: string;
	indexUnits: number;
	indexMaxUnits: number;
	indexOverBudget: boolean;
}

export interface ConsoleMemoryEntrySummary {
	name: string;
	type: MemoryType;
	description: string;
	source: MemorySource;
	created: string;
	updated: string;
	confirmed?: string;
	expires?: string;
	malformed: boolean;
	stale: boolean;
	hasBody: boolean;
	rawUrl: string;
}

export interface ConsoleMemoryDetail extends ConsoleMemoryEntrySummary {
	body: string;
}

export interface ConsoleMemoryListResult {
	desk: string;
	overview: ConsoleMemoryOverview;
	entries: ConsoleMemoryEntrySummary[];
}

export interface ConsoleJournalListResult {
	desk: string;
	dates: string[];
	latestDate?: string;
	latestContent?: string;
	latestRawUrl?: string;
}

export interface ConsoleJournalDayResult {
	desk: string;
	date: string;
	content: string;
	rawUrl: string;
}

export interface ConsoleEventTriggerInfo {
	endpointPath: string;
	auth: "webapi" | "hmac-sha256";
	/** Environment variable name only — never the secret value. */
	secretEnv?: string;
	secretConfigured?: boolean;
	signatureHeader?: string;
	dedupeHeader?: string;
	dedupeField?: string;
	dedupeWindowSec: number;
	cooldownSec: number;
	curlSnippet: string;
}

export interface ConsoleEventItem {
	name: string;
	type: ScheduledEvent["type"] | "invalid";
	valid: boolean;
	error?: string;
	hasRecentError: boolean;
	channelId?: string;
	channelLabel?: string;
	channelBound: boolean;
	schedule?: string;
	at?: string;
	nextRunAt?: string;
	payloadKind?: "text" | "task";
	payloadPreview?: string;
	hasPreAction: boolean;
	preActionCommand?: string;
	trigger?: ConsoleEventTriggerInfo;
	rawJson?: string;
}

export interface ConsoleEventListResult {
	desk: string;
	events: ConsoleEventItem[];
}

export interface ConsoleEventHistoryResult {
	desk: string;
	name?: string;
	records: EventHistoryRecord[];
}

export interface ConsoleSkillItem {
	name: string;
	description: string;
	source: SkillSource;
	filePath: string;
	baseDir: string;
	shadowedCount: number;
}

export interface ConsoleSkillsResult {
	skills: ConsoleSkillItem[];
	diagnostics: SkillDiagnostic[];
}

export interface ConsoleSkillDetail {
	skill: ConsoleSkillItem;
	content: string;
}

export interface ConsoleMcpResult {
	servers: McpServerStatus[];
	refreshedAt: string;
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
		input: { from: string; channel: string; text: string },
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
	listMemory(desk: string, query: { type?: MemoryType; q?: string }): Promise<ConsoleMemoryListResult>;
	getMemoryEntry(desk: string, name: string): Promise<ConsoleMemoryDetail | undefined>;
	forgetMemoryEntry(desk: string, name: string, actor: string): Promise<{ kind: "deleted" } | { kind: "not_found" }>;
	listJournal(desk: string): Promise<ConsoleJournalListResult>;
	getJournalDay(desk: string, date: string): Promise<ConsoleJournalDayResult | undefined>;
	listEvents(desk: string, originBaseUrl?: string): Promise<ConsoleEventListResult>;
	getEventHistory(desk: string, query: { name?: string; limit?: number }): Promise<ConsoleEventHistoryResult>;
	deleteEvent(desk: string, name: string): Promise<{ kind: "deleted"; name: string } | { kind: "not_found" }>;
	listSkills(): Promise<ConsoleSkillsResult>;
	getSkillDetail(name: string): Promise<ConsoleSkillDetail | undefined>;
	getMcpStatus(): ConsoleMcpResult;
	reloadMcp(): Promise<ConsoleMcpResult>;
}
