/**
 * Structured provider diagnostics from Pi 1.6.0–1.6.1:
 * - `onResponse` HTTP 4xx/5xx error responses with `retry-after` and request IDs (for rate-limit / retry triage).
 * - `openai_input_transformations` / `anthropic_input_transformations` diagnostics when a provider withholds
 *   replayed reasoning items (for example `prefix_mismatch` after compaction or context edits).
 */
import type { Api, Model, ProviderResponse } from "@earendil-works/pi-ai";
import * as log from "../../log.js";
import { isRecord } from "../../shared/type-guards.js";

interface ReasoningDropKind {
	provider: string;
	droppedType: string;
}

const REASONING_DROP_KINDS = new Map<string, ReasoningDropKind>([
	["anthropic_input_transformations", { provider: "anthropic", droppedType: "thinking_dropped" }],
	["openai_input_transformations", { provider: "openai", droppedType: "reasoning" }],
]);

export interface DroppedReasoningInfo {
	provider: string;
	diagnosticType: string;
	count: number;
	reasons: string[];
}

/** Extract withheld reasoning counts and reasons from an AssistantMessage's `diagnostics` array. */
export function extractDroppedReasoning(diagnostics: unknown): DroppedReasoningInfo | undefined {
	if (!Array.isArray(diagnostics)) return undefined;
	for (const diagnostic of diagnostics) {
		if (!isRecord(diagnostic) || typeof diagnostic.type !== "string") continue;
		const kind = REASONING_DROP_KINDS.get(diagnostic.type);
		if (!kind) continue;
		const details = isRecord(diagnostic.details) ? diagnostic.details : undefined;
		const transformations = details?.transformations;
		if (!Array.isArray(transformations)) continue;
		const dropped = transformations.filter(
			(item): item is Record<string, unknown> => isRecord(item) && item.type === kind.droppedType,
		);
		if (dropped.length === 0) continue;
		const reasons = new Set<string>();
		for (const item of dropped) {
			if (typeof item.reason === "string" && item.reason.trim()) reasons.add(item.reason.trim());
		}
		return {
			provider: kind.provider,
			diagnosticType: diagnostic.type,
			count: dropped.length,
			reasons: [...reasons],
		};
	}
	return undefined;
}

function getHeader(headers: Record<string, string>, names: readonly string[]): string | undefined {
	for (const [key, value] of Object.entries(headers)) {
		const lower = key.toLowerCase();
		if (names.includes(lower) && value.trim()) return value.trim();
	}
	return undefined;
}

/** Log HTTP 4xx/5xx provider responses (including retried attempts) with rate-limit/request metadata. */
export function logProviderHttpError(
	response: ProviderResponse,
	model: Pick<Model<Api>, "provider" | "id">,
	context: { channelId: string; fields?: Record<string, unknown> },
): void {
	if (response.status < 400) return;
	const retryAfter = getHeader(response.headers, ["retry-after", "retry-after-ms"]);
	const requestId = getHeader(response.headers, ["x-request-id", "request-id", "anthropic-request-id"]);
	log.logWarn("agent.provider.http_error", "Provider returned HTTP error response", {
		channelId: context.channelId,
		reason: `HTTP ${response.status}${retryAfter ? ` (retry-after: ${retryAfter})` : ""}`,
		fields: {
			...context.fields,
			provider: model.provider,
			model: model.id,
			status: response.status,
			...(retryAfter ? { retryAfter } : {}),
			...(requestId ? { requestId } : {}),
		},
	});
}
