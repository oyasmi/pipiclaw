import { execFileSync } from "node:child_process";
import {
	appendFileSync,
	chmodSync,
	cpSync,
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	unlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { acquireWorkspaceLease, releaseWorkspaceLease } from "../src/subagents/workspace-lease.js";
import { changedPathsSummary, readWorkspaceHeadSha, snapshotWorkspace } from "../src/subagents/workspace-summary.js";
import { prepareManagedWorktree, reclaimManagedWorktree, settleManagedWorktree } from "../src/subagents/worktree.js";
import { useTempDirs } from "./helpers/fixtures.js";

const tempDir = useTempDirs("pipiclaw-git-workspace-");
const git = (cwd: string, ...args: string[]) =>
	execFileSync("git", ["-C", cwd, ...args], { encoding: "utf-8", stdio: "pipe" }).trim();

let baseRepo = "";
beforeAll(() => {
	baseRepo = mkdtempSync(join(tmpdir(), "pipiclaw-git-base-"));
	git(baseRepo, "init", "-q");
	writeFileSync(join(baseRepo, "a.ts"), "a\n");
	writeFileSync(join(baseRepo, "b.ts"), "b\n");
	writeFileSync(join(baseRepo, "base.txt"), "base\n");
	git(baseRepo, "add", ".");
	git(baseRepo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "init");
});
afterAll(() => {
	if (baseRepo) rmSync(baseRepo, { recursive: true, force: true });
});

function cloneBaseRepo(): string {
	const dir = tempDir();
	cpSync(baseRepo, dir, { recursive: true });
	return dir;
}

describe("write-run workspace summary", () => {
	it("credits a run only with what it changed, not what was already dirty when it started", async () => {
		const dir = cloneBaseRepo();
		const shared = join(dir, "a.ts");
		appendFileSync(shared, "leader edit\n");
		utimesSync(shared, 1, 1);
		writeFileSync(join(dir, "scratch.md"), "notes\n");
		const baseline = await snapshotWorkspace(dir);

		appendFileSync(join(dir, "b.ts"), "run edit\n");
		writeFileSync(join(dir, "new.ts"), "new\n");
		writeFileSync(shared, "a\nworker edit\n");
		utimesSync(shared, 2, 2);

		const summary = await changedPathsSummary(dir, baseline);
		expect(summary).toContain("b.ts");
		expect(summary).toContain("new.ts");
		expect(summary).toContain("a.ts");
		expect(summary).not.toContain("scratch.md");
		expect(summary).toContain("1 path(s) already dirty");

		const cleanDir = cloneBaseRepo();
		const [cleanBaseline, baseHead] = await Promise.all([
			snapshotWorkspace(cleanDir),
			readWorkspaceHeadSha(cleanDir),
		]);
		expect(baseHead).toMatch(/^[0-9a-f]{40}$/);
		writeFileSync(join(cleanDir, "committed.ts"), "export const ok = true;\n");
		git(cleanDir, "add", "committed.ts");
		git(cleanDir, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "add committed");
		const commitSummary = await changedPathsSummary(cleanDir, cleanBaseline, 20, baseHead);
		expect(commitSummary).toContain("commits: +1 commit(s)");
		expect(commitSummary).toContain("committed.ts");
	});

	it("reports nothing when the run changed nothing, and terminates a stuck git executable", async () => {
		const dir = cloneBaseRepo();
		appendFileSync(join(dir, "a.ts"), "leader edit\n");
		const baseline = await snapshotWorkspace(dir);
		expect(await changedPathsSummary(dir, baseline)).toBeUndefined();
		expect(await changedPathsSummary(dir)).toContain("no pre-run baseline");
		expect(await snapshotWorkspace(tempDir())).toBeUndefined();

		const bin = tempDir();
		const marker = join(bin, "terminated");
		const executable = join(bin, "git");
		writeFileSync(
			executable,
			`#!/bin/sh\ntrap 'printf "term\\n" >> ${JSON.stringify(marker)}; exit 1' TERM\nsleep 5 &\nwait $!\n`,
		);
		chmodSync(executable, 0o755);
		vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
		try {
			await expect(
				Promise.all([snapshotWorkspace(dir, 150), changedPathsSummary(dir, undefined, 20, undefined, 150)]),
			).resolves.toEqual([undefined, undefined]);
			expect(readFileSync(marker, "utf8").split("\n").filter(Boolean)).toHaveLength(2);
		} finally {
			vi.unstubAllEnvs();
		}
	});
});

describe("managed worktree cleanup", () => {
	async function checkout() {
		const repo = cloneBaseRepo();
		const artifactDir = join(tempDir(), "run");
		const prepared = await prepareManagedWorktree(repo, artifactDir, "run_test");
		return { repo, artifactDir, ...prepared };
	}

	it("settles an unchanged worktree under its owner's lease without releasing that lease", async () => {
		const wt = await checkout();
		const owner = acquireWorkspaceLease({ runId: "owner", channelId: "test", workingDirectory: wt.workingDirectory });
		expect(owner.ok).toBe(true);
		try {
			expect(await settleManagedWorktree(wt.artifactDir, undefined, "owner")).toMatchObject({
				cleaned: true,
				dirty: false,
			});
			expect(existsSync(wt.worktreeRoot)).toBe(false);
			expect(git(wt.repo, "branch", "--list", wt.branch!)).toBe("");
			expect(
				acquireWorkspaceLease({ runId: "other", channelId: "test", workingDirectory: wt.workingDirectory }).ok,
			).toBe(false);
		} finally {
			if (owner.ok) releaseWorkspaceLease(owner.leaseKey, "owner");
		}
	});

	it("preserves uncommitted files and recovery metadata when Git inspection fails", async () => {
		const wt = await checkout();
		const valuable = join(wt.worktreeRoot, "valuable.txt");
		writeFileSync(valuable, "unfinished work\n");
		const index = git(wt.worktreeRoot, "rev-parse", "--git-path", "index");
		const savedIndex = readFileSync(index);
		writeFileSync(index, "broken index");
		await settleManagedWorktree(wt.artifactDir);
		expect(readFileSync(valuable, "utf-8")).toBe("unfinished work\n");
		expect(existsSync(join(wt.artifactDir, ".worktree.json"))).toBe(true);
		expect(git(wt.repo, "branch", "--list", wt.branch!)).not.toBe("");
		expect(await reclaimManagedWorktree(wt.artifactDir)).toMatchObject({ status: "retained", reason: "unavailable" });
		writeFileSync(index, savedIndex);
		expect(await settleManagedWorktree(wt.artifactDir)).toMatchObject({
			dirty: true,
			cleaned: false,
			changedFiles: ["valuable.txt"],
		});
		expect(await reclaimManagedWorktree(wt.artifactDir)).toMatchObject({ status: "retained", reason: "dirty" });
		unlinkSync(valuable);
		expect(await settleManagedWorktree(wt.artifactDir)).toMatchObject({ cleaned: true });
	});

	it("honors Git's final removal refusal and retries without destroying the worktree", async () => {
		const wt = await checkout();
		git(wt.repo, "worktree", "lock", wt.worktreeRoot);
		expect(await settleManagedWorktree(wt.artifactDir)).toMatchObject({ cleaned: false });
		expect(await reclaimManagedWorktree(wt.artifactDir)).toMatchObject({ status: "retained", reason: "unavailable" });
		expect(readFileSync(join(wt.worktreeRoot, "base.txt"), "utf-8")).toBe("base\n");
		expect(existsSync(join(wt.artifactDir, ".worktree.json"))).toBe(true);
		git(wt.repo, "worktree", "unlock", wt.worktreeRoot);
		expect(await reclaimManagedWorktree(wt.artifactDir)).toMatchObject({ status: "removed" });
		expect(existsSync(join(wt.artifactDir, ".worktree.json"))).toBe(false);
	});
});
