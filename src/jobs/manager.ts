import { randomBytes } from "node:crypto";
import { chmod, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type DispatchResult, isDispatchHandedOff, type WakeEvent } from "../channel/channel-event.js";
import type { Executor, ManagedProcess } from "../executor.js";
import { createFileStore, type FileStore } from "../file-store.js";
import * as log from "../log.js";
import { writeFileAtomically } from "../shared/atomic-file.js";
import { createSerialQueue } from "../shared/serial-queue.js";
import { errorMessage } from "../shared/text-utils.js";
import { logTaskDispatch, logTaskSettlement } from "../tasks/bound-work.js";
import { readStoredTask } from "../tasks/store.js";
import {
	buildJobCompletionWake,
	CompletionSignal,
	JobCompletionObserver,
	jobWakeDispatchId,
	WAKE_INLINE_BYTES,
} from "./completion.js";
import { KILL_CONFIRMED_GONE, killJob } from "./kill.js";
import { jobArtifacts, launchColdProcess, unlinkJobArtifacts } from "./launch.js";
import {
	type AttachedJobHandle,
	capturePidLstart,
	createAttachedJobHandle,
	type JobOutputWaitOptions,
	type JobOutputWaitResult,
	LiveProcessRegistry,
	readSpillDelta,
	readSpillTail,
	runJobOutputWait,
	type SpillDeltaResult,
} from "./live-process.js";
import { probeJobs } from "./probe.js";
import {
	isTerminal,
	type JobRecord,
	type JobSnapshot,
	type JobStatus,
	loadPersistedJobRecords,
	toSnapshot,
} from "./record.js";

/** Per-desk manager for background bash jobs, persisted to `state/jobs/<desk>/<id>.json`. */

export interface JobStartOptions {
	/** The channel the job was started from: its completion wake goes back there. */
	channelId: string;
	/** Working directory for the background process; falls back to the desk directory when omitted. */
	cwd?: string;
	signal?: AbortSignal;
	notify?: boolean;
	/** The task whose step starts the job: its completion is recorded there instead of waking `channelId`. */
	taskId?: string;
}

export interface JobManagerOptions {
	/** Directory for this desk's persisted job records. Omit to run without persistence. */
	stateDir?: string;
	/** Is a job's channel still bound to this desk? Omitted (TUI, tests): always. */
	isBoundTo?: (channelId: string, desk: string) => boolean;
	/** Delivers the completion wake. Omit to disable waking (sub-agent and test paths). */
	dispatch?: (event: WakeEvent) => DispatchResult | Promise<DispatchResult>;
	/** Called when a terminal job's output is consumed inline so any pending wake can be withdrawn. */
	onOutputConsumed?: (dispatchId: string) => void | Promise<void>;
	/** A task-bound job settled and its record is in the task's log; the lane recomputes from it. */
	onTaskInput?: (desk: string, taskId: string) => void;
	sweepIntervalMs?: number;
	/** File-content port for reading a job's spill file. Defaults to `createFileStore()`. */
	fileStore?: FileStore;
	/** Directory the full-output spill (and its siblings) is written to. */
	spillDir?: string;
}

export type { AttachedJobHandle, JobOutputWaitOptions, JobOutputWaitResult };

/** Cap on concurrently running jobs per desk, so a runaway model can't spawn unbounded processes. */
export const MAX_RUNNING_JOBS = 10;
/** Default wait duration (seconds) when `job op=output wait=true` omits `timeout`. */
export const DEFAULT_WAIT_TIMEOUT_SECONDS = 30;
/** Maximum wait duration (seconds) for a single `job op=output wait=true` call. */
export const MAX_WAIT_TIMEOUT_SECONDS = 300;
const POLL_CHECK_INTERVAL_MS = 3_000;
/** Low-frequency sweeper interval for cold/adopted jobs (hot-path jobs settle directly via exit events). */
export const SWEEP_INTERVAL_MS = 10_000;
/** Retention window for finished job records and spill files. */
export const FINISHED_JOB_RETENTION_MS = 7 * 24 * 60 * 60_000;
/** Upper bound on how much of a spill file's tail `readOutput` / `readOutputDelta` reads. */
const JOB_OUTPUT_READ_MAX_BYTES = 512 * 1024;

