import { Cron } from "croner";
import { guardCommand } from "../security/command-guard.js";
import type { SecurityConfig } from "../security/types.js";
import { parseLocalTime } from "../shared/local-time.js";
import { errorMessage } from "../shared/text-utils.js";
import type { ScheduledEvent } from "./types.js";

/**
 * Admission rules for scheduled events.
 *
 * These used to live only in the `event_manage` tool, but the events directory sits inside the
 * agent-writable workspace, so a plain `write` bypassed every one of them — the self-triggering
 * guard was advisory rather than enforced. The rules therefore live here and are applied by
 * both the tool (fail early, with a recoverable message) and `EventsWatcher` (the actual trust
 * boundary, which has the final say).
 */

/** one-shot events must be scheduled at least this far out; anything sooner is effectively self-triggering. */
export const MIN_ONE_SHOT_LEAD_MS = 2 * 60 * 1000;
/** Node timers cannot represent a longer delay without overflowing their signed 32-bit range. */
export const MAX_ONE_SHOT_DELAY_MS = 2_147_483_647;
/** periodic events without a preAction gate may fire no more often than this. */
export const MIN_PERIODIC_INTERVAL_MS = 30 * 60 * 1000;
/**
 * periodic events WITH a preAction gate may fire this often: the sensor is the token guard
 * (it exits non-zero and stays silent when there is nothing to do), so a tighter cadence is
 * safe and is exactly the design-endorsed posture for completion-driven checks. A hard
 * sub-floor still applies so a bogus always-pass preAction cannot drive an arbitrarily hot loop.
 */
export const MIN_PERIODIC_INTERVAL_WITH_PREACTION_MS = 5 * 60 * 1000;
/** sanity cap on total scheduled events to keep the directory (and the scheduler) from being flooded. */
export const MAX_EVENT_FILES = 50;
/** Default timeout for fast deterministic trigger `preAction` filters (ms). */
export const DEFAULT_TRIGGER_PRE_ACTION_TIMEOUT_MS = 5_000;
/** Hard upper bound for trigger `preAction` timeouts so inbound webhooks stay responsive (ms). */
export const MAX_TRIGGER_PRE_ACTION_TIMEOUT_MS = 15_000;
/** Default deduplication suppression window for inbound triggers (seconds). */
export const DEFAULT_TRIGGER_DEDUPE_WINDOW_SEC = 300;
/** Default signature header for `hmac-sha256` triggers (compatible with GitHub/Forgejo). */
export const DEFAULT_TRIGGER_SIGNATURE_HEADER = "x-hub-signature-256";

/**
 * What is wrong with an event definition, as data. The error `message` is English
 * and written for the model (`event_manage` returns it as a recoverable rejection); `/events list`
 * renders `kind` in the user's terms instead of pasting that text into the chat.
 */
export type EventProblemKind =
	| "malformed"
	| "missing-field"
	| "payload"
	| "task-template"
	| "pre-action"
	| "trigger-config"
	| "immediate"
	| "unknown-type"
	| "one-shot-time"
	| "one-shot-too-soon"
	| "one-shot-too-far"
	| "cron-invalid"
	| "cadence-too-frequent"
	| "pre-action-blocked";

/** A definition the file parser rejects. Kept distinct from `EventValidationError`, which the tool treats as model-fixable. */
export class EventDefinitionError extends Error {
	constructor(
		readonly kind: EventProblemKind,
		message: string,
	) {
		super(message);
		this.name = "EventDefinitionError";
	}
}

export class EventValidationError extends EventDefinitionError {
	/** Whether the model can usefully retry with a corrected definition. */
	readonly recoverable: boolean;

	constructor(kind: EventProblemKind, message: string, recoverable = true) {
		super(kind, message);
		this.name = "EventValidationError";
		this.recoverable = recoverable;
	}
}

export function validateOneShotLead(event: ScheduledEvent & { type: "one-shot" }, now = Date.now()): void {
	const atTime = parseLocalTime(event.at);
	if (atTime === undefined) {
		throw new EventValidationError("one-shot-time", `one-shot 'at' is not a valid local time: ${event.at}`);
	}
	if (atTime < now + MIN_ONE_SHOT_LEAD_MS) {
		throw new EventValidationError(
			"one-shot-too-soon",
			"one-shot 'at' must be at least 2 minutes in the future (self-triggering guard).",
		);
	}
}

