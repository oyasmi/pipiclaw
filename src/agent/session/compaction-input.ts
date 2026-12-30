import { createHash } from "node:crypto";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { convertToLlm, type SessionEntry, serializeConversation } from "@earendil-works/pi-coding-agent";
import { estimateTokens } from "../../shared/format.js";

export type SummaryReductionLevel = "normal" | "aggressive";

const COMPACTION_INPUT_MAX_TOKENS = 40_000;
const COMPACTION_INPUT_MIN_TOKENS = 256;
const DEFAULT_MAX_CHUNKS = 8;
const CHUNK_OVERLAP_CHARS = 256;

const REDUCTION_THRESHOLDS: Record<
	SummaryReductionLevel,
	{
		toolResultChars: number;
		toolResultEdge: number;
		toolArgChars: number;
		toolArgEdge: number;
		messageChars: number;
		messageEdge: number;
	}
> = {
	normal: {
		toolResultChars: 1800,
		toolResultEdge: 600,
		toolArgChars: 4096,
		toolArgEdge: 600,
		messageChars: Number.POSITIVE_INFINITY,
		messageEdge: 1200,
	},
	aggressive: {
		toolResultChars: 400,
		toolResultEdge: 180,
		toolArgChars: 512,
		toolArgEdge: 180,
		messageChars: 4000,
		messageEdge: 1200,
	},
};

/** Reduce reproducible payloads only in the summary request. Raw JSONL remains authoritative. */
export function reduceSummaryPayloads(
	messages: AgentMessage[],
	entries: SessionEntry[],
	sessionFile?: string,
	level: SummaryReductionLevel = "normal",
): AgentMessage[] {
	const limits = REDUCTION_THRESHOLDS[level];
	const ids = new Map(
		entries.flatMap((entry) => (entry.type === "message" ? [[entry.message, entry.id] as const] : [])),
	);
	const payloads = new Map<string, string>();
	return messages.map((message) => {
		const reference = (text: string, edge: number, label = "Payload omitted") => {
			const hash = createHash("sha256").update(text).digest("hex");
			const previous = payloads.get(hash);
			if (previous) return `[Repeated payload; ${previous}]`;
			const locator = `sha256=${hash}; recover the original JSON entry ${ids.get(message) ?? "with matching timestamp"} (timestamp=${"timestamp" in message ? message.timestamp : "unknown"}) in ${sessionFile ?? "the original session JSONL"}. Use session_search with the tool/path identifier, or read that JSONL entry directly.`;
			payloads.set(hash, locator);
			return `${text.slice(0, edge)}\n[${label}; ${locator}]\n${text.slice(-edge)}`;
		};
		const stripImages = <T extends { type: string }>(parts: T[]) =>
			parts.map((part) =>
				part.type === "image" ? { type: "text" as const, text: "[Image omitted from summary input]" } : part,
			);
		if (message.role === "toolResult") {
			const text = message.content
				.filter((part) => part.type === "text")
				.map((part) => part.text)
				.join("\n");
			const hasImage = message.content.some((part) => part.type === "image");
			if (text.length > limits.toolResultChars)
				return {
					...message,
					content: [
						{ type: "text", text: reference(text, limits.toolResultEdge) },
						...stripImages(message.content.filter((part) => part.type !== "text")),
					],
				};
			if (hasImage) return { ...message, content: stripImages(message.content) };
			return message;
		}
		if (message.role === "user") {
			if (typeof message.content === "string") {
				if (message.content.length > limits.messageChars) {
					return {
						...message,
						content: reference(message.content, limits.messageEdge, "Long message excerpted in summary input"),
					};
				}
				return message;
			}
			const content = message.content.map((part) => {
				if (part.type === "image") return { type: "text" as const, text: "[Image omitted from summary input]" };
				if (part.type === "text" && part.text.length > limits.messageChars) {
					return {
						...part,
						text: reference(part.text, limits.messageEdge, "Long message excerpted in summary input"),
					};
				}
				return part;
			});
			return { ...message, content };
		}
		if (message.role !== "assistant") return message;
		return {
			...message,
			content: message.content.map((part) => {
				if (part.type === "text" && part.text.length > limits.messageChars) {
					return {
						...part,
						text: reference(part.text, limits.messageEdge, "Long message excerpted in summary input"),
					};
				}
				if (part.type !== "toolCall") return part;
				return {
					...part,
					arguments: Object.fromEntries(
						Object.entries(part.arguments).map(([key, value]) => [
							key,
							typeof value === "string" && value.length > limits.toolArgChars
								? reference(value, limits.toolArgEdge)
								: value,
						]),
					),
				};
			}),
		};
	});
}

function sliceByTokenBudget(text: string, maxTokens: number): string {
	const maxChars = maxTokens * 3;
	const upper = Math.min(text.length, maxChars);
	if (upper <= 0) return "";
	if (upper === text.length && estimateTokens(text) <= maxTokens) return text;
	// Binary-search the largest prefix within both token and char budgets, then avoid splitting surrogate pairs.
	let low = 1;
	let high = upper;
	let best = 1;
	while (low <= high) {
		const mid = (low + high) >> 1;
		const candidate = text.slice(0, mid);
		if (estimateTokens(candidate) <= maxTokens) {
			best = mid;
			low = mid + 1;
		} else {
			high = mid - 1;
		}
	}
	if (best < text.length && best > 1) {
		const code = text.charCodeAt(best - 1);
		if (code >= 0xd800 && code <= 0xdbff) best -= 1;
		// Prefer a nearby newline break so structured lines stay intact across chunk boundaries.
		const newline = text.lastIndexOf("\n", best);
		if (newline > Math.floor(best * 0.75)) best = newline + 1;
	}
	return text.slice(0, best);
}

/** Cover the entire reduced transcript; excessive work fails closed instead of dropping its middle. */
export function splitSummaryInput(
	messages: AgentMessage[],
	contextWindow: number,
	reserveTokens: number,
	options?: { maxChunks?: number },
): AgentMessage[][] {
	const maxTokens = Math.min(COMPACTION_INPUT_MAX_TOKENS, Math.floor(contextWindow - reserveTokens - 4096));
	const maxChunks = options?.maxChunks ?? DEFAULT_MAX_CHUNKS;
	if (maxTokens < COMPACTION_INPUT_MIN_TOKENS)
		throw new Error("Checkpoint cannot fit this model. Use a larger /model or start /new.");
	let remaining = serializeConversation(convertToLlm(messages));
	const chunks: AgentMessage[][] = [];
	while (remaining.length > 0) {
		const part = sliceByTokenBudget(remaining, maxTokens);
		if (!part || chunks.length >= maxChunks)
			throw new Error(
				"Checkpoint needs too many summary requests. Use a larger /model or start /new; the original history is retained.",
			);
		chunks.push([{ role: "user", content: part, timestamp: Date.now() }]);
		if (part.length === remaining.length) break;
		// Overlap protects identifiers and sentences crossing a chunk boundary.
		remaining = remaining.slice(Math.max(1, part.length - CHUNK_OVERLAP_CHARS));
	}
	return chunks.length ? chunks : [[]];
}
