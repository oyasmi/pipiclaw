import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { commitTaskArchive, recoverTaskArchives, taskArchiveCommitPath } from "../src/tasks/archive.js";
import { validateTaskContractInput } from "../src/tasks/contract-input.js";
import { createTaskDocument } from "../src/tasks/create.js";
import type { TaskFrontmatter, TaskOptimizationState } from "../src/tasks/frontmatter.js";
import { resetTaskLogAppenders } from "../src/tasks/loop-log.js";
import {
	appendOptimizeRecord,
	applyOptimizationTrial,
	optimizeArchiveLedgerPath,
	optimizeLedgerPath,
	readOptimizeLedger,
} from "../src/tasks/optimize-ledger.js";
import { checkGuards } from "../src/tasks/state.js";
import { pauseTask, readStoredTask, resumeTask } from "../src/tasks/store.js";
import { useTempDirs } from "./helpers/fixtures.js";

const makeTempDir = useTempDirs("pipiclaw-opt-state-");
afterEach(resetTaskLogAppenders);

function makeOptState(overrides: Partial<TaskOptimizationState> = {}): TaskOptimizationState {
	return {
		repoRoot: "/tmp/repo",
		worktreePath: "/tmp/wt",
		branch: "pipiclaw/opt/t1",
		baseHead: "aaa000",
		direction: "min",
		minDelta: 1,
		maxPlateau: 2,
		maxPivots: 1,
		evalCommand: "node eval.js",
		evalTimeoutSec: 30,
		immutablePaths: ["eval.js"],
		trials: { total: 0, kept: 0, reverted: 0, evalErrors: 0 },
		plateau: 0,
		pivots: 0,
		...overrides,
	};
}

