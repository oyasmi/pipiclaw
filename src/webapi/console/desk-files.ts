/**
 * Read-only Desk directory tree listing and `@file` suggestion indexer for Web Console.
 *
 * Security invariants:
 * - Strict `realpath` root containment: no `..`, backslash, NUL, or symlink escapes.
 * - Reuses `isBlockedDeskInternalPath`, `isBlockedDotenvFile`, and `guardPath(..., "read")`.
 * - Bounded traversal (500 dir entries, 20k suggestion walk / depth 12, 50 returned suggestions,
 *   5s LRU cache capped at 16 keys).
 */
import { execFile } from "node:child_process";
import { readdir, realpath, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { promisify } from "node:util";
import { guardPath } from "../../security/path-guard.js";
import type { SecurityConfig } from "../../security/types.js";
import { isBlockedDotenvFile } from "./file-policy.js";
import { isBlockedDeskInternalPath, isWithinRoot } from "./files.js";
import { safeRunGit } from "./git-diff-core.js";
import type { ConsoleDeskPaths } from "./port.js";
import type {
	ConsoleDeskDirEntry,
	ConsoleDeskTreeResult,
	ConsoleFileSuggestion,
	ConsoleFileSuggestionsResult,
} from "./workbench-types.js";

const execFileAsync = promisify(execFile);

export const TREE_MAX_ENTRIES = 500;
export const SUGGEST_MAX_RESULTS = 50;
const SUGGEST_WALK_MAX_FILES = 20_000;
const SUGGEST_WALK_MAX_DEPTH = 12;
const SUGGEST_CACHE_TTL_MS = 5_000;
const SUGGEST_CACHE_MAX_KEYS = 16;
const RG_TIMEOUT_MS = 5_000;
const RG_MAX_BUFFER_BYTES = 8 * 1024 * 1024;
const STAT_BATCH_SIZE = 32;
const INDEX_YIELD_INTERVAL = 250;

interface CachedFileIndex {
	expiresAt: number;
	files: Array<{ path: string; tracked: boolean }>;
	truncated: boolean;
}

const suggestCache = new Map<string, CachedFileIndex>();

function validateRelativeDir(raw: string | undefined): string[] | undefined {
	if (!raw || raw === "." || raw === "./") return [];
	if (raw.includes("\0") || raw.includes("\\")) return undefined;
	const trimmed = raw.replace(/^\.\//, "").replace(/\/+$/, "");
	if (!trimmed) return [];
	if (trimmed.startsWith("/") || isAbsolute(trimmed)) return undefined;
	const parts = trimmed.split("/");
	if (parts.some((seg) => seg === "" || seg === "." || seg === "..")) return undefined;
	return parts;
}

function isPathAllowedForRead(
	targetReal: string,
	cwdReal: string,
	deskDirReal: string,
	workspaceDirReal: string | undefined,
	appHomeDir: string | undefined,
	securityConfig: SecurityConfig,
): boolean {
	if (isBlockedDeskInternalPath(targetReal, deskDirReal, workspaceDirReal)) return false;
	if (isBlockedDotenvFile(basename(targetReal))) return false;
	const guarded = guardPath(targetReal, "read", {
		config: {
			...securityConfig.pathGuard,
			enabled: securityConfig.enabled && securityConfig.pathGuard.enabled,
		},
		agentWorkspaceDir: workspaceDirReal ?? cwdReal,
		cwd: cwdReal,
		appHomeDir,
	});
	return guarded.allowed;
}

function normalizePosixRel(rootReal: string, targetPath: string): string {
	return relative(rootReal, targetPath).split(sep).join("/");
}

export async function listDeskDirectory(options: {
	desk: string;
	deskPaths: ConsoleDeskPaths;
	scope: string;
	relativePath?: string;
	securityConfig: SecurityConfig;
}): Promise<
	| { kind: "ok"; result: ConsoleDeskTreeResult }
	| { kind: "bad_request"; message: string }
	| { kind: "forbidden"; message: string }
	| { kind: "not_found"; message: string }
> {
	if (options.scope !== "cwd" && options.scope !== "desk") {
		return { kind: "bad_request", message: "Invalid scope; expected `cwd` or `desk`." };
	}
	const segments = validateRelativeDir(options.relativePath);
	if (!segments) {
		return { kind: "bad_request", message: "Invalid directory path." };
	}

	const rootDir = options.scope === "cwd" ? options.deskPaths.cwd : options.deskPaths.deskDir;
	let rootReal: string;
	let deskDirReal: string;
	let cwdReal: string;
	let workspaceDirReal: string | undefined;
	try {
		rootReal = await realpath(rootDir);
		deskDirReal = await realpath(options.deskPaths.deskDir);
		cwdReal = await realpath(options.deskPaths.cwd);
		workspaceDirReal = options.deskPaths.workspaceDir ? await realpath(options.deskPaths.workspaceDir) : undefined;
	} catch {
		return { kind: "not_found", message: "Workspace root is not accessible." };
	}

	const targetCandidate = segments.length > 0 ? resolve(rootReal, ...segments) : rootReal;
	let targetReal: string;
	try {
		targetReal = await realpath(targetCandidate);
	} catch {
		return { kind: "not_found", message: "Directory not found." };
	}
	if (!isWithinRoot(targetReal, rootReal)) {
		return { kind: "forbidden", message: "Path escapes workspace root." };
	}
	if (isBlockedDeskInternalPath(targetReal, deskDirReal, workspaceDirReal)) {
		return { kind: "forbidden", message: "Directory is blocked by policy." };
	}

	const info = await stat(targetReal).catch(() => undefined);
	if (!info?.isDirectory()) {
		return { kind: "bad_request", message: "Target path is not a directory." };
	}

	let dirents: import("node:fs").Dirent[];
	try {
		dirents = await readdir(targetReal, { withFileTypes: true });
	} catch {
		return { kind: "forbidden", message: "Directory cannot be read." };
	}

	const candidates: Array<{ name: string; candidatePath: string; realPath: string }> = [];
	for (const dirent of dirents) {
		if (dirent.name === ".git") continue;
		const entryCandidate = join(targetReal, dirent.name);
		let entryReal: string;
		if (dirent.isSymbolicLink()) {
			try {
				entryReal = await realpath(entryCandidate);
			} catch {
				continue;
			}
			if (!isWithinRoot(entryReal, rootReal)) continue;
		} else {
			entryReal = entryCandidate;
		}
		if (
			!isPathAllowedForRead(
				entryReal,
				cwdReal,
				deskDirReal,
				workspaceDirReal,
				options.deskPaths.appHomeDir,
				options.securityConfig,
			)
		) {
			continue;
		}
		candidates.push({ name: dirent.name, candidatePath: entryCandidate, realPath: entryReal });
	}

	const entries: ConsoleDeskDirEntry[] = [];
	for (let offset = 0; offset < candidates.length; offset += STAT_BATCH_SIZE) {
		const batch = candidates.slice(offset, offset + STAT_BATCH_SIZE);
		const results = await Promise.all(
			batch.map(async (item): Promise<ConsoleDeskDirEntry | undefined> => {
				const entryStat = await stat(item.realPath).catch(() => undefined);
				if (!entryStat) return undefined;
				if (!entryStat.isDirectory() && !entryStat.isFile()) return undefined;
				const relPath = normalizePosixRel(rootReal, item.candidatePath);
				if (entryStat.isDirectory()) {
					return { name: item.name, path: relPath, type: "dir", mtimeMs: entryStat.mtimeMs };
				}
				return {
					name: item.name,
					path: relPath,
					type: "file",
					sizeBytes: entryStat.size,
					mtimeMs: entryStat.mtimeMs,
				};
			}),
		);
		for (const entry of results) {
			if (entry) entries.push(entry);
		}
	}

	entries.sort((a, b) => {
		if (a.type !== b.type) return a.type === "dir" ? -1 : 1;
		return a.name.localeCompare(b.name);
	});
	const truncated = entries.length > TREE_MAX_ENTRIES;
	return {
		kind: "ok",
		result: {
			desk: options.desk,
			scope: options.scope,
			path: segments.join("/"),
			entries: truncated ? entries.slice(0, TREE_MAX_ENTRIES) : entries,
			truncated,
		},
	};
}

async function runRipgrepFiles(cwd: string, includeAll: boolean): Promise<string[] | undefined> {
	const args = includeAll
		? ["--files", "--hidden", "--no-ignore", "--glob", "!.git", "--glob", "!.git/**", "-0"]
		: ["--files", "-0"];
	try {
		const { stdout } = await execFileAsync("rg", args, {
			cwd,
			timeout: RG_TIMEOUT_MS,
			maxBuffer: RG_MAX_BUFFER_BYTES,
			encoding: "utf8",
		});
		return stdout.split("\0").filter(Boolean);
	} catch {
		return undefined;
	}
}

async function walkDirectoryCapped(
	rootReal: string,
	skipGit: boolean,
): Promise<{ files: string[]; truncated: boolean }> {
	const files: string[] = [];
	let truncated = false;
	const stack: Array<{ dir: string; depth: number }> = [{ dir: rootReal, depth: 0 }];
	while (stack.length > 0) {
		const current = stack.pop()!;
		if (current.depth > SUGGEST_WALK_MAX_DEPTH) {
			truncated = true;
			continue;
		}
		let dirents: import("node:fs").Dirent[];
		try {
			dirents = await readdir(current.dir, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const dirent of dirents) {
			if (skipGit && dirent.name === ".git") continue;
			if (dirent.isSymbolicLink()) continue;
			const full = resolve(current.dir, dirent.name);
			if (dirent.isDirectory()) {
				if (current.depth < SUGGEST_WALK_MAX_DEPTH) {
					stack.push({ dir: full, depth: current.depth + 1 });
				} else {
					truncated = true;
				}
			} else if (dirent.isFile()) {
				if (files.length >= SUGGEST_WALK_MAX_FILES) {
					truncated = true;
					return { files, truncated };
				}
				files.push(normalizePosixRel(rootReal, full));
			}
		}
	}
	return { files, truncated };
}

function fuzzyMatchScore(candidatePath: string, queryLower: string): number {
	if (!queryLower) return 1;
	const pathLower = candidatePath.toLowerCase();
	const nameLower = basename(candidatePath).toLowerCase();
	if (nameLower === queryLower) return 1000 - candidatePath.length * 0.01;
	if (nameLower.startsWith(queryLower)) return 800 - candidatePath.length * 0.01;
	const nameIdx = nameLower.indexOf(queryLower);
	if (nameIdx !== -1) return 600 - nameIdx - candidatePath.length * 0.01;
	const pathIdx = pathLower.indexOf(queryLower);
	if (pathIdx !== -1) return 400 - pathIdx - candidatePath.length * 0.01;
	// Subsequence match on basename first, then full path.
	let qi = 0;
	let consecutive = 0;
	let bonus = 0;
	for (let i = 0; i < pathLower.length && qi < queryLower.length; i++) {
		if (pathLower[i] === queryLower[qi]) {
			qi += 1;
			consecutive += 1;
			bonus += consecutive * 2;
		} else {
			consecutive = 0;
		}
	}
	if (qi === queryLower.length) return 100 + bonus - candidatePath.length * 0.05;
	return -1;
}

async function buildFileIndex(
	cwdReal: string,
	deskDirReal: string,
	workspaceDirReal: string | undefined,
	appHomeDir: string | undefined,
	mode: "tracked" | "all",
	securityConfig: SecurityConfig,
): Promise<{ files: Array<{ path: string; tracked: boolean }>; truncated: boolean }> {
	const rawList: Array<{ path: string; tracked: boolean }> = [];
	let truncated = false;
	if (mode === "tracked") {
		const insideGit = (await safeRunGit(cwdReal, ["rev-parse", "--is-inside-work-tree"]))?.trim() === "true";
		if (insideGit) {
			const [trackedOut, untrackedOut] = await Promise.all([
				safeRunGit(cwdReal, ["ls-files", "-z"]),
				safeRunGit(cwdReal, ["ls-files", "--others", "--exclude-standard", "-z"]),
			]);
			if (trackedOut !== undefined) {
				for (const rel of trackedOut.split("\0")) {
					if (rel) rawList.push({ path: rel, tracked: true });
				}
			}
			if (untrackedOut !== undefined) {
				for (const rel of untrackedOut.split("\0")) {
					if (rel) rawList.push({ path: rel, tracked: false });
				}
			}
		} else {
			const rgFiles = await runRipgrepFiles(cwdReal, false);
			if (rgFiles) {
				for (const rel of rgFiles) rawList.push({ path: rel, tracked: false });
			} else {
				const walked = await walkDirectoryCapped(cwdReal, true);
				truncated = walked.truncated;
				for (const rel of walked.files) rawList.push({ path: rel, tracked: false });
			}
		}
	} else {
		const rgFiles = await runRipgrepFiles(cwdReal, true);
		if (rgFiles) {
			for (const rel of rgFiles) rawList.push({ path: rel, tracked: false });
		} else {
			const walked = await walkDirectoryCapped(cwdReal, true);
			truncated = walked.truncated;
			for (const rel of walked.files) rawList.push({ path: rel, tracked: false });
		}
	}

	if (rawList.length > SUGGEST_WALK_MAX_FILES) {
		truncated = true;
		rawList.length = SUGGEST_WALK_MAX_FILES;
	}

	const seen = new Set<string>();
	const filtered: Array<{ path: string; tracked: boolean }> = [];
	for (let index = 0; index < rawList.length; index++) {
		if (index > 0 && index % INDEX_YIELD_INTERVAL === 0) {
			await yieldToEventLoop();
		}
		const item = rawList[index]!;
		const normalized = item.path.replace(/^\.\//, "");
		if (!normalized || normalized.startsWith("/") || normalized.includes("\0") || normalized.includes("\\")) {
			continue;
		}
		if (normalized.split("/").some((seg) => seg === "" || seg === "." || seg === ".." || seg === ".git")) {
			continue;
		}
		if (seen.has(normalized)) continue;
		seen.add(normalized);
		const candidate = resolve(cwdReal, normalized);
		if (!isPathAllowedForRead(candidate, cwdReal, deskDirReal, workspaceDirReal, appHomeDir, securityConfig)) {
			continue;
		}
		filtered.push({ path: normalized, tracked: item.tracked });
	}
	return { files: filtered, truncated };
}

export async function suggestDeskFiles(options: {
	desk: string;
	deskPaths: ConsoleDeskPaths;
	mode: "tracked" | "all";
	query: string;
	securityConfig: SecurityConfig;
}): Promise<ConsoleFileSuggestionsResult> {
	let cwdReal: string;
	let deskDirReal: string;
	let workspaceDirReal: string | undefined;
	try {
		cwdReal = await realpath(options.deskPaths.cwd);
		deskDirReal = await realpath(options.deskPaths.deskDir);
		workspaceDirReal = options.deskPaths.workspaceDir ? await realpath(options.deskPaths.workspaceDir) : undefined;
	} catch {
		return { desk: options.desk, mode: options.mode, query: options.query, suggestions: [], truncated: false };
	}

	const cacheKey = `${cwdReal}\0${options.mode}`;
	const now = Date.now();
	let cached = suggestCache.get(cacheKey);
	if (cached && cached.expiresAt > now) {
		// Refresh LRU order.
		suggestCache.delete(cacheKey);
		suggestCache.set(cacheKey, cached);
	} else {
		const built = await buildFileIndex(
			cwdReal,
			deskDirReal,
			workspaceDirReal,
			options.deskPaths.appHomeDir,
			options.mode,
			options.securityConfig,
		);
		cached = { expiresAt: now + SUGGEST_CACHE_TTL_MS, files: built.files, truncated: built.truncated };
		if (suggestCache.size >= SUGGEST_CACHE_MAX_KEYS) {
			const oldest = suggestCache.keys().next().value;
			if (oldest !== undefined) suggestCache.delete(oldest);
		}
		suggestCache.set(cacheKey, cached);
	}

	const queryLower = options.query.trim().toLowerCase();
	const scored: Array<{ item: { path: string; tracked: boolean }; score: number }> = [];
	for (const item of cached.files) {
		const score = fuzzyMatchScore(item.path, queryLower);
		if (score >= 0) scored.push({ item, score });
	}
	scored.sort((a, b) => {
		if (b.score !== a.score) return b.score - a.score;
		return a.item.path.localeCompare(b.item.path);
	});
	const truncated = cached.truncated || scored.length > SUGGEST_MAX_RESULTS;
	const suggestions: ConsoleFileSuggestion[] = scored.slice(0, SUGGEST_MAX_RESULTS).map(({ item }) => {
		const dir = dirname(item.path);
		return {
			path: item.path,
			name: basename(item.path),
			dir: dir === "." ? "" : dir,
			tracked: item.tracked,
		};
	});

	return {
		desk: options.desk,
		mode: options.mode,
		query: options.query,
		suggestions,
		truncated,
	};
}
