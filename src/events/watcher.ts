/**
 * Watches one desk's `events/`, validates each definition, schedules one-shot and periodic events
 * (cron, optional pre-action gate) and enqueues every occurrence through the injected event sink.
 */
import { Cron } from "croner";
import { existsSync, type FSWatcher, mkdirSync, readdirSync, statSync, unlinkSync, watch } from "fs";
import { readFile } from "fs/promises";
import { join, resolve } from "path";
import type { ChannelEventSink, WakeEvent } from "../channel/channel-event.js";
import type { ExecResult, Executor } from "../executor.js";
import * as log from "../log.js";
import { guardCommand } from "../security/command-guard.js";
import type { SecurityConfig } from "../security/types.js";
import { writeFileAtomicallySync } from "../shared/atomic-file.js";
import type { JsonlAppender } from "../shared/jsonl-appender.js";
import { formatLocalTime, parseLocalTime } from "../shared/local-time.js";
import { createSerialQueue } from "../shared/serial-queue.js";
import { clipText, errorMessage, eventNameFromFilename } from "../shared/text-utils.js";
import type { TaskCreateInput } from "../tasks/contract-input.js";
import { ensureEventHistoryFile, getEventHistoryAppender } from "./history.js";
import { describeEventPayload, parseScheduledEventContent } from "./parse.js";
import type {
	EventAction,
	EventHistoryAction,
	EventHistoryRecord,
	EventHistoryResult,
	EventsWatcherOptions,
	OneShotEvent,
	PeriodicEvent,
	ScheduledEvent,
	TriggerEvent,
} from "./types.js";
import { MAX_EVENT_FILES, MAX_ONE_SHOT_DELAY_MS, validateScheduledEvent } from "./validation.js";

/** Why an event's pre-action gate did not let the occurrence through: it blocked it, or it failed. */
class EventPreActionError extends Error {
	readonly kind: "blocked" | "failed";
	readonly exitCode?: number;
	readonly durationMs?: number;

	constructor(kind: "blocked" | "failed", message: string, options: { exitCode?: number; durationMs?: number } = {}) {
		super(message);
		this.name = "EventPreActionError";
		this.kind = kind;
		this.exitCode = options.exitCode;
		this.durationMs = options.durationMs;
	}
}

// ============================================================================
// EventsWatcher
// ============================================================================

const DEBOUNCE_MS = 100;
const MAX_RETRIES = 3;
const RETRY_BASE_MS = 100;
const SCAN_CONCURRENCY = 4;
const DEFAULT_PRE_ACTION_TIMEOUT_MS = 10_000;
const TEXT_PREVIEW_MAX_CHARS = 160;
const TRIGGER_STEM_PATTERN = /^[A-Za-z0-9._-]+$/;

/** Includes inode alongside mtime/ctime/size so same-ms atomic renames always invalidate the cache. */
function eventFileStamp(path: string): string {
	try {
		const s = statSync(path);
		return `${s.ino}:${s.mtimeMs}:${s.ctimeMs}:${s.size}`;
	} catch {
		return "";
	}
}

function truncateTextPreview(text: string): string {
	return clipText(text, TEXT_PREVIEW_MAX_CHARS, { headRatio: 1, omitHint: "…", collapseWhitespace: true });
}

/** The parts of a history record the caller supplies; the watcher stamps the rest. */
type HistoryFields = Omit<EventHistoryRecord, "ts" | "eventName" | "eventPath" | "desk">;

function eventDispatchId(desk: string, filename: string, event: ScheduledEvent, occurrence: Date): string {
	const name = eventNameFromFilename(filename);
	const when = event.type === "one-shot" ? event.at : occurrence.toISOString();
	return `event:${desk}:${name}:${when}`;
}

export class EventsWatcher {
	private timers: Map<string, NodeJS.Timeout> = new Map();
	private crons: Map<string, Cron> = new Map();
	private triggers: Map<string, TriggerEvent> = new Map();
	private fileStamps: Map<string, string> = new Map();
	private fileGeneration: Map<string, number> = new Map();
	private debounceTimers: Map<string, NodeJS.Timeout> = new Map();
	private readonly fileQueue = createSerialQueue<string>();
	private startTime: number;
	private watcher: FSWatcher | null = null;
	private started = false;
	/** Set once by `stop()` and never cleared: in-flight loads check it before scheduling anything. */
	private stopped = false;
	private knownFiles: Set<string> = new Set();
	private readonly historyAppender?: JsonlAppender;

