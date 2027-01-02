/**
 * A Response while it is alive: its state machine, the items it has
 * produced so far, and the log of events a stream replays. Everything that reaches a client —
 * the final JSON, an SSE stream, a WebSocket, a resumed background stream — is read from here.
 */
import type {
	ResponseOutputItem,
	ResponseOutputMessage,
	ResponseReasoningItem,
	ResponseStatus,
	ResponseStreamEvent,
	ResponseUsage,
} from "openai/resources/responses/responses";
import type { PrivateInputToolMeta } from "../channel/private-input.js";
import * as log from "../log.js";
import { errorMessage } from "../shared/text-utils.js";
import type { ConsolePipiclawUsage } from "./console/workbench-types.js";
import { newId } from "./ids.js";
import { MAX_TOOL_OUTPUT_CHARS } from "./limits.js";
import { isTerminal, nowSeconds, type ResponseRecord, toApiResponse } from "./response-record.js";

/**
 * Pipiclaw's additions to the Responses items, for a client that shows what the user is meant to
 * see: `pipiclaw_failure` is a tool failure worded for the user (a failed call without it is
 * something the model corrects on its own), `pipiclaw_level` marks runtime-authored commentary.
 */
type McpCallItem = Extract<ResponseOutputItem, { type: "mcp_call" }> & {
	pipiclaw_failure?: string;
	pipiclaw_diff?: string;
	pipiclaw_private_input?: PrivateInputToolMeta;
	pipiclaw_duration_ms?: number;
};
type FinalAnswerMessageItem = ResponseOutputMessage & {
	pipiclaw_level?: CommentaryLevel;
	pipiclaw_usage?: ConsolePipiclawUsage;
};
export type CommentaryLevel = "error" | "warning" | "notice";
export interface PipiclawAttachmentInfo {
	id: string;
	fileName: string;
	kind: "image" | "file";
	mimeType: string;
	bytes: number;
	url: string;
	relativeSourcePath?: string;
}
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
/** An event before it is given its place in the log. */
type PendingEvent = DistributiveOmit<ResponseStreamEvent, "sequence_number">;
export type LoggedEvent = ResponseStreamEvent;

const SERVER_LABEL = "pipiclaw";

export interface ResponseSubscriber {
	onEvent(event: LoggedEvent): void;
	/** The response has reached a terminal state and every event has been delivered. */
	onEnd(): void;
}

export type LiveEventMode = "none" | "stream" | "replay";

export interface LiveResponseHooks {
	/** Called with the record at creation and when the response ends; failures are logged, never thrown. */
	persist(record: ResponseRecord): Promise<void>;
	/** Called once, when the response reaches a terminal state. */
	onTerminal?(live: LiveResponse): void;
	/** Called once a non-replayable response is terminal and has no further subscribers to serve. */
	onReleased?(live: LiveResponse): void;
}

export class LiveResponse {
	private readonly log: LoggedEvent[] = [];
	/** Events produced before the response was announced; they follow `response.created` in the log. */
	private readonly deferred: PendingEvent[] = [];
	private announced = false;
	private nextSequence = 0;
	private consumed = false;
	private released = false;
	private readonly eventMode: LiveEventMode;
	/** Created with `background` and `stream`: a client may resume the stream while the log is kept. */
	readonly replayable: boolean;
	/** Created on a Web Console WS connection that detaches rather than cancels on disconnect. */
	readonly detachable: boolean;
	private readonly subscribers = new Set<ResponseSubscriber>();
	private readonly toolItems = new Map<string, number>();
	private readonly toolStartedAt = new Map<string, number>();
	private startedAtMs = Date.now();
	private streamingReasoning?: { index: number; item: ResponseReasoningItem; text: string };
	private streamingMessage?: {
		index: number;
		item: ResponseOutputMessage & { pipiclaw_level?: CommentaryLevel };
		text: string;
	};
	private readonly ended: Promise<void>;
	private resolveEnded!: () => void;
	private persisting: Promise<void> = Promise.resolve();

