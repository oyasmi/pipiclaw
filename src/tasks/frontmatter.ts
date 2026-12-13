import { formatLocalTime, parseLocalTime } from "../shared/local-time.js";
import { isPlainObject } from "../shared/type-guards.js";
import { parseRepairPlan, type RepairPlan } from "./repair.js";

/**
 * The task frontmatter.
 *
 * A task is a one-off project: it is queued, runs, waits and is finally archived. Every field
 * except the contract body belongs to the runtime — the lane and `tasks/store.ts` write them from
 * observed facts, and no model tool can (INV-2). `state: waiting` ⟺ `waiting` present and
 * `state: paused` ⟺ `paused` present (INV-3) are enforced on every read and every write rather
 * than checked after the fact. An archived file carries `outcome` instead of a state.
 */
export type TaskState = "queued" | "running" | "waiting" | "paused";

/** Flat task mode. Omitted on disk means `"standard"`. */
export type TaskMode = "standard" | "optimize" | "compete" | "evolve";

export type OptimizeDirection = "min" | "max";

export interface OptimizeIncumbent {
	round: number;
	score: number;
	sha: string;
	metrics?: Record<string, number | string | boolean>;
}

/** Input contract for creating an `optimize` task (validated in `contract-input.ts`). */
export interface OptimizeCreateInput {
	evalCommand: string;
	direction: OptimizeDirection;
	immutablePaths: string[];
	mutablePaths?: string[];
	repoDir?: string;
	targetScore?: number;
	minDelta: number;
	maxPlateau: number;
	maxPivots: number;
	evalTimeoutSec: number;
}

/** Runtime-maintained metric optimization state; updated atomically via `task_trial` + `commitTask` (INV-1). */
export interface TaskOptimizationState {
	repoRoot: string;
	worktreePath: string;
	branch: string;
	baseHead: string;
	direction: OptimizeDirection;
	targetScore?: number;
	minDelta: number;
	maxPlateau: number;
	maxPivots: number;
	evalCommand: string;
	evalTimeoutSec: number;
	immutablePaths: string[];
	mutablePaths?: string[];
	/** Empty until round 0 locks the baseline. */
	baselineScore?: number;
	incumbent?: OptimizeIncumbent;
	trials: { total: number; kept: number; reverted: number; evalErrors: number };
	plateau: number;
	pivots: number;
	/** Set when the first plateau triggers auto-pivot, cleared on new incumbent or pivot trial. */
	pivotPending?: boolean;
	targetReached?: boolean;
}

/** What a waiting task is waiting for — derived from facts, never declared by the model. */
export type TaskWaiting =
	| { kind: "work"; since: string }
	| { kind: "user"; question: string; since: string }
	| { kind: "time"; until: string; since: string };

export interface TaskPaused {
	by: "user" | "runtime";
	reason: string;
	at: string;
}

/** Live counters for the whole task. Read by the budget and `/tasks`. */
export interface TaskUsage {
	startedAt: string;
	steps: number;
	usd: number;
	/** True once any cost came from an estimate rather than reported usage. */
	usdEstimated: boolean;
	/** Contributions whose price is unavailable; usd is only the known subtotal in that case. */
	unknownCostCount?: number;
}

export interface TaskBudget {
	steps: number;
	usd: number;
}

export type TaskArchiveOutcome = "completed" | "cancelled";

export interface TaskFrontmatter {
	/** Last state checkpoint applied from the loop log. Updated atomically with state and usage. */
	revision?: number;
	/** Meaningless once `outcome` is set: an archived task has no state. */
	state: TaskState;
	/** Present iff `state === "waiting"` (INV-3). */
	waiting?: TaskWaiting;
	/** Present iff `state === "paused"` (INV-3). */
	paused?: TaskPaused;
	/**
	 * The delivery channel: where every report, question and receipt of this task goes. Plain text so a human can retarget it by hand. Missing, or not bound to this task's
	 * desk, means the task is frozen until the channel is bound again (INV-7).
	 */
	channel?: string;
	/** Name of the event whose template spawned this instance. */
	origin?: string;
	usage?: TaskUsage;
	budget?: Partial<TaskBudget>;
	/** Flat task mode; omitted means `"standard"`. */
	mode?: TaskMode;
	/** Present only when `mode === "optimize"`. */
	optimization?: TaskOptimizationState;
	repair?: RepairPlan;
	/** Archive-only. */
	outcome?: TaskArchiveOutcome;
	closedAt?: string;
}

