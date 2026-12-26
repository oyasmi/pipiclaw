/**
 * The durable outbox for synthetic events (job and delegation completions, task wakes, scheduled events):
 * records are written to disk before they enter the in-memory channel queue, leased, retried and
 * redelivered after a crash — at-least-once.
 */
import { readdir, readFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import type { ChannelEventSink, DispatchOutcome, WakeEvent } from "../channel/channel-event.js";
import type { DispatchClaimResult, DispatchPickupPort } from "../channel/dispatch-port.js";
import * as log from "../log.js";
import { writeFileAtomically } from "../shared/atomic-file.js";
import { createSerialQueue } from "../shared/serial-queue.js";
import { errorMessage } from "../shared/text-utils.js";
import {
	CorruptDispatchError,
	type DurableDispatchRecord,
	decodeDispatchId,
	dispatchId,
	encodeDispatchId,
	isOrchestrationDispatchId,
	parseRecord,
	recordPath,
	renderDispatchExhaustedNotice,
	withRedeliveryNotice,
} from "./durable-dispatch-record.js";

export { type DurableDispatchRecord, renderDispatchExhaustedNotice };

export interface DurableDispatchOptions {
	stateDir: string;
	bot: ChannelEventSink;
	/**
	 * Whether the channel's transport is ready to accept delivery right now (hosted and started).
	 * A record for an unstarted or disabled transport stays persisted on disk without burning a
	 * delivery attempt until the transport comes ready.
	 */
	isReachable?: (channelId: string) => boolean;
	leaseMs?: number;
	intervalMs?: number;
	/** Retention window for `exhausted` dead-letter records before `drainOnce` unlinks them (default 7 days). */
	exhaustedRetentionMs?: number;
	/** Called once, at most, when a dispatch id hits `MAX_DELIVERIES` without ever completing. */
	onExhausted?: (record: DurableDispatchRecord) => void | Promise<void>;
	/** Optional mid-turn wake injector: return true to hold the pending record for in-turn steering instead of queuing a new turn. */
	tryInject?: (event: WakeEvent) => boolean;
	/** Called once a dispatch id is atomically claimed (e.g. by tool pickup) so buffered mid-turn wakes drop it. */
	onClaimed?: (channelId: string, dispatchId: string) => void;
	/** Called when `cancelChannel` drops channel state (e.g. `/stop`) so buffered mid-turn wakes can be cleared. */
	onCancelChannel?: (channelId: string) => void;
	/** Called when the dispatch service stops so any pending injector timers are released. */
	onStop?: () => void;
}

const DEFAULT_LEASE_MS = 15 * 60_000;
const DEFAULT_INTERVAL_MS = 30_000;
const DEFAULT_EXHAUSTED_RETENTION_MS = 7 * 24 * 60 * 60_000;
/** Total delivery attempts before a dispatch id is given up on as a poison pill rather than retried forever. */
const MAX_DELIVERIES = 8;
const MIN_RETRY_BACKOFF_MS = 30_000;
const MAX_RETRY_BACKOFF_MS = 10 * 60_000;

/**
 * File-backed outbox for synthetic work providing at-least-once delivery across crashes and
 * atomic single-owner claiming across independent turns, coalescing, mid-turn injection, and inline
 * tool pickup.
 */
export class DurableDispatchService implements DispatchPickupPort {
	private stopped = false;
	private readonly capacityRejected = new Map<string, Set<string>>();
	private readonly capacityDrains = new Map<string, { dirty: boolean }>();
	private readonly queue = createSerialQueue<string>();
	private readonly pendingWrites = new Set<Promise<unknown>>();
	private readonly leaseMs: number;
	private readonly exhaustedRetentionMs: number;
	private timer: ReturnType<typeof setInterval> | null = null;
	/** Dispatch ids actively owned by a turn or tool pickup in this process (lease renewed on drain). */
	private readonly running = new Set<string>();
	/** Per-claim opaque token guarding turn/injection settlement against retired callers. */
	private readonly runningTokens = new Map<string, symbol>();
	/** Per-claim opaque token guarding tool-pickup completion/release against retired callers. */
	private readonly pickupTokens = new Map<string, symbol>();
	/**
	 * Queued dispatch ids claimed by `absorbPending` or `claimForToolPickup` while their stale
	 * closure is still waiting in `ChannelQueue`; `markStarted` checks and consumes this inside the
	 * per-id serial lock so the stale closure is skipped cleanly.
	 */
	private readonly absorbed = new Map<string, string>();
	/** Bumped by `discardQueuedClaims`; lets concurrent claimers see that `/stop` dropped queued closures. */
	private readonly discardEpoch = new Map<string, number>();
	/** Guards one-shot startup lease recovery so it runs only once at daemon boot. */
	private startupRecovered = false;

	constructor(private readonly options: DurableDispatchOptions) {
		this.leaseMs = options.leaseMs ?? DEFAULT_LEASE_MS;
		this.exhaustedRetentionMs = options.exhaustedRetentionMs ?? DEFAULT_EXHAUSTED_RETENTION_MS;
	}

	private run<T>(id: string, work: () => Promise<T>): Promise<T> {
		const pending = this.queue.run(id, work);
		this.pendingWrites.add(pending);
		void pending.finally(() => this.pendingWrites.delete(pending)).catch(() => undefined);
		return pending;
	}

	/**
	 * Explicit one-shot boot recovery called ONLY after the runtime acquires its exclusive daemon
	 * lock and BEFORE producers (`jobs.restore()`, `runs.restore()`) or transports start.
	 *
	 * Resets stale `queued`/`running` orchestration records (`job:*:done`, `subagent:*:done`,
	 * `subagent:*:update:*`) left behind by a crashed prior process back to `pending` without
	 * waiting out their 15-minute live lease, while preserving original id, payload, timestamps,
	 * and `deliveries` count (so redeliveries still carry `[REDELIVERY:N]` and respect `MAX_DELIVERIES`).
	 */
	async recoverStaleOrchestrationDispatches(): Promise<number> {
		if (this.startupRecovered || this.stopped) return 0;
		this.startupRecovered = true;
		let filenames: string[];
		try {
			filenames = (await readdir(this.options.stateDir)).filter((name) => name.endsWith(".json")).sort();
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0;
			throw error;
		}
		let recovered = 0;
		for (const filename of filenames) {
			if (this.stopped) break;
			const id = this.idFromFilename(filename);
			if (id === undefined || !isOrchestrationDispatchId(id)) continue;
			try {
				await this.run(id, async () => {
					if (this.running.has(id)) return;
					const record = await this.read(id);
					if (!record || (record.status !== "queued" && record.status !== "running")) return;
					record.status = "pending";
					record.leaseExpiresAt = undefined;
					await this.write(record);
					recovered++;
				});
			} catch (error) {
				this.reportRecordFault(id, error);
			}
		}
		if (recovered > 0) {
			log.logInfoEvent(
				"dispatch.startup.recovered",
				"Recovered stale orchestration dispatches from previous process",
				{ fields: { count: recovered } },
			);
		}
		return recovered;
	}

	/** Wait for started disk writes to finish before releasing the daemon lock on shutdown. */
	async flush(): Promise<void> {
		await Promise.allSettled([...this.pendingWrites]);
	}

	start(): void {
		if (this.timer) return;
		this.stopped = false;
		this.drainSafely();
		this.timer = setInterval(() => this.drainSafely(), this.options.intervalMs ?? DEFAULT_INTERVAL_MS);
		this.timer.unref?.();
	}

	private drainSafely(): void {
		this.drainOnce().catch((error) => {
			log.logWarn("dispatch.drain.failed", "Durable dispatch drain failed", { reason: errorMessage(error) });
		});
	}

	stop(): void {
		this.stopped = true;
		this.options.onStop?.();
		if (!this.timer) return;
		clearInterval(this.timer);
		this.timer = null;
	}

	/** Capacity is only a scheduling hint; every retry still reads disk under the per-id lock. */
	notifyCapacity(channelId: string): void {
		if (this.stopped || !this.capacityRejected.get(channelId)?.size) return;
		const current = this.capacityDrains.get(channelId);
		if (current) {
			current.dirty = true;
			return;
		}
		const drain = { dirty: true };
		this.capacityDrains.set(channelId, drain);
		setImmediate(() => {
			void (async () => {
				do {
					drain.dirty = false;
					for (const id of [...(this.capacityRejected.get(channelId) ?? [])]) {
						if (this.stopped) return;
						try {
							await this.drainRecord(id, Date.now());
						} catch (error) {
							this.reportRecordFault(id, error);
						}
					}
				} while (drain.dirty && !this.stopped);
			})()
				.catch((error) =>
					log.logWarn("dispatch.capacity.failed", "Capacity retry failed", {
						channelId,
						reason: errorMessage(error),
					}),
				)
				.finally(() => this.capacityDrains.delete(channelId));
		});
	}

	private trackRejected(channelId: string, id: string): void {
		let ids = this.capacityRejected.get(channelId);
		if (!ids) {
			ids = new Set();
			this.capacityRejected.set(channelId, ids);
		}
		ids.add(id);
	}

	private untrack(id: string): void {
		for (const [channel, ids] of this.capacityRejected) {
			ids.delete(id);
			if (!ids.size) this.capacityRejected.delete(channel);
		}
	}

	async dispatch(event: WakeEvent): Promise<DispatchOutcome> {
		if (this.stopped) return "not_accepted";
		if (!event.desk) {
			log.logWarn("dispatch.event.missing_desk", "Dispatch refused: synthetic event carries no desk", {
				channelId: event.channelId,
				fields: { dispatchId: event.dispatchId, producer: event.producer },
			});
			return "not_accepted";
		}
		const id = event.dispatchId ?? dispatchId(event);
		await this.run(id, async () => {
			const existing = await this.read(id);
			if (existing) return;
			const record: DurableDispatchRecord = {
				version: 1,
				id,
				createdAt: new Date().toISOString(),
				status: "pending",
				event: { ...event, dispatchId: id },
				deliveries: 0,
			};
			await this.write(record);
		});
		await this.drainRecord(id, Date.now());
		const after = await this.read(id);
		if (!after) return "delivered";
		if (after.status === "pending") return "queued";
		if (after.status === "exhausted") return "exhausted";
		return "delivered";
	}

	/** Reset any in-flight records for a channel so a stop/abort can redeliver on the next tick. */
	async cancelChannel(channelId: string): Promise<number> {
		this.options.onCancelChannel?.(channelId);
		let filenames: string[];
		try {
			filenames = (await readdir(this.options.stateDir)).filter((name) => name.endsWith(".json"));
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0;
			throw error;
		}
		let canceled = 0;
		for (const filename of filenames) {
			if (this.stopped) break;
			const id = this.idFromFilename(filename);
			if (id === undefined) continue;
			try {
				await this.run(id, async () => {
					const record = await this.read(id);
					if (!record || record.event.channelId !== channelId) return;
					if (record.status !== "queued" && record.status !== "running") return;
					this.running.delete(id);
					this.runningTokens.delete(id);
					this.pickupTokens.delete(id);
					this.absorbed.delete(id);
					record.leaseExpiresAt = undefined;
					await this.write(record);
					canceled++;
				});
			} catch (error) {
				this.reportRecordFault(id, error);
			}
		}
		return canceled;
	}

	/** Opaque `/stop` counter sampled synchronously at admission/claim entry. */
	stopEpoch(channelId: string): number {
		return this.discardEpoch.get(channelId) ?? 0;
	}

	/** Called synchronously when `/stop` clears `ChannelQueue` so stale absorbed marks are cleared immediately. */
	discardQueuedClaims(channelId: string): void {
		this.discardEpoch.set(channelId, (this.discardEpoch.get(channelId) ?? 0) + 1);
		for (const [id, owner] of this.absorbed) if (owner === channelId) this.absorbed.delete(id);
	}

	/**
	 * Claim a queued dispatch for the turn about to run it. Checks stale-delivery marks and live
	 * ownership inside the per-id serial lock so closures that queued behind an active claim cannot
	 * double-start the same wake.
	 */
	/** Read the current in-process ownership token for a `running` dispatch claim. */
	claimTokenOf(id: string | undefined): symbol | undefined {
		return id ? this.runningTokens.get(id) : undefined;
	}

	/** Schedule a best-effort drain for an unclaimed pending dispatch without altering `deliveries`. */
	drainNow(id: string): void {
		if (this.stopped) return;
		setImmediate(() => {
			if (this.stopped) return;
			void this.drainRecord(id, Date.now()).catch((error) => this.reportRecordFault(id, error));
		});
	}

	async markStarted(id: string | undefined): Promise<boolean> {
		if (!id) return true;
		return this.run(id, async () => {
			if (this.absorbed.delete(id)) return false;
			if (this.running.has(id)) return false;
			const record = await this.read(id);
			if (!record || record.status !== "queued") return false;
			record.status = "running";
			record.leaseExpiresAt = new Date(Date.now() + this.leaseMs).toISOString();
			await this.write(record);
			this.running.add(id);
			this.runningTokens.set(id, Symbol(id));
			return true;
		});
	}

	/**
	 * Fold other not-yet-started dispatches of `channelId` that match `accept` into the turn
	 * starting `primaryId`, oldest first, up to `limit`.
	 */
	async absorbPending(
		channelId: string,
		primaryId: string,
		accept: (event: WakeEvent) => boolean,
		limit: number,
		epoch = this.stopEpoch(channelId),
	): Promise<WakeEvent[]> {
		if (limit <= 0) return [];
		let filenames: string[];
		try {
			filenames = (await readdir(this.options.stateDir)).filter((name) => name.endsWith(".json"));
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
			throw error;
		}
		const candidates: Array<{ id: string; createdAt: string }> = [];
		for (const filename of filenames) {
			const id = this.idFromFilename(filename);
			if (id === undefined) continue;
			if (id === primaryId || this.running.has(id)) continue;
			try {
				const record = await this.read(id);
				if (record && this.isAbsorbable(record, channelId, accept))
					candidates.push({ id, createdAt: record.createdAt });
			} catch (error) {
				this.reportRecordFault(id, error);
			}
		}
		candidates.sort((a, b) => a.createdAt.localeCompare(b.createdAt));

		const events: WakeEvent[] = [];
		for (const { id } of candidates.slice(0, limit)) {
			try {
				await this.run(id, async () => {
					const record = await this.read(id);
					if (!record || this.running.has(id) || !this.isAbsorbable(record, channelId, accept)) return;
					const wasQueued = record.status === "queued";
					if (!wasQueued) record.deliveries++;
					record.status = "running";
					record.leaseExpiresAt = new Date(Date.now() + this.leaseMs).toISOString();
					record.nextAttemptAt = undefined;
					await this.write(record);
					if (wasQueued && this.stopEpoch(channelId) === epoch) this.absorbed.set(id, channelId);
					this.running.add(id);
					this.runningTokens.set(id, Symbol(id));
					this.untrack(id);
					this.options.onClaimed?.(channelId, id);
					events.push(withRedeliveryNotice({ ...record.event, dispatchId: record.id }, record.deliveries));
				});
			} catch (error) {
				log.logWarn("dispatch.wake.absorb_failed", "Wake coalescing failed", {
					channelId,
					reason: errorMessage(error),
					fields: { dispatchId: id },
				});
				break;
			}
		}
		return events;
	}

	private isAbsorbable(
		record: DurableDispatchRecord,
		channelId: string,
		accept: (event: WakeEvent) => boolean,
	): boolean {
		return (
			record.event.channelId === channelId &&
			(record.status === "pending" || record.status === "queued") &&
			record.deliveries < MAX_DELIVERIES &&
			accept(record.event)
		);
	}

	async markCompleted(id: string | undefined, expectedToken?: symbol): Promise<void> {
		if (!id) return;
		await this.run(id, async () => {
			if (expectedToken !== undefined && this.runningTokens.get(id) !== expectedToken) return;
			this.running.delete(id);
			this.runningTokens.delete(id);
			this.pickupTokens.delete(id);
			this.untrack(id);
			if (!(await this.read(id))) return;
			try {
				await unlink(recordPath(this.options.stateDir, id));
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			}
		});
	}

	/**
	 * Atomically claim a `pending` or `queued` dispatch for inline tool pickup (`job op=output`).
	 * Keeps the record durable on disk in `running` state until `completeToolPickup` confirms that
	 * the tool result entered SDK history and the owning turn finished normally.
	 */
	async claimForToolPickup(id: string, channelId: string): Promise<DispatchClaimResult> {
		const epoch = this.stopEpoch(channelId);
		return this.run(id, async () => {
			if (this.stopped) return { status: "already_claimed" };
			if (this.running.has(id)) return { status: "already_claimed" };
			const record = await this.read(id);
			if (!record) return { status: "not_found" };
			if (record.event.channelId !== channelId) return { status: "already_claimed" };
			if (record.status === "running") return { status: "already_claimed" };
			if (record.status === "exhausted") return { status: "not_found" };
			if (record.status !== "pending" && record.status !== "queued") return { status: "already_claimed" };
			const wasQueued = record.status === "queued";
			if (!wasQueued) record.deliveries++;
			record.status = "running";
			record.leaseExpiresAt = new Date(Date.now() + this.leaseMs).toISOString();
			record.nextAttemptAt = undefined;
			await this.write(record);
			// Publish in-memory ownership only after disk persistence succeeds.
			const token = Symbol(id);
			if (wasQueued && this.stopEpoch(channelId) === epoch) this.absorbed.set(id, channelId);
			this.running.add(id);
			this.pickupTokens.set(id, token);
			this.untrack(id);
			this.options.onClaimed?.(channelId, id);
			return { status: "claimed", event: { ...record.event, dispatchId: record.id }, token };
		});
	}

	async completeToolPickup(id: string, token: symbol): Promise<void> {
		await this.run(id, async () => {
			if (this.pickupTokens.get(id) !== token) return;
			this.pickupTokens.delete(id);
			this.running.delete(id);
			this.untrack(id);
			if (!(await this.read(id))) return;
			try {
				await unlink(recordPath(this.options.stateDir, id));
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			}
		});
	}

	async releaseToolPickup(id: string, mode: "requeue" | "retryable", token: symbol): Promise<void> {
		let shouldDrain = false;
		await this.run(id, async () => {
			if (this.pickupTokens.get(id) !== token) return;
			this.pickupTokens.delete(id);
			this.running.delete(id);
			const record = await this.read(id);
			if (!record) return;
			if (mode === "requeue") {
				if (record.status === "running" || record.status === "queued") {
					record.deliveries = Math.max(0, record.deliveries - 1);
				}
				record.status = "pending";
				record.leaseExpiresAt = undefined;
				record.nextAttemptAt = undefined;
				await this.write(record);
				shouldDrain = true;
			} else {
				const backoffMs = Math.min(
					MIN_RETRY_BACKOFF_MS * 2 ** Math.max(0, record.deliveries - 1),
					MAX_RETRY_BACKOFF_MS,
				);
				record.status = "pending";
				record.leaseExpiresAt = undefined;
				record.nextAttemptAt = new Date(Date.now() + backoffMs).toISOString();
				await this.write(record);
			}
		});
		if (shouldDrain && !this.stopped) {
			setImmediate(() => {
				if (this.stopped) return;
				void this.drainRecord(id, Date.now()).catch((error) => this.reportRecordFault(id, error));
			});
		}
	}

	/**
	 * Atomically claim pending records for mid-turn steering injection. Each claimed record moves
	 * to `running` with a live lease and incremented delivery count so a crash mid-turn still
	 * guarantees at-least-once redelivery.
	 */
	async claimForInjection(ids: readonly string[]): Promise<WakeEvent[]> {
		const claimed: WakeEvent[] = [];
		const now = Date.now();
		for (const id of ids) {
			if (this.stopped) break;
			try {
				await this.run(id, async () => {
					if (this.stopped || this.running.has(id)) return;
					const record = await this.read(id);
					if (!record || record.status !== "pending" || record.deliveries >= MAX_DELIVERIES) return;
					record.status = "running";
					record.deliveries++;
					record.leaseExpiresAt = new Date(now + this.leaseMs).toISOString();
					record.nextAttemptAt = undefined;
					await this.write(record);
					this.running.add(id);
					this.runningTokens.set(id, Symbol(id));
					this.untrack(id);
					claimed.push(withRedeliveryNotice({ ...record.event, dispatchId: record.id }, record.deliveries));
				});
			} catch (error) {
				this.reportRecordFault(id, error);
			}
		}
		return claimed;
	}

	/**
	 * Return an unconsumed mid-turn wake to `pending` with zero retry backoff and schedule an
	 * immediate drain so an idle channel picks it up on the next tick.
	 */
	async requeueImmediate(id: string | undefined, expectedToken?: symbol): Promise<void> {
		if (!id) return;
		let shouldDrain = false;
		await this.run(id, async () => {
			if (expectedToken !== undefined && this.runningTokens.get(id) !== expectedToken) return;
			this.running.delete(id);
			this.runningTokens.delete(id);
			this.pickupTokens.delete(id);
			const record = await this.read(id);
			if (!record) return;
			if (record.status === "running" || record.status === "queued") {
				record.deliveries = Math.max(0, record.deliveries - 1);
			}
			record.status = "pending";
			record.leaseExpiresAt = undefined;
			record.nextAttemptAt = undefined;
			await this.write(record);
			shouldDrain = true;
		});
		if (shouldDrain && !this.stopped) {
			this.drainNow(id);
		}
	}

	async markRetryable(id: string | undefined, expectedToken?: symbol): Promise<void> {
		if (!id) return;
		await this.run(id, async () => {
			if (expectedToken !== undefined && this.runningTokens.get(id) !== expectedToken) return;
			this.running.delete(id);
			this.runningTokens.delete(id);
			this.pickupTokens.delete(id);
			const record = await this.read(id);
			if (!record) return;
			const backoffMs = Math.min(
				MIN_RETRY_BACKOFF_MS * 2 ** Math.max(0, record.deliveries - 1),
				MAX_RETRY_BACKOFF_MS,
			);
			record.status = "pending";
			record.leaseExpiresAt = undefined;
			record.nextAttemptAt = new Date(Date.now() + backoffMs).toISOString();
			await this.write(record);
		});
	}

	async drainOnce(now = Date.now()): Promise<void> {
		let filenames: string[];
		try {
			filenames = (await readdir(this.options.stateDir)).filter((name) => name.endsWith(".json")).sort();
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
			throw error;
		}
		const candidates: Array<{ id: string; createdAtMs: number; filename: string }> = [];
		for (const filename of filenames) {
			if (this.stopped) break;
			const id = this.idFromFilename(filename);
			if (id === undefined) continue;
			try {
				const record = await this.read(id);
				if (record) {
					candidates.push({ id, createdAtMs: Date.parse(record.createdAt), filename });
				} else {
					this.untrack(id);
				}
			} catch (error) {
				this.reportRecordFault(id, error);
			}
		}
		candidates.sort((a, b) => a.createdAtMs - b.createdAtMs || a.filename.localeCompare(b.filename));
		for (const { id } of candidates) {
			if (this.stopped) break;
			try {
				await this.drainRecord(id, now);
			} catch (error) {
				this.reportRecordFault(id, error);
			}
		}
	}

	private async drainRecord(id: string, now: number): Promise<void> {
		if (this.stopped) return;
		await this.run(id, async () => {
			if (this.stopped) return;
			const record = await this.read(id);
			if (this.stopped) return;
			if (!record) {
				this.untrack(id);
				return;
			}
			if (record.status === "exhausted") {
				this.untrack(id);
				const exhaustedSinceMs = Date.parse(record.exhaustedAt ?? record.createdAt);
				if (now - exhaustedSinceMs >= this.exhaustedRetentionMs) {
					try {
						await unlink(recordPath(this.options.stateDir, id));
					} catch (error) {
						if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
					}
				}
				return;
			}
			// Keep live in-process leases fresh past half-life so long turns never redeliver underneath themselves.
			if (record.status === "running" && this.running.has(id)) {
				const currentLeaseMs = record.leaseExpiresAt ? new Date(record.leaseExpiresAt).getTime() : 0;
				if (currentLeaseMs - now < this.leaseMs / 2) {
					record.leaseExpiresAt = new Date(now + this.leaseMs).toISOString();
					await this.write(record);
				}
				return;
			}
			const leaseMs = record.leaseExpiresAt ? new Date(record.leaseExpiresAt).getTime() : undefined;
			if ((record.status === "queued" || record.status === "running") && leaseMs && leaseMs > now) return;
			const nextAttemptMs = record.nextAttemptAt ? new Date(record.nextAttemptAt).getTime() : undefined;
			if (record.status === "pending" && nextAttemptMs && nextAttemptMs > now) return;
			if (this.options.isReachable && !this.options.isReachable(record.event.channelId)) return;
			if (record.status === "pending" && this.options.tryInject?.({ ...record.event, dispatchId: record.id })) {
				return;
			}
			if (record.deliveries >= MAX_DELIVERIES) {
				record.status = "exhausted";
				record.exhaustedAt = new Date(now).toISOString();
				this.untrack(id);
				record.leaseExpiresAt = undefined;
				record.nextAttemptAt = undefined;
				await this.write(record);
				try {
					await this.options.onExhausted?.(record);
				} catch (err) {
					log.logWarn("dispatch.exhausted_handler.failed", "Exhausted-dispatch handler failed", {
						reason: errorMessage(err),
						fields: { dispatchId: id },
					});
				}
				return;
			}
			record.status = "queued";
			record.deliveries++;
			record.leaseExpiresAt = new Date(now + this.leaseMs).toISOString();
			record.nextAttemptAt = undefined;
			await this.write(record);
			const accepted = this.options.bot.enqueueEvent(
				withRedeliveryNotice({ ...record.event, dispatchId: record.id }, record.deliveries),
			);
			if (accepted) {
				this.untrack(id);
				return;
			}
			this.trackRejected(record.event.channelId, id);
			record.status = "pending";
			record.deliveries--;
			record.leaseExpiresAt = undefined;
			await this.write(record);
		});
	}

	private idFromFilename(filename: string): string | undefined {
		const id = decodeDispatchId(filename.slice(0, -".json".length));
		if (`${encodeDispatchId(id)}.json` === filename) return id;
		log.logWarn("dispatch.record.failed", "Dispatch record failed", {
			reason: "Invalid dispatch filename; have the deployer inspect the record.",
			fields: { path: join(this.options.stateDir, filename), classification: "corrupt" },
		});
		return undefined;
	}

	private reportRecordFault(id: string, error: unknown): void {
		log.logWarn("dispatch.record.failed", "Dispatch record failed", {
			reason: errorMessage(error),
			fields: {
				dispatchId: id,
				path: recordPath(this.options.stateDir, id),
				classification: error instanceof CorruptDispatchError ? "corrupt" : "io",
				code: (error as NodeJS.ErrnoException).code,
			},
		});
	}

	private async read(id: string): Promise<DurableDispatchRecord | undefined> {
		let raw: string;
		try {
			raw = await readFile(recordPath(this.options.stateDir, id), "utf-8");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
			throw error;
		}
		return parseRecord(raw, id);
	}

	private async write(record: DurableDispatchRecord): Promise<void> {
		await writeFileAtomically(recordPath(this.options.stateDir, record.id), `${JSON.stringify(record)}\n`);
	}
}
