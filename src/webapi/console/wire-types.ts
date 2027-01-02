/**
 * Pure JSON wire DTOs shared by the daemon (`src/webapi/console/*`) and browser (`web/src/lib/*`).
 *
 * Kept strictly free of Node.js and backend runtime imports so browser bundles erase every import
 * at compile time while keeping daemon/frontend contracts in one source of truth.
 */

// === Core Workbench & Runtime ===

export type ConsoleTurnPhase = "idle" | "dispatching" | "preparing" | "streaming" | "finishing";
export type ConsoleDeskAvailability = "available" | "missing" | "invalid";

export interface ConsoleDeskSummary {
	name: string;
	deskDir: string;
	cwd: string;
	customCwd?: string;
	archived: boolean;
	archivedAt?: string;
	availability: ConsoleDeskAvailability;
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
	turnPhase: ConsoleTurnPhase;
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
	queuedResponses?: Array<{ id: string; status: "queued"; createdAt: number; preview: string }>;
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

export interface ConsoleUsageSummary {
	totalCost: number;
	totalTokens: number;
	entryCount: number;
	byKind: Record<string, number>;
	byModel: Record<string, number>;
	byChannel: Record<string, number>;
	byTask: Record<string, number>;
	unknownUsageCount: number;
	unknownCostCount: number;
}

export interface ConsoleUsageWindowReport {
	title: string;
	since: string;
	until: string;
	desk: ConsoleUsageSummary;
	conversation?: ConsoleUsageSummary;
	global?: ConsoleUsageSummary;
}

export interface ConsoleUsageReport {
	mode: "default" | "7d" | "month";
	desk?: string;
	channelId?: string;
	windows: ConsoleUsageWindowReport[];
}

export type ConsoleGlobalEvent =
	| { type: "conversation.updated"; conversationId: string; desk?: string; reason: string }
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

// === Worktree Diff ===

export type DiffFileStatus = "A" | "M" | "D" | "R" | "C" | "?";

export interface ConsoleDiffFileSummary {
	path: string;
	oldPath?: string;
	status: DiffFileStatus;
	additions: number;
	deletions: number;
	binary: boolean;
	untracked?: boolean;
	tooLarge?: boolean;
	sizeBytes?: number;
}

export interface ConsoleDiffHunkLine {
	type: "context" | "add" | "del";
	oldLine?: number;
	newLine?: number;
	content: string;
}

export interface ConsoleDiffHunk {
	header: string;
	oldStart: number;
	oldLines: number;
	newStart: number;
	newLines: number;
	lines: ConsoleDiffHunkLine[];
}

export interface ConsoleDiffFilePatch {
	path: string;
	oldPath?: string;
	status: DiffFileStatus;
	additions: number;
	deletions: number;
	binary: boolean;
	truncated: boolean;
	truncatedReason?: string;
	lineCount: number;
	byteLength: number;
	hunks: ConsoleDiffHunk[];
}

export interface ConsoleDiffHostCommands {
	diff: string;
	merge?: string;
	cherryPick?: string;
	status?: string;
}

export interface ConsoleDiffResult {
	source: string;
	repoRoot: string;
	worktreePath?: string;
	worktreeExists: boolean;
	cleanedFallback: boolean;
	branch: string | null;
	baseHead: string;
	headSha?: string;
	rev?: string;
	dirty: boolean;
	totalFiles: number;
	filesTruncated: boolean;
	files: ConsoleDiffFileSummary[];
	patch?: ConsoleDiffFilePatch;
	commands: ConsoleDiffHostCommands;
}

// === Tasks, Optimize & Verdicts ===

export type ConsoleTaskMode = "standard" | "optimize" | "compete" | "evolve";
export type ConsoleTaskArchiveOutcome = "completed" | "cancelled";
export type ConsoleTaskState = "queued" | "running" | "waiting" | "paused" | ConsoleTaskArchiveOutcome;
export type ConsoleTaskAttention = "ask" | "paused" | "frozen" | "stalled";
export type ConsoleTaskItemStatus = "todo" | "done" | "blocked" | "dropped";
export type ConsoleOptimizeDirection = "min" | "max";

export type ConsoleTaskWaiting =
	| { kind: "work"; since: string }
	| { kind: "user"; question: string; since: string }
	| { kind: "time"; until: string; since: string };

export interface ConsoleTaskPaused {
	by: "user" | "runtime";
	reason: string;
	at: string;
}

export interface ConsoleTaskUsage {
	startedAt: string;
	steps: number;
	usd: number;
	usdEstimated: boolean;
	unknownCostCount?: number;
}

export interface ConsoleTaskBudget {
	steps: number;
	usd: number;
}

export interface ConsoleTaskLiveStep {
	seq: number;
	startedAt: number;
	tool?: { summary: string; startedAt: number };
	toolsDone: number;
}

export interface ConsoleTaskPendingWork {
	ref: string;
	kind: "delegation" | "job";
	label: string;
	startedAt: number;
	lastOutputAt?: number;
	stalled: boolean;
}

export interface ConsoleTaskItem {
	id: string;
	status: ConsoleTaskItemStatus;
	text: string;
	dodRefs: number[];
	lineIndex: number;
}

export interface ConsoleOptimizeBaselineRecord {
	kind: "baseline";
	ts: string;
	baseHead: string;
	branch: string;
	worktreePath: string;
	immutableHashes: Record<string, string>;
}

export type ConsoleOptimizeTrialOutcome = "kept" | "reverted" | "eval_error";

export interface ConsoleOptimizeTrialRecord {
	kind: "trial";
	round: number;
	ts: string;
	hypothesis: string;
	changeSummary: string;
	outcome: ConsoleOptimizeTrialOutcome;
	score?: number;
	deltaFromIncumbent?: number;
	sha?: string;
	metrics?: Record<string, number | string | boolean>;
	feedback?: string;
	error?: string;
	durationMs: number;
	pivotTriggered?: boolean;
	targetReached?: boolean;
}

export type ConsoleOptimizeLedgerRecord = ConsoleOptimizeBaselineRecord | ConsoleOptimizeTrialRecord;

export interface ConsoleTaskOptimizeSummary {
	direction: ConsoleOptimizeDirection;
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
	mode: ConsoleTaskMode;
	archived: boolean;
	readable: boolean;
	state: ConsoleTaskState;
	waiting?: ConsoleTaskWaiting;
	paused?: ConsoleTaskPaused;
	outcome?: ConsoleTaskArchiveOutcome;
	closedAt?: string;
	frozen: boolean;
	closing: boolean;
	channel?: string;
	channelLabel?: string;
	origin?: string;
	usage: ConsoleTaskUsage;
	budget: ConsoleTaskBudget;
	step?: ConsoleTaskLiveStep;
	pending: ConsoleTaskPendingWork[];
	items?: {
		total: number;
		done: number;
		blocked: number;
		current?: { id: string; status: ConsoleTaskItemStatus; text: string };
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

// === SubAgents & Jobs ===

export type ConsoleRunRuntime = "internal" | "external";
export type ConsoleRunStatus = "running" | "completed" | "failed" | "cancelled" | "lost";
export type ConsoleRunHarness = "claude-code" | "codex-cli" | "cursor-cli" | "antigravity-cli" | "pi-cli" | "exec";
export type ConsoleExternalFailureKind =
	| "auth_required"
	| "quota_exceeded"
	| "invalid_model"
	| "resume_rejected"
	| "transient_upstream"
	| "schema_drift"
	| "timeout"
	| "runtime_error";

export interface ConsoleManagedWorktreeSummary {
	path: string;
	baseHead: string;
	branch: string | null;
	headSha: string;
	changedFiles: string[];
	dirty: boolean;
	cleaned: boolean;
}

export interface ConsoleRunUsage {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	total: number;
}

export interface ConsoleRunTextPreview {
	text: string;
	truncated: boolean;
	totalBytes: number;
	fromTail?: boolean;
	rawUrl?: string;
}

export interface ConsoleRunSummary {
	runId: string;
	channelId: string;
	runtime: ConsoleRunRuntime;
	harness?: ConsoleRunHarness;
	agent: string;
	label: string;
	source: "predefined" | "inline";
	model?: string;
	purpose: "work" | "verify";
	taskId?: string;
	item?: string;
	status: ConsoleRunStatus;
	startedAt: number;
	finishedAt?: number;
	durationMs: number;
	durationEstimated?: boolean;
	stalled: boolean;
	cpuActive?: boolean;
	canSteer: boolean;
	turns?: number;
	toolCalls?: number;
	totalTokens?: number;
	usd?: number;
	costKnown: boolean;
	usageKnown: boolean;
	failureKind?: ConsoleExternalFailureKind;
	failureReason?: string;
	failurePreExecution?: boolean;
	verificationVerdict?: "pass" | "fail";
	verdictMissing?: boolean;
	executionSummary?: string;
	latestProgressNote?: { seq: number; summary: string; at: number };
	worktree?: ConsoleManagedWorktreeSummary;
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
	usage?: ConsoleRunUsage;
	argv?: string[];
	maxWallTimeSec?: number;
	lastOutputAt?: number;
	recentActivity?: string[];
	failureGuidance?: string;
	prompt?: ConsoleRunTextPreview;
	systemPrompt?: ConsoleRunTextPreview;
	output?: ConsoleRunTextPreview;
	stderr?: ConsoleRunTextPreview;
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

export type ConsoleJobStatus = "running" | "completed" | "failed" | "cancelled" | "lost";

export interface ConsoleJobSummary {
	id: string;
	label: string;
	command: string;
	status: ConsoleJobStatus;
	startedAt: number;
	durationMs: number;
	exitCode?: number;
	timeoutSeconds: number;
	taskId?: string;
	channelId: string;
}

export interface ConsoleTaskDetailWire {
	desk: string;
	summary: ConsoleTaskSummary;
	fields: Record<string, unknown>;
	body: string;
	items: ConsoleTaskItem[];
	contractRawUrl: string;
	boundRuns: ConsoleRunSummary[];
	boundJobs: ConsoleJobSummary[];
	worktrees: ConsoleTaskWorktreeRef[];
	optimizeLedger?: ConsoleOptimizeLedgerRecord[];
	verdicts: ConsoleTaskVerdictRef[];
}

export interface ConsoleTaskLogRecordWire {
	ts: string;
	kind: string;
	id?: string;
	seq?: number;
	reason?: string;
	brief?: string;
	result?: string;
	next?: string;
	note?: string;
	tools?: string[];
	usd?: number;
	error?: string;
	ref?: string;
	item?: string;
	agent?: string;
	purpose?: "work" | "verify";
	label?: string;
	status?: string;
	failureKind?: string;
	verdict?: "pass" | "fail";
	verdictMissing?: boolean;
	output?: string;
	tail?: string;
	activity?: string;
	silentMinutes?: number;
	from?: string;
	channel?: string;
	text?: string;
	question?: string;
	until?: string;
	delivered?: boolean;
	by?: string;
	grants?: Partial<ConsoleTaskBudget>;
	outcome?: string;
	durationMs?: number;
	exitCode?: number;
}

export interface ConsoleTaskLogPageWire {
	desk: string;
	taskId: string;
	archived: boolean;
	total: number;
	hasMore: boolean;
	nextBeforeSeq?: number;
	entries: Array<{ index: number; record: ConsoleTaskLogRecordWire }>;
}

// === Memory & Journal ===

export type ConsoleMemoryType = "user" | "feedback" | "project" | "reference";
export type ConsoleMemorySource = "user" | "agent" | "migrated";

export interface ConsoleMemoryOverview {
	total: number;
	byType: Record<ConsoleMemoryType, number>;
	probationaryCount: number;
	earliestExpires?: string;
	staleCount: number;
	malformedCount: number;
	lastReflectAt?: string;
	indexUnits: number;
	indexMaxUnits: number;
	indexOverBudget: boolean;
	boundaryReflect?: { pending: number; backedOff: number; failed: number };
}

export interface ConsoleMemoryEntrySummary {
	name: string;
	type: ConsoleMemoryType;
	description: string;
	source: ConsoleMemorySource;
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

// === Events & Triggers ===

export type ConsoleEventType = "one-shot" | "periodic" | "trigger";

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
	type: ConsoleEventType | "invalid";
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

export interface ConsoleEventHistoryRecordWire {
	ts: string;
	eventName: string;
	eventPath?: string;
	eventType: string;
	desk: string;
	channelId?: string;
	action: string;
	result: "ok" | "error" | "skipped";
	reason?: string;
	schedule?: string;
	at?: string;
	nextRunAt?: string;
	textPreview?: string;
	preAction?: {
		type: "bash";
		command: string;
		timeoutMs: number;
		exitCode?: number | null;
		durationMs?: number;
	};
	queue?: {
		accepted: boolean;
	};
}

export interface ConsoleEventHistoryResultWire {
	desk: string;
	name?: string;
	records: ConsoleEventHistoryRecordWire[];
}

// === Skills & MCP ===

export type ConsoleSkillSource = "workspace" | "user";

export interface ConsoleSkillItem {
	name: string;
	description: string;
	source: ConsoleSkillSource;
	filePath: string;
	baseDir: string;
	shadowedCount: number;
}

export interface ConsoleSkillDiagnostic {
	type: string;
	source: ConsoleSkillSource;
	name?: string;
	path?: string;
	rejected?: boolean;
	message: string;
}

export interface ConsoleSkillsResult {
	skills: ConsoleSkillItem[];
	diagnostics: ConsoleSkillDiagnostic[];
}

export interface ConsoleSkillDetail {
	skill: ConsoleSkillItem;
	content: string;
}

export type ConsoleMcpServerState = "idle" | "connecting" | "connected" | "disconnected" | "failed" | "closed";

export interface ConsoleMcpServerStatus {
	name: string;
	transport: "stdio" | "http";
	enabled: boolean;
	description?: string;
	state: ConsoleMcpServerState;
	toolCount?: number;
	error?: string;
	missingEnvVars?: string[];
	target: string;
}

export interface ConsoleMcpResult {
	servers: ConsoleMcpServerStatus[];
	refreshedAt: string;
}
