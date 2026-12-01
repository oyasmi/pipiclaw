import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { CommandTerminatedError, type Executor } from "../executor.js";
import { errorMessage, truncate } from "../shared/text-utils.js";
import { isPlainObject } from "../shared/type-guards.js";

/**
 * Dual-channel standard JSON evaluation protocol for `optimize` tasks (spec 076, D8).
 *
 * Channel 1 (preferred): file written to `PIPICLAW_EVAL_OUTPUT`.
 * Channel 2 (fallback): last non-empty line of `stdout`.
 */

export const OPTIMIZE_EVAL_MAX_METRICS = 16;
export const OPTIMIZE_EVAL_MAX_FEEDBACK_CHARS = 1_000;
const STDERR_TAIL_CHARS = 600;

export type OptimizeEvalMetrics = Record<string, number | string | boolean>;

export type ParsedOptimizeEval =
	| {
			ok: true;
			pass: true;
			score: number;
			metrics?: OptimizeEvalMetrics;
			feedback?: string;
	  }
	| {
			ok: true;
			pass: false;
			score?: number;
			metrics?: OptimizeEvalMetrics;
			feedback?: string;
	  }
	| {
			ok: false;
			error: string;
	  };

export type OptimizeEvalRunResult =
	| {
			status: "passed";
			score: number;
			metrics?: OptimizeEvalMetrics;
			feedback?: string;
			durationMs: number;
	  }
	| {
			status: "failed_gate";
			score?: number;
			metrics?: OptimizeEvalMetrics;
			feedback?: string;
			durationMs: number;
	  }
	| {
			status: "eval_error";
			reason: string;
			exitCode?: number;
			stderrTail?: string;
			durationMs: number;
	  };

export interface RunOptimizeEvalOptions {
	worktreePath: string;
	taskId: string;
	round: number;
	evalCommand: string;
	evalTimeoutSec: number;
	tempDir: string;
	signal?: AbortSignal;
}

function tailText(text: string, maxChars: number): string | undefined {
	const trimmed = text.trim();
	if (!trimmed) return undefined;
	return trimmed.length <= maxChars ? trimmed : trimmed.slice(-maxChars);
}

function extractMetrics(raw: unknown): OptimizeEvalMetrics | undefined {
	if (!isPlainObject(raw)) return undefined;
	const metrics: OptimizeEvalMetrics = {};
	let count = 0;
	for (const [key, value] of Object.entries(raw)) {
		if (count >= OPTIMIZE_EVAL_MAX_METRICS) break;
		if (typeof value === "number" && Number.isFinite(value)) {
			metrics[key] = value;
			count++;
		} else if (typeof value === "string" || typeof value === "boolean") {
			metrics[key] = value;
			count++;
		}
	}
	return count > 0 ? metrics : undefined;
}

function parseEvalJsonText(rawText: string, source: string): ParsedOptimizeEval {
	let parsed: unknown;
	try {
		parsed = JSON.parse(rawText);
	} catch (error) {
		return { ok: false, error: `Invalid JSON from ${source}: ${errorMessage(error)}` };
	}
	if (!isPlainObject(parsed)) {
		return { ok: false, error: `Eval output from ${source} must be a JSON object.` };
	}
	if (typeof parsed.pass !== "boolean") {
		return { ok: false, error: `Eval output from ${source} is missing boolean field "pass".` };
	}
	const metrics = extractMetrics(parsed.metrics);
	const feedback =
		typeof parsed.feedback === "string" && parsed.feedback.trim()
			? truncate(parsed.feedback.trim(), OPTIMIZE_EVAL_MAX_FEEDBACK_CHARS)
			: undefined;

	if (parsed.pass === true) {
		if (typeof parsed.score !== "number" || !Number.isFinite(parsed.score)) {
			return { ok: false, error: `Eval output from ${source} has pass=true but missing finite numeric "score".` };
		}
		return {
			ok: true,
			pass: true,
			score: parsed.score,
			...(metrics ? { metrics } : {}),
			...(feedback ? { feedback } : {}),
		};
	}

	const score = typeof parsed.score === "number" && Number.isFinite(parsed.score) ? parsed.score : undefined;
	return {
		ok: true,
		pass: false,
		...(score !== undefined ? { score } : {}),
		...(metrics ? { metrics } : {}),
		...(feedback ? { feedback } : {}),
	};
}

