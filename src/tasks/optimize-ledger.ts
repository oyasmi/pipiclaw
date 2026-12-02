import { existsSync } from "node:fs";
import { appendFile, mkdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { formatLocalTime } from "../shared/local-time.js";
import { clipText } from "../shared/text-utils.js";
import { isPlainObject } from "../shared/type-guards.js";
import { normalizeTaskId } from "./contract.js";
import type { OptimizeDirection, OptimizeIncumbent, TaskOptimizationState } from "./frontmatter.js";
import type { OptimizeEvalMetrics } from "./optimize-eval.js";

/**
 * Authoritative experiments ledger (`tasks/<id>.experiments.jsonl`) and pure trial state machine
 * for `optimize` tasks (spec 076, D9–D10).
 */

export const CONSECUTIVE_EVAL_ERROR_LIMIT = 3;

export interface OptimizeBaselineRecord {
	kind: "baseline";
	ts: string;
	baseHead: string;
	branch: string;
	worktreePath: string;
	immutableHashes: Record<string, string>;
}

export type OptimizeTrialOutcome = "kept" | "reverted" | "eval_error";

export interface OptimizeTrialRecord {
	kind: "trial";
	round: number;
	ts: string;
	hypothesis: string;
	changeSummary: string;
	outcome: OptimizeTrialOutcome;
	score?: number;
	deltaFromIncumbent?: number;
	sha?: string;
	metrics?: OptimizeEvalMetrics;
	feedback?: string;
	error?: string;
	durationMs: number;
	pivotTriggered?: boolean;
	targetReached?: boolean;
}

export type OptimizeLedgerRecord = OptimizeBaselineRecord | OptimizeTrialRecord;

export function optimizeLedgerPath(deskDir: string, id: string): string {
	return join(deskDir, "tasks", `${normalizeTaskId(id)}.experiments.jsonl`);
}

export function optimizeArchiveLedgerPath(deskDir: string, id: string): string {
	return join(deskDir, "tasks", "archive", `${normalizeTaskId(id)}.experiments.jsonl`);
}

export async function appendOptimizeRecord(
	deskDir: string,
	id: string,
	record: Omit<OptimizeBaselineRecord, "ts"> | Omit<OptimizeTrialRecord, "ts">,
	now: Date = new Date(),
): Promise<OptimizeLedgerRecord> {
	const full = { ...record, ts: formatLocalTime(now) } as OptimizeLedgerRecord;
	const path = optimizeLedgerPath(deskDir, id);
	await mkdir(dirname(path), { recursive: true });
	await appendFile(path, `${JSON.stringify(full)}\n`, "utf-8");
	return full;
}

export async function readOptimizeLedger(
	deskDir: string,
	id: string,
	includeArchive = true,
): Promise<OptimizeLedgerRecord[]> {
	const active = optimizeLedgerPath(deskDir, id);
	const archived = optimizeArchiveLedgerPath(deskDir, id);
	const path = existsSync(active) ? active : includeArchive && existsSync(archived) ? archived : undefined;
	if (!path) return [];
	const content = await readFile(path, "utf-8");
	const records: OptimizeLedgerRecord[] = [];
	for (const line of content.split("\n")) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		try {
			const parsed: unknown = JSON.parse(trimmed);
			if (isPlainObject(parsed) && (parsed.kind === "baseline" || parsed.kind === "trial")) {
				records.push(parsed as unknown as OptimizeLedgerRecord);
			}
		} catch {
			// Skip damaged trailing line rather than crashing readers.
		}
	}
	return records;
}

export async function readOptimizeBaselineHashes(
	deskDir: string,
	id: string,
): Promise<Record<string, string> | undefined> {
	const records = await readOptimizeLedger(deskDir, id, false);
	const baseline = records.find((record): record is OptimizeBaselineRecord => record.kind === "baseline");
	return baseline?.immutableHashes;
}

/** Count trailing consecutive `eval_error` trial records (after any non-eval_error trial). */
export function consecutiveEvalErrors(records: readonly OptimizeLedgerRecord[]): number {
	const trials = records.filter((record): record is OptimizeTrialRecord => record.kind === "trial");
	let count = 0;
	for (let i = trials.length - 1; i >= 0; i--) {
		if (trials[i]!.outcome === "eval_error") count++;
		else break;
	}
	return count;
}

export function meetsOptimizeTarget(score: number, targetScore: number, direction: OptimizeDirection): boolean {
	return direction === "min" ? score <= targetScore : score >= targetScore;
}

export function isBetterOptimizeScore(
	score: number,
	incumbentScore: number,
	direction: OptimizeDirection,
	minDelta: number,
): boolean {
	if (direction === "min") {
		return minDelta === 0 ? score < incumbentScore : score <= incumbentScore - minDelta;
	}
	return minDelta === 0 ? score > incumbentScore : score >= incumbentScore + minDelta;
}

export type TrialTransitionInput =
	| {
			status: "passed";
			score: number;
			sha: string;
			metrics?: OptimizeEvalMetrics;
	  }
	| {
			status: "failed_gate";
			score?: number;
	  }
	| {
			status: "eval_error";
	  };

export type TrialVerdict = "kept" | "reverted" | "pivot_required" | "target_reached" | "eval_error";

