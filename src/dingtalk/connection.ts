/**
 * The DingTalk Stream socket lifecycle and wire protocol: open a gateway endpoint over the shared
 * undici HTTP client, maintain a single `ws` connection with keep-alive and exponential backoff,
 * handle `SYSTEM` / `CALLBACK` frames in one parse pass, and send callback ACKs directly.
 */
import WebSocket, { type RawData } from "ws";
import * as log from "../log.js";
import { errorMessage } from "../shared/text-utils.js";
import { isRecord } from "../shared/type-guards.js";
import { sleepUnref } from "../shared/with-timeout.js";
import { DINGTALK_API, describeDingTalkHttpError, http } from "./api.js";

export const DINGTALK_STREAM_GATEWAY_URL = `${DINGTALK_API}/v1.0/gateway/connections/open`;
export const TOPIC_ROBOT = "/v1.0/im/bot/messages/get";

export interface DingTalkStreamHeaders {
	appId?: string;
	connectionId?: string;
	contentType?: string;
	messageId?: string;
	time?: string;
	topic?: string;
	eventType?: string;
	eventBornTime?: string;
	eventId?: string;
	eventCorpId?: string;
	eventUnifiedAppId?: string;
}

export interface DingTalkDownStream {
	specVersion?: string;
	type?: string;
	headers?: DingTalkStreamHeaders;
	data?: string | Record<string, unknown>;
}

const CONNECT_ATTEMPT_TIMEOUT_MS = 10_000;
const SOCKET_CLOSE_GRACE_MS = 1_000;
const SOCKET_TERMINATE_GRACE_MS = 250;
const SOCKET_STATE_OPEN = 1;
const SOCKET_STATE_CLOSED = 3;

export interface StreamConnectionOptions {
	clientId: string;
	clientSecret: string;
	/** True once the bot is stopping: no further reconnects are scheduled. */
	isStopped: () => boolean;
	/** Handles one downstream robot frame; the ack to DingTalk is the callee's business. */
	onRawMessage: (msg: DingTalkDownStream) => { status: "SUCCESS"; message: string };
}

function decodeRawData(raw: RawData): string {
	if (typeof raw === "string") return raw;
	if (Buffer.isBuffer(raw)) return raw.toString("utf-8");
	if (Array.isArray(raw)) return Buffer.concat(raw).toString("utf-8");
	return Buffer.from(raw).toString("utf-8");
}

export class StreamConnection {
	private socket: WebSocket | null = null;
	private activeConnectAbort: AbortController | null = null;
	private lastSocketAvailableTime = Date.now();
	/** In-flight turns tracked for diagnostics; outbound HTTP is independent of this inbound WS. */
	private activeMessageProcessing = 0;
	private keepAliveTimer: NodeJS.Timeout | null = null;
	private reconnectTimer: NodeJS.Timeout | null = null;
	// Dedicated timer for the in-flight backoff sleep inside doReconnect, kept
	// separate from reconnectTimer so an external scheduleReconnect() (e.g. a
	// WebSocket close event) can never clear the sleep out from under an active
	// attempt and leave isReconnecting stuck true forever.
	private reconnectDelayTimer: NodeJS.Timeout | null = null;
	private reconnectDelayResolve: (() => void) | null = null;
	private isReconnecting = false;
	private reconnectAttempts = 0;
	private connectedAt = 0;
	private hasReportedReady = false;

	constructor(private options: StreamConnectionOptions) {}

	/** Make the first (immediate) connection attempt. */
	async start(): Promise<void> {
		this.clearAllTimers();

		const connected = await this.doReconnect(true);
		if (!connected) {
			log.logWarn("dingtalk.connect.pending", "Initial stream connection not ready; retrying in background");
		}
	}

	/** Acknowledge a downstream frame immediately so DingTalk does not redeliver it. */
	ack(messageId: string): void {
		if (!messageId) return;
		this.sendFrame({
			code: 200,
			headers: { contentType: "application/json", messageId },
			message: "OK",
			data: JSON.stringify({ response: { status: "SUCCESS", message: "OK" } }),
		});
	}

	/** Track that a turn is actively running. */
	beginMessageProcessing(): void {
		this.activeMessageProcessing++;
	}

	endMessageProcessing(): void {
		this.activeMessageProcessing = Math.max(0, this.activeMessageProcessing - 1);
		this.lastSocketAvailableTime = Date.now();
	}