	constructor(
		private eventsDir: string,
		private sink: ChannelEventSink,
		private executor: Executor,
		private commandGuardConfig: SecurityConfig["commandGuard"] | undefined,
		private options: EventsWatcherOptions,
	) {
		this.startTime = Date.now();
		this.historyAppender = options.historyPath
			? getEventHistoryAppender(options.historyPath, options.historyMaxBytes)
			: undefined;
	}

	start(): void {
		this.started = true;
		if (!existsSync(this.eventsDir)) {
			mkdirSync(this.eventsDir, { recursive: true });
		}
		this.ensureHistoryFile();

		log.logInfo(`Events watcher starting, dir: ${this.eventsDir}`);

		void this.scanExisting();

		this.watcher = watch(this.eventsDir, { ignore: /\.tmp$/ }, (_eventType, filename) => {
			if (!filename || !filename.endsWith(".json")) return;
			this.debounce(filename, () => this.handleFileChange(filename));
		});
		this.watcher.on("error", (err) => {
			log.logWarn("events.watcher.error", "Events directory watcher failed", {
				reason: errorMessage(err),
				fields: { dir: this.eventsDir },
			});
		});

		log.logInfo(`Events watcher started, tracking ${this.knownFiles.size} files`);
	}

	stop(): void {
		this.started = false;
		this.stopped = true;
		if (this.watcher) {
			this.watcher.close();
			this.watcher = null;
		}

		for (const timer of this.debounceTimers.values()) clearTimeout(timer);
		this.debounceTimers.clear();
		for (const timer of this.timers.values()) clearTimeout(timer);
		this.timers.clear();
		for (const cron of this.crons.values()) cron.stop();
		this.crons.clear();
		this.triggers.clear();
		this.fileStamps.clear();
		this.knownFiles.clear();
		log.logInfo("Events watcher stopped");
	}

	/** Read-only lookup of a loaded inbound `trigger` definition by event stem. */
	getTrigger(name: string): TriggerEvent | undefined {
		return this.triggers.get(name);
	}

	/** Read-only snapshot of all currently loaded inbound triggers (zero disk I/O). */
	listTriggers(): ReadonlyArray<{ name: string; event: TriggerEvent }> {
		return Array.from(this.triggers, ([name, event]) => ({ name, event }));
	}

	/** Sync `<name>.json` immediately if newly created, edited, deleted, or debouncing, then return its trigger. */
	async resolveTrigger(name: string): Promise<TriggerEvent | undefined> {
		if (this.stopped || !TRIGGER_STEM_PATTERN.test(name)) return undefined;
		const filename = `${name}.json`;
		const currentStamp = eventFileStamp(join(this.eventsDir, filename));
		const pending = this.debounceTimers.get(filename);
		if (!pending && this.fileStamps.get(filename) === currentStamp) return this.triggers.get(name);
		if (!currentStamp && !this.knownFiles.has(filename) && !this.triggers.has(name) && !pending) return undefined;
		if (pending) {
			clearTimeout(pending);
			this.debounceTimers.delete(filename);
		}
		await this.reloadFile(filename);
		return this.triggers.get(name);
	}

	async flush(): Promise<void> {
		await this.historyAppender?.flush();
	}

	private ensureHistoryFile(): void {
		if (this.options.historyPath) ensureEventHistoryFile(this.options.historyPath);
	}

	private appendHistory(record: HistoryFields & { filename: string }): void {
		if (!this.options.historyPath) return;
		const { filename, ...rest } = record;
		const fullRecord: EventHistoryRecord = {
			ts: formatLocalTime(),
			eventName: eventNameFromFilename(filename),
			eventPath: resolve(this.eventsDir, filename),
			desk: this.options.desk,
			...rest,
		};
		if (!this.historyAppender?.tryAppend(fullRecord, "critical")) {
			log.logWarn("events.history.queue_full", "Event history write dropped while earlier writes drain");
		}
	}

