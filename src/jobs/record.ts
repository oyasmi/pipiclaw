/**
 * Background-job record vocabulary: status, the snapshot handed to callers, the persisted record
 * and its parser. No state and no I/O, shared by the job manager and its tool/callers.
 */
import { readdir, readFile, rename } from "node:fs/promises";
import { join } from "node:path";
import * as log from "../log.js";
import { errorMessage } from "../shared/text-utils.js";
import { isRecord } from "../shared/type-guards.js";

export type JobStatus = "running" | "completed" | "failed" | "cancelled" | "lost";

export interface JobSnapshot {
	id: string;
	label: string;
	command: string;
	status: JobStatus;
	startedAt: number;
	durationMs: number;
	exitCode?: number;
	/** The job's own wall-clock limit: the longest it can keep a bound task waiting. */
	timeoutSeconds: number;
	/** The task whose step started this job, if any. Its completion goes to the task, not to a channel. */
	taskId?: string;
	/** The channel that started the job, where its completion wake goes; jobs are shared per desk. */
	channelId: string;
}

/** What should happen when the job finishes. */
export interface JobWakeContract {
	/** Wake the channel on completion. Defaults to true — that is the point of the mechanism. */
	notify: boolean;
	/** The task whose step started the job; its completion is recorded on the task instead of waking a channel. */
	taskId?: string;
}

export interface JobRecord extends JobSnapshot {
	pid: number;
	/** Process-group id of the launched job, as `ps` reported it right after spawn. `setsid` makes
	 *  the job its own session/group leader, so this normally equals `pid` — the precondition for a
	 *  safe negative-PGID kill. Absent on records written before this was captured. */
	pgid?: number;
	/** `ps -o lstart=` for `pid` at launch: the only OS-verifiable way to tell the still-running
	 *  job apart from an unrelated process that later reused its pid. Absent on older records and
	 *  whenever `ps` was unavailable at launch — callers must then treat identity as unprovable. */
	pidStartedAt?: string;
	spillFile: string;
	exitFile: string;
	timeoutSeconds: number;
	contract: JobWakeContract;
	/** Byte offset into `spillFile` already consumed by the model via `job op=output` or completion wake. */
	modelCursor?: number;
	/** When the job reached a terminal status; drives retention of the record and spill file. */
	finishedAt?: number;
	/** Set once the completion wake has been dispatched, so a restart cannot re-announce it. */
	notified?: boolean;
	/** Set once the owning task's log has this job's settlement; guards against a second record. */
	taskLogged?: boolean;
	/**
	 * A cancel or timeout whose kill could not be *confirmed* yet: the job stays `running` and
	 * manageable, and every sweep re-attempts the kill until the process is proven gone, at which
	 * point this terminal status is applied. Internal only — never surfaced in a `JobSnapshot`.
	 */
	pendingKill?: "cancelled" | "failed";
}

export function isTerminal(status: JobStatus): boolean {
	return status !== "running";
}

/** Caller identity used to separate read-only inspection from acknowledgement authority. */
export interface JobReaderIdentity {
	channelId: string;
	taskId?: string;
}

export function isJobOwner(record: Pick<JobRecord, "channelId" | "contract">, reader: JobReaderIdentity): boolean {
	if (record.contract.taskId) {
		return reader.taskId === record.contract.taskId;
	}
	return !reader.taskId && reader.channelId === record.channelId;
}

export function describeJobOwner(record: Pick<JobRecord, "channelId" | "contract">): string {
	return record.contract.taskId ? `task ${record.contract.taskId}` : record.channelId;
}

/** Accept a persisted record only if the fields the manager actually relies on are intact. */
export function parseJobRecord(raw: string): JobRecord | undefined {
	const value: unknown = JSON.parse(raw);
	if (
		!isRecord(value) ||
		typeof value.id !== "string" ||
		typeof value.channelId !== "string" ||
		typeof value.pid !== "number" ||
		typeof value.spillFile !== "string" ||
		typeof value.exitFile !== "string" ||
		typeof value.startedAt !== "number" ||
		typeof value.timeoutSeconds !== "number" ||
		!isRecord(value.contract)
	) {
		return undefined;
	}
	return value as unknown as JobRecord;
}

export function toSnapshot(record: JobRecord): JobSnapshot {
	return {
		id: record.id,
		label: record.label,
		command: record.command,
		status: record.status,
		startedAt: record.startedAt,
		durationMs: record.status === "running" ? Date.now() - record.startedAt : record.durationMs,
		exitCode: record.exitCode,
		timeoutSeconds: record.timeoutSeconds,
		taskId: record.contract.taskId,
		channelId: record.channelId,
	};
}

/** Load persisted job records from `stateDir`, quarantining any corrupt JSON file in place. */
export async function loadPersistedJobRecords(stateDir: string): Promise<JobRecord[]> {
	let filenames: string[];
	try {
		filenames = (await readdir(stateDir)).filter((name) => name.endsWith(".json"));
	} catch {
		return [];
	}

	const records: JobRecord[] = [];
	for (const filename of filenames) {
		const path = join(stateDir, filename);
		let raw: string;
		try {
			raw = await readFile(path, "utf-8");
		} catch (error) {
			log.logWarn("job.record.read_failed", "Background job record read failed; keeping file", {
				reason: errorMessage(error),
				fields: { file: filename },
			});
			continue;
		}
		let record: JobRecord | undefined;
		try {
			record = parseJobRecord(raw);
		} catch {
			record = undefined;
		}
		if (!record) {
			log.logWarn("job.record.corrupt", "Corrupt background job record quarantined", {
				fields: { file: filename },
			});
			await rename(path, `${path}.corrupt`).catch(() => undefined);
			continue;
		}
		records.push(record);
	}
	return records;
}
