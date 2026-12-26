/**
 * Read-only managed worktree Git Diff engine for Web Console review (`GET /v1/console/desks/:desk/tasks/:id/diff`).
 *
 * Security & concurrency invariants:
 * - Never executes under `withTaskMutation`: callers pass an immutable snapshot of paths/SHAs.
 * - Zero shell interpolation: every Git invocation uses `execFile("git", ["--no-optional-locks", ...])`.
 * - Strict caps: 8s timeout, max 500 files, max 5,000 lines / 1 MiB per file diff, binary detection,
 *   and `guardPath(..., "read", ...)` enforcement before reading any untracked file content.
 */
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { open, realpath, stat } from "node:fs/promises";
import { basename, isAbsolute, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { guardPath } from "../../security/path-guard.js";
import type { SecurityConfig } from "../../security/types.js";
import { isBlockedDotenvFile } from "./file-policy.js";

const execFileAsync = promisify(execFile);

export const GIT_DIFF_TIMEOUT_MS = 8_000;
export const GIT_DIFF_MAX_BUFFER_BYTES = 16 * 1024 * 1024;
export const DIFF_MAX_FILES = 500;
export const DIFF_MAX_LINES = 5_000;
export const DIFF_MAX_BYTES = 1024 * 1024;

const GIT_REV_PATTERN = /^[0-9a-f]{7,40}$/i;
const BINARY_PROBE_BYTES = 8_192;

export type DiffFileStatus = "A" | "M" | "D" | "R" | "C" | "?";

export interface ConsoleDiffFileSummary {
	path: string;
	oldPath?: string;
	status: DiffFileStatus;
	additions: number;
	deletions: number;
	binary: boolean;
	untracked?: boolean;
	tooLarge?: boolean;
	sizeBytes?: number;
}

export interface ConsoleDiffHunkLine {
	type: "context" | "add" | "del";
	oldLine?: number;
	newLine?: number;
	content: string;
}

export interface ConsoleDiffHunk {
	header: string;
	oldStart: number;
	oldLines: number;
	newStart: number;
	newLines: number;
	lines: ConsoleDiffHunkLine[];
}

export interface ConsoleDiffFilePatch {
	path: string;
	oldPath?: string;
	status: DiffFileStatus;
	additions: number;
	deletions: number;
	binary: boolean;
	truncated: boolean;
	truncatedReason?: string;
	lineCount: number;
	byteLength: number;
	hunks: ConsoleDiffHunk[];
}

export interface ConsoleDiffHostCommands {
	diff: string;
	merge?: string;
	cherryPick?: string;
	status?: string;
}

export interface ConsoleDiffResult {
	source: string;
	repoRoot: string;
	worktreePath?: string;
	worktreeExists: boolean;
	cleanedFallback: boolean;
	branch: string | null;
	baseHead: string;
	headSha?: string;
	rev?: string;
	dirty: boolean;
	totalFiles: number;
	filesTruncated: boolean;
	files: ConsoleDiffFileSummary[];
	patch?: ConsoleDiffFilePatch;
	commands: ConsoleDiffHostCommands;
}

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

export function validateGitRev(rev: string): string | undefined {
	const trimmed = rev.trim();
	return GIT_REV_PATTERN.test(trimmed) ? trimmed : undefined;
}

export function validateDiffFilePath(raw: string): string | undefined {
	if (!raw || raw.includes("\0") || raw.includes("\\")) return undefined;
	const normalized = raw.replace(/^\.\//, "");
	if (!normalized || normalized.startsWith("/") || isAbsolute(normalized)) return undefined;
	const parts = normalized.split("/");
	if (parts.some((seg) => seg === "" || seg === "." || seg === "..")) return undefined;
	return normalized;
}

function shellQuote(value: string): string {
	return `'${value.replace(/'/g, `'\\''`)}'`;
}

async function runGit(cwd: string, args: string[]): Promise<string> {
	const { stdout } = await execFileAsync("git", ["-c", "core.quotepath=false", "--no-optional-locks", ...args], {
		cwd,
		timeout: GIT_DIFF_TIMEOUT_MS,
		maxBuffer: GIT_DIFF_MAX_BUFFER_BYTES,
		encoding: "utf8",
	});
	return stdout;
}

async function safeRunGit(cwd: string, args: string[]): Promise<string | undefined> {
	try {
		return await runGit(cwd, args);
	} catch {
		return undefined;
	}
}

function parseNameStatus(stdout: string): Map<string, { status: DiffFileStatus; oldPath?: string }> {
	const result = new Map<string, { status: DiffFileStatus; oldPath?: string }>();
	for (const line of stdout.split("\n")) {
		if (!line.trim()) continue;
		const parts = line.split("\t");
		const code = parts[0] ?? "";
		const letter = code[0] as DiffFileStatus | undefined;
		if ((letter === "R" || letter === "C") && parts.length >= 3) {
			const oldPath = parts[1]!;
			const newPath = parts[2]!;
			result.set(newPath, { status: letter, oldPath });
		} else if ((letter === "A" || letter === "M" || letter === "D") && parts.length >= 2) {
			result.set(parts[1]!, { status: letter });
		}
	}
	return result;
}

function parseNumstat(stdout: string): Map<string, { additions: number; deletions: number; binary: boolean }> {
	const result = new Map<string, { additions: number; deletions: number; binary: boolean }>();
	for (const line of stdout.split("\n")) {
		if (!line.trim()) continue;
		const parts = line.split("\t");
		if (parts.length < 3) continue;
		const rawAdd = parts[0]!;
		const rawDel = parts[1]!;
		// For rename numstat lines with `-z` absent, git prints either `old => new` or `{a => b}`.
		// We always index by both the raw path and resolved destination path for reliable lookup.
		const rawPath = parts.slice(2).join("\t");
		const binary = rawAdd === "-" || rawDel === "-";
		const additions = binary ? 0 : Number.parseInt(rawAdd, 10) || 0;
		const deletions = binary ? 0 : Number.parseInt(rawDel, 10) || 0;
		const entry = { additions, deletions, binary };
		result.set(rawPath, entry);
		const arrow = rawPath.indexOf(" => ");
		if (arrow !== -1) {
			const normalized = rawPath.replace(/\{([^{}]*?)\s=>\s([^{}]*?)\}/g, "$2").replace(/^.*\s=>\s/, "");
			result.set(normalized, entry);
		}
	}
	return result;
}

/** Parse standard Git unified diff output into structured hunks with explicit old/new line numbers. */
export function parseUnifiedDiff(rawPatch: string): {
	hunks: ConsoleDiffHunk[];
	additions: number;
	deletions: number;
	binary: boolean;
	lineCount: number;
} {
	const lines = rawPatch.split("\n");
	const hunks: ConsoleDiffHunk[] = [];
	let current: ConsoleDiffHunk | undefined;
	let oldLine = 0;
	let newLine = 0;
	let additions = 0;
	let deletions = 0;
	let binary = false;

	for (const line of lines) {
		if (line.startsWith("Binary files ") || line === "GIT binary patch") {
			binary = true;
			continue;
		}
		const hunkMatch = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/.exec(line);
		if (hunkMatch) {
			oldLine = Number.parseInt(hunkMatch[1]!, 10);
			const oldLines = hunkMatch[2] !== undefined ? Number.parseInt(hunkMatch[2], 10) : 1;
			newLine = Number.parseInt(hunkMatch[3]!, 10);
			const newLines = hunkMatch[4] !== undefined ? Number.parseInt(hunkMatch[4], 10) : 1;
			current = {
				header: line,
				oldStart: oldLine,
				oldLines,
				newStart: newLine,
				newLines,
				lines: [],
			};
			hunks.push(current);
			continue;
		}
		if (!current) continue;
		if (line.startsWith("+")) {
			current.lines.push({ type: "add", newLine, content: line.slice(1) });
			newLine++;
			additions++;
		} else if (line.startsWith("-")) {
			current.lines.push({ type: "del", oldLine, content: line.slice(1) });
			oldLine++;
			deletions++;
		} else if (line.startsWith(" ")) {
			current.lines.push({ type: "context", oldLine, newLine, content: line.slice(1) });
			oldLine++;
			newLine++;
		}
	}

	return { hunks, additions, deletions, binary, lineCount: lines.length };
}

function isWithinDir(targetReal: string, rootReal: string): boolean {
	const rel = relative(rootReal, targetReal);
	return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel) && !rel.startsWith(`..${sep}`));
}

function isDiffFileAllowed(
	rootDir: string,
	relPath: string,
	securityConfig?: SecurityConfig,
	deskPaths?: { workspaceDir: string; appHomeDir: string },
): { allowed: boolean; reason?: string } {
	const candidate = resolve(rootDir, relPath);
	if (isBlockedDotenvFile(basename(candidate))) {
		return { allowed: false, reason: "Blocked by path security policy" };
	}
	if (securityConfig) {
		const guarded = guardPath(candidate, "read", {
			config: {
				...securityConfig.pathGuard,
				enabled: securityConfig.enabled && securityConfig.pathGuard.enabled,
			},
			agentWorkspaceDir: deskPaths?.workspaceDir ?? rootDir,
			cwd: rootDir,
			appHomeDir: deskPaths?.appHomeDir,
		});
		if (!guarded.allowed) {
			return { allowed: false, reason: guarded.reason ?? "Blocked by path security policy" };
		}
	}
	return { allowed: true };
}

async function readUntrackedFileSafe(
	worktreePath: string,
	relPath: string,
	securityConfig?: SecurityConfig,
	deskPaths?: { workspaceDir: string; appHomeDir: string },
): Promise<{
	allowed: boolean;
	reason?: string;
	binary: boolean;
	tooLarge: boolean;
	sizeBytes: number;
	text?: string;
}> {
	let rootReal: string;
	let targetReal: string;
	try {
		rootReal = await realpath(worktreePath);
		targetReal = await realpath(resolve(rootReal, relPath));
	} catch {
		return { allowed: false, reason: "File not accessible", binary: false, tooLarge: false, sizeBytes: 0 };
	}
	if (!isWithinDir(targetReal, rootReal)) {
		return { allowed: false, reason: "Path escapes worktree root", binary: false, tooLarge: false, sizeBytes: 0 };
	}
	const policy = isDiffFileAllowed(rootReal, relative(rootReal, targetReal), securityConfig, deskPaths);
	if (!policy.allowed) {
		return {
			allowed: false,
			reason: policy.reason,
			binary: false,
			tooLarge: false,
			sizeBytes: 0,
		};
	}

	const info = await stat(targetReal).catch(() => undefined);
	if (!info || !info.isFile()) {
		return { allowed: false, reason: "Not a regular file", binary: false, tooLarge: false, sizeBytes: 0 };
	}
	if (info.size > DIFF_MAX_BYTES) {
		return { allowed: true, binary: false, tooLarge: true, sizeBytes: info.size };
	}

	await using handle = await open(targetReal, "r");
	const buf = Buffer.alloc(info.size);
	if (info.size > 0) {
		await handle.read(buf, 0, info.size, 0);
	}
	const probeLen = Math.min(buf.length, BINARY_PROBE_BYTES);
	for (let i = 0; i < probeLen; i++) {
		if (buf[i] === 0) {
			return { allowed: true, binary: true, tooLarge: false, sizeBytes: info.size };
		}
	}
	return { allowed: true, binary: false, tooLarge: false, sizeBytes: info.size, text: buf.toString("utf8") };
}

function splitNormalizedLines(text: string): string[] {
	if (!text) return [];
	const lines = text.replace(/\r\n/g, "\n").split("\n");
	// Strip single trailing empty line produced by final newline so line count matches git diff.
	if (lines.length > 0 && lines[lines.length - 1] === "") {
		lines.pop();
	}
	return lines;
}

function buildUntrackedPatch(path: string, text: string, sizeBytes: number): ConsoleDiffFilePatch {
	const rawLines = splitNormalizedLines(text);
	if (rawLines.length > DIFF_MAX_LINES) {
		return {
			path,
			status: "?",
			additions: rawLines.length,
			deletions: 0,
			binary: false,
			truncated: true,
			truncatedReason: `Untracked file has ${rawLines.length} lines (exceeds ${DIFF_MAX_LINES}-line preview limit).`,
			lineCount: rawLines.length,
			byteLength: sizeBytes,
			hunks: [],
		};
	}
	const hunk: ConsoleDiffHunk = {
		header: `@@ -0,0 +1,${rawLines.length} @@ (new untracked file)`,
		oldStart: 0,
		oldLines: 0,
		newStart: 1,
		newLines: rawLines.length,
		lines: rawLines.map((content, idx) => ({ type: "add", newLine: idx + 1, content })),
	};
	return {
		path,
		status: "?",
		additions: rawLines.length,
		deletions: 0,
		binary: false,
		truncated: false,
		lineCount: rawLines.length,
		byteLength: sizeBytes,
		hunks: rawLines.length > 0 ? [hunk] : [],
	};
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
	if (!rev && worktreeExists && target.worktreePath) {
		const untrackedOut =
			(await safeRunGit(target.worktreePath, ["ls-files", "--others", "--exclude-standard"])) ?? "";
		for (const rawLine of untrackedOut.split("\n")) {
			const relPath = rawLine.trim();
			if (!relPath || statuses.has(relPath)) continue;
			if (!validateDiffFilePath(relPath)) continue;
			untrackedSet.add(relPath);
			const probe = await readUntrackedFileSafe(
				target.worktreePath,
				relPath,
				target.securityConfig,
				target.deskPaths,
			);
			if (!probe.allowed) continue;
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
				const read = await readUntrackedFileSafe(
					target.worktreePath,
					requestedFile,
					target.securityConfig,
					target.deskPaths,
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