	private appendEventHistory(
		filename: string,
		event: ScheduledEvent,
		action: EventHistoryAction,
		result: EventHistoryResult,
		extra: Partial<Omit<HistoryFields, "eventType" | "channelId" | "action" | "result">> = {},
	): void {
		this.appendHistory({
			filename,
			eventType: event.type,
			channelId: event.channelId,
			action,
			result,
			textPreview: truncateTextPreview(describeEventPayload(event)),
			...(event.type === "one-shot" ? { at: event.at } : {}),
			...(event.type === "periodic" ? { schedule: event.schedule } : {}),
			...extra,
		});
	}

	private debounce(filename: string, fn: () => void): void {
		const existing = this.debounceTimers.get(filename);
		if (existing) {
			clearTimeout(existing);
		}
		this.debounceTimers.set(
			filename,
			setTimeout(() => {
				this.debounceTimers.delete(filename);
				fn();
			}, DEBOUNCE_MS),
		);
	}

	private async scanExisting(): Promise<void> {
		let files: string[];
		try {
			files = readdirSync(this.eventsDir).filter((f) => f.endsWith(".json"));
		} catch (err) {
			log.logWarn("events.dir.read_failed", "Events directory read failed", { reason: String(err) });
			return;
		}

		for (let offset = 0; this.started && offset < files.length; offset += SCAN_CONCURRENCY) {
			await Promise.all(
				files.slice(offset, offset + SCAN_CONCURRENCY).map(async (filename) => {
					try {
						await this.handleFile(filename);
					} catch (err) {
						log.logWarn("events.file.restore_failed", "Event file restore failed", {
							reason: errorMessage(err),
							fields: { file: filename },
						});
					}
				}),
			);
		}
	}

	private reloadFile(filename: string): Promise<void> {
		// Serialize per filename with `scanExisting`/`handleFile` so an overlapping watch event or
		// on-demand trigger lookup cannot race an in-flight read.
		return this.fileQueue.run(filename, async () => {
			if (this.stopped) return;
			if (!existsSync(join(this.eventsDir, filename))) {
				this.handleDelete(filename);
				return;
			}
			if (this.knownFiles.has(filename)) this.cancelScheduled(filename);
			await this.loadFile(filename);
		});
	}

	private handleFileChange(filename: string): void {
		void this.reloadFile(filename).catch((err) => {
			log.logWarn("events.file.load_failed", "Event file load failed", {
				reason: errorMessage(err),
				fields: { file: filename },
			});
		});
	}

	private handleDelete(filename: string): void {
		this.fileStamps.delete(filename);
		this.clearInvalidMarker(filename);
		if (!this.knownFiles.has(filename)) return;

		log.logInfo(`Event file deleted: ${filename}`);
		this.cancelScheduled(filename);
		this.knownFiles.delete(filename);
		this.appendHistory({ filename, eventType: "unknown", action: "deleted", result: "ok" });
	}

	private bumpGeneration(filename: string): number {
		const next = (this.fileGeneration.get(filename) ?? 0) + 1;
		this.fileGeneration.set(filename, next);
		return next;
	}

	private stopScheduled(filename: string): boolean {
		this.bumpGeneration(filename);
		let stoppedAny = false;
		const timer = this.timers.get(filename);
		if (timer) {
			clearTimeout(timer);
			this.timers.delete(filename);
			stoppedAny = true;
		}
		const cron = this.crons.get(filename);
		if (cron) {
			cron.stop();
			this.crons.delete(filename);
			stoppedAny = true;
		}
		if (this.triggers.delete(eventNameFromFilename(filename))) {
			stoppedAny = true;
		}
		return stoppedAny;
	}

	private cancelScheduled(filename: string): void {
		if (this.stopScheduled(filename)) {
			this.appendHistory({
				filename,
				eventType: "unknown",
				action: "cancelled",
				result: "ok",
				reason: "event file changed or was removed",
			});
		}
	}

	private handleFile(filename: string): Promise<void> {
		return this.fileQueue.run(filename, () => this.loadFile(filename));
	}

