import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createExecutor } from "../src/executor.js";
import { RecoverableToolError } from "../src/shared/recoverable-error.js";
import { createTaskDocument } from "../src/tasks/create.js";
import { snapshotImmutableHashes } from "../src/tasks/optimize-git.js";
import { appendOptimizeRecord } from "../src/tasks/optimize-ledger.js";
import { pauseTask, readStoredTask } from "../src/tasks/store.js";
import { runTaskTrial } from "../src/tools/task-manage/trial-tool.js";
import { testManagers } from "./helpers/background-runtime.js";
import { useTempDirs } from "./helpers/fixtures.js";

const makeTempDir = useTempDirs("pipiclaw-opt-trial-");

describe("task_trial mutation lock", () => {
	it("releases the task lock while evalCommand runs so pause is not stuck behind the benchmark", async () => {
		// `/tasks pause` and other task writes share `withTaskMutation`. Holding it across
		// evalCommand (up to 600s) freezes them until the benchmark exits. Mutation check
		// (2026-12-02): moving `runOptimizeEval` inside the first lock makes this pause stay
		// "blocked" and the assertion below go red.
		const root = makeTempDir();
		const deskDir = join(root, "desk");
		const worktreePath = join(root, "worktree");
		const started = join(root, "eval-started");
		const release = join(root, "eval-release");
		mkdirSync(deskDir, { recursive: true });
		mkdirSync(worktreePath, { recursive: true });
		writeFileSync(join(worktreePath, "eval.js"), "immutable\n");
		const immutableHashes = await snapshotImmutableHashes(worktreePath, ["eval.js"]);
		const taskId = "opt-lock";
		await createTaskDocument({
			deskDir,
			id: taskId,
			input: {
				title: "Lock",
				goal: "Benchmark without holding the task lock",
				dod: "- [ ] open",
				mode: "optimize",
			},
			channel: "dingtalk:dm:opt",
			optimization: {
				repoRoot: root,
				worktreePath,
				branch: "pipiclaw/opt/opt-lock",
				baseHead: "a".repeat(40),
				direction: "min",
				minDelta: 0,
				maxPlateau: 2,
				maxPivots: 1,
				evalCommand: `node -e 'const fs=require("fs"); fs.writeFileSync(${JSON.stringify(started)}, ""); const timer=setInterval(()=>{ if(!fs.existsSync(${JSON.stringify(release)})) return; clearInterval(timer); fs.writeFileSync(process.env.PIPICLAW_EVAL_OUTPUT, JSON.stringify({pass:true,score:1})); }, 15)'`,
				evalTimeoutSec: 30,
				immutablePaths: ["eval.js"],
				trials: { total: 0, kept: 0, reverted: 0, evalErrors: 0 },
				plateau: 0,
				pivots: 0,
			},
		});
		await appendOptimizeRecord(deskDir, taskId, {
			kind: "baseline",
			baseHead: "a".repeat(40),
			branch: "pipiclaw/opt/opt-lock",
			worktreePath,
			immutableHashes,
		});

		const trial = runTaskTrial(
			{
				...testManagers("opt-lock", deskDir),
				desk: "opt-lock",
				deskDir,
				channelId: "dingtalk:dm:opt",
				executor: createExecutor(),
				session: {
					taskId,
					mode: "optimize",
					seq: () => 1,
					intent: () => ({ reports: 0 }),
					report: async () => ({ id: "report-1", delivered: false }),
				},
			},
			{ hypothesis: "baseline", changeSummary: "no edit yet" },
		);
		const settled = trial.then(
			() => "committed" as const,
			(error: unknown) => error,
		);
		try {
			const startedOrSettled = await Promise.race([
				new Promise<void>((resolve, reject) => {
					const timer = setTimeout(() => reject(new Error("eval command never started")), 10_000);
					const poll = () => {
						if (existsSync(started)) {
							clearTimeout(timer);
							resolve();
							return;
						}
						setTimeout(poll, 15);
					};
					poll();
				}),
				settled.then((value) => {
					throw value instanceof Error ? value : new Error(`trial settled early: ${String(value)}`);
				}),
			]);
			void startedOrSettled;
			const pause = pauseTask(deskDir, taskId, { by: "user", reason: "stop during benchmark" });
			const verdict = await Promise.race([
				pause.then(() => "paused" as const),
				new Promise<"blocked">((resolve) => setTimeout(() => resolve("blocked"), 1_000)),
			]);
			expect(verdict).toBe("paused");
			expect((await readStoredTask(deskDir, taskId))?.fields.state).toBe("paused");
		} finally {
			writeFileSync(release, "");
			await settled;
		}
		await expect(settled).resolves.toBeInstanceOf(RecoverableToolError);
	});
});
