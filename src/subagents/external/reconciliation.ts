import { stat } from "node:fs/promises";
import { join } from "node:path";
import * as log from "../../log.js";
import {
	isProcessAlive,
	isProcessGroupAlive,
	isProcessZombie,
	processGroupQuiescent,
	readProcessStartTicks,
	readProcessStartTime,
	reapProcessGroup,
	sameProcessStartTime,
} from "../../shared/host-process.js";
import type { RunRecord, SettleInput } from "../run-record.js";
import { finalizeExternalRun } from "./settlement.js";

type Settle = (runId: string, input: SettleInput, options: { announce: boolean }) => Promise<void>;

export async function processIdentity(record: RunRecord): Promise<"same" | "different" | "unknown"> {
	if (!record.pid) return "unknown";
	if (record.pidStartTicks) {
		const currentTicks = await readProcessStartTicks(record.pid);
		if (currentTicks !== undefined) {
			return currentTicks === record.pidStartTicks ? "same" : "different";
		}
	}
	if (!record.pidStartedAt) return "unknown";
	const current = await readProcessStartTime(record.pid);
	return !current ? "unknown" : sameProcessStartTime(record.pidStartedAt, current) ? "same" : "different";
}

export async function reconcileExternalRun(record: RunRecord, settle: Settle, active: () => boolean): Promise<void> {
	if (!record.pid) {
		await settle(
			record.runId,
			{
				status: "lost",
				failureReason: "No pid was ever recorded for this run; it cannot be proven to have started.",
				usage: record.usage,
				usageKnown: record.usageKnown,
				costKnown: record.costKnown,
				turns: record.turns ?? 0,
				toolCalls: record.toolCalls ?? 0,
				durationMs: Date.now() - record.startedAt,
				durationEstimated: true,
				outputText: "",
			},
			{ announce: true },
		);
		return;
	}
	const leaderAlive = isProcessAlive(record.pid) && !(await isProcessZombie(record.pid));
	if (leaderAlive && (await processIdentity(record)) !== "different") {
		return; // Still genuinely running; nothing to reconcile yet.
	}
	if (!active()) return;
	log.logInfoEvent("subagent.process.observed", "External process completion observed", {
		fields: { runId: record.runId, taskId: record.taskId, observer: "adopted", deskDir: record.deskDir },
	});
	// A dead or zombie leader can leave writing descendants. Reap its group before releasing the lease.
	// A reused leader is never signalled, including via its (possibly reused) group id.
	if (!leaderAlive) {
		await reapProcessGroup(record.pid);
		if (!(await processGroupQuiescent(record.pid))) {
			log.logWarn("subagent.recovery.group_unconfirmed", "Adopted process cleanup failed", {
				fields: { runId: record.runId, pid: record.pid },
				reason: "Process group quiescence could not be confirmed",
			});
			return;
		}
	} else if (isProcessGroupAlive(record.pid)) {
		log.logWarn("subagent.recovery.group_unconfirmed", "Adopted process cleanup failed", {
			fields: { runId: record.runId, pid: record.pid },
			reason: "PID was reused and process group ownership cannot be confirmed",
		});
		return;
	}
	if (!active()) return;

	if (!record.harness) {
		// Defensive only: external runs always get a harness at register() time.
		await settle(
			record.runId,
			{
				status: "failed",
				failureReason: "Run has no recorded harness; cannot judge it.",
				usage: record.usage,
				usageKnown: record.usageKnown,
				costKnown: record.costKnown,
				turns: record.turns ?? 0,
				toolCalls: record.toolCalls ?? 0,
				durationMs: Date.now() - record.startedAt,
				durationEstimated: true,
				outputText: "",
			},
			{ announce: true },
		);
		return;
	}

	// Duration can only be estimated post-restart: the artifact file's own mtime is the closest
	// proxy for "when the process last wrote something"; wall clock from the last known
	// process start is the fallback when the file is missing (e.g. already GC'd).
	const processStartedAt = record.processStartedAt ?? record.startedAt;
	let durationMs = Date.now() - processStartedAt;
	try {
		const eventsStat = await stat(join(record.artifactDir, "events.jsonl"));
		durationMs = eventsStat.mtimeMs - processStartedAt;
	} catch {
		// No events file (or already GC'd) — fall back to the wall-clock estimate above.
	}

	const maxWallTimeSec =
		record.maxWallTimeSec ??
		(record.deadlineAt ? Math.round((record.deadlineAt - record.startedAt) / 1000) : undefined);

	if (!active()) return;
	log.logEvent("debug", "subagent.finalizer.started", "External run finalizer started", {
		fields: { runId: record.runId, taskId: record.taskId, observer: "adopted", deskDir: record.deskDir },
	});
	await finalizeExternalRun(
		{
			harnessId: record.harness,
			purpose: record.purpose,
			workingDirectory: record.workingDirectory,
			artifactDir: record.artifactDir,
			exitCode: undefined,
			durationMs: Math.max(0, durationMs),
			durationEstimated: true,
			terminationReason: record.terminationReason,
			maxWallTimeSec,
			mutates: record.mutates,
			workspaceBaseline: record.workspaceBaseline,
			workspaceBaseHead: record.workspaceBaseHead,
			expectedResumeSessionId: record.expectedResumeSessionId,
			resumable: record.resumable,
		},
		(settleInput, options) => (active() ? settle(record.runId, settleInput, options) : Promise.resolve()),
		{ announce: record.terminationReason !== "cancelled" },
	);
}

