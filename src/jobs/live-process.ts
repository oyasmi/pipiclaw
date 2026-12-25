/**
 * Hot-path process handles, exact deadline timers, and cursor-based spill reads for background jobs.
 *
 * Kept separate from `DeskJobManager` so live in-process job tracking stays decoupled from cold
 * restart adoption and `manager.ts` stays concise.
 */
import { randomBytes } from "node:crypto";
import { mkdir, rename, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Executor, ManagedProcess } from "../executor.js";
import type { FileStore } from "../file-store.js";
import { readProcessStartTime } from "../shared/host-process.js";
import type { CompletionSignal } from "./completion.js";
import { type JobArtifacts, jobArtifacts, unlinkJobArtifacts } from "./launch.js";
import { isJobOwner, type JobReaderIdentity, type JobRecord, type JobSnapshot, toSnapshot } from "./record.js";

export interface JobOutputWaitOptions {
	wait: boolean;
	timeoutSeconds?: number;
	signal?: AbortSignal;
	/** Aborted when the user sends a steer message; ends wait early without cancelling any job. */
	interruptSignal?: AbortSignal;
	/** Optional caller identity used to scope omitted-`ids` unread finished jobs to their owner. */
	reader?: JobReaderIdentity;
}

export interface JobOutputWaitResult {
	jobs: JobSnapshot[];
	missingIds: string[];
	interruptedBySteer: boolean;
}

/** Foreground process started under managed spawn so it can promote seamlessly to a background job on timeout. */
export interface AttachedJobHandle {
	readonly id: string;
	readonly spillFile: string;
	readonly exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
	terminate(graceMs?: number): Promise<"terminated" | "already-gone">;
	readOutput(maxBytes?: number): Promise<{ text: string; totalBytes: number; truncated: boolean }>;
	detach(options: {
		timeoutSeconds: number;
		notify: boolean;
		taskId?: string;
		consumedBytes: number;
	}): Promise<JobSnapshot>;
	/**
	 * Release the temporary foreground handle and its reserved slot. When `keepSpill` is true,
	 * renames the spill file to `pipiclaw-bash-<id>.log` (owned by foreground bash log retention,
	 * separate from active/recoverable `pipiclaw-job-*` logs) and returns its final path.
	 */
	discard(keepSpill?: boolean): Promise<string | undefined>;
}

export interface SpillDeltaResult {
	spillFile: string;
	delta: string;
	startCursor: number;
	unreadBytes: number;
	totalBytes: number;
	truncated: boolean;
	nextCursor: number;
}

interface LiveEntry {
	handle: ManagedProcess;
	timer?: ReturnType<typeof setTimeout>;
}

/** Tracks detached child processes spawned in this daemon lifetime for instant exit & timeout handling. */
export class LiveProcessRegistry {
	private readonly entries = new Map<string, LiveEntry>();

	register(
		id: string,
		handle: ManagedProcess,
		timeoutMs: number,
		onExit: (id: string, code: number | null, signal: NodeJS.Signals | null) => void,
		onTimeout: (id: string) => void,
	): void {
		const entry: LiveEntry = { handle };
		this.entries.set(id, entry);
		this.armTimer(id, entry, timeoutMs, onTimeout);
		void handle.exited.then(({ code, signal }) => {
			this.clearTimer(id);
			onExit(id, code, signal);
		});
	}

	private armTimer(id: string, entry: LiveEntry, timeoutMs: number, onTimeout: (id: string) => void): void {
		if (entry.timer) clearTimeout(entry.timer);
		// Guard against Node's 32-bit signed setTimeout overflow (~24.8 days).
		const clampedMs = Math.max(0, Math.min(timeoutMs, 2_147_483_647));
		entry.timer = setTimeout(() => {
			entry.timer = undefined;
			onTimeout(id);
		}, clampedMs);
		entry.timer.unref?.();
	}

	get(id: string): ManagedProcess | undefined {
		return this.entries.get(id)?.handle;
	}