	constructor(
		readonly record: ResponseRecord,
		private readonly hooks: LiveResponseHooks,
		replayable: boolean | LiveEventMode = "stream",
		options?: { detachable?: boolean },
	) {
		this.eventMode =
			replayable === true || replayable === "replay" ? "replay" : replayable === "none" ? "none" : "stream";
		this.replayable = this.eventMode === "replay";
		this.detachable = Boolean(options?.detachable);
		this.ended = new Promise((resolve) => {
			this.resolveEnded = resolve;
		});
	}

	get id(): string {
		return this.record.id;
	}

	get status(): ResponseStatus {
		return this.record.status;
	}

	get terminal(): boolean {
		return isTerminal(this.record.status);
	}

	/** Resolves once the response has reached a terminal state. */
	whenEnded(): Promise<void> {
		return this.ended;
	}

	/** Resolves once the last snapshot has been written (tests and shutdown). */
	whenPersisted(): Promise<void> {
		return this.persisting;
	}

	snapshot() {
		return toApiResponse(this.record);
	}

	// ---- lifecycle -------------------------------------------------------------------------

	/**
	 * Make the response visible: `response.created` (and `queued` or `in_progress`) open the log,
	 * and whatever the turn already produced follows. Nothing is stored or announced before this.
	 */
	announce(initial: "queued" | "in_progress"): void {
		if (this.announced) return;
		if (!this.terminal) this.record.status = initial;
		this.announced = true;
		const skeleton = toApiResponse(this.record, { skeleton: initial });
		this.commit({ type: "response.created", response: skeleton });
		this.commit(
			initial === "queued"
				? { type: "response.queued", response: skeleton }
				: { type: "response.in_progress", response: skeleton },
		);
		for (const pending of this.deferred.splice(0)) this.commit(pending);
		this.save();
	}

	/** A queued response whose turn begins. */
	start(): void {
		if (this.record.status !== "queued") return;
		this.startedAtMs = Date.now();
		this.record.status = "in_progress";
		// Only emit when transitioning an already-announced `queued` response; if not announced yet,
		// `announce("in_progress")` will emit the single `response.in_progress` event itself.
		if (this.announced) {
			this.emit({ type: "response.in_progress", response: toApiResponse(this.record, { skeleton: "in_progress" }) });
		}
	}

	complete(usage: ResponseUsage, turnUsage?: ConsolePipiclawUsage): void {
		if (this.terminal) return;
		this.closeDanglingCalls();
		const durationMs = Math.max(0, Date.now() - this.startedAtMs);
		const attachedUsage: ConsolePipiclawUsage | undefined =
			turnUsage !== undefined
				? { ...turnUsage, durationMs: turnUsage.durationMs ?? durationMs }
				: durationMs > 0
					? {
							inputTokens: usage.input_tokens,
							outputTokens: usage.output_tokens,
							...(usage.input_tokens_details.cached_tokens > 0
								? { cacheReadTokens: usage.input_tokens_details.cached_tokens }
								: {}),
							totalTokens: usage.total_tokens,
							durationMs,
						}
					: undefined;
		if (attachedUsage) {
			for (let i = this.record.output.length - 1; i >= 0; i--) {
				const candidate = this.record.output[i];
				if (candidate?.type === "message" && candidate.phase === "final_answer") {
					(candidate as FinalAnswerMessageItem).pipiclaw_usage = attachedUsage;
					break;
				}
			}
		}
		this.record.status = "completed";
		this.record.usage = usage;
		this.record.completed_at = nowSeconds();
		this.emit({ type: "response.completed", response: this.snapshot() });
		this.settle();
	}

	fail(message: string, usage?: ResponseUsage): void {
		if (this.terminal) return;
		this.closeDanglingCalls();
		this.record.status = "failed";
		this.record.error = { code: "server_error", message };
		if (usage) this.record.usage = usage;
		this.record.completed_at = nowSeconds();
		this.emit({ type: "error", code: "server_error", message, param: null });
		this.emit({ type: "response.failed", response: this.snapshot() });
		this.settle();
	}