	private async loadFile(filename: string): Promise<void> {
		const filePath = join(this.eventsDir, filename);
		const observedStamp = eventFileStamp(filePath);

		let event: ScheduledEvent | null = null;
		let lastError: Error | null = null;

		for (let i = 0; i < MAX_RETRIES; i++) {
			try {
				const content = await readFile(filePath, "utf-8");
				event = this.parseEvent(content, filename);
				break;
			} catch (err) {
				lastError = err instanceof Error ? err : new Error(String(err));
				if (i < MAX_RETRIES - 1) {
					await this.sleep(RETRY_BASE_MS * 2 ** i);
				}
			}
		}

		// `stop()` cannot cancel a load already past its `readFile`; a stopped watcher is never started
		// again (a reactivated desk gets a new one), so a load finishing late must not schedule a timer
		// or cron that nothing would ever stop.
		if (this.stopped) return;
		if (observedStamp) this.fileStamps.set(filename, observedStamp);
		else this.fileStamps.delete(filename);
		// Stop any prior timer/cron before re-evaluating or re-scheduling this filename, so even two
		// direct `handleFile` calls can never leave an orphan Cron or Timeout behind.
		this.stopScheduled(filename);

		if (!event) {
			log.logWarn("events.file.parse_failed", "Event file parse failed", {
				reason: lastError?.message,
				fields: { file: filename, attempts: MAX_RETRIES },
			});
			this.appendHistory({
				filename,
				eventType: "unknown",
				action: "invalid",
				result: "error",
				reason: lastError?.message ?? "Unknown event parse error",
			});
			this.markInvalid(filename, lastError?.message ?? "Unknown event parse error");
			return;
		}

		const rejection = this.admissionFailure(filename, event);
		if (rejection) {
			log.logWarn("events.file.rejected", "Event file rejected", { reason: rejection, fields: { file: filename } });
			this.appendEventHistory(filename, event, "invalid", "error", { reason: rejection });
			this.markInvalid(filename, rejection);
			return;
		}

		this.knownFiles.add(filename);
		this.clearInvalidMarker(filename);
		this.appendEventHistory(filename, event, "loaded", "ok");

		switch (event.type) {
			case "one-shot":
				await this.handleOneShot(filename, event);
				break;
			case "periodic":
				this.handlePeriodic(filename, event);
				break;
			case "trigger":
				this.triggers.set(eventNameFromFilename(filename), event);
				break;
		}
	}

	private parseEvent(content: string, filename: string): ScheduledEvent | null {
		return parseScheduledEventContent(content, filename);
	}

	/**
	 * The admission gate (spec 031, D4). `event_manage` applies the same rules first, but the
	 * events directory is agent-writable, so a file that arrived any other way is only ever
	 * stopped here. Returns the rejection reason, or undefined when the event may be scheduled.
	 */
	private admissionFailure(filename: string, event: ScheduledEvent): string | undefined {
		if (
			!this.knownFiles.has(filename) &&
			this.timers.size + this.crons.size + this.triggers.size >= MAX_EVENT_FILES
		) {
			return `Too many scheduled events (>= ${MAX_EVENT_FILES}); delete stale events before adding more.`;
		}
		try {
			validateScheduledEvent(event, {
				commandGuardConfig: this.commandGuardConfig,
				// A one-shot whose `at` has already passed is a legitimate post-restart recovery,
				// not a self-trigger, so the lead time only binds files written while this process
				// was running — which is exactly the case the guard exists for.
				enforceOneShotLead: this.wasWrittenAfterStart(filename),
			});
		} catch (error) {
			return errorMessage(error);
		}
		return undefined;
	}

	private wasWrittenAfterStart(filename: string): boolean {
		try {
			return statSync(join(this.eventsDir, filename)).mtimeMs >= this.startTime;
		} catch {
			return false;
		}
	}

