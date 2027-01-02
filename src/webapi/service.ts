/**
 * The Web API's core: turns a validated request into a message for the
 * runtime's `Ingress`, follows it to a Response, and routes everything the runtime says back —
 * turn events, command replies, dropped messages — to the Response it belongs to. Every route and
 * the WebSocket handler go through here; nothing outside this file creates a Response.
 */

import { loadContextAt } from "../agent/session/context-snapshot.js";
import type { ChannelContext, TurnOutcome } from "../channel/channel-context.js";
import type { InboundMessage, Ingress, IngressResult } from "../channel/ingress.js";
import type { OpenTurnOptions, PushMessage, TurnInfo } from "../channel/transport.js";
import type { ContextMessage } from "../channel/turn-context.js";
import { slashCommandName } from "../commands/catalog.js";
import * as log from "../log.js";
import { errorMessage } from "../shared/text-utils.js";
import { createEmptyUsageTotals } from "../usage/totals.js";
import type { Principal } from "./auth.js";
import type { WebApiMediaStore } from "./console/media-store.js";
import { ConversationStreamHub } from "./conversation-stream.js";
import {
	badRequest,
	conflict,
	forbidden,
	notFound,
	serverError,
	tooManyRequests,
	unavailable,
	type WebApiError,
} from "./errors.js";
import { channelIdOf, isConversationId, newId, stableId } from "./ids.js";
import { type ParsedInput, parseInput } from "./input.js";
import { persistInputImageItems } from "./input-media.js";
import { STREAM_REPLAY_TTL_MS } from "./limits.js";
import type { CreateRequest } from "./request-policy.js";
import { isTerminal, nowSeconds, type ResponseRecord, toApiUsage, toPipiclawTurnUsage } from "./response-record.js";
import { type LiveEventMode, LiveResponse, type PipiclawAttachmentInfo } from "./response-state.js";
import { ResponseTurn, type ResponseTurnHost, SyntheticTurn } from "./service-turns.js";
import type { ConversationClient, ConversationRecord, WebApiStore } from "./store.js";

/** A steering input the caller was told is accepted but that has not yet taken effect. */
export interface PendingSteer {
	steerId: string;
	/** The id the successor response will have. */
	successorId: string;
	targetId: string;
	conversationId: string;
	principal: Principal;
	input: ParsedInput;
	/** Told when the successor exists (WebSocket mode forwards its events on the same lane). */
	onSuccessor?: (successor: LiveResponse) => void;
}

export interface ServiceOptions {
	store: WebApiStore;
	/** How long an ended response's event log stays replayable. */
	replayTtlMs?: number;
	/** Optional persistent media store for user-uploaded `input_image` URLs. */
	mediaStore?: WebApiMediaStore;
	/** Optional callback invoked on conversation list / activity changes (feeds Web Console SSE). */
	onConversationEvent?: (conversationId: string, reason: string, desk?: string, owner?: string) => void;
	/** Optional callback invoked once per committed terminal arrival or proactive push (drives unread order). */
	onTerminalArrival?: (conversationId: string) => void;
	/** Optional lookup for the desk currently bound to a conversation before unbinding on delete. */
	resolveConversationDesk?: (conversationId: string) => string | undefined;
}

const NO_OUTPUT: ChannelContext = { emit: () => undefined, finish: async () => undefined };

/** The reason a caller sees for a refusal the ingress decided. */
export function rejectionError(result: Extract<IngressResult, { kind: "rejected" }>): WebApiError {
	const { reason } = result;
	switch (reason.code) {
		case "control_command":
			return badRequest(
				"unsupported_value",
				`\`/${reason.command}\` as text is not supported here: use POST /v1/responses/{id}/cancel to stop a response, \`response.steer\` over WebSocket to steer one, or send a new message.`,
				"input",
			);
		case "desk_not_allowed":
			return forbidden("desk_not_allowed", `This key may not use desk "${reason.desk}".`);
		case "request_capacity":
			return tooManyRequests("Too many request-scoped generations are running; retry after one completes.", 5);
		case "queue_full":
			return tooManyRequests("This conversation already has too many requests waiting; retry shortly.", 5);
		case "shutting_down":
			return unavailable("The server is shutting down; retry shortly.");
	}
}

