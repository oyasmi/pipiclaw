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

export interface ConsoleQueuedResponseSummary {
	id: string;
	status: "queued";
	createdAt: number;
	preview: string;
}

export interface ConsoleConversationSnapshot {
	conversationId: string;
	streamEpoch: string;
	streamSeq: number;
	items: unknown[];
	hasMore: boolean;
	oldestCursor: string | null;
	activeResponseIds: string[];
	queuedResponses: ConsoleQueuedResponseSummary[];
}

export type ConsolePrivateInputStatus = "waiting" | "writing" | "saved" | "cancelled" | "expired" | "failed";

export interface ConsolePrivateInputSummary {
	id: string;
	conversationId: string;
	desk: string;
	destination: string;
	purpose: string;
	status: ConsolePrivateInputStatus;
	createdAt: number;
	expiresAt: number;
	error?: string;
}
