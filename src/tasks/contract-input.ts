import { isAbsolute, posix } from "node:path";
import { RecoverableToolError } from "../shared/recoverable-error.js";
import { isPlainObject } from "../shared/type-guards.js";
import { renderStandardTaskBody, type TaskContractInput, uncheckedTaskAcceptanceItems } from "./contract.js";
import type { OptimizeCreateInput, OptimizeDirection, TaskBudget, TaskMode } from "./frontmatter.js";
import type { RepairInput } from "./repair.js";

/**
 * Everything a task is created from. `task_create` takes exactly this plus an `id`, and an event
 * template (`task` in a scheduled event) shares this exact shape and validator so an admitted
 * template is guaranteed creatable. This module is pure (no I/O, no `src/security/` import) so
 * the events subsystem can validate templates without touching the task store.
 */
export interface TaskCreateInput extends TaskContractInput {
	/** Event-only, constructed by the event parser. */
	repair?: RepairInput;
	budget?: Partial<TaskBudget>;
	mode?: TaskMode;
	optimize?: OptimizeCreateInput;
}

const VALID_MODES: readonly TaskMode[] = ["standard", "optimize", "compete", "evolve"];
export const DEFAULT_OPTIMIZE_MIN_DELTA = 0;
export const DEFAULT_OPTIMIZE_MAX_PLATEAU = 4;
export const DEFAULT_OPTIMIZE_MAX_PIVOTS = 1;
export const DEFAULT_OPTIMIZE_EVAL_TIMEOUT_SEC = 120;

function requiredText(value: unknown, field: string): string {
	if (typeof value !== "string" || !value.trim()) {
		throw new RecoverableToolError(`task.${field} is required and must be a non-empty string.`);
	}
	return value.trim();
}

/** Normalize a relative repository path, rejecting absolute paths and `..` traversal. */
export function normalizeRelativeRepoPath(raw: unknown, field: string): string {
	if (typeof raw !== "string" || !raw.trim()) {
		throw new RecoverableToolError(`${field} must be a non-empty relative path.`);
	}
	const trimmed = raw.trim().replaceAll("\\", "/");
	if (isAbsolute(trimmed) || trimmed.startsWith("/") || /^[A-Za-z]:/.test(trimmed)) {
		throw new RecoverableToolError(`${field} "${raw}" must be a relative path inside the repository.`);
	}
	const normalized = posix.normalize(trimmed).replace(/\/+$/, "");
	if (!normalized || normalized === "." || normalized === ".." || normalized.startsWith("../")) {
		throw new RecoverableToolError(`${field} "${raw}" must stay inside the repository (no ".." traversal).`);
	}
	return normalized;
}

function normalizeRepoPathList(value: unknown, field: string, required: boolean): string[] | undefined {
	if (value === undefined) {
		if (required)
			throw new RecoverableToolError(`${field} is required and must be a non-empty array of relative paths.`);
		return undefined;
	}
	if (!Array.isArray(value)) {
		throw new RecoverableToolError(`${field} must be an array of relative paths.`);
	}
	const normalized = [...new Set(value.map((entry, index) => normalizeRelativeRepoPath(entry, `${field}[${index}]`)))];
	if (required && normalized.length === 0) {
		throw new RecoverableToolError(`${field} must contain at least one relative path.`);
	}
	return normalized.length > 0 ? normalized : undefined;
}

function boundedInteger(value: unknown, field: string, fallback: number, min: number, max: number): number {
	if (value === undefined) return fallback;
	if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
		throw new RecoverableToolError(`${field} must be an integer between ${min} and ${max}.`);
	}
	return value;
}