export class WebApiService {
	private ingressRef: Ingress | undefined;
	/** Responses that are running, waiting, or ended within the replay window. */
	private readonly live = new Map<string, LiveResponse>();
	private readonly pendingSteers = new Map<string, PendingSteer>();
	private readonly replayTtlMs: number;
	private readonly mediaStore?: WebApiMediaStore;
	private readonly onConversationEvent?: (
		conversationId: string,
		reason: string,
		desk?: string,
		owner?: string,
	) => void;
	private readonly onTerminalArrival?: (conversationId: string) => void;
	private readonly resolveConversationDesk?: (conversationId: string) => string | undefined;
	private accepting = true;
	readonly store: WebApiStore;
	readonly conversationStream = new ConversationStreamHub();

	constructor(options: ServiceOptions) {
		this.store = options.store;
		this.replayTtlMs = options.replayTtlMs ?? STREAM_REPLAY_TTL_MS;
		this.mediaStore = options.mediaStore;
		this.onConversationEvent = options.onConversationEvent;
		this.onTerminalArrival = options.onTerminalArrival;
		this.resolveConversationDesk = options.resolveConversationDesk;
	}

	setIngress(ingress: Ingress | undefined): void {
		this.ingressRef = ingress;
	}

	notifyConversationChanged(conversationId: string, reason: string, desk?: string, owner?: string): void {
		const resolvedOwner = owner ?? this.store.getConversation(conversationId)?.owner;
		this.onConversationEvent?.(conversationId, reason, desk, resolvedOwner);
	}

	get ingress(): Ingress {
		if (!this.ingressRef) throw serverError("The Web API is not started.");
		return this.ingressRef;
	}

	// ---- lookup ----------------------------------------------------------------------------

	getLive(id: string): LiveResponse | undefined {
		return this.live.get(id);
	}

	/** The record of a response: the live one while it runs, the stored one afterwards. */
	findRecord(id: string): ResponseRecord | undefined {
		return this.live.get(id)?.record ?? this.store.getResponse(id);
	}

	/** A conversation the caller may use; a stranger's is as good as absent, and so is one being deleted. */
	conversationFor(principal: Principal, id: string): ConversationRecord {
		const conversation = isConversationId(id) ? this.store.getConversation(id) : undefined;
		if (!conversation || this.closing.has(id) || !canAccess(principal, conversation.owner))
			throw notFound(`Conversation ${id}`);
		return conversation;
	}

	/** Conversations whose delete is under way: no new message may bind them again meanwhile. */
	private readonly closing = new Set<string>();

	/**
	 * `DELETE /v1/conversations/{id}`: the conversation's channel is released by the runtime (its
	 * binding, runner and background scans) and its history removed. Refused while something runs.
	 */
	async deleteConversation(principal: Principal, id: string): Promise<void> {
		const conversation = this.conversationFor(principal, id);
		this.closing.add(conversation.id);
		try {
			const previousDesk = this.resolveConversationDesk?.(conversation.id);
			if ((await this.ingress.closeChannel(channelIdOf(conversation.id))) === "busy") {
				throw conflict(
					"conversation_busy",
					"The conversation has a response running or queued; cancel it or wait for it to end, then delete again.",
				);
			}
			for (const record of this.store.listResponses(conversation.id)) this.live.delete(record.id);
			this.conversationStream.forgetConversation(conversation.id);
			await this.store.deleteConversation(conversation.id);
			this.onConversationEvent?.(conversation.id, "deleted", previousDesk, conversation.owner);
		} finally {
			this.closing.delete(conversation.id);
		}
	}

	recordFor(principal: Principal, id: string): ResponseRecord {
		const record = this.findRecord(id);
		if (record?.store === false) throw notFound(`Response ${id}`);
		if (!record || !canAccess(principal, record.owner)) throw notFound(`Response ${id}`);
		return record;
	}

	/** The responses of a conversation, with a running one shown as it stands (including active streaming deltas). */
	responsesOf(conversationId: string): ResponseRecord[] {
		return this.store
			.listResponses(conversationId)
			.map((stored) => this.live.get(stored.id)?.liveRecordSnapshot() ?? stored);
	}

	/** Drop in-memory live caches for responses removed by a conversation rewind. */
	forgetResponses(responseIds: readonly string[]): void {
		for (const id of responseIds) this.live.delete(id);
	}

