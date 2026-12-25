/**
 * Parent-session history inheritance (`fork: true`) for internal sub-agents.
 *
 * Role instructions, approved tools, and `report_parent` always take precedence over parent
 * prefix reuse: the parent chat's SDK leading `role: "system"` shell (and empty tool-delta
 * system messages) are stripped so the SDK installs the sub-agent's own system prompt and tool
 * declarations, while preserving completed parent turns in order within the sub-agent model's
 * context budget.
 */
import type { AgentMessage, AgentTool } from "@earendil-works/pi-agent-core";
import { isRecord } from "../../shared/type-guards.js";
import type { ParentForkSnapshot, ResolvedInternalSubAgentConfig, SubAgentRunContext } from "../types.js";

const CHARS_PER_TOKEN = 3.5;
const FORK_SAFETY_MARGIN_TOKENS = 2_048;

function extractToolCallIds(content: unknown): string[] {
	if (!Array.isArray(content)) return [];
	const ids: string[] = [];
	for (const part of content) {
		if (isRecord(part) && part.type === "toolCall" && typeof part.id === "string") {
			ids.push(part.id);
		}
	}
	return ids;
}

function asMessageRecord(msg: unknown): Record<string, unknown> | undefined {
	return isRecord(msg) ? msg : undefined;
}

function isEmptyToolDeltaSystemMessage(msg: unknown): boolean {
	const rec = asMessageRecord(msg);
	if (!rec || rec.role !== "system") return false;
	const text = typeof rec.content === "string" ? rec.content.trim() : "";
	if (text.length > 0) return false;
	return Array.isArray(rec.toolsAdded) || Array.isArray(rec.toolsRemoved);
}

/**
 * Strip only the SDK-owned leading session `role: "system"` shell (at index 0) and empty
 * tool-delta `role: "system"` records carrying parent tool declarations. Legitimate mid-history
 * system/developer messages are preserved intact in their original order.
 */
export function stripSdkSystemShell(messages: readonly AgentMessage[]): AgentMessage[] {
	const result: AgentMessage[] = [];
	for (let i = 0; i < messages.length; i++) {
		const msg = messages[i];
		const rec = asMessageRecord(msg);
		if (i === 0 && rec?.role === "system") continue;
		if (isEmptyToolDeltaSystemMessage(msg)) continue;
		result.push(msg);
	}
	return result;
}

/**
 * Partition sanitized history into complete, self-contained turns with strictly matched
 * `toolCall`/`toolResult` pairs. Intermediate aborted/error assistant messages or unclosed
 * fragments are discarded without swallowing later completed turns and without forging closure.
 */
function extractCompletedTurns(messages: readonly AgentMessage[]): AgentMessage[][] {
	const sanitized = stripSdkSystemShell(messages);
	const turns: AgentMessage[][] = [];
	let currentTurn: AgentMessage[] = [];
	let currentTurnHasAssistant = false;
	let pendingBatch: AgentMessage[] = [];
	let openToolCalls = new Set<string>();
	let droppedToolCalls = new Set<string>();

	const flushTurn = () => {
		if (currentTurnHasAssistant && currentTurn.length > 0) {
			turns.push(currentTurn);
		}
		currentTurn = [];
		currentTurnHasAssistant = false;
		pendingBatch = [];
		openToolCalls = new Set<string>();
		droppedToolCalls = new Set<string>();
	};

	const dropOpenBatch = () => {
		for (const id of openToolCalls) droppedToolCalls.add(id);
		openToolCalls = new Set<string>();
		pendingBatch = [];
	};

	for (const msg of sanitized) {
		const rec = asMessageRecord(msg);
		if (!rec || typeof rec.role !== "string") continue;

		if (rec.role === "user") {
			if (openToolCalls.size > 0) {
				// Previous tool batch never closed; discard the unclosed fragment (never forge closure).
				dropOpenBatch();
			}
			if (currentTurnHasAssistant) {
				flushTurn();
			}
			pendingBatch.push(msg);
			continue;
		}

		if (rec.role === "assistant") {
			const stopReason = typeof rec.stopReason === "string" ? rec.stopReason : undefined;
			const toolCallIds = extractToolCallIds(rec.content);
			if (openToolCalls.size > 0) {
				// Another assistant arrived while earlier tool calls were still unanswered; drop unclosed fragment.
				dropOpenBatch();
			}
			if (stopReason === "error" || stopReason === "aborted") {
				for (const id of toolCallIds) droppedToolCalls.add(id);
				// Discard any leading user prompt that only produced this failed assistant reply.
				if (!currentTurnHasAssistant) {
					pendingBatch = [];
				}
				continue;
			}
			if (toolCallIds.length === 0) {
				if (pendingBatch.length > 0) {
					currentTurn.push(...pendingBatch);
					pendingBatch = [];
				}
				currentTurn.push(msg);
				currentTurnHasAssistant = true;
			} else {
				for (const id of toolCallIds) openToolCalls.add(id);
				pendingBatch.push(msg);
			}
			continue;
		}

		if (rec.role === "toolResult") {
			const toolCallId = typeof rec.toolCallId === "string" ? rec.toolCallId : undefined;
			if (!toolCallId || droppedToolCalls.has(toolCallId) || !openToolCalls.has(toolCallId)) {
				// Orphaned tool result (or belonging to a discarded aborted/unclosed call): ignore.
				continue;
			}
			openToolCalls.delete(toolCallId);
			pendingBatch.push(msg);
			if (openToolCalls.size === 0) {
				currentTurn.push(...pendingBatch);
				pendingBatch = [];
				currentTurnHasAssistant = true;
			}
			continue;
		}

		// Other non-shell messages (e.g. legitimate system/developer notes inside history):
		if (openToolCalls.size > 0) {
			dropOpenBatch();
		}
		if (currentTurnHasAssistant) {
			flushTurn();
		}
		pendingBatch.push(msg);
	}

	if (openToolCalls.size > 0) {
		dropOpenBatch();
	}
	flushTurn();
	return turns;
}

