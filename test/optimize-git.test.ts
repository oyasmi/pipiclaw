import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createExecutor } from "../src/executor.js";
import { RecoverableToolError } from "../src/shared/recoverable-error.js";
import {
	commitOptimizeKeep,
	finalizeOptimizeWorktree,
	prepareOptimizeWorktree,
	revertOptimizeWorktree,
	snapshotImmutableHashes,
	verifyOptimizeBoundaries,
	verifyOptimizeCleanAtIncumbent,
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

describe("optimize-git isolation and immutable boundary guard", () => {
	it("isolates edits in worktree, enforces immutable/mutable boundaries, keeps/reverts, and finalizes", async () => {
		const root = makeTempDir();
		const repoDir = join(root, "repo");
		const deskDir = join(root, "desk");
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

		// Tampering with immutable path is rejected with RecoverableToolError.
		writeFileSync(join(wt.worktreePath, "bench/eval.js"), "// hacked\n");
		await expect(
			verifyOptimizeBoundaries(executor, {
				worktreePath: wt.worktreePath,
				incumbentSha: baseHead,
				immutablePaths: ["bench"],
				baselineHashes: hashes,
			}),
		).rejects.toBeInstanceOf(RecoverableToolError);
		await revertOptimizeWorktree(executor, wt.worktreePath, baseHead);

		// Editing outside mutablePaths allowlist is rejected.
		writeFileSync(join(wt.worktreePath, "README.md"), "outside allowlist\n");
		await expect(
			verifyOptimizeBoundaries(executor, {
				worktreePath: wt.worktreePath,
				incumbentSha: baseHead,
				immutablePaths: ["bench"],
				baselineHashes: hashes,
				mutablePaths: ["src"],
			}),
		).rejects.toBeInstanceOf(RecoverableToolError);
		await revertOptimizeWorktree(executor, wt.worktreePath, baseHead);

		// Renaming a file from outside mutablePaths into mutablePaths must still be rejected.
		await executor.exec("git mv README.md src/moved-readme.md", { cwd: wt.worktreePath, timeout: 10 });
		await expect(
			verifyOptimizeBoundaries(executor, {
				worktreePath: wt.worktreePath,
				incumbentSha: baseHead,
				immutablePaths: ["bench"],
				baselineHashes: hashes,
				mutablePaths: ["src"],
			}),
		).rejects.toBeInstanceOf(RecoverableToolError);
		await revertOptimizeWorktree(executor, wt.worktreePath, baseHead);

		// Valid edit in src/ passes boundary check and commits cleanly; original repo stays untouched.
		writeFileSync(join(wt.worktreePath, "src/algo.txt"), "v1\n");
		await verifyOptimizeBoundaries(executor, {
			worktreePath: wt.worktreePath,
			incumbentSha: baseHead,
			immutablePaths: ["bench"],
			baselineHashes: hashes,
			mutablePaths: ["src"],
		});
		const keptSha = await commitOptimizeKeep(executor, wt.worktreePath, "opt-git-1", 1, 10);
		expect(keptSha).not.toBe(baseHead);
		expect(readFileSync(join(repoDir, "src/algo.txt"), "utf-8")).toBe("v0\n");

		// Dirty worktree fails clean-at-incumbent check, and revert restores both tracked and untracked files.
		writeFileSync(join(wt.worktreePath, "src/algo.txt"), "v2-bad\n");
		writeFileSync(join(wt.worktreePath, "src/temp-untracked.txt"), "junk\n");
		await expect(verifyOptimizeCleanAtIncumbent(executor, wt.worktreePath, keptSha)).rejects.toBeInstanceOf(
			RecoverableToolError,
		);
		await revertOptimizeWorktree(executor, wt.worktreePath, keptSha);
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
