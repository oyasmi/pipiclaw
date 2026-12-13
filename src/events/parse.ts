/**
 * Parsing a scheduled-event definition file into a `ScheduledEvent`: the payload (text or task
 * template), the optional pre-action gate and the schedule. Pure — the watcher owns reading files.
 */
import { errorMessage } from "../shared/text-utils.js";
import { isPlainObject } from "../shared/type-guards.js";
import { normalizeTaskBudget, validateTaskContractInput } from "../tasks/contract-input.js";
import { parseRepairInput } from "../tasks/repair.js";
import type { EventAction, EventPayload, ScheduledEvent } from "./types.js";
import { EventDefinitionError } from "./validation.js";

/** The one-line description of what an event delivers, for history records and listings. */
export function describeEventPayload(event: Pick<ScheduledEvent, "text" | "task">): string {
	return event.task ? `任务模板：${event.task.title}` : (event.text ?? "");
}

function readRequiredString(data: Record<string, unknown>, field: string, filename: string): string {
	const value = data[field];
	if (typeof value !== "string" || value.trim().length === 0) {
		throw new EventDefinitionError(
			"missing-field",
			`Missing required fields (type, channelId, and text or task) in ${filename}`,
		);
	}
	return value;
}

/** `text` xor `task`: a chat message, or a template for a task instance (spec 052, D2). */
function parsePayload(data: Record<string, unknown>, filename: string): EventPayload {
	const hasText = typeof data.text === "string" && data.text.trim().length > 0;
	const hasTask = data.task !== undefined;
	if (hasText === hasTask) {
		throw new EventDefinitionError(
			"payload",
			`An event needs exactly one of 'text' (a chat message) or 'task' (a task template) in ${filename}`,
		);
	}
	if (hasText) return { text: data.text as string };
	try {
		if (isPlainObject(data.task) && data.task.repair !== undefined) {
			if (Object.keys(data.task).some((k) => k !== "repair" && k !== "budget"))
				throw new Error("Use only repair and optional budget for an automatic repair.");
			if (
				!isPlainObject(data.task.repair) ||
				Object.keys(data.task.repair).some((k) => k !== "source" && k !== "tests")
			)
				throw new Error("Repair only accepts source and tests.");
			const repair = parseRepairInput(data.task.repair);
			const budget = normalizeTaskBudget(data.task.budget);
			return {
				task: {
					title: `回归检查 ${repair.source}`,
					goal: "检查已提交版本，仅为可复现的断言失败生成隔离补丁。",
					dod: "- [ ] 原有测试全部通过，或基线无需修复",
					repair,
					budget,
				},
			};
		}
		const task = validateTaskContractInput(data.task);
		if (task.mode === "optimize" || task.optimize !== undefined) {
			throw new Error(
				'mode "optimize" is not supported in scheduled event templates; create optimize tasks directly via task_create after pre-flight baseline verification.',
			);
		}
		return { task };
	} catch (error) {
		throw new EventDefinitionError("task-template", `Invalid 'task' template in ${filename}: ${errorMessage(error)}`);
	}
}

function parsePreAction(data: Record<string, unknown>, filename: string): EventAction | undefined {
	if (!data.preAction) return undefined;
	if (!isPlainObject(data.preAction)) {
		throw new EventDefinitionError("pre-action", `Invalid 'preAction' field in ${filename}, expected an object`);
	}

	const action = data.preAction;
	if (action.type !== "bash") {
		throw new EventDefinitionError(
			"pre-action",
			`Unsupported preAction type '${String(action.type)}' in ${filename}, only 'bash' is supported`,
		);
	}
	if (typeof action.command !== "string" || action.command.trim().length === 0) {
		throw new EventDefinitionError("pre-action", `Missing or empty 'preAction.command' in ${filename}`);
	}
	if (action.timeout !== undefined && action.timeoutMs !== undefined && action.timeout !== action.timeoutMs) {
		throw new EventDefinitionError(
			"pre-action",
			`Conflicting 'preAction.timeout' and 'preAction.timeoutMs' in ${filename}; specify timeoutMs only`,
		);
	}
	const rawTimeout = action.timeout ?? action.timeoutMs;
	if (rawTimeout !== undefined) {
		if (typeof rawTimeout !== "number" || !Number.isFinite(rawTimeout) || rawTimeout <= 0) {
			throw new EventDefinitionError(
				"pre-action",
				`Invalid 'preAction.timeout' in ${filename}, expected a positive millisecond value`,
			);
		}
	}

	return {
		type: "bash",
		command: action.command,
		...(typeof rawTimeout === "number" ? { timeout: rawTimeout } : {}),
	};
}

export function parseScheduledEventContent(content: string, filename: string): ScheduledEvent {
	let data: unknown;
	try {
		data = JSON.parse(content);
	} catch (error) {
		throw new EventDefinitionError("malformed", `Invalid JSON in ${filename}: ${errorMessage(error)}`);
	}
	if (!isPlainObject(data)) {
		throw new EventDefinitionError(
			"missing-field",
			`Missing required fields (type, channelId, and text or task) in ${filename}`,
		);
	}

	const type = readRequiredString(data, "type", filename);
	const channelId = readRequiredString(data, "channelId", filename);
	const payload = parsePayload(data, filename);
	const preAction = parsePreAction(data, filename);
	if (payload.task?.repair && preAction)
		throw new EventDefinitionError("task-template", "Repair events do not accept preAction.");

	switch (type) {
		// Removed in spec 031 (D4): an event that fires the moment it is written is a
		// self-triggering loop with no gate in front of it, and nothing in the runtime produced
		// one. Rejecting it here — rather than only in `event_manage` — is what makes the guard
		// enforced, since the events directory is agent-writable.
		case "immediate":
			throw new EventDefinitionError(
				"immediate",
				`Immediate events are no longer supported (${filename}); do the work in the current turn, ` +
					"or schedule a one-shot at least 2 minutes out via event_manage.",
			);

		case "one-shot": {
			if (typeof data.at !== "string" || data.at.trim().length === 0) {
				throw new EventDefinitionError("missing-field", `Missing 'at' field for one-shot event in ${filename}`);
			}
			return { type, channelId, ...payload, at: data.at, ...(preAction ? { preAction } : {}) };
		}

		case "periodic": {
			if (typeof data.schedule !== "string" || data.schedule.trim().length === 0) {
				throw new EventDefinitionError(
					"missing-field",
					`Missing 'schedule' field for periodic event in ${filename}`,
				);
			}
			return {
				type,
				channelId,
				...payload,
				schedule: data.schedule,
				...(preAction ? { preAction } : {}),
			};
		}

		default:
			throw new EventDefinitionError("unknown-type", `Unknown event type '${type}' in ${filename}`);
	}
}

/**
 * Stable, provenance-derived dispatch id (spec 031, D1).
 *
 * The identity of a wake is its *occurrence*, never the moment it happened to be executed.
 * A one-shot keyed on its own `at` therefore lands on the same durable record whether it
 * arrives via the outbox retry or via the post-restart file recovery path, so the two
 * independent retry systems can no longer deliver the same occurrence twice. A live periodic
 * occurrence is keyed on Croner's callback start time, so its durable outbox retries collapse
 * while the next callback produces a genuinely new record.
 */
