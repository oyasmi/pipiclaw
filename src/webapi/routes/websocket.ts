/**
 * `GET /v1/responses` upgraded to a WebSocket. The connection carries
 * `response.create` (the same request an HTTP call makes, always streamed) and `response.steer`
 * (mid-turn steering). Named `stream_id` lanes run in parallel and each lane runs its responses one
 * at a time; a steered response ends `incomplete` and its successor carries on on the same lane.
 */
import type { FastifyInstance } from "fastify";
import type { WebSocket } from "ws";
import * as log from "../../log.js";
import { errorMessage } from "../../shared/text-utils.js";
import type { Principal } from "../auth.js";
import { badRequest, serverError, WebApiError, wsErrorEnvelope } from "../errors.js";
import type { RouteContext } from "../http.js";
import { channelIdOf, isStreamId, newId } from "../ids.js";
import { parseInput } from "../input.js";
import {
	MAX_PENDING_STEERS,
	MAX_WS_INFLIGHT_RESPONSES,
	MAX_WS_PENDING_BYTES,
	MAX_WS_PENDING_REQUESTS,
	MAX_WS_STREAMS,
	WS_HEARTBEAT_INTERVAL_MS,
} from "../limits.js";
import { validateCreateRequest } from "../request-policy.js";
import type { LiveResponse } from "../response-state.js";
import { canAccess, type PendingSteer, type WebApiService } from "../service.js";

const DEFAULT_LANE = "";
/** Close a connection whose client reads so slowly that this much is waiting to be written. */
const MAX_BUFFERED_BYTES = 32 * 1024 * 1024;

type SteerErrorCode =
	| "response_not_found"
	| "response_not_active"
	| "response_already_completed"
	| "invalid_input"
	| "too_many_pending_steers";

class Connection {
	/** Responses created on this connection (and their successors): the only ones it may steer. */
	private readonly responses = new Map<string, LiveResponse>();
	/** Bounded FIFO set of ended response ids so late steers still report `response_already_completed`. */
	private readonly completedResponseIds = new Set<string>();
	/** Conversation-level proactive event subscriptions owned by this connection. */
	private readonly conversationSubscriptions = new Map<string, () => void>();
	/** Disposers for active `forward()` subscriptions so detaching on close leaks nothing. */
	private readonly forwardUnsubs = new Set<() => void>();
	/** Each lane runs its responses one after another. */
	private readonly lanes = new Map<string, Promise<void>>();
	private inflight = 0;
	/** Requests accepted but not yet started, and the bytes they hold. */
	private pendingRequests = 0;
	private pendingBytes = 0;
	private readonly waiting: Array<() => void> = [];
	private closed = false;
	private peerAlive = true;
	private readonly timer: NodeJS.Timeout;
	private readonly heartbeatTimer?: NodeJS.Timeout;

	constructor(
		private readonly socket: WebSocket,
		private readonly principal: Principal,
		private readonly service: WebApiService,
		maxMs: number,
		private readonly detachOnClose = false,
		heartbeatIntervalMs = WS_HEARTBEAT_INTERVAL_MS,
	) {
		this.timer = setTimeout(() => this.limitReached(), maxMs);
		this.timer.unref?.();
		socket.on("pong", () => {
			this.peerAlive = true;
		});
		if (heartbeatIntervalMs > 0) {
			this.heartbeatTimer = setInterval(() => this.checkHeartbeat(), heartbeatIntervalMs);
			this.heartbeatTimer.unref?.();
		}
		socket.on("message", (data) => {
			this.peerAlive = true;
			void this.onMessage(data).catch((error: unknown) => {
				log.logWarn("webapi.ws.handler_failed", "WebSocket message handler failed", {
					reason: errorMessage(error),
				});
				this.sendError(serverError());
			});
		});
		socket.on("close", () => this.onClose());
		socket.on("error", () => this.onClose());
	}

	// ---- wire ------------------------------------------------------------------------------

	private send(message: unknown, streamId?: string): void {
		if (this.closed || this.socket.readyState !== this.socket.OPEN) return;
		const body = streamId ? { ...(message as object), stream_id: streamId } : message;
		this.socket.send(JSON.stringify(body));
		if (this.socket.bufferedAmount > MAX_BUFFERED_BYTES) {
			log.logWarn("webapi.ws.slow_client", "WebSocket closed: the client is not reading");
			this.socket.close(1013, "client too slow");
		}
	}