/** Scheduling only: the manager remains the owner of reconciliation and settlement. */
export class AdoptedRunObserver {
	private readonly entries = new Map<string, { due: number; checking: boolean }>();
	private timer?: ReturnType<typeof setTimeout>;
	private stopped = false;

	constructor(
		private readonly current: (id: string) => { status: string; deadlineAt?: number } | undefined,
		private readonly check: (id: string) => Promise<void>,
		private readonly failed: (id: string, error: unknown) => void,
		private readonly intervalMs = 10_000,
	) {}

	add(id: string): void {
		if (this.stopped || this.entries.has(id)) return;
		this.entries.set(id, { due: this.next(id), checking: false });
		this.schedule();
	}

	remove(id: string): void {
		this.entries.delete(id);
		this.schedule();
	}

	stop(): void {
		this.stopped = true;
		clearTimeout(this.timer);
		this.timer = undefined;
		this.entries.clear();
	}

	private next(id: string): number {
		const now = Date.now();
		const deadline = this.current(id)?.deadlineAt;
		// An expired deadline is checked each cycle, without a busy loop on unknown identity.
		return deadline && deadline > now ? Math.min(now + this.intervalMs, deadline) : now + this.intervalMs;
	}

	private schedule(): void {
		clearTimeout(this.timer);
		this.timer = undefined;
		if (this.stopped) return;
		const pending = this.entries
			.values()
			.filter((entry) => !entry.checking)
			.toArray();
		if (!pending.length) return;
		this.timer = setTimeout(
			() => this.tick(),
			Math.max(0, Math.min(...pending.map((entry) => entry.due)) - Date.now()),
		);
		this.timer.unref?.();
	}

	private tick(): void {
		if (this.stopped) return;
		for (const [id, entry] of this.entries) {
			if (entry.checking || entry.due > Date.now()) continue;
			if (this.current(id)?.status !== "running") {
				this.entries.delete(id);
				continue;
			}
			entry.checking = true;
			void this.check(id)
				.catch((error) => this.failed(id, error))
				.finally(() => {
					if (this.stopped || this.entries.get(id) !== entry) return;
					if (this.current(id)?.status !== "running") this.entries.delete(id);
					else {
						entry.checking = false;
						entry.due = this.next(id);
					}
					this.schedule();
				});
		}
		this.schedule();
	}
}