	/** The response stopped before it was done (steering took over): `incomplete` with the reason. */
	incomplete(reason: string, usage?: ResponseUsage): void {
		if (this.terminal) return;
		this.closeDanglingCalls();
		this.record.status = "incomplete";
		this.record.incomplete_details = { reason };
		if (usage) this.record.usage = usage;
		this.record.completed_at = nowSeconds();
		this.emit({ type: "response.incomplete", response: this.snapshot() });
		this.settle();
	}

	/**
	 * Cancelled by the caller. The API has no event for it: the stream ends where it is, and the
	 * outcome is read from the response object. Returns whether anything changed.
	 */
	cancel(): boolean {
		if (this.terminal) return false;
		this.markDanglingCallsIncomplete();
		this.record.status = "cancelled";
		this.record.completed_at = null;
		this.settle();
		this.endSubscribers();
		return true;
	}

	// ---- items -----------------------------------------------------------------------------

	/** A tool call begins: an `mcp_call` item, in progress, with its arguments. */
	beginToolCall(callId: string, name: string, args: unknown): void {
		if (this.terminal || this.toolItems.has(callId)) return;
		const item: McpCallItem = {
			id: newId("mcp"),
			type: "mcp_call",
			server_label: SERVER_LABEL,
			name,
			arguments: JSON.stringify(args ?? {}) ?? "{}",
			status: "in_progress",
			output: null,
			error: null,
		};
		const index = this.record.output.push(item) - 1;
		this.toolItems.set(callId, index);
		this.toolStartedAt.set(callId, Date.now());
		this.emit({ type: "response.output_item.added", output_index: index, item: structuredClone(item) });
		this.emit({
			type: "response.mcp_call_arguments.done",
			output_index: index,
			item_id: item.id,
			arguments: item.arguments,
		});
		this.emit({ type: "response.mcp_call.in_progress", output_index: index, item_id: item.id });
	}

	endToolCall(
		callId: string,
		ok: boolean,
		output: string,
		failure?: string,
		diff?: string,
		privateInput?: PrivateInputToolMeta,
	): void {
		const index = this.toolItems.get(callId);
		if (index === undefined || this.terminal) return;
		this.toolItems.delete(callId);
		const startedAt = this.toolStartedAt.get(callId);
		this.toolStartedAt.delete(callId);
		const item = this.record.output[index] as McpCallItem;
		const text = output.length > MAX_TOOL_OUTPUT_CHARS ? `${output.slice(0, MAX_TOOL_OUTPUT_CHARS)}…` : output;
		item.output = text;
		item.status = ok ? "completed" : "failed";
		item.error = ok ? null : { type: "mcp_tool_execution_error", content: text };
		if (startedAt !== undefined) item.pipiclaw_duration_ms = Math.max(0, Date.now() - startedAt);
		if (!ok && failure) item.pipiclaw_failure = failure;
		if (ok && diff) item.pipiclaw_diff = diff;
		if (ok && privateInput) item.pipiclaw_private_input = privateInput;
		this.emit({
			type: ok ? "response.mcp_call.completed" : "response.mcp_call.failed",
			output_index: index,
			item_id: item.id,
		});
		this.emit({ type: "response.output_item.done", output_index: index, item: structuredClone(item) });
	}

	/** Stream an incremental reasoning delta before the reasoning block finishes. */
	appendReasoning(delta: string): void {
		if (this.terminal || !delta) return;
		if (!this.streamingReasoning) {
			if (!delta.trim()) return;
			const item: ResponseReasoningItem = { id: newId("rs"), type: "reasoning", summary: [], status: "in_progress" };
			const index = this.record.output.push(item) - 1;
			this.streamingReasoning = { index, item, text: "" };
			this.emit({ type: "response.output_item.added", output_index: index, item: structuredClone(item) });
			this.emit({
				type: "response.reasoning_summary_part.added",
				output_index: index,
				item_id: item.id,
				summary_index: 0,
				part: { type: "summary_text", text: "" },
			});
		}
		const active = this.streamingReasoning;
		active.text += delta;
		this.emit({
			type: "response.reasoning_summary_text.delta",
			output_index: active.index,
			item_id: active.item.id,
			summary_index: 0,
			delta,
		});
	}

