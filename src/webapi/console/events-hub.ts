/**
 * Global console SSE broadcast hub (`GET /v1/console/events`).
 *
 * Pushes lightweight desk/conversation/runtime invalidation signals filtered by each subscriber's
 * `Principal.desks`, keeping the left sidebar and top status bar synchronized without polling.
 */
import type { Principal } from "../auth.js";
import { tooManyRequests } from "../errors.js";
import type { ConsoleGlobalEvent } from "./port.js";

export const MAX_CONSOLE_EVENT_SUBSCRIBERS = 32;

export interface ConsoleEventSubscriber {
	principal: Principal;
	onEvent(event: ConsoleGlobalEvent): void;
	onClose?(): void;
}

export class ConsoleEventsHub {
	private readonly subscribers = new Set<ConsoleEventSubscriber>();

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
		for (const subscriber of [...this.subscribers]) {
			if (!this.canSee(subscriber.principal, event)) continue;
			try {
				subscriber.onEvent(event);
			} catch {
				// Subscriber transport closed; cleanup handles removal.
			}
		}
	}

	closeAll(): void {
		for (const subscriber of [...this.subscribers]) {
			subscriber.onClose?.();
		}
		this.subscribers.clear();
	}

	private canSee(principal: Principal, event: ConsoleGlobalEvent): boolean {
		if (principal.local || !principal.desks) return true;
		if (!event.desk) return true;
		return principal.desks.includes(event.desk);
	}
}