function jobSpillPath(id: string, spillDir?: string): string {
	return join(spillDir ?? tmpdir(), `pipiclaw-job-${id}.log`);
}

export class DeskJobManager {
	private readonly pendingCompletion = new Set<string>();
	private readonly activelyWatched = new Set<string>();
	private readonly completion = new CompletionSignal();
	private readonly live = new LiveProcessRegistry();
	private readonly observer: JobCompletionObserver;
	private readonly jobs = new Map<string, JobRecord>();
	/**
	 * Serializes every probe/exit → decide → terminal-transition sequence for a single job so two
	 * callers can never race the same job to two terminal states.
	 */
	private readonly reconcileQueue = createSerialQueue<string>();
	private sweepTimer?: ReturnType<typeof setInterval>;
	private garbageCollectionTimer?: ReturnType<typeof setTimeout>;
	private sweeping = false;
	private stopped = false;
	private inFlightStarts = 0;

	private readonly options: JobManagerOptions;
	private readonly sweepIntervalMs: number;
	private readonly fileStore: FileStore;

	constructor(
		private readonly target: { desk: string; deskDir?: string },
		private readonly executor: Executor,
		options: JobManagerOptions | number = {},
	) {
		this.options = typeof options === "number" ? { sweepIntervalMs: options } : options;
		this.sweepIntervalMs = this.options.sweepIntervalMs ?? SWEEP_INTERVAL_MS;
		this.fileStore = this.options.fileStore ?? createFileStore();
		this.observer = new JobCompletionObserver(this.fileStore, async (ids) => {
			log.logEvent("debug", "job.completion.hinted", "Background job completion check requested", {
				fields: { desk: this.target.desk, jobIds: ids, trigger: "watch" },
			});
			const records = ids.flatMap((id) => {
				const record = this.jobs.get(id);
				return record?.status === "running" && !this.live.has(id) ? [record] : [];
			});
			const probes = await this.probeAll(records);
			for (const record of records)
				await this.reconcileQueue.run(record.id, async () => {
					if (!this.stopped && record.status === "running" && !this.live.has(record.id))
						await this.applyProbe(record, probes.get(record.id) ?? "");
				});
		});
	}

	private recordPath(id: string): string | undefined {
		return this.options.stateDir ? join(this.options.stateDir, `${id}.json`) : undefined;
	}

	private async persist(record: JobRecord, required = false): Promise<void> {
		const path = this.recordPath(record.id);
		if (!path) return;
		try {
			await writeFileAtomically(path, `${JSON.stringify(record)}\n`);
			await chmod(path, 0o600).catch(() => undefined);
		} catch (error) {
			if (required) throw error;
			log.logWarn("job.persist.failed", "Background job persist failed", {
				reason: errorMessage(error),
				fields: { jobId: record.id },
			});
		}
	}

	private async forget(record: JobRecord): Promise<void> {
		this.live.remove(record.id);
		this.jobs.delete(record.id);
		const art = jobArtifacts(record.spillFile);
		await unlinkJobArtifacts(art, this.recordPath(record.id));
	}

	private async collectGarbage(now = Date.now()): Promise<void> {
		for (const record of Array.from(this.jobs.values())) {
			if (
				isTerminal(record.status) &&
				(!record.contract.taskId || record.taskLogged) &&
				record.finishedAt &&
				now - record.finishedAt >= FINISHED_JOB_RETENTION_MS
			) {
				await this.forget(record);
			}
		}
	}

	private scheduleGarbageCollection(): void {
		if (this.stopped) return;
		if (this.garbageCollectionTimer) {
			clearTimeout(this.garbageCollectionTimer);
			this.garbageCollectionTimer = undefined;
		}
		const now = Date.now();
		const nextExpiry = Array.from(this.jobs.values())
			.filter((record) => isTerminal(record.status) && record.finishedAt)
			.map((record) => record.finishedAt! + FINISHED_JOB_RETENTION_MS)
			.reduce<number | undefined>(
				(earliest, expiry) => (earliest === undefined ? expiry : Math.min(earliest, expiry)),
				undefined,
			);
		if (nextExpiry === undefined) return;
		this.garbageCollectionTimer = setTimeout(
			() => {
				this.garbageCollectionTimer = undefined;
				void this.collectGarbage().finally(() => this.scheduleGarbageCollection());
			},
			Math.max(0, nextExpiry - now),
		);
		this.garbageCollectionTimer.unref?.();
	}

