import { existsSync } from "node:fs";
import { readdir, readFile, unlink } from "node:fs/promises";
import { basename, join } from "node:path";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { Type } from "typebox";
import type { TriggerEndpointInfo } from "../channel/transport.js";
import { resolveEventPath } from "../events/commands.js";
import { describeEventPayload, parseScheduledEventContent } from "../events/parse.js";
import type { ScheduledEvent, TriggerConfig, TriggerEvent } from "../events/types.js";
import { EventValidationError, MAX_EVENT_FILES, validateScheduledEvent } from "../events/validation.js";
import type { SecurityConfig } from "../security/types.js";
import { writeFileAtomically } from "../shared/atomic-file.js";
import { RecoverableToolError } from "../shared/recoverable-error.js";
import { clipText, errorMessage } from "../shared/text-utils.js";
import type { TaskCreateInput } from "../tasks/contract-input.js";

const eventDefinitionSchema = Type.Object({
	type: Type.Union([Type.Literal("one-shot"), Type.Literal("periodic"), Type.Literal("trigger")]),
	text: Type.Optional(Type.String({ description: "Reminder message." })),
	task: Type.Optional(
		Type.Object(
			{
				title: Type.String(),
				goal: Type.String(),
				dod: Type.String({ description: "Markdown checklist." }),
				mode: Type.Optional(
					Type.Union([Type.Literal("standard"), Type.Literal("compete"), Type.Literal("evolve")]),
				),
				items: Type.Optional(Type.Array(Type.Object({ text: Type.String() }))),
				budget: Type.Optional(
					Type.Object({
						steps: Type.Optional(Type.Integer({ minimum: 1 })),
						usd: Type.Optional(Type.Number()),
					}),
				),
			},
			{ description: "Task template. Provide text or task." },
		),
	),
	at: Type.Optional(Type.String({ description: "one-shot ISO time+offset (2m–24.8d)." })),
	schedule: Type.Optional(Type.String({ description: "periodic 5-field cron (host TZ)." })),
	trigger: Type.Optional(
		Type.Object(
			{
				auth: Type.Optional(Type.Union([Type.Literal("webapi"), Type.Literal("hmac-sha256")])),
				secretEnv: Type.Optional(Type.String({ description: "Env var name for hmac-sha256." })),
				signatureHeader: Type.Optional(Type.String()),
				dedupeHeader: Type.Optional(Type.String()),
				dedupeField: Type.Optional(Type.String()),
				dedupeWindowSec: Type.Optional(Type.Integer({ minimum: 10, maximum: 86_400 })),
				cooldownSec: Type.Optional(Type.Integer({ minimum: 0, maximum: 86_400 })),
			},
			{ description: "trigger auth/dedupe (default webapi)." },
		),
	),
	preAction: Type.Optional(
		Type.Object({
			type: Type.Literal("bash"),
			command: Type.String({ description: "Exit 0 fires; nonzero skips." }),
			timeoutMs: Type.Optional(Type.Integer({ minimum: 1 })),
		}),
	),
});

const eventManageSchema = Type.Object({
	action: Type.Union([
		Type.Literal("list"),
		Type.Literal("show"),
		Type.Literal("create"),
		Type.Literal("update"),
		Type.Literal("delete"),
	]),
	name: Type.Optional(Type.String({ description: "Event stem (req. except list)." })),
	definition: Type.Optional(eventDefinitionSchema),
});

export type EventManageAction = "list" | "show" | "create" | "update" | "delete";
export type EventDefinitionInput = {
	type: "one-shot" | "periodic" | "trigger" | "immediate";
	text?: string;
	task?: TaskCreateInput;
	at?: string;
	schedule?: string;
	trigger?: Partial<TriggerConfig> & Record<string, unknown>;
	preAction?: { type: "bash"; command: string; timeoutMs?: number; timeout?: number };
};

export interface EventManageListEntry {
	name: string;
	line: string;
	parsed: boolean;
}

export interface EventManageResult {
	action: EventManageAction;
	name?: string;
	path?: string;
	eventType?: ScheduledEvent["type"];
	channelId?: string;
	bytesWritten?: number;
	deleted?: boolean;
	count?: number;
	names?: string[];
	notice: string;
}

export interface EventManageRequest {
	action: EventManageAction;
	name?: string;
	definition?: EventDefinitionInput;
}

export interface EventManageToolOptions {
	/** Events belong to the desk: they live in `<deskDir>/events/`. */
	deskDir: string;
	/** The current channel: a created event delivers here; an update keeps the event's own delivery channel. */
	channelId: string;
	tasksEnabled: boolean;
	commandGuardConfig: SecurityConfig["commandGuard"];
	/** Reachable inbound trigger listeners in this runtime (`{}` when webapi is disabled; omitted in standalone calls). */
	triggerEndpoints?: TriggerEndpointInfo;
}

