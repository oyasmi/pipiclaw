import type { AgentRunner } from "../agent/types.js";
import * as log from "../log.js";
import { errorMessage } from "../shared/text-utils.js";

/**
 * Ceiling on cached runners per daemon process. A long-lived daemon otherwise accumulates one
 * `ChannelRunner` (session, subscriptions, memory state) per distinct channel it has ever heard
 * from, unbounded, for the life of the process. Eviction below only ever touches idle runners —
 * a busy one is left cached past the cap rather than mid-turn disposed.
 */
const MAX_CACHED_RUNNERS = 50;

/**
 * Drop the least-recently-used *idle* runners until the cache is back at the cap, disposing each
 * one (flush memory, unsubscribe, release the SDK session) before dropping it. `channelRunners`
 * is a `Map`, so insertion order is iteration order; `getRunner` re-inserts on every cache
 * hit to keep that order equal to recency of use — the standard "LRU via Map" idiom.
 */
export async function evictIdleRunnersOverCap(channelRunners: Map<string, AgentRunner>): Promise<void> {
	if (channelRunners.size <= MAX_CACHED_RUNNERS) return;
	for (const [channelId, runner] of channelRunners) {
		if (channelRunners.size <= MAX_CACHED_RUNNERS) break;
		if (runner.isBusy()) continue;
		await releaseCachedRunner(channelRunners, channelId);
	}
}

/**
 * Take a channel's runner out of the cache, then dispose it: the next message builds a fresh one
 * from the channel's current binding. Used by LRU eviction and by `/desk bind`, whose final
 * reflect writes into the desk the runner belonged to.
 */
export async function releaseCachedRunner(channelRunners: Map<string, AgentRunner>, channelId: string): Promise<void> {
	const runner = channelRunners.get(channelId);
	if (!runner) return;
	channelRunners.delete(channelId);
	await runner.dispose().catch((err) => {
		log.logWarn("runtime.runner.dispose_failed", "Released runner dispose failed", {
			channelId: channelId,
			reason: errorMessage(err),
		});
	});
}