	runningCount(): number {
		return Array.from(this.jobs.values()).filter((job) => job.status === "running").length;
	}

	listRunning(): JobRecord[] {
		return Array.from(this.jobs.values()).filter((job) => job.status === "running");
	}

	private hasColdRunning(): boolean {
		for (const job of this.jobs.values()) {
			if (job.status === "running" && !this.live.has(job.id)) return true;
		}
		return false;
	}

	/**
	 * Start an attached foreground process backed by `spawnManaged`. Invisible to `job op=list` and
	 * unpersisted until `detach()` promotes it on timeout. Returns `undefined` when the executor has
	 * no `spawnManaged` support or all background slots are occupied.
	 */
	async startAttached(
		command: string,
		label: string,
		options: { channelId: string; cwd?: string },
	): Promise<AttachedJobHandle | undefined> {
		if (this.stopped || !this.executor.spawnManaged) return undefined;
		if (this.runningCount() + this.inFlightStarts >= MAX_RUNNING_JOBS) return undefined;

		const id = randomBytes(6).toString("hex");
		if (this.options.spillDir) await mkdir(this.options.spillDir, { recursive: true }).catch(() => undefined);
		const spillFile = jobSpillPath(id, this.options.spillDir);
		const art = jobArtifacts(spillFile);
		const cwd = options.cwd ?? this.target.deskDir;
		const startedAt = Date.now();
		const handle = await this.executor.spawnManaged(command, {
			...(cwd ? { cwd } : {}),
			spillFile,
			exitFile: art.exitFile,
		});
		handle.unref();

		return createAttachedJobHandle({
			id,
			label,
			command,
			channelId: options.channelId,
			startedAt,
			art,
			handle,
			fileStore: this.fileStore,
			defaultMaxBytes: JOB_OUTPUT_READ_MAX_BYTES,
			onDetach: async (record, liveHandle, taskId) => {
				await this.publishLiveRecord(record, liveHandle, taskId);
				return toSnapshot(record);
			},
		});
	}

	/** Launch a command in the background: hot path via `spawnManaged` when available, cold script fallback otherwise. */
	async start(command: string, label: string, timeoutSeconds: number, options: JobStartOptions): Promise<JobSnapshot> {
		if (this.runningCount() + this.inFlightStarts >= MAX_RUNNING_JOBS) {
			throw new Error(
				`Too many background jobs already running (>= ${MAX_RUNNING_JOBS}). Check or cancel some with the job tool first.`,
			);
		}
		this.inFlightStarts++;
		try {
			if (this.executor.spawnManaged) {
				return await this.startManaged(command, label, timeoutSeconds, options);
			}
			return await this.startCold(command, label, timeoutSeconds, options);
		} finally {
			this.inFlightStarts--;
		}
	}

	private async startManaged(
		command: string,
		label: string,
		timeoutSeconds: number,
		options: JobStartOptions,
	): Promise<JobSnapshot> {
		if (options.signal?.aborted) {
			throw new Error(`Background job launch was interrupted (aborted). No job was created.`);
		}
		const id = randomBytes(6).toString("hex");
		if (this.options.spillDir) await mkdir(this.options.spillDir, { recursive: true }).catch(() => undefined);
		const spillFile = jobSpillPath(id, this.options.spillDir);
		const art = jobArtifacts(spillFile);
		const cwd = options.cwd ?? this.target.deskDir;

		let handle: ManagedProcess;
		try {
			handle = await this.executor.spawnManaged!(command, {
				...(cwd ? { cwd } : {}),
				spillFile,
				exitFile: art.exitFile,
			});
		} catch (error) {
			await unlinkJobArtifacts(art);
			throw new Error(`Failed to start background job "${label}": ${errorMessage(error)}`, { cause: error });
		}
		handle.unref();

		if (options.signal?.aborted) {
			await handle.terminate(300).catch(() => undefined);
			await unlinkJobArtifacts(art);
			throw new Error(
				`Background job launch was interrupted (aborted); its process was terminated. No job was created.`,
			);
		}

		const pidStartedAt = await capturePidLstart(handle.pid);
		const record: JobRecord = {
			id,
			label,
			command,
			status: "running",
			startedAt: Date.now(),
			durationMs: 0,
			pid: handle.pid,
			pgid: handle.pgid,
			...(pidStartedAt ? { pidStartedAt } : {}),
			spillFile,
			exitFile: art.exitFile,
			timeoutSeconds,
			modelCursor: 0,
			contract: { notify: options.notify ?? true, ...(options.taskId ? { taskId: options.taskId } : {}) },
			channelId: options.channelId,
		};
		await this.publishLiveRecord(record, handle, options.taskId);
		return toSnapshot(record);
	}