function validateOptimizeInput(raw: unknown): OptimizeCreateInput {
	if (!isPlainObject(raw)) {
		throw new RecoverableToolError('task.optimize is required when mode is "optimize".');
	}
	const evalCommand = requiredText(raw.evalCommand, "optimize.evalCommand");
	const direction = raw.direction;
	if (direction !== "min" && direction !== "max") {
		throw new RecoverableToolError('task.optimize.direction must be "min" or "max".');
	}
	const immutablePaths = normalizeRepoPathList(raw.immutablePaths, "task.optimize.immutablePaths", true)!;
	const mutablePaths = normalizeRepoPathList(raw.mutablePaths, "task.optimize.mutablePaths", false);

	let repoDir: string | undefined;
	if (raw.repoDir !== undefined) {
		if (typeof raw.repoDir !== "string" || !raw.repoDir.trim()) {
			throw new RecoverableToolError("task.optimize.repoDir must be a non-empty path string.");
		}
		repoDir = raw.repoDir.trim();
	}

	let targetScore: number | undefined;
	if (raw.targetScore !== undefined) {
		if (typeof raw.targetScore !== "number" || !Number.isFinite(raw.targetScore)) {
			throw new RecoverableToolError("task.optimize.targetScore must be a finite number.");
		}
		targetScore = raw.targetScore;
	}

	let minDelta = DEFAULT_OPTIMIZE_MIN_DELTA;
	if (raw.minDelta !== undefined) {
		if (typeof raw.minDelta !== "number" || !Number.isFinite(raw.minDelta) || raw.minDelta < 0) {
			throw new RecoverableToolError("task.optimize.minDelta must be a non-negative finite number.");
		}
		minDelta = raw.minDelta;
	}

	const maxPlateau = boundedInteger(raw.maxPlateau, "task.optimize.maxPlateau", DEFAULT_OPTIMIZE_MAX_PLATEAU, 2, 10);
	const maxPivots = boundedInteger(raw.maxPivots, "task.optimize.maxPivots", DEFAULT_OPTIMIZE_MAX_PIVOTS, 0, 2);
	const evalTimeoutSec = boundedInteger(
		raw.evalTimeoutSec,
		"task.optimize.evalTimeoutSec",
		DEFAULT_OPTIMIZE_EVAL_TIMEOUT_SEC,
		5,
		600,
	);

	return {
		evalCommand,
		direction: direction as OptimizeDirection,
		immutablePaths,
		...(mutablePaths ? { mutablePaths } : {}),
		...(repoDir ? { repoDir } : {}),
		...(targetScore !== undefined ? { targetScore } : {}),
		minDelta,
		maxPlateau,
		maxPivots,
		evalTimeoutSec,
	};
}

/** Validate a budget object; positive numbers only. Returns `undefined` when it carries nothing. */
export function normalizeTaskBudget(budget: unknown): Partial<TaskBudget> | undefined {
	if (budget === undefined || budget === null) return undefined;
	if (!isPlainObject(budget)) throw new RecoverableToolError("budget must be an object with steps and/or usd.");
	const next: Partial<TaskBudget> = {};
	for (const key of ["steps", "usd"] as const) {
		const value = budget[key];
		if (value === undefined) continue;
		if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
			throw new RecoverableToolError(`budget.${key} must be a positive number.`);
		}
		next[key] = value;
	}
	return Object.keys(next).length > 0 ? next : undefined;
}

/**
 * Pure validation of one task contract (spec 052, D2/D10; spec 076, D6). Throws
 * `RecoverableToolError` with a message the model (or the person editing an event file) can act on;
 * has no I/O, which is what lets the events subsystem call it at admission time without depending
 * on the task store.
 */
export function validateTaskContractInput(input: unknown): TaskCreateInput {
	if (!isPlainObject(input)) throw new RecoverableToolError("task must be an object with title, goal and dod.");
	const title = requiredText(input.title, "title");
	const goal = requiredText(input.goal, "goal");

	let mode: TaskMode = "standard";
	if (input.mode !== undefined) {
		if (typeof input.mode !== "string" || !(VALID_MODES as readonly string[]).includes(input.mode)) {
			throw new RecoverableToolError(`task.mode must be one of: ${VALID_MODES.join(", ")}.`);
		}
		mode = input.mode as TaskMode;
	}

	let optimize: OptimizeCreateInput | undefined;
	if (mode === "optimize") {
		optimize = validateOptimizeInput(input.optimize);
	} else if (input.optimize !== undefined) {
		throw new RecoverableToolError('task.optimize is only allowed when mode is "optimize".');
	}

	const dod =
		mode === "optimize"
			? typeof input.dod === "string" && input.dod.trim()
				? input.dod.trim()
				: undefined
			: requiredText(input.dod, "dod");

	const rawItems = input.items;
	let items: Array<{ text: string }> | undefined;
	if (rawItems !== undefined) {
		if (!Array.isArray(rawItems)) throw new RecoverableToolError("task.items must be an array of { text }.");
		items = rawItems.map((entry, index) => {
			if (!isPlainObject(entry)) throw new RecoverableToolError(`task.items[${index}] must be an object with text.`);
			return { text: requiredText(entry.text, `items[${index}].text`) };
		});
	}

	if (mode !== "optimize") {
		const body = renderStandardTaskBody({ title, goal, dod: dod!, items, mode });
		const badDod = uncheckedTaskAcceptanceItems(body).find((item) => item.startsWith("DoD has no checklist items"));
		if (badDod) throw new RecoverableToolError(badDod);
	}

	return {
		title,
		goal,
		...(dod !== undefined ? { dod } : {}),
		items,
		budget: normalizeTaskBudget(input.budget),
		...(mode !== "standard" ? { mode } : {}),
		...(optimize ? { optimize } : {}),
	};
}