export interface AppliedOptimizationTrial {
	state: TaskOptimizationState;
	outcome: OptimizeTrialOutcome;
	verdict: TrialVerdict;
	round: number;
	deltaFromIncumbent?: number;
	pivotTriggered: boolean;
	targetReached: boolean;
}

/**
 * Pure deterministic transition for one optimization trial (spec 076, D10).
 *
 * - `kept` refreshes `incumbent`, resets `plateau = 0` and `pivotPending = false`.
 * - `reverted` increments `plateau`; on reaching `maxPlateau` with `pivots < maxPivots`,
 *   auto-triggers one pivot (`pivots += 1`, `plateau = 0`, `pivotPending = true`).
 * - Once `pivots >= maxPivots`, reaching `maxPlateau` again leaves `plateau >= maxPlateau` so
 *   `checkGuards` hard-pauses the task before the next step.
 * - `eval_error` never increments `plateau`.
 */
export function applyOptimizationTrial(
	current: TaskOptimizationState,
	trial: TrialTransitionInput,
): AppliedOptimizationTrial {
	const round = current.trials.total;
	const next: TaskOptimizationState = {
		...current,
		trials: { ...current.trials },
	};

	if (trial.status === "eval_error") {
		next.trials.total += 1;
		next.trials.evalErrors += 1;
		return {
			state: next,
			outcome: "eval_error",
			verdict: "eval_error",
			round,
			pivotTriggered: false,
			targetReached: Boolean(next.targetReached),
		};
	}

	const prevIncumbent = current.incumbent;
	const deltaFromIncumbent =
		trial.score !== undefined && prevIncumbent !== undefined
			? Number((trial.score - prevIncumbent.score).toFixed(6))
			: undefined;

	const isBaseline = prevIncumbent === undefined;
	const improved =
		trial.status === "passed" &&
		(isBaseline || isBetterOptimizeScore(trial.score, prevIncumbent.score, current.direction, current.minDelta));

	next.trials.total += 1;

	if (improved && trial.status === "passed") {
		const incumbent: OptimizeIncumbent = {
			round,
			score: trial.score,
			sha: trial.sha,
			...(trial.metrics ? { metrics: trial.metrics } : {}),
		};
		if (next.baselineScore === undefined) next.baselineScore = trial.score;
		next.incumbent = incumbent;
		next.trials.kept += 1;
		next.plateau = 0;
		next.pivotPending = undefined;
		const targetReached =
			next.targetScore !== undefined && meetsOptimizeTarget(trial.score, next.targetScore, next.direction);
		if (targetReached) next.targetReached = true;
		return {
			state: next,
			outcome: "kept",
			verdict: targetReached ? "target_reached" : "kept",
			round,
			...(deltaFromIncumbent !== undefined ? { deltaFromIncumbent } : {}),
			pivotTriggered: false,
			targetReached,
		};
	}

	next.trials.reverted += 1;
	next.plateau += 1;
	next.pivotPending = undefined;
	let pivotTriggered = false;
	if (next.plateau >= next.maxPlateau && next.pivots < next.maxPivots) {
		next.pivots += 1;
		next.plateau = 0;
		next.pivotPending = true;
		pivotTriggered = true;
	}

	return {
		state: next,
		outcome: "reverted",
		verdict: pivotTriggered ? "pivot_required" : "reverted",
		round,
		...(deltaFromIncumbent !== undefined ? { deltaFromIncumbent } : {}),
		pivotTriggered,
		targetReached: Boolean(next.targetReached),
	};
}

/** Compact signed delta against baseline, e.g. `-38.2%` or `+12.5`. */
export function formatOptimizeDelta(score: number, baselineScore: number | undefined): string | undefined {
	if (baselineScore === undefined) return undefined;
	const diff = score - baselineScore;
	const sign = diff > 0 ? "+" : "";
	if (baselineScore !== 0) {
		const pct = (diff / Math.abs(baselineScore)) * 100;
		return `${sign}${diff.toFixed(3).replace(/\.?0+$/, "")} (${sign}${pct.toFixed(1)}%)`;
	}
	return `${sign}${diff.toFixed(3).replace(/\.?0+$/, "")}`;
}

/** Compact single-line summaries of the most recent N trials for `<task_optimization>` brief injection. */
export function renderOptimizeSummaryForBrief(records: readonly OptimizeLedgerRecord[], limit = 8): string[] {
	const trials = records.filter((record): record is OptimizeTrialRecord => record.kind === "trial").slice(-limit);
	return trials.map((trial) => {
		const scorePart = trial.score !== undefined ? `score=${trial.score}` : "score=n/a";
		const deltaPart =
			trial.deltaFromIncumbent !== undefined
				? ` (${trial.deltaFromIncumbent > 0 ? "+" : ""}${trial.deltaFromIncumbent})`
				: "";
		const note = trial.error
			? ` · err: ${clipText(trial.error, 80, { collapseWhitespace: true })}`
			: trial.feedback
				? ` · fb: ${clipText(trial.feedback, 80, { collapseWhitespace: true })}`
				: "";
		return `R${trial.round} [${trial.outcome}] ${scorePart}${deltaPart} — ${clipText(trial.hypothesis, 70, { collapseWhitespace: true })}${note}`;
	});
}
