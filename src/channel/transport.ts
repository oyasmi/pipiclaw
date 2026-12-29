/**
 * The channel plane's transport contract: what the runtime asks of a transport.
 * A transport does two things — hand normalized inbound messages to the runtime's `Ingress`, and
 * render the runtime's structured output in its own protocol. Everything after authorization
 * (binding, commands, busy handling, queueing) is the runtime's, never a transport's.
 */
import type { ConversationKind } from "../desk/types.js";
import type { ChannelContext } from "./channel-context.js";
import type { InboundImage } from "./channel-event.js";
import type { GroupTurnContext, Ingress } from "./ingress.js";
import type { PrivateInputPort } from "./private-input.js";

export type TransportName = "dingtalk" | "webapi";

export interface TransportPolicy {
	/** How a plain message is handled while its channel is busy. */
	whenBusy: "steer" | "followUp" | "queue";
	/** Whether the text `/stop`, `/steer` and `/followup` are accepted; a transport with its own control calls says false. */
	textControlCommands: boolean;
}

/** What one turn is about; the transport needs it to find the right conversation to answer into. */
export interface TurnInfo {
	channelId: string;
	user: string;
	userName?: string;
	text: string;
	images?: InboundImage[];
	/** The transport's correlation reference (`InboundMessage.ref`); a wake has none. */
	ref?: string;
	ts: string;
	context?: import("./turn-context.js").TurnContext;
	/** Group-chat trigger signals for human group turns; absent for DMs, TUI, and wakes. */
	groupContext?: GroupTurnContext;
}

export interface PushMessage {
	text: string;
	/** Names the message where the transport shows a title (DingTalk's conversation list). */
	title?: string;
	/** The text is already markdown (a command reply); a transport that would otherwise guess honours it. */
	markdown?: boolean;
	/** Answering this inbound message: the `ref` it carried. */
	ref?: string;
	/** Stable idempotency key for at-least-once proactive pushes (e.g. persisted task deliveries). */
	deliveryId?: string;
}

/**
 * A file the agent wants to push to a channel as a native attachment. Bytes travel in-band
 * (`data`) so the sender is decoupled from where the file physically lives: the `send_media`
 * tool reads it through its `Executor` (which may be remote) and hands over the bytes.
 */
export interface OutboundMedia {
	data: Buffer;
	/** Display name shown to the recipient (e.g. "report.pdf"). */
	fileName: string;
	/** `image` renders inline; `file` is a downloadable attachment. */
	kind: "image" | "file";
}

/** The `send_media` tool's exit: the channel's transport sends the file. */
export type SendMedia = (channelId: string, media: OutboundMedia) => Promise<MediaSendResult>;

export interface MediaSendResult {
	ok: boolean;
	/** Why it failed, written for the agent: it says what to do instead. */
	error?: string;
}

/** One group member to @mention with a real platform notification. */
export interface GroupMention {
	/** Platform user ID (DingTalk staffId / userId). */
	userId: string;
	/** Optional display name (e.g. "张三") for card @ rendering, fallback text, and receipts. */
	name?: string;
}

export interface GroupMessageRequest {
	text: string;
	title?: string;
	mentions?: readonly GroupMention[];
}

export type GroupMessageDelivery = "session_webhook" | "card" | "plain" | "plain_fallback";

export interface GroupMessageResult {
	ok: boolean;
	/** Actual delivery path taken, so callers can detect mention downgrade honestly. */
	delivery?: GroupMessageDelivery;
	/** Whether real @mentions were delivered when requested; `true` when no mentions were requested. */
	mentionsDelivered?: boolean;
	/** Model-facing error explaining what happened and what to do next. */
	error?: string;
}

export interface KnownGroupChannel {
	channelId: string;
	name?: string;
}

/** Tool-facing port for proactive group messaging and known-group discovery. */
export interface GroupMessenger {
	send(channelId: string, message: GroupMessageRequest): Promise<GroupMessageResult>;
	listGroups(): KnownGroupChannel[];
	/** Optional: deliver a file/image to a known group channel (enables cross-channel `send_media`). */
	sendMedia?: SendMedia;
}

