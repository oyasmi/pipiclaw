/**
 * Background job settlement logging and completion wake announcement helpers extracted from
 * `DeskJobManager`.
 */
import { type DispatchResult, isDispatchHandedOff, type WakeEvent } from "../channel/channel-event.js";
import type { FileStore } from "../file-store.js";
import * as log from "../log.js";
import { errorMessage } from "../shared/text-utils.js";
import { logTaskSettlement } from "../tasks/bound-work.js";
import { readStoredTask } from "../tasks/store.js";
import { buildJobCompletionWake, WAKE_INLINE_BYTES } from "./completion.js";
import { readSpillDelta } from "./live-process.js";
import type { JobRecord } from "./record.js";

export async function logJobSettlementToTask(params: {
	record: JobRecord;
	deskDir?: string;
	readOutput: (id: string) => Promise<{ spillFile: string; text: string } | undefined>;
	persist: (record: JobRecord) => Promise<void>;
}): Promise<void> {
	const { record, deskDir, readOutput, persist } = params;
	const taskId = record.contract.taskId;
	if (!taskId || !deskDir || record.taskLogged) return;
	const output = await readOutput(record.id).catch(() => undefined);
	await logTaskSettlement(deskDir, taskId, {
		ref: record.id,
		status: record.status,
		exitCode: record.exitCode,
		output: record.spillFile,
		tail: output?.text.slice(-WAKE_INLINE_BYTES).trim() || undefined,
		durationMs: record.durationMs,
	});
	record.taskLogged = true;
	await persist(record);
}

export async function announceJobCompletion(params: {
	record: JobRecord;
	desk: string;
	deskDir?: string;
	fileStore: FileStore;
	dispatch?: (event: WakeEvent) => DispatchResult | Promise<DispatchResult>;
	isBoundTo?: (channelId: string, desk: string) => boolean;
	onTaskInput?: (desk: string, taskId: string) => void;
	persist: (record: JobRecord) => Promise<void>;
	suppressWake: (record: JobRecord) => Promise<void>;
	signal?: AbortSignal;
}): Promise<void> {
	const { record, desk, deskDir, fileStore, dispatch, isBoundTo, onTaskInput, persist, suppressWake, signal } = params;
	if (record.notified) return;
	const taskId = record.contract.taskId;
	if (taskId) {
		if (deskDir && (await readStoredTask(deskDir, taskId))) {
			onTaskInput?.(desk, taskId);
		}
		record.notified = true;
		await persist(record);
		return;
	}
	if (!dispatch || !record.contract.notify) return;
	const channelId = record.channelId;
	if (isBoundTo && !isBoundTo(channelId, desk)) {
		await suppressWake(record);
		return;
	}
	const deltaResult = await readSpillDelta(fileStore, record, WAKE_INLINE_BYTES, signal);
	const event = buildJobCompletionWake({
		desk,
		channelId,
		record,
		output: deltaResult.delta,
		inlinedAll: !deltaResult.truncated,
		byteStart: deltaResult.startCursor,
		byteEnd: deltaResult.nextCursor,
	});
	let outcome: DispatchResult;
	try {
		outcome = await dispatch(event);
	} catch (error) {
		log.logWarn("job.wake.dispatch_failed", "Completion wake dispatch failed", {
			reason: errorMessage(error),
			fields: { jobId: record.id },
		});
		return;
	}
	if (!isDispatchHandedOff(outcome)) {
		log.logWarn("job.wake.not_accepted", "Completion wake not accepted by durable dispatch", {
			channelId: record.channelId,
			fields: { jobId: record.id, outcome },
		});
		return;
	}
	record.notified = true;
	await persist(record);
}