	private sendError(error: WebApiError, streamId?: string): void {
		if (this.closed || this.socket.readyState !== this.socket.OPEN) return;
		this.socket.send(JSON.stringify(wsErrorEnvelope(error, streamId)));
	}

	private checkHeartbeat(): void {
		if (this.closed) return;
		if (!this.peerAlive) {
			log.logWarn("webapi.ws.heartbeat_timeout", "WebSocket closed: peer missed heartbeat");
			if (typeof this.socket.terminate === "function") this.socket.terminate();
			else this.socket.close();
			this.onClose();
			return;
		}
		this.peerAlive = false;
		if (this.socket.readyState === this.socket.OPEN) {
			this.socket.ping?.();
		}
	}

	private limitReached(): void {
		if (this.detachOnClose) {
			// Console connections detach persistent turns on close and reconnect smoothly on rotation;
			// skip the SDK error envelope so the browser does not surface a spurious error toast.
			this.socket.close(1000, "connection_rotate");
			return;
		}
		this.sendError(
			new WebApiError(
				400,
				"invalid_request_error",
				"websocket_connection_limit_reached",
				"This WebSocket connection reached its 60 minute limit; open a new connection to continue.",
			),
		);
		this.socket.close(1000, "connection limit reached");
	}

	private onClose(): void {
		if (this.closed) return;
		this.closed = true;
		clearTimeout(this.timer);
		if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
		for (const unsubscribe of this.conversationSubscriptions.values()) unsubscribe();
		this.conversationSubscriptions.clear();
		for (const unsubscribe of [...this.forwardUnsubs]) unsubscribe();
		this.forwardUnsubs.clear();
		for (const live of this.responses.values()) {
			if (live.terminal) continue;
			if (this.detachOnClose && !live.record.request_scoped) {
				// Web Console connections detach persistent turns on disconnect (laptop lid close,
				// reload, network drop) so the host finishes and persists them cleanly in background.
				live.markStreamConsumed();
			} else {
				void this.service.cancel(live);
			}
		}
		this.responses.clear();
		this.laneOf.clear();
		this.successorWatchers.clear();
		for (const release of this.waiting.splice(0)) release();
	}

	// ---- messages --------------------------------------------------------------------------

	private async onMessage(data: import("ws").RawData): Promise<void> {
		let event: Record<string, unknown>;
		try {
			const parsed: unknown = JSON.parse(data.toString());
			if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
			event = parsed as Record<string, unknown>;
		} catch {
			this.sendError(badRequest("invalid_json", "A WebSocket message must be a JSON object."));
			return;
		}
		const streamId = typeof event.stream_id === "string" ? event.stream_id : undefined;
		try {
			switch (event.type) {
				case "response.create":
					await this.create(event, Buffer.byteLength(data.toString()));
					return;
				case "response.steer":
					await this.steer(event);
					return;
				case "response.cancel":
					await this.cancel(event);
					return;
				case "conversation.subscribe":
					this.subscribeConversation(event);
					return;
				case "conversation.unsubscribe":
					this.unsubscribeConversation(event);
					return;
				default:
					throw badRequest(
						"invalid_value",
						"Only `response.create`, `response.steer`, `response.cancel`, `conversation.subscribe`, and `conversation.unsubscribe` events are accepted.",
						"type",
					);
			}
		} catch (error) {
			if (error instanceof WebApiError) this.sendError(error, streamId);
			else throw error;
		}
	}

	// ---- response.create -------------------------------------------------------------------

	private laneFor(event: Record<string, unknown>): string {
		const streamId = event.stream_id;
		if (streamId === undefined || streamId === null) return DEFAULT_LANE;
		if (!isStreamId(streamId)) {
			throw new WebApiError(
				400,
				"invalid_request_error",
				"invalid_stream_id",
				"`stream_id` must be 1–64 letters, digits, `-` or `_`.",
				"stream_id",
			);
		}
		if (
			!this.lanes.has(streamId) &&
			this.lanes
				.keys()
				.filter((id) => id !== DEFAULT_LANE)
				.toArray().length >= MAX_WS_STREAMS
		) {
			throw new WebApiError(
				400,
				"invalid_request_error",
				"websocket_stream_limit_reached",
				`A connection may use at most ${MAX_WS_STREAMS} named streams.`,
				"stream_id",
			);
		}
		return streamId;
	}