	/** Cancel the keep-alive, scheduled-reconnect, backoff timers, and any in-flight connect attempt. */
	clearAllTimers(): void {
		this.clearKeepAliveTimer();
		this.clearReconnectTimer();
		this.clearReconnectDelay();
		this.activeConnectAbort?.abort(new Error("stream connection cancelled"));
	}

	/** Close the socket and abort any in-flight connect attempt (the bot is stopping). */
	async disconnect(): Promise<void> {
		this.activeConnectAbort?.abort(new Error("stream connection stopped"));
		if (!this.socket) return;
		try {
			await this.cleanupSocket("stop");
		} catch (err) {
			log.logWarn("dingtalk.disconnect.failed", "Clean disconnect failed", { reason: errorMessage(err) });
		}
	}

	private sendFrame(payload: unknown): void {
		const socket = this.socket;
		if (!socket || socket.readyState !== SOCKET_STATE_OPEN) return;
		try {
			socket.send(JSON.stringify(payload), (err) => {
				if (err) {
					log.logWarn("dingtalk.socket.send_failed", "Stream frame send failed", { reason: errorMessage(err) });
				}
			});
		} catch (err) {
			log.logWarn("dingtalk.socket.send_failed", "Stream frame send failed", { reason: errorMessage(err) });
		}
	}

	private setTrackedTimeout(callback: () => void, delayMs: number): NodeJS.Timeout {
		const timer = setTimeout(() => {
			callback();
		}, delayMs);
		timer.unref?.();
		return timer;
	}

	private setTrackedInterval(callback: () => void, intervalMs: number): NodeJS.Timeout {
		const timer = setInterval(callback, intervalMs);
		timer.unref?.();
		return timer;
	}

	private clearKeepAliveTimer(): void {
		if (this.keepAliveTimer) {
			clearInterval(this.keepAliveTimer);
			this.keepAliveTimer = null;
		}
	}

	private clearReconnectTimer(): void {
		if (this.reconnectTimer) {
			clearTimeout(this.reconnectTimer);
			this.reconnectTimer = null;
		}
	}

	// Cancel the backoff sleep and resolve its pending promise so the awaiting
	// doReconnect unblocks (and then bails on the isStopped re-check) instead of
	// hanging forever.
	private clearReconnectDelay(): void {
		if (this.reconnectDelayTimer) {
			clearTimeout(this.reconnectDelayTimer);
			this.reconnectDelayTimer = null;
		}
		if (this.reconnectDelayResolve) {
			const resolve = this.reconnectDelayResolve;
			this.reconnectDelayResolve = null;
			resolve();
		}
	}

	private async waitForDelay(delayMs: number): Promise<void> {
		await new Promise<void>((resolve) => {
			this.reconnectDelayResolve = resolve;
			this.reconnectDelayTimer = this.setTrackedTimeout(() => {
				this.reconnectDelayTimer = null;
				this.reconnectDelayResolve = null;
				resolve();
			}, delayMs);
		});
	}

	private async waitForSocketState(socket: WebSocket, expectedState: number, timeoutMs: number): Promise<boolean> {
		const deadline = Date.now() + timeoutMs;
		while ((socket.readyState ?? SOCKET_STATE_CLOSED) !== expectedState && Date.now() < deadline) {
			await sleepUnref(25);
		}
		return (socket.readyState ?? SOCKET_STATE_CLOSED) === expectedState;
	}

	private async cleanupSocket(reason: string): Promise<void> {
		const socket = this.socket;
		this.socket = null;
		if (!socket) {
			return;
		}

		socket.removeAllListeners?.();
		// ws emits an asynchronous error when close() aborts a CONNECTING socket.
		const ignoreCleanupError = (): void => {};
		socket.on("error", ignoreCleanupError);

		if ((socket.readyState ?? SOCKET_STATE_CLOSED) !== SOCKET_STATE_CLOSED) {
			try {
				socket.close?.();
			} catch (err) {
				log.logWarn("dingtalk.socket.close_failed", "Socket close failed", {
					reason: errorMessage(err),
					fields: { during: reason },
				});
			}

			const closed = await this.waitForSocketState(socket, SOCKET_STATE_CLOSED, SOCKET_CLOSE_GRACE_MS);
			if (!closed) {
				log.logWarn("dingtalk.socket.terminating", "Forcing socket termination", { fields: { during: reason } });
				try {
					socket.terminate?.();
				} catch (err) {
					log.logWarn("dingtalk.socket.terminate_failed", "Socket terminate failed", {
						reason: errorMessage(err),
						fields: { during: reason },
					});
				}
				await this.waitForSocketState(socket, SOCKET_STATE_CLOSED, SOCKET_TERMINATE_GRACE_MS);
			}
		}

		if ((socket.readyState ?? SOCKET_STATE_CLOSED) === SOCKET_STATE_CLOSED) {
			socket.removeListener?.("error", ignoreCleanupError);
		}
	}

