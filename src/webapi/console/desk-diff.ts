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
	buildSingleFileDiffPatch,
	DIFF_MAX_FILES,
	DIFF_MAX_LINES,
	isDiffFileAllowed,
	parseNameStatus,
	parseNumstat,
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
	let truncated = false;
	let stagedCount = 0;
	let unstagedCount = 0;
	let untrackedCount = 0;
	let conflictCount = 0;
	const countEntry = (entry: ConsoleDeskGitStatusFile): void => {
		if (entry.conflict) conflictCount += 1;
		else if (entry.untracked) untrackedCount += 1;
		else {
			if (entry.staged) stagedCount += 1;
			if (entry.unstaged) unstagedCount += 1;
		}
	};

	for (const entry of parsed.files) {
		if (allowedFiles.length >= DIFF_MAX_FILES) {
			truncated = true;
			// Stop expensive per-file disk probes once the file cap is reached; still maintain counts.
			if (isDiffFileAllowed(cwdReal, entry.path, options.securityConfig, options.deskPaths).allowed) {
				countEntry(entry);
			}
			continue;
		}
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
		countEntry(entry);
	}
	allowedFiles.sort((a, b) => a.path.localeCompare(b.path));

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
		files: allowedFiles,
		truncated,
	};
}

async function computeSingleFileDeskGitDiff(options: {
	desk: string;
	deskPaths: ConsoleDeskPaths;
	scope: ConsoleDeskGitDiffScope;
	requestedFile: string;
	contextLines: number;
	securityConfig: SecurityConfig;
}): Promise<ConsoleDeskGitDiffResult> {
	const { desk, deskPaths, scope, requestedFile, contextLines, securityConfig } = options;
	let cwdReal: string;
	try {
		cwdReal = await realpath(deskPaths.cwd);
	} catch {
		return {
			desk,
			cwd: deskPaths.cwd,
			isGitRepo: false,
			scope,
			dirty: false,
			totalFiles: 0,
			filesTruncated: false,
			files: [],
			commands: buildDeskHostCommands(deskPaths.cwd, scope, requestedFile),
		};
	}

	const topLevelRaw = (await safeRunGit(cwdReal, ["rev-parse", "--show-toplevel"]))?.trim();
	if (!topLevelRaw) {
		return {
			desk,
			cwd: cwdReal,
			isGitRepo: false,
			scope,
			dirty: false,
			totalFiles: 0,
			filesTruncated: false,
			files: [],
			commands: buildDeskHostCommands(cwdReal, scope, requestedFile),
		};
	}
	const repoRoot = await realpath(topLevelRaw).catch(() => topLevelRaw);
	const [branchRaw, headRaw] = await Promise.all([
		safeRunGit(cwdReal, ["symbolic-ref", "--short", "HEAD"]),
		safeRunGit(cwdReal, ["rev-parse", "--verify", "HEAD"]),
	]);
	const branch = branchRaw?.trim() || undefined;
	const hasHead = Boolean(headRaw?.trim());

	if (!isDiffFileAllowed(cwdReal, requestedFile, securityConfig, deskPaths).allowed) {
		return {
			desk,
			cwd: cwdReal,
			isGitRepo: true,
			repoRoot,
			...(branch ? { branch } : {}),
			scope,
			dirty: false,
			totalFiles: 0,
			filesTruncated: false,
			files: [],
			commands: buildDeskHostCommands(cwdReal, scope, requestedFile),
		};
	}

	const gitDiffArgs = (() => {
		if (scope === "staged") return ["--cached"];
		if (scope === "unstaged") return [];
		return hasHead ? ["HEAD"] : [];
	})();

	const [nameStatusOut, numstatOut] = await Promise.all([
		safeRunGit(cwdReal, ["diff", "--name-status", ...gitDiffArgs, "--", requestedFile]),
		safeRunGit(cwdReal, ["diff", "--numstat", ...gitDiffArgs, "--", requestedFile]),
	]);
	const rawStatuses = parseNameStatus(nameStatusOut ?? "");
	const rawStats = parseNumstat(numstatOut ?? "");

	let summary: ConsoleDiffFileSummary | undefined;
	let repoRelPath: string | undefined;
	let useStagedUnbornDiff = false;
	let isUntracked = false;
	let cachedUntrackedRead: Awaited<ReturnType<typeof readUntrackedFileSafe>> | undefined;

	for (const [repoRel, info] of rawStatuses.entries()) {
		const relPath = toCwdRelative(repoRoot, cwdReal, repoRel);
		if (relPath !== requestedFile) continue;
		const ns = rawStats.get(repoRel);
		const additions = ns?.additions ?? 0;
		const deletions = ns?.deletions ?? 0;
		summary = {
			path: requestedFile,
			status: info.status,
			additions,
			deletions,
			binary: ns?.binary ?? false,
			...(additions + deletions > DIFF_MAX_LINES ? { tooLarge: true } : {}),
		};
		repoRelPath = repoRel;
		break;
	}

	if (!summary && scope === "all" && !hasHead) {
		const [stagedNsOut, stagedStOut] = await Promise.all([
			safeRunGit(cwdReal, ["diff", "--name-status", "--cached", "--", requestedFile]),
			safeRunGit(cwdReal, ["diff", "--numstat", "--cached", "--", requestedFile]),
		]);
		const stagedStatuses = parseNameStatus(stagedNsOut ?? "");
		const stagedStats = parseNumstat(stagedStOut ?? "");
		for (const [repoRel, info] of stagedStatuses.entries()) {
			const relPath = toCwdRelative(repoRoot, cwdReal, repoRel);
			if (relPath !== requestedFile) continue;
			const ns = stagedStats.get(repoRel);
			summary = {
				path: requestedFile,
				status: info.status,
				additions: ns?.additions ?? 0,
				deletions: ns?.deletions ?? 0,
				binary: ns?.binary ?? false,
			};
			repoRelPath = repoRel;
			useStagedUnbornDiff = true;
			break;
		}
	}

	if (!summary && scope !== "staged") {
		const untrackedRaw =
			(await safeRunGit(cwdReal, ["ls-files", "--others", "--exclude-standard", "-z", "--", requestedFile])) ?? "";
		const isListed = untrackedRaw.split("\0").some((entry) => entry === requestedFile);
		if (isListed) {
			const probe = await readUntrackedFileSafe(cwdReal, requestedFile, securityConfig, deskPaths, false);
			if (probe.allowed) {
				isUntracked = true;
				cachedUntrackedRead = probe;
				const lineCount = probe.text ? splitNormalizedLines(probe.text).length : 0;
				summary = {
					path: requestedFile,
					status: "?",
					additions: probe.binary || probe.tooLarge ? 0 : lineCount,
					deletions: 0,
					binary: probe.binary,
					untracked: true,
					...(probe.tooLarge || lineCount > DIFF_MAX_LINES ? { tooLarge: true } : {}),
					sizeBytes: probe.sizeBytes,
				};
			}
		}
	}

	let patch: ConsoleDiffFilePatch | undefined;
	if (summary) {
		const pathArgs = ["--", repoRelPath ?? requestedFile];
		patch = await buildSingleFileDiffPatch({
			summary,
			isUntracked,
			rootDir: cwdReal,
			liveWorkingTreeRoot: scope !== "staged" && !useStagedUnbornDiff ? cwdReal : undefined,
			cachedUntrackedRead,
			securityConfig,
			deskPaths,
			fetchRawPatch: () =>
				useStagedUnbornDiff
					? runGit(repoRoot, ["diff", "--no-color", `-U${contextLines}`, "--cached", ...pathArgs])
					: runGit(repoRoot, ["diff", "--no-color", `-U${contextLines}`, ...gitDiffArgs, ...pathArgs]),
		});
	}

	return {
		desk,
		cwd: cwdReal,
		isGitRepo: true,
		repoRoot,
		...(branch ? { branch } : {}),
		scope,
		dirty: Boolean(summary),
		totalFiles: summary ? 1 : 0,
		filesTruncated: false,
		files: summary ? [summary] : [],
		...(patch ? { patch } : {}),
		commands: buildDeskHostCommands(cwdReal, scope, requestedFile),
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
	if (requestedFile) {
		return computeSingleFileDeskGitDiff({
			desk: options.desk,
			deskPaths: options.deskPaths,
			scope: options.scope,
			requestedFile,
			contextLines,
			securityConfig: options.securityConfig,
		});
	}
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
		}
	}

	if (options.scope !== "staged") {
		const remainingCap = Math.max(0, DIFF_MAX_FILES - byCwdPath.size + 1);
		let addedUntracked = 0;
		for (const entry of status.files) {
			if (!entry.untracked || byCwdPath.has(entry.path)) continue;
			if (addedUntracked >= remainingCap) break;
			const probe = await readUntrackedFileSafe(
				cwdReal,
				entry.path,
				options.securityConfig,
				options.deskPaths,
				true,
			);
			if (!probe.allowed) continue;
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
	const filesTruncated = status.truncated || totalFiles > DIFF_MAX_FILES;
	const files = totalFiles > DIFF_MAX_FILES ? allFiles.slice(0, DIFF_MAX_FILES) : allFiles;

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
		commands: buildDeskHostCommands(cwdReal, options.scope),
	};
}