/**
 * Return an isolated deep clone of completed turns from `messages`, stripping the SDK leading
 * `role: "system"` shell and guaranteeing every retained `toolCall` has its matching `toolResult`.
 */
export function trimToCompletedTurnBoundary(messages: readonly AgentMessage[]): AgentMessage[] {
	const turns = extractCompletedTurns(messages);
	if (turns.length === 0) return [];
	return structuredClone(turns.flat());
}

function estimateTokens(value: unknown): number {
	try {
		return Math.ceil(JSON.stringify(value).length / CHARS_PER_TOKEN);
	} catch {
		return 0;
	}
}

function estimateToolSchemaTokens(tools: readonly AgentTool<any>[]): number {
	return estimateTokens(tools.map((t) => ({ name: t.name, description: t.description, parameters: t.parameters })));
}

export type ForkWorkerPlan =
	| {
			mode: "degraded";
			note: string;
	  }
	| {
			mode: "scoped";
			systemPrompt: string;
			tools: AgentTool<any>[];
			messages: AgentMessage[];
			promptText: string;
			trimmedTurns: number;
			note?: string;
	  };

export function prepareForkedWorkerPlan(input: {
	snapshot: ParentForkSnapshot | undefined;
	config: ResolvedInternalSubAgentConfig;
	runContext: SubAgentRunContext;
	/** Sub-agent's own scoped, security-hardened, trace-wrapped tools (already filtered by `config.tools`, `purpose`, and `report_parent`). */
	scopedRoleTools: AgentTool<any>[];
	taskPrompt: string;
}): ForkWorkerPlan {
	const { snapshot, config, scopedRoleTools, taskPrompt } = input;
	if (!snapshot) {
		return {
			mode: "degraded",
			note: "Note: fork=true had no parent chat history available in this context; running with a fresh isolated context.",
		};
	}

	const turns = extractCompletedTurns(snapshot.messages);
	if (turns.length === 0) {
		return {
			mode: "degraded",
			note: "Note: fork=true found no completed parent turns yet; running with a fresh isolated context.",
		};
	}

	// Reserve space in the sub-agent model's context window for its own role prompt, tool schemas,
	// delegated task prompt, and output budget; trim oldest complete turns if needed (no summary LLM).
	const contextWindow = config.model.contextWindow || 128_000;
	const outputReserve = Math.min(config.model.maxTokens || 8_192, Math.floor(contextWindow * 0.25));
	const fixedReserve =
		estimateTokens(config.systemPrompt) +
		estimateToolSchemaTokens(scopedRoleTools) +
		estimateTokens(taskPrompt) +
		outputReserve +
		FORK_SAFETY_MARGIN_TOKENS;
	const historyBudget = Math.max(0, contextWindow - fixedReserve);

	const kept: AgentMessage[][] = [];
	let usedTokens = 0;
	for (let i = turns.length - 1; i >= 0; i--) {
		const turnTokens = estimateTokens(turns[i]);
		if (usedTokens + turnTokens > historyBudget) break;
		kept.push(turns[i]);
		usedTokens += turnTokens;
	}
	kept.reverse();

	if (kept.length === 0) {
		return {
			mode: "degraded",
			note: "Note: fork=true parent history exceeded this sub-agent's context budget; running with a fresh isolated context.",
		};
	}

	const trimmedTurns = turns.length - kept.length;
	const budgetNote =
		trimmedTurns > 0
			? `\n\n[Fork notice: trimmed ${trimmedTurns} earlier parent turn(s) to fit this sub-agent's context window; kept the most recent ${kept.length} completed turn(s).]`
			: "";

	return {
		mode: "scoped",
		systemPrompt: config.systemPrompt,
		tools: scopedRoleTools,
		messages: structuredClone(kept.flat()),
		promptText: `${taskPrompt}${budgetNote}`,
		trimmedTurns,
		...(trimmedTurns > 0 ? { note: budgetNote.trim() } : {}),
	};
}