	markConversationClient(conversationId: string, client: ConversationClient): Promise<ConversationRecord | undefined> {
		return this.store.markConversationClient(conversationId, client);
	}

	// ---- creating --------------------------------------------------------------------------

	/**
	 * Admit one message. The response exists in memory first and is invisible until the ingress has
	 * decided what to do with the message, so a refused request leaves nothing behind (INV-5), and
	 * whatever the runtime says in the meantime (a command's reply, an early turn event) waits for
	 * the response to be announced.
	 */
	async create(
		principal: Principal,
		request: CreateRequest,
		input: ParsedInput,
		options?: { streamed?: boolean; detachable?: boolean; onCreated?: (live: LiveResponse) => void },
	): Promise<LiveResponse> {
		if (!this.accepting) throw unavailable("The server is shutting down; retry shortly.");
		const command = slashCommandName(input.text);
		if (
			principal.desks &&
			(command === "model" || command === "thinking") &&
			input.text.split(/\s+/).includes("--default")
		) {
			throw forbidden("settings_forbidden", "Changing global defaults requires access to all desks.");
		}
		const target = await this.resolveTarget(principal, request);
		const context = [...target.context, ...input.context];
		// A conversation's user messages are an ordinary channel turn (memory bootstrap, desk context,
		// commands, attachments saved to the desk), as a string input is. Only history with other roles,
		// and every request-scoped generation, is imported as context.
		const imported = target.requestScoped || input.context.some((message) => message.role !== "user");
		if (imported && input.binaryFile)
			throw badRequest(
				"unsupported_value",
				"Binary files (PDF, Office documents…) cannot be read inline. Send them in a `conversation` whose input is user messages only, where they are saved to the desk for the agent's tools; send text files here.",
				input.binaryFile,
			);
		const id = newId("resp");
		const record: ResponseRecord = {
			store: request.store,
			request_scoped: target.requestScoped,
			// Only a request-scoped generation is continued from its own input; what came before it is
			// its parent's, kept there. A conversation's context is its session (`context_ref`).
			...(target.requestScoped ? { context: input.context } : {}),
			...(target.previousResponseId && target.requestScoped ? { context_parent: target.previousResponseId } : {}),
			instructions: request.instructions,
			id,
			conversation_id: target.conversationId,
			owner: target.owner,
			status: "queued",
			created_at: nowSeconds(),
			completed_at: null,
			previous_response_id: target.previousResponseId,
			background: request.background,
			metadata: request.metadata,
			input_items: input.items,
			output: [],
			usage: null,
			error: null,
			incomplete_details: null,
		};
		const hasPrimaryStream = Boolean(request.stream || options?.streamed);
		const eventMode: LiveEventMode =
			request.background && request.stream
				? "replay"
				: hasPrimaryStream ||
						(!target.requestScoped &&
							(request.background || this.conversationStream.hasSubscribers(target.conversationId)))
					? "stream"
					: "none";
		const live = this.register(record, eventMode, {
			detachable: Boolean(options?.detachable && !target.requestScoped),
		});
		if (target.requestScoped) this.generationInputs.set(id, context);
		const message: InboundMessage = {
			channelId: channelIdOf(target.conversationId),
			user: principal.name,
			userName: principal.name,
			text: input.text,
			desk: target.desk,
			...(imported
				? { context: { messages: context, instructions: request.instructions } }
				: request.instructions !== undefined
					? { context: { messages: [], instructions: request.instructions } }
					: {}),
			...(!target.requestScoped && input.attachments.length > 0 ? { attachments: input.attachments } : {}),
			ref: id,
			ts: String(Date.now()),
			...(principal.desks ? { allowedDesks: principal.desks } : {}),
		};
		let result: IngressResult;
		try {
			if (target.requestScoped) {
				if (!this.ingress.execute) throw new Error("Request execution is unavailable.");
				result = await this.ingress.execute(message);
			} else result = await this.ingress.receive(message);
		} catch (error) {
			this.live.delete(id);
			this.generationInputs.delete(id);
			log.logWarn("webapi.ingress.failed", "Ingress refused a message with an error", {
				reason: errorMessage(error),
			});
			throw serverError();
		}
		if (result.kind === "rejected") {
			this.live.delete(id);
			this.generationInputs.delete(id);
			throw rejectionError(result);
		}
		if (!target.requestScoped) {
			await this.attachInputImages(target.conversationId, target.owner, input);
			live.record.input_items = input.items;
		}
		live.announce(result.kind === "queued" ? "queued" : "in_progress");
		// Notify the originating caller (e.g. WebSocket connection) before hub broadcast so its
		// deduplication filter already knows about `live.id` when `publishLive` attaches observers.
		options?.onCreated?.(live);
		if (!target.requestScoped && eventMode !== "none") {
			this.conversationStream.publishLive(target.conversationId, live);
			if (!hasPrimaryStream) live.markStreamConsumed();
		}
		if (result.kind === "replied") {
			this.generationInputs.delete(id);
			live.complete(toApiUsage(createEmptyUsageTotals()));
		}
		if (!target.requestScoped) {
			this.onConversationEvent?.(target.conversationId, "response_started", target.desk, target.owner);
		}
		return live;
	}