	private async handleOneShot(filename: string, event: OneShotEvent): Promise<void> {
		const atTime = parseLocalTime(event.at);
		const now = Date.now();

		if (atTime === undefined) {
			log.logWarn("events.oneshot.invalid_time", "One-shot event time invalid", {
				fields: { file: filename, at: event.at },
			});
			this.appendEventHistory(filename, event, "invalid", "error", { reason: `Invalid one-shot time: ${event.at}` });
			this.markInvalid(filename, `Invalid one-shot time: ${event.at}`);
			return;
		}

		if (atTime <= now) {
			// A persisted dispatch turns a missed one-shot into a safe fire-once-now
			// recovery instead of silently discarding work after a process restart.
			log.logInfo(`Recovering past one-shot event now: ${filename}`);
			this.appendEventHistory(filename, event, "triggered", "ok", { reason: "one-shot recovered after due time" });
			await this.execute(filename, event, true, new Date(), this.fileGeneration.get(filename));
			return;
		}

		const delay = atTime - now;
		if (delay > MAX_ONE_SHOT_DELAY_MS) {
			log.logWarn("events.oneshot.too_far", "One-shot event exceeds the maximum delay; use a periodic event", {
				fields: { file: filename, at: event.at },
			});
			this.appendEventHistory(filename, event, "skipped", "skipped", {
				reason: `One-shot event exceeds maximum supported delay: ${event.at}`,
			});
			this.markInvalid(filename, `One-shot event exceeds maximum supported delay: ${event.at}`);
			return;
		}

		log.logInfo(`Scheduling one-shot event: ${filename} in ${Math.round(delay / 1000)}s`);
		this.appendEventHistory(filename, event, "scheduled", "ok", {
			nextRunAt: formatLocalTime(new Date(atTime)),
		});

		const expectedGen = this.fileGeneration.get(filename);
		const timer = setTimeout(async () => {
			this.timers.delete(filename);
			try {
				log.logInfo(`Executing one-shot event: ${filename}`);
				this.appendEventHistory(filename, event, "triggered", "ok");
				await this.execute(filename, event, true, new Date(), expectedGen);
			} catch (err) {
				log.logWarn("events.oneshot.failed", "One-shot event execution failed", {
					reason: String(err),
					fields: { file: filename },
				});
				this.appendEventHistory(filename, event, "skipped", "error", {
					reason: errorMessage(err),
				});
			}
		}, delay);

		this.stopScheduled(filename);
		this.timers.set(filename, timer);
	}

	private handlePeriodic(filename: string, event: PeriodicEvent): void {
		this.stopScheduled(filename);
		try {
			const expectedGen = this.fileGeneration.get(filename);
			const cron = new Cron(event.schedule, { protect: true, catch: true }, async () => {
				try {
					log.logInfo(`Executing periodic event: ${filename}`);
					this.appendEventHistory(filename, event, "triggered", "ok");
					// Croner exposes the callback start time, which distinguishes live occurrences.
					await this.execute(filename, event, false, cron.currentRun() ?? new Date(), expectedGen);
				} catch (err) {
					log.logWarn("events.periodic.failed", "Periodic event execution failed", {
						reason: String(err),
						fields: { file: filename },
					});
					this.appendEventHistory(filename, event, "skipped", "error", {
						reason: errorMessage(err),
					});
				}
			});

			this.crons.set(filename, cron);

			const next = cron.nextRun();
			log.logInfo(`Scheduled periodic event: ${filename}, next run: ${next?.toISOString() ?? "unknown"}`);
			this.appendEventHistory(filename, event, "scheduled", "ok", next ? { nextRunAt: formatLocalTime(next) } : {});
		} catch (err) {
			log.logWarn("events.periodic.invalid_cron", "Periodic event cron invalid", {
				reason: String(err),
				fields: { file: filename, schedule: event.schedule },
			});
			this.appendEventHistory(filename, event, "invalid", "error", {
				reason: `Invalid cron schedule: ${event.schedule}\n${String(err)}`,
			});
			this.markInvalid(filename, `Invalid cron schedule: ${event.schedule}\n${String(err)}`);
		}
	}