	private async create(event: Record<string, unknown>, rawBytes: number): Promise<void> {
		const lane = this.laneFor(event);
		const { type: _type, stream_id: _streamId, ...fields } = event;
		const request = validateCreateRequest(fields, "websocket");
		const input = parseInput(request.input);
		const streamId = lane === DEFAULT_LANE ? undefined : lane;

		// A request waiting for its lane holds its whole input; without a bound a client could queue
		// any amount behind one slow response.
		if (this.pendingRequests >= MAX_WS_PENDING_REQUESTS || this.pendingBytes + rawBytes > MAX_WS_PENDING_BYTES) {
			throw new WebApiError(
				429,
				"rate_limit_error",
				"websocket_backlog_full",
				"Too many requests are waiting on this connection; wait for some to finish.",
			);
		}
		this.pendingRequests++;
		this.pendingBytes += rawBytes;
		let started = false;
		const start = (): void => {
			if (started) return;
			started = true;
			this.pendingRequests--;
			this.pendingBytes -= rawBytes;
		};

		// Each lane is a chain: a response starts when the one before it on the lane has ended.
		const previous = this.lanes.get(lane) ?? Promise.resolve();
		const run: Promise<void> = previous
			.then(async () => {
				if (this.closed) return start();
				await this.acquire();
				start();
				try {
					if (this.closed) return;
					if (this.detachOnClose && request.conversation) {
						await this.service.markConversationClient(request.conversation, "console");
					}
					const live = await this.service.create(this.principal, request, input, {
						streamed: true,
						detachable: this.detachOnClose,
						onCreated: (created) => {
							if (this.closed) return;
							this.responses.set(created.id, created);
							this.laneOf.set(created.id, streamId);
						},
					});
					if (this.closed) {
						live.markStreamConsumed();
						if (!(this.detachOnClose && !live.record.request_scoped) && !live.terminal) {
							void this.service.cancel(live);
						}
						return;
					}
					await this.follow(live, streamId);
				} catch (error) {
					if (error instanceof WebApiError) this.sendError(error, streamId);
					else {
						log.logWarn("webapi.ws.create_failed", "WebSocket response.create failed", {
							reason: errorMessage(error),
						});
						this.sendError(serverError(), streamId);
					}
				} finally {
					this.release();
				}
			})
			.finally(() => {
				if (this.lanes.get(lane) === run) this.lanes.delete(lane);
			});
		this.lanes.set(lane, run);
	}

	/** Forward `live`'s events, and its successors', until the chain of responses ends. */
	private async follow(first: LiveResponse, streamId: string | undefined): Promise<void> {
		let current: LiveResponse | undefined = first;
		while (current) {
			const live: LiveResponse = current;
			const next = await this.forward(live, streamId);
			if (!next) {
				this.responses.delete(live.id);
				this.laneOf.delete(live.id);
				if (live.terminal) {
					this.completedResponseIds.add(live.id);
					if (this.completedResponseIds.size > 256) {
						const oldest = this.completedResponseIds.values().next().value;
						if (oldest !== undefined) this.completedResponseIds.delete(oldest);
					}
				}
			}
			current = next;
		}
	}

	/** Send one response's events; resolves with its successor when it ended because it was steered. */
	private forward(live: LiveResponse, streamId: string | undefined): Promise<LiveResponse | undefined> {
		return new Promise((resolve) => {
			let settled = false;
			let successor: LiveResponse | undefined;
			let unsub: (() => void) | undefined;
			const finish = (next: LiveResponse | undefined) => {
				if (settled) return;
				settled = true;
				if (unsub) {
					this.forwardUnsubs.delete(unsub);
					unsub();
				}
				this.successorWatchers.delete(live.id);
				resolve(next);
			};
			this.successorWatchers.set(live.id, (next) => {
				successor = next;
			});
			const dispose = live.subscribe(0, {
				onEvent: (logged) => {
					if (this.detachOnClose && !live.record.request_scoped) {
						const seq = this.service.conversationStream.nextSeq(live.record.conversation_id);
						this.send(
							{
								...(logged as object),
								pipiclaw_stream_epoch: this.service.conversationStream.streamEpoch,
								pipiclaw_stream_seq: seq,
							},
							streamId,
						);
						return;
					}
					this.send(logged, streamId);
				},
				onEnd: () => {
					// The successor of a steered response is made in the same tick the response ends.
					queueMicrotask(() => finish(successor));
				},
			});
			unsub = () => {
				dispose();
				finish(undefined);
			};
			if (this.closed) {
				unsub();
				return;
			}
			this.forwardUnsubs.add(unsub);
		});
	}

	private readonly successorWatchers = new Map<string, (next: LiveResponse) => void>();
	/** The lane each response (and each successor) is on, so a late successor lands on the right one. */
	private readonly laneOf = new Map<string, string | undefined>();

