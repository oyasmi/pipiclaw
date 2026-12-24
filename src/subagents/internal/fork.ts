/**
 * Parent-session prefix forking (`fork: true`) for internal sub-agents.
 *
 * Trims the live parent transcript back to the last completed turn boundary (so no in-flight
 * `toolCall` is ever sent without its matching `toolResult`), then selects between:
 * - Path A (KV-cache fast path): same model + `purpose === "work"` + non-narrowed role tools.
 *   Preserves the parent's exact `systemPrompt` and `tools` declaration array byte-for-byte while
 *   binding permitted tools to the sub-agent's own path guard / cwd / workspace lease and replacing
 *   every disallowed tool's `execute` with a deterministic `RecoverableToolError` guard.
 * - Path B (scoped fallback): different model, `purpose === "verify"`, or read-only role narrowing
 *   against a write-capable parent. Uses the sub-agent's own `systemPrompt` and filtered tools while
 *   still seeding the completed message history.
 */
import type { AgentMessage, AgentTool } from "@earendil-works/pi-agent-core";
import { RecoverableToolError } from "../../shared/recoverable-error.js";
import { isRecord } from "../../shared/type-guards.js";
import type { ParentForkSnapshot, ResolvedInternalSubAgentConfig, SubAgentRunContext } from "../types.js";

const LARGE_FORK_CONTEXT_RATIO = 0.75;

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

/**
 * Return an isolated deep clone of the longest safe prefix of `messages` that ends cleanly at a
 * completed turn boundary (either an assistant message with no tool calls or a fully matched
 * `toolResult` batch), guaranteeing zero orphaned `toolCall` blocks and no consecutive `user` turn.
 */
export function trimToCompletedTurnBoundary(messages: readonly AgentMessage[]): AgentMessage[] {
	const openToolCalls = new Set<string>();
	let safeLength = 0;

	for (let i = 0; i < messages.length; i++) {
		const msg: unknown = messages[i];
		if (!isRecord(msg) || typeof msg.role !== "string") continue;

		if (msg.role === "assistant") {
			const stopReason = typeof msg.stopReason === "string" ? msg.stopReason : undefined;
			if (stopReason === "error" || stopReason === "aborted") {
				// Stop before a failed/aborted assistant tail so the child does not inherit broken output.
				break;
			}
			const toolCallIds = extractToolCallIds(msg.content);
			if (toolCallIds.length === 0) {
				openToolCalls.clear();
				safeLength = i + 1;
			} else {
				for (const id of toolCallIds) openToolCalls.add(id);
			}
			continue;
		}

		if (msg.role === "toolResult") {
			const toolCallId = typeof msg.toolCallId === "string" ? msg.toolCallId : undefined;
			if (toolCallId) openToolCalls.delete(toolCallId);
			if (openToolCalls.size === 0) {
				safeLength = i + 1;
			}
			continue;
		}

		// User or custom message inside an open tool batch breaks pairing; stop at last safe boundary.
		if (openToolCalls.size > 0) break;
	}

	return safeLength > 0 ? structuredClone(messages.slice(0, safeLength)) : [];
}

function estimateForkTokens(messages: readonly AgentMessage[]): number {
	try {
		return Math.ceil(JSON.stringify(messages).length / 3.5);
	} catch {
		return 0;
	}
}

export type ForkWorkerPlan =
	| {
			mode: "degraded";
			note: string;
	  }
	| {
			mode: "kv_fast" | "scoped";
			systemPrompt: string;
			tools: AgentTool<any>[];
			messages: AgentMessage[];
			promptText: string;
			note?: string;
	  };

export function prepareForkedWorkerPlan(input: {
	snapshot: ParentForkSnapshot | undefined;
	config: ResolvedInternalSubAgentConfig;
	runContext: SubAgentRunContext;
	/** Sub-agent's own scoped, security-hardened, trace-wrapped tools (already filtered by `config.tools` and `purpose`). */
	scopedRoleTools: AgentTool<any>[];
	taskPrompt: string;
}): ForkWorkerPlan {
	const { snapshot, config, runContext, scopedRoleTools, taskPrompt } = input;
	if (!snapshot) {
		return {
			mode: "degraded",
			note: "Note: fork=true had no parent chat history available in this context; running with a fresh isolated context.",
		};
	}

	const trimmed = trimToCompletedTurnBoundary(snapshot.messages);
	if (trimmed.length === 0) {
		return {
			mode: "degraded",
			note: "Note: fork=true found no completed parent turns yet; running with a fresh isolated context.",
		};
	}

	const contextWindow = config.model.contextWindow || 128_000;
	const estimated = estimateForkTokens(trimmed);
	const largeContextNote =
		estimated > contextWindow * LARGE_FORK_CONTEXT_RATIO
			? "\n\n[Fork notice: inherited parent history is already large; keep tool reads targeted and your final answer concise.]"
			: "";

	const sameModel = snapshot.model.provider === config.model.provider && snapshot.model.id === config.model.id;
	const parentHasWriteTools = snapshot.tools.some((t) => t.name === "write" || t.name === "edit");
	const roleAllowsWrite = scopedRoleTools.some((t) => t.name === "write" || t.name === "edit");
	const narrowedReadOnly = parentHasWriteTools && !roleAllowsWrite;

	if (sameModel && runContext.purpose === "work" && !narrowedReadOnly && snapshot.systemPrompt.length > 0) {
		// Path A: KV-cache fast path. Keep parent's exact `systemPrompt` and `tools` declarations
		// byte-identical so the provider reuses the entire KV cache prefix, while strictly enforcing
		// sub-agent tool boundaries and path/lease guards inside every tool's `execute`.
		const allowedByName = new Map(scopedRoleTools.map((tool) => [tool.name, tool]));
		const guardedParentTools: AgentTool<any>[] = snapshot.tools.map((parentTool) => {
			const scoped = allowedByName.get(parentTool.name);
			if (scoped) {
				return {
					name: parentTool.name,
					label: parentTool.label,
					description: parentTool.description,
					parameters: parentTool.parameters,
					execute: (...args: Parameters<typeof scoped.execute>) => scoped.execute(...args),
				};
			}
			return {
				name: parentTool.name,
				label: parentTool.label,
				description: parentTool.description,
				parameters: parentTool.parameters,
				execute: async () => {
					throw new RecoverableToolError(
						`Tool "${parentTool.name}" is unavailable inside this forked sub-agent. Use only your permitted workspace tools and report back to the parent session.`,
					);
				},
			};
		});

		const roleHeader = config.systemPrompt.trim()
			? `[Forked Sub-Agent Role: ${config.name}]\nFollow these role instructions for this delegated task:\n${config.systemPrompt.trim()}\n\n`
			: `[Forked Sub-Agent Role: ${config.name}]\n\n`;
		return {
			mode: "kv_fast",
			systemPrompt: snapshot.systemPrompt,
			tools: guardedParentTools,
			messages: trimmed,
			promptText: `${roleHeader}${taskPrompt}${largeContextNote}`,
		};
	}

	// Path B: Scoped fallback (different model, purpose=verify, or read-only role narrowing).
	return {
		mode: "scoped",
		systemPrompt: config.systemPrompt,
		tools: scopedRoleTools,
		messages: trimmed,
		promptText: `${taskPrompt}${largeContextNote}`,
	};
}