	private async execute(
		filename: string,
		event: ScheduledEvent,
		deleteAfter: boolean = true,
		occurrence: Date = new Date(),
		expectedGen?: number,
	): Promise<void> {
		if (!this.admits(filename, event, deleteAfter, expectedGen)) return;
		if (event.preAction) {
			try {
				this.appendEventHistory(filename, event, "pre_action_started", "ok", {
					preAction: {
						type: event.preAction.type,
						command: event.preAction.command,
						timeoutMs: event.preAction.timeout ?? DEFAULT_PRE_ACTION_TIMEOUT_MS,
					},
				});
				const result = await this.runPreAction(event.preAction, filename);
				this.appendEventHistory(filename, event, "pre_action_passed", "ok", {
					preAction: {
						type: event.preAction.type,
						command: event.preAction.command,
						timeoutMs: event.preAction.timeout ?? DEFAULT_PRE_ACTION_TIMEOUT_MS,
						exitCode: result.exitCode,
						durationMs: result.durationMs,
					},
				});
			} catch (err) {
				const reason = errorMessage(err);
				log.logInfo(`Pre-action gate blocked event: ${filename} (${reason})`);
				const actionResult = err instanceof EventPreActionError ? err : undefined;
				this.appendEventHistory(
					filename,
					event,
					actionResult?.kind === "failed" ? "pre_action_failed" : "pre_action_blocked",
					actionResult?.kind === "failed" ? "error" : "skipped",
					{
						reason,
						preAction: {
							type: event.preAction.type,
							command: event.preAction.command,
							timeoutMs: event.preAction.timeout ?? DEFAULT_PRE_ACTION_TIMEOUT_MS,
							...(actionResult?.exitCode !== undefined ? { exitCode: actionResult.exitCode } : {}),
							...(actionResult?.durationMs !== undefined ? { durationMs: actionResult.durationMs } : {}),
						},
					},
				);
				if (deleteAfter && this.isGenerationCurrent(filename, expectedGen)) this.deleteFile(filename);
				return;
			}
			// The gate can run for minutes; the desk may have gone dormant, edited, or lost this channel meanwhile.
			if (!this.admits(filename, event, deleteAfter, expectedGen)) return;
		}

		if (event.task) {
			await this.spawnTaskInstance(filename, event, event.task, deleteAfter, occurrence, expectedGen);
			return;
		}

		let scheduleInfo: string;
		switch (event.type) {
			case "one-shot":
				scheduleInfo = event.at;
				break;
			case "periodic":
				scheduleInfo = event.schedule;
				break;
			case "trigger":
				scheduleInfo = event.trigger.auth;
				break;
		}

		// The [SILENT] protocol only makes sense for periodic wakes, so it rides the
		// periodic trigger rather than the always-on system prompt (spec 026 §7.3).
		const periodicContract =
			event.type === "periodic"
				? " This is a periodic runtime wake. If it produces no user-visible change or result, reply with exactly [SILENT]."
				: "";
		const message = `[EVENT:${filename}:${event.type}:${scheduleInfo}] ${event.text ?? ""}${periodicContract}`;

		// Create synthetic ChannelEvent
		const syntheticEvent: WakeEvent = {
			source: "wake",
			channelId: event.channelId,
			producer: "EVENT",
			text: message,
			ts: Date.now().toString(),
			dispatchId: eventDispatchId(this.options.desk, filename, event, occurrence),
			desk: this.options.desk,
		};

		const outcome = this.options.dispatch
			? await this.options.dispatch(syntheticEvent)
			: this.sink.enqueueEvent(syntheticEvent);

		if (outcome === true || outcome === "delivered") {
			this.appendEventHistory(filename, event, "enqueued", "ok", { queue: { accepted: true } });
			if (deleteAfter && this.isGenerationCurrent(filename, expectedGen)) this.deleteFile(filename);
			return;
		}

		if (outcome === "queued") {
			this.appendEventHistory(filename, event, "queued", "ok", {
				reason: "persisted_pending",
				queue: { accepted: false },
			});
			if (deleteAfter && this.isGenerationCurrent(filename, expectedGen)) this.deleteFile(filename);
			return;
		}

		if (outcome === "not_accepted" || outcome === "exhausted") {
			log.logWarn("events.enqueue.rejected", "Event not accepted by durable dispatch", {
				fields: { file: filename, outcome },
			});
			this.appendEventHistory(filename, event, "dispatch_failed", "error", {
				reason: outcome,
				queue: { accepted: false },
			});
			if (deleteAfter && outcome === "exhausted") {
				this.markInvalid(
					filename,
					`Durable dispatch exhausted retries at ${new Date().toISOString()}; this occurrence was not delivered.`,
				);
			}
			return;
		}

		// Direct sink queue full (no durable outbox): do not silently drop. Periodic events fire
		// again on their next tick; one-shot events keep the source file with a visible error marker.
		log.logWarn("events.enqueue.queue_full", "Event not enqueued: channel queue full", {
			fields: { file: filename },
		});
		this.appendEventHistory(filename, event, "queue_full", "error", {
			reason: "channel queue full",
			queue: { accepted: false },
		});
		if (deleteAfter) {
			this.markInvalid(
				filename,
				`Event queue was full at ${new Date().toISOString()}; this occurrence was not delivered.`,
			);
		}
	}