	has(id: string): boolean {
		return this.entries.has(id);
	}

	clearTimer(id: string): void {
		const entry = this.entries.get(id);
		if (!entry?.timer) return;
		clearTimeout(entry.timer);
		entry.timer = undefined;
	}

	remove(id: string): void {
		this.clearTimer(id);
		this.entries.delete(id);
	}

	/** Stop timers at daemon shutdown without killing detached jobs. */
	stopAll(): void {
		for (const entry of this.entries.values()) {
			if (entry.timer) clearTimeout(entry.timer);
		}
		this.entries.clear();
	}
}

/**
 * Read unread bytes from `record.spillFile` starting at `record.modelCursor ?? 0`.
 * When `unreadBytes > maxBytes`, reads only the final `maxBytes` tail so large logs never blow memory.
 */
export async function readSpillDelta(
	fileStore: FileStore,
	record: Pick<JobRecord, "spillFile" | "modelCursor">,
	maxBytes: number,
	signal?: AbortSignal,
): Promise<SpillDeltaResult> {
	const stat = await fileStore.stat(record.spillFile);
	if (!stat) {
		return {
			spillFile: record.spillFile,
			delta: "",
			startCursor: 0,
			unreadBytes: 0,
			totalBytes: 0,
			truncated: false,
			nextCursor: 0,
		};
	}
	const cursor = Math.min(Math.max(0, record.modelCursor ?? 0), stat.size);
	const unreadBytes = stat.size - cursor;
	if (unreadBytes <= 0) {
		return {
			spillFile: record.spillFile,
			delta: "",
			startCursor: cursor,
			unreadBytes: 0,
			totalBytes: stat.size,
			truncated: false,
			nextCursor: stat.size,
		};
	}
	const truncated = unreadBytes > maxBytes;
	const start = truncated ? stat.size - maxBytes : cursor;
	const { data } = await fileStore.readBytes(record.spillFile, { start, signal });
	const raw = data.toString("utf-8");
	return {
		spillFile: record.spillFile,
		delta: truncated ? `[...output truncated...]\n${raw}` : raw,
		startCursor: cursor,
		unreadBytes,
		totalBytes: stat.size,
		truncated,
		nextCursor: stat.size,
	};
}

/** Best-effort capture of `LC_ALL=C TZ=UTC ps -o lstart= -p <pid>` for post-restart PID identity checks. */
export function capturePidLstart(pid: number): Promise<string | undefined> {
	return readProcessStartTime(pid);
}

