import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createExecutor } from "../src/executor.js";
import { RecoverableToolError } from "../src/shared/recoverable-error.js";
import { createTaskDocument } from "../src/tasks/create.js";
import {
	createOptimizeCommitObject,
	prepareOptimizeWorktree,
	snapshotImmutableHashes,
	snapshotOptimizeCandidate,
} from "../src/tasks/optimize-git.js";
import { appendOptimizeRecord, readOptimizeLedger } from "../src/tasks/optimize-ledger.js";
import { pauseTask, readStoredTask, reconcileTaskState } from "../src/tasks/store.js";
import { runTaskTrial } from "../src/tools/task-manage/trial-tool.js";
import { testManagers } from "./helpers/background-runtime.js";
import { useTempDirs } from "./helpers/fixtures.js";

const makeTempDir = useTempDirs("pipiclaw-opt-trial-");

function initScoreRepo(repoDir: string, evalScript: string): string {
	mkdirSync(repoDir, { recursive: true });
	execFileSync("git", ["init", "-b", "main"], { cwd: repoDir });
	execFileSync("git", ["config", "user.name", "test"], { cwd: repoDir });
	execFileSync("git", ["config", "user.email", "test@local"], { cwd: repoDir });
	writeFileSync(join(repoDir, "score.txt"), "10\n");
	writeFileSync(join(repoDir, "eval.mjs"), evalScript);
	execFileSync("git", ["add", "-A"], { cwd: repoDir });
	execFileSync("git", ["commit", "-m", "initial"], { cwd: repoDir });
	return execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoDir, encoding: "utf-8" }).trim();
}

function makeTrialOptions(deskDir: string, taskId: string) {
	return {
		...testManagers(taskId, deskDir),
		desk: taskId,
		deskDir,
		channelId: "dingtalk:dm:opt",
		executor: createExecutor(),
		session: {
			taskId,
			mode: "optimize" as const,
			seq: () => 1,
			intent: () => ({ reports: 0 }),
			report: async () => ({ id: "report-1", delivered: false }),
		},
	};
}

