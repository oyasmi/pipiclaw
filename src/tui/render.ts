/**
 * Draws a Response's event stream on the terminal. The stream is the Web API's
 * Responses events; this turns them into the transcript calls a `Frontend` offers — a progress
 * line per tool call, compact reasoning preview, live activity stage labels, then the final
 * answer — with the TUI's response mode (`--final` / `Ctrl-O`) deciding how much is shown.
 */
import { describeToolCall } from "../tools/contract/presentation.js";
import type { TranscriptRenderer } from "./frontend.js";

/** The terminal's output presets: show streamed progress before the answer, or only the final answer. */
export type TuiResponseMode = "progress" | "final";

export interface DeliveryTraits {
	progressStyle: "progress" | "none";
	finalDelivery: "stream" | "final";
}

export function traitsOf(mode: TuiResponseMode): DeliveryTraits {
	return {
		progressStyle: mode === "final" ? "none" : "progress",
		finalDelivery: mode === "final" ? "final" : "stream",
	};
}

/** The parts of a Response event the terminal reads (the SDK's union is much wider). */
export interface StreamEvent {
	type: string;
	sequence_number?: number;
	delta?: string;
	item?: {
		id?: string;
		type?: string;
		name?: string;
		arguments?: string;
		status?: string;
		phase?: string;
		summary?: Array<{ text?: string }>;
		content?: Array<{ type?: string; text?: string }>;
		error?: { content?: string } | null;
		/** Pipiclaw's extensions: a tool failure worded for the user; the level of runtime commentary. */
		pipiclaw_failure?: string;
		pipiclaw_level?: "error" | "warning" | "notice";
		pipiclaw_private_input?: { requestId?: string; purpose?: string; resolvedPath?: string };
	};
	response?: {
		status?: string;
		error?: { message?: string } | null;
		incomplete_details?: { reason?: string } | null;
	};
	error?: { message?: string };
	message?: string;
}

type ProgressKind = "tool" | "thinking" | "error" | "assistant";

const MAX_REASONING_LINE_CHARS = 140;

function truncateInline(text: string, maxChars: number): string {
	const chars = Array.from(text);
	if (chars.length <= maxChars) return text;
	return `${chars
		.slice(0, maxChars - 1)
		.join("")
		.trimEnd()}…`;
}

/** One line, prefixed by what kind of entry it is; `""` when there is nothing to show. */
function progressLine(kind: ProgressKind, text: string): string {
	const normalized = text
		.replace(/\uFFFC/g, "")
		.replace(/\r/g, "")
		.replace(/\n+/g, " ")
		.trim();
	if (!normalized) return "";
	switch (kind) {
		case "tool":
			return `➜ ${normalized}`;
		case "thinking":
			return `✦ ${truncateInline(normalized, MAX_REASONING_LINE_CHARS)}`;
		case "error":
			return `✕ ${normalized}`;
		case "assistant":
			return normalized;
	}
}

function parseArguments(text: string | undefined): unknown {
	try {
		return text ? JSON.parse(text) : {};
	} catch {
		return {};
	}
}

const textOf = (content: Array<{ text?: string }> | undefined): string =>
	(content ?? []).map((part) => part.text ?? "").join("");

export class EventRenderer {
	private lastAnswer = "";
	private answered = false;

	constructor(
		private readonly out: TranscriptRenderer,
		private traits: DeliveryTraits,
	) {}

	setTraits(traits: DeliveryTraits): void {
		this.traits = traits;
	}

	handle(event: StreamEvent): void {
		switch (event.type) {
			case "response.created":
				this.lastAnswer = "";
				this.answered = false;
				this.out.setActivity?.("思考中");
				return;
			case "response.in_progress":
				this.out.setActivity?.("思考中");
				return;
			case "response.reasoning_summary_text.delta":
				this.out.setActivity?.("深度思考中");
				return;
			case "response.output_item.added":
				if (event.item?.type === "mcp_call") {
					const description = describeToolCall(event.item.name ?? "", parseArguments(event.item.arguments));
					this.progress("tool", description);
					this.out.setActivity?.(description);
				} else if (event.item?.type === "reasoning") {
					this.out.setActivity?.("深度思考中");
				}
				return;
			case "response.output_text.delta":
				this.out.setActivity?.("生成回复中");
				if (this.traits.finalDelivery === "stream" && !this.answered && event.delta) {
					this.out.streamText?.(event.delta);
				}
				return;
			case "response.output_item.done":
				this.itemDone(event.item);
				return;
			case "response.completed":
				this.out.setActivity?.(undefined);
				// Final-only mode shows the answer only now, in place of any progress.
				if (this.traits.finalDelivery === "final" && this.lastAnswer && !this.answered) {
					this.out.clearProgress();
					this.out.showFinal(this.lastAnswer);
					this.answered = true;
				}
				return;
			case "response.failed":
				this.out.clearProgress();
				this.out.setActivity?.(undefined);
				this.out.showNotice(`✕ ${event.response?.error?.message ?? "处理失败。"}`);
				return;
			case "response.incomplete":
				this.out.setActivity?.(undefined);
				return;
			case "error":
				// An `error` inside a response's stream carries `sequence_number` and is immediately
				// followed by `response.failed` with the same message; only show standalone rejections here.
				if (event.sequence_number === undefined) {
					this.out.showNotice(`✕ ${event.error?.message ?? event.message ?? "请求失败。"}`);
				}
				return;
		}
	}

	private itemDone(item: StreamEvent["item"]): void {
		if (!item) return;
		if (item.type === "mcp_call") {
			// A failed call the model is expected to correct stays out of sight; only a failure worded
			// for the user (a guard refusal) is shown, as on every other channel.
			if (item.status === "failed" && item.pipiclaw_failure) this.progress("error", item.pipiclaw_failure);
			if (item.pipiclaw_private_input) {
				const purpose = item.pipiclaw_private_input.purpose?.trim() || "私密内容";
				const target = item.pipiclaw_private_input.resolvedPath?.trim();
				const targetNote = target ? ` → ${target}` : "";
				this.out.showNotice(
					`🔒 收到私密录入请求「${purpose}」${targetNote}；请在 Web 工作台完成录入，或在本机直接写入目标文件。`,
				);
			}
			this.out.setActivity?.("思考中");
		} else if (item.type === "reasoning") {
			this.progress("thinking", textOf(item.summary));
		} else if (item.type === "message") {
			const text = textOf(item.content);
			if (item.phase === "commentary") {
				this.commentary(text, item.pipiclaw_level);
			} else if (text.trim()) {
				this.lastAnswer = text;
				if (this.traits.finalDelivery === "stream") {
					this.out.showFinal(text);
					this.answered = true;
				}
			}
		}
	}

	private commentary(text: string, level: "error" | "warning" | "notice" | undefined): void {
		switch (level) {
			case undefined:
				this.progress("assistant", text);
				return;
			case "error":
				this.progress("error", text);
				return;
			case "warning":
				if (this.traits.progressStyle !== "none") this.progress("error", text);
				else this.out.showNotice(`⚠️ ${text}`);
				return;
			case "notice":
				this.out.showNotice(text);
				return;
		}
	}

	private progress(kind: ProgressKind, text: string): void {
		if (this.traits.progressStyle === "none" || this.answered) return;
		const line = progressLine(kind, text);
		if (line) this.out.appendProgress(line);
	}
}
