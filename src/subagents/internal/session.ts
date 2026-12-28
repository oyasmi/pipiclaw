/**
 * Internal sub-agent transcript persistence (`<artifactDir>/session.jsonl`), live mid-run steer
 * handles, and the internal-only `report_parent` progress tool.
 */
import { existsSync } from "node:fs";
import { appendFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { AgentEvent, AgentMessage, AgentTool } from "@earendil-works/pi-agent-core";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import * as log from "../../log.js";
import { writeFileAtomically } from "../../shared/atomic-file.js";
import { RecoverableToolError } from "../../shared/recoverable-error.js";
import { errorMessage } from "../../shared/text-utils.js";
import type { SubAgentRunManager } from "../runs.js";
import type { SubAgentWorker } from "../types.js";
import { trimToCompletedTurnBoundary } from "./fork.js";

export const INTERNAL_SESSION_FILENAME = "session.jsonl";
export const INTERNAL_PROMPT_FILENAME = "prompt.txt";
export const INTERNAL_SYSTEM_PROMPT_FILENAME = "system-prompt.txt";
export const MAX_REPORT_PARENT_CALLS = 3;

export function internalSessionPathOf(artifactDir: string): string {
	return join(artifactDir, INTERNAL_SESSION_FILENAME);
}

export async function persistInternalPrompt(artifactDir: string, prompt: string): Promise<void> {
	if (!prompt.trim()) return;
	await writeFileAtomically(join(artifactDir, INTERNAL_PROMPT_FILENAME), `${prompt.trimEnd()}\n`).catch((error) => {
		log.logWarn("subagent.session.prompt_failed", "Internal prompt persist failed", {
			reason: errorMessage(error),
			fields: { artifactDir },
		});
	});
}

export async function persistInternalSystemPrompt(artifactDir: string, systemPrompt: string): Promise<void> {
	if (!systemPrompt) return;
	await writeFileAtomically(join(artifactDir, INTERNAL_SYSTEM_PROMPT_FILENAME), systemPrompt).catch((error) => {
		log.logWarn("subagent.session.system_prompt_failed", "Internal system prompt persist failed", {
			reason: errorMessage(error),
			fields: { artifactDir },
		});
	});
}

export async function loadInternalSystemPrompt(artifactDir: string): Promise<string | undefined> {
	try {
		return await readFile(join(artifactDir, INTERNAL_SYSTEM_PROMPT_FILENAME), "utf-8");
	} catch {
		return undefined;
	}
}

/**
 * Open `<artifactDir>/session.jsonl` using SDK `SessionManager`, optionally seeding initial
 * messages (from `fork: true` or a cold `follow_up` resume), and attach incremental persistence
 * for every completed message emitted by `worker`.
 */
export function attachInternalSessionPersistence(params: {
	artifactDir: string;
	workingDirectory: string;
	worker: SubAgentWorker;
	seedMessages?: readonly AgentMessage[];
}): { sessionPath: string; flush: () => void; detach: () => void } {
	const sessionPath = internalSessionPathOf(params.artifactDir);
	const persisted = new WeakSet<object>();
	let sm: SessionManager | undefined;
	try {
		sm = SessionManager.open(sessionPath, params.artifactDir, params.workingDirectory);
		if (params.seedMessages && params.seedMessages.length > 0) {
			for (const msg of params.seedMessages) {
				appendSafe(sm, msg, persisted);
			}
		}
	} catch (error) {
		log.logWarn("subagent.session.open_failed", "Internal session open failed", {
			reason: errorMessage(error),
			fields: { sessionPath },
		});
	}

	const unsub = sm
		? params.worker.subscribe((event: AgentEvent) => {
				if (event.type === "message_end" && sm) {
					appendSafe(sm, event.message, persisted);
				}
			})
		: () => {};

	const flush = () => {
		if (!sm) return;
		for (const msg of params.worker.state.messages) {
			appendSafe(sm, msg, persisted);
		}
	};

	return {
		sessionPath,
		flush,
		detach: () => {
			flush();
			unsub();
		},
	};
}

function appendSafe(sm: SessionManager, msg: AgentMessage, persisted: WeakSet<object>): void {
	if (!msg || typeof msg !== "object" || persisted.has(msg)) return;
	persisted.add(msg);
	try {
		sm.appendMessage(msg as Parameters<SessionManager["appendMessage"]>[0]);
	} catch {
		// Non-fatal: an unrecognized custom message shape must never crash settlement.
	}
}

/** Load a previously persisted internal sub-agent transcript for cold `follow_up` resumption. */
export function loadInternalSessionMessages(artifactDir: string, workingDirectory: string): AgentMessage[] | undefined {
	const sessionPath = internalSessionPathOf(artifactDir);
	if (!existsSync(sessionPath)) return undefined;
	try {
		const sm = SessionManager.open(sessionPath, artifactDir, workingDirectory);
		const messages = trimToCompletedTurnBoundary(sm.buildSessionContext().messages);
		return messages.length > 0 ? messages : undefined;
	} catch (error) {
		log.logWarn("subagent.session.load_failed", "Internal session load failed", {
			reason: errorMessage(error),
			fields: { sessionPath },
		});
		return undefined;
	}
}

function extractUserMessageText(message: AgentMessage): string | undefined {
	if (!message || typeof message !== "object" || !("role" in message) || message.role !== "user") {
		return undefined;
	}
	const content = "content" in message ? message.content : undefined;
	if (typeof content === "string") {
		const trimmed = content.trim();
		return trimmed || undefined;
	}
	if (!Array.isArray(content)) return undefined;
	const parts: string[] = [];
	for (const block of content) {
		if (block && typeof block === "object" && "type" in block && block.type === "text" && "text" in block) {
			if (typeof block.text === "string" && block.text.trim()) {
				parts.push(block.text);
			}
		}
	}
	const joined = parts.join("\n").trim();
	return joined || undefined;
}

/**
 * Best-effort read-only fallback for settled internal runs that predate `prompt.txt`: extracts the
 * last non-empty user prompt (or the first when only one exists) from `<artifactDir>/session.jsonl`.
 */
export function extractPromptFromInternalSession(artifactDir: string, workingDirectory: string): string | undefined {
	const sessionPath = internalSessionPathOf(artifactDir);
	if (!existsSync(sessionPath)) return undefined;
	try {
		const sm = SessionManager.open(sessionPath, artifactDir, workingDirectory);
		const messages = sm.buildSessionContext().messages;
		// For forked or resumed sessions, the run's own task prompt is the last user turn; for fresh
		// single-task runs there is only one user turn, so taking the last user message works in both cases.
		for (let i = messages.length - 1; i >= 0; i--) {
			const text = extractUserMessageText(messages[i]!);
			if (text) return text;
		}
		return undefined;
	} catch {
		return undefined;
	}
}

export async function appendSteerAuditEvent(artifactDir: string, text: string): Promise<void> {
	const line = `${JSON.stringify({ type: "follow_up.steer", ts: new Date().toISOString(), text })}\n`;
	await appendFile(join(artifactDir, "events.jsonl"), line, "utf-8").catch(() => undefined);
}

// ---- Internal-only `report_parent` tool (zero main-chat schema cost) -----------------------

const reportParentSchema = Type.Object({
	summary: Type.String({
		description:
			"Concise key finding, blocker, or decision request to share with the parent agent without ending your run.",
	}),
	urgent: Type.Optional(
		Type.Boolean({
			description:
				"When true (default), notifies the parent agent immediately (for blockers or decisions that change next steps). When false, records a non-waking progress note included in your final summary.",
		}),
	),
});

export function createReportParentTool(params: {
	runManager: SubAgentRunManager;
	runId: string;
}): AgentTool<typeof reportParentSchema> {
	let count = 0;
	return {
		name: "report_parent",
		label: "report_parent",
		description: `Share a concise mid-run update or blocker without ending your run (max ${MAX_REPORT_PARENT_CALLS} calls per run). Use urgent=true (default) only for blockers or decisions where early parent steering helps; urgent=false records a quiet summary note without waking the parent.`,
		parameters: reportParentSchema,
		execute: async (_toolCallId, { summary, urgent }) => {
			const trimmed = summary.trim();
			if (!trimmed) {
				throw new RecoverableToolError("report_parent requires a non-empty summary.");
			}
			if (count >= MAX_REPORT_PARENT_CALLS) {
				throw new RecoverableToolError(
					`report_parent limit reached (max ${MAX_REPORT_PARENT_CALLS} updates per run). Include remaining details in your final answer.`,
				);
			}
			count++;
			const outcome = await params.runManager.dispatchMidRunUpdate(params.runId, count, trimmed, urgent !== false);
			const text =
				outcome.status === "dispatched"
					? `Urgent update #${count}/${MAX_REPORT_PARENT_CALLS} dispatched to parent agent. Continue your work; if the parent steers you, it will arrive on a subsequent step.`
					: outcome.status === "recorded"
						? `Progress update #${count}/${MAX_REPORT_PARENT_CALLS} recorded for final summary (parent was not woken). Continue your work and include key conclusions in your final answer.`
						: `Update #${count}/${MAX_REPORT_PARENT_CALLS} could not be delivered (run closing or notifications unavailable); continue and include key findings in your final answer.`;
			return {
				content: [{ type: "text", text }],
				details: { status: outcome.status, delivered: outcome.status === "dispatched", seq: count },
			};
		},
	};
}
