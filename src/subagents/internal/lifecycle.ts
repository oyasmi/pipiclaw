/**
 * Per-manager coordinator for live internal sub-agent input, steer application tracking, and
 * teardown-to-settlement completion signaling.
 *
 * Closing input and exposing the settlement signal occur in the same per-run serial critical
 * section (`runManager.runLocked`), while callers always await settlement *outside* that lock so
 * they can never deadlock against `settle()`.
 */
import type { AgentMessage } from "@earendil-works/pi-agent-core";

export interface SubmittedInternalSteer {
	readonly message: AgentMessage;
	readonly text: string;
	applied: boolean;
}

export type SubmitSteerDecision =
	| { kind: "queued"; submitted: SubmittedInternalSteer }
	| { kind: "closing"; settled: Promise<void> }
	| { kind: "none" };

interface LiveInternalEntry {
	phase: "accepting" | "closing";
	steerFn: (message: AgentMessage) => void;
	isLoopActive: () => boolean;
	steers: SubmittedInternalSteer[];
	settledPromise: Promise<void>;
	resolveSettled: () => void;
}

export class InternalRunCoordinator {
	private readonly entries = new Map<string, LiveInternalEntry>();

	register(runId: string, steerFn: (message: AgentMessage) => void, isLoopActive: () => boolean): void {
		let resolveSettled!: () => void;
		const settledPromise = new Promise<void>((resolve) => {
			resolveSettled = resolve;
		});
		this.entries.set(runId, {
			phase: "accepting",
			steerFn,
			isLoopActive,
			steers: [],
			settledPromise,
			resolveSettled,
		});
	}

	/** Mark a submitted steer message as actually applied by the worker loop. */
	markSteerApplied(runId: string, message: unknown): void {
		const entry = this.entries.get(runId);
		if (!entry) return;
		for (const steer of entry.steers) {
			if (steer.message === message) {
				steer.applied = true;
			}
		}
	}

	/**
	 * Called inside `runManager.runLocked(runId)`. Enqueues guidance only while the worker loop is
	 * still active and accepting input; otherwise returns the completion signal so the caller can
	 * release the lock, wait for settlement, and seamlessly transition to cold resume.
	 */
	trySubmitSteer(runId: string, text: string): SubmitSteerDecision {
		const entry = this.entries.get(runId);
		if (!entry) return { kind: "none" };
		if (entry.phase === "closing" || !entry.isLoopActive()) {
			entry.phase = "closing";
			return { kind: "closing", settled: entry.settledPromise };
		}
		const message: AgentMessage = {
			role: "user",
			content: [{ type: "text", text }],
			timestamp: Date.now(),
		};
		const submitted: SubmittedInternalSteer = { message, text, applied: false };
		entry.steers.push(submitted);
		entry.steerFn(message);
		return { kind: "queued", submitted };
	}

	/**
	 * Immediately close input on abort/budget exhaustion so late follow_up calls wait for settlement
	 * instead of queuing onto a dying loop.
	 */
	markClosing(runId: string): void {
		const entry = this.entries.get(runId);
		if (entry) entry.phase = "closing";
	}

	/**
	 * Atomically close input inside `runManager.runLocked(runId)` once the worker loop has exited.
	 * If a steer was submitted right before exit and the worker can continue in-place to consume it,
	 * keeps input open and returns `{ closed: false }` so the run loop processes it instead of losing it.
	 */
	tryBeginClosing(
		runId: string,
		options: { canContinue: boolean; workerMessages: readonly AgentMessage[]; hasQueuedOnWorker: () => boolean },
	): { closed: boolean; unappliedSteers: SubmittedInternalSteer[] } {
		const entry = this.entries.get(runId);
		if (!entry) return { closed: true, unappliedSteers: [] };
		for (const steer of entry.steers) {
			if (!steer.applied && options.workerMessages.includes(steer.message)) {
				steer.applied = true;
			}
		}
		const unapplied = entry.steers.filter((s) => !s.applied);
		if (entry.phase === "accepting" && unapplied.length > 0 && options.canContinue && options.hasQueuedOnWorker()) {
			return { closed: false, unappliedSteers: unapplied };
		}
		entry.phase = "closing";
		return { closed: true, unappliedSteers: unapplied };
	}

	/** Signal any waiters that settlement finished (or failed/aborted) and clear live handles. */
	notifySettled(runId: string): void {
		const entry = this.entries.get(runId);
		if (!entry) return;
		this.entries.delete(runId);
		entry.resolveSettled();
	}

	/** Wake all pending settlement waiters on manager shutdown so no follow_up call hangs. */
	stopAll(): void {
		for (const entry of this.entries.values()) {
			entry.phase = "closing";
			entry.resolveSettled();
		}
		this.entries.clear();
	}
}