	private isGenerationCurrent(filename: string, expectedGen?: number): boolean {
		return expectedGen === undefined || this.fileGeneration.get(filename) === expectedGen;
	}

	/** Whether the watcher may still act on an occurrence; records a skip when blocked. */
	private admits(filename: string, event: ScheduledEvent, deleteAfter: boolean, expectedGen?: number): boolean {
		if (this.stopped || !this.isGenerationCurrent(filename, expectedGen)) return false;
		if (event.task && this.options.isTasksEnabled?.() === false) {
			this.appendEventHistory(filename, event, "skipped", "skipped", {
				reason: "tasks_disabled",
			});
			// A one-shot has no next occurrence: keep the file with a marker, as a full queue or disabled transport does.
			if (deleteAfter) {
				this.markInvalid(
					filename,
					`Background tasks are disabled (tools.tasks.enabled is false); this occurrence (${new Date().toISOString()}) was skipped.`,
				);
			}
			return false;
		}
		const bound = event.task ? true : this.options.isBound(event.channelId);
		if (bound && this.options.isReachable(event.channelId)) return true;
		this.appendEventHistory(filename, event, "skipped", "skipped", {
			reason: bound ? "channel_unavailable" : "channel_not_bound",
		});
		// A one-shot has no next occurrence: keep the file with a marker, as a full queue does.
		const why = bound ? "its transport is switched off in config.jsonc" : `not bound to desk ${this.options.desk}`;
		if (deleteAfter) {
			this.markInvalid(
				filename,
				`Delivery channel ${event.channelId}: ${why}; this occurrence (${new Date().toISOString()}) was skipped.`,
			);
		}
		return false;
	}

	/**
	 * Deliver a template event: ask the runtime for a fresh task instance (spec 052, D2). The
	 * occurrence is the one this trigger was *due* for — a one-shot's `at`, a periodic's cron tick —
	 * so a post-restart replay of the same occurrence lands on the same instance instead of making a
	 * second one.
	 */
	private async spawnTaskInstance(
		filename: string,
		event: ScheduledEvent,
		template: TaskCreateInput,
		deleteAfter: boolean,
		occurrence: Date,
		expectedGen?: number,
	): Promise<void> {
		const spawn = this.options.spawnTask;
		const due = event.type === "one-shot" ? new Date(parseLocalTime(event.at) ?? occurrence.getTime()) : occurrence;
		try {
			if (!spawn) throw new Error("this runtime cannot create task instances");
			const result = await spawn({
				eventName: eventNameFromFilename(filename),
				desk: this.options.desk,
				channelId: event.channelId,
				template,
				occurrence: due,
			});
			const delivered = result.outcome === "spawned";
			this.appendEventHistory(filename, event, delivered ? "enqueued" : "skipped", "ok", {
				reason:
					result.outcome === "spawned"
						? `spawned task ${result.id}`
						: result.outcome === "exists"
							? `task ${result.id} already exists for this occurrence`
							: `previous instance ${result.id} is still running`,
			});
			if (deleteAfter && this.isGenerationCurrent(filename, expectedGen)) this.deleteFile(filename);
		} catch (err) {
			const reason = errorMessage(err);
			log.logWarn("events.task_spawn.failed", "Task spawn for event failed", {
				reason: reason,
				fields: { file: filename },
			});
			this.appendEventHistory(filename, event, "skipped", "error", { reason });
			if (deleteAfter) {
				this.markInvalid(filename, `Could not create the task instance at ${new Date().toISOString()}: ${reason}`);
			}
		}
	}

