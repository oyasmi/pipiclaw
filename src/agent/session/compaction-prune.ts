/**
 * Deterministic urgent-compaction helpers:
 * - Tier 1 tool-result clearing via SDK `context_edit` (called only at urgent boundaries to keep KV cache warm).
 * - Tier 3 deterministic emergency checkpoint when LLM summarization fails and context exceeds hard budget.
 */
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { contentText } from "@earendil-works/pi-ai";
import { type AgentSession, buildSessionProjection, type CompactionResult } from "@earendil-works/pi-coding-agent";
import { stripInjectedMemoryContext } from "../../memory/transcript.js";
import { estimateTokens } from "../../shared/format.js";
import { isRecord } from "../../shared/type-guards.js";
import { type CompactionSnapshot, estimateContext } from "./compaction-snapshot.js";

const DEFAULT_KEEP_RECENT_TOOL_RESULTS = 4;
const DEFAULT_MIN_CHARS_TO_PRUNE = 1200;
const FALLBACK_PREVIOUS_SUMMARY_MAX_CHARS = 6000;
const FALLBACK_USER_SNIPPET_CHARS = 220;
const FALLBACK_MAX_RECENT_USERS = 6;

export interface PruneToolResultsOptions {
	keepRecentToolResults?: number;
	minCharsToPrune?: number;
	targetTokens?: number;
}

export interface PruneToolResultsOutcome {
	prunedCount: number;
	savedTokens: number;
}

function toolResultTextAndImageFlag(message: AgentMessage): { text: string; hasImage: boolean } {
	if (message.role !== "toolResult") return { text: "", hasImage: false };
	const parts = Array.isArray(message.content) ? message.content : [];
	const text = contentText(parts);
	const hasImage = parts.some((part) => isRecord(part) && part.type === "image");
	return { text, hasImage };
}

function buildPruneStub(toolName: string, chars: number, head: string, entryId: string, sessionFile?: string): string {
	const preview = head.replace(/\s+/g, " ").trim().slice(0, 120);
	const location = sessionFile ? ` in ${sessionFile}` : " in the original session JSONL";
	return `[Previous ${toolName} output cleared to free context (${chars} chars; preview: ${preview || "non-text"}). Recover via session_search or original JSONL entry ${entryId}${location} if exact output is needed.]`;
}

/**
 * Replace bulky older tool results with compact recoverable stubs via `context_edit`.
 * Caller owns persistence-fault quarantine if `appendContextEdit` or `refreshContext` throws.
 */
export function pruneOldToolResults(
	session: AgentSession,
	options: PruneToolResultsOptions = {},
): PruneToolResultsOutcome {
	const keepRecent = Math.max(0, options.keepRecentToolResults ?? DEFAULT_KEEP_RECENT_TOOL_RESULTS);
	const minChars = Math.max(1, options.minCharsToPrune ?? DEFAULT_MIN_CHARS_TO_PRUNE);
	const targetTokens = options.targetTokens;
	const projection = buildSessionProjection(session.sessionManager.getBranch()).entries;
	const previousCompactionIdx = projection.findIndex(
		(entry) => entry.sourceEntry.type === "compaction" && entry.messages.length > 0,
	);
	const start = previousCompactionIdx >= 0 ? previousCompactionIdx + 1 : 0;

	const toolResultIndices: number[] = [];
	for (let i = start; i < projection.length; i++) {
		const entry = projection[i]!;
		if (
			entry.sourceEntry.type === "message" &&
			entry.sourceEntry.message.role === "toolResult" &&
			entry.messages.length > 0
		) {
			toolResultIndices.push(i);
		}
	}
	const eligibleEnd = Math.max(0, toolResultIndices.length - keepRecent);
	const sessionFile = session.sessionManager.getSessionFile();
	let prunedCount = 0;
	let savedTokens = 0;

	for (let k = 0; k < eligibleEnd; k++) {
		if (targetTokens !== undefined && targetTokens > 0 && savedTokens >= targetTokens) break;
		const entry = projection[toolResultIndices[k]!]!;
		const message = entry.messages[0];
		if (!message || message.role !== "toolResult") continue;
		const { text, hasImage } = toolResultTextAndImageFlag(message);
		if (!hasImage && text.length <= minChars) continue;
		const stub = buildPruneStub(message.toolName || "tool", text.length, text, entry.sourceEntry.id, sessionFile);
		const before = estimateContext([message]);
		const after = estimateTokens(stub) + 16;
		if (before <= after) continue;
		session.sessionManager.appendContextEdit(entry.sourceEntry.id, {
			content: [{ type: "text", text: stub }],
		});
		prunedCount++;
		savedTokens += before - after;
	}

	if (prunedCount > 0) {
		session.refreshContext();
	}
	return { prunedCount, savedTokens };
}

