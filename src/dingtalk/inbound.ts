/**
 * Inbound messages: acknowledge and deduplicate raw Stream frames, parse a robot message, apply the
 * sender/group allow-lists, download image attachments, and hand the result to the runtime's
 * ingress. The per-channel ingestion queue lives here so an attachment download can never be
 * overtaken by a later message on the same channel.
 */

import type { GroupTurnContext, InboundAttachment, InboundMessage, Ingress } from "../channel/ingress.js";
import * as log from "../log.js";
import { createSerialQueue } from "../shared/serial-queue.js";
import { errorMessage } from "../shared/text-utils.js";
import { isRecord } from "../shared/type-guards.js";
import { dingtalkDmChannelId, dingtalkGroupChannelId } from "./channel-ids.js";
import type { DingTalkConfig } from "./config.js";
import type { DingTalkDownStream } from "./connection.js";
import type { ConversationMetaStore } from "./conversation-meta.js";
import {
	type InboundQuotedMessage,
	isReplyToBotMessage,
	type ParsedInboundMessage,
	parseInboundMessage,
} from "./inbound-media.js";
import type { ReactionTarget } from "./reactions.js";

/** Slash commands settle locally in milliseconds; only conversation turns and busy steer/follow-up messages get a reaction. */
function shouldAddProcessingReaction(text: string): boolean {
	const trimmed = text.trim();
	if (!trimmed.startsWith("/")) return true;
	return /^\/(?:steer|followup)\s+\S/i.test(trimmed);
}

/**
 * Fail-closed allow-list matching (`[]` / omitted denies all; `"*"` allows all non-empty ids).
 * Non-empty values are required so malformed frames without a sender/group id never match `"*"`.
 */
function matchesAllowList(list: readonly string[] | undefined, value: string): boolean {
	if (!value || !list || list.length === 0) return false;
	return list.includes("*") || list.includes(value);
}

/**
 * DMs authorize solely via `allowFrom`; groups authorize if either the sender is trusted via
 * `allowFrom` or the group's native `conversationId` is trusted via `allowFromGroup`.
 */
function isInboundAuthorized(
	config: Pick<DingTalkConfig, "allowFrom" | "allowFromGroup">,
	target: { isGroup: boolean; senderId: string; conversationId: string },
): boolean {
	if (!target.isGroup) {
		return matchesAllowList(config.allowFrom, target.senderId);
	}
	if (!target.conversationId) return false;
	return (
		matchesAllowList(config.allowFrom, target.senderId) ||
		matchesAllowList(config.allowFromGroup, target.conversationId)
	);
}

interface DingTalkAtUser {
	dingtalkId?: string;
	staffId?: string;
}

interface DingTalkIncomingMessage {
	msgId?: string;
	senderStaffId?: string;
	senderId?: string;
	senderNick?: string;
	conversationId?: string;
	conversationType?: string;
	/** Group title. Present on group messages only; DingTalk omits it for DMs. */
	conversationTitle?: string;
	/** Bot's own encrypted DingTalk id in this callback (`$:LWCP_v1:$...`). */
	chatbotUserId?: string;
	/** All users @mentioned in this message (includes the bot when @bot or replying to bot). */
	atUsers?: DingTalkAtUser[];
	isReplyMsg?: boolean;
	/** Temporary per-session webhook for replying with native group @mentions. */
	sessionWebhook?: string;
	/** Epoch ms when `sessionWebhook` expires. */
	sessionWebhookExpiredTime?: number;
	msgtype?: string;
	text?: {
		content?: string;
		isReplyMsg?: boolean;
		repliedMsg?: InboundQuotedMessage;
	};
	repliedMsg?: InboundQuotedMessage;
	content?: {
		richText?: Array<Record<string, string>>;
		/** Present on `picture` / `file` / `audio` messages; see `inbound-media.ts`'s `parseInboundMessage`. */
		downloadCode?: string;
		recognition?: string;
		audioType?: string;
		fileName?: string;
	};
}

