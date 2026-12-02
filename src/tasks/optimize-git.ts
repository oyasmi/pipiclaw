import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, mkdir, readdir, readFile, realpath, rm, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { Executor } from "../executor.js";
import { RecoverableToolError } from "../shared/recoverable-error.js";
import type { RetainedWorktreeInfo } from "./control.js";
import type { TaskOptimizationState } from "./frontmatter.js";

/**
 * Isolated Git worktree & immutable-boundary verification for `optimize` tasks (spec 076, D7).
 *
 * Layer 2 module: receives Layer 1 `Executor` as a parameter and never imports Layer 7
 * `src/subagents/worktree.ts` (INV-6). Never touches the user's original working directory or
 * branch (INV-3).
 */

function sq(value: string): string {
	return `'${value.replaceAll("'", `'\\''`)}'`;
}

async function runGit(
	executor: Executor,
	cwd: string,
	args: readonly string[],
): Promise<{ stdout: string; stderr: string; code: number }> {
	const command = `git ${args.map(sq).join(" ")}`;
	return executor.exec(command, { cwd, timeout: 60 });
}

function toPosixRelative(root: string, target: string): string {
	return relative(root, target).split(sep).join("/");
}

function isInsideRoot(realRoot: string, candidate: string): boolean {
	if (candidate.includes("\0")) return false;
	const rel = relative(realRoot, candidate);
	return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

export interface PreparedOptimizeWorktree {
	repoRoot: string;
	worktreePath: string;
	branch: string;
	baseHead: string;
}

/**
 * Validate `repoDir` as a Git repository, resolve its root & current `HEAD`, and create an
 * isolated worktree at `<deskDir>/work/<taskId>/opt-worktree` on branch `pipiclaw/opt/<taskId>`.
 */
export async function prepareOptimizeWorktree(
	executor: Executor,
	options: {
		deskDir: string;
		taskId: string;
		repoDir: string;
		/** Optional security check on the resolved Git repository root before creating branch/worktree. */
		verifyRepoRoot?: (repoRoot: string) => void;
	},
): Promise<PreparedOptimizeWorktree> {
	if (!existsSync(options.repoDir)) {
		throw new RecoverableToolError(`Repository directory does not exist: ${options.repoDir}`);
	}
	const rootRes = await runGit(executor, options.repoDir, ["rev-parse", "--show-toplevel"]);
	if (rootRes.code !== 0 || !rootRes.stdout.trim()) {
		throw new RecoverableToolError(
			`Directory "${options.repoDir}" is not inside a Git repository. Optimize tasks require a Git repository for isolated worktree rollback.`,
		);
	}
	const repoRoot = rootRes.stdout.trim();
	options.verifyRepoRoot?.(repoRoot);

	const headRes = await runGit(executor, repoRoot, ["rev-parse", "HEAD"]);
	if (headRes.code !== 0 || !headRes.stdout.trim()) {
		throw new RecoverableToolError(
			`Git repository "${repoRoot}" has no HEAD commit yet. Make an initial commit before creating an optimize task.`,
		);
	}
	const baseHead = headRes.stdout.trim();
	const branch = `pipiclaw/opt/${options.taskId}`;
	const worktreePath = join(options.deskDir, "work", options.taskId, "opt-worktree");

	await mkdir(dirname(worktreePath), { recursive: true });
	const addRes = await runGit(executor, repoRoot, ["worktree", "add", "-b", branch, worktreePath, baseHead]);
	if (addRes.code !== 0) {
		throw new RecoverableToolError(
			`Failed to create isolated optimize worktree on branch "${branch}": ${addRes.stderr.trim() || addRes.stdout.trim()}`,
		);
	}
	return { repoRoot, worktreePath, branch, baseHead };
}

/** Best-effort cleanup of an optimize worktree and its dedicated branch. */
export async function removeOptimizeWorktree(
	executor: Executor,
	target: { repoRoot: string; worktreePath: string; branch: string },
): Promise<void> {
	await runGit(executor, target.repoRoot, ["worktree", "remove", "--force", target.worktreePath]).catch(
		() => undefined,
	);
	if (existsSync(target.worktreePath)) {
		await rm(target.worktreePath, { recursive: true, force: true }).catch(() => undefined);
	}
	await runGit(executor, target.repoRoot, ["branch", "-D", target.branch]).catch(() => undefined);
}

async function collectFileHashes(
	realRoot: string,
	currentPath: string,
	out: Record<string, string>,
	allowMissing: boolean,
	visitedDirs = new Set<string>(),
): Promise<void> {
	if (!existsSync(currentPath)) {
		if (allowMissing) return;
		throw new RecoverableToolError(
			`Immutable path does not exist in repository: ${toPosixRelative(realRoot, currentPath)}`,
		);
	}
	const lst = await lstat(currentPath);
	const resolved = await realpath(currentPath);
	if (!isInsideRoot(realRoot, resolved)) {
		throw new RecoverableToolError(
			`Immutable path "${toPosixRelative(realRoot, currentPath)}" resolves outside the repository (symlink escape blocked).`,
		);
	}
	const targetStat = lst.isSymbolicLink() ? await stat(resolved) : lst;
	if (targetStat.isDirectory()) {
		if (visitedDirs.has(resolved)) return;
		visitedDirs.add(resolved);
		const entries = (await readdir(resolved)).sort();
		for (const entry of entries) {
			if (entry === ".git") continue;
			await collectFileHashes(realRoot, join(currentPath, entry), out, allowMissing, visitedDirs);
		}
		return;
	}
	if (targetStat.isFile()) {
		const data = await readFile(resolved);
		const rel = toPosixRelative(realRoot, currentPath);
		out[rel] = createHash("sha256").update(data).digest("hex");
	}
}

/**
 * Snapshot SHA-256 digests of all files covered by `immutablePaths` inside `worktreePath`.
 * Expands directories recursively and rejects symlinks escaping the worktree root.
 */
export async function snapshotImmutableHashes(
	worktreePath: string,
	immutablePaths: readonly string[],
): Promise<Record<string, string>> {
	const realRoot = await realpath(worktreePath);
	const hashes: Record<string, string> = {};
	for (const relPath of immutablePaths) {
		const fullPath = resolve(realRoot, relPath);
		if (!isInsideRoot(realRoot, fullPath)) {
			throw new RecoverableToolError(`Immutable path "${relPath}" escapes the worktree root.`);
		}
		await collectFileHashes(realRoot, fullPath, hashes, false);
	}
	if (Object.keys(hashes).length === 0) {
		throw new RecoverableToolError(
			"immutablePaths matched no files. Specify at least one existing file or non-empty directory.",
		);
	}
	return hashes;
}

function normalizePorcelainPath(raw: string): string {
	const trimmed = raw.trim();
	const unquoted = trimmed.startsWith('"') && trimmed.endsWith('"') ? trimmed.slice(1, -1) : trimmed;
	return unquoted.replaceAll("\\", "/");
}

function parsePorcelainPaths(stdout: string): string[] {
	const paths: string[] = [];
	for (const line of stdout.split(/\r?\n/)) {
		if (line.length < 4) continue;
		const rest = line.slice(3).trim();
		const arrow = rest.indexOf(" -> ");
		if (arrow !== -1) {
			const from = normalizePorcelainPath(rest.slice(0, arrow));
			const to = normalizePorcelainPath(rest.slice(arrow + 4));
			if (from) paths.push(from);
			if (to) paths.push(to);
		} else {
			const parsed = normalizePorcelainPath(rest);
			if (parsed) paths.push(parsed);
		}
	}
	return paths;
}

function matchesAllowlist(filePath: string, allowlist: readonly string[]): boolean {
	return allowlist.some((entry) => filePath === entry || filePath.startsWith(`${entry}/`));
}

/**
 * Deterministically verify immutable SHA-256 integrity and optional `mutablePaths` allowlist
 * before running `evalCommand` (INV-2). Throws `RecoverableToolError` on any violation.
 */
export async function verifyOptimizeBoundaries(
	executor: Executor,
	options: {
		worktreePath: string;
		incumbentSha: string;
		immutablePaths: readonly string[];
		baselineHashes: Readonly<Record<string, string>>;
		mutablePaths?: readonly string[];
	},
): Promise<void> {
	const realRoot = await realpath(options.worktreePath);
	const currentHashes: Record<string, string> = {};
	for (const relPath of options.immutablePaths) {
		const fullPath = resolve(realRoot, relPath);
		if (!isInsideRoot(realRoot, fullPath)) {
			throw new RecoverableToolError(`Immutable path "${relPath}" escapes the worktree root.`);
		}
		await collectFileHashes(realRoot, fullPath, currentHashes, true);
	}

	const violations: string[] = [];
	for (const [file, expectedHash] of Object.entries(options.baselineHashes)) {
		const actual = currentHashes[file];
		if (actual === undefined) violations.push(`${file} (deleted)`);
		else if (actual !== expectedHash) violations.push(`${file} (modified)`);
	}
	for (const file of Object.keys(currentHashes)) {
		if (!(file in options.baselineHashes)) violations.push(`${file} (added under immutable path)`);
	}
	if (violations.length > 0) {
		throw new RecoverableToolError(
			`Immutable boundary violated: ${violations.slice(0, 5).join(", ")}. Restore all immutablePaths to their baseline state (e.g. git checkout ${options.incumbentSha} -- <path>) before calling task_trial.`,
		);
	}

	if (options.mutablePaths && options.mutablePaths.length > 0) {
		const [statusRes, diffRes] = await Promise.all([
			runGit(executor, options.worktreePath, ["-c", "core.quotepath=false", "status", "--porcelain", "-uall"]),
			runGit(executor, options.worktreePath, [
				"-c",
				"core.quotepath=false",
				"diff",
				"--name-only",
				"--no-renames",
				options.incumbentSha,
			]),
		]);
		if (statusRes.code !== 0) {
			throw new Error(
				`git status failed in optimize worktree: ${statusRes.stderr.trim() || statusRes.stdout.trim()}`,
			);
		}
		if (diffRes.code !== 0) {
			throw new Error(`git diff failed in optimize worktree: ${diffRes.stderr.trim() || diffRes.stdout.trim()}`);
		}
		const touched = new Set<string>([
			...parsePorcelainPaths(statusRes.stdout),
			...diffRes.stdout
				.split(/\r?\n/)
				.map((line) => line.trim())
				.filter(Boolean),
		]);
		const disallowed = [...touched].filter((file) => !matchesAllowlist(file, options.mutablePaths!));
		if (disallowed.length > 0) {
			throw new RecoverableToolError(
				`Changes outside mutablePaths allowlist: ${disallowed.slice(0, 5).join(", ")}. Revert edits outside [${options.mutablePaths.join(", ")}] before calling task_trial.`,
			);
		}
	}
}

/** Whether the worktree has any uncommitted changes or commits ahead of `incumbentSha`. */
export async function hasOptimizeWorktreeChanges(
	executor: Executor,
	worktreePath: string,
	incumbentSha: string,
): Promise<boolean> {
	const [statusRes, headRes] = await Promise.all([
		runGit(executor, worktreePath, ["status", "--porcelain"]),
		runGit(executor, worktreePath, ["rev-parse", "HEAD"]),
	]);
	if (statusRes.code !== 0) {
		throw new Error(`git status failed in optimize worktree: ${statusRes.stderr.trim() || statusRes.stdout.trim()}`);
	}
	if (headRes.code !== 0 || !headRes.stdout.trim()) {
		throw new Error(`git rev-parse HEAD failed in optimize worktree: ${headRes.stderr.trim()}`);
	}
	return statusRes.stdout.trim().length > 0 || headRes.stdout.trim() !== incumbentSha;
}

/** Stage and commit a winning trial in the optimize worktree; returns the new commit SHA. */
export async function commitOptimizeKeep(
	executor: Executor,
	worktreePath: string,
	taskId: string,
	round: number,
	score: number,
): Promise<string> {
	const statusRes = await runGit(executor, worktreePath, ["status", "--porcelain"]);
	if (statusRes.stdout.trim().length > 0) {
		const addRes = await runGit(executor, worktreePath, ["add", "-A"]);
		if (addRes.code !== 0) {
			throw new Error(`git add failed in optimize worktree: ${addRes.stderr.trim()}`);
		}
		const msg = `opt(${taskId}): round ${round} score=${score}`;
		const commitRes = await runGit(executor, worktreePath, [
			"-c",
			"user.name=pipiclaw",
			"-c",
			"user.email=pipiclaw@local",
			"commit",
			"-m",
			msg,
		]);
		if (commitRes.code !== 0) {
			throw new Error(
				`git commit failed in optimize worktree: ${commitRes.stderr.trim() || commitRes.stdout.trim()}`,
			);
		}
	}
	const headRes = await runGit(executor, worktreePath, ["rev-parse", "HEAD"]);
	if (headRes.code !== 0 || !headRes.stdout.trim()) {
		throw new Error(`git rev-parse HEAD failed in optimize worktree: ${headRes.stderr.trim()}`);
	}
	return headRes.stdout.trim();
}

/** Hard-reset the optimize worktree back to `incumbentSha` and remove untracked files. */
export async function revertOptimizeWorktree(
	executor: Executor,
	worktreePath: string,
	incumbentSha: string,
): Promise<void> {
	const resetRes = await runGit(executor, worktreePath, ["reset", "--hard", incumbentSha]);
	if (resetRes.code !== 0) {
		throw new Error(`git reset --hard failed in optimize worktree: ${resetRes.stderr.trim()}`);
	}
	const cleanRes = await runGit(executor, worktreePath, ["clean", "-fd"]);
	if (cleanRes.code !== 0) {
		throw new Error(`git clean -fd failed in optimize worktree: ${cleanRes.stderr.trim()}`);
	}
}

/** Assert the optimize worktree is clean and at `incumbentSha` before closing as complete (D11). */
export async function verifyOptimizeCleanAtIncumbent(
	executor: Executor,
	worktreePath: string,
	incumbentSha: string,
): Promise<void> {
	if (!existsSync(worktreePath)) {
		throw new RecoverableToolError(`Optimize worktree is missing at "${worktreePath}".`);
	}
	const [headRes, statusRes] = await Promise.all([
		runGit(executor, worktreePath, ["rev-parse", "HEAD"]),
		runGit(executor, worktreePath, ["status", "--porcelain"]),
	]);
	if (headRes.code !== 0 || !headRes.stdout.trim()) {
		throw new Error(`git rev-parse HEAD failed in optimize worktree: ${headRes.stderr.trim()}`);
	}
	if (statusRes.code !== 0) {
		throw new Error(`git status failed in optimize worktree: ${statusRes.stderr.trim() || statusRes.stdout.trim()}`);
	}
	const head = headRes.stdout.trim();
	if (head !== incumbentSha) {
		throw new RecoverableToolError(
			`Optimize worktree HEAD (${head.slice(0, 12)}) does not match incumbent (${incumbentSha.slice(0, 12)}). Run task_trial to evaluate or reset to incumbent before completing.`,
		);
	}
	if (statusRes.stdout.trim().length > 0) {
		throw new RecoverableToolError(
			"Optimize worktree has uncommitted changes. Either evaluate them with task_trial or restore the worktree to the incumbent commit before completing.",
		);
	}
}

/**
 * On task close/cancel: retain the optimize worktree if it holds locked commits or dirty edits,
 * otherwise remove the worktree and delete its empty branch (D7.4).
 */
export async function finalizeOptimizeWorktree(
	executor: Executor,
	state: Pick<TaskOptimizationState, "repoRoot" | "worktreePath" | "branch" | "baseHead">,
): Promise<RetainedWorktreeInfo | undefined> {
	if (!existsSync(state.worktreePath)) return undefined;
	try {
		const [headRes, statusRes] = await Promise.all([
			runGit(executor, state.worktreePath, ["rev-parse", "HEAD"]),
			runGit(executor, state.worktreePath, ["status", "--porcelain"]),
		]);
		if (headRes.code !== 0 || statusRes.code !== 0) {
			return {
				runId: "optimize",
				path: state.worktreePath,
				branch: state.branch,
				headSha: state.baseHead,
				reason: "unavailable",
			};
		}
		const headSha = headRes.stdout.trim() || state.baseHead;
		const dirty = statusRes.stdout.trim().length > 0;
		const hasCommits = headSha !== state.baseHead;
		if (dirty || hasCommits) {
			return {
				runId: "optimize",
				path: state.worktreePath,
				branch: state.branch,
				headSha,
				reason: dirty ? "dirty" : "unmerged",
			};
		}
		await removeOptimizeWorktree(executor, state);
		return undefined;
	} catch {
		return {
			runId: "optimize",
			path: state.worktreePath,
			branch: state.branch,
			headSha: state.baseHead,
			reason: "unavailable",
		};
	}
}
