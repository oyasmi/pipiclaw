import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createExecutor } from "../src/executor.js";
import { RecoverableToolError } from "../src/shared/recoverable-error.js";
import {
	createOptimizeCommitObject,
	fastForwardOptimizeWorktreeIfBehind,
	finalizeOptimizeWorktree,
	prepareOptimizeWorktree,
	snapshotImmutableHashes,
	snapshotOptimizeCandidate,
	syncOptimizeWorktree,
	verifyOptimizeCleanAtIncumbent,
	verifyOptimizePostEval,
} from "../src/tasks/optimize-git.js";
import { useTempDirs } from "./helpers/fixtures.js";

const makeTempDir = useTempDirs("pipiclaw-opt-git-");

function initRepo(dir: string): string {
	execFileSync("git", ["init", "-b", "main"], { cwd: dir });
	execFileSync("git", ["config", "user.name", "test"], { cwd: dir });
	execFileSync("git", ["config", "user.email", "test@local"], { cwd: dir });
	mkdirSync(join(dir, "src"), { recursive: true });
	mkdirSync(join(dir, "bench"), { recursive: true });
	writeFileSync(join(dir, "src/algo.txt"), "v0\n");
	writeFileSync(join(dir, "bench/eval.js"), "// immutable eval\n");
	writeFileSync(join(dir, "README.md"), "doc\n");
	execFileSync("git", ["add", "-A"], { cwd: dir });
	execFileSync("git", ["commit", "-m", "init"], { cwd: dir });
	return execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf-8" }).trim();
}

