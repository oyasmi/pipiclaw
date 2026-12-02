import { readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { CommandTerminatedError, createExecutor } from "../src/executor.js";
import {
	OPTIMIZE_EVAL_MAX_FEEDBACK_CHARS,
	OPTIMIZE_EVAL_MAX_METRICS,
	parseOptimizeEvalOutput,
	runOptimizeEval,
} from "../src/tasks/optimize-eval.js";
import { useTempDirs } from "./helpers/fixtures.js";

const makeTempDir = useTempDirs("pipiclaw-opt-eval-");

describe("optimize-eval dual-channel protocol", () => {
	it("prefers PIPICLAW_EVAL_OUTPUT over stdout, falls back to last stdout line, and enforces caps", () => {
		const bigFeedback = "x".repeat(OPTIMIZE_EVAL_MAX_FEEDBACK_CHARS + 200);
		const manyMetrics = Object.fromEntries(Array.from({ length: 24 }, (_, i) => [`m${i}`, i]));

		const fromFile = parseOptimizeEvalOutput(
			JSON.stringify({ pass: true, score: 42.5, metrics: manyMetrics, feedback: bigFeedback }),
			'noise\n{"pass":true,"score":999}',
		);
		expect(fromFile.ok).toBe(true);
		if (fromFile.ok && fromFile.pass) {
			expect(fromFile.score).toBe(42.5);
			expect(Object.keys(fromFile.metrics ?? {})).toHaveLength(OPTIMIZE_EVAL_MAX_METRICS);
			expect((fromFile.feedback ?? "").length).toBeLessThanOrEqual(OPTIMIZE_EVAL_MAX_FEEDBACK_CHARS);
		}

		const fromStdout = parseOptimizeEvalOutput(
			undefined,
			'running benchmark...\nprogress 50%\n{"pass":false,"score":88,"feedback":"regression"}\n',
		);
		expect(fromStdout).toEqual({ ok: true, pass: false, score: 88, feedback: "regression" });

		expect(parseOptimizeEvalOutput(undefined, "not json at all").ok).toBe(false);
		expect(parseOptimizeEvalOutput('{"pass":true}', "").ok).toBe(false);
		expect(parseOptimizeEvalOutput('{"score":10}', "").ok).toBe(false);
	});

	it("runs evalCommand with env injection, cleans temp output, and classifies exit/timeout faults", async () => {
		const dir = makeTempDir();
		const executor = createExecutor();

		const passed = await runOptimizeEval(executor, {
			worktreePath: dir,
			taskId: "opt-1",
			round: 2,
			evalCommand:
				"node -e 'const fs=require(\"fs\"); fs.writeFileSync(process.env.PIPICLAW_EVAL_OUTPUT, JSON.stringify({pass:true,score:Number(process.env.PIPICLAW_OPT_ROUND),feedback:process.env.PIPICLAW_TASK_ID}))'",
			evalTimeoutSec: 15,
			tempDir: dir,
		});
		expect(passed).toMatchObject({ status: "passed", score: 2, feedback: "opt-1" });
		// Temp PIPICLAW_EVAL_OUTPUT file is removed after parsing.
		expect(readdirSync(dir).filter((f) => f.startsWith("eval-r"))).toEqual([]);

		const badExit = await runOptimizeEval(executor, {
			worktreePath: dir,
			taskId: "opt-1",
			round: 3,
			evalCommand: `node -e 'console.log(JSON.stringify({pass:true,score:1})); process.exit(1)'`,
			evalTimeoutSec: 15,
			tempDir: dir,
		});
		expect(badExit.status).toBe("eval_error");

		const timedOut = await runOptimizeEval(executor, {
			worktreePath: dir,
			taskId: "opt-1",
			round: 4,
			evalCommand: "sleep 5",
			evalTimeoutSec: 1,
			tempDir: dir,
		});
		expect(timedOut.status).toBe("eval_error");
		if (timedOut.status === "eval_error") expect(timedOut.reason).toContain("timed out");

		// External abort (pause/cancel/shutdown) must rethrow instead of corrupting the trial ledger as eval_error.
		const ac = new AbortController();
		setTimeout(() => ac.abort(), 50);
		await expect(
			runOptimizeEval(executor, {
				worktreePath: dir,
				taskId: "opt-1",
				round: 5,
				evalCommand: "sleep 5",
				evalTimeoutSec: 15,
				tempDir: dir,
				signal: ac.signal,
			}),
		).rejects.toBeInstanceOf(CommandTerminatedError);
	});
});
