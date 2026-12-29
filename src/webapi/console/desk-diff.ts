/**
 * Read-only live Git status & diff engine for a Desk's working directory (`cwd`).
 *
 * Returns `{ isGitRepo: false }` cleanly for non-Git desks. Never mutates repository state
 * and reuses `git-diff-core.ts` security caps and env scrubbing.
 */
import { realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import type { SecurityConfig } from "../../security/types.js";
import {
	buildUntrackedPatch,
	DIFF_MAX_BYTES,
	DIFF_MAX_FILES,
	DIFF_MAX_LINES,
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
} from "./git-diff-core.js";
import type { ConsoleDeskPaths } from "./port.js";
import type {
	ConsoleDiffFilePatch,
	ConsoleDiffFileSummary,
	ConsoleDiffHostCommands,
	DiffFileStatus,
} from "./wire-types.js";
import type {
	ConsoleDeskGitDiffResult,
	ConsoleDeskGitDiffScope,
	ConsoleDeskGitStatusFile,
	ConsoleDeskGitStatusResult,
} from "./workbench-types.js";

function toCwdRelative(repoRootReal: string, cwdReal: string, repoRelPath: string): string | undefined {
	const full = resolve(repoRootReal, repoRelPath);
	const rel = relative(cwdReal, full);
	if (!rel || rel.startsWith("..") || isAbsolute(rel) || rel.startsWith(`..${sep}`)) {
		return undefined;
	}
	return rel.split(sep).join("/");
}

function deriveStatusLetter(xy: string): DiffFileStatus {
	if (xy.includes("U") || xy === "AA" || xy === "DD") return "M";
	const ch = xy[0] !== "." ? xy[0] : xy[1];
	if (ch === "A" || ch === "M" || ch === "D" || ch === "R" || ch === "C") return ch;
	return "M";
}

function buildDeskHostCommands(cwd: string, scope: ConsoleDeskGitDiffScope, file?: string): ConsoleDiffHostCommands {
	const quotedCwd = shellQuote(cwd);
	const suffix = file ? ` -- ${shellQuote(file)}` : "";
	const diff =
		scope === "staged"
			? `git -C ${quotedCwd} diff --cached${suffix}`
			: scope === "unstaged"
				? `git -C ${quotedCwd} diff${suffix}`
				: `git -C ${quotedCwd} diff HEAD${suffix}`;
	return {
		diff,
		status: `git -C ${quotedCwd} status`,
	};
}

function parsePorcelainV2BranchAndFiles(
	stdout: string,
	repoRootReal: string,
	cwdReal: string,
): {
	branch?: string;
	headSha?: string;
	upstream?: string;
	ahead?: number;
	behind?: number;
	files: ConsoleDeskGitStatusFile[];
} {
	let branch: string | undefined;
	let headSha: string | undefined;
	let upstream: string | undefined;
	let ahead: number | undefined;
	let behind: number | undefined;
	const files: ConsoleDeskGitStatusFile[] = [];

	const tokens = stdout.split("\0");
	for (let i = 0; i < tokens.length; i++) {
		const record = tokens[i];
		if (!record) continue;
		if (record.startsWith("# branch.oid ")) {
			const oid = record.slice("# branch.oid ".length).trim();
			if (oid && oid !== "(initial)") headSha = oid;
		} else if (record.startsWith("# branch.head ")) {
			const head = record.slice("# branch.head ".length).trim();
			if (head && head !== "(detached)") branch = head;
		} else if (record.startsWith("# branch.upstream ")) {
			upstream = record.slice("# branch.upstream ".length).trim() || undefined;
		} else if (record.startsWith("# branch.ab ")) {
			const match = /\+(\d+)\s+-(\d+)/.exec(record);
			if (match) {
				ahead = Number.parseInt(match[1]!, 10);
				behind = Number.parseInt(match[2]!, 10);
			}
		} else if (record.startsWith("1 ")) {
			// `1 XY sub mH mI mW hH hI path`
			const parts = record.split(" ");
			const xy = parts[1] ?? "..";
			const repoPath = parts.slice(8).join(" ");
			const relPath = toCwdRelative(repoRootReal, cwdReal, repoPath);
			if (!relPath) continue;
			files.push({
				path: relPath,
				indexStatus: xy[0] ?? ".",
				worktreeStatus: xy[1] ?? ".",
				status: deriveStatusLetter(xy),
				staged: xy[0] !== "." && xy[0] !== "?",
				unstaged: xy[1] !== "." && xy[1] !== "?",
				untracked: false,
				conflict: false,
			});
		} else if (record.startsWith("2 ")) {
			// `2 XY sub mH mI mW hH hI Xscore newPath\0oldPath`
			const parts = record.split(" ");
			const xy = parts[1] ?? "..";
			const newRepoPath = parts.slice(9).join(" ");
			const oldRepoPath = tokens[i + 1] ?? "";
			i += 1;
			const relPath = toCwdRelative(repoRootReal, cwdReal, newRepoPath);
			if (!relPath) continue;
			const relOld = oldRepoPath ? toCwdRelative(repoRootReal, cwdReal, oldRepoPath) : undefined;
			files.push({
				path: relPath,
				...(relOld ? { oldPath: relOld } : {}),
				indexStatus: xy[0] ?? ".",
				worktreeStatus: xy[1] ?? ".",
				status: deriveStatusLetter(xy),
				staged: xy[0] !== ".",
				unstaged: xy[1] !== ".",
				untracked: false,
				conflict: false,
			});
		} else if (record.startsWith("u ")) {
			// `u XY sub m1 m2 m3 mW h1 h2 h3 path`
			const parts = record.split(" ");
			const xy = parts[1] ?? "UU";
			const repoPath = parts.slice(10).join(" ");
			const relPath = toCwdRelative(repoRootReal, cwdReal, repoPath);
			if (!relPath) continue;
			files.push({
				path: relPath,
				indexStatus: xy[0] ?? "U",
				worktreeStatus: xy[1] ?? "U",
				status: "M",
				staged: true,
				unstaged: true,
				untracked: false,
				conflict: true,
			});
		} else if (record.startsWith("? ")) {
			const repoPath = record.slice(2);
			const relPath = toCwdRelative(repoRootReal, cwdReal, repoPath);
			if (!relPath) continue;
			files.push({
				path: relPath,
				indexStatus: "?",
				worktreeStatus: "?",
				status: "?",
				staged: false,
				unstaged: false,
				untracked: true,
				conflict: false,
			});
		}
	}

	return { branch, headSha, upstream, ahead, behind, files };
}

export async function computeDeskGitStatus(options: {
	desk: string;
	deskPaths: ConsoleDeskPaths;
	securityConfig: SecurityConfig;
}): Promise<ConsoleDeskGitStatusResult> {
	let cwdReal: string;
	try {
		cwdReal = await realpath(options.deskPaths.cwd);
	} catch {
		return {
			desk: options.desk,
			cwd: options.deskPaths.cwd,
			isGitRepo: false,
			dirty: false,
			stagedCount: 0,
			unstagedCount: 0,
			untrackedCount: 0,
			conflictCount: 0,
			files: [],
			truncated: false,
		};
	}

	const topLevelRaw = (await safeRunGit(cwdReal, ["rev-parse", "--show-toplevel"]))?.trim();
	if (!topLevelRaw) {
		return {
			desk: options.desk,
			cwd: cwdReal,
			isGitRepo: false,
			dirty: false,
			stagedCount: 0,
			unstagedCount: 0,
			untrackedCount: 0,
			conflictCount: 0,
			files: [],
			truncated: false,
		};
	}
	const repoRootReal = await realpath(topLevelRaw).catch(() => topLevelRaw);
	const statusRaw =
		(await safeRunGit(cwdReal, ["status", "--porcelain=v2", "--branch", "--untracked-files=all", "-z", "--", "."])) ??
		"";
	const parsed = parsePorcelainV2BranchAndFiles(statusRaw, repoRootReal, cwdReal);

	const allowedFiles: ConsoleDeskGitStatusFile[] = [];
	for (const entry of parsed.files) {
		if (entry.untracked) {
			const probe = await readUntrackedFileSafe(
				cwdReal,
				entry.path,
				options.securityConfig,
				options.deskPaths,
				true,
			);
			if (!probe.allowed) continue;
		} else {
			if (!isDiffFileAllowed(cwdReal, entry.path, options.securityConfig, options.deskPaths).allowed) continue;
			if (
				entry.oldPath &&
				!isDiffFileAllowed(cwdReal, entry.oldPath, options.securityConfig, options.deskPaths).allowed
			) {
				continue;
			}
		}
		allowedFiles.push(entry);
	}
	allowedFiles.sort((a, b) => a.path.localeCompare(b.path));

	let stagedCount = 0;
	let unstagedCount = 0;
	let untrackedCount = 0;
	let conflictCount = 0;
	for (const entry of allowedFiles) {
		if (entry.conflict) conflictCount += 1;
		else if (entry.untracked) untrackedCount += 1;
		else {
			if (entry.staged) stagedCount += 1;
			if (entry.unstaged) unstagedCount += 1;
		}
	}

	const truncated = allowedFiles.length > DIFF_MAX_FILES;
	return {
		desk: options.desk,
		cwd: cwdReal,
		isGitRepo: true,
		repoRoot: repoRootReal,
		...(parsed.branch ? { branch: parsed.branch } : {}),
		...(parsed.headSha ? { headSha: parsed.headSha } : {}),
		...(parsed.upstream ? { upstream: parsed.upstream } : {}),
		...(parsed.ahead !== undefined ? { ahead: parsed.ahead } : {}),
		...(parsed.behind !== undefined ? { behind: parsed.behind } : {}),
		dirty: allowedFiles.length > 0,
		stagedCount,
		unstagedCount,
		untrackedCount,
		conflictCount,
		files: truncated ? allowedFiles.slice(0, DIFF_MAX_FILES) : allowedFiles,
		truncated,
	};
}

export async function computeDeskGitDiff(options: {
	desk: string;
	deskPaths: ConsoleDeskPaths;
	scope: ConsoleDeskGitDiffScope;
	file?: string;
	context?: number;
	securityConfig: SecurityConfig;
}): Promise<ConsoleDeskGitDiffResult> {
	const requestedFile = options.file !== undefined ? validateDiffFilePath(options.file) : undefined;
	if (options.file !== undefined && !requestedFile) {
		throw new Error(`Invalid diff file path: ${options.file}`);
	}
	const contextLines = Math.max(0, Math.min(10, Math.trunc(options.context ?? 3)));
	const status = await computeDeskGitStatus({
		desk: options.desk,
		deskPaths: options.deskPaths,
		securityConfig: options.securityConfig,
	});
	if (!status.isGitRepo || !status.repoRoot) {
		return {
			desk: options.desk,
			cwd: status.cwd,
			isGitRepo: false,
			scope: options.scope,
			dirty: false,
			totalFiles: 0,
			filesTruncated: false,
			files: [],
			commands: buildDeskHostCommands(status.cwd, options.scope, requestedFile),
		};
	}

	const repoRoot = status.repoRoot;
	const cwdReal = status.cwd;
	const hasHead = Boolean((await safeRunGit(cwdReal, ["rev-parse", "--verify", "HEAD"]))?.trim());

	const gitDiffArgs = (() => {
		if (options.scope === "staged") return ["--cached"];
		if (options.scope === "unstaged") return [];
		return hasHead ? ["HEAD"] : [];
	})();

	const nameStatusOut = (await safeRunGit(cwdReal, ["diff", "--name-status", "-M", ...gitDiffArgs, "--", "."])) ?? "";
	const numstatOut = (await safeRunGit(cwdReal, ["diff", "--numstat", "-M", ...gitDiffArgs, "--", "."])) ?? "";

	const rawStatuses = parseNameStatus(nameStatusOut);
	const rawStats = parseNumstat(numstatOut);
	const byCwdPath = new Map<string, ConsoleDiffFileSummary>();
	const repoPathByCwdPath = new Map<string, { path: string; oldPath?: string }>();

	for (const [repoRel, info] of rawStatuses.entries()) {
		const relPath = toCwdRelative(repoRoot, cwdReal, repoRel);
		if (!relPath) continue;
		const relOld = info.oldPath ? toCwdRelative(repoRoot, cwdReal, info.oldPath) : undefined;
		if (!isDiffFileAllowed(cwdReal, relPath, options.securityConfig, options.deskPaths).allowed) continue;
		if (relOld && !isDiffFileAllowed(cwdReal, relOld, options.securityConfig, options.deskPaths).allowed) continue;
		const ns = rawStats.get(repoRel);
		const additions = ns?.additions ?? 0;
		const deletions = ns?.deletions ?? 0;
		const binary = ns?.binary ?? false;
		byCwdPath.set(relPath, {
			path: relPath,
			...(relOld ? { oldPath: relOld } : {}),
			status: info.status,
			additions,
			deletions,
			binary,
			...(additions + deletions > DIFF_MAX_LINES ? { tooLarge: true } : {}),
		});
		repoPathByCwdPath.set(relPath, { path: repoRel, ...(info.oldPath ? { oldPath: info.oldPath } : {}) });
	}

	// On unborn repositories with scope="all", also include staged files.
	if (options.scope === "all" && !hasHead) {
		const stagedNsOut = (await safeRunGit(cwdReal, ["diff", "--name-status", "-M", "--cached", "--", "."])) ?? "";
		const stagedStOut = (await safeRunGit(cwdReal, ["diff", "--numstat", "-M", "--cached", "--", "."])) ?? "";
		const stagedStatuses = parseNameStatus(stagedNsOut);
		const stagedStats = parseNumstat(stagedStOut);
		for (const [repoRel, info] of stagedStatuses.entries()) {
			const relPath = toCwdRelative(repoRoot, cwdReal, repoRel);
			if (!relPath || byCwdPath.has(relPath)) continue;
			if (!isDiffFileAllowed(cwdReal, relPath, options.securityConfig, options.deskPaths).allowed) continue;
			const ns = stagedStats.get(repoRel);
			byCwdPath.set(relPath, {
				path: relPath,
				status: info.status,
				additions: ns?.additions ?? 0,
				deletions: ns?.deletions ?? 0,
				binary: ns?.binary ?? false,
			});
			repoPathByCwdPath.set(relPath, { path: repoRel });
		}
	}

	const untrackedSet = new Set<string>();
	let cachedUntrackedRead: { relPath: string; value: Awaited<ReturnType<typeof readUntrackedFileSafe>> } | undefined;

	if (options.scope !== "staged") {
		const remainingCap = Math.max(0, DIFF_MAX_FILES - byCwdPath.size + 1);
		let addedUntracked = 0;
		for (const entry of status.files) {
			if (!entry.untracked || byCwdPath.has(entry.path)) continue;
			const isRequested = entry.path === requestedFile;
			if (!isRequested && addedUntracked >= remainingCap) continue;
			const probe = await readUntrackedFileSafe(
				cwdReal,
				entry.path,
				options.securityConfig,
				options.deskPaths,
				!isRequested,
			);
			if (!probe.allowed) continue;
			untrackedSet.add(entry.path);
			if (isRequested) cachedUntrackedRead = { relPath: entry.path, value: probe };
			const lineCount = probe.text ? splitNormalizedLines(probe.text).length : 0;
			byCwdPath.set(entry.path, {
				path: entry.path,
				status: "?",
				additions: probe.binary || probe.tooLarge ? 0 : lineCount,
				deletions: 0,
				binary: probe.binary,
				untracked: true,
				...(probe.tooLarge || lineCount > DIFF_MAX_LINES ? { tooLarge: true } : {}),
				sizeBytes: probe.sizeBytes,
			});
			addedUntracked += 1;
		}
	}

	const allFiles = [...byCwdPath.values()].sort((a, b) => a.path.localeCompare(b.path));
	const totalFiles = allFiles.length;
	const filesTruncated = totalFiles > DIFF_MAX_FILES;
	const files = filesTruncated ? allFiles.slice(0, DIFF_MAX_FILES) : allFiles;

	let patch: ConsoleDiffFilePatch | undefined;
	if (requestedFile) {
		const summary = byCwdPath.get(requestedFile);
		if (summary) {
			if (untrackedSet.has(requestedFile)) {
				const read =
					cachedUntrackedRead?.relPath === requestedFile
						? cachedUntrackedRead.value
						: await readUntrackedFileSafe(
								cwdReal,
								requestedFile,
								options.securityConfig,
								options.deskPaths,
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
				const repoPaths = repoPathByCwdPath.get(requestedFile);
				const pathArgs = repoPaths?.oldPath
					? ["--", repoPaths.oldPath, repoPaths.path]
					: ["--", repoPaths?.path ?? requestedFile];
				let rawPatch = "";
				if (options.scope === "all" && !hasHead && !rawStatuses.has(repoPaths?.path ?? "")) {
					rawPatch = await runGit(repoRoot, [
						"diff",
						"--no-color",
						`-U${contextLines}`,
						"-M",
						"--cached",
						...pathArgs,
					]);
				} else {
					rawPatch = await runGit(repoRoot, [
						"diff",
						"--no-color",
						`-U${contextLines}`,
						"-M",
						...gitDiffArgs,
						...pathArgs,
					]);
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

	return {
		desk: options.desk,
		cwd: cwdReal,
		isGitRepo: true,
		repoRoot,
		...(status.branch ? { branch: status.branch } : {}),
		scope: options.scope,
		dirty: totalFiles > 0,
		totalFiles,
		filesTruncated,
		files,
		...(patch ? { patch } : {}),
		commands: buildDeskHostCommands(cwdReal, options.scope, requestedFile),
	};
}
