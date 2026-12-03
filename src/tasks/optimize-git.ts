import { createHash, randomBytes } from "node:crypto";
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
	env?: Record<string, string>,
): Promise<{ stdout: string; stderr: string; code: number }> {
	const command = `git ${args.map(sq).join(" ")}`;
	return executor.exec(command, { cwd, timeout: 60, ...(env ? { env } : {}) });
}

async function readHeadSha(executor: Executor, worktreePath: string): Promise<string> {
	const headRes = await runGit(executor, worktreePath, ["rev-parse", "HEAD"]);
	if (headRes.code !== 0 || !headRes.stdout.trim()) {
		throw new Error(`git rev-parse HEAD failed in optimize worktree: ${headRes.stderr.trim()}`);
	}
	return headRes.stdout.trim();
}

function parseNulPaths(stdout: string): string[] {
	return stdout
		.split("\0")
		.map((entry) => entry.replaceAll("\\", "/"))
		.filter(Boolean);
}

async function readTreeDiffPaths(
	executor: Executor,
	worktreePath: string,
	baseSha: string,
	treeSha: string,
): Promise<string[]> {
	const diffRes = await runGit(executor, worktreePath, [
		"-c",
		"core.quotepath=false",
		"diff-tree",
		"--no-commit-id",
		"--name-only",
		"-r",
		"--no-renames",
		"-z",
		baseSha,
		treeSha,
	]);
	if (diffRes.code !== 0) {
		throw new Error(`git diff-tree failed in optimize worktree: ${diffRes.stderr.trim() || diffRes.stdout.trim()}`);
	}
	return parseNulPaths(diffRes.stdout);
}