	private async acquire(): Promise<void> {
		while (this.inflight >= MAX_WS_INFLIGHT_RESPONSES && !this.closed) {
			await new Promise<void>((resolve) => this.waiting.push(resolve));
		}
		this.inflight++;
	}

	private release(): void {
		this.inflight--;
		this.waiting.shift()?.();
	}

	// ---- response.steer --------------------------------------------------------------------

	private steerFailed(
		code: SteerErrorCode,
		message: string,
		target: LiveResponse | undefined,
		steerId?: string,
	): void {
		this.send({
			type: "response.steer.failed",
			sequence_number: target?.sequenceCount ?? 0,
			error: { type: "invalid_request_error", code, message },
			steer: { ...(steerId ? { id: steerId } : {}), input: null },
		});
	}

	private async steer(event: Record<string, unknown>): Promise<void> {
		const targetId = event.previous_response_id;
		let target = typeof targetId === "string" ? this.responses.get(targetId) : undefined;
		let ownedByConnection = Boolean(target);
		if (!target && typeof targetId === "string") {
			const shared = this.service.getLive?.(targetId);
			if (
				shared &&
				!shared.record.request_scoped &&
				(shared.record.background || shared.detachable) &&
				canAccess(this.principal, shared.record.owner)
			) {
				target = shared;
				ownedByConnection = false;
			}
		}
		if (!target) {
			if (typeof targetId === "string" && this.completedResponseIds.has(targetId)) {
				this.steerFailed("response_already_completed", "That response has already ended.", undefined);
				return;
			}
			this.steerFailed("response_not_found", "That response is not on this connection.", undefined);
			return;
		}
		if (target.terminal) {
			this.steerFailed("response_already_completed", "That response has already ended.", target);
			return;
		}
		if (target.record.request_scoped) {
			this.steerFailed(
				"response_not_active",
				"Steering needs a persistent conversation; create the response with `conversation`.",
				target,
			);
			return;
		}
		if (target.status !== "in_progress") {
			this.steerFailed("response_not_active", "That response is not running yet.", target);
			return;
		}
		let input: ReturnType<typeof parseInput>;
		try {
			input = parseInput(event.input);
		} catch (error) {
			this.steerFailed(
				"invalid_input",
				error instanceof WebApiError ? error.message : "The input is not valid.",
				target,
			);
			return;
		}
		if (input.context.some((message) => message.role !== "user")) {
			// It joins the running turn as the user's words; another role cannot be said that way.
			this.steerFailed("invalid_input", "A steering input is user messages only.", target);
			return;
		}
		if (this.service.pendingSteersOf(target.id).length >= MAX_PENDING_STEERS) {
			this.steerFailed("too_many_pending_steers", "Too many steering inputs are waiting for this response.", target);
			return;
		}

		const steer: PendingSteer = {
			steerId: newId("steer"),
			successorId: newId("resp"),
			targetId: target.id,
			conversationId: target.record.conversation_id,
			principal: this.principal,
			input,
			// Only bind successors onto this connection's lifecycle when this connection owns the
			// parent response and is still open; detached/background responses finish cleanly unattended.
			...(ownedByConnection
				? {
						onSuccessor: (successor) => {
							if (this.closed) {
								successor.markStreamConsumed();
								return;
							}
							const follows = successor.record.previous_response_id;
							this.adopt((follows !== null ? this.responses.get(follows) : undefined) ?? target, successor);
						},
					}
				: {}),
		};
		await this.service.attachInputImages(target.record.conversation_id, target.record.owner, input);
		this.service.registerSteer(steer);
		let result: Awaited<ReturnType<WebApiService["ingress"]["steer"]>>;
		try {
			result = await this.service.ingress.steer(channelIdOf(target.record.conversation_id), {
				channelId: channelIdOf(target.record.conversation_id),
				user: this.principal.name,
				userName: this.principal.name,
				text: input.text,
				...(input.attachments.length > 0 ? { attachments: input.attachments } : {}),
				ref: steer.successorId,
				ts: String(Date.now()),
				...(this.principal.desks ? { allowedDesks: this.principal.desks } : {}),
			});
		} catch (error) {
			this.service.forgetSteer(steer.successorId);
			throw error;
		}
		if (result.kind === "rejected") {
			this.service.forgetSteer(steer.successorId);
			this.steerFailed(result.code, "The running turn could not take this input.", target, steer.steerId);
			return;
		}
		this.send({
			type: "response.steer.accepted",
			sequence_number: target.sequenceCount,
			steer: { id: steer.steerId, previous_response_id: target.id },
		});
	}