/** Build an attached foreground handle that stays invisible until `detach()` promotes it. */
export function createAttachedJobHandle(params: {
	id: string;
	label: string;
	command: string;
	channelId: string;
	startedAt: number;
	art: JobArtifacts;
	handle: ManagedProcess;
	fileStore: FileStore;
	defaultMaxBytes: number;
	onDetach: (record: JobRecord, handle: ManagedProcess, taskId?: string) => Promise<JobSnapshot>;
	onReleaseSlot?: () => void;
}): AttachedJobHandle {
	const {
		id,
		label,
		command,
		channelId,
		startedAt,
		art,
		handle,
		fileStore,
		defaultMaxBytes,
		onDetach,
		onReleaseSlot,
	} = params;
	let finalized = false;
	let slotReleased = false;
	const releaseSlotOnce = () => {
		if (slotReleased) return;
		slotReleased = true;
		onReleaseSlot?.();
	};
	return {
		id,
		spillFile: art.spillFile,
		exited: handle.exited,
		terminate: (graceMs) => handle.terminate(graceMs),
		readOutput: async (maxBytes = defaultMaxBytes) => {
			const stat = await fileStore.stat(art.spillFile);
			if (!stat) return { text: "", totalBytes: 0, truncated: false };
			const truncated = stat.size > maxBytes;
			const start = truncated ? stat.size - maxBytes : 0;
			const { data } = await fileStore.readBytes(art.spillFile, { start });
			return { text: data.toString("utf-8"), totalBytes: stat.size, truncated };
		},
		detach: async ({ timeoutSeconds, notify, taskId, consumedBytes }) => {
			if (finalized) throw new Error(`Attached job ${id} was already finalized`);
			finalized = true;
			try {
				const pidStartedAt = await capturePidLstart(handle.pid);
				const record: JobRecord = {
					id,
					label,
					command,
					status: "running",
					startedAt,
					durationMs: 0,
					pid: handle.pid,
					pgid: handle.pgid,
					...(pidStartedAt ? { pidStartedAt } : {}),
					spillFile: art.spillFile,
					exitFile: art.exitFile,
					timeoutSeconds,
					modelCursor: consumedBytes,
					contract: { notify, ...(taskId ? { taskId } : {}) },
					channelId,
				};
				return await onDetach(record, handle, taskId);
			} finally {
				releaseSlotOnce();
			}
		},
		discard: async (keepSpill = false) => {
			if (finalized) return undefined;
			finalized = true;
			try {
				let keptPath: string | undefined;
				if (keepSpill) {
					const fgSpillPath = join(dirname(art.spillFile), `pipiclaw-bash-${id}.log`);
					try {
						await rename(art.spillFile, fgSpillPath);
						keptPath = fgSpillPath;
					} catch {
						keptPath = art.spillFile;
					}
				}
				const targets = [art.exitFile, art.exitTmp, ...(keepSpill ? [] : [art.spillFile])];
				await Promise.all(targets.map((target) => unlink(target).catch(() => undefined)));
				return keptPath;
			} finally {
				releaseSlotOnce();
			}
		},
	};
}

/** Spawn a temporary foreground process backed by `spawnManaged` with atomic slot handoff/release. */
export async function spawnAttachedJob(params: {
	executor: Executor;
	fileStore: FileStore;
	spillDir?: string;
	command: string;
	label: string;
	channelId: string;
	cwd?: string;
	defaultMaxBytes: number;
	onPublish: (record: JobRecord, handle: ManagedProcess, taskId?: string) => Promise<void>;
	onReleaseSlot: () => void;
}): Promise<AttachedJobHandle> {
	const id = randomBytes(6).toString("hex");
	const spillFile = join(params.spillDir ?? tmpdir(), `pipiclaw-job-${id}.log`);
	const art = jobArtifacts(spillFile);
	let handle: ManagedProcess;
	try {
		if (params.spillDir) await mkdir(params.spillDir, { recursive: true }).catch(() => undefined);
		handle = await params.executor.spawnManaged!(params.command, {
			...(params.cwd ? { cwd: params.cwd } : {}),
			spillFile,
			exitFile: art.exitFile,
		});
		handle.unref();
	} catch (error) {
		params.onReleaseSlot();
		await unlinkJobArtifacts(art).catch(() => undefined);
		throw error;
	}
	return createAttachedJobHandle({
		id,
		label: params.label,
		command: params.command,
		channelId: params.channelId,
		startedAt: Date.now(),
		art,
		handle,
		fileStore: params.fileStore,
		defaultMaxBytes: params.defaultMaxBytes,
		onDetach: async (record, liveHandle, taskId) => {
			try {
				await params.onPublish(record, liveHandle, taskId);
			} finally {
				params.onReleaseSlot();
			}
			return toSnapshot(record);
		},
		onReleaseSlot: params.onReleaseSlot,
	});
}

/** Read the full tail of a job spill file without advancing `modelCursor`. */
export async function readSpillTail(
	fileStore: FileStore,
	spillFile: string,
	maxBytes: number,
	signal?: AbortSignal,
): Promise<{ spillFile: string; text: string; truncated: boolean }> {
	const stat = await fileStore.stat(spillFile);
	if (!stat) return { spillFile, text: "", truncated: false };
	const start = Math.max(0, stat.size - maxBytes);
	const { data } = await fileStore.readBytes(spillFile, { start, signal });
	const text = start > 0 ? `[...output truncated...]\n${data.toString("utf-8")}` : data.toString("utf-8");
	return { spillFile, text, truncated: start > 0 };
}