function formatTriggerIngressSummary(deskName: string, endpoints: TriggerEndpointInfo): string {
	const parts: string[] = [];
	if (endpoints.socketPath) {
		parts.push(`local socket ${endpoints.socketPath} (no signature needed)`);
	}
	if (endpoints.tcpBaseUrl) {
		parts.push(`TCP ${endpoints.tcpBaseUrl}/v1/triggers/${deskName}/<name>`);
	}
	if (parts.length === 0) {
		return "Trigger ingress: unavailable (channels.webapi is disabled in this runtime).";
	}
	const tcpOffNote = endpoints.tcpBaseUrl ? "" : " (TCP is off; remote webhooks require channels.webapi.tcp)";
	return `Trigger ingress: ${parts.join("; ")}${tcpOffNote}.`;
}

function formatTriggerEndpointHint(
	deskName: string,
	eventName: string,
	event: TriggerEvent,
	endpoints?: TriggerEndpointInfo,
): string {
	const path = `/v1/triggers/${deskName}/${eventName}`;
	const authDesc = `auth=${event.trigger.auth}${event.trigger.secretEnv ? `, secretEnv=${event.trigger.secretEnv}` : ""}`;
	const parts = [`Endpoint: POST ${path} (${authDesc}).`];
	if (endpoints) {
		if (endpoints.socketPath) {
			parts.push(`Local socket (no signature needed): ${endpoints.socketPath}.`);
		}
		if (endpoints.tcpBaseUrl) {
			parts.push(`TCP: ${endpoints.tcpBaseUrl}${path}.`);
		}
		if (!endpoints.socketPath && !endpoints.tcpBaseUrl) {
			parts.push(
				"Warning: channels.webapi is disabled in this runtime, so inbound HTTP triggers cannot be received until webapi is enabled.",
			);
		} else if (!endpoints.tcpBaseUrl && event.trigger.auth === "hmac-sha256") {
			parts.push(
				"Note: channels.webapi.tcp is not configured; only local socket requests can reach this trigger until TCP is enabled.",
			);
		}
	}
	if (
		event.trigger.auth === "hmac-sha256" &&
		event.trigger.secretEnv &&
		!process.env[event.trigger.secretEnv]?.trim()
	) {
		parts.push(
			`Note: env var ${event.trigger.secretEnv} is currently unset in this daemon process (TCP HMAC requests will fail closed until set; local socket bypasses HMAC).`,
		);
	}
	return ` ${parts.join(" ")}`;
}

function parseAction(action: string): EventManageAction {
	if (action === "list" || action === "show" || action === "create" || action === "update" || action === "delete") {
		return action;
	}
	throw new RecoverableToolError('Unsupported event action. Use "list", "show", "create", "update", or "delete".');
}

/**
 * One line per event of this desk; unparseable files are listed and flagged so the model can still
 * clean them up, and an event delivering to another of the desk's channels says so.
 */
async function listDeskEvents(options: EventManageToolOptions): Promise<EventManageListEntry[]> {
	const dir = join(options.deskDir, "events");
	if (!existsSync(dir)) return [];
	const filenames = (await readdir(dir)).filter((filename) => filename.endsWith(".json")).sort();
	const entries: EventManageListEntry[] = [];
	for (const filename of filenames) {
		const name = filename.slice(0, -".json".length);
		let event: ScheduledEvent;
		try {
			event = parseScheduledEventContent(await readFile(join(dir, filename), "utf-8"), filename);
		} catch (error) {
			entries.push({ name, parsed: false, line: `- ${name} ⚠ 无法解析：${errorMessage(error)}` });
			continue;
		}
		const when =
			event.type === "one-shot"
				? `at ${event.at}`
				: event.type === "periodic"
					? event.schedule
					: `webhook (${event.trigger.auth})`;
		const pre = event.preAction ? " (preAction)" : "";
		const elsewhere = event.channelId === options.channelId ? "" : ` (delivers to ${event.channelId})`;
		const text = clipText(describeEventPayload(event), 80, { collapseWhitespace: true });
		entries.push({ name, parsed: true, line: `- ${name} [${event.type}] ${when}${pre}${elsewhere} — ${text}` });
	}
	return entries;
}

/**
 * Validate an agent-supplied event definition and return the normalized, typed event.
 * Rejects immediate events, near-term one-shots, high-frequency periodics, guard-blocked
 * preActions, and cross-channel channelIds. The returned event is what gets persisted, so
 * the file on disk is exactly what was validated.
 *
 * `deliveryChannelId` is never taken from the model: a create delivers to the calling channel, an
 * update keeps the channel the event already delivers to, whoever edits it.
 *
 * The scheduling rules themselves live in `events/validation.ts` and are re-applied by
 * the watcher (spec 031, D4); this layer only adds tool-specific framing (the delivery channel,
 * and turning validation failures into recoverable tool errors the model can retry).
 */
