/**
 * Ownership rules and pickup preparation for `job op=output`.
 *
 * Separates read access from acknowledgement authority:
 * - Chat jobs are owned by `(desk, channelId)` with `taskId === undefined`.
 * - Task jobs are owned by `(desk, taskId)`; a chat turn sharing the task's report channel is
 *   a read-only observer and never advances cursors, suppresses notifications, or touches task logs.
 * - Claiming a durable chat completion dispatch always runs outside the per-job reconcile lock so
 *   job locks and dispatch locks never nest.
 */
import type { DispatchPickupPort } from "../channel/dispatch-port.js";
import type { FileStore } from "../file-store.js";
import { jobWakeDispatchId } from "./completion.js";
import { readSpillDelta, readSpillTail, type SpillDeltaResult } from "./live-process.js";
import {
	describeJobOwner,
	isJobOwner,
	type JobReaderIdentity,
	type JobRecord,
	type JobSnapshot,
	toSnapshot,
} from "./record.js";

export type { JobReaderIdentity };

export type JobOutputPickupPreparation =
	| { kind: "not_found" }
	| {
			kind: "read_only";
			snapshot: JobSnapshot;
			ownerLabel: string;
			spillFile: string;
			text: string;
			truncated: boolean;
	  }
	| {
			kind: "already_claimed";
			snapshot: JobSnapshot;
			spillFile: string;
			cursor: number;
			totalBytes: number;
	  }
	| {
			kind: "running";
			desk: string;
			snapshot: JobSnapshot;
			delta: SpillDeltaResult;
	  }
	| {
			kind: "terminal_task";
			desk: string;
			taskId: string;
			snapshot: JobSnapshot;
			delta: SpillDeltaResult;
	  }
	| {
			kind: "terminal_chat";
			desk: string;
			snapshot: JobSnapshot;
			delta: SpillDeltaResult;
			dispatchId?: string;
			claimToken?: symbol;
	  };

interface TerminalSnapshot {
	snapshot: JobSnapshot;
	spillFile: string;
	cursor: number;
	taskId?: string;
	notify: boolean;
	channelId: string;
}

export async function prepareJobOutputPickup(params: {
	desk: string;
	id: string;
	reader: JobReaderIdentity;
	maxBytes: number;
	signal?: AbortSignal;
	fileStore: FileStore;
	dispatchPickup?: DispatchPickupPort;
	inJobLock: <T>(id: string, work: () => Promise<T>) => Promise<T>;
	getRecord: (id: string) => JobRecord | undefined;
	ensureTerminalCommitted: (record: JobRecord, signal?: AbortSignal) => Promise<void>;
}): Promise<JobOutputPickupPreparation> {
	const {
		desk,
		id,
		reader,
		maxBytes,
		signal,
		fileStore,
		dispatchPickup,
		inJobLock,
		getRecord,
		ensureTerminalCommitted,
	} = params;

	const phase1 = await inJobLock<
		{ kind: "immediate"; result: JobOutputPickupPreparation } | { kind: "terminal_owner"; terminal: TerminalSnapshot }
	>(id, async () => {
		const record = getRecord(id);
		if (!record) return { kind: "immediate", result: { kind: "not_found" } };
		if (!isJobOwner(record, reader)) {
			const tail = await readSpillTail(fileStore, record.spillFile, maxBytes, signal);
			return {
				kind: "immediate",
				result: {
					kind: "read_only",
					snapshot: toSnapshot(record),
					ownerLabel: describeJobOwner(record),
					spillFile: tail.spillFile,
					text: tail.text,
					truncated: tail.truncated,
				},
			};
		}
		if (record.status === "running") {
			const delta = await readSpillDelta(fileStore, record, maxBytes, signal);
			return {
				kind: "immediate",
				result: { kind: "running", desk, snapshot: toSnapshot(record), delta },
			};
		}
		// Ensure producer handoff (durable dispatch or task settle log) completed before claiming.
		await ensureTerminalCommitted(record, signal);
		return {
			kind: "terminal_owner",
			terminal: {
				snapshot: toSnapshot(record),
				spillFile: record.spillFile,
				cursor: record.modelCursor ?? 0,
				taskId: record.contract.taskId,
				notify: record.contract.notify,
				channelId: record.channelId,
			},
		};
	});

	if (phase1.kind === "immediate") return phase1.result;

	const { terminal } = phase1;
	if (terminal.taskId) {
		const delta = await readSpillDelta(
			fileStore,
			{ spillFile: terminal.spillFile, modelCursor: terminal.cursor },
			maxBytes,
			signal,
		);
		return {
			kind: "terminal_task",
			desk,
			taskId: terminal.taskId,
			snapshot: terminal.snapshot,
			delta,
		};
	}

	const dispatchId = jobWakeDispatchId(desk, id);
	if (dispatchPickup && terminal.notify) {
		const claim = await dispatchPickup.claimForToolPickup(dispatchId, terminal.channelId);
		if (claim.status === "already_claimed") {
			const stat = await fileStore.stat(terminal.spillFile);
			return {
				kind: "already_claimed",
				snapshot: terminal.snapshot,
				spillFile: terminal.spillFile,
				cursor: Math.min(terminal.cursor, stat?.size ?? 0),
				totalBytes: stat?.size ?? 0,
			};
		}
		if (claim.status === "claimed") {
			try {
				const delta = await readSpillDelta(
					fileStore,
					{ spillFile: terminal.spillFile, modelCursor: terminal.cursor },
					maxBytes,
					signal,
				);
				return {
					kind: "terminal_chat",
					desk,
					snapshot: terminal.snapshot,
					delta,
					dispatchId,
					claimToken: claim.token,
				};
			} catch (error) {
				await dispatchPickup.releaseToolPickup(dispatchId, "requeue", claim.token).catch(() => undefined);
				throw error;
			}
		}
	}

	const delta = await readSpillDelta(
		fileStore,
		{ spillFile: terminal.spillFile, modelCursor: terminal.cursor },
		maxBytes,
		signal,
	);
	return {
		kind: "terminal_chat",
		desk,
		snapshot: terminal.snapshot,
		delta,
	};
}
