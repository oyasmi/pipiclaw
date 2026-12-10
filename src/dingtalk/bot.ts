/**
 * The DingTalk side of the wire: owns the Stream connection, the AI cards, media and the plain-send
 * path, and hands every authorized inbound message to the runtime's ingress. It routes nothing and
 * queues nothing — commands, busy handling and turn ordering are the runtime's (spec 061, D6). The
 * Stream socket, access token, AI cards, media and inbound parsing are separate collaborators
 * (`connection.ts`, `access-token.ts`, `cards.ts`, `media.ts`, `inbound.ts`) that this class wires
 * together and forwards to.
 */
import type {
	GroupMention,
	GroupMessageRequest,
	GroupMessageResult,
	MediaSendResult,
	OutboundMedia,
} from "../channel/transport.js";
import * as log from "../log.js";
import { AccessTokenProvider } from "./access-token.js";
import {
	type ConversationMeta,
	deriveMarkdownTitle,
	formatPlainFallbackMentionText,
	hasMarkdownSyntax,
	sendRobotMessage,
	sendViaSessionWebhook,
} from "./api.js";
import { CardController } from "./cards.js";
import { type BusyMessageMode, type DingTalkConfig, normalizeBusyMessageDefault } from "./config.js";
import { StreamConnection } from "./connection.js";
import { ConversationMetaStore } from "./conversation-meta.js";
import type { DeliveryPort } from "./delivery.js";
import { type DingTalkIngress, InboundMessages } from "./inbound.js";
import { DingTalkMedia } from "./media.js";
import {
	type FinalDelivery,
	finalDeliveryOf,
	normalizeResponseMode,
	type ProgressStyle,
	progressStyleOf,
	type ResponseMode,
} from "./response-mode.js";

// Channel metadata is persisted on disk, so these in-memory caches can be safely
// reclaimed after inactivity. A stale unfinished card falls back to a fresh card
// on the next update rather than retaining one channel forever.
const CHANNEL_CACHE_TTL_MS = 60 * 60 * 1000;
const CHANNEL_CACHE_SWEEP_MS = 10 * 60 * 1000;
/** Treat an inbound `sessionWebhook` as expired this far ahead of its timestamp to avoid races. */
const SESSION_WEBHOOK_SAFETY_MARGIN_MS = 60_000;

function isBlockedMentionUserId(userId: string): boolean {
	return /^@?all$/i.test(userId) || userId.startsWith("$:");
}

function normalizeMentions(raw: readonly GroupMention[] | undefined): GroupMention[] {
	if (!raw || raw.length === 0) return [];
	const seen = new Set<string>();
	const result: GroupMention[] = [];
	for (const item of raw) {
		const userId = item.userId.trim();
		if (!userId || isBlockedMentionUserId(userId) || seen.has(userId)) continue;
		seen.add(userId);
		const name = item.name?.trim();
		result.push(name ? { userId, name } : { userId });
	}
	return result;
}

export class DingTalkBot implements DeliveryPort {
	private config: DingTalkConfig;

	private tokens: AccessTokenProvider;
	private conversations: ConversationMetaStore;
	private cards: CardController;
	private media: DingTalkMedia;
	private inbound: InboundMessages;
	private connection: StreamConnection;

	private channelLastActiveAt = new Map<string, number>();
	private channelCacheSweepTimer: NodeJS.Timeout | null = null;
	private isStopped = false;