	private async resolveTarget(
		principal: Principal,
		request: CreateRequest,
	): Promise<{
		conversationId: string;
		owner: string;
		previousResponseId: string | null;
		requestScoped: boolean;
		context: ContextMessage[];
		desk?: string;
	}> {
		if (request.conversation !== undefined) {
			const conversation = this.conversationFor(principal, request.conversation);
			return {
				conversationId: conversation.id,
				owner: conversation.owner,
				previousResponseId: this.store.latestResponseId(conversation.id) ?? null,
				requestScoped: false,
				context: [],
			};
		}
		if (request.previousResponseId !== undefined) {
			const previous = this.findRecord(request.previousResponseId);
			if (!previous || previous.store === false || !canAccess(principal, previous.owner)) {
				throw notFound(`Response ${request.previousResponseId}`, "previous_response_not_found");
			}
			if (!isTerminal(previous.status))
				throw badRequest(
					"invalid_value",
					"Wait for the previous response to finish before continuing it.",
					"previous_response_id",
				);
			const context = await this.contextAfter(previous);
			if (!context)
				throw badRequest(
					"invalid_value",
					"The context of that response is no longer on the server. Continue with its `conversation`, or send the history in `input`.",
					"previous_response_id",
				);
			return {
				conversationId: newId("conv"),
				owner: principal.name,
				previousResponseId: previous.id,
				desk: previous.desk,
				requestScoped: true,
				context,
			};
		}
		return {
			conversationId: newId("conv"),
			owner: principal.name,
			previousResponseId: null,
			requestScoped: true,
			context: [],
		};
	}

	/**
	 * The context a request continuing from `target` starts with: everything `target`'s generation
	 * saw and said. Request-scoped responses are followed back through their parents to one whose
	 * context stands on its own, then rebuilt forward; `undefined` when a piece is gone.
	 */
	private async contextAfter(target: ResponseRecord): Promise<ContextMessage[] | undefined> {
		const links: ResponseRecord[] = [];
		let record: ResponseRecord | undefined = target;
		let context: ContextMessage[] | undefined;
		while (record) {
			if (!record.request_scoped) {
				context = await this.conversationContextAt(record);
				break;
			}
			if (record.continuation) {
				context = record.continuation;
				break;
			}
			links.push(record);
			if (!record.context_parent) {
				context = [];
				break;
			}
			record = this.store.getResponse(record.context_parent);
		}
		if (!context) return undefined;
		for (const link of links.reverse()) {
			const input: ContextMessage[] = [...context, ...(link.context ?? [])];
			// No tail: the generation never finished (a restart failed it), so what it said is its output.
			context = link.continuation_tail ? [...input, ...link.continuation_tail] : [...input, ...outputContext(link)];
		}
		return context;
	}

	/**
	 * A conversation's model context as of `target`: the session where the last turn up to it left
	 * off. A command's reply never entered the session, so it shares the turn before it; `/new`
	 * started an empty one.
	 */
	private async conversationContextAt(target: ResponseRecord): Promise<ContextMessage[] | undefined> {
		const records = this.responsesOf(target.conversation_id);
		const end = records.findIndex((record) => record.id === target.id);
		for (let index = end; index >= 0; index--) {
			const record = records[index];
			if (record.context_ref) return loadContextAt(record.context_ref);
			if (record.continuation) return record.continuation;
			if (slashCommandName(inputTextOf(record)) === "new") return [];
		}
		return [];
	}