/** Read-only ingress endpoint info exposed by a transport hosting inbound HTTP triggers. */
export interface TriggerEndpointInfo {
	/** Absolute path to the local Unix socket when enabled (accepts unauthenticated local triggers). */
	readonly socketPath?: string;
	/** Base URL for the TCP Web API listener when configured (e.g. `http://127.0.0.1:8787`). */
	readonly tcpBaseUrl?: string;
}

export interface OpenTurnOptions {
	quiet: boolean;
	/** Set on awaited background wakes (job/delegation completion or inbound trigger) where deferred progress visibility is desired. */
	presentation?: "awaited";
}

export interface Transport {
	readonly name: TransportName;
	readonly policy: TransportPolicy;
	/** Start receiving. `ingress` is the one place inbound messages go. */
	start(ingress: Ingress): Promise<void>;
	/**
	 * Shutdown, first half: take no new messages (`ingress` is not called afterwards), but keep
	 * delivering — turns already running still finish through `openTurn`/`push` while the runtime
	 * waits for them.
	 */
	stopAccepting(): Promise<void>;
	/** Shutdown, second half, once the turns are done: close every connection and release state. */
	stop(): Promise<void>;
	/**
	 * One turn's output port. A `quiet` turn shows no progress; only its answer is delivered.
	 * Every human message the ingress accepted (`started` or `queued`) gets exactly one `openTurn`
	 * and one `finish`, whether it runs the agent or only answers a command — unless it is
	 * `dropped` first, or the process ends.
	 */
	openTurn(turn: TurnInfo, opts: OpenTurnOptions): ChannelContext;
	/** Outside any turn: command replies, receipts, task reports, wake-failure notices. Whether it was delivered. */
	push(channelId: string, message: PushMessage): Promise<boolean>;
	/**
	 * Messages that were queued behind a running turn were dropped without ever running (`/stop`,
	 * `/new`); `refs` are the `ref`s they carried. A transport that tracks each message to an end
	 * (the Web API's responses) closes them here; one that does not simply omits this.
	 */
	dropped?(channelId: string, refs: string[]): void;
	/**
	 * Whether the channel can receive files from `send_media`. Absent means it can; `false` keeps the
	 * tool (and its guidance) away from the model, rather than offering one that always fails.
	 */
	readonly sendsMedia?: boolean;
	/** Whether the channel supports inline secret entry cards (`request_private_input`). */
	readonly supportsPrivateInput?: boolean;
	/** Transport-owned non-secret registration port backing `request_private_input`. */
	readonly privateInputPort?: PrivateInputPort;
	/** Present on transports hosting inbound HTTP trigger endpoints (e.g. Web API socket / TCP). */
	readonly triggerEndpoints?: TriggerEndpointInfo;
	/** The `send_media` tool's exit. */
	sendMedia(channelId: string, media: OutboundMedia): Promise<MediaSendResult>;
	/**
	 * Optional proactive group messaging with optional real @mentions. Transports that
	 * do not host group chats omit this and `listGroupChannels`.
	 */
	sendGroupMessage?(channelId: string, message: GroupMessageRequest): Promise<GroupMessageResult>;
	/** Known group channel ids this transport can deliver to via `sendGroupMessage`. */
	listGroupChannels?(): string[];
	/**
	 * Optional desk restriction for a channel owned by a desk-scoped principal (e.g. a Web API TCP
	 * key with `desks: [...]`). `undefined` means unrestricted; an empty array means no desk allowed.
	 */
	allowedDesksForChannel?(channelId: string): readonly string[] | undefined;
	/** How a user sees this channel in `/desk`, `/tasks`, `/events` and CHANNELS.md. */
	describe(channelId: string, knownName?: string): string;
	/** The conversation kind (`conversations/<kind>-<n>/`) this transport gives the channel; `undefined` if it is not its address. */
	conversationKindOf(channelId: string): ConversationKind | undefined;
}
