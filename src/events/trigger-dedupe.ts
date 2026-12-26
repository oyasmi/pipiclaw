/**
 * Persistent per-desk deduplication and cooldown store for inbound triggers.
 *
 * Stored under `<stateDir>/events/trigger-dedupe/<desk>.json` with atomic writes and per-desk
 * serialization so webhook retries remain idempotent across daemon restarts without introducing a
 * second persistent work queue.
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import * as log from "../log.js";
import { writeFileAtomically } from "../shared/atomic-file.js";
import { createSerialQueue } from "../shared/serial-queue.js";
import { errorMessage } from "../shared/text-utils.js";
import { isPlainObject } from "../shared/type-guards.js";

const MAX_DEDUPE_ENTRIES = 1_000;

interface TriggerDedupeFile {
	version: 1;
	/** `${triggerName}:${deliveryKey}` -> expiration timestamp in ms. */
	deliveries: Record<string, number>;
	/** `${triggerName}` -> last accepted fire timestamp in ms (for cooldown enforcement). */
	lastFiredAt: Record<string, number>;
}

function emptyState(): TriggerDedupeFile {
	return { version: 1, deliveries: {}, lastFiredAt: {} };
}

function parseState(raw: string): TriggerDedupeFile {
	try {
		const parsed = JSON.parse(raw);
		if (!isPlainObject(parsed) || parsed.version !== 1) return emptyState();
		const deliveries: Record<string, number> = {};
		if (isPlainObject(parsed.deliveries)) {
			for (const [k, v] of Object.entries(parsed.deliveries)) {
				if (typeof v === "number" && Number.isFinite(v)) deliveries[k] = v;
			}
		}
		const lastFiredAt: Record<string, number> = {};
		if (isPlainObject(parsed.lastFiredAt)) {
			for (const [k, v] of Object.entries(parsed.lastFiredAt)) {
				if (typeof v === "number" && Number.isFinite(v)) lastFiredAt[k] = v;
			}
		}
		return { version: 1, deliveries, lastFiredAt };
	} catch (error) {
		if (raw.trim().length > 0) {
			log.logWarn("events.trigger_dedupe.corrupt", "Trigger dedupe store parse failed", {
				reason: errorMessage(error),
			});
		}
		return emptyState();
	}
}

function pruneState(state: TriggerDedupeFile, now: number): TriggerDedupeFile {
	const activeDeliveries: Array<[string, number]> = [];
	for (const [k, expiresAt] of Object.entries(state.deliveries)) {
		if (expiresAt > now) activeDeliveries.push([k, expiresAt]);
	}
	if (activeDeliveries.length > MAX_DEDUPE_ENTRIES) {
		activeDeliveries.sort((a, b) => a[1] - b[1]);
		activeDeliveries.splice(0, activeDeliveries.length - MAX_DEDUPE_ENTRIES);
	}
	const deliveries: Record<string, number> = Object.fromEntries(activeDeliveries);

	// Keep cooldown timestamps up to 24h (max allowed cooldownSec).
	const cooldownCutoff = now - 86_400 * 1_000;
	const lastFiredAt: Record<string, number> = {};
	for (const [k, ts] of Object.entries(state.lastFiredAt)) {
		if (ts >= cooldownCutoff) lastFiredAt[k] = ts;
	}
	return { version: 1, deliveries, lastFiredAt };
}

export class TriggerDedupeStore {
	private readonly queue = createSerialQueue<string>();
	private readonly cache = new Map<string, TriggerDedupeFile>();

	constructor(private readonly stateDir: string) {}

	private filePath(desk: string): string {
		return join(this.stateDir, "events", "trigger-dedupe", `${desk}.json`);
	}

	private async loadUnlocked(desk: string, now: number): Promise<TriggerDedupeFile> {
		let state = this.cache.get(desk);
		if (!state) {
			try {
				const raw = await readFile(this.filePath(desk), "utf-8");
				state = parseState(raw);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
					log.logWarn("events.trigger_dedupe.read_failed", "Trigger dedupe store read failed", {
						reason: errorMessage(error),
						fields: { desk },
					});
				}
				state = emptyState();
			}
		}
		const pruned = pruneState(state, now);
		this.cache.set(desk, pruned);
		return pruned;
	}

	async check(
		desk: string,
		triggerName: string,
		deliveryKey: string,
		cooldownSec: number,
		now = Date.now(),
	): Promise<{ duplicate: boolean; cooldownRemainingSec: number }> {
		return this.queue.run(desk, async () => {
			const state = await this.loadUnlocked(desk, now);
			const key = `${triggerName}:${deliveryKey}`;
			if ((state.deliveries[key] ?? 0) > now) {
				return { duplicate: true, cooldownRemainingSec: 0 };
			}
			if (cooldownSec > 0) {
				const last = state.lastFiredAt[triggerName];
				if (last !== undefined) {
					const remainingMs = last + cooldownSec * 1_000 - now;
					if (remainingMs > 0) {
						return { duplicate: false, cooldownRemainingSec: Math.ceil(remainingMs / 1_000) };
					}
				}
			}
			return { duplicate: false, cooldownRemainingSec: 0 };
		});
	}

	async commit(
		desk: string,
		triggerName: string,
		deliveryKey: string,
		windowSec: number,
		markFired: boolean,
		now = Date.now(),
	): Promise<void> {
		await this.queue.run(desk, async () => {
			const state = await this.loadUnlocked(desk, now);
			const next: TriggerDedupeFile = {
				version: 1,
				deliveries: { ...state.deliveries, [`${triggerName}:${deliveryKey}`]: now + windowSec * 1_000 },
				lastFiredAt: markFired ? { ...state.lastFiredAt, [triggerName]: now } : { ...state.lastFiredAt },
			};
			const pruned = pruneState(next, now);
			await writeFileAtomically(this.filePath(desk), `${JSON.stringify(pruned)}\n`);
			this.cache.set(desk, pruned);
		});
	}
}