	/** Each request-scoped generation's full input, until it ends and its tail is cut against it. */
	private readonly generationInputs = new Map<string, ContextMessage[]>();

	/** Record how a later request continues from `live` (see `ResponseRecord`). */
	recordContinuation(live: LiveResponse, outcome: TurnOutcome): void {
		const input = this.generationInputs.get(live.id);
		this.generationInputs.delete(live.id);
		if (outcome.contextRef) live.record.context_ref = outcome.contextRef;
		const full = outcome.continuation;
		if (!full) return;
		if (input && startsWith(full, input)) live.record.continuation_tail = full.slice(input.length);
		else live.record.continuation = full;
	}

	private register(
		record: ResponseRecord,
		eventMode: LiveEventMode = "none",
		options?: { detachable?: boolean },
	): LiveResponse {
		let ttlTimer: ReturnType<typeof setTimeout> | undefined;
		const evict = (ended: LiveResponse): void => {
			if (ttlTimer) {
				clearTimeout(ttlTimer);
				ttlTimer = undefined;
			}
			this.live.delete(ended.id);
			if (ended.record.incomplete_details?.reason !== "steered") {
				this.turnRoots.delete(ended.id);
			}
		};
		const live = new LiveResponse(
			record,
			{
				persist: (snapshot) => this.store.saveResponse(snapshot),
				onTerminal: (ended) => {
					this.generationInputs.delete(ended.id);
					if (!ended.record.request_scoped) {
						if (ended.status === "completed" || ended.status === "failed" || ended.status === "incomplete") {
							this.onTerminalArrival?.(ended.record.conversation_id);
						}
						this.onConversationEvent?.(
							ended.record.conversation_id,
							"response_ended",
							ended.record.desk,
							ended.record.owner,
						);
					}
					if (eventMode === "none") {
						evict(ended);
						return;
					}
					ttlTimer = setTimeout(() => evict(ended), this.replayTtlMs);
					ttlTimer.unref?.();
				},
				onReleased: (ended) => {
					if (eventMode !== "replay") evict(ended);
				},
			},
			eventMode,
			options,
		);
		this.live.set(record.id, live);
		return live;
	}

	// ---- ending ----------------------------------------------------------------------------

	/** Lightweight read-only projection of queued follow-up responses for `conversationId`. */
	queuedResponsesOf(
		conversationId: string,
	): Array<{ id: string; status: "queued"; createdAt: number; preview: string }> {
		const queued: Array<{ id: string; status: "queued"; createdAt: number; preview: string }> = [];
		for (const live of this.live.values()) {
			if (live.terminal || live.record.request_scoped || live.status !== "queued") continue;
			if (live.record.conversation_id !== conversationId) continue;
			const rawText = inputTextOf(live.record).replace(/\s+/g, " ").trim();
			const preview = rawText.length > 80 ? `${rawText.slice(0, 79).trimEnd()}…` : rawText || "（附件消息）";
			queued.push({ id: live.id, status: "queued", createdAt: live.record.created_at, preview });
		}
		queued.sort((a, b) => a.createdAt - b.createdAt);
		return queued;
	}

	/** Non-terminal background or detached-console responses belonging to `conversationId`, `in_progress` first. */
	activeCancelableResponsesOf(conversationId: string): LiveResponse[] {
		const active: LiveResponse[] = [];
		for (const live of this.live.values()) {
			if (live.terminal || live.record.request_scoped) continue;
			if (live.record.conversation_id !== conversationId) continue;
			if (!live.record.background && !live.detachable) continue;
			active.push(live);
		}
		active.sort((a, b) => {
			if (a.status === "in_progress" && b.status !== "in_progress") return -1;
			if (a.status !== "in_progress" && b.status === "in_progress") return 1;
			return a.record.created_at - b.record.created_at;
		});
		return active;
	}