describe("task_trial reliability, boundary integrity, and crash reconciliation", () => {
	it("releases the task lock while evalCommand runs so pause is not stuck behind the benchmark", async () => {
		// `/tasks pause` and other task writes share `withTaskMutation`. Holding it across
		// evalCommand (up to 600s) freezes them until the benchmark exits. Mutation check
		// (2026-12-02): moving `runOptimizeEval` inside the first lock makes this pause stay
		// "blocked" and the assertion below go red.
		const root = makeTempDir();
		const deskDir = join(root, "desk");
		const repoDir = join(root, "repo");
		const started = join(root, "eval-started");
		const release = join(root, "eval-release");
		mkdirSync(deskDir, { recursive: true });
		initScoreRepo(repoDir, "console.log(JSON.stringify({ pass: true, score: 10 }));\n");
		const executor = createExecutor();
		const taskId = "opt-lock";
		const wt = await prepareOptimizeWorktree(executor, { deskDir, taskId, repoDir });
		const immutableHashes = await snapshotImmutableHashes(wt.worktreePath, ["eval.mjs"]);
		await appendOptimizeRecord(deskDir, taskId, {
			kind: "baseline",
			baseHead: wt.baseHead,
			branch: wt.branch,
			worktreePath: wt.worktreePath,
			immutableHashes,
		});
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
				repoRoot: wt.repoRoot,
				worktreePath: wt.worktreePath,
				branch: wt.branch,
				baseHead: wt.baseHead,
				direction: "min",
				minDelta: 0,
				maxPlateau: 2,
				maxPivots: 1,
				evalCommand: `: > ${JSON.stringify(started)}; while [ ! -f ${JSON.stringify(release)} ]; do sleep 0.015; done; printf '{"pass":true,"score":1}\\n' > "$PIPICLAW_EVAL_OUTPUT"`,
				evalTimeoutSec: 30,
				immutablePaths: ["eval.mjs"],
				trials: { total: 0, kept: 0, reverted: 0, evalErrors: 0 },
				plateau: 0,
				pivots: 0,
			},
		});

		const trial = runTaskTrial(makeTrialOptions(deskDir, taskId), {
			hypothesis: "baseline",
			changeSummary: "no edit yet",
		});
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

	it("binds baseline to clean baseHead, excludes eval build-report.txt from winning commits, and rejects post-eval mutation", async () => {
		// Regression: review finding #3 — (1) dirty edits before round 0 were recorded as baseline
		// and created an extra commit; (2) eval scripts writing untracked build-report.txt got swept
		// into winning commits via post-eval `git add -A` despite `mutablePaths: ["score.txt"]`;
		// (3) eval scripts mutating tracked/candidate files during evaluation broke score<->commit binding.
		const root = makeTempDir();
		const deskDir = join(root, "desk");
		const repoDir = join(root, "repo");
		mkdirSync(deskDir, { recursive: true });
		const mutateFlag = join(root, "mutate-during-eval.flag");
		const evalScript = [
			'import { existsSync, readFileSync, writeFileSync } from "node:fs";',
			'const n = Number(readFileSync("score.txt", "utf8").trim());',
			'writeFileSync("build-report.txt", "report for " + n + "\\n");',
			`if (existsSync(${JSON.stringify(mutateFlag)})) writeFileSync("score.txt", "999\\n");`,
			"writeFileSync(process.env.PIPICLAW_EVAL_OUTPUT, JSON.stringify({ pass: true, score: n }));",
		].join("\n");
		const baseHead = initScoreRepo(repoDir, evalScript);
		const executor = createExecutor();
		const taskId = "opt-binding";
		const wt = await prepareOptimizeWorktree(executor, { deskDir, taskId, repoDir });
		const immutableHashes = await snapshotImmutableHashes(wt.worktreePath, ["eval.mjs"]);
		await appendOptimizeRecord(deskDir, taskId, {
			kind: "baseline",
			baseHead: wt.baseHead,
			branch: wt.branch,
			worktreePath: wt.worktreePath,
			immutableHashes,
		});
		await createTaskDocument({
			deskDir,
			id: taskId,
			input: { title: "Binding", goal: "Minimize score.txt", mode: "optimize" },
			channel: "dingtalk:dm:opt",
			optimization: {
				repoRoot: wt.repoRoot,
				worktreePath: wt.worktreePath,
				branch: wt.branch,
				baseHead: wt.baseHead,
				direction: "min",
				minDelta: 0,
				maxPlateau: 3,
				maxPivots: 1,
				evalCommand: "node eval.mjs",
				evalTimeoutSec: 30,
				immutablePaths: ["eval.mjs"],
				mutablePaths: ["score.txt"],
				trials: { total: 0, kept: 0, reverted: 0, evalErrors: 0 },
				plateau: 0,
				pivots: 0,
			},
		});

		const opts = makeTrialOptions(deskDir, taskId);

		// Round 0 locks baselineScore=10 on clean baseHead with no new commit and excludes eval's build-report.txt.
		await runTaskTrial(opts, { hypothesis: "baseline", changeSummary: "clean baseHead" });
		const afterR0 = (await readStoredTask(deskDir, taskId))!.fields.optimization!;
		expect(afterR0.baselineScore).toBe(10);
		expect(afterR0.incumbent?.sha).toBe(baseHead);
		expect(existsSync(join(wt.worktreePath, "build-report.txt"))).toBe(false);

		// Round 1 improves score.txt to 5; eval writes untracked build-report.txt which must NOT enter the winning commit.
		writeFileSync(join(wt.worktreePath, "score.txt"), "5\n");
		await runTaskTrial(opts, { hypothesis: "lower to 5", changeSummary: "score=5" });
		const afterR1 = (await readStoredTask(deskDir, taskId))!.fields.optimization!;
		expect(afterR1.incumbent?.score).toBe(5);
		expect(afterR1.incumbent?.sha).not.toBe(baseHead);
		expect(existsSync(join(wt.worktreePath, "build-report.txt"))).toBe(false);
		const committedFiles = execFileSync(
			"git",
			["diff-tree", "--no-commit-id", "--name-only", "-r", afterR1.incumbent!.sha],
			{ cwd: wt.worktreePath, encoding: "utf-8" },
		)
			.trim()
			.split("\n");
		expect(committedFiles).toEqual(["score.txt"]);

		// If eval mutates a tracked file during evaluation, trial is rejected as eval_error
		// and incumbent stays at round 1's SHA.
		writeFileSync(mutateFlag, "");
		writeFileSync(join(wt.worktreePath, "score.txt"), "2\n");
		const r2 = await runTaskTrial(opts, { hypothesis: "mutated during eval", changeSummary: "score=2" });
		expect(r2.notice).toContain("EVAL_ERROR");
		const afterR2 = (await readStoredTask(deskDir, taskId))!.fields.optimization!;
		expect(afterR2.incumbent?.sha).toBe(afterR1.incumbent?.sha);
		expect(afterR2.trials.evalErrors).toBe(1);
	});

	it("reconciles Git branch, experiments.jsonl, and task state after crashes mid-commit or mid-revert", async () => {
		// Regression: review finding #3 — crashing after appending to experiments.jsonl but before
		// updating Git ref and tasks/<id>.md caused duplicate rounds, lost commits, or orphaned HEADs.
		const root = makeTempDir();
		const deskDir = join(root, "desk");
		const repoDir = join(root, "repo");
		mkdirSync(deskDir, { recursive: true });
		const baseHead = initScoreRepo(repoDir, "// unused; evalCommand uses shell printf\n");
		const executor = createExecutor();
		const taskId = "opt-reconcile";
		const wt = await prepareOptimizeWorktree(executor, { deskDir, taskId, repoDir });
		const immutableHashes = await snapshotImmutableHashes(wt.worktreePath, ["eval.mjs"]);
		await appendOptimizeRecord(deskDir, taskId, {
			kind: "baseline",
			baseHead: wt.baseHead,
			branch: wt.branch,
			worktreePath: wt.worktreePath,
			immutableHashes,
		});
		await createTaskDocument({
			deskDir,
			id: taskId,
			input: { title: "Reconcile", goal: "Recover across crash windows", mode: "optimize" },
			channel: "dingtalk:dm:opt",
			optimization: {
				repoRoot: wt.repoRoot,
				worktreePath: wt.worktreePath,
				branch: wt.branch,
				baseHead: wt.baseHead,
				direction: "min",
				minDelta: 0,
				maxPlateau: 3,
				maxPivots: 1,
				evalCommand: 'printf \'{"pass":true,"score":%s}\\n\' "$(cat score.txt)" > "$PIPICLAW_EVAL_OUTPUT"',
				evalTimeoutSec: 30,
				immutablePaths: ["eval.mjs"],
				mutablePaths: ["score.txt"],
				trials: { total: 0, kept: 0, reverted: 0, evalErrors: 0 },
				plateau: 0,
				pivots: 0,
			},
		});

		const opts = makeTrialOptions(deskDir, taskId);
		// Lock baseline (round 0).
		await runTaskTrial(opts, { hypothesis: "baseline", changeSummary: "clean" });

		// Simulate crash right after Step 2 (commit-tree + appendOptimizeRecord for round 1 kept),
		// BEFORE Step 3 (syncOptimizeWorktree) and Step 4 (commitTask).
		writeFileSync(join(wt.worktreePath, "score.txt"), "6\n");
		const candidate = await snapshotOptimizeCandidate(executor, {
			worktreePath: wt.worktreePath,
			incumbentSha: baseHead,
			immutablePaths: ["eval.mjs"],
			baselineHashes: immutableHashes,
			mutablePaths: ["score.txt"],
			tempDir: join(deskDir, "work", taskId),
			baseline: false,
		});
		const keptSha = await createOptimizeCommitObject(executor, {
			worktreePath: wt.worktreePath,
			treeSha: candidate.treeSha,
			parentSha: baseHead,
			taskId,
			round: 1,
			score: 6,
		});
		writeFileSync(join(wt.worktreePath, "build-report.txt"), "leftover\n");
		await appendOptimizeRecord(deskDir, taskId, {
			kind: "trial",
			round: 1,
			hypothesis: "crashed keep",
			changeSummary: "score=6",
			outcome: "kept",
			score: 6,
			deltaFromIncumbent: -4,
			sha: keptSha,
			durationMs: 25,
		});

		// Pre-reconcile: branch is still at baseHead and task state still says total=1.
		expect(execFileSync("git", ["rev-parse", "HEAD"], { cwd: wt.worktreePath, encoding: "utf-8" }).trim()).toBe(
			baseHead,
		);
		expect((await readStoredTask(deskDir, taskId))?.fields.optimization?.trials.total).toBe(1);

		// Boot reconciliation aligns Git branch/worktree AND task frontmatter to round 1.
		expect(await reconcileTaskState(deskDir, taskId, 0, new Date(), executor)).toBe(true);
		expect(execFileSync("git", ["rev-parse", "HEAD"], { cwd: wt.worktreePath, encoding: "utf-8" }).trim()).toBe(
			keptSha,
		);
		expect(readFileSync(join(wt.worktreePath, "score.txt"), "utf-8")).toBe("6\n");
		expect(existsSync(join(wt.worktreePath, "build-report.txt"))).toBe(false);
		const afterKeepReconcile = (await readStoredTask(deskDir, taskId))!.fields.optimization!;
		expect(afterKeepReconcile.trials).toEqual({ total: 2, kept: 2, reverted: 0, evalErrors: 0 });
		expect(afterKeepReconcile.incumbent).toMatchObject({ round: 1, score: 6, sha: keptSha });

		// Simulate crash after Step 2 on a reverted round 2 (worktree dirty + ledger appended, frontmatter lagged).
		writeFileSync(join(wt.worktreePath, "score.txt"), "99\n");
		writeFileSync(join(wt.worktreePath, "junk.txt"), "dirty\n");
		await appendOptimizeRecord(deskDir, taskId, {
			kind: "trial",
			round: 2,
			hypothesis: "crashed revert",
			changeSummary: "score=99",
			outcome: "reverted",
			score: 99,
			deltaFromIncumbent: 93,
			durationMs: 20,
		});
		expect(await reconcileTaskState(deskDir, taskId, 0, new Date(), executor)).toBe(true);
		expect(readFileSync(join(wt.worktreePath, "score.txt"), "utf-8")).toBe("6\n");
		expect(existsSync(join(wt.worktreePath, "junk.txt"))).toBe(false);
		const afterRevertReconcile = (await readStoredTask(deskDir, taskId))!.fields.optimization!;
		expect(afterRevertReconcile.trials).toEqual({ total: 3, kept: 2, reverted: 1, evalErrors: 0 });
		expect(afterRevertReconcile.plateau).toBe(1);

		// Next real trial proceeds cleanly as round 3 without duplicating any round numbers.
		writeFileSync(join(wt.worktreePath, "score.txt"), "4\n");
		await runTaskTrial(opts, { hypothesis: "post-recovery win", changeSummary: "score=4" });
		const ledgerTrials = (await readOptimizeLedger(deskDir, taskId, false)).filter((r) => r.kind === "trial");
		expect(ledgerTrials.map((t) => t.round)).toEqual([0, 1, 2, 3]);
		expect((await readStoredTask(deskDir, taskId))?.fields.optimization?.incumbent?.score).toBe(4);
	});
});
