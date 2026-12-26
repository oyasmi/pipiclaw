/**
 * Global console SSE broadcast hub (`GET /v1/console/events`).
 *
 * Pushes lightweight desk/conversation/runtime/orchestration invalidation signals filtered by each
 * subscriber's `Principal.desks`, keeping the workbench synchronized without polling. High-frequency
 * background bursts (`task.updated`, `run.updated`, `job.updated`, `assets.updated`) are coalesced
 * per entity key over a 250ms debounce window so browsers never get flooded.
 */
import type { Principal } from "../auth.js";
import { tooManyRequests } from "../errors.js";
import type { ConsoleGlobalEvent } from "./port.js";

export const MAX_CONSOLE_EVENT_SUBSCRIBERS = 32;
export const CONSOLE_EVENT_DEBOUNCE_MS = 250;

export interface ConsoleEventSubscriber {
	principal: Principal;
	onEvent(event: ConsoleGlobalEvent): void;
	onClose?(): void;
}

function debounceKeyOf(event: ConsoleGlobalEvent): string | undefined {
	switch (event.type) {
		case "task.updated":
			return `task:${event.desk}:${event.taskId}`;
		case "run.updated":
			return `run:${event.desk}:${event.runId}`;
		case "job.updated":
			return `job:${event.desk}:${event.jobId}`;
		case "assets.updated":
			return `assets:${event.desk ?? "*"}:${event.kind}`;
		default:
			return undefined;
	}
}

export class ConsoleEventsHub {
	private readonly subscribers = new Set<ConsoleEventSubscriber>();
	private readonly pending = new Map<string, { event: ConsoleGlobalEvent; timer: ReturnType<typeof setTimeout> }>();

	constructor(private readonly debounceMs: number = CONSOLE_EVENT_DEBOUNCE_MS) {}

	subscribe(subscriber: ConsoleEventSubscriber): () => void {
		if (this.subscribers.size >= MAX_CONSOLE_EVENT_SUBSCRIBERS) {
			throw tooManyRequests(`Too many Web Console event subscribers (max ${MAX_CONSOLE_EVENT_SUBSCRIBERS}).`, 5);
		}
		this.subscribers.add(subscriber);
		return () => {
			this.subscribers.delete(subscriber);
		};
	}

	publish(event: ConsoleGlobalEvent): void {
		const key = this.debounceMs > 0 ? debounceKeyOf(event) : undefined;
		if (!key) {
			this.dispatch(event);
			return;
		}
		const existing = this.pending.get(key);
		if (existing) {
			existing.event = event;
			return;
		}
		const entry = {
			event,
			timer: setTimeout(() => {
				this.pending.delete(key);
				this.dispatch(entry.event);
			}, this.debounceMs),
		};
		entry.timer.unref?.();
		this.pending.set(key, entry);
	}

	closeAll(): void {
		for (const entry of this.pending.values()) {
			clearTimeout(entry.timer);
		}
		this.pending.clear();
		for (const subscriber of [...this.subscribers]) {
			subscriber.onClose?.();
		}
		this.subscribers.clear();
	}

	private dispatch(event: ConsoleGlobalEvent): void {
		const wireEvent: ConsoleGlobalEvent =
			event.type === "conversation.updated" && "owner" in event
				? (() => {
						const { owner: _owner, ...rest } = event;
						return rest;
					})()
				: event;
		for (const subscriber of [...this.subscribers]) {
			if (!this.canSee(subscriber.principal, event)) continue;
			try {
				subscriber.onEvent(wireEvent);
			} catch {
				// Subscriber transport closed; cleanup handles removal.
			}
		}
	}

	private canSee(principal: Principal, event: ConsoleGlobalEvent): boolean {
		if (principal.local) return true;
		if (event.type === "conversation.updated") {
			if (!event.owner || principal.name !== event.owner) return false;
			if (principal.desks && event.desk && !principal.desks.includes(event.desk)) return false;
			return true;
		}
		if (!principal.desks) return true;
		if (!event.desk) return true;
		return principal.desks.includes(event.desk);
	}
}