describe("optimize state machine, guards, validation, and atomic archive", () => {
	it("validates TaskMode and optimize contract bounds without security imports", () => {
		const valid = validateTaskContractInput({
			title: "Optimize",
			goal: "Lower latency",
			mode: "optimize",
			optimize: { evalCommand: "node eval.js", direction: "min", immutablePaths: ["./bench/eval.js"] },
		});
		expect(valid.mode).toBe("optimize");
		expect(valid.optimize?.immutablePaths).toEqual(["bench/eval.js"]);
		expect(valid.dod).toBeUndefined();

		expect(() =>
			validateTaskContractInput({
				title: "Bad",
				goal: "g",
				dod: "- [ ] x",
				mode: "standard",
				optimize: { evalCommand: "echo 1", direction: "min", immutablePaths: ["a"] },
			}),
		).toThrow(/only allowed when mode is "optimize"/);

		expect(() =>
			validateTaskContractInput({
				title: "Bad",
				goal: "g",
				mode: "optimize",
				optimize: { evalCommand: "echo 1", direction: "min", immutablePaths: ["../escape.js"] },
			}),
		).toThrow(/\.\./);
	});

	it("enforces minDelta, targetReached, single auto-pivot, second-plateau pause, and eval_error guard", () => {
		let opt = makeOptState({ targetScore: 50 });

		// Round 0 locks baseline
		const r0 = applyOptimizationTrial(opt, { status: "passed", score: 100, sha: "sha0" });
		expect(r0.verdict).toBe("kept");
		expect(r0.state.baselineScore).toBe(100);
		opt = r0.state;

		// Round 1: improvement smaller than minDelta=1 -> reverted, plateau=1
		const r1 = applyOptimizationTrial(opt, { status: "passed", score: 99.5, sha: "sha1" });
		expect(r1.verdict).toBe("reverted");
		expect(r1.state.plateau).toBe(1);
		opt = r1.state;

		// eval_error never increments plateau
		const rErr = applyOptimizationTrial(opt, { status: "eval_error" });
		expect(rErr.verdict).toBe("eval_error");
		expect(rErr.state.plateau).toBe(1);
		opt = rErr.state;

		// First maxPlateau (2) with pivots=0 < maxPivots=1 -> auto-pivot (pivots=1, plateau=0, pivotPending=true)
		const r2 = applyOptimizationTrial(opt, { status: "failed_gate" });
		expect(r2.verdict).toBe("pivot_required");
		expect(r2.state.pivots).toBe(1);
		expect(r2.state.plateau).toBe(0);
		expect(r2.state.pivotPending).toBe(true);
		opt = r2.state;

		// Not paused by checkGuards after first auto-pivot
		const baseFields: TaskFrontmatter = { state: "queued", mode: "optimize", optimization: opt };
		expect(checkGuards(baseFields, [])).toBeUndefined();

		// Two more reverts -> first failed pivot clears pivotPending; second plateau -> checkGuards triggers hard pause
		opt = applyOptimizationTrial(opt, { status: "failed_gate" }).state;
		expect(opt.pivotPending).toBeUndefined();
		opt = applyOptimizationTrial(opt, { status: "failed_gate" }).state;
		expect(opt.plateau).toBe(2);
		expect(opt.pivotPending).toBeUndefined();
		expect(checkGuards({ state: "queued", mode: "optimize", optimization: opt }, [])?.breach).toBe("plateau");

		// Meeting target sets targetReached and clears pivotPending
		const win = applyOptimizationTrial(r2.state, { status: "passed", score: 48, sha: "sha-win" });
		expect(win.verdict).toBe("target_reached");
		expect(win.state.targetReached).toBe(true);
		expect(win.state.pivotPending).toBeUndefined();

		// Three consecutive eval_error records trigger eval_error guard
		const errLedger = [0, 1, 2].map((round) => ({
			kind: "trial" as const,
			round,
			ts: `2026-12-01T10:00:0${round}.000+08:00`,
			hypothesis: "h",
			changeSummary: "c",
			outcome: "eval_error" as const,
			durationMs: 10,
		}));
		expect(checkGuards(baseFields, [], errLedger)?.breach).toBe("eval_error");
	});

	it("resets plateau on resume and atomically archives experiments.jsonl with crash recovery", async () => {
		const deskDir = makeTempDir();
		const opt = makeOptState({ plateau: 2, pivots: 1, incumbent: { round: 0, score: 10, sha: "sha0" } });
		await createTaskDocument({
			deskDir,
			id: "opt-arch",
			channel: "dingtalk:dm:1",
			input: {
				title: "Opt Archive",
				goal: "g",
				mode: "optimize",
				optimize: {
					evalCommand: "node eval.js",
					direction: "min",
					immutablePaths: ["eval.js"],
					minDelta: 1,
					maxPlateau: 2,
					maxPivots: 1,
					evalTimeoutSec: 30,
				},
			},
			optimization: opt,
		});
		// Pause then resume resets plateau to 0.
		await pauseTask(deskDir, "opt-arch", { by: "runtime", reason: "plateau" });
		const resumed = await resumeTask(deskDir, "opt-arch");
		expect(resumed?.fields.optimization?.plateau).toBe(0);

		// Write experiments.jsonl and simulate archive + crash recovery.
		await appendOptimizeRecord(deskDir, "opt-arch", {
			kind: "baseline",
			baseHead: "aaa000",
			branch: "pipiclaw/opt/opt-arch",
			worktreePath: "/tmp/wt",
			immutableHashes: { "eval.js": "deadbeef" },
		});
		const expContent = readFileSync(optimizeLedgerPath(deskDir, "opt-arch"), "utf-8");
		const fresh = (await readStoredTask(deskDir, "opt-arch"))!;
		await commitTaskArchive(deskDir, "opt-arch", fresh, "completed", "2026-12-01T10:05:00.000+08:00");

		expect(existsSync(optimizeLedgerPath(deskDir, "opt-arch"))).toBe(false);
		expect(existsSync(optimizeArchiveLedgerPath(deskDir, "opt-arch"))).toBe(true);
		expect(readFileSync(optimizeArchiveLedgerPath(deskDir, "opt-arch"), "utf-8")).toBe(expContent);
		expect(existsSync(taskArchiveCommitPath(deskDir, "opt-arch"))).toBe(false);
		expect((await readOptimizeLedger(deskDir, "opt-arch", true)).length).toBe(1);

		// Recoverable archive commit finishes cleanly when interrupted after commit write.
		const doc2 = await createTaskDocument({
			deskDir,
			id: "opt-recover",
			channel: "dingtalk:dm:1",
			input: { title: "R", goal: "g", dod: "- [x] done" },
		});
		await appendOptimizeRecord(deskDir, "opt-recover", {
			kind: "baseline",
			baseHead: "bbb",
			branch: "pipiclaw/opt/opt-recover",
			worktreePath: "/tmp/wt2",
			immutableHashes: { "eval.js": "cafe" },
		});
		await commitTaskArchive(deskDir, "opt-recover", doc2, "completed", "2026-12-01T10:06:00.000+08:00");
		expect(existsSync(optimizeArchiveLedgerPath(deskDir, "opt-recover"))).toBe(true);
		// Calling recoverTaskArchives with nothing left in .closing is a clean no-op.
		rmSync(join(deskDir, "tasks", ".closing"), { recursive: true, force: true });
		await recoverTaskArchives(deskDir);
	});
});
