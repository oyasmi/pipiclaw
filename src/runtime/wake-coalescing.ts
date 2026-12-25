import type { WakeEvent } from "../channel/channel-event.js";
import { isOrchestrationDispatchId } from "./durable-dispatch-record.js";

/**
 * Consumer-side merging of completion wakes. K parallel delegations (or background jobs) used to
 * settle into K separate main-agent turns, each re-reading the whole session to handle one result
 * — and with the event queue capped at a handful of items, the rest waited out a 30s+ retry. Now
 * the turn that starts one completion wake also takes every other one still waiting for this
 * channel, so results that arrive while the channel is busy are handled together in the next turn.
 * Nothing is delayed to make that happen: the first result still wakes the channel immediately.
 *
 * Only completion wakes merge; a task-bound result never wakes a channel at all.
 */

/** The merged turn's prompt grows with every result's tail; past this many it is better split. */
export const MAX_COALESCED_WAKES = 6;

const SUBAGENT_WAKE_ID_RE = /^subagent:[^:]+:([^:]+):(done|update:\d+)$/;
const LIVE_STEER_HINT_RE =
	/\nTo steer or reply while it is still running, call subagent_run op=follow_up with runId="[^"]+"\.\s*/;

export function isCoalescableWake(event: WakeEvent): boolean {
	return isOrchestrationDispatchId(event.dispatchId);
}

/**
 * Whether `candidate` may ride along in `primary`'s turn. The primary already passed
 * `admitsSyntheticEvent`, so its desk is the channel's current one; a candidate is
 * folded in only when it was produced for that same desk, so a wake left over from before a rebind
 * (or a malformed record with no owning desk) never reaches the new desk's model. It stays queued
 * and its own admission drops it.
 */
export function canAbsorbWake(primary: WakeEvent, candidate: WakeEvent): boolean {
	return isCoalescableWake(candidate) && candidate.desk === primary.desk;
}

function parseSubagentWakeId(dispatchId: string | undefined): { runId: string; kind: "done" | "update" } | undefined {
	if (!dispatchId) return undefined;
	const match = SUBAGENT_WAKE_ID_RE.exec(dispatchId);
	if (!match) return undefined;
	return { runId: match[1]!, kind: match[2] === "done" ? "done" : "update" };
}

function formatSettledSubagentUpdate(event: WakeEvent, runId: string): string {
	const cleaned = event.text.replace(LIVE_STEER_HINT_RE, "\n");
	return `[Earlier urgent update before ${runId} finished — final settled status is above; do not treat as still running]\n${cleaned}`;
}

/**
 * Combine multiple coalesced wakes into a single prompt.
 * When a subagent completion (`:done`) and an earlier urgent mid-run update (`:update:<seq>`)
 * arrive in the same batch, the completion always appears first (final state wins) and the
 * update retains its evidence without advising live steering on an already-settled worker.
 */
export function mergeCompletionWakes(primary: WakeEvent, others: WakeEvent[]): WakeEvent {
	if (others.length === 0) return primary;
	const all = [primary, ...others];
	const settledRunIds = new Set<string>();
	for (const item of all) {
		const parsed = parseSubagentWakeId(item.dispatchId);
		if (parsed?.kind === "done") settledRunIds.add(parsed.runId);
	}

	const ordered = [...all].sort((a, b) => {
		const aIsSettledUpdate = (() => {
			const p = parseSubagentWakeId(a.dispatchId);
			return p?.kind === "update" && settledRunIds.has(p.runId) ? 1 : 0;
		})();
		const bIsSettledUpdate = (() => {
			const p = parseSubagentWakeId(b.dispatchId);
			return p?.kind === "update" && settledRunIds.has(p.runId) ? 1 : 0;
		})();
		return aIsSettledUpdate - bIsSettledUpdate;
	});

	const rendered = ordered.map((item) => {
		const parsed = parseSubagentWakeId(item.dispatchId);
		if (parsed?.kind === "update" && settledRunIds.has(parsed.runId)) {
			return formatSettledSubagentUpdate(item, parsed.runId);
		}
		return item.text;
	});

	const [firstText, ...restTexts] = rendered;
	const header =
		`[${restTexts.length} more completion wake(s) arrived while this channel was busy and are delivered with the one above. ` +
		"Handle all of them in this turn; reply with exactly [SILENT] only if none of them needs a follow-up.]";
	return {
		...primary,
		text: [firstText, header, ...restTexts].join("\n\n---\n\n"),
	};
}