export interface ParsedTaskFrontmatter {
	fields: TaskFrontmatter;
	/** false => the block could not be read at all; the task is surfaced rather than skipped. */
	readable: boolean;
}

const STATES: readonly TaskState[] = ["queued", "running", "waiting", "paused"];
const MODES: readonly TaskMode[] = ["standard", "optimize", "compete", "evolve"];

/** Fixed render order, so a diff of a task file reads the same way every time. */
const FIELD_ORDER = [
	"state",
	"waiting",
	"paused",
	"channel",
	"origin",
	"usage",
	"budget",
	"revision",
	"mode",
	"optimization",
	"repair",
] as const;

/** Effective mode of a task; omitted defaults to `"standard"`. */
export function effectiveTaskMode(fields: Pick<TaskFrontmatter, "mode">): TaskMode {
	return fields.mode ?? "standard";
}

/** Single source of Chinese UI labels for task modes. */
export function taskModeLabel(mode?: TaskMode): string {
	switch (mode ?? "standard") {
		case "optimize":
			return "指标优化";
		case "compete":
			return "多路择优";
		case "evolve":
			return "持续演进";
		case "standard":
			return "标准任务";
	}
}

/** `2026-10-12T09:00:00.000+08:00` → `10-12 09:00`, read off the stored wall-clock text. */
function minuteOf(at: string): string {
	const match = /^\d{4}-(\d{2}-\d{2})T(\d{2}:\d{2})/.exec(at);
	return match ? `${match[1]} ${match[2]}` : at;
}

/**
 * The one user-facing name for a task's state (spec 053, D8; spec 064, D6). `/tasks`, the task
 * agenda and the spawn-skip receipt all read it here, so a third hand-written copy cannot drift.
 */
export function taskStateLabel(fields: Pick<TaskFrontmatter, "state" | "waiting">): string {
	switch (fields.state) {
		case "queued":
			return "排队中";
		case "running":
			return "执行中";
		case "paused":
			return "已暂停";
		case "waiting": {
			const waiting = fields.waiting;
			if (waiting?.kind === "user") return "等你回复";
			if (waiting?.kind === "time") return `等到 ${minuteOf(waiting.until)}`;
			return "等结果";
		}
	}
}

function parseJsonObject(raw: string): Record<string, unknown> | undefined {
	try {
		const value: unknown = JSON.parse(raw);
		return isPlainObject(value) ? value : undefined;
	} catch {
		return undefined;
	}
}

function nonEmptyString(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function parseWaiting(raw: string): TaskWaiting | undefined {
	const value = parseJsonObject(raw);
	if (!value) return undefined;
	const since = nonEmptyString(value.since) ?? formatLocalTime();
	switch (value.kind) {
		case "work":
			return { kind: "work", since };
		case "user": {
			const question = nonEmptyString(value.question);
			return question ? { kind: "user", question, since } : undefined;
		}
		case "time": {
			const until = nonEmptyString(value.until);
			return until && parseLocalTime(until) !== undefined ? { kind: "time", until, since } : undefined;
		}
		default:
			return undefined;
	}
}

function parsePaused(raw: string): TaskPaused | undefined {
	const value = parseJsonObject(raw);
	if (!value) return undefined;
	const by = value.by === "runtime" ? "runtime" : "user";
	const reason = nonEmptyString(value.reason);
	if (!reason) return undefined;
	return { by, reason, at: nonEmptyString(value.at) ?? formatLocalTime() };
}

function nonNegativeNumber(value: unknown, fallback: number): number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : fallback;
}

function parseUsage(raw: string): TaskUsage | undefined {
	const value = parseJsonObject(raw);
	if (!value) return undefined;
	return {
		startedAt: nonEmptyString(value.startedAt) ?? formatLocalTime(),
		steps: nonNegativeNumber(value.steps, 0),
		usd: nonNegativeNumber(value.usd, 0),
		usdEstimated: value.usdEstimated === true,
		...(nonNegativeNumber(value.unknownCostCount, 0) > 0
			? { unknownCostCount: Math.floor(nonNegativeNumber(value.unknownCostCount, 0)) }
			: {}),
	};
}

