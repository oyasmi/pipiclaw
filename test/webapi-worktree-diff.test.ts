import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_SECURITY_CONFIG } from "../src/security/config.js";
import { buildSingleFileDiffPatch, DIFF_MAX_BYTES } from "../src/webapi/console/git-diff-core.js";
import {
	computeWorktreeDiff,
	DIFF_MAX_LINES,
	validateDiffFilePath,
	validateGitRev,
} from "../src/webapi/console/worktree-diff.js";

function git(cwd: string, args: string[]): string {
	return execFileSync("git", args, {
		cwd,
		encoding: "utf8",
		env: {
			...process.env,
			GIT_AUTHOR_NAME: "Test",
			GIT_AUTHOR_EMAIL: "test@example.com",
			GIT_COMMITTER_NAME: "Test",
			GIT_COMMITTER_EMAIL: "test@example.com",
		},
	}).trim();
}

describe("worktree-diff read-only Git engine", () => {
	const temps: string[] = [];

	afterEach(() => {
		for (const dir of temps.splice(0)) {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	function createRepoWithWorktree() {
		const root = mkdtempSync(join(tmpdir(), "pipiclaw-wt-diff-"));
		temps.push(root);
		const repo = join(root, "repo");
		const wt = join(root, "wt-opt");
		execFileSync("mkdir", ["-p", repo]);
		git(repo, ["init", "-b", "main"]);
		writeFileSync(join(repo, "app.ts"), "export function score() {\n  return 10;\n}\n");
		writeFileSync(join(repo, "old.txt"), "legacy line\n");
		writeFileSync(join(repo, "remove-me.txt"), "to be deleted\n");
		git(repo, ["add", "."]);
		git(repo, ["commit", "-m", "initial"]);
		const baseHead = git(repo, ["rev-parse", "HEAD"]);

		git(repo, ["worktree", "add", "-b", "opt/trial", wt, baseHead]);
		return { root, repo, wt, baseHead };
	}

	it("validates SHA revisions and relative diff paths strictly", () => {
		expect(validateGitRev("deadbeef")).toBe("deadbeef");
		expect(validateGitRev("0123456789abcdef0123456789abcdef01234567")).toBeDefined();
		expect(validateGitRev("HEAD~1")).toBeUndefined();
		expect(validateGitRev("abc;rm -rf /")).toBeUndefined();

		expect(validateDiffFilePath("src/app.ts")).toBe("src/app.ts");
		expect(validateDiffFilePath("./src/app.ts")).toBe("src/app.ts");
		expect(validateDiffFilePath("../secret.txt")).toBeUndefined();
		expect(validateDiffFilePath("/etc/passwd")).toBeUndefined();
		expect(validateDiffFilePath("a\0b")).toBeUndefined();
	});

	it("computes committed changes, renames, dirty edits, untracked files with pathGuard, binary & >5000-line guards, rev diffs, and cleaned-worktree fallback", async () => {
		const { root, repo, wt, baseHead } = createRepoWithWorktree();

		// Commit 1 inside worktree: modify app.ts, rename old.txt -> renamed.txt, delete remove-me.txt
		writeFileSync(join(wt, "app.ts"), "export function score() {\n  return 42;\n}\n");
		git(wt, ["mv", "old.txt", "renamed.txt"]);
		rmSync(join(wt, "remove-me.txt"));
		git(wt, ["add", "-A"]);
		git(wt, ["commit", "-m", "trial 1"]);
		const trial1Sha = git(wt, ["rev-parse", "HEAD"]);

		// Add binary file, huge (>5000 lines) tracked file, dirty change, and untracked files (safe + .env blocked)
		writeFileSync(join(wt, "blob.bin"), Buffer.from([0x00, 0x01, 0x02, 0xff, 0x00, 0x10]));
		const hugeLines = Array.from({ length: DIFF_MAX_LINES + 50 }, (_, i) => `line_${i}`).join("\n");
		writeFileSync(join(wt, "huge.txt"), `${hugeLines}\n`);
		git(wt, ["add", "blob.bin", "huge.txt"]);
		git(wt, ["commit", "-m", "trial 2 assets"]);
		const trial2Sha = git(wt, ["rev-parse", "HEAD"]);

		// Dirty uncommitted edit on app.ts + untracked safe file + untracked .env file
		writeFileSync(join(wt, "app.ts"), "export function score() {\n  return 99;\n}\n");
		writeFileSync(join(wt, "notes.ts"), "export const note = 'untracked';\n");
		writeFileSync(join(wt, ".env"), "SECRET_TOKEN=super-secret-value\n");

		const securityConfig = {
			...DEFAULT_SECURITY_CONFIG,
			enabled: true,
			pathGuard: { ...DEFAULT_SECURITY_CONFIG.pathGuard, enabled: true, readDeny: [join(wt, ".env")] },
		};

		// 1. Working tree summary against baseHead
		const summary = await computeWorktreeDiff({
			source: "optimize",
			repoRoot: repo,
			worktreePath: wt,
			branch: "opt/trial",
			baseHead,
			headSha: trial2Sha,
			securityConfig,
			deskPaths: { workspaceDir: root, appHomeDir: join(root, "home") },
		});
		expect(summary.worktreeExists).toBe(true);
		expect(summary.cleanedFallback).toBe(false);
		expect(summary.dirty).toBe(true);
		const byPath = new Map(summary.files.map((f) => [f.path, f]));
		expect(byPath.get("app.ts")?.status).toBe("M");
		expect(byPath.get("renamed.txt")?.status).toBe("R");
		expect(byPath.get("remove-me.txt")?.status).toBe("D");
		expect(byPath.get("blob.bin")?.binary).toBe(true);
		expect(byPath.get("huge.txt")?.tooLarge).toBe(true);
		expect(byPath.get("notes.ts")?.status).toBe("?");
		// `.env` is blocked by pathGuard and must never be listed/exposed
		expect(byPath.has(".env")).toBe(false);

		// 2. Single-file patch for dirty app.ts
		const appDiff = await computeWorktreeDiff({
			source: "optimize",
			repoRoot: repo,
			worktreePath: wt,
			branch: "opt/trial",
			baseHead,
			file: "app.ts",
		});
		expect(appDiff.patch?.truncated).toBe(false);
		expect(appDiff.patch?.hunks.length).toBeGreaterThan(0);
		const allLines = appDiff.patch!.hunks.flatMap((h) => h.lines);
		expect(allLines.some((l) => l.type === "del" && l.content.includes("return 10"))).toBe(true);
		expect(allLines.some((l) => l.type === "add" && l.content.includes("return 99"))).toBe(true);

		// 3. Untracked file patch synthesized cleanly
		const untrackedDiff = await computeWorktreeDiff({
			source: "optimize",
			repoRoot: repo,
			worktreePath: wt,
			branch: "opt/trial",
			baseHead,
			file: "notes.ts",
			securityConfig,
			deskPaths: { workspaceDir: root, appHomeDir: join(root, "home") },
		});
		expect(untrackedDiff.patch?.status).toBe("?");
		expect(untrackedDiff.patch?.hunks[0]?.lines[0]?.content).toContain("untracked");

		// 4. Binary file & >5,000-line file guards
		const binDiff = await computeWorktreeDiff({
			source: "optimize",
			repoRoot: repo,
			worktreePath: wt,
			branch: "opt/trial",
			baseHead,
			file: "blob.bin",
		});
		expect(binDiff.patch?.binary).toBe(true);
		expect(binDiff.patch?.hunks).toEqual([]);

		const hugeDiff = await computeWorktreeDiff({
			source: "optimize",
			repoRoot: repo,
			worktreePath: wt,
			branch: "opt/trial",
			baseHead,
			file: "huge.txt",
		});
		expect(hugeDiff.patch?.truncated).toBe(true);
		expect(hugeDiff.patch?.hunks).toEqual([]);

		// 5. Specific trial commit `rev=<sha>` returns ONLY trial 1's diff (return 42, not dirty return 99)
		const revDiff = await computeWorktreeDiff({
			source: "optimize",
			repoRoot: repo,
			worktreePath: wt,
			branch: "opt/trial",
			baseHead,
			rev: trial1Sha,
			file: "app.ts",
		});
		expect(revDiff.rev).toBe(trial1Sha);
		const revLines = revDiff.patch!.hunks.flatMap((h) => h.lines);
		expect(revLines.some((l) => l.type === "add" && l.content.includes("return 42"))).toBe(true);
		expect(revLines.some((l) => l.content.includes("return 99"))).toBe(false);

		// 6. Cleaned worktree automatically falls back to `baseHead..headSha` in repoRoot
		git(repo, ["worktree", "remove", "--force", wt]);
		const fallbackDiff = await computeWorktreeDiff({
			source: "optimize",
			repoRoot: repo,
			worktreePath: wt,
			branch: "opt/trial",
			baseHead,
			headSha: trial1Sha,
			file: "app.ts",
		});
		expect(fallbackDiff.worktreeExists).toBe(false);
		expect(fallbackDiff.cleanedFallback).toBe(true);
		expect(fallbackDiff.patch?.hunks.flatMap((h) => h.lines).some((l) => l.content.includes("return 42"))).toBe(true);

		// 7. Cleaned worktree with unreachable revision returns clean empty fallback instead of throwing
		const missingRevFallback = await computeWorktreeDiff({
			source: "run:gone",
			repoRoot: repo,
			worktreePath: wt,
			branch: null,
			baseHead,
			headSha: "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef",
		});
		expect(missingRevFallback.cleanedFallback).toBe(true);
		expect(missingRevFallback.files).toEqual([]);

		// 8. Tracked and untracked .env secrets are blocked while .env.example templates remain visible
		const wt2 = join(root, "wt-dotenv");
		git(repo, ["worktree", "add", "-b", "opt/dotenv", wt2, baseHead]);
		writeFileSync(join(wt2, ".env"), "API_KEY=secret\n");
		writeFileSync(join(wt2, ".env.example"), "API_KEY=\n");
		writeFileSync(join(wt2, ".env.local"), "TOKEN=tracked-secret\n");
		git(wt2, ["add", ".env.local"]);
		git(wt2, ["commit", "-m", "accidentally tracked env"]);
		const dotenvDiff = await computeWorktreeDiff({
			source: "run:dotenv",
			repoRoot: repo,
			worktreePath: wt2,
			branch: "opt/dotenv",
			baseHead,
		});
		expect(dotenvDiff.files.map((f) => f.path)).toContain(".env.example");
		expect(dotenvDiff.files.map((f) => f.path)).not.toContain(".env");
		expect(dotenvDiff.files.map((f) => f.path)).not.toContain(".env.local");

		// Main repo working tree remained completely untouched
		expect(git(repo, ["status", "--porcelain"])).toBe("");
	});

	it("pre-cuts oversize newly added live files, preserves small edits in >1 MiB modified files, and truncates maxBuffer overflow", async () => {
		const { repo, wt } = createRepoWithWorktree();

		// 1. Newly added single-line file > DIFF_MAX_BYTES triggers live stat pre-cutoff without spawning git diff.
		const oversizePayload = "a".repeat(DIFF_MAX_BYTES + 1024);
		writeFileSync(join(wt, "bundle.min.js"), `${oversizePayload}\n`);
		const fetchSpy = vi.fn(async () => {
			throw new Error("fetchRawPatch should not be called for oversize live added files");
		});
		const addedCut = await buildSingleFileDiffPatch({
			summary: { path: "bundle.min.js", status: "A", additions: 1, deletions: 0, binary: false },
			isUntracked: false,
			rootDir: wt,
			liveWorkingTreeRoot: wt,
			fetchRawPatch: fetchSpy,
		});
		expect(addedCut.truncated).toBe(true);
		expect(addedCut.hunks).toEqual([]);
		expect(fetchSpy).not.toHaveBeenCalled();

		// 2. Existing >1 MiB tracked file with a small edit must NOT be false-positive truncated.
		const largeTrackedLines = Array.from({ length: 200 }, (_, i) => `row_${i}_${"x".repeat(6000)}`);
		writeFileSync(join(wt, "large-tracked.txt"), `${largeTrackedLines.join("\n")}\n`);
		git(wt, ["add", "large-tracked.txt"]);
		git(wt, ["commit", "-m", "add large tracked file"]);
		const largeBase = git(wt, ["rev-parse", "HEAD"]);
		largeTrackedLines[100] = "row_100_edited";
		writeFileSync(join(wt, "large-tracked.txt"), `${largeTrackedLines.join("\n")}\n`);
		const smallEditInLarge = await computeWorktreeDiff({
			source: "optimize",
			repoRoot: repo,
			worktreePath: wt,
			branch: "opt/trial",
			baseHead: largeBase,
			file: "large-tracked.txt",
		});
		expect(smallEditInLarge.patch?.truncated).toBe(false);
		expect(smallEditInLarge.patch?.hunks.flatMap((h) => h.lines).some((l) => l.content === "row_100_edited")).toBe(
			true,
		);

		// 3. Git maxBuffer overflow degrades cleanly to a truncated patch instead of throwing.
		const maxBufErr = Object.assign(new Error("stdout maxBuffer length exceeded"), {
			code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
		});
		const maxBufPatch = await buildSingleFileDiffPatch({
			summary: { path: "app.ts", status: "M", additions: 1, deletions: 1, binary: false },
			isUntracked: false,
			rootDir: wt,
			liveWorkingTreeRoot: wt,
			fetchRawPatch: async () => {
				throw maxBufErr;
			},
		});
		expect(maxBufPatch.truncated).toBe(true);
		expect(maxBufPatch.truncatedReason).toBe("Patch exceeds maximum diff buffer limit.");
		expect(maxBufPatch.hunks).toEqual([]);
	});
});