function validateOneShotMaximumDelay(event: ScheduledEvent & { type: "one-shot" }, now = Date.now()): void {
	const atTime = parseLocalTime(event.at);
	if (atTime === undefined) {
		throw new EventValidationError("one-shot-time", `one-shot 'at' is not a valid local time: ${event.at}`);
	}
	if (atTime - now > MAX_ONE_SHOT_DELAY_MS) {
		throw new EventValidationError(
			"one-shot-too-far",
			"one-shot 'at' must be within about 24.8 days; use a periodic event for longer delays.",
		);
	}
}

export function validatePeriodicCadence(event: ScheduledEvent & { type: "periodic" }): void {
	let runs: Date[];
	try {
		const cron = new Cron(event.schedule);
		runs = cron.nextRuns(3);
		cron.stop();
	} catch (error) {
		throw new EventValidationError(
			"cron-invalid",
			`Invalid cron schedule "${event.schedule}": ${errorMessage(error)}`,
		);
	}
	// A preAction gate makes a tighter cadence safe (the sensor keeps most fires silent);
	// without one, hold the 30-minute floor so a bare high-frequency cron can't burn tokens.
	const floorMs = event.preAction ? MIN_PERIODIC_INTERVAL_WITH_PREACTION_MS : MIN_PERIODIC_INTERVAL_MS;
	const floorMinutes = Math.round(floorMs / 60000);
	// Fewer than two upcoming runs means no meaningful cadence to rate-limit (e.g. a one-off cron); allow it.
	for (let i = 1; i < runs.length; i++) {
		if (runs[i].getTime() - runs[i - 1].getTime() < floorMs) {
			throw new EventValidationError(
				"cadence-too-frequent",
				`periodic events must fire no more often than every ${floorMinutes} minutes` +
					`${event.preAction ? " (even with a preAction gate)" : "; for tighter checks add a preAction gate (min 5 minutes) instead of a high-frequency cron"}.`,
			);
		}
	}
}

export function validatePreActionCommand(
	event: ScheduledEvent,
	commandGuardConfig: SecurityConfig["commandGuard"] | undefined,
): void {
	if (!commandGuardConfig) return;
	if (event.preAction) {
		const result = guardCommand(event.preAction.command, commandGuardConfig);
		if (!result.allowed) {
			throw new EventValidationError(
				"pre-action-blocked",
				`preAction command blocked by guard: ${result.reason ?? "not allowed"}`,
				false,
			);
		}
	}
}

export interface ScheduledEventValidationOptions {
	commandGuardConfig?: SecurityConfig["commandGuard"];
	/**
	 * Whether to enforce the one-shot lead time. It is a *creation-time* rule: a one-shot whose
	 * `at` has already passed is a legitimate post-restart recovery, not a self-trigger, so the
	 * watcher only enforces it for files written while this process was running.
	 */
	enforceOneShotLead?: boolean;
	now?: number;
}

/** Apply every admission rule that depends only on the definition itself. */
export function validateScheduledEvent(event: ScheduledEvent, options: ScheduledEventValidationOptions = {}): void {
	if (event.task?.mode === "optimize" || event.task?.optimize !== undefined) {
		throw new EventValidationError(
			"task-template",
			'Scheduled event templates do not support mode "optimize"; create optimize tasks via task_create after pre-flight baseline verification.',
		);
	}
	if (event.type === "one-shot") {
		validateOneShotMaximumDelay(event, options.now);
		if (options.enforceOneShotLead !== false) {
			validateOneShotLead(event, options.now);
		}
	}
	if (event.type === "periodic") {
		validatePeriodicCadence(event);
	}
	if (event.type === "trigger" && event.preAction?.timeout !== undefined) {
		if (event.preAction.timeout > MAX_TRIGGER_PRE_ACTION_TIMEOUT_MS) {
			throw new EventValidationError(
				"pre-action",
				`trigger preAction timeoutMs must be <= ${MAX_TRIGGER_PRE_ACTION_TIMEOUT_MS} (keep trigger filters fast to avoid webhook timeouts).`,
			);
		}
	}
	validatePreActionCommand(event, options.commandGuardConfig);
}