	private async openGatewayEndpoint(
		signal: AbortSignal,
		timeoutMs: number,
	): Promise<{ endpoint: string; ticket: string }> {
		let responseData: unknown;
		let onAbort: (() => void) | undefined;
		try {
			const aborted = new Promise<never>((_resolve, reject) => {
				if (signal.aborted) {
					reject(signal.reason instanceof Error ? signal.reason : new Error("stream gateway request aborted"));
					return;
				}
				onAbort = () => {
					reject(signal.reason instanceof Error ? signal.reason : new Error("stream gateway request aborted"));
				};
				signal.addEventListener("abort", onAbort, { once: true });
			});
			const request = http.post(
				DINGTALK_STREAM_GATEWAY_URL,
				{
					clientId: this.options.clientId,
					clientSecret: this.options.clientSecret,
					ua: "pipiclaw-dingtalk-stream/1.0",
					subscriptions: [{ type: "CALLBACK", topic: TOPIC_ROBOT }],
				},
				{
					timeout: timeoutMs,
					signal,
					headers: {
						// Without Accept: application/json, DingTalk's gateway defaults to XML.
						Accept: "application/json",
						"Content-Type": "application/json",
					},
				},
			);
			// Prevent an unhandled rejection if the request rejects after abort won the race.
			request.catch(() => undefined);
			const res = await Promise.race([request, aborted]);
			responseData = res.data;
		} catch (err) {
			const info = describeDingTalkHttpError(err);
			const details = [
				info.status !== undefined ? `HTTP ${info.status}` : undefined,
				info.code ? `code=${info.code}` : undefined,
				info.reason,
			]
				.filter(Boolean)
				.join(" ");
			throw new Error(`DingTalk stream gateway request failed: ${details}`);
		} finally {
			if (onAbort) signal.removeEventListener("abort", onAbort);
		}

		if (!isRecord(responseData)) {
			throw new Error("DingTalk stream gateway returned invalid endpoint or ticket");
		}
		const endpoint = typeof responseData.endpoint === "string" ? responseData.endpoint.trim() : "";
		const ticket = typeof responseData.ticket === "string" ? responseData.ticket.trim() : "";
		if (!endpoint || !ticket || (!endpoint.startsWith("wss://") && !endpoint.startsWith("ws://"))) {
			throw new Error("DingTalk stream gateway returned invalid endpoint or ticket");
		}
		return { endpoint, ticket };
	}

	private openWebSocket(endpoint: string, ticket: string, signal: AbortSignal, timeoutMs: number): Promise<WebSocket> {
		// Concatenate ticket verbatim to match DingTalk's gateway expectations (avoid double-encoding).
		const wsUrl = `${endpoint}?ticket=${ticket}`;
		const ws = new WebSocket(wsUrl, {
			rejectUnauthorized: true,
			handshakeTimeout: Math.max(1_000, timeoutMs),
		});
		this.socket = ws;
		const swallowError = () => undefined;

		return new Promise<WebSocket>((resolve, reject) => {
			let settled = false;
			const cleanupHandshake = () => {
				ws.removeListener?.("open", onOpen);
				ws.removeListener?.("error", onError);
				ws.removeListener?.("close", onClose);
				signal.removeEventListener("abort", onAbort);
			};
			const finishError = (err: Error) => {
				if (settled) return;
				settled = true;
				// Keep a sink attached before removing onError so an error emitted between abort and
				// cleanupSocket never crashes the process as an unhandled EventEmitter error.
				ws.on("error", swallowError);
				cleanupHandshake();
				reject(err);
			};
			const onOpen = () => {
				if (settled) return;
				settled = true;
				cleanupHandshake();
				resolve(ws);
			};
			const onError = (err: Error) => finishError(err);
			const onClose = (code: number, reason: Buffer) => {
				const reasonText = reason?.toString?.("utf-8") ?? "";
				finishError(
					new Error(`stream socket closed during handshake (code=${code}${reasonText ? ` ${reasonText}` : ""})`),
				);
			};
			const onAbort = () => {
				const abortReason = signal.reason instanceof Error ? signal.reason : new Error("stream handshake aborted");
				finishError(abortReason);
			};

			if (signal.aborted) {
				ws.on("error", swallowError);
				onAbort();
				return;
			}
			ws.on("open", onOpen);
			ws.on("error", onError);
			ws.on("close", onClose);
			signal.addEventListener("abort", onAbort, { once: true });
		});
	}