function validateDefinition(
	definition: EventDefinitionInput,
	name: string,
	options: EventManageToolOptions,
	deliveryChannelId: string,
): ScheduledEvent {
	if (definition.type === "immediate") {
		throw new RecoverableToolError(
			"event_manage cannot create or update immediate events (self-triggering loop guard); " +
				"do the work in the current turn instead.",
		);
	}
	if (definition.type === "one-shot" && !definition.at?.trim()) {
		throw new RecoverableToolError('A one-shot event needs "at" (a local time 2 minutes to ~24.8 days out).');
	}
	if (definition.type === "periodic" && !definition.schedule?.trim()) {
		throw new RecoverableToolError('A periodic event needs "schedule" (a 5-field cron expression).');
	}

	if (
		definition.preAction?.timeoutMs !== undefined &&
		definition.preAction.timeout !== undefined &&
		definition.preAction.timeoutMs !== definition.preAction.timeout
	) {
		throw new RecoverableToolError(
			"Conflicting preAction.timeoutMs and preAction.timeout; pass only preAction.timeoutMs (in milliseconds).",
		);
	}
	const preActionTimeoutMs = definition.preAction?.timeoutMs ?? definition.preAction?.timeout;

	// Assemble the on-disk shape. `channelId` is bound here, never taken from the model; the
	// preAction timeout field is `timeout` (ms) on disk but `timeoutMs` in the schema so the unit
	// is unambiguous (fix plan §3.6).
	const onDisk: Record<string, unknown> = {
		type: definition.type,
		channelId: deliveryChannelId,
		// Both are passed through when both are given: the parser rejects "text and task" with a
		// message that says why, which a silent preference for one of them would hide.
		...(definition.text !== undefined ? { text: definition.text } : {}),
		...(definition.task ? { task: definition.task } : {}),
		...(definition.type === "one-shot"
			? { at: definition.at }
			: definition.type === "periodic"
				? { schedule: definition.schedule }
				: { trigger: definition.trigger ?? { auth: "webapi" } }),
		...(definition.preAction
			? {
					preAction: {
						type: "bash",
						command: definition.preAction.command,
						...(preActionTimeoutMs !== undefined ? { timeout: preActionTimeoutMs } : {}),
					},
				}
			: {}),
	};

	// Both the parse and the schedule validation become recoverable: a missing/malformed field is
	// something the model can fix itself, and `parseScheduledEventContent` used to throw a plain
	// Error that bypassed the recoverable wrapper (fix plan §3.6).
	let event: ScheduledEvent;
	try {
		event = parseScheduledEventContent(JSON.stringify(onDisk), `${name}.json`);
	} catch (error) {
		throw new RecoverableToolError(`Invalid event definition: ${errorMessage(error)}`);
	}
	try {
		validateScheduledEvent(event, { commandGuardConfig: options.commandGuardConfig });
	} catch (error) {
		if (error instanceof EventValidationError && error.recoverable) {
			throw new RecoverableToolError(error.message);
		}
		throw error;
	}
	return event;
}

async function readEvent(eventPath: string, name: string): Promise<ScheduledEvent> {
	let existing: ScheduledEvent;
	try {
		existing = parseScheduledEventContent(await readFile(eventPath, "utf-8"), `${name}.json`);
	} catch (error) {
		const message = errorMessage(error);
		throw new RecoverableToolError(
			`Existing event "${name}" could not be parsed (${message}), so its delivery channel is unknown; ` +
				'delete it (action "delete") and create it again.',
		);
	}
	return existing;
}

async function countEventFiles(dir: string): Promise<number> {
	if (!existsSync(dir)) return 0;
	const filenames = await readdir(dir);
	return filenames.filter((filename) => filename.endsWith(".json")).length;
}

