/**
 * Background job completion observation, poll-wait signaling, and channel completion wakes
 *.
 */
import { basename, dirname } from "node:path";
import type { WakeEvent } from "../channel/channel-event.js";
import type { FileStore } from "../file-store.js";
import * as log from "../log.js";
import { clipText, errorMessage } from "../shared/text-utils.js";
import type { JobRecord } from "./record.js";

/** Revision check and registration are synchronous, so a completion cannot fall between them. */
export class CompletionSignal {
	revision = 0;
	private readonly waiters = new Set<() => void>();
	private stopped = false;

	publish(): void {
		this.revision++;
		for (const wake of [...this.waiters]) wake();
	}

	stop(): void {
		this.stopped = true;
		this.publish();
	}

	wait(revision: number, ms: number, signal?: AbortSignal): Promise<void> {
		if (this.stopped || this.revision !== revision || signal?.aborted) return Promise.resolve();
		return new Promise((resolve) => {
			const wake = () => {
				clearTimeout(timer);
				this.waiters.delete(wake);
				signal?.removeEventListener("abort", wake);
				resolve();
			};
			const timer = setTimeout(wake, ms);
			this.waiters.add(wake);
			signal?.addEventListener("abort", wake, { once: true });
		});
	}
}

/** True when a terminal job still owes task settlement logging or channel/task announcement. */
export function jobNeedsCompletionCommit(record: JobRecord, hasDeskDir: boolean, hasDispatch: boolean): boolean {
	const needsTaskLog = Boolean(record.contract.taskId && hasDeskDir && !record.taskLogged);
	const needsAnnounce =
		!record.notified && (Boolean(record.contract.taskId) || (record.contract.notify && hasDispatch));
	return needsTaskLog || needsAnnounce;
}

/** True when a terminal job record may be pruned after retention expires (task-bound jobs wait for `taskLogged`). */
export function isJobGarbageCollectible(record: JobRecord, terminal: boolean): boolean {
	return terminal && (!record.contract.taskId || Boolean(record.taskLogged)) && Boolean(record.finishedAt);
}

/** File events are hints; only the manager may interpret completion artifacts. */
export class JobCompletionObserver {
	private readonly entries = new Map<string, { directory: string; name: string; ready: boolean }>();
	private readonly directories = new Map<string, { handle?: { close(): void }; retryAt: number }>();
	private readonly dirty = new Set<string>();
	private scheduled?: ReturnType<typeof setImmediate>;
	private processing = false;
	private stopped = false;

	constructor(
		private readonly store: FileStore,
		private readonly check: (ids: string[]) => Promise<void>,
	) {}

	add(id: string, exitFile: string, ready = false): void {
		if (this.stopped) return;
		this.entries.set(id, { directory: dirname(exitFile), name: basename(exitFile), ready });
		this.watch(dirname(exitFile));
		if (ready) this.mark(id);
	}

	ready(id: string): void {
		const entry = this.entries.get(id);
		if (entry) {
			entry.ready = true;
			this.mark(id);
		}
	}

	retry(): void {
		for (const directory of this.directories.keys()) this.watch(directory);
	}

	remove(id: string): void {
		const entry = this.entries.get(id);
		this.entries.delete(id);
		this.dirty.delete(id);
		if (entry && !this.entries.values().some((other) => other.directory === entry.directory)) {
			this.directories.get(entry.directory)?.handle?.close();
			this.directories.delete(entry.directory);
		}
	}

	stop(): void {
		this.stopped = true;
		if (this.scheduled) clearImmediate(this.scheduled);
		for (const directory of this.directories.values()) directory.handle?.close();
		this.directories.clear();
		this.entries.clear();
		this.dirty.clear();
	}

	private watch(path: string): void {
		if (this.stopped || !this.store.watchDirectory) return;
		let directory = this.directories.get(path);
		if (!directory) {
			directory = { retryAt: 0 };
			this.directories.set(path, directory);
		}
		if (directory.handle || Date.now() < directory.retryAt) return;
		const failed = (error: unknown) => {
			directory.handle?.close();
			directory.handle = undefined;
			directory.retryAt = Date.now() + 10_000;
			log.logWarn("job.observer.failed", "Background job observation failed", { reason: errorMessage(error) });
		};
		try {
			directory.handle = this.store.watchDirectory(
				path,
				(name) => {
					for (const [id, entry] of this.entries) {
						if (entry.directory === path && (name === undefined || name === entry.name)) this.mark(id);
					}
				},
				failed,
			);
		} catch (error) {
			failed(error);
		}
	}

	private mark(id: string): void {
		this.dirty.add(id);
		if (this.stopped || this.scheduled || this.processing) return;
		this.scheduled = setImmediate(() => {
			this.scheduled = undefined;
			const ids = [...this.dirty].filter((id) => this.entries.get(id)?.ready);
			for (const id of ids) this.dirty.delete(id);
			if (!ids.length || this.stopped) return;
			this.processing = true;
			void this.check(ids)
				.catch((error) =>
					log.logWarn("job.observer.reconcile_failed", "Background job reconcile failed", {
						reason: errorMessage(error),
					}),
				)
				.finally(() => {
					this.processing = false;
					for (const id of this.dirty)
						if (this.entries.get(id)?.ready) {
							this.mark(id);
							break;
						}
				});
		});
	}
}

/** The wake's dispatch id. */
export function jobWakeDispatchId(desk: string, jobId: string): string {
	return `job:${desk}:${jobId}:done`;
}

/** Max unread bytes inlined directly into a completion wake (advancing `modelCursor` to EOF). */
export const WAKE_INLINE_BYTES = 2_048;

export function buildJobCompletionWake(input: {
	desk: string;
	channelId: string;
	record: JobRecord;
	output: string | undefined;
	/** True when `output` carries the complete unread output since `byteStart`. */
	inlinedAll?: boolean;
	byteStart?: number;
	byteEnd?: number;
}): WakeEvent {
	const { desk, channelId, record, output, inlinedAll } = input;
	const exit = record.exitCode !== undefined ? `exit ${record.exitCode}` : record.status;
	const seconds = Math.round(record.durationMs / 1000);
	const dispatchId = jobWakeDispatchId(desk, record.id);
	const shortLabel = clipText(record.label, 120, { collapseWhitespace: true });
	const body = output?.trim();
	const byteStart = input.byteStart ?? Math.max(0, record.modelCursor ?? 0);
	const byteEnd = Math.max(byteStart, input.byteEnd ?? byteStart);
	const complete = inlinedAll ?? true;
	const unreadHint =
		!complete && byteEnd > byteStart
			? ` (tail preview of ${byteEnd - byteStart} unread bytes starting at byte ${byteStart}; use \`job op=output ids=["${record.id}"]\` or \`read\` on the log file for full output)`
			: "";
	const outputSection = body
		? complete
			? `Output:\n${body}\nFull output: ${record.spillFile}\n`
			: `Output tail${unreadHint}:\n${body}\nFull output: ${record.spillFile}\n`
		: `No new output.\nFull output: ${record.spillFile}\n`;
	return {
		source: "wake",
		channelId,
		producer: "JOB",
		text:
			`[JOB:${record.id}] "${shortLabel}" finished: ${record.status} (${exit}, ${seconds}s).\n` +
			outputSection +
			"Continue what was waiting on this job. If nothing needs a reply or follow-up, respond with exactly [SILENT].",
		ts: String(Date.now()),
		dispatchId,
		desk,
		presentation: "awaited",
		deliveryMeta: {
			kind: "job_completion",
			desk,
			jobId: record.id,
			byteStart,
			byteEnd,
			complete,
		},
	};
}