	private async connectWithTimeout(): Promise<WebSocket> {
		const startedAt = Date.now();
		const attemptAbort = new AbortController();
		this.activeConnectAbort = attemptAbort;
		const timeoutHandle = this.setTrackedTimeout(() => {
			attemptAbort.abort(new Error(`connect timed out after ${CONNECT_ATTEMPT_TIMEOUT_MS}ms`));
		}, CONNECT_ATTEMPT_TIMEOUT_MS);

		try {
			const { endpoint, ticket } = await this.openGatewayEndpoint(attemptAbort.signal, CONNECT_ATTEMPT_TIMEOUT_MS);
			if (attemptAbort.signal.aborted || this.options.isStopped()) {
				const reason = attemptAbort.signal.reason;
				throw reason instanceof Error ? reason : new Error("stream connection cancelled before websocket open");
			}
			const remainingMs = Math.max(1, CONNECT_ATTEMPT_TIMEOUT_MS - (Date.now() - startedAt));
			const ws = await this.openWebSocket(endpoint, ticket, attemptAbort.signal, remainingMs);
			if (
				attemptAbort.signal.aborted ||
				this.options.isStopped() ||
				this.socket !== ws ||
				ws.readyState !== SOCKET_STATE_OPEN
			) {
				throw new Error("stream socket did not reach open state");
			}
			return ws;
		} finally {
			clearTimeout(timeoutHandle);
			if (this.activeConnectAbort === attemptAbort) {
				this.activeConnectAbort = null;
			}
		}
	}

	private handleDownstreamFrame(raw: RawData): void {
		let parsed: unknown;
		try {
			parsed = JSON.parse(decodeRawData(raw));
		} catch (err) {
			log.logWarn("dingtalk.stream.parse_failed", "Stream frame parse failed", { reason: errorMessage(err) });
			return;
		}
		if (!isRecord(parsed)) return;

		const frameType = typeof parsed.type === "string" ? parsed.type : "";
		const headers = isRecord(parsed.headers) ? parsed.headers : undefined;
		const topic = typeof headers?.topic === "string" ? headers.topic : "";

		if (frameType === "SYSTEM") {
			if (topic === "ping") {
				this.sendFrame({
					code: 200,
					headers: parsed.headers,
					message: "OK",
					data: parsed.data,
				});
				return;
			}
			if (topic === "disconnect") {
				log.logWarn("dingtalk.connection.disconnected", "Server sent a disconnect event");
				if (!this.options.isStopped()) {
					const stable = this.recordDisconnectStability();
					this.doReconnect(stable).catch((err) => {
						log.logWarn("dingtalk.reconnect.failed", "Reconnect failed", { reason: errorMessage(err) });
					});
				}
			}
			return;
		}

		if (frameType === "CALLBACK" && topic === TOPIC_ROBOT) {
			this.options.onRawMessage(parsed as DingTalkDownStream);
		}
	}

	private attachSocketListeners(ws: WebSocket): void {
		ws.on("pong", () => {
			if (this.socket !== ws) return;
			this.lastSocketAvailableTime = Date.now();
		});

		ws.on("error", (err) => {
			if (this.socket !== ws) return;
			log.logWarn("dingtalk.socket.error", "WebSocket error", { reason: errorMessage(err) });
		});

		ws.on("close", (code, reason) => {
			if (this.socket !== ws) return;
			log.logWarn("dingtalk.socket.closed", "WebSocket closed", {
				fields: { code, reason: String(reason ?? "") },
			});
			if (this.options.isStopped() || this.isReconnecting || this.reconnectTimer) return;
			const stable = this.recordDisconnectStability();
			this.scheduleReconnect(stable ? 1000 : 0, stable);
		});

		ws.on("message", (raw) => {
			if (this.socket !== ws) return;
			this.lastSocketAvailableTime = Date.now();
			this.handleDownstreamFrame(raw);
		});
	}