	private async publishLiveRecord(record: JobRecord, handle: ManagedProcess, taskId?: string): Promise<void> {
		try {
			await this.persist(record, true);
			this.jobs.set(record.id, record);
		} catch (error) {
			const reason = `its record could not be persisted (${errorMessage(error)})`;
			const outcome = await handle.terminate(300).catch(() => "failed" as const);
			await unlinkJobArtifacts(jobArtifacts(record.spillFile), this.recordPath(record.id));
			const tail =
				outcome === "terminated"
					? "its process was terminated"
					: outcome === "already-gone"
						? "its process was already gone"
						: "termination could not be confirmed";
			throw new Error(`Background job started but ${reason}; ${tail}. No job was created.`);
		}
		if (taskId && this.target.deskDir) {
			await logTaskDispatch(this.target.deskDir, taskId, {
				ref: record.id,
				agent: "job",
				label: record.label,
			}).catch((error) => {
				log.logWarn("job.task_dispatch.log_failed", "Task dispatch record failed", {
					reason: errorMessage(error),
					fields: { jobId: record.id, taskId },
				});
			});
		}
		this.live.register(
			record.id,
			handle,
			record.timeoutSeconds * 1000,
			(jobId, code) => void this.handleHotExit(jobId, code),
			(jobId) => void this.handleHotTimeout(jobId),
		);
	}

	private async handleHotExit(id: string, code: number | null): Promise<void> {
		await this.reconcileQueue
			.run(id, async () => {
				this.live.remove(id);
				const record = this.jobs.get(id);
				if (this.stopped || !record || record.status !== "running") return;
				const fallbackStatus: JobStatus = code === 0 ? "completed" : "failed";
				const t = this.takePendingTerminal(record, fallbackStatus, code ?? undefined);
				record.exitCode = t.exitCode;
				// If a `job op=output wait=true` call is actively watching this job, deliver inline without
				// emitting a redundant channel wake.
				const announce = !this.activelyWatched.has(id);
				await this.finish(record, t.status, undefined, announce);
			})
			.catch((error) => {
				log.logWarn("job.hot_exit.failed", "Hot-path background job exit handling failed", {
					reason: errorMessage(error),
					fields: { jobId: id },
				});
			});
	}

	private async handleHotTimeout(id: string): Promise<void> {
		await this.reconcileQueue
			.run(id, async () => {
				const record = this.jobs.get(id);
				const handle = this.live.get(id);
				if (this.stopped || !record || record.status !== "running" || !handle) return;
				record.pendingKill = "failed";
				await handle.terminate(300).catch(() => undefined);
				if (record.status !== "running") return;
				this.live.remove(id);
				const t = this.takePendingTerminal(record, "failed", 124);
				record.exitCode = t.exitCode;
				const announce = !this.activelyWatched.has(id);
				await this.finish(record, t.status, undefined, announce);
			})
			.catch((error) => {
				log.logWarn("job.hot_timeout.failed", "Hot-path background job timeout failed", {
					reason: errorMessage(error),
					fields: { jobId: id },
				});
			});
	}

