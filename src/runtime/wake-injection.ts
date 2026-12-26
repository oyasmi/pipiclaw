/**
 * Mid-turn wake injection for busy chat channels.
 *
 * When a chat channel is actively streaming a turn and coalescable wakes (`JOB` / `SUBAGENT`
 * completion or mid-run `SUBAGENT_UPDATE`) arrive, this buffer coalesces concurrent arrivals
 * over a short debounce window (avoiding `pi-agent-core`'s one-at-a-time steering overhead) and
 * injects a single merged steering message into the running turn. If the channel goes idle,
 * starts compacting, or rejects injection, every claimed record falls back to immediate
 * re-enqueue with zero retry backoff.
 */
import type { AgentRunner } from "../agent/types.js";
import type { ChannelEventSink, WakeEvent } from "../channel/channel-event.js";
import * as log from "../log.js";
import { errorMessage } from "../shared/text-utils.js";
import { type DurableDispatchRecord, DurableDispatchService } from "./durable-dispatch.js";
import { isCoalescableWake, MAX_COALESCED_WAKES, mergeCompletionWakes } from "./wake-coalescing.js";

/** Short per-channel debounce window that merges concurrent parallel completions into one steer. */
export const WAKE_INJECT_DEBOUNCE_MS = 80;

export interface WakeInjectorDeps {
	getRunner: (channelId: string) => AgentRunner | undefined;
	isBoundTo: (channelId: string, desk: string) => boolean;
	/** Atomically claim pending durable dispatch records for mid-turn injection. */
	claim: (ids: readonly string[]) => Promise<WakeEvent[]>;
	/** Return uninjected or unconsumed records to pending and schedule an immediate drain. */
	requeue: (id: string, expectedToken?: symbol) => Promise<void>;
	/** Trigger an immediate drain for unclaimed pending records without mutating deliveries. */
	drain?: (id: string) => void | Promise<void>;
	/** Optional lookup for the opaque claim token of a just-claimed injection record. */
	claimTokenOf?: (id: string) => symbol | undefined;
	debounceMs?: number;
}

interface ChannelBuffer {
	desk: string;
	events: Map<string, WakeEvent>;
	timer?: ReturnType<typeof setTimeout>;
}

export class WakeInjector {
	private readonly buffers = new Map<string, ChannelBuffer>();
	private readonly debounceMs: number;
	private stopped = false;

	constructor(private readonly deps: WakeInjectorDeps) {
		this.debounceMs = deps.debounceMs ?? WAKE_INJECT_DEBOUNCE_MS;
	}

	private canInject(channelId: string, desk: string): AgentRunner | undefined {
		if (this.stopped) return undefined;
		const runner = this.deps.getRunner(channelId);
		if (!runner || !runner.injectWake) return undefined;
		if (runner.conversation.desk !== desk || !this.deps.isBoundTo(channelId, desk)) return undefined;
		const status = runner.getTurnStatus();
		if (status.phase !== "streaming" || status.stopRequested || runner.isCompacting()) return undefined;
		return runner;
	}

	/**
	 * Decide whether `event` should be buffered for mid-turn steering instead of entering the
	 * serialized channel queue. Returns `false` when idle or unsafe so normal admission runs at once.
	 */
	tryBuffer(event: WakeEvent): boolean {
		if (this.stopped || !event.dispatchId || !isCoalescableWake(event)) return false;
		const runner = this.canInject(event.channelId, event.desk);
		if (!runner) {
			this.dropBufferedId(event.channelId, event.dispatchId);
			return false;
		}
		let entry = this.buffers.get(event.channelId);
		if (!entry || entry.desk !== event.desk) {
			if (entry?.timer) clearTimeout(entry.timer);
			entry = { desk: event.desk, events: new Map() };
			this.buffers.set(event.channelId, entry);
		}
		if (entry.events.has(event.dispatchId)) return true;
		entry.events.set(event.dispatchId, event);
		if (entry.events.size >= MAX_COALESCED_WAKES) {
			if (entry.timer) clearTimeout(entry.timer);
			entry.timer = undefined;
			void this.flush(event.channelId);
		} else if (!entry.timer) {
			entry.timer = setTimeout(() => {
				void this.flush(event.channelId);
			}, this.debounceMs);
			entry.timer.unref?.();
		}
		return true;
	}

	dropBufferedId(channelId: string, dispatchId: string): void {
		const entry = this.buffers.get(channelId);
		if (!entry) return;
		entry.events.delete(dispatchId);
		if (entry.events.size === 0) {
			if (entry.timer) clearTimeout(entry.timer);
			this.buffers.delete(channelId);
		}
	}

