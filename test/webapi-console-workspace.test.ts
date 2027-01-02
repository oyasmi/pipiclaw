import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_SECURITY_CONFIG } from "../src/security/config.js";
import { computeDeskGitDiff, computeDeskGitStatus } from "../src/webapi/console/desk-diff.js";
import { listDeskDirectory, suggestDeskFiles } from "../src/webapi/console/desk-files.js";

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

describe("Web Console workspace files, suggestions, and live Git diff", () => {
	const temps: string[] = [];

	afterEach(() => {
		for (const dir of temps.splice(0)) {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	function createTempDesk(initGit = false) {
		const root = mkdtempSync(join(tmpdir(), "pipiclaw-ws-"));
		temps.push(root);
		const deskDir = join(root, "workspace", "desk-demo");
		const cwd = join(root, "repo");
		const outside = join(root, "outside");
		mkdirSync(join(deskDir, "conversations"), { recursive: true });
		mkdirSync(join(deskDir, "notes"), { recursive: true });
		mkdirSync(join(cwd, "src"), { recursive: true });
		mkdirSync(outside, { recursive: true });
		writeFileSync(join(deskDir, "desk.json"), JSON.stringify({ cwd }));
		writeFileSync(join(deskDir, "notes", "readme.md"), "# note\n");
		writeFileSync(join(deskDir, "conversations", "secret.jsonl"), "{}\n");
		writeFileSync(join(outside, "leak.txt"), "top secret\n");
		writeFileSync(join(cwd, ".env"), "API_KEY=secret\n");
		writeFileSync(join(cwd, "src", "index.ts"), "export const v = 1;\n");
		writeFileSync(join(cwd, "README.md"), "# repo\n");
		symlinkSync(join(outside, "leak.txt"), join(cwd, "escape-link.txt"));

		if (initGit) {
			git(cwd, ["init", "-b", "main"]);
			writeFileSync(join(cwd, ".gitignore"), "ignored.log\n");
			writeFileSync(join(cwd, "ignored.log"), "debug\n");
			git(cwd, ["add", ".gitignore", "README.md", "src/index.ts"]);
			git(cwd, ["commit", "-m", "initial"]);
		}

		return {
			root,
			deskPaths: {
				desk: "demo",
				deskDir,
				cwd,
				workspaceDir: join(root, "workspace"),
				appHomeDir: root,
			},
		};
	}

	it("lists desk/cwd directories safely while filtering internal paths, .env, .git, and escaping symlinks", async () => {
		const { deskPaths } = createTempDesk(true);
		const cwdTree = await listDeskDirectory({
			desk: "demo",
			deskPaths,
			scope: "cwd",
			securityConfig: DEFAULT_SECURITY_CONFIG,
		});
		expect(cwdTree.kind).toBe("ok");
		if (cwdTree.kind === "ok") {
			const names = cwdTree.result.entries.map((e) => e.name);
			expect(names).toContain("src");
			expect(names).toContain("README.md");
			expect(names).not.toContain(".git");
			expect(names).not.toContain(".env");
			expect(names).not.toContain("escape-link.txt");
			// Directories come before files.
			expect(cwdTree.result.entries[0]?.type).toBe("dir");
		}

		const blocked = await listDeskDirectory({
			desk: "demo",
			deskPaths,
			scope: "desk",
			relativePath: "conversations",
			securityConfig: DEFAULT_SECURITY_CONFIG,
		});
		expect(blocked.kind).toBe("forbidden");

		const traversal = await listDeskDirectory({
			desk: "demo",
			deskPaths,
			scope: "cwd",
			relativePath: "../outside",
			securityConfig: DEFAULT_SECURITY_CONFIG,
		});
		expect(traversal.kind).toBe("bad_request");
	});

	it("suggests tracked vs all files while excluding .env and .git", async () => {
		const { deskPaths } = createTempDesk(true);
		const tracked = await suggestDeskFiles({
			desk: "demo",
			deskPaths,
			mode: "tracked",
			query: "log",
			securityConfig: DEFAULT_SECURITY_CONFIG,
		});
		expect(tracked.suggestions.map((s) => s.path)).not.toContain("ignored.log");

		const allMode = await suggestDeskFiles({
			desk: "demo",
			deskPaths,
			mode: "all",
			query: "ignored",
			securityConfig: DEFAULT_SECURITY_CONFIG,
		});
		expect(allMode.suggestions.map((s) => s.path)).toContain("ignored.log");

		const envProbe = await suggestDeskFiles({
			desk: "demo",
			deskPaths,
			mode: "all",
			query: ".env",
			securityConfig: DEFAULT_SECURITY_CONFIG,
		});
		expect(envProbe.suggestions.map((s) => s.path)).not.toContain(".env");
	});

	it("returns isGitRepo: false cleanly for non-Git desks", async () => {
		const { deskPaths } = createTempDesk(false);
		const status = await computeDeskGitStatus({
			desk: "demo",
			deskPaths,
			securityConfig: DEFAULT_SECURITY_CONFIG,
		});
		expect(status.isGitRepo).toBe(false);
		expect(status.files).toEqual([]);

		const diff = await computeDeskGitDiff({
			desk: "demo",
			deskPaths,
			scope: "all",
			securityConfig: DEFAULT_SECURITY_CONFIG,
		});
		expect(diff.isGitRepo).toBe(false);
		expect(diff.files).toEqual([]);
	});

	it("computes live Git status and scoped diffs (all / staged / unstaged) including untracked files", async () => {
		const { deskPaths } = createTempDesk(true);
		writeFileSync(join(deskPaths.cwd, "staged.txt"), "hello\n");
		git(deskPaths.cwd, ["add", "staged.txt"]);
		writeFileSync(join(deskPaths.cwd, "src", "index.ts"), "export const v = 2;\n");
		writeFileSync(join(deskPaths.cwd, "notes.txt"), "untracked line\n");

		const status = await computeDeskGitStatus({
			desk: "demo",
			deskPaths,
			securityConfig: DEFAULT_SECURITY_CONFIG,
		});
		expect(status.isGitRepo).toBe(true);
		expect(status.branch).toBe("main");
		expect(status.dirty).toBe(true);
		expect(status.stagedCount).toBe(1);
		expect(status.unstagedCount).toBe(1);
		expect(status.untrackedCount).toBe(1);

		const stagedList = await computeDeskGitDiff({
			desk: "demo",
			deskPaths,
			scope: "staged",
			securityConfig: DEFAULT_SECURITY_CONFIG,
		});
		expect(stagedList.files.map((f) => f.path)).toEqual(["staged.txt"]);

		const stagedDiff = await computeDeskGitDiff({
			desk: "demo",
			deskPaths,
			scope: "staged",
			file: "staged.txt",
			securityConfig: DEFAULT_SECURITY_CONFIG,
		});
		expect(stagedDiff.files.map((f) => f.path)).toEqual(["staged.txt"]);
		expect(stagedDiff.patch?.additions).toBe(1);

		const unstagedList = await computeDeskGitDiff({
			desk: "demo",
			deskPaths,
			scope: "unstaged",
			securityConfig: DEFAULT_SECURITY_CONFIG,
		});
		expect(unstagedList.files.map((f) => f.path)).toEqual(["src/index.ts", "notes.txt"].sort());

		const unstagedDiff = await computeDeskGitDiff({
			desk: "demo",
			deskPaths,
			scope: "unstaged",
			file: "notes.txt",
			securityConfig: DEFAULT_SECURITY_CONFIG,
		});
		expect(unstagedDiff.files.map((f) => f.path)).toEqual(["notes.txt"]);
		expect(unstagedDiff.patch?.status).toBe("?");
		expect(unstagedDiff.patch?.additions).toBe(1);

		const allList = await computeDeskGitDiff({
			desk: "demo",
			deskPaths,
			scope: "all",
			securityConfig: DEFAULT_SECURITY_CONFIG,
		});
		expect(allList.totalFiles).toBe(3);

		const allDiff = await computeDeskGitDiff({
			desk: "demo",
			deskPaths,
			scope: "all",
			file: "src/index.ts",
			securityConfig: DEFAULT_SECURITY_CONFIG,
		});
		expect(allDiff.totalFiles).toBe(1);
		expect(allDiff.patch?.additions).toBe(1);
		expect(allDiff.patch?.deletions).toBe(1);
		expect(allDiff.commands.diff).toContain("git -C");
	});
});