async function withTempIndex<T>(tempDir: string, fn: (env: Record<string, string>) => Promise<T>): Promise<T> {
	await mkdir(tempDir, { recursive: true });
	const indexPath = join(tempDir, `opt-index-${randomBytes(4).toString("hex")}`);
	try {
		return await fn({ GIT_INDEX_FILE: indexPath });
	} finally {
		await rm(indexPath, { force: true }).catch(() => undefined);
		await rm(`${indexPath}.lock`, { force: true }).catch(() => undefined);
	}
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

function matchesPathList(filePath: string, paths: readonly string[]): boolean {
	return paths.some((entry) => filePath === entry || filePath.startsWith(`${entry}/`));
}

/**
 * Deterministically verify `immutablePaths` SHA-256 integrity on disk (rejecting symlink escapes,
 * deletions, edits, and files added inside immutable directories). Throws `RecoverableToolError`.
 */
async function verifyOptimizeImmutablePaths(options: {
	worktreePath: string;
	incumbentSha: string;
	immutablePaths: readonly string[];
	baselineHashes: Readonly<Record<string, string>>;
}): Promise<void> {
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
}

export interface OptimizeCandidateSnapshot {
	treeSha: string;
	changedFiles: string[];
}

function assertTreeDiffBoundaries(
	changedFiles: readonly string[],
	options: {
		incumbentSha: string;
		immutablePaths: readonly string[];
		mutablePaths?: readonly string[];
		worktreePath: string;
	},
): void {
	if (changedFiles.length === 0) {
		throw new RecoverableToolError(
			`No changes detected in ${options.worktreePath} since incumbent ${options.incumbentSha.slice(0, 12)}. Make a concrete edit before calling task_trial.`,
		);
	}
	const immutableTouched = changedFiles.filter((file) => matchesPathList(file, options.immutablePaths));
	if (immutableTouched.length > 0) {
		throw new RecoverableToolError(
			`Immutable boundary violated: ${immutableTouched.slice(0, 5).join(", ")}. Restore all immutablePaths to their baseline state (e.g. git checkout ${options.incumbentSha} -- <path>) before calling task_trial.`,
		);
	}
	if (options.mutablePaths && options.mutablePaths.length > 0) {
		const disallowed = changedFiles.filter((file) => !matchesPathList(file, options.mutablePaths!));
		if (disallowed.length > 0) {
			throw new RecoverableToolError(
				`Changes outside mutablePaths allowlist: ${disallowed.slice(0, 5).join(", ")}. Revert edits outside [${options.mutablePaths.join(", ")}] before calling task_trial.`,
			);
		}
	}
}

/**
 * Phase 1 pre-eval validation and immutable candidate tree snapshot (spec 076, INV-2):
 * - Enforces `HEAD === incumbentSha` (no stray manual commits);
 * - Enforces `immutablePaths` SHA-256 integrity;
 * - When `baseline` is true, enforces a completely clean worktree bound to `baseHead` (never
 *   evaluating or committing dirty edits as baseline);
 * - When `baseline` is false, snapshots the candidate working tree into an immutable Git tree
 *   object via an isolated temp `GIT_INDEX_FILE` and verifies the exact diff against
 *   `immutablePaths` and `mutablePaths`.
 */
export async function snapshotOptimizeCandidate(
	executor: Executor,
	options: {
		worktreePath: string;
		incumbentSha: string;
		immutablePaths: readonly string[];
		baselineHashes: Readonly<Record<string, string>>;
		mutablePaths?: readonly string[];
		tempDir: string;
		baseline: boolean;
	},
): Promise<OptimizeCandidateSnapshot> {
	if (!existsSync(options.worktreePath)) {
		throw new RecoverableToolError(`Optimize worktree is missing at "${options.worktreePath}".`);
	}
	const head = await readHeadSha(executor, options.worktreePath);
	if (head !== options.incumbentSha) {
		throw new RecoverableToolError(
			options.baseline
				? `Baseline round requires worktree HEAD to match baseHead (${options.incumbentSha.slice(0, 12)}), found ${head.slice(0, 12)}. Reset the worktree to ${options.incumbentSha.slice(0, 12)} before calling task_trial.`
				: `Optimize worktree HEAD (${head.slice(0, 12)}) does not match incumbent (${options.incumbentSha.slice(0, 12)}). Keep candidate edits uncommitted on top of ${options.incumbentSha.slice(0, 12)} (or reset to incumbent) before calling task_trial.`,
		);
	}

	await verifyOptimizeImmutablePaths(options);

	if (options.baseline) {
		const statusRes = await runGit(executor, options.worktreePath, ["status", "--porcelain"]);
		if (statusRes.code !== 0) {
			throw new Error(
				`git status failed in optimize worktree: ${statusRes.stderr.trim() || statusRes.stdout.trim()}`,
			);
		}
		if (statusRes.stdout.trim().length > 0) {
			throw new RecoverableToolError(
				`Baseline round requires a clean worktree at baseHead (${options.incumbentSha.slice(0, 12)}). Revert uncommitted edits and remove untracked files before calling task_trial.`,
			);
		}
		const treeRes = await runGit(executor, options.worktreePath, ["rev-parse", `${options.incumbentSha}^{tree}`]);
		if (treeRes.code !== 0 || !treeRes.stdout.trim()) {
			throw new Error(
				`git rev-parse tree failed in optimize worktree: ${treeRes.stderr.trim() || treeRes.stdout.trim()}`,
			);
		}
		return { treeSha: treeRes.stdout.trim(), changedFiles: [] };
	}

	return withTempIndex(options.tempDir, async (env) => {
		const readTreeRes = await runGit(executor, options.worktreePath, ["read-tree", options.incumbentSha], env);
		if (readTreeRes.code !== 0) {
			throw new Error(
				`git read-tree failed in optimize worktree: ${readTreeRes.stderr.trim() || readTreeRes.stdout.trim()}`,
			);
		}
		const addRes = await runGit(executor, options.worktreePath, ["add", "-A"], env);
		if (addRes.code !== 0) {
			throw new Error(`git add failed in optimize worktree: ${addRes.stderr.trim() || addRes.stdout.trim()}`);
		}
		const writeTreeRes = await runGit(executor, options.worktreePath, ["write-tree"], env);
		if (writeTreeRes.code !== 0 || !writeTreeRes.stdout.trim()) {
			throw new Error(
				`git write-tree failed in optimize worktree: ${writeTreeRes.stderr.trim() || writeTreeRes.stdout.trim()}`,
			);
		}
		const treeSha = writeTreeRes.stdout.trim();
		const changedFiles = await readTreeDiffPaths(executor, options.worktreePath, options.incumbentSha, treeSha);
		assertTreeDiffBoundaries(changedFiles, options);
		return { treeSha, changedFiles };
	});
}

export type PostEvalVerification = { ok: true } | { ok: false; reason: string };

/**
 * Phase 3 post-eval verification before committing a winning trial:
 * - Confirms worktree `HEAD` did not drift during `evalCommand`;
 * - Re-verifies `immutablePaths` SHA-256 on disk;
 * - Verifies none of the tracked or pre-eval candidate files in `candidateTreeSha` were modified
 *   or deleted while `evalCommand` ran (untracked eval byproducts such as build reports are ignored
 *   here, excluded from the commit tree, and cleaned when syncing the worktree);
 * - Re-verifies the exact tree diff to be committed against `immutablePaths` and `mutablePaths`.
 */
export async function verifyOptimizePostEval(
	executor: Executor,
	options: {
		worktreePath: string;
		incumbentSha: string;
		candidateTreeSha: string;
		immutablePaths: readonly string[];
		baselineHashes: Readonly<Record<string, string>>;
		mutablePaths?: readonly string[];
		tempDir: string;
		baseline: boolean;
	},
): Promise<PostEvalVerification> {
	if (!existsSync(options.worktreePath)) {
		return { ok: false, reason: `Optimize worktree is missing at "${options.worktreePath}".` };
	}
	const head = await readHeadSha(executor, options.worktreePath);
	if (head !== options.incumbentSha) {
		return {
			ok: false,
			reason: `Worktree HEAD changed while evalCommand was running (expected ${options.incumbentSha.slice(0, 12)}, found ${head.slice(0, 12)}).`,
		};
	}
	try {
		await verifyOptimizeImmutablePaths(options);
	} catch (error) {
		if (error instanceof RecoverableToolError) {
			return { ok: false, reason: error.message };
		}
		throw error;
	}

	const mutated = await withTempIndex(options.tempDir, async (env) => {
		const readTreeRes = await runGit(executor, options.worktreePath, ["read-tree", options.candidateTreeSha], env);
		if (readTreeRes.code !== 0) {
			throw new Error(
				`git read-tree failed in optimize worktree: ${readTreeRes.stderr.trim() || readTreeRes.stdout.trim()}`,
			);
		}
		// Refresh stat cache against the working tree; non-zero exit is expected when files differ.
		await runGit(executor, options.worktreePath, ["update-index", "-q", "--refresh"], env);
		const diffRes = await runGit(
			executor,
			options.worktreePath,
			["-c", "core.quotepath=false", "diff-files", "--name-only", "-z"],
			env,
		);
		if (diffRes.code !== 0) {
			throw new Error(
				`git diff-files failed in optimize worktree: ${diffRes.stderr.trim() || diffRes.stdout.trim()}`,
			);
		}
		return parseNulPaths(diffRes.stdout);
	});

	if (mutated.length > 0) {
		return {
			ok: false,
			reason: `Worktree files changed while evalCommand was running: ${mutated.slice(0, 5).join(", ")}. Refusing to commit unverified changes; keep evalCommand read-only on tracked/candidate files.`,
		};
	}

	if (!options.baseline) {
		try {
			const changedFiles = await readTreeDiffPaths(
				executor,
				options.worktreePath,
				options.incumbentSha,
				options.candidateTreeSha,
			);
			assertTreeDiffBoundaries(changedFiles, options);
		} catch (error) {
			if (error instanceof RecoverableToolError) {
				return { ok: false, reason: error.message };
			}
			throw error;
		}
	}

	return { ok: true };
}

/**
 * Create an immutable Git commit object from an already-verified candidate tree WITHOUT advancing
 * the branch ref yet. Used before the ledger commit point so crashes never leave orphan branch
 * tips ahead of `experiments.jsonl`.
 */
export async function createOptimizeCommitObject(
	executor: Executor,
	options: {
		worktreePath: string;
		treeSha: string;
		parentSha: string;
		taskId: string;
		round: number;
		score: number;
	},
): Promise<string> {
	const msg = `opt(${options.taskId}): round ${options.round} score=${options.score}`;
	const commitRes = await runGit(executor, options.worktreePath, [
		"-c",
		"user.name=pipiclaw",
		"-c",
		"user.email=pipiclaw@local",
		"commit-tree",
		options.treeSha,
		"-p",
		options.parentSha,
		"-m",
		msg,
	]);
	if (commitRes.code !== 0 || !commitRes.stdout.trim()) {
		throw new Error(
			`git commit-tree failed in optimize worktree: ${commitRes.stderr.trim() || commitRes.stdout.trim()}`,
		);
	}
	return commitRes.stdout.trim();
}

/**
 * Idempotently align the optimize branch ref, `HEAD`, index, and working tree to `targetSha`,
 * removing untracked files (including eval byproducts). Safe to replay after crashes.
 */
export async function syncOptimizeWorktree(
	executor: Executor,
	worktreePath: string,
	branch: string,
	targetSha: string,
): Promise<void> {
	const existsRes = await runGit(executor, worktreePath, ["cat-file", "-e", `${targetSha}^{commit}`]);
	if (existsRes.code !== 0) {
		throw new Error(
			`Optimize commit ${targetSha.slice(0, 12)} does not exist in worktree "${worktreePath}": ${existsRes.stderr.trim()}`,
		);
	}
	const refRes = await runGit(executor, worktreePath, ["update-ref", `refs/heads/${branch}`, targetSha]);
	if (refRes.code !== 0) {
		throw new Error(`git update-ref failed in optimize worktree: ${refRes.stderr.trim() || refRes.stdout.trim()}`);
	}
	const symRes = await runGit(executor, worktreePath, ["symbolic-ref", "HEAD", `refs/heads/${branch}`]);
	if (symRes.code !== 0) {
		throw new Error(`git symbolic-ref failed in optimize worktree: ${symRes.stderr.trim() || symRes.stdout.trim()}`);
	}
	const resetRes = await runGit(executor, worktreePath, ["reset", "--hard", targetSha]);
	if (resetRes.code !== 0) {
		throw new Error(`git reset --hard failed in optimize worktree: ${resetRes.stderr.trim()}`);
	}
	const cleanRes = await runGit(executor, worktreePath, ["clean", "-fd"]);
	if (cleanRes.code !== 0) {
		throw new Error(`git clean -fd failed in optimize worktree: ${cleanRes.stderr.trim()}`);
	}
}

/**
 * If the worktree `HEAD` is strictly behind a committed `targetSha` (ancestor of `targetSha`),
 * fast-forward and clean it idempotently. Never overwrites commits that are ahead or diverged.
 */
export async function fastForwardOptimizeWorktreeIfBehind(
	executor: Executor,
	worktreePath: string,
	branch: string,
	targetSha: string,
): Promise<boolean> {
	if (!existsSync(worktreePath)) return false;
	const head = await readHeadSha(executor, worktreePath);
	if (head === targetSha) return false;
	const existsRes = await runGit(executor, worktreePath, ["cat-file", "-e", `${targetSha}^{commit}`]);
	if (existsRes.code !== 0) return false;
	const ancestorRes = await runGit(executor, worktreePath, ["merge-base", "--is-ancestor", head, targetSha]);
	if (ancestorRes.code !== 0) return false;
	await syncOptimizeWorktree(executor, worktreePath, branch, targetSha);
	return true;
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
