/**
 * Per-conversation live event broadcast hub shared by HTTP SSE (`GET /v1/conversations/:id/events`)
 * and WebSocket (`conversation.subscribe`).
 *
 * Bridges both streaming `LiveResponse` instances (including awaited background wake turns) and
 * proactively pushed completed responses (e.g. task reports) to subscribed clients while letting a
 * WebSocket connection skip responses it already follows directly.
 */
import { randomUUID } from "node:crypto";
import { tooManyRequests } from "./errors.js";
import { type ResponseRecord, toApiResponse } from "./response-record.js";
import type { LiveResponse, LoggedEvent } from "./response-state.js";

/** Per-conversation cap on concurrent SSE/WS subscribers to bound fan-out memory. */
export const MAX_SUBSCRIBERS_PER_CONVERSATION = 16;

export interface ConversationStreamSubscriber {
	/** Optional filter to avoid duplicating events for responses already followed directly by this client. */
	shouldSkipResponse?: (responseId: string) => boolean;
	onEvent(event: LoggedEvent, responseId: string, streamSeq?: number): void;
	onClose?(): void;
}

interface SubscriberEntry {
	subscriber: ConversationStreamSubscriber;
	liveUnsubs: Map<string, () => void>;
}

/**
 * Synthesize standard OpenAI Responses stream events for a stored response using the same
 * terminal status contract as `LiveResponse`:
 * - `completed` -> items + `response.completed`
 * - `failed` -> items + `error` + `response.failed`
 * - `incomplete` -> items + `response.incomplete` (preserving `incomplete_details`)
 * - `cancelled` -> `[]` (no synthetic terminal event, matching live cancel)
 * - `queued` / `in_progress` -> `[]` (never synthesize terminal or duplicate live stream)
 */
export function eventsForStoredResponse(record: ResponseRecord): LoggedEvent[] {
	if (record.status !== "completed" && record.status !== "failed" && record.status !== "incomplete") {
		return [];
	}
	const events: LoggedEvent[] = [];
	let seq = 0;
	const skeleton = toApiResponse(record, { skeleton: "in_progress" });
	events.push({ type: "response.created", sequence_number: seq++, response: skeleton });
	for (let index = 0; index < record.output.length; index++) {
		const item = structuredClone(record.output[index]);
		events.push({ type: "response.output_item.added", sequence_number: seq++, output_index: index, item });
		events.push({ type: "response.output_item.done", sequence_number: seq++, output_index: index, item });
	}
	if (record.status === "completed") {
		events.push({ type: "response.completed", sequence_number: seq++, response: toApiResponse(record) });
	} else if (record.status === "failed") {
		events.push({
			type: "error",
			sequence_number: seq++,
			code: record.error?.code ?? "server_error",
			message: record.error?.message ?? "Response failed.",
			param: null,
		});
		events.push({ type: "response.failed", sequence_number: seq++, response: toApiResponse(record) });
	} else {
		events.push({ type: "response.incomplete", sequence_number: seq++, response: toApiResponse(record) });
	}
	return events;
}

export class ConversationStreamHub {
	/** Process-scoped epoch so reconnecting clients detect daemon restarts deterministically. */
	readonly streamEpoch = randomUUID();
	private readonly seqByConversation = new Map<string, number>();
	private readonly subscribers = new Map<string, Set<SubscriberEntry>>();
	private readonly activeLive = new Map<string, Set<LiveResponse>>();

	/** Allocate the next monotonic stream sequence number for `conversationId`. */
	nextSeq(conversationId: string): number {
		const next = (this.seqByConversation.get(conversationId) ?? 0) + 1;
		this.seqByConversation.set(conversationId, next);
		return next;
	}

	/** Read the current watermark cursor without advancing it. */
	getCursor(conversationId: string): { streamEpoch: string; streamSeq: number } {
		return {
			streamEpoch: this.streamEpoch,
			streamSeq: this.seqByConversation.get(conversationId) ?? 0,
		};
	}