function collectCumulativeFileLists(snapshot: CompactionSnapshot): { readFiles: string[]; modifiedFiles: string[] } {
	const read = new Set(snapshot.preparation.fileOps.read);
	const modified = new Set([...snapshot.preparation.fileOps.edited, ...snapshot.preparation.fileOps.written]);
	const previous = [...snapshot.entries].reverse().find((entry) => entry.type === "compaction");
	if (previous?.type === "compaction" && isRecord(previous.details)) {
		if (Array.isArray(previous.details.readFiles)) {
			for (const file of previous.details.readFiles) if (typeof file === "string") read.add(file);
		}
		if (Array.isArray(previous.details.modifiedFiles)) {
			for (const file of previous.details.modifiedFiles) if (typeof file === "string") modified.add(file);
		}
	}
	const readFiles = [...read].filter((file) => !modified.has(file)).sort();
	const modifiedFiles = [...modified].sort();
	return { readFiles, modifiedFiles };
}

function extractUserSnippet(message: AgentMessage): string {
	if (message.role !== "user") return "";
	const raw =
		typeof message.content === "string"
			? message.content
			: Array.isArray(message.content)
				? contentText(message.content)
				: "";
	const stripped = stripInjectedMemoryContext(raw).replace(/\s+/g, " ").trim();
	if (!stripped) return "";
	return stripped.length > FALLBACK_USER_SNIPPET_CHARS
		? `${stripped.slice(0, FALLBACK_USER_SNIPPET_CHARS - 1)}…`
		: stripped;
}

/**
 * Build a deterministic structured checkpoint without calling any LLM.
 * Used only when urgent compaction cannot complete via model summarization.
 */
export function buildDeterministicFallbackCompaction(
	session: AgentSession,
	snapshot: CompactionSnapshot,
	reason: string,
): CompactionResult {
	const snippets: string[] = [];
	for (const message of snapshot.preparation.messagesToSummarize) {
		const snippet = extractUserSnippet(message);
		if (snippet && snippets.at(-1) !== snippet) snippets.push(snippet);
	}
	const goal = snippets[0];
	const recent = snippets.slice(1).slice(-FALLBACK_MAX_RECENT_USERS);
	const { readFiles, modifiedFiles } = collectCumulativeFileLists(snapshot);
	const sections: string[] = [];

	if (snapshot.preparation.previousSummary?.trim()) {
		const prev = snapshot.preparation.previousSummary.trim();
		const clipped =
			prev.length > FALLBACK_PREVIOUS_SUMMARY_MAX_CHARS
				? `${prev.slice(0, FALLBACK_PREVIOUS_SUMMARY_MAX_CHARS)}\n[... earlier checkpoint truncated ...]`
				: prev;
		sections.push(`## Prior Checkpoint\n${clipped}`);
	}

	sections.push(`## Goal\n${goal || "(Refer to raw session history via session_search.)"}`);

	if (recent.length > 0) {
		sections.push(`## Recent User Requests\n${recent.map((line) => `- ${line}`).join("\n")}`);
	}

	const sessionFile = session.sessionManager.getSessionFile();
	sections.push(
		`## Recovery Note\n- Automatic LLM compaction was unavailable (${reason || "unknown error"}), so this deterministic checkpoint was persisted to keep the session usable.\n- Use \`session_search\` or read ${sessionFile ?? "the raw session JSONL"} for exact earlier details before assuming omitted values.`,
	);

	if (readFiles.length > 0) {
		sections.push(`<read-files>\n${readFiles.join("\n")}\n</read-files>`);
	}
	if (modifiedFiles.length > 0) {
		sections.push(`<modified-files>\n${modifiedFiles.join("\n")}\n</modified-files>`);
	}

	return {
		summary: sections.join("\n\n"),
		firstKeptEntryId: snapshot.preparation.firstKeptEntryId,
		tokensBefore: session.getContextUsage()?.tokens ?? snapshot.preparation.tokensBefore,
		details: {
			pipiclawSummary: 1,
			fallbackDeterministic: true,
			readFiles,
			modifiedFiles,
		},
	};
}
