/**
 * Shared read-only Git execution, path validation, unified diff parser, and safe untracked file
 * reader used by both task worktree review (`worktree-diff.ts`) and live desk review (`desk-diff.ts`).
 *
 * Security invariants:
 * - Zero shell interpolation: every Git invocation uses `execFile("git", ...)`.
 * - Scrubs repository-redirecting env vars (`GIT_DIR`, `GIT_WORK_TREE`, etc.) and disables prompts.
 * - Strict caps: 8s timeout, 16 MiB buffer, max 500 files, max 5,000 lines / 1 MiB per file patch.
 * - Every untracked file read enforces `realpath` root containment, dotenv blocking, and `guardPath`.
 */
import { execFile } from "node:child_process";
import { open, realpath, stat } from "node:fs/promises";
import { basename, isAbsolute, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { guardPath } from "../../security/path-guard.js";
import type { SecurityConfig } from "../../security/types.js";
import { isBlockedDotenvFile } from "./file-policy.js";
import type { ConsoleDiffFilePatch, ConsoleDiffFileSummary, ConsoleDiffHunk, DiffFileStatus } from "./wire-types.js";

const execFileAsync = promisify(execFile);

export const GIT_DIFF_TIMEOUT_MS = 8_000;
export const GIT_DIFF_MAX_BUFFER_BYTES = 16 * 1024 * 1024;
export const DIFF_MAX_FILES = 500;
export const DIFF_MAX_LINES = 5_000;
export const DIFF_MAX_BYTES = 1024 * 1024;
export const BINARY_PROBE_BYTES = 8_192;

const GIT_REV_PATTERN = /^[0-9a-f]{7,40}$/i;
const SCRUBBED_GIT_ENV_KEYS = [
	"GIT_DIR",
	"GIT_WORK_TREE",
	"GIT_INDEX_FILE",
	"GIT_OBJECT_DIRECTORY",
	"GIT_ALTERNATE_OBJECT_DIRECTORIES",
	"GIT_COMMON_DIR",
	"GIT_PREFIX",
	"GIT_QUARANTINE_PATH",
] as const;

export function sanitizedGitEnv(): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = { ...process.env };
	for (const key of SCRUBBED_GIT_ENV_KEYS) {
		delete env[key];
	}
	env.LC_ALL = "C";
	env.GIT_TERMINAL_PROMPT = "0";
	return env;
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

export function shellQuote(value: string): string {
	return `'${value.replace(/'/g, `'\\''`)}'`;
}

export async function runGit(cwd: string, args: string[]): Promise<string> {
	const { stdout } = await execFileAsync("git", ["-c", "core.quotepath=false", "--no-optional-locks", ...args], {
		cwd,
		env: sanitizedGitEnv(),
		timeout: GIT_DIFF_TIMEOUT_MS,
		maxBuffer: GIT_DIFF_MAX_BUFFER_BYTES,
		encoding: "utf8",
	});
	return stdout;
}

export async function safeRunGit(cwd: string, args: string[]): Promise<string | undefined> {
	try {
		return await runGit(cwd, args);
	} catch {
		return undefined;
	}
}

export function parseNameStatus(stdout: string): Map<string, { status: DiffFileStatus; oldPath?: string }> {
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

export function parseNumstat(stdout: string): Map<string, { additions: number; deletions: number; binary: boolean }> {
	const result = new Map<string, { additions: number; deletions: number; binary: boolean }>();
	for (const line of stdout.split("\n")) {
		if (!line.trim()) continue;
		const parts = line.split("\t");
		if (parts.length < 3) continue;
		const rawAdd = parts[0]!;
		const rawDel = parts[1]!;
		// For rename numstat lines with `-z` absent, git prints either `old => new` or `{a => b}`.
		// Index by both the raw path and resolved destination path for reliable lookup.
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

export function isWithinDir(targetReal: string, rootReal: string): boolean {
	const rel = relative(rootReal, targetReal);
	return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel) && !rel.startsWith(`..${sep}`));
}

export function isDiffFileAllowed(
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

export async function readUntrackedFileSafe(
	worktreePath: string,
	relPath: string,
	securityConfig?: SecurityConfig,
	deskPaths?: { workspaceDir: string; appHomeDir: string },
	summaryOnly = false,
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
		return { allowed: false, reason: "Path escapes root", binary: false, tooLarge: false, sizeBytes: 0 };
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
	const readBytes = summaryOnly ? Math.min(info.size, BINARY_PROBE_BYTES) : info.size;
	const buf = Buffer.alloc(readBytes);
	if (readBytes > 0) {
		await handle.read(buf, 0, readBytes, 0);
	}
	const probeLen = Math.min(buf.length, BINARY_PROBE_BYTES);
	for (let i = 0; i < probeLen; i++) {
		if (buf[i] === 0) {
			return { allowed: true, binary: true, tooLarge: false, sizeBytes: info.size };
		}
	}
	if (summaryOnly) {
		return { allowed: true, binary: false, tooLarge: false, sizeBytes: info.size };
	}
	return { allowed: true, binary: false, tooLarge: false, sizeBytes: info.size, text: buf.toString("utf8") };
}

export function splitNormalizedLines(text: string): string[] {
	if (!text) return [];
	const lines = text.replace(/\r\n/g, "\n").split("\n");
	// Strip single trailing empty line produced by final newline so line count matches git diff.
	if (lines.length > 0 && lines[lines.length - 1] === "") {
		lines.pop();
	}
	return lines;
}

export function buildUntrackedPatch(path: string, text: string, sizeBytes: number): ConsoleDiffFilePatch {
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

export interface BuildSingleFileDiffPatchOptions {
	summary: ConsoleDiffFileSummary;
	/** True when `summary` represents an untracked working-tree file (`status === "?"`). */
	isUntracked: boolean;
	/** Root directory used for path policy checks and untracked file reads. */
	rootDir: string;
	/**
	 * Present only when the diff's right-hand side is the live working tree (not `--cached`,
	 * historical `rev`, or cleaned branch ranges). Enables a pre-diff `stat` size cutoff for
	 * newly added (`A`) files without risking false-positive truncation of small edits in large
	 * modified (`M`) files.
	 */
	liveWorkingTreeRoot?: string;
	/** Optional pre-fetched safe read for an untracked file to avoid reading it twice. */
	cachedUntrackedRead?: Awaited<ReturnType<typeof readUntrackedFileSafe>>;
	securityConfig?: SecurityConfig;
	deskPaths?: { workspaceDir: string; appHomeDir: string };
	/** Fetches raw unified diff text for a tracked file. */
	fetchRawPatch: () => Promise<string>;
}

/**
 * Shared single-file patch builder for live desk diffs and task worktree diffs.
 * Enforces path policy, binary/line/byte preview limits, fast on-disk size cutoffs for newly
 * added live files, and graceful truncation if Git exceeds `GIT_DIFF_MAX_BUFFER_BYTES`.
 */
export async function buildSingleFileDiffPatch(
	options: BuildSingleFileDiffPatchOptions,
): Promise<ConsoleDiffFilePatch> {
	const { summary, isUntracked, rootDir, liveWorkingTreeRoot, securityConfig, deskPaths } = options;

	if (isUntracked) {
		const read =
			options.cachedUntrackedRead ??
			(await readUntrackedFileSafe(rootDir, summary.path, securityConfig, deskPaths, false));
		if (!read.allowed) {
			return {
				path: summary.path,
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
		}
		if (read.binary) {
			return {
				path: summary.path,
				status: "?",
				additions: 0,
				deletions: 0,
				binary: true,
				truncated: false,
				lineCount: 0,
				byteLength: read.sizeBytes,
				hunks: [],
			};
		}
		if (read.tooLarge || read.text === undefined) {
			return {
				path: summary.path,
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
		}
		return buildUntrackedPatch(summary.path, read.text, read.sizeBytes);
	}

	if (summary.binary) {
		return {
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
	}

	if (summary.additions + summary.deletions > DIFF_MAX_LINES) {
		return {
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
	}

	const newPolicy = isDiffFileAllowed(rootDir, summary.path, securityConfig, deskPaths);
	const oldPolicy = summary.oldPath
		? isDiffFileAllowed(rootDir, summary.oldPath, securityConfig, deskPaths)
		: { allowed: true };
	if (!newPolicy.allowed || !oldPolicy.allowed) {
		return {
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
	}

	if (summary.status === "A" && liveWorkingTreeRoot) {
		const liveSize = await statLiveFileBytes(liveWorkingTreeRoot, summary.path);
		if (liveSize !== undefined && liveSize > DIFF_MAX_BYTES) {
			return {
				path: summary.path,
				...(summary.oldPath ? { oldPath: summary.oldPath } : {}),
				status: summary.status,
				additions: summary.additions,
				deletions: summary.deletions,
				binary: false,
				truncated: true,
				truncatedReason: `Patch size (${Math.round(liveSize / 1024)} KiB) exceeds the ${Math.round(DIFF_MAX_BYTES / 1024)} KiB preview limit.`,
				lineCount: summary.additions + summary.deletions,
				byteLength: liveSize,
				hunks: [],
			};
		}
	}

	let rawPatch: string;
	try {
		rawPatch = await options.fetchRawPatch();
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
			return {
				path: summary.path,
				...(summary.oldPath ? { oldPath: summary.oldPath } : {}),
				status: summary.status,
				additions: summary.additions,
				deletions: summary.deletions,
				binary: false,
				truncated: true,
				truncatedReason: "Patch exceeds maximum diff buffer limit.",
				lineCount: summary.additions + summary.deletions,
				byteLength: GIT_DIFF_MAX_BUFFER_BYTES,
				hunks: [],
			};
		}
		throw error;
	}

	const byteLength = Buffer.byteLength(rawPatch, "utf8");
	if (byteLength > DIFF_MAX_BYTES) {
		return {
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
	}

	const parsed = parseUnifiedDiff(rawPatch);
	if (parsed.lineCount > DIFF_MAX_LINES) {
		return {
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
	}

	return {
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

async function statLiveFileBytes(rootDir: string, relPath: string): Promise<number | undefined> {
	try {
		const rootReal = await realpath(rootDir);
		const targetReal = await realpath(resolve(rootReal, relPath));
		if (!isWithinDir(targetReal, rootReal)) return undefined;
		const info = await stat(targetReal);
		return info.isFile() ? info.size : undefined;
	} catch {
		return undefined;
	}
}
