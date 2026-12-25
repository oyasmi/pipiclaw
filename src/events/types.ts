/**
 * Scheduled-event shapes: the on-disk definition, history records and the injected callbacks.
 * Types only, shared by validation, parsing and the watcher without forming an import cycle.
 */
import type { DispatchResult, WakeEvent } from "../channel/channel-event.js";
import type { TaskCreateInput } from "../tasks/contract-input.js";

export interface EventAction {
	type: "bash";
	command: string;
	timeout?: number; // event definition uses milliseconds; converted to Executor seconds
}

/**
 * What an event delivers when it fires: a chat `text`, or a `task` template that spawns a fresh
 * task instance. Exactly one is present — `parseScheduledEventContent` enforces it.
 */
export interface EventPayload {
	text?: string;
	task?: TaskCreateInput;
}

export interface OneShotEvent extends EventPayload {
	type: "one-shot";
	/** The delivery channel; the event's desk is the one whose `events/` holds the file. */
	channelId: string;
	at: string; // local time (host timezone if no offset given), e.g. 2026-07-27T07:30:00+08:00
	preAction?: EventAction;
}

export interface PeriodicEvent extends EventPayload {
	type: "periodic";
	/** The delivery channel; the event's desk is the one whose `events/` holds the file. */
	channelId: string;
	schedule: string; // cron syntax, always interpreted in the host timezone
	preAction?: EventAction;
}

export type TriggerAuthMode = "webapi" | "hmac-sha256";

export interface TriggerConfig {
	/**
	 * - "webapi" (default): accepts local Unix socket or TCP Web API Bearer key authorized for this desk.
	 * - "hmac-sha256": verifies raw request body HMAC-SHA256 using `process.env[secretEnv]` on TCP
	 *   (local Unix socket bypasses signature verification for local scripts and hooks).
	 */
	auth: TriggerAuthMode;
	/** Env var name holding the shared HMAC secret (required for `hmac-sha256`; never plaintext). */
	secretEnv?: string;
	/** HTTP header carrying the HMAC digest (lowercase, default `"x-hub-signature-256"`). */
	signatureHeader?: string;
	/** Optional HTTP header carrying an external delivery id (lowercase, e.g. `"x-github-delivery"`). */
	dedupeHeader?: string;
	/** Optional dot-separated JSON body field path for deduplication (max 4 segments). */
	dedupeField?: string;
	/** Deduplication suppression window in seconds (default 300, allowed 10..86400). */
	dedupeWindowSec?: number;
	/** Optional minimum firing cooldown in seconds after an accepted fire (default 0, max 86400). */
	cooldownSec?: number;
}

export interface TriggerEvent extends EventPayload {
	type: "trigger";
	/** The delivery channel; the event's desk is the one whose `events/` holds the file. */
	channelId: string;
	trigger: TriggerConfig;
	preAction?: EventAction;
}

export type ScheduledEvent = OneShotEvent | PeriodicEvent | TriggerEvent;

export interface TriggerAuthMetadata {
	desk: string;
	name: string;
	auth: TriggerAuthMode;
	secretEnv?: string;
	signatureHeader: string;
}

export interface InboundTriggerRequest {
	desk: string;
	name: string;
	rawBody: Buffer;
	contentType: string;
	headers: Record<string, string | undefined>;
	listener: "socket" | "tcp";
	principalName: string;
}

export type TriggerHandleResult =
	| { status: "not_found" }
	| {
			status: "accepted";
			deliveryId: string;
			outcome: "delivered" | "queued" | "spawned" | "exists" | "skipped";
			taskId?: string;
			reason?: string;
	  }
	| { status: "filtered"; deliveryId: string; reason: string }
	| { status: "duplicate"; deliveryId: string }
	| { status: "cooldown"; deliveryId: string; retryAfterSec: number }
	| { status: "skipped"; deliveryId: string; reason: string }
	| { status: "error"; deliveryId: string; reason: string };

/** Transport-neutral inbound trigger port implemented by `TriggerService` and consumed by `webapi`. */
export interface TriggerIngressPort {
	lookupAuth(desk: string, name: string): TriggerAuthMetadata | undefined | Promise<TriggerAuthMetadata | undefined>;
	handleTrigger(request: InboundTriggerRequest): Promise<TriggerHandleResult>;
}

export type EventHistoryAction =
	| "loaded"
	| "scheduled"
	| "triggered"
	| "skipped"
	| "enqueued"
	| "queued"
	| "queue_full"
	| "dispatch_failed"
	| "deleted"
	| "invalid"
	| "pre_action_started"
	| "pre_action_passed"
	| "pre_action_blocked"
	| "pre_action_failed"
	| "deduped"
	| "cooldown"
	| "cancelled";

export type EventHistoryResult = "ok" | "error" | "skipped";

export interface EventHistoryRecord {
	ts: string;
	eventName: string;
	eventPath: string;
	eventType: ScheduledEvent["type"] | "unknown";
	/** The desk that owns the event. */
	desk: string;
	channelId?: string;
	action: EventHistoryAction;
	result: EventHistoryResult;
	reason?: string;
	schedule?: string;
	at?: string;
	nextRunAt?: string;
	textPreview?: string;
	preAction?: {
		type: "bash";
		command: string;
		timeoutMs: number;
		exitCode?: number | null;
		durationMs?: number;
	};
	queue?: {
		accepted: boolean;
	};
}

/** One occurrence of a template event asking for a task instance. */
export interface SpawnTaskRequest {
	/** The event's name (filename without `.json`); becomes the instance's `origin`. */
	eventName: string;
	/** The desk whose event fired: the instance is created in its `tasks/`. */
	desk: string;
	channelId: string;
	template: TaskCreateInput;
	/** The moment this occurrence was due — deterministic per occurrence, so a replay maps to the same instance. */
	occurrence: Date;
	/** Optional external delivery identity for inbound triggers so distinct same-minute webhooks do not collide. */
	deliveryKey?: string;
}

export type SpawnTaskResult =
	/** A new instance was created. */
	| { outcome: "spawned"; id: string }
	/** This occurrence's instance already exists: an idempotent replay. */
	| { outcome: "exists"; id: string }
	/** Another instance of the same event is still running; the user was told. */
	| { outcome: "skipped"; id: string };

export interface EventsWatcherOptions {
	/** The desk this watcher serves; stamped on every dispatch, history record and spawn request. */
	desk: string;
	/** Working directory for `preAction` commands (`desk.json` `cwd` when set, else `deskDir`). */
	cwd?: string;
	/**
	 * Whether a delivery channel is still bound to this desk (producer-side binding check).
	 * An occurrence whose channel is not bound is skipped, never redirected.
	 */
	isBound: (channelId: string) => boolean;
	/**
	 * Whether the channel's transport is switched on in this process. An
	 * occurrence for a transport that is off is skipped with a `channel_unavailable` receipt.
	 */
	isReachable: (channelId: string) => boolean;
	/**
	 * Whether background tasks (`tools.tasks.enabled`) are enabled. When false, task-template
	 * occurrences skip without creating queued instances and record a `tasks_disabled` entry.
	 */
	isTasksEnabled?: () => boolean;
	historyPath?: string;
	historyMaxBytes?: number;
	/**
	 * Creates the task instance a template event asks for. Injected by the runtime so the events
	 * subsystem never reads or writes task files.
	 */
	spawnTask?: (request: SpawnTaskRequest) => Promise<SpawnTaskResult>;
	/** Persist synthetic work before it enters the in-memory channel queue. */
	dispatch?: (event: WakeEvent) => DispatchResult | Promise<DispatchResult>;
}