/** Extract group-chat trigger signals (reply-to-bot & other @mentioned teammates) for `[SILENT]` priors. */
function buildGroupTurnContext(data: DingTalkIncomingMessage): GroupTurnContext {
	const quotedBot = isReplyToBotMessage(data);
	const botId = typeof data.chatbotUserId === "string" ? data.chatbotUserId.trim() : "";
	const seen = new Set<string>();
	const otherMentionedUserIds: string[] = [];
	let otherMentionCount = 0;
	if (Array.isArray(data.atUsers)) {
		for (const entry of data.atUsers) {
			if (!isRecord(entry)) continue;
			const dingtalkId = typeof entry.dingtalkId === "string" ? entry.dingtalkId.trim() : "";
			const staffId = typeof entry.staffId === "string" ? entry.staffId.trim() : "";
			if (botId && dingtalkId === botId) continue;
			const dedupeKey = staffId || dingtalkId;
			if (!dedupeKey || seen.has(dedupeKey)) continue;
			seen.add(dedupeKey);
			otherMentionCount++;
			if (staffId) otherMentionedUserIds.push(staffId);
		}
	}
	const senderStaffId = typeof data.senderStaffId === "string" ? data.senderStaffId.trim() : "";
	return {
		...(quotedBot ? { quotedBot: true } : {}),
		...(otherMentionedUserIds.length > 0 ? { otherMentionedUserIds } : {}),
		...(otherMentionCount > 0 ? { otherMentionCount } : {}),
		...(!senderStaffId ? { senderIdUnmentionable: true } : {}),
	};
}

/** What the DingTalk side needs from the runtime: the one door inbound messages go through. */
export type DingTalkIngress = Pick<Ingress, "receive">;

export interface InboundMessagesDeps {
	config: DingTalkConfig;
	ingress: DingTalkIngress;
	conversations: ConversationMetaStore;
	isStopped: () => boolean;
	/** Acknowledge a downstream frame to DingTalk. */
	ack: (messageId: string) => void;
	collectAttachments: (parsed: ParsedInboundMessage) => Promise<{ text: string; attachments: InboundAttachment[] }>;
	sendPlain?: (channelId: string, text: string) => Promise<boolean>;
	addReaction?: (target: ReactionTarget) => void;
	attachReactionToActiveTurn?: (channelId: string, msgId: string) => Promise<void>;
	clearReaction?: (msgId: string) => Promise<void>;
}

export class InboundMessages {
	// Deduplication cache (Set for O(1) lookup, order array for FIFO eviction)
	private processedIds = new Set<string>();
	private processedIdsOrder: string[] = [];
	// Serializes "resolve inbound image attachments → build event → route" per channel: a message
	// needing a download must not be overtaken, in delivery order, by a later download-free
	// message on the same channel. `pendingInboundIngestCount` lets the bot's
	// `allChannelQueuesIdle()` see this in-flight network work, which `ChannelQueue.isIdle()`
	// alone cannot — the event has not been built yet, let alone enqueued.
	private inboundIngestQueue = createSerialQueue<string>();
	private pendingInboundIngestCount = 0;

	constructor(private deps: InboundMessagesDeps) {}

	/** True while an inbound message is still being ingested (downloading, not yet enqueued). */
	hasPendingIngest(): boolean {
		return this.pendingInboundIngestCount > 0;
	}

	/**
	 * Mark an ID as processed. Returns true if this is a new ID, false if already seen.
	 * Maintains a FIFO buffer of at most 200 entries.
	 */
	private markProcessed(id: string): boolean {
		if (this.processedIds.has(id)) return false;
		this.processedIds.add(id);
		this.processedIdsOrder.push(id);
		while (this.processedIdsOrder.length > 200) {
			this.processedIds.delete(this.processedIdsOrder.shift()!);
		}
		return true;
	}

