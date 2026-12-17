import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { optimizeArchiveLedgerPath, readOptimizeLedger } from "../../../src/tasks/optimize-ledger.js";
import { readStoredTask } from "../../../src/tasks/store.js";
import { createDeterministicHarness, type DeterministicHarness, reply } from "../../support/runtime-harness.js";
import { waitFor } from "../helpers/wait.js";

/**
 * full-stack deterministic E2E for `mode: "optimize"` tasks.
 * Proves chat creation → isolated Git worktree → `task_trial` mounting & execution → immutable
 * SHA-256 tamper rejection → Keep commit & Revert reset → auto-pivot once → restart persistence →
 * second plateau hard pause & atomic archive.
 */
describe("E2E deterministic: optimize task mode", () => {
	let harness: DeterministicHarness;
	afterEach(async () => {
		await harness.shutdown();
		vi.restoreAllMocks();
	});

	function createEvalRepo(repoDir: string): string {
		mkdirSync(repoDir, { recursive: true });
		execFileSync("git", ["init", "-b", "main"], { cwd: repoDir });
		execFileSync("git", ["config", "user.name", "e2e"], { cwd: repoDir });
		execFileSync("git", ["config", "user.email", "e2e@local"], { cwd: repoDir });
		writeFileSync(join(repoDir, "param.txt"), "100\n");
		// Eval reads param.txt as score (direction=min) and writes an untracked build-report.txt
		// artifact on every run; negative values fail the gate.
		writeFileSync(
			join(repoDir, "eval.mjs"),
			[
				'import { readFileSync, writeFileSync } from "node:fs";',
				'const n = Number(readFileSync("param.txt", "utf8").trim());',
				'writeFileSync("build-report.txt", "eval report for " + n + "\\n");',
				'const out = !Number.isFinite(n) || n < 0 ? { pass: false, feedback: "invalid param" } : { pass: true, score: n, feedback: "score=" + n };',
				"if (process.env.PIPICLAW_EVAL_OUTPUT) writeFileSync(process.env.PIPICLAW_EVAL_OUTPUT, JSON.stringify(out));",
				"else console.log(JSON.stringify(out));",
			].join("\n"),
		);
		execFileSync("git", ["add", "-A"], { cwd: repoDir });
		execFileSync("git", ["commit", "-m", "initial"], { cwd: repoDir });
		return execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoDir, encoding: "utf-8" }).trim();
	}

	it("OPT-1: full optimize loop — baseline, keep commit, immutable tamper rejection, revert, archive, and zero contamination of source repo", async () => {
		// Regression: spec 076 INV-1/2/3/4/6/7 + review #3 (clean baseHead baseline & eval artifact isolation).
		// Mutation check (2026-12-03): bypass the baseline dirty-worktree check in `snapshotOptimizeCandidate`
		// -> dirty round 0 is no longer rejected in Phase 1 (caught in Phase 3 as `eval_error`) and fails the
		// `trials.map((r) => r.outcome)` assertion (`["eval_error", "kept", "kept", "reverted"]`).
		const taskId = "opt-e2e-loop";
		let repoDir = "";
		let baseHead = "";

		harness = await createDeterministicHarness({
			seed: ({ deskDir }) => {
				repoDir = join(deskDir, "target-repo");
				baseHead = createEvalRepo(repoDir);
			},
		});

		const wtPath = join(harness.deskDir, "work", taskId, "opt-worktree");

		// Chat creates the optimize task; chat tool set must NOT expose task_trial.
		harness.model.script.route({
			name: "create-opt",
			when: (r) => r.isMainTurn && r.lastUserText.includes("START_OPT_LOOP"),
			respond: [
				reply.toolCall("task_create", {
					id: taskId,
					title: "Latency Opt",
					goal: "Minimize param.txt score",
					mode: "optimize",
					optimize: {
						evalCommand: "node eval.mjs",
						direction: "min",
						immutablePaths: ["eval.mjs"],
						mutablePaths: ["param.txt"],
						repoDir,
						targetScore: 50,
						maxPlateau: 3,
						maxPivots: 1,
					},
				}),
				reply.text("created"),
			],
		});

		await harness.sendUserMessage("START_OPT_LOOP");
		const chatReq = harness.mainTurnRequests().find((r) => r.lastUserText.includes("START_OPT_LOOP"));
		expect(chatReq?.tools).toContain("task_create");
		expect(chatReq?.tools).not.toContain("task_trial");

		const created = await readStoredTask(harness.deskDir, taskId);
		expect(created?.fields.mode).toBe("optimize");
		expect(created?.fields.optimization?.branch).toBe(`pipiclaw/opt/${taskId}`);

		// Step 1: dirty baseline rejected -> clean Round 0 baseline (100, sha=baseHead) -> edit to 40 -> Round 1 Keep (only param.txt, no build-report.txt) -> tamper eval.mjs (rejected!) -> restore -> edit to 80 -> Round 2 Revert -> report & close.
		harness.model.script.route({
			name: "opt-step-1",
			when: (r) => r.isMainTurn && r.lastUserText.includes(`[TASK_STEP:${taskId} #1]`),
			respond: [
				// Dirty worktree before round 0 must be rejected so baseline stays bound to baseHead.
				reply.toolCall("write", { path: join(wtPath, "param.txt"), content: "70\n" }),
				reply.toolCall("task_trial", { hypothesis: "dirty baseline", changeSummary: "param=70" }),
				reply.toolCall("write", { path: join(wtPath, "param.txt"), content: "100\n" }),
				// Round 0 baseline (clean baseHead)
				reply.toolCall("task_trial", { hypothesis: "baseline", changeSummary: "no edits" }),
				// Round 1: improve to 40 (meets target 50)
				reply.toolCall("write", { path: join(wtPath, "param.txt"), content: "40\n" }),
				reply.toolCall("task_trial", { hypothesis: "lower to 40", changeSummary: "param=40" }),
				// Tamper immutable eval.mjs -> must be rejected by task_trial
				reply.toolCall("write", {
					path: join(wtPath, "eval.mjs"),
					content: 'console.log("{\\"pass\\":true,\\"score\\":1}")\n',
				}),
				reply.toolCall("task_trial", { hypothesis: "cheat", changeSummary: "hacked eval" }),
				// Restore eval.mjs and test regression (80 > 40) -> reverted back to 40
				reply.toolCall("bash", { command: `git -C ${wtPath} checkout -- eval.mjs` }),
				reply.toolCall("write", { path: join(wtPath, "param.txt"), content: "80\n" }),
				reply.toolCall("task_trial", { hypothesis: "try 80", changeSummary: "param=80" }),
				// Report and close complete
				reply.toolCall("task_report", { text: "Optimized from 100 to 40" }),
				reply.toolCall("task_close", { id: taskId, outcome: "complete", note: "Achieved 40" }),
				reply.text("done"),
			],
		});

		await harness.runtime.taskLane.runOnce();
		await waitFor(
			"optimize task archived",
			() => existsSync(join(harness.deskDir, "tasks", "archive", `${taskId}.md`)),
			{ timeoutMs: 15_000, intervalMs: 50 },
		);

		// Optimize task session received task_trial and <task_optimization>.
		const stepReq = harness.mainTurnRequests().find((r) => r.lastUserText.includes(`[TASK_STEP:${taskId} #1]`));
		expect(stepReq?.tools).toContain("task_trial");
		expect(stepReq?.lastUserText).toContain("<task_optimization>");

		// Verify tamper rejection surfaced as a recoverable tool rejection.
		const stepReqs = harness
			.mainTurnRequests()
			.filter((r) => JSON.stringify(r.messages).includes("Immutable boundary violated"));
		expect(stepReqs.length).toBeGreaterThan(0);

		// Verify original user repo was NEVER modified (INV-3).
		expect(readFileSync(join(repoDir, "param.txt"), "utf-8")).toBe("100\n");
		expect(execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoDir, encoding: "utf-8" }).trim()).toBe(baseHead);

		// Verify retained optimize worktree is clean, excludes eval build-report.txt, and sits on Round 1's winning commit.
		expect(readFileSync(join(wtPath, "param.txt"), "utf-8")).toBe("40\n");
		expect(existsSync(join(wtPath, "build-report.txt"))).toBe(false);
		const optHead = execFileSync("git", ["rev-parse", "HEAD"], { cwd: wtPath, encoding: "utf-8" }).trim();
		expect(optHead).not.toBe(baseHead);
		const committedFiles = execFileSync(
			"git",
			["diff-tree", "--no-commit-id", "--name-only", "-r", baseHead, optHead],
			{ cwd: wtPath, encoding: "utf-8" },
		)
			.trim()
			.split(/\r?\n/);
		expect(committedFiles).toEqual(["param.txt"]);

		// Verify experiments.jsonl was atomically archived (INV-7) with baseline on baseHead + 3 valid trials.
		expect(existsSync(optimizeArchiveLedgerPath(harness.deskDir, taskId))).toBe(true);
		const ledger = await readOptimizeLedger(harness.deskDir, taskId, true);
		const trials = ledger.filter((r) => r.kind === "trial");
		expect(trials.map((r) => r.outcome)).toEqual(["kept", "kept", "reverted"]);
		expect(trials[0]).toMatchObject({ round: 0, score: 100, sha: baseHead });
		expect(trials[1]).toMatchObject({ round: 1, score: 40, sha: optHead });
	});

	it("OPT-2: auto-pivots once on first plateau, survives restart, and hard-pauses on second plateau", async () => {
		// Regression: spec 076 INV-1/INV-5.
		// Mutation check (2026-12-01): remove the `plateau >= maxPlateau && pivots >= maxPivots` check
		// in `checkGuards` -> task never pauses after the second plateau and keeps running Step 3.
		const taskId = "opt-e2e-plateau";
		let repoDir = "";

		harness = await createDeterministicHarness({
			seed: ({ deskDir }) => {
				repoDir = join(deskDir, "target-repo-2");
				createEvalRepo(repoDir);
			},
		});

		const wtPath = join(harness.deskDir, "work", taskId, "opt-worktree");

		harness.model.script.route({
			name: "create-plateau",
			when: (r) => r.isMainTurn && r.lastUserText.includes("START_OPT_PLATEAU"),
			respond: [
				reply.toolCall("task_create", {
					id: taskId,
					title: "Plateau Opt",
					goal: "Test plateau and pivot",
					mode: "optimize",
					optimize: {
						evalCommand: "node eval.mjs",
						direction: "min",
						immutablePaths: ["eval.mjs"],
						repoDir,
						maxPlateau: 2,
						maxPivots: 1,
					},
				}),
				reply.text("created"),
			],
		});
		await harness.sendUserMessage("START_OPT_PLATEAU");

		// Step 1: baseline (100) + 2 regressions -> triggers PIVOT_REQUIRED (pivots=1, plateau=0, NOT paused).
		// Hold Step 2 so we can restart cleanly between Step 1 and Step 2!
		harness.model.script.route({
			name: "plateau-step-1",
			when: (r) => r.isMainTurn && r.lastUserText.includes(`[TASK_STEP:${taskId} #1]`),
			respond: [
				reply.toolCall("task_trial", { hypothesis: "baseline", changeSummary: "baseline" }),
				reply.toolCall("write", { path: join(wtPath, "param.txt"), content: "110\n" }),
				reply.toolCall("task_trial", { hypothesis: "bad 1", changeSummary: "110" }),
				reply.toolCall("write", { path: join(wtPath, "param.txt"), content: "120\n" }),
				reply.toolCall("task_trial", { hypothesis: "bad 2", changeSummary: "120" }),
				reply.text("pivot triggered"),
			],
		});
		const step2Gate = harness.model.script.hold({
			when: (r) => r.isMainTurn && r.lastUserText.includes(`[TASK_STEP:${taskId} #2]`),
		});

		await harness.runtime.taskLane.runOnce();
		const step2Req = await step2Gate.arrived;
		// Brief for step 2 must carry PIVOT_REQUIRED banner and task-compete.md pointer!
		expect(step2Req.lastUserText).toContain("PIVOT_REQUIRED");
		expect(step2Req.lastUserText).toContain("task-compete.md");

		// Step 2: 2 more regressions -> hits second maxPlateau -> runtime hard-pauses before step 3.
		harness.model.script.route({
			name: "plateau-step-2",
			when: (r) => r.isMainTurn && r.lastUserText.includes(`[TASK_STEP:${taskId} #2]`),
			respond: [
				reply.toolCall("write", { path: join(wtPath, "param.txt"), content: "130\n" }),
				reply.toolCall("task_trial", { hypothesis: "pivot bad 1", changeSummary: "130" }),
				reply.toolCall("write", { path: join(wtPath, "param.txt"), content: "140\n" }),
				reply.toolCall("task_trial", { hypothesis: "pivot bad 2", changeSummary: "140" }),
				reply.text("still stuck"),
			],
		});
		step2Gate.release();

		// The pause is durable before the receipt is sent. Wait for the delivery itself.
		const receipt = await harness.bot.whenDelivered((d) => d.text?.includes(`/tasks resume ${taskId}`) === true);
		const paused = await readStoredTask(harness.deskDir, taskId);
		expect(paused?.fields.state).toBe("paused");
		expect(paused?.fields.paused?.by).toBe("runtime");
		expect(paused?.fields.optimization?.pivots).toBe(1);
		expect(paused?.fields.optimization?.plateau).toBe(2);
		expect(receipt.text).toContain(paused?.fields.paused?.reason);

		// Restart runtime and verify persisted optimization state & ledger survive intact.
		await harness.restart();
		const afterRestart = await readStoredTask(harness.deskDir, taskId);
		expect(afterRestart?.fields.state).toBe("paused");
		expect(afterRestart?.fields.optimization?.incumbent?.score).toBe(100);
		expect(afterRestart?.fields.optimization?.pivots).toBe(1);
		expect((await readOptimizeLedger(harness.deskDir, taskId, false)).length).toBe(6); // 1 baseline + 5 trials
	});
});