	private async runPreAction(
		action: EventAction,
		filename: string,
	): Promise<{ exitCode: number; durationMs: number }> {
		const startedAt = Date.now();
		if (this.commandGuardConfig?.enabled) {
			const guardResult = guardCommand(action.command, this.commandGuardConfig);
			if (!guardResult.allowed) {
				log.logWarn("events.preaction.blocked", "Event pre-action blocked by guard", {
					reason: guardResult.reason,
					fields: { file: filename },
				});
				throw new EventPreActionError("blocked", `guard: ${guardResult.reason}`, {
					durationMs: Date.now() - startedAt,
				});
			}
		}

		const timeoutMs = action.timeout ?? DEFAULT_PRE_ACTION_TIMEOUT_MS;
		const timeoutSeconds = Math.max(1, Math.ceil(timeoutMs / 1000));
		let result: ExecResult;
		try {
			result = await this.executor.exec(action.command, {
				timeout: timeoutSeconds,
				...(this.options.cwd ? { cwd: this.options.cwd } : {}),
			});
		} catch (err) {
			throw new EventPreActionError("failed", errorMessage(err), {
				durationMs: Date.now() - startedAt,
			});
		}
		if (result.code !== 0) {
			throw new EventPreActionError("blocked", `exit ${result.code}`, {
				exitCode: result.code,
				durationMs: Date.now() - startedAt,
			});
		}
		return { exitCode: result.code, durationMs: Date.now() - startedAt };
	}

	private deleteFile(filename: string): void {
		const filePath = join(this.eventsDir, filename);
		try {
			unlinkSync(filePath);
		} catch (err) {
			if (err instanceof Error && "code" in err && err.code !== "ENOENT") {
				log.logWarn("events.file.delete_failed", "Event file delete failed", {
					reason: String(err),
					fields: { file: filename },
				});
			}
		}
		this.clearInvalidMarker(filename);
		this.fileStamps.delete(filename);
		this.knownFiles.delete(filename);
		this.appendHistory({
			filename,
			eventType: "unknown",
			action: "deleted",
			result: "ok",
		});
	}

	private getInvalidMarkerPath(filename: string): string {
		return join(this.eventsDir, `${filename}.error.txt`);
	}

	private markInvalid(filename: string, message: string): void {
		try {
			writeFileAtomicallySync(
				this.getInvalidMarkerPath(filename),
				[`timestamp: ${formatLocalTime()}`, `file: ${filename}`, "", message.trim()].join("\n"),
			);
		} catch (err) {
			log.logWarn("events.marker.write_failed", "Event error marker write failed", {
				reason: String(err),
				fields: { file: filename },
			});
		}
		this.knownFiles.add(filename);
	}

	private clearInvalidMarker(filename: string): void {
		const markerPath = this.getInvalidMarkerPath(filename);
		try {
			unlinkSync(markerPath);
		} catch (err) {
			if (err instanceof Error && "code" in err && err.code !== "ENOENT") {
				log.logWarn("events.marker.delete_failed", "Event error marker delete failed", {
					reason: String(err),
					fields: { file: filename },
				});
			}
		}
	}

	private sleep(ms: number): Promise<void> {
		return new Promise((resolve) => setTimeout(resolve, ms));
	}
}

/** Create the events watcher of one desk: it watches `<deskDir>/events/` (spec 058, D14). */
export function createEventsWatcher(
	input: EventsWatcherOptions & {
		deskDir: string;
		sink: ChannelEventSink;
		executor: Executor;
		commandGuardConfig?: SecurityConfig["commandGuard"];
	},
): EventsWatcher {
	const { deskDir, sink, executor, commandGuardConfig, ...options } = input;
	return new EventsWatcher(join(deskDir, "events"), sink, executor, commandGuardConfig, {
		...options,
		cwd: options.cwd ?? deskDir,
	});
}
