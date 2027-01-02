/**
 * Wire DTOs for Web Console workspace browsing, live Git review, `@file` suggestions,
 * sync watermarks, queued responses, and private input prompts.
 */
import type {
	ConsoleDiffFilePatch,
	ConsoleDiffFileSummary,
	ConsoleDiffHostCommands,
	DiffFileStatus,
} from "./wire-types.js";

export interface ConsoleDeskDirEntry {
	name: string;
	path: string;
	type: "file" | "dir";
	sizeBytes?: number;
	mtimeMs?: number;
}

export interface ConsoleDeskTreeResult {
	desk: string;
	scope: "cwd" | "desk";
	path: string;
	entries: ConsoleDeskDirEntry[];
	truncated: boolean;
}

export interface ConsoleFileSuggestion {
	path: string;
	name: string;
	dir: string;
	tracked: boolean;
}

export interface ConsoleFileSuggestionsResult {
	desk: string;
	mode: "tracked" | "all";
	query: string;
	suggestions: ConsoleFileSuggestion[];
	truncated: boolean;
}

export interface ConsoleDeskGitStatusFile {
	path: string;
	oldPath?: string;
	indexStatus: string;
	worktreeStatus: string;
	status: DiffFileStatus;
	staged: boolean;
	unstaged: boolean;
	untracked: boolean;
	conflict: boolean;
}

export interface ConsoleDeskGitStatusResult {
	desk: string;
	cwd: string;
	isGitRepo: boolean;
	repoRoot?: string;
	branch?: string;
	headSha?: string;
	upstream?: string;
	ahead?: number;
	behind?: number;
	dirty: boolean;
	stagedCount: number;
	unstagedCount: number;
	untrackedCount: number;
	conflictCount: number;
	files: ConsoleDeskGitStatusFile[];
	truncated: boolean;
}

export type ConsoleDeskGitDiffScope = "all" | "staged" | "unstaged";

export interface ConsoleDeskGitDiffResult {
	desk: string;
	cwd: string;
	isGitRepo: boolean;
	repoRoot?: string;
	branch?: string;
	scope: ConsoleDeskGitDiffScope;
	dirty: boolean;
	totalFiles: number;
	filesTruncated: boolean;
	files: ConsoleDiffFileSummary[];
	patch?: ConsoleDiffFilePatch;
	commands: ConsoleDiffHostCommands;
}

export type ConsoleImmediateCommandResult = { handled: true; command: string; reply: string } | { handled: false };

export interface ConsoleSearchHit {
	source: "conversation" | "task";
	conversation?: string;
	conversationId?: string;
	channelLabel?: string;
	taskId?: string;
	role: string;
	speaker?: string;
	timestamp?: string;
	snippet: string;
	score: number;
}

export interface ConsoleDeskSearchResult {
	desk: string;
	query: string;
	hits: ConsoleSearchHit[];
}

export interface ConsoleMemorySaveInput {
	type: "user" | "feedback" | "project" | "reference";
	description: string;
	details?: string;
	promote?: boolean;
}

export interface ConsoleMemorySaveResult {
	saved: true;
	desk: string;
	name: string;
}

export interface ConsoleEventTriggerResult {
	triggered: true;
	desk: string;
	name: string;
	kind: "text" | "task";
	taskId?: string;
}

export interface ConsoleEvolutionFile {
	name: string;
	path: string;
	sizeBytes: number;
	rawUrl: string;
}

export interface ConsoleEvolutionTopic {
	topic: string;
	updatedAtMs: number;
	files: ConsoleEvolutionFile[];
	summary?: string;
}

export interface ConsoleEvolutionsResult {
	desk: string;
	topics: ConsoleEvolutionTopic[];
}

export interface ConsoleSubAgentRoleItem {
	name: string;
	description: string;
	runtime: "internal" | "external";
	builtin?: boolean;
	harness?: string;
	model?: string;
	workload: "light" | "standard" | "heavy";
	mutates: "read" | "write";
	resumable?: boolean;
	available: boolean;
	unavailableReason?: string;
}

export interface ConsoleSubAgentRolesResult {
	roles: ConsoleSubAgentRoleItem[];
	warnings: string[];
}

export interface ConsolePipiclawUsage {
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens?: number;
	totalTokens: number;
	costUsd?: number;
	costKnown?: boolean;
	model?: string;
	durationMs?: number;
}