	private async startCold(
		command: string,
		label: string,
		timeoutSeconds: number,
		options: JobStartOptions,
	): Promise<JobSnapshot> {
		const id = randomBytes(6).toString("hex");
		if (this.options.spillDir) await mkdir(this.options.spillDir, { recursive: true }).catch(() => undefined);
		const spillFile = jobSpillPath(id, this.options.spillDir);
		const art = jobArtifacts(spillFile);
		const cwd = options.cwd ?? this.target.deskDir;
		this.observer.add(id, art.exitFile);

		let launched: { pid: number; pgid?: number; pidStartedAt?: string };
		try {
			launched = await launchColdProcess(this.executor, command, label, art, {
				...(cwd ? { cwd } : {}),
				signal: options.signal,
			});
		} catch (error) {
			this.observer.remove(id);
			throw error;
		}

		const record: JobRecord = {
			id,
			label,
			command,
			status: "running",
			startedAt: Date.now(),
			durationMs: 0,
			pid: launched.pid,
			...(launched.pgid !== undefined ? { pgid: launched.pgid } : {}),
			...(launched.pidStartedAt ? { pidStartedAt: launched.pidStartedAt } : {}),
			spillFile,
			exitFile: art.exitFile,
			timeoutSeconds,
			modelCursor: 0,
			contract: { notify: options.notify ?? true, ...(options.taskId ? { taskId: options.taskId } : {}) },
			channelId: options.channelId,
		};
		try {
			await this.persist(record, true);
			this.jobs.set(id, record);
		} catch (error) {
			const reason = `its record could not be persisted (${errorMessage(error)})`;
			const failure = await this.reconcileQueue.run(id, async (): Promise<Error> => {
				const outcome = await killJob(this.executor, record);
				if (!KILL_CONFIRMED_GONE.has(outcome)) {
					this.jobs.set(id, record);
					record.pendingKill = "cancelled";
					this.ensureSweeper();
					return new Error(
						`Background job started but ${reason}; its process (pid ${launched.pid}) could not be confirmed terminated. ` +
							`The job is left tracked in memory (id ${id}) so the sweeper keeps retrying — cancel it once the executor recovers. No record was persisted.`,
					);
				}
				await this.forget(record).catch(() => undefined);
				const tail = outcome === "terminated" ? "its process was terminated" : "its process was already gone";
				return new Error(`Background job started but ${reason}; ${tail}. No job was created.`);
			});
			if (this.jobs.has(id) && record.status === "running") this.observer.ready(id);
			else this.observer.remove(id);
			throw failure;
		}
		if (options.taskId && this.target.deskDir) {
			await logTaskDispatch(this.target.deskDir, options.taskId, {
				ref: id,
				agent: "job",
				label,
			}).catch((error) => {
				log.logWarn("job.task_dispatch.log_failed", "Task dispatch record failed", {
					reason: errorMessage(error),
					fields: { jobId: id, taskId: options.taskId },
				});
			});
		}
		this.observer.ready(id);
		this.ensureSweeper();
		return toSnapshot(record);
	}

	/** Start the cold-path sweeper only when adopted/cold jobs or un-dispatched completions exist. */
	private ensureSweeper(): void {
		if (this.stopped || this.sweepTimer || (!this.hasColdRunning() && this.pendingCompletion.size === 0)) {
			return;
		}
		this.sweepTimer = setInterval(() => {
			this.sweep().catch((error) => {
				log.logWarn("job.sweep.failed", "Background job sweep failed", { reason: errorMessage(error) });
			});
		}, this.sweepIntervalMs);
		this.sweepTimer.unref?.();
	}

	/** Stop observation at application shutdown; detached jobs keep running. */
	stop(): void {
		this.stopped = true;
		this.live.stopAll();
		this.observer.stop();
		this.completion.stop();
		this.stopSweeper();
		if (this.garbageCollectionTimer) clearTimeout(this.garbageCollectionTimer);
		this.garbageCollectionTimer = undefined;
	}

	private stopSweeper(): void {
		if (this.sweepTimer) {
			clearInterval(this.sweepTimer);
			this.sweepTimer = undefined;
		}
	}

	private async sweep(): Promise<void> {
		if (this.stopped || this.sweeping) return;
		this.observer.retry();
		this.sweeping = true;
		try {
			const coldRunning = Array.from(this.jobs.values()).filter(
				(record) => record.status === "running" && !this.live.has(record.id),
			);
			log.logEvent("debug", "job.completion.hinted", "Background job completion check requested", {
				fields: { desk: this.target.desk, jobIds: coldRunning.map((r) => r.id), trigger: "sweep" },
			});
			await this.refreshBatch(coldRunning);
			await this.collectGarbage();
		} finally {
			this.sweeping = false;
			if (!this.hasColdRunning() && this.pendingCompletion.size === 0) {
				this.stopSweeper();
			}
		}
	}