	clearChannel(channelId: string): void {
		const entry = this.buffers.get(channelId);
		if (!entry) return;
		if (entry.timer) clearTimeout(entry.timer);
		this.buffers.delete(channelId);
	}

	stop(): void {
		this.stopped = true;
		for (const entry of this.buffers.values()) {
			if (entry.timer) clearTimeout(entry.timer);
		}
		this.buffers.clear();
	}

	async flush(channelId: string): Promise<void> {
		const entry = this.buffers.get(channelId);
		if (!entry) return;
		if (entry.timer) clearTimeout(entry.timer);
		this.buffers.delete(channelId);
		if (this.stopped || entry.events.size === 0) return;

		const ids = [...entry.events.keys()];
		const runner = this.canInject(channelId, entry.desk);
		if (!runner) {
			if (this.deps.drain) {
				for (const id of ids) await this.deps.drain(id);
			} else {
				await this.requeueAll(channelId, ids);
			}
			return;
		}

		let claimed: WakeEvent[];
		try {
			claimed = await this.deps.claim(ids);
		} catch (error) {
			log.logWarn("dispatch.wake.inject_claim_failed", "Mid-turn wake claim failed", {
				channelId,
				reason: errorMessage(error),
				fields: { count: ids.length },
			});
			return;
		}
		if (claimed.length === 0) return;

		const claimedItems = claimed.flatMap((item) => {
			if (!item.dispatchId) return [];
			const claimToken = this.deps.claimTokenOf?.(item.dispatchId);
			return [
				{
					dispatchId: item.dispatchId,
					...(item.deliveryMeta ? { deliveryMeta: item.deliveryMeta } : {}),
					...(claimToken ? { claimToken } : {}),
				},
			];
		});
		const claimedIds = claimedItems.map((item) => item.dispatchId);
		const merged = mergeCompletionWakes(claimed[0], claimed.slice(1));
		let injected = false;
		try {
			injected = (await runner.injectWake?.(merged.text, claimedItems)) === true;
		} catch (error) {
			log.logWarn("dispatch.wake.inject_failed", "Mid-turn wake injection failed", {
				channelId,
				reason: errorMessage(error),
				fields: { count: claimedIds.length },
			});
		}

		if (injected) {
			log.logInfoEvent("dispatch.wake.injected", "Completion wakes injected mid-turn", {
				channelId,
				fields: {
					desk: entry.desk,
					generation: runner.generation,
					count: claimedIds.length,
					dispatchIds: claimedIds,
				},
			});
			return;
		}
		await this.requeueAll(
			channelId,
			claimedItems.map((item) => item.dispatchId),
			claimedItems,
		);
	}

	private async requeueAll(
		channelId: string,
		ids: readonly string[],
		items?: ReadonlyArray<{ dispatchId: string; claimToken?: symbol }>,
	): Promise<void> {
		for (let i = 0; i < ids.length; i++) {
			const id = ids[i]!;
			try {
				await this.deps.requeue(id, items?.[i]?.claimToken);
			} catch (error) {
				log.logWarn("dispatch.wake.requeue_failed", "Mid-turn wake requeue failed", {
					channelId,
					reason: errorMessage(error),
					fields: { dispatchId: id },
				});
			}
		}
	}
}

/** Compose `DurableDispatchService` with its `WakeInjector` so mid-turn injection and lifecycle stay coupled. */
export function createDurableDispatchWithInjector(options: {
	stateDir: string;
	intervalMs?: number;
	bot: ChannelEventSink;
	isReachable: (channelId: string) => boolean;
	getRunner: (channelId: string) => AgentRunner | undefined;
	isBoundTo: (channelId: string, desk: string) => boolean;
	onExhausted?: (record: DurableDispatchRecord) => void | Promise<void>;
}): DurableDispatchService {
	let service: DurableDispatchService | undefined;
	const injector = new WakeInjector({
		getRunner: options.getRunner,
		isBoundTo: options.isBoundTo,
		claim: (ids) => (service ? service.claimForInjection(ids) : Promise.resolve([])),
		requeue: (id, token) => (service ? service.requeueImmediate(id, token) : Promise.resolve()),
		drain: (id) => service?.drainNow(id),
		claimTokenOf: (id) => service?.claimTokenOf(id),
	});
	service = new DurableDispatchService({
		stateDir: options.stateDir,
		intervalMs: options.intervalMs,
		bot: options.bot,
		isReachable: options.isReachable,
		tryInject: (event) => injector.tryBuffer(event),
		onClaimed: (channelId, dispatchId) => injector.dropBufferedId(channelId, dispatchId),
		onCancelChannel: (channelId) => injector.clearChannel(channelId),
		onStop: () => injector.stop(),
		onExhausted: options.onExhausted,
	});
	return service;
}
