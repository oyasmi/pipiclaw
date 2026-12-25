/**
 * Mid-run `report_parent` update handling for internal sub-agents.
 *
 * Non-urgent updates (`urgent: false`) record a bounded latest progress note on the run record
 * with zero parent model wakes; it rides along with the inline return or completion wake.
 * Urgent updates (`urgent: true`, default) dispatch immediately through durable dispatch (or
 * the 80ms mid-turn busy injector) so the parent can steer early when blocked or pivoting.
 */
import { type DispatchResult, isDispatchHandedOff, type WakeEvent } from "../channel/channel-event.js";
import * as log from "../log.js";
import { errorMessage } from "../shared/text-utils.js";
import { excerptAgentOutput } from "./completion-wake.js";
import type { RunRecord } from "./run-record.js";

/** Upper bound on a single `report_parent` summary stored or dispatched to the parent. */
export const MAX_REPORT_PARENT_SUMMARY_CHARS = 800;

export interface MidRunUpdateOutcome {
	status: "recorded" | "dispatched" | "undelivered";
	seq: number;
}

/** Clip oversized mid-run summaries head+tail so opening conclusion and closing blocker stay visible. */
export function clipMidRunSummary(summary: string): string {
	return excerptAgentOutput(summary.trim(), MAX_REPORT_PARENT_SUMMARY_CHARS).text;
}

export async function handleMidRunUpdate(params: {
	desk: string;
	stopped: boolean;
	record: RunRecord | undefined;
	seq: number;
	summary: string;
	urgent: boolean;
	isBoundTo?: (channelId: string, desk: string) => boolean;
	dispatch?: (event: WakeEvent) => DispatchResult | Promise<DispatchResult>;
	persist: (record: RunRecord) => Promise<void>;
}): Promise<MidRunUpdateOutcome> {
	const { desk, stopped, record, seq, urgent, isBoundTo, dispatch, persist } = params;
	if (stopped || !record || record.status !== "running" || record.settlementPending || record.taskId) {
		return { status: "undelivered", seq };
	}
	const clipped = clipMidRunSummary(params.summary);
	if (!clipped) {
		return { status: "undelivered", seq };
	}

	if (!urgent) {
		record.latestProgressNote = { seq, summary: clipped, at: Date.now() };
		await persist(record);
		return { status: "recorded", seq };
	}

	if (!dispatch) return { status: "undelivered", seq };
	if (isBoundTo && !isBoundTo(record.channelId, desk)) return { status: "undelivered", seq };

	const event: WakeEvent = {
		source: "wake",
		channelId: record.channelId,
		desk,
		producer: "SUBAGENT",
		dispatchId: `subagent:${desk}:${record.runId}:update:${seq}`,
		ts: String(Date.now()),
		text:
			`[SUBAGENT_UPDATE:${record.runId}] Running sub-agent "${record.agent}" reported mid-run (#${seq}):\n` +
			`${clipped}\n` +
			`To steer or reply while it is still running, call subagent_run op=follow_up with runId="${record.runId}". If no action is needed right now, reply with exactly [SILENT].`,
		presentation: "awaited",
	};
	try {
		const outcome = await dispatch(event);
		return { status: isDispatchHandedOff(outcome) ? "dispatched" : "undelivered", seq };
	} catch (error) {
		log.logWarn("subagent.update.dispatch_failed", "Mid-run sub-agent update dispatch failed", {
			channelId: record.channelId,
			reason: errorMessage(error),
			fields: { runId: record.runId, seq },
		});
		return { status: "undelivered", seq };
	}
}