export async function manageEvent(
	options: EventManageToolOptions,
	request: EventManageRequest,
): Promise<EventManageResult> {
	if (request.action === "list") {
		const entries = await listDeskEvents(options);
		const deskName = basename(options.deskDir).replace(/^desk-/, "");
		const baseNotice =
			entries.length === 0 ? "No scheduled events in this desk." : entries.map((entry) => entry.line).join("\n");
		const notice = options.triggerEndpoints
			? `${baseNotice}\n${formatTriggerIngressSummary(deskName, options.triggerEndpoints)}`
			: baseNotice;
		return {
			action: "list",
			count: entries.length,
			names: entries.map((entry) => entry.name),
			notice,
		};
	}

	if (!request.name || request.name.trim().length === 0) {
		throw new RecoverableToolError(`${request.action} requires a non-empty event name.`);
	}
	const { eventName, eventPath } = resolveEventPath(options.deskDir, request.name);
	const eventsDir = join(options.deskDir, "events");

	if (request.action === "show") {
		if (!existsSync(eventPath)) {
			throw new RecoverableToolError(`Event "${eventName}" does not exist. Use action "list" to see what's here.`);
		}
		const existing = await readEvent(eventPath, eventName);
		const shown =
			existing.preAction?.timeout !== undefined
				? {
						...existing,
						preAction: {
							type: existing.preAction.type,
							command: existing.preAction.command,
							timeoutMs: existing.preAction.timeout,
						},
					}
				: existing;
		return {
			action: "show",
			name: eventName,
			path: eventPath,
			eventType: existing.type,
			channelId: existing.channelId,
			notice: JSON.stringify(shown, null, 2),
		};
	}

	if (request.action === "delete") {
		await unlink(`${eventPath}.error.txt`).catch(() => undefined);
		if (!existsSync(eventPath)) {
			return {
				action: "delete",
				name: eventName,
				path: eventPath,
				deleted: false,
				notice: `事件 \`${eventName}\` 不存在，无需删除。`,
			};
		}
		await unlink(eventPath);
		return {
			action: "delete",
			name: eventName,
			path: eventPath,
			deleted: true,
			notice: `已删除事件 \`${eventName}\`。`,
		};
	}

	if (
		!request.definition ||
		!request.definition.type ||
		(!request.definition.text?.trim() && !request.definition.task)
	) {
		throw new RecoverableToolError(
			`${request.action} requires a definition with "type" and either "text" or "task".`,
		);
	}

	if (request.action === "create") {
		if (existsSync(eventPath)) {
			throw new RecoverableToolError(`Event "${eventName}" already exists; use action "update" to replace it.`);
		}
		if ((await countEventFiles(eventsDir)) >= MAX_EVENT_FILES) {
			throw new RecoverableToolError(
				`Too many event files (>= ${MAX_EVENT_FILES}) in this desk's events/; clean up stale events before creating more.`,
			);
		}
	} else if (!existsSync(eventPath)) {
		throw new RecoverableToolError(`Event "${eventName}" does not exist; use action "create" to add it.`);
	}

	// An update keeps the delivery channel of the event it replaces. A file that no longer parses
	// (e.g. a legacy immediate event) has none to keep: `readEvent` points the model at delete + create.
	const deliveryChannelId =
		request.action === "create" ? options.channelId : (await readEvent(eventPath, eventName)).channelId;
	const event = validateDefinition(request.definition, eventName, options, deliveryChannelId);
	const content = `${JSON.stringify(event, null, 2)}\n`;
	await writeFileAtomically(eventPath, content);

	const deskName = basename(options.deskDir).replace(/^desk-/, "");
	const triggerHint =
		event.type === "trigger" ? formatTriggerEndpointHint(deskName, eventName, event, options.triggerEndpoints) : "";

	return {
		action: request.action,
		name: eventName,
		path: eventPath,
		eventType: event.type,
		channelId: event.channelId,
		bytesWritten: Buffer.byteLength(content, "utf-8"),
		notice:
			`已${request.action === "create" ? "创建" : "更新"} ${event.type} 事件 \`${eventName}\`。${triggerHint}` +
			(event.task && !options.tasksEnabled
				? "后台任务当前已关闭，请在触发前启用 tools.tasks.enabled，否则本次会跳过，不会创建任务。"
				: ""),
	};
}

export function createEventManageTool(options: EventManageToolOptions): AgentTool<typeof eventManageSchema> {
	return {
		name: "event_manage",
		label: "event_manage",
		description:
			"Manage desk events. For a known-time reminder call create directly (type=one-shot, text, at with offset). Confirm after success. Read event-scheduling.md for periodic, trigger, preAction, task templates, or update (show first).",
		parameters: eventManageSchema,
		execute: async (
			_toolCallId: string,
			args: {
				action: string;
				name?: string;
				definition?: EventDefinitionInput;
			},
		) => {
			const result = await manageEvent(options, {
				action: parseAction(args.action),
				name: args.name,
				definition: args.definition,
			});
			let text = result.notice;
			if (result.action !== "list" && result.action !== "show") {
				const fields = [
					`name=${result.name}`,
					result.eventType && `type=${result.eventType}`,
					result.channelId && `channel=${result.channelId}`,
					result.deleted !== undefined && `deleted=${result.deleted}`,
				].filter(Boolean);
				text += ` (${fields.join(", ")})`;
			}
			return {
				content: [{ type: "text", text }],
				details: { ...result },
			};
		},
	};
}
