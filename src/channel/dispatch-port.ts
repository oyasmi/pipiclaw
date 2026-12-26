/**
 * Low-level ports bridging durable completion dispatches, tool-side job pickups, and runner-side
 * confirmation without introducing upward layer dependencies.
 */
import type { JobWakeDeliveryMeta, WakeEvent } from "./channel-event.js";

export type DispatchClaimResult =
	| { status: "claimed"; event: WakeEvent; token: symbol }
	| { status: "already_claimed" }
	| { status: "not_found" };

export interface DispatchPickupPort {
	/**
	 * Atomically claim a `pending` or `queued` completion dispatch for inline tool pickup.
	 * Persists `running` + lease before updating in-memory claim state, keeping the disk record
	 * durable until `completeToolPickup` confirms delivery or `releaseToolPickup` releases it.
	 * Throws on storage or parse errors so callers never conflate faults with `"not_found"`.
	 */
	claimForToolPickup(dispatchId: string, channelId: string): Promise<DispatchClaimResult>;
	/** Finalize a previously claimed tool pickup after the owner has durably received the result. */
	completeToolPickup(dispatchId: string, token: symbol): Promise<void>;
	/** Release a previously claimed tool pickup when delivery fails, aborts, or is not recorded. */
	releaseToolPickup(dispatchId: string, mode: "requeue" | "retryable", token: symbol): Promise<void>;
}

/** Compact verification entry persisted on `job op=output` tool-result details. */
export interface JobPickupVerification {
	desk: string;
	jobId: string;
	toolCallId: string;
	dispatchId?: string;
	taskId?: string;
	byteStart: number;
	byteEnd: number;
	complete: boolean;
	terminal: boolean;
}

/** Internal receipt registered by `job op=output` and confirmed against SDK history + runner state. */
export interface ToolPickupReceipt extends JobPickupVerification {
	/** Commit cursor (when `complete`) and complete any claimed durable dispatch, in crash-safe order. */
	commit: () => Promise<void>;
	/** Release any claimed durable dispatch without advancing the cursor. */
	release: (mode: "requeue" | "retryable") => Promise<void>;
}

/** Per-dispatch metadata tracked across mid-turn wake injection so coalesced wakes settle independently. */
export interface WakeInjectionItem {
	dispatchId: string;
	deliveryMeta?: JobWakeDeliveryMeta;
	/** Per-claim opaque token guarding settlement against retired runners or re-deliveries. */
	claimToken?: symbol;
}
