/**
 * Read-only managed worktree Git Diff engine for Web Console review (`GET /v1/console/desks/:desk/tasks/:id/diff`).
 *
 * Security & concurrency invariants:
 * - Never executes under `withTaskMutation`: callers pass an immutable snapshot of paths/SHAs.
 * - Zero shell interpolation: every Git invocation uses `execFile("git", ["--no-optional-locks", ...])`.
 * - Strict caps: 8s timeout, max 500 files, max 5,000 lines / 1 MiB per file diff, binary detection,
 *   and `guardPath(..., "read", ...)` enforcement before reading any untracked file content.
 */
import { existsSync } from "node:fs";
import type { SecurityConfig } from "../../security/types.js";
import {
	buildUntrackedPatch,
	DIFF_MAX_BYTES,
	DIFF_MAX_FILES,
	DIFF_MAX_LINES,
	GIT_DIFF_MAX_BUFFER_BYTES,
	GIT_DIFF_TIMEOUT_MS,
	isDiffFileAllowed,
	parseNameStatus,
	parseNumstat,
	parseUnifiedDiff,
	readUntrackedFileSafe,
	runGit,
	safeRunGit,
	shellQuote,
	splitNormalizedLines,
	validateDiffFilePath,
	validateGitRev,
} from "./git-diff-core.js";
import type {
	ConsoleDiffFilePatch,
	ConsoleDiffFileSummary,
	ConsoleDiffHostCommands,
	ConsoleDiffHunk,
	ConsoleDiffHunkLine,
	ConsoleDiffResult,
	DiffFileStatus,
} from "./wire-types.js";

export type {
	ConsoleDiffFilePatch,
	ConsoleDiffFileSummary,
	ConsoleDiffHostCommands,
	ConsoleDiffHunk,
	ConsoleDiffHunkLine,
	ConsoleDiffResult,
	DiffFileStatus,
};

export {
	DIFF_MAX_BYTES,
	DIFF_MAX_FILES,
	DIFF_MAX_LINES,
	GIT_DIFF_MAX_BUFFER_BYTES,
	GIT_DIFF_TIMEOUT_MS,
	parseUnifiedDiff,
	validateDiffFilePath,
	validateGitRev,
};

export interface ComputeWorktreeDiffTarget {
	source: string;
	repoRoot: string;
	worktreePath?: string;
	branch: string | null;
	baseHead: string;
	headSha?: string;
	/** Optional specific commit SHA (`experiments.jsonl` trial round). */
	rev?: string;
	/** Optional relative file path to return structured hunks for. */
	file?: string;
	/** Unified diff context lines (clamped to 0..10, default 3). */
	context?: number;
	/** Security context for guarding untracked file reads. */
	securityConfig?: SecurityConfig;
	deskPaths?: { workspaceDir: string; appHomeDir: string };
}

function buildHostCommands(target: {
	repoRoot: string;
	worktreePath?: string;
	worktreeExists: boolean;
	branch: string | null;
	baseHead: string;
	headSha?: string;
	rev?: string;
}): ConsoleDiffHostCommands {
	const repo = shellQuote(target.repoRoot);
	if (target.rev) {
		return {
			diff: `git -C ${repo} show ${target.rev}`,
			cherryPick: `git -C ${repo} cherry-pick ${target.rev}`,
		};
	}
	const rightRef = target.branch ?? target.headSha ?? "HEAD";
	const diff =
		target.worktreeExists && target.worktreePath
			? `git -C ${shellQuote(target.worktreePath)} diff ${target.baseHead}`
			: `git -C ${repo} diff ${target.baseHead}..${rightRef}`;
	return {
		diff,
		...(target.branch ? { merge: `git -C ${repo} merge --no-ff ${shellQuote(target.branch)}` } : {}),
		...(target.headSha && target.headSha !== target.baseHead
			? { cherryPick: `git -C ${repo} cherry-pick ${target.baseHead}..${target.headSha}` }
			: {}),
		...(target.worktreeExists && target.worktreePath
			? { status: `git -C ${shellQuote(target.worktreePath)} status` }
			: {}),
	};
}

/**
 * Compute read-only changed files and (when `target.file` is specified) structured diff hunks
 * for a managed Git worktree or historical trial commit.
 */