	/** The model's reasoning, as a reasoning item with a one-part summary. */
	addReasoning(text: string): void {
		if (this.terminal) return;
		if (this.streamingReasoning) {
			const active = this.streamingReasoning;
			this.streamingReasoning = undefined;
			const finalText = text.trim() ? text : active.text;
			this.emit({
				type: "response.reasoning_summary_text.done",
				output_index: active.index,
				item_id: active.item.id,
				summary_index: 0,
				text: finalText,
			});
			const part = { type: "summary_text" as const, text: finalText };
			this.emit({
				type: "response.reasoning_summary_part.done",
				output_index: active.index,
				item_id: active.item.id,
				summary_index: 0,
				part,
			});
			active.item.summary = [part];
			active.item.status = "completed";
			this.emit({
				type: "response.output_item.done",
				output_index: active.index,
				item: structuredClone(active.item),
			});
			return;
		}
		if (!text.trim()) return;
		const item: ResponseReasoningItem = { id: newId("rs"), type: "reasoning", summary: [], status: "in_progress" };
		const index = this.record.output.push(item) - 1;
		this.emit({ type: "response.output_item.added", output_index: index, item: structuredClone(item) });
		this.emit({
			type: "response.reasoning_summary_part.added",
			output_index: index,
			item_id: item.id,
			summary_index: 0,
			part: { type: "summary_text", text: "" },
		});
		this.emit({
			type: "response.reasoning_summary_text.delta",
			output_index: index,
			item_id: item.id,
			summary_index: 0,
			delta: text,
		});
		this.emit({
			type: "response.reasoning_summary_text.done",
			output_index: index,
			item_id: item.id,
			summary_index: 0,
			text,
		});
		const part = { type: "summary_text" as const, text };
		this.emit({
			type: "response.reasoning_summary_part.done",
			output_index: index,
			item_id: item.id,
			summary_index: 0,
			part,
		});
		item.summary = [part];
		item.status = "completed";
		this.emit({ type: "response.output_item.done", output_index: index, item: structuredClone(item) });
	}

	/** Stream an incremental assistant text delta before the message finishes. */
	appendText(delta: string): void {
		if (this.terminal || !delta) return;
		if (!this.streamingMessage) {
			if (!delta.trim()) return;
			const id = newId("msg");
			const item: ResponseOutputMessage & { pipiclaw_level?: CommentaryLevel } = {
				id,
				type: "message",
				role: "assistant",
				status: "in_progress",
				phase: "final_answer",
				content: [],
			};
			const index = this.record.output.push(item) - 1;
			this.streamingMessage = { index, item, text: "" };
			this.emit({ type: "response.output_item.added", output_index: index, item: structuredClone(item) });
			this.emit({
				type: "response.content_part.added",
				output_index: index,
				item_id: id,
				content_index: 0,
				part: { type: "output_text", text: "", annotations: [] },
			});
		}
		const active = this.streamingMessage;
		active.text += delta;
		this.emit({
			type: "response.output_text.delta",
			output_index: active.index,
			item_id: active.item.id,
			content_index: 0,
			delta,
			logprobs: [],
		});
	}