	private async refreshBatch(running: JobRecord[], signal?: AbortSignal): Promise<void> {
		const cold = running.filter((record) => !this.live.has(record.id));
		if (cold.length > 0) {
			const probes = await this.probeAll(cold, signal);
			for (const record of cold) {
				await this.reconcileQueue
					.run(record.id, async () => {
						if (this.stopped || record.status !== "running" || this.live.has(record.id)) return;
						await this.applyProbe(record, probes.get(record.id) ?? "", signal);
					})
					.catch((error) =>
						log.logWarn("job.sweep.refresh_failed", "Background job refresh failed", {
							reason: errorMessage(error),
							fields: { jobId: record.id },
						}),
					);
			}
		}
		for (const id of this.pendingCompletion) {
			const record = this.jobs.get(id);
			if (!record || this.stopped) break;
			await this.refresh(record, signal).catch((error) =>
				log.logWarn("job.completion.retry_failed", "Background job completion failed", {
					reason: errorMessage(error),
					fields: { jobId: id },
				}),
			);
		}
	}

	private probeAll(records: JobRecord[], signal?: AbortSignal): Promise<Map<string, string>> {
		return probeJobs(this.executor, records, signal);
	}

	private async refresh(record: JobRecord, signal?: AbortSignal, announce = true): Promise<void> {
		await this.reconcileQueue.run(record.id, () => this.reconcileLocked(record, signal, announce));
	}

	private async reconcileLocked(record: JobRecord, signal?: AbortSignal, announce = true): Promise<void> {
		if (record.status !== "running") {
			await this.commitCompletion(record, signal);
			return;
		}
		if (this.live.has(record.id)) return;
		const probes = await this.probeAll([record], signal);
		await this.applyProbe(record, probes.get(record.id) ?? "", signal, announce);
	}

	private takePendingTerminal(
		record: JobRecord,
		fallbackStatus: JobStatus,
		fallbackExitCode: number | undefined,
	): { status: JobStatus; exitCode: number | undefined } {
		const pending = record.pendingKill;
		record.pendingKill = undefined;
		if (pending === "cancelled") return { status: "cancelled", exitCode: undefined };
		if (pending === "failed") return { status: "failed", exitCode: 124 };
		return { status: fallbackStatus, exitCode: fallbackExitCode };
	}

	private async applyProbe(record: JobRecord, out: string, signal?: AbortSignal, announce = true): Promise<void> {
		if (record.status !== "running") return;
		if (out.startsWith("EXIT:")) {
			const rawCode = out.slice("EXIT:".length).trim();
			if (/^-?\d+$/.test(rawCode)) {
				const code = Number.parseInt(rawCode, 10);
				const t = this.takePendingTerminal(record, code === 0 ? "completed" : "failed", code);
				record.exitCode = t.exitCode;
				await this.finish(record, t.status, signal, announce);
				return;
			}
		} else if (out === "GONE" || out === "DIFFERENT") {
			const t = this.takePendingTerminal(record, "lost", undefined);
			record.exitCode = t.exitCode;
			await this.finish(record, t.status, signal, announce);
			return;
		}

		if (record.pendingKill) {
			const outcome = await killJob(this.executor, record, signal);
			if (record.status === "running" && KILL_CONFIRMED_GONE.has(outcome)) {
				const t = this.takePendingTerminal(record, "lost", undefined);
				record.exitCode = t.exitCode;
				await this.finish(record, t.status, signal, announce);
			}
			return;
		}

		if (Date.now() - record.startedAt > record.timeoutSeconds * 1000) {
			const outcome = await killJob(this.executor, record, signal);
			if (record.status !== "running") return;
			if (KILL_CONFIRMED_GONE.has(outcome)) {
				const t = this.takePendingTerminal(record, "failed", 124);
				record.exitCode = t.exitCode;
				await this.finish(record, t.status, signal, announce);
			} else if (!record.pendingKill) {
				record.pendingKill = "failed";
				await this.persist(record).catch(() => undefined);
			}
		}
	}

	private async finish(record: JobRecord, status: JobStatus, signal?: AbortSignal, announce = true): Promise<void> {
		this.pendingCompletion.add(record.id);
		record.status = status;
		record.durationMs = Date.now() - record.startedAt;
		record.finishedAt = Date.now();
		if (!announce) {
			record.notified = true;
		}
		await this.persist(record);
		await this.commitCompletion(record, signal);
		this.scheduleGarbageCollection();
	}