describe("optimize-git isolation, candidate snapshot, post-eval verification, and sync", () => {
	it("enforces clean baseHead, immutable/mutable boundaries, post-eval artifact isolation, sync, and finalize", async () => {
		const root = makeTempDir();
		const repoDir = join(root, "repo");
		const deskDir = join(root, "desk");
		const tempDir = join(deskDir, "work", "opt-git-1");
		mkdirSync(repoDir, { recursive: true });
		mkdirSync(deskDir, { recursive: true });
		const baseHead = initRepo(repoDir);
		const executor = createExecutor();

		const wt = await prepareOptimizeWorktree(executor, { deskDir, taskId: "opt-git-1", repoDir });
		expect(wt.baseHead).toBe(baseHead);
		expect(wt.branch).toBe("pipiclaw/opt/opt-git-1");
		expect(existsSync(wt.worktreePath)).toBe(true);

		const hashes = await snapshotImmutableHashes(wt.worktreePath, ["bench"]);
		expect(Object.keys(hashes)).toEqual(["bench/eval.js"]);

		// Baseline round rejects dirty edits before locking baseHead.
		writeFileSync(join(wt.worktreePath, "src/algo.txt"), "dirty-before-baseline\n");
		await expect(
			snapshotOptimizeCandidate(executor, {
				worktreePath: wt.worktreePath,
				incumbentSha: baseHead,
				immutablePaths: ["bench"],
				baselineHashes: hashes,
				mutablePaths: ["src"],
				tempDir,
				baseline: true,
			}),
		).rejects.toBeInstanceOf(RecoverableToolError);
		await syncOptimizeWorktree(executor, wt.worktreePath, wt.branch, baseHead);

		// Clean baseline snapshot succeeds with empty diff.
		const baselineSnap = await snapshotOptimizeCandidate(executor, {
			worktreePath: wt.worktreePath,
			incumbentSha: baseHead,
			immutablePaths: ["bench"],
			baselineHashes: hashes,
			mutablePaths: ["src"],
			tempDir,
			baseline: true,
		});
		expect(baselineSnap.changedFiles).toEqual([]);

		// Tampering with immutable path is rejected with RecoverableToolError.
		writeFileSync(join(wt.worktreePath, "bench/eval.js"), "// hacked\n");
		await expect(
			snapshotOptimizeCandidate(executor, {
				worktreePath: wt.worktreePath,
				incumbentSha: baseHead,
				immutablePaths: ["bench"],
				baselineHashes: hashes,
				tempDir,
				baseline: false,
			}),
		).rejects.toBeInstanceOf(RecoverableToolError);
		await syncOptimizeWorktree(executor, wt.worktreePath, wt.branch, baseHead);

		// Editing outside mutablePaths allowlist is rejected.
		writeFileSync(join(wt.worktreePath, "README.md"), "outside allowlist\n");
		await expect(
			snapshotOptimizeCandidate(executor, {
				worktreePath: wt.worktreePath,
				incumbentSha: baseHead,
				immutablePaths: ["bench"],
				baselineHashes: hashes,
				mutablePaths: ["src"],
				tempDir,
				baseline: false,
			}),
		).rejects.toBeInstanceOf(RecoverableToolError);
		await syncOptimizeWorktree(executor, wt.worktreePath, wt.branch, baseHead);

		// Renaming a file from outside mutablePaths into mutablePaths must still be rejected.
		await executor.exec("git mv README.md src/moved-readme.md", { cwd: wt.worktreePath, timeout: 10 });
		await expect(
			snapshotOptimizeCandidate(executor, {
				worktreePath: wt.worktreePath,
				incumbentSha: baseHead,
				immutablePaths: ["bench"],
				baselineHashes: hashes,
				mutablePaths: ["src"],
				tempDir,
				baseline: false,
			}),
		).rejects.toBeInstanceOf(RecoverableToolError);
		await syncOptimizeWorktree(executor, wt.worktreePath, wt.branch, baseHead);

		// Valid edit in src/ snapshots cleanly; eval writing build-report.txt stays out of the winning commit.
		writeFileSync(join(wt.worktreePath, "src/algo.txt"), "v1\n");
		const candidate = await snapshotOptimizeCandidate(executor, {
			worktreePath: wt.worktreePath,
			incumbentSha: baseHead,
			immutablePaths: ["bench"],
			baselineHashes: hashes,
			mutablePaths: ["src"],
			tempDir,
			baseline: false,
		});
		expect(candidate.changedFiles).toEqual(["src/algo.txt"]);

		// Untracked eval artifact passes post-eval verification and is excluded from the commit tree.
		writeFileSync(join(wt.worktreePath, "build-report.txt"), "benchmark report\n");
		const cleanPostEval = await verifyOptimizePostEval(executor, {
			worktreePath: wt.worktreePath,
			incumbentSha: baseHead,
			candidateTreeSha: candidate.treeSha,
			immutablePaths: ["bench"],
			baselineHashes: hashes,
			mutablePaths: ["src"],
			tempDir,
			baseline: false,
		});
		expect(cleanPostEval).toEqual({ ok: true });

		// Mutating a candidate file during eval is rejected by post-eval verification.
		writeFileSync(join(wt.worktreePath, "src/algo.txt"), "mutated-during-eval\n");
		const dirtyPostEval = await verifyOptimizePostEval(executor, {
			worktreePath: wt.worktreePath,
			incumbentSha: baseHead,
			candidateTreeSha: candidate.treeSha,
			immutablePaths: ["bench"],
			baselineHashes: hashes,
			mutablePaths: ["src"],
			tempDir,
			baseline: false,
		});
		expect(dirtyPostEval.ok).toBe(false);
		writeFileSync(join(wt.worktreePath, "src/algo.txt"), "v1\n");

		// Creating the commit object does not move HEAD yet; fast-forward/sync advances branch and cleans artifacts.
		const keptSha = await createOptimizeCommitObject(executor, {
			worktreePath: wt.worktreePath,
			treeSha: candidate.treeSha,
			parentSha: baseHead,
			taskId: "opt-git-1",
			round: 1,
			score: 10,
		});
		expect(keptSha).not.toBe(baseHead);
		expect(execFileSync("git", ["rev-parse", "HEAD"], { cwd: wt.worktreePath, encoding: "utf-8" }).trim()).toBe(
			baseHead,
		);
		expect(await fastForwardOptimizeWorktreeIfBehind(executor, wt.worktreePath, wt.branch, keptSha)).toBe(true);
		expect(execFileSync("git", ["rev-parse", "HEAD"], { cwd: wt.worktreePath, encoding: "utf-8" }).trim()).toBe(
			keptSha,
		);
		expect(existsSync(join(wt.worktreePath, "build-report.txt"))).toBe(false);
		const committedFiles = execFileSync(
			"git",
			["diff-tree", "--no-commit-id", "--name-only", "-r", baseHead, keptSha],
			{ cwd: wt.worktreePath, encoding: "utf-8" },
		)
			.trim()
			.split(/\r?\n/);
		expect(committedFiles).toEqual(["src/algo.txt"]);
		expect(readFileSync(join(repoDir, "src/algo.txt"), "utf-8")).toBe("v0\n");

		// Dirty worktree fails clean-at-incumbent check, and sync restores both tracked and untracked files.
		writeFileSync(join(wt.worktreePath, "src/algo.txt"), "v2-bad\n");
		writeFileSync(join(wt.worktreePath, "src/temp-untracked.txt"), "junk\n");
		await expect(verifyOptimizeCleanAtIncumbent(executor, wt.worktreePath, keptSha)).rejects.toBeInstanceOf(
			RecoverableToolError,
		);
		await syncOptimizeWorktree(executor, wt.worktreePath, wt.branch, keptSha);
		expect(existsSync(join(wt.worktreePath, "src/temp-untracked.txt"))).toBe(false);
		expect(readFileSync(join(wt.worktreePath, "src/algo.txt"), "utf-8")).toBe("v1\n");
		await verifyOptimizeCleanAtIncumbent(executor, wt.worktreePath, keptSha);

		// Finalizing a worktree with commits retains it and reports branch info.
		const retained = await finalizeOptimizeWorktree(executor, wt);
		expect(retained).toMatchObject({ branch: "pipiclaw/opt/opt-git-1", headSha: keptSha, reason: "unmerged" });

		// Finalizing an untouched worktree removes it and deletes its empty branch.
		const wtEmpty = await prepareOptimizeWorktree(executor, { deskDir, taskId: "opt-git-empty", repoDir });
		const emptyRetained = await finalizeOptimizeWorktree(executor, wtEmpty);
		expect(emptyRetained).toBeUndefined();
		expect(existsSync(wtEmpty.worktreePath)).toBe(false);
	});
});