/** Inspect or wait for target jobs, waking instantly on hot-path exits or human steer interrupts. */
export async function runJobOutputWait(params: {
	ids: string[] | undefined;
	options: JobOutputWaitOptions;
	jobs: Map<string, JobRecord>;
	live: LiveProcessRegistry;
	completion: CompletionSignal;
	fileStore: FileStore;
	isStopped: () => boolean;
	refreshCold: (record: JobRecord, signal?: AbortSignal) => Promise<void>;
	defaultWaitSeconds: number;
	maxWaitSeconds: number;
	coldCheckIntervalMs: number;
}): Promise<JobOutputWaitResult> {
	const {
		ids,
		options,
		jobs,
		live,
		completion,
		fileStore,
		isStopped,
		refreshCold,
		defaultWaitSeconds,
		maxWaitSeconds,
		coldCheckIntervalMs,
	} = params;
	const missingIds = ids ? ids.filter((id) => !jobs.has(id)) : [];
	let watchedIds: string[];
	if (ids && ids.length > 0) {
		watchedIds = ids.filter((id) => jobs.has(id));
	} else {
		const selected: string[] = [];
		for (const job of jobs.values()) {
			if (job.status === "running") {
				selected.push(job.id);
				continue;
			}
			if (options.reader && !isJobOwner(job, options.reader)) continue;
			const stat = await fileStore.stat(job.spillFile);
			if (stat && stat.size > (job.modelCursor ?? 0)) {
				selected.push(job.id);
			}
		}
		watchedIds = selected;
	}

	if (!options.wait || watchedIds.length === 0) {
		for (const id of watchedIds) {
			const record = jobs.get(id);
			if (record && !live.has(id)) await refreshCold(record, options.signal);
		}
		const watched = watchedIds
			.map((id) => jobs.get(id))
			.filter((record): record is JobRecord => record !== undefined);
		return { jobs: watched.map(toSnapshot), missingIds, interruptedBySteer: false };
	}

	const clampedSeconds = Math.max(1, Math.min(maxWaitSeconds, options.timeoutSeconds ?? defaultWaitSeconds));
	const deadline = Date.now() + clampedSeconds * 1000;
	const combined = new AbortController();
	const onAbort = () => combined.abort();
	if (options.signal?.aborted || options.interruptSignal?.aborted) {
		combined.abort();
	} else {
		options.signal?.addEventListener("abort", onAbort, { once: true });
		options.interruptSignal?.addEventListener("abort", onAbort, { once: true });
	}

	try {
		while (true) {
			const revision = completion.revision;
			for (const id of watchedIds) {
				const record = jobs.get(id);
				if (record && !live.has(id)) await refreshCold(record, options.signal);
			}
			const watched = watchedIds
				.map((id) => jobs.get(id))
				.filter((record): record is JobRecord => record !== undefined);
			const anyDone = watched.some((record) => record.status !== "running");
			const interruptedBySteer = Boolean(options.interruptSignal?.aborted && !options.signal?.aborted);
			if (
				watched.length === 0 ||
				anyDone ||
				isStopped() ||
				Date.now() >= deadline ||
				options.signal?.aborted ||
				interruptedBySteer
			) {
				return { jobs: watched.map(toSnapshot), missingIds, interruptedBySteer };
			}
			const remainingMs = Math.max(0, deadline - Date.now());
			const hasCold = watched.some((record) => record.status === "running" && !live.has(record.id));
			const stepMs = hasCold ? Math.min(coldCheckIntervalMs, remainingMs) : remainingMs;
			await completion.wait(revision, stepMs, combined.signal);
		}
	} finally {
		options.signal?.removeEventListener("abort", onAbort);
		options.interruptSignal?.removeEventListener("abort", onAbort);
	}
}