/**
 * Parse eval output from the dual-channel protocol:
 * 1. `PIPICLAW_EVAL_OUTPUT` file text when present and non-empty;
 * 2. Otherwise the last non-empty line of `stdout`.
 */
export function parseOptimizeEvalOutput(fileText: string | undefined, stdout: string): ParsedOptimizeEval {
	if (fileText !== undefined && fileText.trim().length > 0) {
		return parseEvalJsonText(fileText.trim(), "PIPICLAW_EVAL_OUTPUT");
	}
	const lines = stdout
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter(Boolean);
	const lastLine = lines.at(-1);
	if (!lastLine) {
		return { ok: false, error: "Eval command produced neither PIPICLAW_EVAL_OUTPUT nor a JSON line on stdout." };
	}
	return parseEvalJsonText(lastLine, "stdout last line");
}

/** Execute the optimize eval command in `worktreePath` with `PIPICLAW_EVAL_OUTPUT` injection and strict timeout. */
export async function runOptimizeEval(
	executor: Executor,
	options: RunOptimizeEvalOptions,
): Promise<OptimizeEvalRunResult> {
	await mkdir(options.tempDir, { recursive: true });
	const outputPath = join(options.tempDir, `eval-r${options.round}-${randomBytes(4).toString("hex")}.json`);
	const startedAt = Date.now();
	try {
		const execResult = await executor.exec(options.evalCommand, {
			cwd: options.worktreePath,
			timeout: options.evalTimeoutSec,
			signal: options.signal,
			env: {
				PIPICLAW_EVAL_OUTPUT: outputPath,
				PIPICLAW_TASK_ID: options.taskId,
				PIPICLAW_OPT_ROUND: String(options.round),
			},
		});
		const durationMs = Date.now() - startedAt;
		const fileText = existsSync(outputPath) ? await readFile(outputPath, "utf-8").catch(() => undefined) : undefined;
		const parsed = parseOptimizeEvalOutput(fileText, execResult.stdout);
		if (!parsed.ok) {
			return {
				status: "eval_error",
				reason:
					execResult.code !== 0
						? `Eval command exited with code ${execResult.code}. ${parsed.error}`
						: parsed.error,
				exitCode: execResult.code,
				stderrTail: tailText(execResult.stderr, STDERR_TAIL_CHARS),
				durationMs,
			};
		}
		if (parsed.pass) {
			if (execResult.code !== 0) {
				return {
					status: "eval_error",
					reason: `Eval command exited with code ${execResult.code} despite reporting pass=true.`,
					exitCode: execResult.code,
					stderrTail: tailText(execResult.stderr, STDERR_TAIL_CHARS),
					durationMs,
				};
			}
			return {
				status: "passed",
				score: parsed.score,
				...(parsed.metrics ? { metrics: parsed.metrics } : {}),
				...(parsed.feedback ? { feedback: parsed.feedback } : {}),
				durationMs,
			};
		}
		return {
			status: "failed_gate",
			...(parsed.score !== undefined ? { score: parsed.score } : {}),
			...(parsed.metrics ? { metrics: parsed.metrics } : {}),
			...(parsed.feedback ? { feedback: parsed.feedback } : {}),
			durationMs,
		};
	} catch (error) {
		const durationMs = Date.now() - startedAt;
		if (error instanceof CommandTerminatedError) {
			return {
				status: "eval_error",
				reason:
					error.reason === "timeout"
						? `Eval command timed out after ${options.evalTimeoutSec}s.`
						: "Eval command was aborted.",
				stderrTail: tailText(error.stderr, STDERR_TAIL_CHARS),
				durationMs,
			};
		}
		return {
			status: "eval_error",
			reason: `Eval command failed to run: ${errorMessage(error)}`,
			durationMs,
		};
	} finally {
		await rm(outputPath, { force: true }).catch(() => undefined);
	}
}