	/** A finished assistant message: commentary between tool calls, or the final answer. */
	addMessage(phase: "commentary" | "final_answer", text: string, level?: CommentaryLevel): void {
		if (this.terminal) return;
		if (level === undefined && this.streamingMessage) {
			const active = this.streamingMessage;
			this.streamingMessage = undefined;
			const finalText = text.trim() ? text : active.text;
			active.item.phase = phase;
			this.emit({
				type: "response.output_text.done",
				output_index: active.index,
				item_id: active.item.id,
				content_index: 0,
				text: finalText,
				logprobs: [],
			});
			const part = { type: "output_text" as const, text: finalText, annotations: [] };
			this.emit({
				type: "response.content_part.done",
				output_index: active.index,
				item_id: active.item.id,
				content_index: 0,
				part,
			});
			active.item.content = [part];
			active.item.status = "completed";
			this.emit({
				type: "response.output_item.done",
				output_index: active.index,
				item: structuredClone(active.item),
			});
			return;
		}
		if (!text.trim()) return;
		const id = newId("msg");
		const empty: ResponseOutputMessage & { pipiclaw_level?: CommentaryLevel } = {
			id,
			type: "message",
			role: "assistant",
			status: "in_progress",
			phase,
			content: [],
			...(level ? { pipiclaw_level: level } : {}),
		};
		const index = this.record.output.push(empty) - 1;
		this.emit({ type: "response.output_item.added", output_index: index, item: structuredClone(empty) });
		this.emit({
			type: "response.content_part.added",
			output_index: index,
			item_id: id,
			content_index: 0,
			part: { type: "output_text", text: "", annotations: [] },
		});
		this.emit({
			type: "response.output_text.delta",
			output_index: index,
			item_id: id,
			content_index: 0,
			delta: text,
			logprobs: [],
		});
		this.emit({
			type: "response.output_text.done",
			output_index: index,
			item_id: id,
			content_index: 0,
			text,
			logprobs: [],
		});
		const part = { type: "output_text" as const, text, annotations: [] };
		this.emit({ type: "response.content_part.done", output_index: index, item_id: id, content_index: 0, part });
		empty.content = [part];
		empty.status = "completed";
		this.emit({ type: "response.output_item.done", output_index: index, item: structuredClone(empty) });
	}

	/**
	 * Attach a persisted outbound media item (`send_media`) to this live response.
	 * Emitted as a standard `commentary` assistant message carrying `pipiclaw_attachment` metadata
	 * so OpenAI Responses SDK clients ignore unknown fields cleanly while Web Console renders rich cards.
	 */
	addAttachment(attachment: PipiclawAttachmentInfo): void {
		if (this.terminal) return;
		const id = newId("msg");
		const text = `[附件: ${attachment.fileName}]`;
		const item: ResponseOutputMessage & { pipiclaw_attachment?: PipiclawAttachmentInfo } = {
			id,
			type: "message",
			role: "assistant",
			status: "in_progress",
			phase: "commentary",
			content: [],
			pipiclaw_attachment: attachment,
		};
		const index = this.record.output.push(item) - 1;
		this.emit({ type: "response.output_item.added", output_index: index, item: structuredClone(item) });
		this.emit({
			type: "response.content_part.added",
			output_index: index,
			item_id: id,
			content_index: 0,
			part: { type: "output_text", text: "", annotations: [] },
		});
		this.emit({
			type: "response.output_text.delta",
			output_index: index,
			item_id: id,
			content_index: 0,
			delta: text,
			logprobs: [],
		});
		this.emit({
			type: "response.output_text.done",
			output_index: index,
			item_id: id,
			content_index: 0,
			text,
			logprobs: [],
		});
		const part = { type: "output_text" as const, text, annotations: [] };
		this.emit({ type: "response.content_part.done", output_index: index, item_id: id, content_index: 0, part });
		item.content = [part];
		item.status = "completed";
		this.emit({ type: "response.output_item.done", output_index: index, item: structuredClone(item) });
	}

	/** Output items produced so far, for a caller that needs to know whether the turn said anything. */
	get hasOutput(): boolean {
		return this.record.output.length > 0;
	}

	// ---- streams ---------------------------------------------------------------------------

	/**
	 * Replay the log from `fromSequence` (the first event to deliver), then follow it live. Returns
	 * the way to stop following. A response that has already ended is replayed and then `onEnd`.
	 *
	 * Pass `{ consume: false }` for secondary fan-out observers (such as `ConversationStreamHub`) so
	 * they never drain the initial skeleton events (`response.created`, `response.in_progress`) or
	 * release the response before sibling observers or the primary stream caller attach.
	 */
	subscribe(fromSequence: number, subscriber: ResponseSubscriber, options?: { consume?: boolean }): () => void {
		for (const event of this.log.slice(Math.max(0, fromSequence))) subscriber.onEvent(event);
		if (this.eventMode === "stream" && options?.consume !== false) {
			this.consumed = true;
			this.log.length = 0;
		}
		if (this.endedFlag) {
			subscriber.onEnd();
			if (this.eventMode === "stream" && this.consumed) this.release();
			return () => undefined;
		}
		this.subscribers.add(subscriber);
		return () => {
			this.subscribers.delete(subscriber);
		};
	}