	constructor(ingress: DingTalkIngress, config: DingTalkConfig) {
		this.config = {
			...config,
			busyMessageDefault: normalizeBusyMessageDefault(config.busyMessageDefault),
			responseMode: normalizeResponseMode(config.responseMode),
			...(config.groupResponseMode !== undefined
				? { groupResponseMode: normalizeResponseMode(config.groupResponseMode) }
				: {}),
			cardAutoLayout: config.cardAutoLayout ?? true,
		};
		this.channelCacheSweepTimer = setInterval(() => this.cleanupIdleChannelCaches(), CHANNEL_CACHE_SWEEP_MS);
		this.channelCacheSweepTimer.unref?.();

		this.tokens = new AccessTokenProvider(this.config);
		this.conversations = new ConversationMetaStore(this.config, (channelId) => this.touchChannel(channelId));
		const getAccessToken = () => this.tokens.get();
		const sendRobot = (meta: ConversationMeta, msgKey: string, msgParam: string) =>
			sendRobotMessage({ config: this.config, getAccessToken }, meta, msgKey, msgParam);
		this.cards = new CardController({
			config: this.config,
			getAccessToken,
			getConversationMeta: (channelId) => this.conversations.get(channelId),
			sendPlain: (channelId, text, opts) => this.sendPlain(channelId, text, opts),
		});
		this.media = new DingTalkMedia({
			config: this.config,
			getAccessToken,
			getConversationMeta: (channelId) => this.conversations.get(channelId),
			sendRobotMessage: sendRobot,
			downloadMessageFile: (downloadCode, maxBytes) => this.downloadMessageFile(downloadCode, maxBytes),
		});
		this.connection = new StreamConnection({
			clientId: this.config.clientId,
			clientSecret: this.config.clientSecret,
			isStopped: () => this.isStopped,
			onRawMessage: (msg) => this.inbound.handleRawMessage(msg),
		});
		this.inbound = new InboundMessages({
			config: this.config,
			ingress,
			conversations: this.conversations,
			isStopped: () => this.isStopped,
			ack: (messageId) => this.connection.ack(messageId),
			collectAttachments: (parsed) => this.media.collectInboundAttachments(parsed),
			sendPlain: (channelId, text) => this.sendPlain(channelId, text),
		});
	}

	get busyMessageDefault(): BusyMessageMode {
		return normalizeBusyMessageDefault(this.config.busyMessageDefault);
	}

	get responseMode(): ResponseMode {
		return normalizeResponseMode(this.config.responseMode);
	}

	get groupResponseMode(): ResponseMode {
		return this.config.groupResponseMode ? normalizeResponseMode(this.config.groupResponseMode) : this.responseMode;
	}

	get progressStyle(): ProgressStyle {
		return progressStyleOf(this.responseMode);
	}

	get finalDelivery(): FinalDelivery {
		return finalDeliveryOf(this.responseMode);
	}

	get groupProgressStyle(): ProgressStyle {
		return progressStyleOf(this.groupResponseMode);
	}

	get groupFinalDelivery(): FinalDelivery {
		return finalDeliveryOf(this.groupResponseMode);
	}

	// ==========================================================================
	// Public API
	// ==========================================================================

	async start(): Promise<void> {
		if (!this.config.clientId || !this.config.clientSecret) {
			log.logWarn("dingtalk.config.missing_credentials", "clientId / clientSecret not configured");
			return;
		}

		if (!this.config.cardTemplateId) {
			log.logWarn(
				"dingtalk.config.missing_card_template",
				"cardTemplateId not configured; AI Card streaming is off",
			);
		}

		log.logEvent("info", "runtime.dingtalk.connecting", "Initializing stream client", {
			fields: { clientIdPrefix: this.config.clientId.substring(0, 8) },
		});

		await this.connection.start();
	}

	async stop(): Promise<void> {
		log.logInfoEvent("dingtalk.bot.stopping", "Stopping bot");
		this.isStopped = true;
		this.connection.clearAllTimers();
		if (this.channelCacheSweepTimer) {
			clearInterval(this.channelCacheSweepTimer);
			this.channelCacheSweepTimer = null;
		}
		await this.connection.disconnect();
	}

	/**
	 * A turn is being processed: the keep-alive watchdog must not tear the socket down under it.
	 * Returns the release to call when the turn is over.
	 */
	holdConnection(): () => void {
		this.connection.beginMessageProcessing();
		let released = false;
		return () => {
			if (released) return;
			released = true;
			this.connection.endMessageProcessing();
		};
	}

	/** Test seam (spec 048): true while an inbound message is still being downloaded or handed over. */
	hasPendingIngest(): boolean {
		return this.inbound.hasPendingIngest();
	}

	// ==========================================================================
	// AI Card operations (see cards.ts)
	// ==========================================================================

	/** Capture the current turn's identity; close, /stop and /new invalidate it. */
	getCardGeneration(channelId: string): symbol {
		return this.cards.getCardGeneration(channelId);
	}

	isCardGenerationCurrent(channelId: string, generation: symbol): boolean {
		return this.cards.isCardGenerationCurrent(channelId, generation);
	}