	/** A steering input became a response: forward it where the response it follows was going. */
	private adopt(target: LiveResponse, successor: LiveResponse): void {
		this.responses.set(successor.id, successor);
		this.laneOf.set(successor.id, this.laneOf.get(target.id));
		const watcher = this.successorWatchers.get(target.id);
		if (watcher) {
			watcher(successor);
			return;
		}
		// The response it follows has already been forwarded to its end: start a new forwarding.
		void this.follow(successor, this.laneOf.get(target.id));
	}

	// ---- conversation.subscribe / unsubscribe ----------------------------------------------

	private subscribeConversation(event: Record<string, unknown>): void {
		const id = event.conversation;
		if (typeof id !== "string" || !id) {
			throw badRequest("invalid_value", "`conversation` must be a non-empty string.", "conversation");
		}
		const conversation = this.service.conversationFor(this.principal, id);
		if (this.detachOnClose) {
			void this.service.markConversationClient(conversation.id, "console");
		}
		if (!this.conversationSubscriptions.has(conversation.id)) {
			const unsub = this.service.conversationStream.subscribe(conversation.id, {
				shouldSkipResponse: (responseId) => this.responses.has(responseId),
				// Tag every subscribed event with `stream_id: conversation.id` so incremental
				// deltas (`output_text.delta`, `reasoning_summary_text.delta`, `output_item.added`)
				// that carry no `response` object still route cleanly to their owning conversation.
				onEvent: (logged, _responseId, streamSeq) => {
					if (this.detachOnClose) {
						const seq = streamSeq ?? this.service.conversationStream.nextSeq(conversation.id);
						this.send(
							{
								...(logged as object),
								pipiclaw_stream_epoch: this.service.conversationStream.streamEpoch,
								pipiclaw_stream_seq: seq,
							},
							conversation.id,
						);
						return;
					}
					this.send(logged, conversation.id);
				},
			});
			this.conversationSubscriptions.set(conversation.id, unsub);
		}
		this.send({ type: "conversation.subscribed", conversation: conversation.id });
	}

	private unsubscribeConversation(event: Record<string, unknown>): void {
		const id = event.conversation;
		if (typeof id !== "string" || !id) {
			throw badRequest("invalid_value", "`conversation` must be a non-empty string.", "conversation");
		}
		const unsub = this.conversationSubscriptions.get(id);
		if (unsub) {
			unsub();
			this.conversationSubscriptions.delete(id);
		}
		this.send({ type: "conversation.unsubscribed", conversation: id });
	}

	// ---- response.cancel -------------------------------------------------------------------

	private async cancel(event: Record<string, unknown>): Promise<void> {
		const targetId = event.response_id;
		if (targetId !== undefined) {
			if (typeof targetId !== "string" || !targetId) {
				throw badRequest("invalid_value", "`response_id` must be a non-empty string.", "response_id");
			}
			let target = this.responses.get(targetId);
			if (!target && this.detachOnClose) {
				const shared = this.service.getLive?.(targetId);
				if (
					shared &&
					!shared.record.request_scoped &&
					(shared.record.background || shared.detachable) &&
					canAccess(this.principal, shared.record.owner)
				) {
					target = shared;
				}
			}
			if (!target) {
				throw badRequest("response_not_found", "That response is not on this connection.", "response_id");
			}
			if (!target.terminal) await this.service.cancel(target);
			return;
		}
		for (const live of this.responses.values()) {
			if (!live.terminal) await this.service.cancel(live);
		}
	}
}

export function registerWebSocketRoute(app: FastifyInstance, context: RouteContext): void {
	const { service, maxWebSocketMs, wsHeartbeatIntervalMs } = context;
	const heartbeatMs = wsHeartbeatIntervalMs ?? WS_HEARTBEAT_INTERVAL_MS;
	const register = (url: string, detachOnClose: boolean) => {
		app.route({
			method: "GET",
			url,
			handler: async (_request, reply) =>
				reply.status(426).send({
					error: {
						message: "This endpoint is for WebSocket connections; upgrade the request.",
						type: "invalid_request_error",
						param: null,
						code: "upgrade_required",
					},
				}),
			wsHandler: (socket, request) => {
				context.auditHijacked(request, 101);
				new Connection(socket, request.principal, service, maxWebSocketMs, detachOnClose, heartbeatMs);
			},
		});
	};
	register("/v1/responses", false);
	register("/v1/console/responses", true);
}