	/**
	 * Mark a `stream`-mode response's initial buffer as drained once all initial fan-out observers
	 * have attached and no primary request stream will subscribe later (e.g. synthetic wake turns or
	 * non-streamed HTTP requests observed via the conversation event stream).
	 */
	markStreamConsumed(): void {
		if (this.eventMode !== "stream" || this.consumed) return;
		this.consumed = true;
		this.log.length = 0;
		if (this.endedFlag) this.release();
	}

	/** Number of events retained in the in-memory replay buffer. */
	get logLength(): number {
		return this.log.length;
	}

	/** Whether this stream-mode response has already drained its initial replay log. */
	get isConsumed(): boolean {
		return this.consumed;
	}

	/**
	 * Live view of `record` with any currently streaming reasoning/message text hydrated into its
	 * `in_progress` output item so HTTP item fetches never return blank shells mid-stream.
	 */
	liveRecordSnapshot(): ResponseRecord {
		if (!this.streamingReasoning && !this.streamingMessage) return this.record;
		const output = this.record.output.map((raw, index) => {
			if (this.streamingReasoning?.index === index && raw.type === "reasoning") {
				return {
					...raw,
					status: "in_progress" as const,
					summary: [{ type: "summary_text" as const, text: this.streamingReasoning.text }],
				};
			}
			if (this.streamingMessage?.index === index && raw.type === "message") {
				return {
					...raw,
					status: "in_progress" as const,
					content: [{ type: "output_text" as const, text: this.streamingMessage.text, annotations: [] }],
				};
			}
			return raw;
		});
		return { ...this.record, output };
	}

	/**
	 * Synthesize a catch-up snapshot of the response's current in-progress state (status plus all
	 * completed and currently-streaming output items) for a late-joining or reconnecting subscriber
	 * after the initial `stream` buffer has been drained. O(current output items) — zero delta bloat.
	 */
	currentStreamSnapshotEvents(): LoggedEvent[] {
		if (!this.announced || this.terminal) return [];
		const events: LoggedEvent[] = [];
		let seq = 0;
		const status = this.record.status;
		const skeleton = toApiResponse(this.record, { skeleton: status });
		events.push({ type: "response.created", sequence_number: seq++, response: skeleton });
		events.push(
			status === "queued"
				? { type: "response.queued", sequence_number: seq++, response: skeleton }
				: { type: "response.in_progress", sequence_number: seq++, response: skeleton },
		);
		for (let index = 0; index < this.record.output.length; index++) {
			const item = structuredClone(this.record.output[index]!);
			let inProgress = false;
			if (this.streamingReasoning?.index === index && item.type === "reasoning") {
				item.summary = [{ type: "summary_text", text: this.streamingReasoning.text }];
				item.status = "in_progress";
				inProgress = true;
			} else if (this.streamingMessage?.index === index && item.type === "message") {
				item.content = [{ type: "output_text", text: this.streamingMessage.text, annotations: [] }];
				item.status = "in_progress";
				inProgress = true;
			} else if (item.type === "mcp_call" && item.status === "in_progress") {
				inProgress = true;
			}
			events.push({ type: "response.output_item.added", sequence_number: seq++, output_index: index, item });
			if (!inProgress) {
				events.push({ type: "response.output_item.done", sequence_number: seq++, output_index: index, item });
			}
		}
		return events;
	}

	/** Next event sequence number emitted by this response (accurate even after stream events are released). */
	get sequenceCount(): number {
		return this.nextSequence;
	}

	// ---- internals -------------------------------------------------------------------------

	private endedFlag = false;

	private emit(event: PendingEvent): void {
		if (this.eventMode === "none") return;
		if (this.announced) this.commit(event);
		else this.deferred.push(event);
	}

