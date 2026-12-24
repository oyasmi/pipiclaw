/**
 * The synchronous wait window of a delegation call: one shared per-turn deadline, parallel-batch
 * instant detach (>= 2 concurrent delegations on the same turn return immediately with 0ms wait),
 * and a watcher for the turn's abort signal.
 */

const turnGraceDeadlines = new WeakMap<AbortSignal, number>();

interface TurnBatchState {
	count: number;
	parallel: boolean;
	waiters: Set<() => void>;
}

const turnBatches = new WeakMap<AbortSignal, TurnBatchState>();

export function graceDeadlineFor(signal: AbortSignal | undefined, graceMs: number, now: number): number {
	if (!signal) return now + graceMs;
	let deadline = turnGraceDeadlines.get(signal);
	if (deadline === undefined) {
		deadline = now + graceMs;
		turnGraceDeadlines.set(signal, deadline);
	}
	return deadline;
}

/**
 * Track concurrent delegations issued in the same turn (sharing `signal`). When a second
 * delegation joins the same turn batch, `parallel` flips true and every waiting call in the batch
 * is notified immediately so parallel fan-out detaches in 0ms instead of stalling on the grace window.
 */
export function joinTurnDelegationBatch(signal: AbortSignal | undefined): {
	isParallel: () => boolean;
	onParallel: Promise<"parallel">;
	dispose(): void;
} {
	if (!signal) {
		return {
			isParallel: () => false,
			onParallel: new Promise<"parallel">(() => {}),
			dispose: () => {},
		};
	}
	let batch = turnBatches.get(signal);
	if (!batch) {
		batch = { count: 0, parallel: false, waiters: new Set() };
		turnBatches.set(signal, batch);
	}
	batch.count++;
	if (batch.count >= 2 && !batch.parallel) {
		batch.parallel = true;
		for (const wake of [...batch.waiters]) wake();
		batch.waiters.clear();
	}

	let dispose = () => {};
	const onParallel = new Promise<"parallel">((resolve) => {
		if (batch!.parallel) {
			resolve("parallel");
			return;
		}
		const wake = () => resolve("parallel");
		batch!.waiters.add(wake);
		dispose = () => batch!.waiters.delete(wake);
	});
	return {
		isParallel: () => batch!.parallel,
		onParallel,
		dispose,
	};
}

/** Resolves once `signal` aborts (never rejects; pending forever without one). */
export function watchAbort(signal: AbortSignal | undefined): { aborted: Promise<"aborted">; dispose(): void } {
	let dispose = () => {};
	const aborted = new Promise<"aborted">((resolve) => {
		if (!signal) return;
		if (signal.aborted) {
			resolve("aborted");
			return;
		}
		const onAbort = () => resolve("aborted");
		signal.addEventListener("abort", onAbort, { once: true });
		dispose = () => signal.removeEventListener("abort", onAbort);
	});
	return { aborted, dispose };
}

/**
 * Longest a single solo chat delegation waits before returning a "still running" placeholder.
 * Parallel batches (>= 2 delegations in one turn) skip this wait entirely (0ms).
 */
export const CHAT_SYNC_GRACE_MS = 2_000;

/**
 * Effective sync grace window. A test-only env override (`PIPICLAW_TEST_SUBAGENT_SYNC_GRACE_MS`)
 * lets deterministic e2e suites exercise detached settlement without waiting.
 */
export function resolveSyncGraceMs(override?: number): number {
	if (override !== undefined) return override;
	const env = Number(process.env.PIPICLAW_TEST_SUBAGENT_SYNC_GRACE_MS);
	return Number.isFinite(env) && env > 0 ? env : CHAT_SYNC_GRACE_MS;
}
