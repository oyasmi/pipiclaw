import type { RepairRequest } from "../agent/repair.js";
import type { AgentRunner } from "../agent/types.js";
import type { ChannelStore } from "../channel/store.js";
import type { Executor } from "../executor.js";
import type { DeskJobManager } from "../jobs/manager.js";
import type { SubAgentRunManager } from "../subagents/runs.js";
import type { TaskLedgerEntry } from "../tasks/contract.js";
import type { TaskSessionContext, TaskStepIntent } from "../tasks/control.js";
import type { TaskFrontmatter } from "../tasks/frontmatter.js";

/** Executing tasks per desk and per daemon. Code constants, not settings. */
export const MAX_EXECUTING_TASKS_PER_DESK = 3;
export const MAX_EXECUTING_TASKS = 5;
/** One step may run this long before it is stopped. */
export const STEP_TIME_LIMIT_MS = 20 * 60_000;
/** The longest the lane sleeps between scans. */
export const MAX_SLEEP_MS = 15 * 60_000;
/** A burst of notifications collapses into one rescan. */
export const NOTIFY_DEBOUNCE_MS = 50;
/** Waiting before a task is admitted again after its first and second consecutive error. */
export const ERROR_BACKOFF_MS: readonly number[] = [60_000, 5 * 60_000];

export interface TaskStepEvent {
	phase: "started" | "ended";
	desk: string;
	taskId: string;
	seq: number;
	/** `ended` only. */
	result?: string;
	/** `ended` only: what the task does next (`continue` / `work` / `user` / `time` / `closed` / `paused`). */
	next?: string;
}

export interface TaskRunnerTarget {
	desk: string;
	deskDir: string;
	taskId: string;
	/** The task's report channel: delegation notices, `send_media` and audit land there. */
	channelId: string;
	session: TaskSessionContext;
}

export interface TaskLaneOptions {
	checkRepairPaths?: (cwd: string, input: RepairRequest["plan"]) => void;
	proposeRepair?: (input: RepairRequest) => Promise<string>;
	/** The desks the lane scans — the active ones. A dormant desk's tasks are never touched. */
	getActiveDesks: () => ReadonlyArray<{ desk: string; deskDir: string }>;
	/** The directory of a desk the runtime knows, or `undefined`. */
	getDeskDir: (desk: string) => string | undefined;
	/** The current working directory of `desk`, so a retained runner notices `/desk cwd` or `desk.json` updates. */
	getDeskCwd?: (desk: string, channelId: string) => string | undefined;
	/**
	 * Whether a report channel is bound to a desk right now. Gates outbound channel deliveries (INV-5),
	 * while background step execution continues in the task's own session.
	 */
	isBoundTo: (channelId: string, desk: string) => boolean;
	/** Called when an active desk scan sees no non-paused open tasks, allowing unbound desks to go dormant. */
	onDeskIdle?: (desk: string) => void;
	/** Whether the channel's transport is switched on in this process. */
	isReachable: (channelId: string) => boolean;
	/** Build the runner for one task (the `task` profile). The lane owns it from here and disposes it. */
	createTaskRunner: (target: TaskRunnerTarget) => AgentRunner;
	getRuns: (desk: string) => SubAgentRunManager;
	getJobs: (desk: string) => DeskJobManager;
	/** Host executor for finalizing `optimize` worktrees on close/cancel. */
	executor?: Executor;
	store: ChannelStore;
	/** Say something to a report channel without a model; resolves whether it was delivered. */
	deliver: (desk: string, channelId: string, text: string, deliveryId?: string) => Promise<boolean>;
	/** `tools.tasks.enabled`, re-read on every scan. Off: no new steps, maintenance continues. */
	isEnabled?: () => boolean;
	/** Steps in flight register here so shutdown can wait for them. */
	activeTasks: Set<Promise<void>>;
	/** Observability only (evaluation workers, tests): a step began or ended. Must not throw into the lane. */
	onStep?: (event: TaskStepEvent) => void;
	now?: () => number;
	/** Test overrides for the timing constants. */
	timing?: Partial<{
		stepTimeLimitMs: number;
		stopGraceMs: number;
		maxSleepMs: number;
		notifyDebounceMs: number;
		errorBackoffMs: readonly number[];
	}>;
}

export type StepAbort = "pause" | "cancel" | "timeout" | "shutdown";

/** What the lane holds in memory for a task it is executing. Everything durable lives in the task's files. */
export interface LiveTask {
	key: string;
	desk: string;
	deskDir: string;
	taskId: string;
	channelId: string;
	runner?: AgentRunner;
	/** The sequence number of the step that is running (or ran last). */
	seq: number;
	/** What the leader registered during the step that is running. */
	intent: TaskStepIntent;
	step?: {
		seq: number;
		startedAt: number;
		controller?: AbortController;
		submittedInputIds: Set<string>;
		submitting?: Promise<void>;
		quarantining?: Promise<void>;
		injecting?: boolean;
		inputDirty?: boolean;
		ending?: boolean;
		abort?: StepAbort;
		timer?: ReturnType<typeof setTimeout>;
		stopTimer?: ReturnType<typeof setTimeout>;
	};
	/** A drive loop is running for this task (a step may or may not be in flight at the moment). */
	driving: boolean;
	quarantined?: boolean;
	done?: Promise<void>;
}

/** What the step, control and scan code share. The lane builds one and hands it around; nothing here is a collaborator of its own. */
export interface LaneContext {
	options: TaskLaneOptions;
	live: Map<string, LiveTask>;
	now(): number;
	timing: {
		stepTimeLimitMs: number;
		stopGraceMs: number;
		maxSleepMs: number;
		notifyDebounceMs: number;
		errorBackoffMs: readonly number[];
	};
	/** Ask for a rescan soon (debounced). */
	notify(): void;
	inputAvailable(desk: string, taskId: string): void;
	/** Dispose a task's runner and forget its in-memory state, unless a drive loop still owns it. */
	release(live: LiveTask): Promise<void>;
	/** Whether the lane has been stopped. */
	isStopped(): boolean;
}

export function taskKey(desk: string, taskId: string): string {
	return `${desk}\0${taskId}`;
}

/** Whether a task's execution must be held back (missing channel or disabled transport; spec 061 INV-8). */
export function isFrozen(ctx: LaneContext, _desk: string, fields: TaskFrontmatter): boolean {
	const channel = fields.channel;
	return !channel || !ctx.options.isReachable(channel);
}

/** Whether outbound task deliveries (reports, receipts, questions) may be sent to `channel` right now (INV-5). */
export function canDeliverToChannel(ctx: LaneContext, desk: string, channel: string | undefined): boolean {
	return !!channel && ctx.options.isBoundTo(channel, desk) && ctx.options.isReachable(channel);
}

/** One task as a scan saw it: its entry, frozen status, and count of pending bound work. */
export interface Seen {
	entry: TaskLedgerEntry;
	frozen: boolean;
	pendingWork: number;
}

export interface DeskScan {
	desk: string;
	deskDir: string;
	seen: Seen[];
}

export function isExecuting(seen: Seen, live: LiveTask | undefined): boolean {
	if (live?.driving) return true;
	if (seen.frozen) return false;
	const { fields } = seen.entry;
	return fields.state === "running" || (fields.state === "waiting" && fields.waiting?.kind === "work");
}

export function compareByStart(a: Seen, b: Seen): number {
	const start = (seen: Seen) => seen.entry.fields.usage?.startedAt ?? "";
	return start(a) < start(b) ? -1 : start(a) > start(b) ? 1 : a.entry.id.localeCompare(b.entry.id);
}