	/**
	 * Cancel a response the caller no longer wants (`cancel`, a dropped connection): what has not
	 * started is taken out of the queue, and only the turn that answers it is stopped — not `/stop`,
	 * which would also drop what every other caller has queued on the conversation.
	 */
	async cancel(live: LiveResponse): Promise<void> {
		if (live.terminal) return;
		const channelId = channelIdOf(live.record.conversation_id);
		const wasWaiting = live.status === "queued";
		const root = this.rootOf(live.id);
		live.cancel();
		this.pendingSteers.forEach((steer, ref) => {
			if (steer.targetId === root) this.pendingSteers.delete(ref);
		});
		if (!live.record.request_scoped) {
			this.notifyConversationChanged(live.record.conversation_id, "cancelled");
		}
		if (wasWaiting && this.ingress.dropQueued(channelId, live.id)) return;
		// A steered successor answers its turn under the response that began it; a steer that missed
		// its turn runs as a turn of its own, under its own id.
		if (await this.ingress.cancelTurn(channelId, live.id)) return;
		if (root !== live.id) await this.ingress.cancelTurn(channelId, root);
	}

	/** Shutdown has begun: refuse new messages, keep delivering what runs (see `Transport.stopAccepting`). */
	stopAccepting(): void {
		this.accepting = false;
	}

	/** Fail whatever is still running: the process is going away. */
	async shutdown(): Promise<void> {
		for (const live of this.live.values()) {
			if (!live.terminal) live.fail("服务关闭，回合被中断。");
		}
		await Promise.all(this.live.values().map((live) => live.whenPersisted()));
		this.conversationStream.closeAll();
		this.generationInputs.clear();
		this.turnRoots.clear();
	}

	// ---- the runtime talks back ------------------------------------------------------------

	private turnHost(): ResponseTurnHost {
		return {
			recordContinuation: (live, outcome) => this.recordContinuation(live, outcome),
			splitForSteer: (current, ref) => this.splitForSteer(current, ref),
			getConversation: (id) => this.store.getConversation(id),
			openSyntheticLive: (conversation) => this.openSyntheticLive(conversation),
			finishSyntheticLive: (live, outcome) => this.finishSyntheticLive(live, outcome),
		};
	}

	openTurn(turn: TurnInfo, opts: OpenTurnOptions): ChannelContext {
		const live = this.liveFor(turn);
		if (live) {
			live.start();
			return new ResponseTurn(this.turnHost(), live, opts.quiet);
		}
		if (turn.ref !== undefined) return NO_OUTPUT;
		return new SyntheticTurn(this.turnHost(), turn, opts.presentation === "awaited");
	}

	/** The response a turn answers: the one that was asked, or the successor a steering input made. */
	private liveFor(turn: TurnInfo): LiveResponse | undefined {
		if (turn.ref === undefined) return undefined;
		const existing = this.live.get(turn.ref);
		if (existing) return existing;
		const steer = this.pendingSteers.get(turn.ref);
		return steer ? this.createSuccessor(steer, "in_progress") : undefined;
	}

	async push(channelId: string, message: PushMessage): Promise<boolean> {
		if (message.ref !== undefined) {
			const live = this.live.get(message.ref);
			if (!live || live.terminal) return false;
			live.addMessage("final_answer", message.text);
			return true;
		}
		const conversation = this.store.getConversation(channelId.slice("webapi:".length));
		if (!conversation) return false;
		// A proactive notice (task receipt/report, alert) is delivered only once its terminal
		// snapshot is durably appended to `responses.jsonl`. When a deliveryId is provided, its
		// deterministic response id makes crash-replays idempotent.
		const now = nowSeconds();
		const idKey = message.deliveryId ? `${conversation.id}:${message.deliveryId}` : undefined;
		const record: ResponseRecord = {
			id: idKey ? stableId("resp", idKey) : newId("resp"),
			conversation_id: conversation.id,
			owner: conversation.owner,
			status: "completed",
			created_at: now,
			completed_at: now,
			previous_response_id: this.store.latestResponseId(conversation.id) ?? null,
			background: false,
			metadata: null,
			input_items: [],
			output: [
				{
					id: idKey ? stableId("msg", idKey) : newId("msg"),
					type: "message",
					role: "assistant",
					status: "completed",
					phase: "final_answer",
					content: [{ type: "output_text", text: message.text, annotations: [] }],
				},
			],
			usage: toApiUsage(createEmptyUsageTotals()),
			error: null,
			incomplete_details: null,
		};
		const persisted = await this.store.persistCompletedResponse(record);
		if (persisted.status === "committed") {
			this.onTerminalArrival?.(conversation.id);
			this.conversationStream.publishCompleted(conversation.id, persisted.record);
			this.onConversationEvent?.(conversation.id, "push", undefined, conversation.owner);
			return true;
		}
		return persisted.status === "duplicate";
	}