	private async commitCompletion(record: JobRecord, signal?: AbortSignal): Promise<void> {
		this.pendingCompletion.add(record.id);
		await this.logSettlementToTask(record);
		await this.announce(record, signal);
		if (!record.notified && record.contract.notify && this.options.dispatch) {
			this.ensureSweeper();
			return;
		}
		this.pendingCompletion.delete(record.id);
		this.observer.remove(record.id);
		this.completion.publish();
		log.logInfoEvent("job.completion.committed", "Background job completion committed", {
			fields: { desk: this.target.desk, jobId: record.id, taskId: record.contract.taskId },
		});
		this.scheduleGarbageCollection();
	}

	private async logSettlementToTask(record: JobRecord): Promise<void> {
		const taskId = record.contract.taskId;
		const deskDir = this.target.deskDir;
		if (!taskId || !deskDir || record.taskLogged) return;
		const output = await this.readOutput(record.id).catch(() => undefined);
		await logTaskSettlement(deskDir, taskId, {
			ref: record.id,
			status: record.status,
			exitCode: record.exitCode,
			output: record.spillFile,
			tail: output?.text.slice(-WAKE_INLINE_BYTES).trim() || undefined,
			durationMs: record.durationMs,
			...(record.notified ? { inline: true } : {}),
		});
		record.taskLogged = true;
		await this.persist(record);
	}