	private commit(event: PendingEvent): void {
		const seq = this.nextSequence++;
		if (this.eventMode === "none") {
			if (this.terminal) this.endSubscribers();
			return;
		}
		const logged = { ...event, sequence_number: seq } as LoggedEvent;
		if (this.eventMode === "replay" || !this.consumed) {
			this.log.push(logged);
		}
		for (const subscriber of [...this.subscribers]) {
			try {
				subscriber.onEvent(logged);
			} catch (error) {
				log.logWarn("webapi.stream.subscriber_failed", "Stream subscriber failed", {
					reason: errorMessage(error),
					fields: { responseId: this.id },
				});
			}
		}
		if (isTerminalEvent(logged) && this.terminal) this.endSubscribers();
	}

	private endSubscribers(): void {
		if (this.endedFlag) return;
		this.endedFlag = true;
		for (const subscriber of [...this.subscribers]) subscriber.onEnd();
		this.subscribers.clear();
		if (this.eventMode === "none" || (this.eventMode === "stream" && this.consumed)) {
			this.log.length = 0;
			this.release();
		}
	}

	private release(): void {
		if (this.released) return;
		this.released = true;
		this.hooks.onReleased?.(this);
	}

	/** The response is over: store the final record and let waiters go. */
	private settle(): void {
		this.save();
		this.hooks.onTerminal?.(this);
		this.resolveEnded();
		if (this.eventMode === "none") this.release();
	}

	private save(): void {
		// A response that is not yet announced is not stored: a request refused at admission leaves nothing behind.
		if (!this.announced) return;
		// Handed over at once, so the store registers the response before anything can ask about it.
		const written = this.hooks.persist(structuredClone(this.record)).catch((error: unknown) => {
			log.logWarn("webapi.response.persist_failed", "Response snapshot write failed", {
				reason: errorMessage(error),
				fields: { responseId: this.id },
			});
		});
		this.persisting = Promise.all([this.persisting, written]).then(() => undefined);
	}

	/** Tool calls or streaming items still running when the response ends are closed as `incomplete`. */
	private closeDanglingCalls(): void {
		if (this.streamingReasoning) {
			const active = this.streamingReasoning;
			this.streamingReasoning = undefined;
			active.item.summary = [{ type: "summary_text", text: active.text }];
			active.item.status = "incomplete";
			this.emit({
				type: "response.output_item.done",
				output_index: active.index,
				item: structuredClone(active.item),
			});
		}
		if (this.streamingMessage) {
			const active = this.streamingMessage;
			this.streamingMessage = undefined;
			active.item.content = [{ type: "output_text", text: active.text, annotations: [] }];
			active.item.status = "incomplete";
			this.emit({
				type: "response.output_item.done",
				output_index: active.index,
				item: structuredClone(active.item),
			});
		}
		for (const [callId, index] of [...this.toolItems]) {
			this.toolItems.delete(callId);
			this.toolStartedAt.delete(callId);
			const item = this.record.output[index] as McpCallItem;
			item.status = "incomplete";
			this.emit({ type: "response.output_item.done", output_index: index, item: structuredClone(item) });
		}
	}

	private markDanglingCallsIncomplete(): void {
		if (this.streamingReasoning) {
			this.streamingReasoning.item.summary = [{ type: "summary_text", text: this.streamingReasoning.text }];
			this.streamingReasoning.item.status = "incomplete";
			this.streamingReasoning = undefined;
		}
		if (this.streamingMessage) {
			this.streamingMessage.item.content = [
				{ type: "output_text", text: this.streamingMessage.text, annotations: [] },
			];
			this.streamingMessage.item.status = "incomplete";
			this.streamingMessage = undefined;
		}
		for (const [callId, index] of [...this.toolItems]) {
			this.toolItems.delete(callId);
			this.toolStartedAt.delete(callId);
			(this.record.output[index] as McpCallItem).status = "incomplete";
		}
	}
}

function isTerminalEvent(event: LoggedEvent): boolean {
	return (
		event.type === "response.completed" || event.type === "response.failed" || event.type === "response.incomplete"
	);
}