function parseBudget(raw: string): Partial<TaskBudget> | undefined {
	const value = parseJsonObject(raw);
	if (!value) return undefined;
	const budget: Partial<TaskBudget> = {};
	if (typeof value.steps === "number" && value.steps > 0) budget.steps = value.steps;
	if (typeof value.usd === "number" && value.usd > 0) budget.usd = value.usd;
	return Object.keys(budget).length > 0 ? budget : undefined;
}

function parseMetricsMap(value: unknown): Record<string, number | string | boolean> | undefined {
	if (!isPlainObject(value)) return undefined;
	const metrics: Record<string, number | string | boolean> = {};
	for (const [k, v] of Object.entries(value)) {
		if (typeof v === "number" && Number.isFinite(v)) metrics[k] = v;
		else if (typeof v === "string" || typeof v === "boolean") metrics[k] = v;
	}
	return Object.keys(metrics).length > 0 ? metrics : undefined;
}

function parseIncumbent(value: unknown): OptimizeIncumbent | undefined {
	if (!isPlainObject(value)) return undefined;
	const round =
		typeof value.round === "number" && Number.isInteger(value.round) && value.round >= 0 ? value.round : undefined;
	const score = typeof value.score === "number" && Number.isFinite(value.score) ? value.score : undefined;
	const sha = nonEmptyString(value.sha);
	if (round === undefined || score === undefined || !sha) return undefined;
	const metrics = parseMetricsMap(value.metrics);
	return { round, score, sha, ...(metrics ? { metrics } : {}) };
}

function parseStringArray(value: unknown): string[] | undefined {
	if (!Array.isArray(value)) return undefined;
	const items = value.map((item) => nonEmptyString(item)).filter((item): item is string => item !== undefined);
	return items.length > 0 ? items : undefined;
}

function parseOptimization(raw: string): TaskOptimizationState | undefined {
	const value = parseJsonObject(raw);
	if (!value) return undefined;
	const repoRoot = nonEmptyString(value.repoRoot);
	const worktreePath = nonEmptyString(value.worktreePath);
	const branch = nonEmptyString(value.branch);
	const baseHead = nonEmptyString(value.baseHead);
	const direction = value.direction === "min" || value.direction === "max" ? value.direction : undefined;
	const evalCommand = nonEmptyString(value.evalCommand);
	const immutablePaths = parseStringArray(value.immutablePaths);
	if (!repoRoot || !worktreePath || !branch || !baseHead || !direction || !evalCommand || !immutablePaths) {
		return undefined;
	}
	const trialsObj = isPlainObject(value.trials) ? value.trials : {};
	const trials = {
		total: Math.floor(nonNegativeNumber(trialsObj.total, 0)),
		kept: Math.floor(nonNegativeNumber(trialsObj.kept, 0)),
		reverted: Math.floor(nonNegativeNumber(trialsObj.reverted, 0)),
		evalErrors: Math.floor(nonNegativeNumber(trialsObj.evalErrors, 0)),
	};
	const targetScore =
		typeof value.targetScore === "number" && Number.isFinite(value.targetScore) ? value.targetScore : undefined;
	const baselineScore =
		typeof value.baselineScore === "number" && Number.isFinite(value.baselineScore) ? value.baselineScore : undefined;
	const mutablePaths = parseStringArray(value.mutablePaths);
	const incumbent = parseIncumbent(value.incumbent);
	return {
		repoRoot,
		worktreePath,
		branch,
		baseHead,
		direction,
		...(targetScore !== undefined ? { targetScore } : {}),
		minDelta: nonNegativeNumber(value.minDelta, 0),
		maxPlateau: Math.max(1, Math.floor(nonNegativeNumber(value.maxPlateau, 4))),
		maxPivots: Math.floor(nonNegativeNumber(value.maxPivots, 1)),
		evalCommand,
		evalTimeoutSec: Math.max(1, Math.floor(nonNegativeNumber(value.evalTimeoutSec, 120))),
		immutablePaths,
		...(mutablePaths ? { mutablePaths } : {}),
		...(baselineScore !== undefined ? { baselineScore } : {}),
		...(incumbent ? { incumbent } : {}),
		trials,
		plateau: Math.floor(nonNegativeNumber(value.plateau, 0)),
		pivots: Math.floor(nonNegativeNumber(value.pivots, 0)),
		...(value.pivotPending === true ? { pivotPending: true } : {}),
		...(value.targetReached === true ? { targetReached: true } : {}),
	};
}