	handleRawMessage(msg: DingTalkDownStream): { status: "SUCCESS"; message: string } {
		if (this.deps.isStopped()) {
			return { status: "SUCCESS", message: "OK" };
		}

		// 1. Immediate ACK
		if (msg.headers?.messageId) {
			this.deps.ack(msg.headers.messageId);
		}

		// 2. Protocol deduplication
		const messageId = msg.headers?.messageId;
		if (messageId && !this.markProcessed(messageId)) {
			return { status: "SUCCESS", message: "OK" };
		}

		try {
			const parsedData = typeof msg.data === "string" ? JSON.parse(msg.data) : msg.data;
			const data: DingTalkIncomingMessage = isRecord(parsedData) ? parsedData : {};

			// 3. Business logic deduplication
			const msgId = data.msgId;
			if (msgId && !this.markProcessed(msgId)) {
				return { status: "SUCCESS", message: "OK" };
			}

			// Fire-and-forget processing
			this.onStreamMessage(data).catch((err: unknown) => {
				log.logWarn("dingtalk.handler.failed", "Message handler failed", { reason: errorMessage(err) });
			});
		} catch (err) {
			log.logWarn("dingtalk.message.parse_failed", "Message parse failed", { reason: errorMessage(err) });
		}

		return { status: "SUCCESS", message: "OK" };
	}

	async onStreamMessage(data: DingTalkIncomingMessage): Promise<void> {
		const { config, ingress } = this.deps;
		if (this.deps.isStopped()) {
			return;
		}

		const parsed = parseInboundMessage(data);
		const senderStaffId = typeof data.senderStaffId === "string" ? data.senderStaffId.trim() : "";
		const rawSenderId = typeof data.senderId === "string" ? data.senderId.trim() : "";
		const senderId = senderStaffId || rawSenderId;
		const senderName = data.senderNick || "Unknown";
		const conversationId = typeof data.conversationId === "string" ? data.conversationId.trim() : "";
		const conversationType = data.conversationType || "1";
		const isGroup = conversationType === "2";
		const conversationTitle = typeof data.conversationTitle === "string" ? data.conversationTitle.trim() : "";

		const hasMedia = parsed.downloadCodes.length > 0 || (parsed.files?.length ?? 0) > 0;
		const msgtype = typeof data.msgtype === "string" ? data.msgtype.trim() || "unknown" : "unknown";
		const isUnsupportedMedia = !parsed.text && !hasMedia && msgtype !== "text" && msgtype !== "unknown";

		if (!parsed.text && !hasMedia && !isUnsupportedMedia) {
			log.logWarn("dingtalk.message.empty", "Empty message ignored", { fields: { msgtype } });
			return;
		}

		if (!isInboundAuthorized(config, { isGroup, senderId, conversationId })) {
			log.logWarn("dingtalk.message.unauthorized", "Unauthorized message ignored", {
				fields: {
					messageType: isGroup ? "group" : "dm",
					senderName,
					senderId,
					...(isGroup && conversationId ? { conversationId } : {}),
					...(isGroup && conversationTitle ? { conversationTitle } : {}),
				},
			});
			return;
		}

		// Determine channel ID
		const channelId = isGroup ? dingtalkGroupChannelId(conversationId) : dingtalkDmChannelId(senderId);

		if (isUnsupportedMedia) {
			log.logWarn("dingtalk.message.unsupported", "Unsupported message type rejected", {
				channelId,
				fields: { msgtype },
			});
			this.updateConversationMeta(channelId, conversationId, conversationType, senderId, data);
			// Only reply with an unsupported-type hint in DMs; in group chats stickers/cards/forwards
			// often hit the bot accidentally via quoted replies and should not spam the group.
			if (!isGroup) {
				await this.deps.sendPlain?.(
					channelId,
					`⚠️ 暂不支持直接解析 \`${msgtype}\` 类型消息，请改发文字、语音、图片或文件附件。`,
				);
			}
			return;
		}

		const msgId = typeof data.msgId === "string" ? data.msgId.trim() : "";
		const react = Boolean(msgId && conversationId) && shouldAddProcessingReaction(parsed.text);
		if (react) {
			this.deps.addReaction?.({ channelId, msgId, conversationId, conversationType });
		}

		// Parsing above is free; downloading image attachments below is a real network round-trip.
		// Serialize the whole "download attachments → hand over" unit per channel:
		// without this, a message needing a download can be overtaken, in delivery order, by a later
		// download-free message on the same channel.
		this.pendingInboundIngestCount++;
		try {
			await this.inboundIngestQueue.run(channelId, async () => {
				const { text: content, attachments } = await this.deps.collectAttachments(parsed);

				const groupContext = isGroup ? buildGroupTurnContext(data) : undefined;

				log.logEvent("info", "runtime.dingtalk.message_received", "Accepted incoming message", {
					ctx: { channelId, userName: senderName },
					fields: {
						messageType: isGroup ? "group" : "dm",
						messageLength: content.length,
						...(groupContext?.quotedBot ? { quotedBot: true } : {}),
						...(groupContext?.otherMentionCount ? { otherMentionCount: groupContext.otherMentionCount } : {}),
					},
				});

				// A group carries its title on every message; a DM has none, so the peer's nickname
				// is the only human-readable handle that channel will ever have.
				const channelName = (isGroup ? conversationTitle : senderName) || undefined;

				// Cache conversation metadata for card creation and sessionWebhook @mentions
				this.updateConversationMeta(channelId, conversationId, conversationType, senderId, data);

				const message: InboundMessage = {
					channelId,
					user: senderId,
					userName: senderName,
					text: content,
					ts: Date.now().toString(),
					...(msgId ? { ref: msgId } : {}),
					...(channelName ? { channelName } : {}),
					...(attachments.length > 0 ? { attachments } : {}),
					...(groupContext ? { groupContext } : {}),
				};
				const result = await ingress.receive(message);
				if (react) {
					if (result?.kind === "replied") {
						void this.deps.attachReactionToActiveTurn?.(channelId, msgId);
					} else if (result?.kind === "rejected") {
						void this.deps.clearReaction?.(msgId);
					}
				}
			});
		} catch (err) {
			if (react) void this.deps.clearReaction?.(msgId);
			throw err;
		} finally {
			this.pendingInboundIngestCount--;
		}
	}