	/** Get or create an AI card without joining an earlier turn's in-flight creation. */
	async ensureCard(channelId: string, generation?: symbol): Promise<void> {
		return this.cards.ensureCard(channelId, generation);
	}

	/** Replace the active card content with a full snapshot. */
	async replaceCard(
		channelId: string,
		content: string,
		finalize: boolean = false,
		failed: boolean = false,
		generation?: symbol,
	): Promise<boolean> {
		return this.cards.replaceCard(channelId, content, finalize, failed, generation);
	}

	/** False after this process has seen the template reject an appended fragment. */
	supportsStreamingAppend(): boolean {
		return this.cards.supportsStreamingAppend();
	}

	/** Append a delta to the active card transcript. */
	async appendToCard(
		channelId: string,
		content: string,
		finalize: boolean = false,
		failed: boolean = false,
		generation?: symbol,
	): Promise<boolean> {
		return this.cards.appendToCard(channelId, content, finalize, failed, generation);
	}

	/** Finalize and remove the active card for a channel. */
	async finalizeCard(
		channelId: string,
		content: string,
		generation?: symbol,
		mentions?: readonly GroupMention[],
	): Promise<boolean> {
		return this.cards.finalizeCard(channelId, content, generation, mentions);
	}

	/** Finish progress only: never create a card or send a fallback chat message. */
	async finalizeExistingCard(channelId: string, content: string, generation?: symbol): Promise<boolean> {
		return this.cards.finalizeExistingCard(channelId, content, generation);
	}

	/** Invalidate this turn's local state. This is not a remote message deletion. */
	discardCard(channelId: string, generation?: symbol): void {
		this.cards.discardCard(channelId, generation);
	}

	/**
	 * Send a normal message natively mapping DM and Group to correct endpoints (fallback when no card).
	 *
	 * Only the message shape is decided here; the DM-vs-group routing and the POST itself belong to
	 * `sendRobotMessage`, which every other outbound message type already goes through.
	 *
	 * `opts` lets a caller that already knows what it produced (a command reply) state the format
	 * and a real title instead of the regex guess below, which exists only for callers — free-form
	 * notices, `replaceWithFinal` — that do not know their own content ahead of time (review
	 * 2026-08-24 §1.3c).
	 */
	async sendPlain(
		channelId: string,
		text: string,
		opts?: { title?: string; markdown?: boolean; mentions?: readonly GroupMention[] },
	): Promise<boolean> {
		const meta = this.conversations.get(channelId);
		if (!meta) {
			log.logWarn("dingtalk.send.no_metadata", "Plain message not sent: no conversation metadata", {
				channelId: channelId,
			});
			return false;
		}

		// When replying in a group with `mentions` (e.g. auto-@mentioning the asker), prefer a fresh
		// `sessionWebhook` so DingTalk triggers real `@` highlighting & notifications, falling back
		// cleanly to `groupMessages/send` if the webhook is absent or fails.
		const mentions = normalizeMentions(opts?.mentions);
		if (mentions.length > 0 && meta.conversationType === "2" && this.hasFreshSessionWebhook(meta)) {
			const webhookUrl = meta.sessionWebhook!;
			const sentViaWebhook = await sendViaSessionWebhook(webhookUrl, text, {
				title: opts?.title,
				markdown: opts?.markdown,
				mentions,
				onRejected: () => this.invalidateSessionWebhook(channelId, webhookUrl),
			});
			if (sentViaWebhook) return true;
		}

		const hasMarkdown = opts?.markdown ?? hasMarkdownSyntax(text);
		const title = opts?.title?.trim() || deriveMarkdownTitle(text);
		const msgKey = hasMarkdown ? "sampleMarkdown" : "sampleText";
		const msgParam = hasMarkdown ? JSON.stringify({ text, title }) : JSON.stringify({ content: text });

		return sendRobotMessage({ config: this.config, getAccessToken: () => this.tokens.get() }, meta, msgKey, msgParam);
	}

	private hasFreshSessionWebhook(meta: ConversationMeta): boolean {
		return (
			Boolean(meta.sessionWebhook) &&
			meta.sessionWebhookExpiredTime !== undefined &&
			Date.now() < meta.sessionWebhookExpiredTime - SESSION_WEBHOOK_SAFETY_MARGIN_MS
		);
	}