/**
 * Read the leading frontmatter block. Unreadable input fails **open**: the task still appears in
 * the ledger (as `queued`, flagged unreadable) so a corrupt file surfaces instead of vanishing; the
 * lane will not execute it (`/tasks doctor` points at the repair).
 */
export function parseTaskFrontmatter(content: string): ParsedTaskFrontmatter {
	if (!content.startsWith("---")) return { fields: { state: "queued" }, readable: false };
	const end = content.indexOf("\n---", 3);
	if (end === -1) return { fields: { state: "queued" }, readable: false };

	const fields: TaskFrontmatter = { state: "queued" };
	let sawState = false;
	for (const line of content.slice(3, end).split("\n")) {
		const idx = line.indexOf(":");
		if (idx === -1) continue;
		const key = line.slice(0, idx).trim();
		const value = line.slice(idx + 1).trim();
		switch (key) {
			case "revision":
				if (/^\d+$/.test(value)) fields.revision = Number(value);
				break;
			case "state":
				if ((STATES as readonly string[]).includes(value)) {
					fields.state = value as TaskState;
					sawState = true;
				}
				break;
			case "waiting":
				fields.waiting = parseWaiting(value);
				break;
			case "paused":
				fields.paused = parsePaused(value);
				break;
			case "usage":
				fields.usage = parseUsage(value);
				break;
			case "budget":
				fields.budget = parseBudget(value);
				break;
			case "origin":
				fields.origin = value || undefined;
				break;
			case "channel":
				fields.channel = value || undefined;
				break;
			case "mode":
				if ((MODES as readonly string[]).includes(value)) fields.mode = value as TaskMode;
				break;
			case "repair":
				try {
					fields.repair = parseRepairPlan(JSON.parse(value));
				} catch {
					return { fields, readable: false };
				}
				break;
			case "optimization":
				fields.optimization = parseOptimization(value);
				break;
			case "outcome":
				if (value === "completed" || value === "cancelled") fields.outcome = value;
				break;
			case "closedAt":
				fields.closedAt = value || undefined;
				break;
			default:
				break;
		}
	}
	// A file with no recognizable marker is not frontmatter we understand.
	const readable = sawState || fields.outcome !== undefined;
	return { fields: normalizeTaskFrontmatter(fields), readable };
}

/**
 * Enforce INV-3 on every write and read: `waiting` and `paused` states need their field, and the
 * fields mean nothing outside their state. Doing it here rather than at each call site is what
 * makes "waiting with nothing described" a property of the file format instead of a rule every
 * writer has to remember.
 */
export function normalizeTaskFrontmatter(fields: TaskFrontmatter): TaskFrontmatter {
	const next: TaskFrontmatter = { ...fields };
	if (next.mode === "standard") next.mode = undefined;
	if (next.mode !== "optimize") next.optimization = undefined;
	if (next.outcome) {
		next.waiting = undefined;
		next.paused = undefined;
		return next;
	}
	if (next.state === "waiting" && !next.waiting) next.state = "queued";
	if (next.state === "paused" && !next.paused) next.state = "queued";
	if (next.state !== "waiting") next.waiting = undefined;
	if (next.state !== "paused") next.paused = undefined;
	return next;
}

export function renderTaskFrontmatter(fields: TaskFrontmatter): string {
	const document = normalizeTaskFrontmatter(fields);
	const lines: string[] = ["---"];
	if (document.outcome) {
		lines.push(`outcome: ${document.outcome}`);
		if (document.closedAt) lines.push(`closedAt: ${document.closedAt}`);
		if (document.channel) lines.push(`channel: ${document.channel}`);
		if (document.origin) lines.push(`origin: ${document.origin}`);
		if (document.mode) lines.push(`mode: ${document.mode}`);
		if (document.repair) lines.push(`repair: ${JSON.stringify(document.repair)}`);
		if (document.optimization) lines.push(`optimization: ${JSON.stringify(document.optimization)}`);
		if (document.usage) lines.push(`usage: ${JSON.stringify(document.usage)}`);
		lines.push("---");
		return lines.join("\n");
	}
	for (const key of FIELD_ORDER) {
		const value = document[key];
		if (value === undefined) continue;
		lines.push(typeof value === "string" ? `${key}: ${value}` : `${key}: ${JSON.stringify(value)}`);
	}
	lines.push("---");
	return lines.join("\n");
}