	/**
	 * Persist conversation routing metadata for an authorized message, preserving an existing
	 * `sessionWebhook` if this frame omits it.
	 */
	private updateConversationMeta(
		channelId: string,
		conversationId: string,
		conversationType: string,
		senderId: string,
		data: DingTalkIncomingMessage,
	): void {
		const existing = this.deps.conversations.get(channelId);
		const incomingWebhook = typeof data.sessionWebhook === "string" ? data.sessionWebhook.trim() : "";
		const rawExpiredTime: unknown = data.sessionWebhookExpiredTime;
		const rawExpiry =
			typeof rawExpiredTime === "number"
				? rawExpiredTime
				: typeof rawExpiredTime === "string" && /^\d+$/.test(rawExpiredTime.trim())
					? Number(rawExpiredTime.trim())
					: undefined;
		// Default to a bounded 2h TTL when DingTalk omits `sessionWebhookExpiredTime`, never infinite.
		const incomingExpiry =
			rawExpiry !== undefined && Number.isFinite(rawExpiry) && rawExpiry > 0
				? rawExpiry
				: incomingWebhook
					? Date.now() + 2 * 60 * 60 * 1000
					: undefined;
		// Never let a slower-ingesting older frame overwrite a newer webhook with a later expiry.
		const keepExistingWebhook =
			Boolean(existing?.sessionWebhook) &&
			(!incomingWebhook ||
				(existing?.sessionWebhookExpiredTime !== undefined &&
					incomingExpiry !== undefined &&
					incomingExpiry < existing.sessionWebhookExpiredTime));
		const sessionWebhook = keepExistingWebhook
			? existing?.sessionWebhook
			: incomingWebhook || existing?.sessionWebhook;
		const sessionWebhookExpiredTime = keepExistingWebhook
			? existing?.sessionWebhookExpiredTime
			: incomingWebhook
				? incomingExpiry
				: existing?.sessionWebhookExpiredTime;
		this.deps.conversations.set(channelId, {
			conversationId,
			conversationType,
			senderId,
			...(sessionWebhook ? { sessionWebhook } : {}),
			...(sessionWebhook && sessionWebhookExpiredTime !== undefined ? { sessionWebhookExpiredTime } : {}),
		});
	}
}