	subscribe(conversationId: string, subscriber: ConversationStreamSubscriber): () => void {
		let bucket = this.subscribers.get(conversationId);
		if (!bucket) {
			bucket = new Set();
			this.subscribers.set(conversationId, bucket);
		}
		if (bucket.size >= MAX_SUBSCRIBERS_PER_CONVERSATION) {
			throw tooManyRequests(
				`Too many event subscribers on conversation ${conversationId} (max ${MAX_SUBSCRIBERS_PER_CONVERSATION}).`,
				5,
			);
		}
		const entry: SubscriberEntry = { subscriber, liveUnsubs: new Map() };
		bucket.add(entry);

		// Attach to any already-announced live responses currently streaming on this conversation.
		const active = this.activeLive.get(conversationId);
		if (active) {
			for (const live of active) {
				if (!live.terminal) this.attachLive(conversationId, entry, live);
			}
		}

		return () => {
			for (const unsub of entry.liveUnsubs.values()) unsub();
			entry.liveUnsubs.clear();
			const current = this.subscribers.get(conversationId);
			current?.delete(entry);
			if (current && current.size === 0) this.subscribers.delete(conversationId);
		};
	}

	/** Publish a newly announced streaming `LiveResponse` to all current and future subscribers of `conversationId`. */
	publishLive(conversationId: string, live: LiveResponse): void {
		let active = this.activeLive.get(conversationId);
		if (!active) {
			active = new Set();
			this.activeLive.set(conversationId, active);
		}
		if (active.has(live)) return;
		active.add(live);
		void live.whenEnded().finally(() => {
			const set = this.activeLive.get(conversationId);
			set?.delete(live);
			if (set && set.size === 0) this.activeLive.delete(conversationId);
		});

		const bucket = this.subscribers.get(conversationId);
		if (!bucket) return;
		for (const entry of [...bucket]) {
			this.attachLive(conversationId, entry, live);
		}
	}

	/** Broadcast a proactively pushed completed response (e.g. task report or receipt). */
	publishCompleted(conversationId: string, record: ResponseRecord): void {
		const bucket = this.subscribers.get(conversationId);
		if (!bucket || bucket.size === 0) return;
		const events = eventsForStoredResponse(record);
		for (const event of events) {
			const seq = this.nextSeq(conversationId);
			for (const entry of [...bucket]) {
				if (entry.subscriber.shouldSkipResponse?.(record.id)) continue;
				entry.subscriber.onEvent(event, record.id, seq);
			}
		}
	}

	activeResponseIds(conversationId: string): Set<string> {
		const ids = new Set<string>();
		const active = this.activeLive.get(conversationId);
		if (active) {
			for (const live of active) ids.add(live.id);
		}
		return ids;
	}

	hasSubscribers(conversationId: string): boolean {
		const bucket = this.subscribers.get(conversationId);
		return Boolean(bucket && bucket.size > 0);
	}

	/** Release per-conversation sequence and idle tracking state when a conversation is deleted. */
	forgetConversation(conversationId: string): void {
		this.seqByConversation.delete(conversationId);
		const bucket = this.subscribers.get(conversationId);
		if (bucket) {
			this.subscribers.delete(conversationId);
			for (const entry of [...bucket]) {
				for (const unsub of entry.liveUnsubs.values()) unsub();
				entry.liveUnsubs.clear();
				entry.subscriber.onClose?.();
			}
		}
		const active = this.activeLive.get(conversationId);
		if (active) {
			const hasRunning = [...active].some((live) => !live.terminal);
			if (!hasRunning) this.activeLive.delete(conversationId);
		}
	}

	closeAll(): void {
		for (const bucket of this.subscribers.values()) {
			for (const entry of bucket) {
				for (const unsub of entry.liveUnsubs.values()) unsub();
				entry.liveUnsubs.clear();
				entry.subscriber.onClose?.();
			}
		}
		this.subscribers.clear();
		this.activeLive.clear();
	}

	private attachLive(conversationId: string, entry: SubscriberEntry, live: LiveResponse): void {
		if (entry.liveUnsubs.has(live.id)) return;
		if (entry.subscriber.shouldSkipResponse?.(live.id)) return;
		let fromSeq = 0;
		if (live.isConsumed && !live.terminal) {
			for (const snapshotEvent of live.currentStreamSnapshotEvents()) {
				entry.subscriber.onEvent(snapshotEvent, live.id, this.nextSeq(conversationId));
			}
			fromSeq = live.sequenceCount;
		}
		const unsub = live.subscribe(
			fromSeq,
			{
				onEvent: (event) => {
					if (entry.subscriber.shouldSkipResponse?.(live.id)) return;
					entry.subscriber.onEvent(event, live.id, this.nextSeq(conversationId));
				},
				onEnd: () => {
					entry.liveUnsubs.delete(live.id);
				},
			},
			{ consume: false },
		);
		entry.liveUnsubs.set(live.id, unsub);
	}
}