	private recordDisconnectStability(): boolean {
		const stable = this.connectedAt > 0 && Date.now() - this.connectedAt >= 30_000;
		const allowFastReconnect = stable || this.reconnectAttempts === 0;
		this.connectedAt = 0;
		this.reconnectAttempts = stable ? 0 : this.reconnectAttempts + 1;
		return allowFastReconnect;
	}

	private scheduleReconnect(delayMs: number, immediate: boolean): void {
		if (this.options.isStopped()) {
			return;
		}
		// An attempt is already in flight; it owns the retry loop and will
		// reschedule itself on failure. Scheduling here would be redundant and,
		// worse, tear down a just-established socket if the attempt has already
		// succeeded by the time this fires.
		if (this.isReconnecting) {
			return;
		}
		this.clearReconnectTimer();
		this.reconnectTimer = this.setTrackedTimeout(() => {
			this.reconnectTimer = null;
			this.doReconnect(immediate).catch((err) => {
				log.logWarn("dingtalk.reconnect.failed", "Reconnect failed", { reason: errorMessage(err) });
			});
		}, delayMs);
	}

	private async doReconnect(immediate = false): Promise<boolean> {
		if (this.isReconnecting || this.options.isStopped()) return false;
		this.isReconnecting = true;
		let connectionFailed = false;
		let connected = false;
		this.clearReconnectTimer();
		this.clearKeepAliveTimer();

		if (!immediate && this.reconnectAttempts > 0) {
			const delay = Math.min(1000 * 2 ** this.reconnectAttempts + Math.random() * 1000, 30000);
			log.logEvent("info", "runtime.dingtalk.reconnect_scheduled", "Reconnect scheduled", {
				fields: { delayMs: delay },
			});
			await this.waitForDelay(delay);
			if (this.options.isStopped()) {
				this.isReconnecting = false;
				return false;
			}
		}

		try {
			if (this.socket) {
				await this.cleanupSocket("reconnect");
			}

			const ws = await this.connectWithTimeout();
			this.attachSocketListeners(ws);

			this.lastSocketAvailableTime = Date.now();
			this.connectedAt = Date.now();
			log.logEvent("info", "runtime.dingtalk.stream_connected", "Connected to stream");
			if (!this.hasReportedReady) {
				log.logConnected();
				this.hasReportedReady = true;
			}
			connected = true;

			// Setup keep alive
			this.clearKeepAliveTimer();
			this.keepAliveTimer = this.setTrackedInterval(() => {
				if (this.options.isStopped()) return;
				if (this.connectedAt > 0 && Date.now() - this.connectedAt >= 30_000) {
					this.reconnectAttempts = 0;
				}

				const elapsed = Date.now() - this.lastSocketAvailableTime;
				if (elapsed > 90 * 1000) {
					// No pong / activity for >90s: the socket is (half-)dead and may
					// never emit a close event. Outbound replies and cards use independent
					// HTTP requests, so reconnecting the inbound Stream WS never interrupts
					// in-flight turns — and restores `/stop` and `/steer` reception during
					// long turns. scheduleReconnect no-ops if an attempt is already in flight
					// or the bot has stopped.
					log.logWarn("dingtalk.connection.timeout", "Connection timeout (>90s); forcing reconnect");
					this.scheduleReconnect(1000, true);
					return;
				}

				try {
					const s = this.socket;
					if (s?.readyState === SOCKET_STATE_OPEN) {
						s.ping?.();
					}
				} catch (_err) {
					// Ignore
				}
			}, 30 * 1000);
		} catch (err) {
			await this.cleanupSocket("reconnect failure");
			this.reconnectAttempts++;
			connectionFailed = true;
			log.logWarn("dingtalk.connect.failed", "Connection failed", { reason: errorMessage(err) });
		} finally {
			this.isReconnecting = false;
		}

		// Auto-retry on failure with exponential backoff
		if (connectionFailed && !this.options.isStopped()) {
			this.scheduleReconnect(0, false);
		}
		return connected;
	}
}