	private async announce(record: JobRecord, signal?: AbortSignal): Promise<void> {
		if (record.notified) return;
		const taskId = record.contract.taskId;
		if (taskId && this.target.deskDir && (await readStoredTask(this.target.deskDir, taskId))) {
			this.options.onTaskInput?.(this.target.desk, taskId);
			record.notified = true;
			await this.persist(record);
			return;
		}
		if (!this.options.dispatch || !record.contract.notify) return;

		const channelId = record.channelId;
		if (this.options.isBoundTo && !this.options.isBoundTo(channelId, this.target.desk)) {
			await this.suppressWake(record);
			return;
		}
		const deltaResult = await readSpillDelta(this.fileStore, record, WAKE_INLINE_BYTES, signal);
		const inlinedAll = !deltaResult.truncated;
		const event = buildJobCompletionWake({
			desk: this.target.desk,
			channelId,
			record,
			output: deltaResult.delta,
			inlinedAll,
		});
		let outcome: DispatchResult;
		try {
			outcome = await this.options.dispatch(event);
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
		if (inlinedAll) {
			record.modelCursor = deltaResult.nextCursor;
		}
		record.notified = true;
		await this.persist(record);
	}

	private async suppressWake(record: JobRecord): Promise<void> {
		log.logInfoEvent("job.wake.suppressed", "Completion wake dropped: channel not bound to the job's desk", {
			channelId: record.channelId,
			fields: { jobId: record.id, desk: this.target.desk },
		});
		record.notified = true;
		await this.persist(record);
	}

	async list(signal?: AbortSignal): Promise<JobSnapshot[]> {
		const running = Array.from(this.jobs.values()).filter((r) => r.status === "running");
		await this.refreshBatch(running, signal);
		return Array.from(this.jobs.values()).map(toSnapshot);
	}

	async cancel(ids: string[], signal?: AbortSignal): Promise<Array<{ id: string; status: JobStatus | "not_found" }>> {
		const results: Array<{ id: string; status: JobStatus | "not_found" }> = [];
		for (const id of ids) {
			const record = this.jobs.get(id);
			if (!record) {
				results.push({ id, status: "not_found" });
				continue;
			}
			const result = await this.reconcileQueue.run(id, async () => {
				const liveHandle = this.live.get(id);
				if (liveHandle) {
					if (record.status !== "running") return { id, status: record.status };
					record.contract.notify = false;
					record.pendingKill ??= "cancelled";
					await liveHandle.terminate(300).catch(() => undefined);
					if (record.status !== "running") return { id, status: record.status };
					this.live.remove(id);
					const t = this.takePendingTerminal(record, "cancelled", undefined);
					record.exitCode = t.exitCode;
					await this.finish(record, t.status, signal);
					return { id, status: t.status };
				}
				await this.reconcileLocked(record, signal);
				if (record.status !== "running") return { id, status: record.status };
				record.contract.notify = false;
				const outcome = await killJob(this.executor, record, signal);
				if (KILL_CONFIRMED_GONE.has(outcome)) {
					const t = this.takePendingTerminal(record, "cancelled", undefined);
					record.exitCode = t.exitCode;
					await this.finish(record, t.status, signal);
					return { id, status: t.status };
				}
				record.pendingKill ??= "cancelled";
				await this.persist(record).catch(() => undefined);
				this.ensureSweeper();
				return { id, status: record.status };
			});
			results.push(result);
		}
		return results;
	}

	/**
	 * Inspect (and optionally wait for) job output. When `wait: false`, returns immediately without
	 * blocking; when `wait: true`, wakes as soon as a watched job finishes, timeout expires, or the
	 * user sends a steer message (`interruptSignal`, leaving jobs running).
	 */
	async waitForOutput(ids: string[] | undefined, options: JobOutputWaitOptions): Promise<JobOutputWaitResult> {
		return runJobOutputWait({
			ids,
			options,
			jobs: this.jobs,
			live: this.live,
			activelyWatched: this.activelyWatched,
			completion: this.completion,
			fileStore: this.fileStore,
			isStopped: () => this.stopped,
			refreshCold: (record, signal) => this.refresh(record, signal, false),
			defaultWaitSeconds: DEFAULT_WAIT_TIMEOUT_SECONDS,
			maxWaitSeconds: MAX_WAIT_TIMEOUT_SECONDS,
			coldCheckIntervalMs: POLL_CHECK_INTERVAL_MS,
		});
	}

	/** Legacy wait helper retained for existing callers/tests; delegates to `waitForOutput({ wait: true })`. */
	async poll(ids: string[] | undefined, signal?: AbortSignal): Promise<JobSnapshot[]> {
		const res = await this.waitForOutput(ids, {
			wait: true,
			timeoutSeconds: DEFAULT_WAIT_TIMEOUT_SECONDS,
			signal,
		});
		return res.jobs;
	}

	/** Read incremental output since `modelCursor`, advancing the cursor and withdrawing any redundant wake on terminal jobs. */
	async readOutputDelta(
		id: string,
		maxBytes = JOB_OUTPUT_READ_MAX_BYTES,
		signal?: AbortSignal,
	): Promise<SpillDeltaResult | undefined> {
		const record = this.jobs.get(id);
		if (!record) return undefined;
		const result = await readSpillDelta(this.fileStore, record, maxBytes, signal);
		const advanced = result.nextCursor !== (record.modelCursor ?? 0);
		record.modelCursor = result.nextCursor;
		if (isTerminal(record.status)) {
			record.notified = true;
			if (advanced) await this.persist(record).catch(() => undefined);
			if (this.options.onOutputConsumed) {
				await Promise.resolve(this.options.onOutputConsumed(jobWakeDispatchId(this.target.desk, record.id))).catch(
					() => undefined,
				);
			}
		}
		return result;
	}

	async restore(signal?: AbortSignal): Promise<number> {
		const stateDir = this.options.stateDir;
		if (!stateDir) return 0;
		const records = await loadPersistedJobRecords(stateDir);
		for (const record of records) {
			this.jobs.set(record.id, record);
			if (record.status === "running") this.observer.add(record.id, record.exitFile);
			await this.refresh(record, signal).catch((error) => {
				log.logWarn("job.reconcile.failed", "Background job reconcile failed", {
					reason: errorMessage(error),
					fields: { jobId: record.id },
				});
			});
			if (record.status === "running") this.observer.ready(record.id);
			else this.observer.remove(record.id);
		}

		await this.collectGarbage();
		this.scheduleGarbageCollection();
		this.ensureSweeper();
		return records.length;
	}

	/** Read the full tail of a finished or running job without advancing `modelCursor`. */
	async readOutput(id: string, signal?: AbortSignal): Promise<{ spillFile: string; text: string } | undefined> {
		const record = this.jobs.get(id);
		if (!record) return undefined;
		return readSpillTail(this.fileStore, record.spillFile, JOB_OUTPUT_READ_MAX_BYTES, signal);
	}
}