	private invalidateSessionWebhook(channelId: string, webhookUrl: string): void {
		const current = this.conversations.get(channelId);
		if (!current || current.sessionWebhook !== webhookUrl) return;
		this.conversations.set(channelId, {
			conversationId: current.conversationId,
			conversationType: current.conversationType,
			senderId: current.senderId,
		});
	}

	/** All known DingTalk group channel ids recorded in `conversations.json`. */
	listGroupChannels(): string[] {
		return this.conversations.listGroupChannelIds();
	}

	/**
	 * Send a proactive group message with optional real `@mentions` (spec 077):
	 * - No mentions → `groupMessages/send` (`delivery: "plain"`).
	 * - With mentions → fresh `sessionWebhook` → standalone AI Card (`imGroupOpenDeliverModel.atUserIds`)
	 *   → plain group message fallback (`delivery: "plain_fallback"`, `mentionsDelivered: false`).
	 */
	async sendGroupMessage(channelId: string, message: GroupMessageRequest): Promise<GroupMessageResult> {
		const meta = this.conversations.get(channelId);
		if (!meta || meta.conversationType !== "2") {
			return {
				ok: false,
				error: `Unknown DingTalk group channel "${channelId}".`,
			};
		}

		const mentions = normalizeMentions(message.mentions);
		const plainOpts = message.title !== undefined ? { title: message.title, markdown: true } : undefined;
		if (mentions.length === 0) {
			const sent = await this.sendPlain(channelId, message.text, plainOpts);
			return sent
				? { ok: true, delivery: "plain", mentionsDelivered: true }
				: { ok: false, error: "Failed to send message to DingTalk group." };
		}

		if (this.hasFreshSessionWebhook(meta) && meta.sessionWebhook) {
			const webhookUrl = meta.sessionWebhook;
			const sentViaWebhook = await sendViaSessionWebhook(webhookUrl, message.text, {
				title: message.title,
				mentions,
				onRejected: () => this.invalidateSessionWebhook(channelId, webhookUrl),
			});
			if (sentViaWebhook) {
				return { ok: true, delivery: "session_webhook", mentionsDelivered: true };
			}
		}

		if (this.config.cardTemplateId) {
			const sentViaCard = await this.cards.sendGroupCard(channelId, message.text, mentions);
			if (sentViaCard) {
				return { ok: true, delivery: "card", mentionsDelivered: true };
			}
		}

		const fallbackText = formatPlainFallbackMentionText(message.text, mentions);
		const sentFallback = await this.sendPlain(channelId, fallbackText, plainOpts);
		if (sentFallback) {
			log.logWarn("dingtalk.group_message.mention_fallback", "Group message sent without real mentions", {
				channelId,
				fields: { mentionCount: mentions.length },
			});
			return { ok: true, delivery: "plain_fallback", mentionsDelivered: false };
		}
		return {
			ok: false,
			error: "Failed to send message to DingTalk group across session webhook, card, and plain fallback paths.",
		};
	}

	// ==========================================================================
	// Media (image / file) delivery (see media.ts)
	// ==========================================================================

	sendMedia(channelId: string, media: OutboundMedia): Promise<MediaSendResult> {
		return this.media.sendMedia(channelId, media);
	}

	/**
	 * Inbound file fetch used while collecting attachments (`media.ts`). `protected` so the
	 * deterministic e2e harness can override it and run the inbound path with zero network, the
	 * same pattern `HarnessDingTalkBot` already uses for outbound calls.
	 */
	protected downloadMessageFile(downloadCode: string, maxBytes?: number): Promise<{ data: Buffer } | null> {
		return this.media.downloadMessageFile(downloadCode, maxBytes);
	}

	private touchChannel(channelId: string): void {
		this.channelLastActiveAt.set(channelId, Date.now());
	}

	private cleanupIdleChannelCaches(now = Date.now()): void {
		const cutoff = now - CHANNEL_CACHE_TTL_MS;
		for (const [channelId, lastActiveAt] of this.channelLastActiveAt) {
			if (lastActiveAt > cutoff) continue;
			if (this.cards.hasCreationInFlight(channelId)) continue;

			if (this.cards.hasCardUpdatedSince(channelId, cutoff)) continue;
			this.cards.dropChannel(channelId);
			this.channelLastActiveAt.delete(channelId);
		}
	}
}