export async function computeWorktreeDiff(target: ComputeWorktreeDiffTarget): Promise<ConsoleDiffResult> {
	const baseHead = validateGitRev(target.baseHead);
	if (!baseHead) {
		throw new Error(`Invalid baseHead SHA: ${target.baseHead}`);
	}
	const rev = target.rev !== undefined ? validateGitRev(target.rev) : undefined;
	if (target.rev !== undefined && !rev) {
		throw new Error(`Invalid revision SHA: ${target.rev}`);
	}
	const requestedFile = target.file !== undefined ? validateDiffFilePath(target.file) : undefined;
	if (target.file !== undefined && !requestedFile) {
		throw new Error(`Invalid diff file path: ${target.file}`);
	}
	const contextLines = Math.max(0, Math.min(10, Math.trunc(target.context ?? 3)));

	const worktreeExists = Boolean(target.worktreePath && existsSync(target.worktreePath));
	const gitCwd = worktreeExists && target.worktreePath ? target.worktreePath : target.repoRoot;
	const cleanedFallback = !rev && !worktreeExists;
	if (!existsSync(gitCwd)) {
		if (cleanedFallback) {
			return {
				source: target.source,
				repoRoot: target.repoRoot,
				...(target.worktreePath ? { worktreePath: target.worktreePath } : {}),
				worktreeExists: false,
				cleanedFallback: true,
				branch: target.branch,
				baseHead,
				...(target.headSha ? { headSha: target.headSha } : {}),
				dirty: false,
				totalFiles: 0,
				filesTruncated: false,
				files: [],
				commands: buildHostCommands({
					repoRoot: target.repoRoot,
					worktreePath: target.worktreePath,
					worktreeExists: false,
					branch: target.branch,
					baseHead,
					headSha: target.headSha,
				}),
			};
		}
		throw new Error(`Git repository directory does not exist: ${gitCwd}`);
	}
	let headSha = target.headSha;
	let dirty = false;
	if (worktreeExists && target.worktreePath) {
		const liveHead = (await safeRunGit(target.worktreePath, ["rev-parse", "HEAD"]))?.trim();
		if (liveHead && validateGitRev(liveHead)) headSha = liveHead;
		const porcelain = (await safeRunGit(target.worktreePath, ["status", "--porcelain"])) ?? "";
		dirty = porcelain.trim().length > 0;
	}

	let nameStatusOut = "";
	let numstatOut = "";
	let rangeSpec: string | undefined;

	if (rev) {
		nameStatusOut = await runGit(gitCwd, ["show", "--format=", "--name-status", "-M", rev]);
		numstatOut = await runGit(gitCwd, ["show", "--format=", "--numstat", "-M", rev]);
	} else if (worktreeExists && target.worktreePath) {
		nameStatusOut = await runGit(target.worktreePath, ["diff", "--name-status", "-M", baseHead]);
		numstatOut = await runGit(target.worktreePath, ["diff", "--numstat", "-M", baseHead]);
	} else {
		const rightRef = (headSha && validateGitRev(headSha)) || target.branch || undefined;
		if (!rightRef) {
			return {
				source: target.source,
				repoRoot: target.repoRoot,
				...(target.worktreePath ? { worktreePath: target.worktreePath } : {}),
				worktreeExists: false,
				cleanedFallback: true,
				branch: target.branch,
				baseHead,
				...(headSha ? { headSha } : {}),
				dirty: false,
				totalFiles: 0,
				filesTruncated: false,
				files: [],
				commands: buildHostCommands({
					repoRoot: target.repoRoot,
					worktreePath: target.worktreePath,
					worktreeExists: false,
					branch: target.branch,
					baseHead,
					headSha,
				}),
			};
		}
		rangeSpec = `${baseHead}..${rightRef}`;
		const nsOut = await safeRunGit(gitCwd, ["diff", "--name-status", "-M", rangeSpec]);
		const stOut = nsOut !== undefined ? await safeRunGit(gitCwd, ["diff", "--numstat", "-M", rangeSpec]) : undefined;
		if (nsOut === undefined || stOut === undefined) {
			return {
				source: target.source,
				repoRoot: target.repoRoot,
				...(target.worktreePath ? { worktreePath: target.worktreePath } : {}),
				worktreeExists: false,
				cleanedFallback: true,
				branch: target.branch,
				baseHead,
				...(headSha ? { headSha } : {}),
				dirty: false,
				totalFiles: 0,
				filesTruncated: false,
				files: [],
				commands: buildHostCommands({
					repoRoot: target.repoRoot,
					worktreePath: target.worktreePath,
					worktreeExists: false,
					branch: target.branch,
					baseHead,
					headSha,
				}),
			};
		}
		nameStatusOut = nsOut;
		numstatOut = stOut;
	}

	const statuses = parseNameStatus(nameStatusOut);
	const stats = parseNumstat(numstatOut);
	const allFiles: ConsoleDiffFileSummary[] = [];

	for (const [filePath, info] of statuses.entries()) {
		if (!isDiffFileAllowed(gitCwd, filePath, target.securityConfig, target.deskPaths).allowed) continue;
		if (info.oldPath && !isDiffFileAllowed(gitCwd, info.oldPath, target.securityConfig, target.deskPaths).allowed) {
			continue;
		}
		const ns = stats.get(filePath);
		const additions = ns?.additions ?? 0;
		const deletions = ns?.deletions ?? 0;
		const binary = ns?.binary ?? false;
		allFiles.push({
			path: filePath,
			...(info.oldPath ? { oldPath: info.oldPath } : {}),
			status: info.status,
			additions,
			deletions,
			binary,
			...(additions + deletions > DIFF_MAX_LINES ? { tooLarge: true } : {}),
		});
	}

	const untrackedSet = new Set<string>();
	let cachedUntrackedRead:
		| {
				relPath: string;
				value: Awaited<ReturnType<typeof readUntrackedFileSafe>>;
		  }
		| undefined;
	if (!rev && worktreeExists && target.worktreePath) {
		const untrackedOut =
			(await safeRunGit(target.worktreePath, ["ls-files", "--others", "--exclude-standard"])) ?? "";
		const remainingCap = Math.max(0, DIFF_MAX_FILES - allFiles.length + 1);
		let addedUntracked = 0;
		for (const rawLine of untrackedOut.split("\n")) {
			const relPath = rawLine.trim();
			if (!relPath || statuses.has(relPath)) continue;
			if (!validateDiffFilePath(relPath)) continue;
			const isRequested = relPath === requestedFile;
			if (!isRequested && addedUntracked >= remainingCap) continue;
			const probe = await readUntrackedFileSafe(
				target.worktreePath,
				relPath,
				target.securityConfig,
				target.deskPaths,
				!isRequested,
			);
			if (!probe.allowed) continue;
			untrackedSet.add(relPath);
			if (isRequested) cachedUntrackedRead = { relPath, value: probe };
			const lineCount = probe.text ? splitNormalizedLines(probe.text).length : 0;
			allFiles.push({
				path: relPath,
				status: "?",
				additions: probe.binary || probe.tooLarge ? 0 : lineCount,
				deletions: 0,
				binary: probe.binary,
				untracked: true,
				...(probe.tooLarge || lineCount > DIFF_MAX_LINES ? { tooLarge: true } : {}),
				sizeBytes: probe.sizeBytes,
			});
			addedUntracked++;
		}
	}

	allFiles.sort((a, b) => a.path.localeCompare(b.path));
	const totalFiles = allFiles.length;
	const filesTruncated = totalFiles > DIFF_MAX_FILES;
	const files = filesTruncated ? allFiles.slice(0, DIFF_MAX_FILES) : allFiles;

	let patch: ConsoleDiffFilePatch | undefined;
	if (requestedFile) {
		const summary = allFiles.find((f) => f.path === requestedFile);
		if (summary) {
			if (untrackedSet.has(requestedFile) && target.worktreePath) {
				const read =
					cachedUntrackedRead?.relPath === requestedFile
						? cachedUntrackedRead.value
						: await readUntrackedFileSafe(
								target.worktreePath,
								requestedFile,
								target.securityConfig,
								target.deskPaths,
								false,
							);
				if (!read.allowed) {
					patch = {
						path: requestedFile,
						status: "?",
						additions: 0,
						deletions: 0,
						binary: false,
						truncated: true,
						truncatedReason: read.reason ?? "Blocked by path policy.",
						lineCount: 0,
						byteLength: 0,
						hunks: [],
					};
				} else if (read.binary) {
					patch = {
						path: requestedFile,
						status: "?",
						additions: 0,
						deletions: 0,
						binary: true,
						truncated: false,
						lineCount: 0,
						byteLength: read.sizeBytes,
						hunks: [],
					};
				} else if (read.tooLarge || read.text === undefined) {
					patch = {
						path: requestedFile,
						status: "?",
						additions: 0,
						deletions: 0,
						binary: false,
						truncated: true,
						truncatedReason: `Untracked file exceeds the ${Math.round(DIFF_MAX_BYTES / 1024)} KiB preview limit.`,
						lineCount: 0,
						byteLength: read.sizeBytes,
						hunks: [],
					};
				} else {
					patch = buildUntrackedPatch(requestedFile, read.text, read.sizeBytes);
				}
			} else if (summary.binary) {
				patch = {
					path: summary.path,
					...(summary.oldPath ? { oldPath: summary.oldPath } : {}),
					status: summary.status,
					additions: 0,
					deletions: 0,
					binary: true,
					truncated: false,
					lineCount: 0,
					byteLength: 0,
					hunks: [],
				};
			} else if (summary.additions + summary.deletions > DIFF_MAX_LINES) {
				patch = {
					path: summary.path,
					...(summary.oldPath ? { oldPath: summary.oldPath } : {}),
					status: summary.status,
					additions: summary.additions,
					deletions: summary.deletions,
					binary: false,
					truncated: true,
					truncatedReason: `Diff has ${summary.additions + summary.deletions} changed lines (exceeds ${DIFF_MAX_LINES}-line preview limit).`,
					lineCount: summary.additions + summary.deletions,
					byteLength: 0,
					hunks: [],
				};
			} else {
				const newPolicy = isDiffFileAllowed(gitCwd, summary.path, target.securityConfig, target.deskPaths);
				const oldPolicy = summary.oldPath
					? isDiffFileAllowed(gitCwd, summary.oldPath, target.securityConfig, target.deskPaths)
					: { allowed: true };
				if (!newPolicy.allowed || !oldPolicy.allowed) {
					patch = {
						path: summary.path,
						...(summary.oldPath ? { oldPath: summary.oldPath } : {}),
						status: summary.status,
						additions: 0,
						deletions: 0,
						binary: false,
						truncated: true,
						truncatedReason: newPolicy.reason ?? oldPolicy.reason ?? "Blocked by path policy.",
						lineCount: 0,
						byteLength: 0,
						hunks: [],
					};
				} else {
					const pathArgs = summary.oldPath ? ["--", summary.oldPath, summary.path] : ["--", summary.path];
					let rawPatch = "";
					if (rev) {
						rawPatch = await runGit(gitCwd, ["show", "--format=", `-U${contextLines}`, "-M", rev, ...pathArgs]);
					} else if (worktreeExists && target.worktreePath) {
						rawPatch = await runGit(target.worktreePath, [
							"diff",
							`-U${contextLines}`,
							"-M",
							baseHead,
							...pathArgs,
						]);
					} else if (rangeSpec) {
						rawPatch = await runGit(gitCwd, ["diff", `-U${contextLines}`, "-M", rangeSpec, ...pathArgs]);
					}
					const byteLength = Buffer.byteLength(rawPatch, "utf8");
					if (byteLength > DIFF_MAX_BYTES) {
						patch = {
							path: summary.path,
							...(summary.oldPath ? { oldPath: summary.oldPath } : {}),
							status: summary.status,
							additions: summary.additions,
							deletions: summary.deletions,
							binary: false,
							truncated: true,
							truncatedReason: `Patch size (${Math.round(byteLength / 1024)} KiB) exceeds the ${Math.round(DIFF_MAX_BYTES / 1024)} KiB preview limit.`,
							lineCount: rawPatch.split("\n").length,
							byteLength,
							hunks: [],
						};
					} else {
						const parsed = parseUnifiedDiff(rawPatch);
						if (parsed.lineCount > DIFF_MAX_LINES) {
							patch = {
								path: summary.path,
								...(summary.oldPath ? { oldPath: summary.oldPath } : {}),
								status: summary.status,
								additions: parsed.additions,
								deletions: parsed.deletions,
								binary: parsed.binary,
								truncated: true,
								truncatedReason: `Patch has ${parsed.lineCount} lines (exceeds ${DIFF_MAX_LINES}-line preview limit).`,
								lineCount: parsed.lineCount,
								byteLength,
								hunks: [],
							};
						} else {
							patch = {
								path: summary.path,
								...(summary.oldPath ? { oldPath: summary.oldPath } : {}),
								status: summary.status,
								additions: parsed.additions || summary.additions,
								deletions: parsed.deletions || summary.deletions,
								binary: parsed.binary || summary.binary,
								truncated: false,
								lineCount: parsed.lineCount,
								byteLength,
								hunks: parsed.binary ? [] : parsed.hunks,
							};
						}
					}
				}
			}
		}
	}

	return {
		source: target.source,
		repoRoot: target.repoRoot,
		...(target.worktreePath ? { worktreePath: target.worktreePath } : {}),
		worktreeExists,
		cleanedFallback,
		branch: target.branch,
		baseHead,
		...(headSha ? { headSha } : {}),
		...(rev ? { rev } : {}),
		dirty,
		totalFiles,
		filesTruncated,
		files,
		...(patch ? { patch } : {}),
		commands: buildHostCommands({
			repoRoot: target.repoRoot,
			worktreePath: target.worktreePath,
			worktreeExists,
			branch: target.branch,
			baseHead,
			headSha,
			rev,
		}),
	};
}