	/** Deliver a persisted outbound media attachment into the active response or as a completed item. */
	async deliverAttachment(conversationId: string, attachment: PipiclawAttachmentInfo): Promise<boolean> {
		const conversation = this.store.getConversation(conversationId);
		if (!conversation) return false;
		const active = this.live
			.values()
			.find(
				(candidate) =>
					!candidate.terminal &&
					!candidate.record.request_scoped &&
					candidate.record.conversation_id === conversationId &&
					candidate.status === "in_progress",
			);
		if (active) {
			active.addAttachment(attachment);
			this.onConversationEvent?.(conversationId, "attachment", active.record.desk, conversation.owner);
			return true;
		}
		const now = nowSeconds();
		const message: ResponseRecord["output"][number] & { pipiclaw_attachment?: PipiclawAttachmentInfo } = {
			id: newId("msg"),
			type: "message",
			role: "assistant",
			status: "completed",
			phase: "commentary",
			content: [{ type: "output_text", text: `[附件: ${attachment.fileName}]`, annotations: [] }],
			pipiclaw_attachment: attachment,
		};
		const record: ResponseRecord = {
			id: newId("resp"),
			conversation_id: conversation.id,
			owner: conversation.owner,
			status: "completed",
			created_at: now,
			completed_at: now,
			previous_response_id: this.store.latestResponseId(conversation.id) ?? null,
			background: false,
			metadata: null,
			input_items: [],
			output: [message],
			usage: toApiUsage(createEmptyUsageTotals()),
			error: null,
			incomplete_details: null,
		};
		const persisted = await this.store.persistCompletedResponse(record);
		if (persisted.status === "committed") {
			this.onTerminalArrival?.(conversation.id);
			this.conversationStream.publishCompleted(conversation.id, persisted.record);
			this.onConversationEvent?.(conversation.id, "attachment", undefined, conversation.owner);
			return true;
		}
		return persisted.status === "duplicate";
	}

	/** Messages that were queued behind a stopped turn will never run. */
	dropped(refs: string[]): void {
		for (const ref of refs) {
			this.live.get(ref)?.cancel();
			this.pendingSteers.delete(ref);
		}
	}

	// ---- responses nobody asked for (task reports, wake results) ---------------------------

	/** Create an unannounced streaming response for a wake turn; callers announce on first visible content. */
	openSyntheticLive(conversation: ConversationRecord): LiveResponse {
		const live = this.register(
			{
				id: newId("resp"),
				conversation_id: conversation.id,
				owner: conversation.owner,
				status: "in_progress",
				created_at: nowSeconds(),
				completed_at: null,
				previous_response_id: this.store.latestResponseId(conversation.id) ?? null,
				background: false,
				metadata: null,
				input_items: [],
				output: [],
				usage: null,
				error: null,
				incomplete_details: null,
			},
			"stream",
			{ detachable: true },
		);
		live.announce("in_progress");
		this.conversationStream.publishLive(conversation.id, live);
		live.markStreamConsumed();
		this.onConversationEvent?.(conversation.id, "synthetic_started", undefined, conversation.owner);
		return live;
	}

	/** Complete a synthetic live response, recording continuation and terminal status. */
	finishSyntheticLive(live: LiveResponse, outcome: TurnOutcome): void {
		this.recordContinuation(live, outcome);
		if (outcome.executionDesk) live.record.desk = outcome.executionDesk;
		const usage = toApiUsage(outcome.usage);
		const turnUsage = toPipiclawTurnUsage(outcome.usage);
		if (outcome.kind === "failed") live.fail(outcome.message ?? "回合异常结束。", usage);
		else if (outcome.kind === "cancelled") live.cancel();
		else live.complete(usage, turnUsage);
	}

	// ---- steering --------------------------------------------------------------------------

	/**
	 * A turn can be steered several times and each steer ends the response it split, so one turn is a
	 * chain of responses. Pending steers belong to the turn, keyed by the response that began it.
	 */
	private readonly turnRoots = new Map<string, string>();

	private rootOf(responseId: string): string {
		return this.turnRoots.get(responseId) ?? responseId;
	}

	registerSteer(steer: PendingSteer): void {
		this.pendingSteers.set(steer.successorId, { ...steer, targetId: this.rootOf(steer.targetId) });
	}

	/** The steers still waiting to be applied to the turn `responseId` belongs to, oldest first. */
	pendingSteersOf(responseId: string): PendingSteer[] {
		const root = this.rootOf(responseId);
		return this.pendingSteers
			.values()
			.filter((steer) => steer.targetId === root)
			.toArray();
	}

	forgetSteer(successorId: string): void {
		this.pendingSteers.delete(successorId);
	}

	/**
	 * The running response was steered: it ends `incomplete` and its successor takes over. When
	 * `ref` is provided, only the matching pending human steer is consumed; returns `undefined` when
	 * no matching steering input is waiting, in which case the response simply carries on.
	 */
	splitForSteer(current: LiveResponse, ref?: string): LiveResponse | undefined {
		const pending = this.pendingSteersOf(current.id);
		const steer = ref !== undefined ? pending.find((candidate) => candidate.successorId === ref) : pending[0];
		if (!steer) return undefined;
		current.incomplete("steered");
		return this.createSuccessor(steer, "in_progress", current.id);
	}

	async attachInputImages(conversationId: string, owner: string, input: ParsedInput): Promise<void> {
		if (!this.mediaStore || !input.attachments.some((a) => a.kind === "image")) return;
		input.items = await persistInputImageItems(this.mediaStore, {
			conversationId,
			owner,
			attachments: input.attachments,
			items: input.items,
		});
	}
	private createSuccessor(steer: PendingSteer, initial: "queued" | "in_progress", followsId?: string): LiveResponse {
		this.pendingSteers.delete(steer.successorId);
		this.turnRoots.set(steer.successorId, steer.targetId);
		const target = this.findRecord(steer.targetId);
		const parentLive = (followsId ? this.live.get(followsId) : undefined) ?? this.live.get(steer.targetId);
		const conversation = this.store.getConversation(steer.conversationId);
		const live = this.register(
			{
				id: steer.successorId,
				conversation_id: steer.conversationId,
				owner: conversation?.owner ?? steer.principal.name,
				status: "in_progress",
				created_at: nowSeconds(),
				completed_at: null,
				previous_response_id: followsId ?? steer.targetId,
				background: target?.background ?? false,
				metadata: target?.metadata ?? null,
				input_items: steer.input.items,
				output: [],
				usage: null,
				error: null,
				incomplete_details: null,
			},
			"stream",
			{ detachable: Boolean(parentLive?.detachable) },
		);
		live.announce(initial);
		// Adopt on the originating WebSocket connection before hub fan-out so `shouldSkipResponse`
		// excludes the successor from the connection's own `conversation.subscribe` feed.
		steer.onSuccessor?.(live);
		this.conversationStream.publishLive(steer.conversationId, live);
		if (!steer.onSuccessor) live.markStreamConsumed();
		return live;
	}
}

export function canAccess(principal: Principal, owner: string): boolean {
	return principal.local || principal.name === owner;
}

function outputContext(record: ResponseRecord): ContextMessage[] {
	return record.output.flatMap((item) => parseInput([item]).context);
}

/** What the caller typed, as one string (for recognising a command). */
function inputTextOf(record: ResponseRecord): string {
	return record.input_items
		.flatMap((item) =>
			item.type === "message" && Array.isArray(item.content)
				? item.content.flatMap((part) => (part.type === "input_text" ? [part.text] : []))
				: [],
		)
		.join("\n");
}

/** Whether `full` begins with exactly the messages of `prefix` (field by field: key order differs). */
function startsWith(full: readonly ContextMessage[], prefix: readonly ContextMessage[]): boolean {
	const same = (a: ContextMessage, b: ContextMessage) =>
		a.role === b.role && a.phase === b.phase && JSON.stringify(a.content) === JSON.stringify(b.content);
	return prefix.length <= full.length && prefix.every((message, index) => same(message, full[index]));
}
