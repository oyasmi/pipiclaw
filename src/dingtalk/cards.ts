/**
 * AI Card lifecycle: create a progress card lazily with its first real snapshot, update it with
 * pure full-snapshot streaming frames (`isFull: true`), and finalize or discard it cleanly.
 * Also supports standalone one-shot group cards (`sendGroupCard`) for proactive `@mention` fallback.
 */
import axios from "axios";
import type { GroupMention } from "../channel/transport.js";
import * as log from "../log.js";
import { errorMessage } from "../shared/text-utils.js";
import { type ConversationMeta, DINGTALK_API, formatCardMentionText, http } from "./api.js";
import type { DingTalkConfig } from "./config.js";
import { CARD_REQUEST_MAX_BYTES } from "./progress.js";

interface AICard {
	instanceId: string;
	conversationId: string;
	accessToken: string;
	templateKey: string;
	createdAt: number;
	lastUpdated: number;
	content: string;
	finished: boolean;
	pendingWrite?: Promise<boolean>;
}

interface CardStreamOptions {
	finalize: boolean;
	failed: boolean;
}

const TOKEN_REFRESH_SECS = 90 * 60; // 1.5 hours (tokens expire after 2 hours)

export interface CardControllerDeps {
	config: DingTalkConfig;
	getAccessToken: () => Promise<string | null>;
	getConversationMeta: (channelId: string) => ConversationMeta | null;
}

export class CardController {
	// Active AI cards: channelId → AICard
	private activeCards = new Map<string, AICard>();
	private cardGenerations = new Map<string, symbol>();
	private cardCreationAttempted = new Set<symbol>();
	// Share creation within a turn, but never let a late old turn own a new turn's card.
	private cardCreationInFlight = new Map<string, { generation: symbol; promise: Promise<AICard | null> }>();

	constructor(private deps: CardControllerDeps) {}

	/** Capture the current turn's identity; close, /stop and /new invalidate it. */
	getCardGeneration(channelId: string): symbol {
		let generation = this.cardGenerations.get(channelId);
		if (!generation) {
			generation = Symbol(channelId);
			this.cardGenerations.set(channelId, generation);
		}
		return generation;
	}

	isCardGenerationCurrent(channelId: string, generation: symbol): boolean {
		return this.cardGenerations.get(channelId) === generation;
	}

	/**
	 * Open a progress card with `content` (when none is active yet) or replace the active card's
	 * content with a full snapshot (`isFull: true`). Never sends `isFull: false` append frames.
	 */
	async replaceCard(
		channelId: string,
		content: string,
		generation = this.getCardGeneration(channelId),
	): Promise<boolean> {
		if (!this.isCardGenerationCurrent(channelId, generation) || !content.trim()) return false;

		let card = this.activeCards.get(channelId);
		if (!card || card.finished) {
			if (!this.deps.config.cardTemplateId) return false;
			if (Buffer.byteLength(content) > CARD_REQUEST_MAX_BYTES) {
				log.logWarn("dingtalk.card.frame_too_large", "Card streaming skipped an oversized frame", {
					fields: { bytes: Buffer.byteLength(content) },
				});
				return false;
			}
			const created = await this.createCard(channelId, generation, content);
			if (!created || created.finished || !this.isCardGenerationCurrent(channelId, generation)) {
				return false;
			}
			if (created.content === content) return true;
			card = created;
		}
		return this.streamCard(card, content, { finalize: false, failed: false });
	}

	/** Finish an existing progress card with a one-line summary; never creates a new card. */
	async finalizeExistingCard(
		channelId: string,
		content: string,
		generation = this.getCardGeneration(channelId),
	): Promise<boolean> {
		if (!this.isCardGenerationCurrent(channelId, generation)) return false;
		const card = this.activeCards.get(channelId);
		if (!card || card.finished) return false;
		const snapshot = content.trim() ? content : card.content || "处理已结束。";
		const streamed = await this.streamCard(card, snapshot, { finalize: true, failed: false });
		if (streamed && this.activeCards.get(channelId) === card) {
			this.activeCards.delete(channelId);
		}
		return streamed;
	}

	/** Invalidate this turn's local state. This is not a remote message deletion. */
	discardCard(channelId: string, generation = this.cardGenerations.get(channelId)): void {
		if (!generation || !this.isCardGenerationCurrent(channelId, generation)) return;
		this.cardGenerations.delete(channelId);
		this.cardCreationAttempted.delete(generation);
		const card = this.activeCards.get(channelId);
		this.activeCards.delete(channelId);
		// /stop and /new may invalidate a turn before its controller gets to finish.
		if (card && !card.finished) {
			// One plain line. Keeping the transcript would leave an unfinished markdown document
			// in the chat, and a card cannot be deleted.
			void this.streamCard(card, "处理已结束。", { finalize: true, failed: false });
		}
	}

	/** True while this channel has a card being created (the idle-cache sweep must not reclaim it). */
	hasCreationInFlight(channelId: string): boolean {
		return this.cardCreationInFlight.has(channelId);
	}

	/** True when the channel's card was updated after `cutoffMs` (epoch ms). */
	hasCardUpdatedSince(channelId: string, cutoffMs: number): boolean {
		const card = this.activeCards.get(channelId);
		return card !== undefined && card.lastUpdated * 1000 > cutoffMs;
	}

	/** Forget everything held for an idle channel. */
	dropChannel(channelId: string): void {
		this.activeCards.delete(channelId);
		const generation = this.cardGenerations.get(channelId);
		if (generation) this.cardCreationAttempted.delete(generation);
		this.cardGenerations.delete(channelId);
	}

	/**
	 * Send a standalone, one-shot AI Card to a DingTalk group with optional real `@mentions`
	 * (`imGroupOpenDeliverModel.atUserIds`), then immediately finalize it.
	 *
	 * Completely independent of `activeCards` / `cardGenerations` so invoking `send_group_message`
	 * mid-turn never clobbers another turn's card. Once `createAndDeliver` succeeds, a finalize
	 * failure is logged without returning `false` so the caller never posts a duplicate message.
	 */
	async sendGroupCard(channelId: string, text: string, mentions: readonly GroupMention[]): Promise<boolean> {
		const { config } = this.deps;
		if (!config.cardTemplateId) return false;

		const token = await this.deps.getAccessToken();
		if (!token) return false;

		const meta = this.deps.getConversationMeta(channelId);
		if (!meta || meta.conversationType !== "2") return false;

		const safeMentions = mentions.filter((mention) => {
			const id = mention.userId.trim();
			return Boolean(id) && !/^@?all$/i.test(id) && !id.startsWith("$:");
		});
		const instanceId = `gcard_${Date.now()}_${Math.random().toString(36).substring(2, 8)}`;
		const robotCode = config.robotCode || config.clientId;
		const templateKey = config.cardTemplateKey || "content";
		const cardText = safeMentions.length > 0 ? formatCardMentionText(text, safeMentions) : text;
		const atUserIds =
			safeMentions.length > 0
				? Object.fromEntries(
						safeMentions.map((mention) => [mention.userId, mention.name?.trim() || mention.userId]),
					)
				: undefined;

		const deliverBody: Record<string, unknown> = {
			cardTemplateId: config.cardTemplateId,
			outTrackId: instanceId,
			cardData: {
				cardParamMap: {
					[templateKey]: cardText,
					sys_full_json_obj: JSON.stringify({
						config: {
							autoLayout: config.cardAutoLayout ?? true,
						},
					}),
				},
			},
			callbackType: "STREAM",
			imGroupOpenSpaceModel: { supportForward: true },
			imGroupOpenDeliverModel: {
				robotCode,
				...(atUserIds ? { atUserIds } : {}),
			},
			openSpaceId: `dtv1.card//IM_GROUP.${meta.conversationId}`,
			userIdType: 1,
		};

		try {
			await http.post(`${DINGTALK_API}/v1.0/card/instances/createAndDeliver`, deliverBody, {
				headers: {
					"x-acs-dingtalk-access-token": token,
					"Content-Type": "application/json",
				},
			});
		} catch (err) {
			if (axios.isAxiosError(err) && err.response) {
				log.logWarn("dingtalk.group_card.create_failed", "Group card create failed", {
					channelId,
					reason: JSON.stringify(err.response.data),
					fields: { status: err.response.status },
				});
			} else {
				log.logWarn("dingtalk.group_card.create_failed", "Group card create failed", {
					channelId,
					reason: errorMessage(err),
				});
			}
			return false;
		}

		const finalizeBody = {
			outTrackId: instanceId,
			guid: `${Date.now()}_${Math.random().toString(36).substring(2, 8)}`,
			key: templateKey,
			content: cardText,
			isFull: true,
			isFinalize: true,
			isError: false,
		};

		try {
			await http.put(`${DINGTALK_API}/v1.0/card/streaming`, finalizeBody, {
				headers: {
					"x-acs-dingtalk-access-token": token,
					"Content-Type": "application/json",
				},
			});
		} catch (err) {
			log.logWarn("dingtalk.group_card.finalize_failed", "Group card finalize failed", {
				channelId,
				reason: axios.isAxiosError(err) && err.response ? JSON.stringify(err.response.data) : errorMessage(err),
			});
		}
		return true;
	}

	private async createCard(channelId: string, generation: symbol, initialContent: string): Promise<AICard | null> {
		// Re-check under the singleflight: a concurrent caller may have already
		// created the card while we awaited, so avoid a duplicate create.
		const existing = this.activeCards.get(channelId);
		if (existing && !existing.finished) {
			return existing;
		}
		const inFlight = this.cardCreationInFlight.get(channelId);
		if (inFlight?.generation === generation) {
			return inFlight.promise;
		}
		// A failed create may already have reached DingTalk. Never mint another ID in this turn.
		if (this.cardCreationAttempted.has(generation)) return null;
		this.cardCreationAttempted.add(generation);
		const creation = this.createCardUncached(channelId, generation, initialContent).finally(() => {
			if (this.cardCreationInFlight.get(channelId)?.generation === generation) {
				this.cardCreationInFlight.delete(channelId);
			}
		});
		this.cardCreationInFlight.set(channelId, { generation, promise: creation });
		return creation;
	}

	private async createCardUncached(
		channelId: string,
		generation: symbol,
		initialContent: string,
	): Promise<AICard | null> {
		const { config } = this.deps;
		const token = await this.deps.getAccessToken();
		if (!token || !this.isCardGenerationCurrent(channelId, generation)) return null;

		const meta = this.deps.getConversationMeta(channelId);
		if (!meta) {
			log.logWarn("dingtalk.card.no_metadata", "Card not created: no conversation metadata", {
				channelId,
			});
			return null;
		}

		const isGroup = meta.conversationType === "2";
		const instanceId = `card_${Date.now()}_${Math.random().toString(36).substring(2, 8)}`;
		const robotCode = config.robotCode || config.clientId;
		const templateKey = config.cardTemplateKey || "content";

		// openSpaceId format:
		//   群聊: dtv1.card//IM_GROUP.{openConversationId}
		//   单聊: dtv1.card//IM_ROBOT.{userId}
		const openSpaceId = isGroup
			? `dtv1.card//IM_GROUP.${meta.conversationId}`
			: `dtv1.card//IM_ROBOT.${meta.senderId}`;

		const body: Record<string, unknown> = {
			cardTemplateId: config.cardTemplateId,
			outTrackId: instanceId,
			cardData: {
				cardParamMap: {
					[templateKey]: initialContent,
					sys_full_json_obj: JSON.stringify({
						config: {
							autoLayout: config.cardAutoLayout ?? true,
						},
					}),
				},
			},
			callbackType: "STREAM",
			imGroupOpenSpaceModel: { supportForward: true },
			imRobotOpenSpaceModel: { supportForward: true },
			openSpaceId,
			userIdType: 1,
		};

		if (isGroup) {
			body.imGroupOpenDeliverModel = { robotCode };
		} else {
			body.imRobotOpenDeliverModel = { spaceType: "IM_ROBOT" };
		}

		try {
			await http.post(`${DINGTALK_API}/v1.0/card/instances/createAndDeliver`, body, {
				headers: {
					"x-acs-dingtalk-access-token": token,
					"Content-Type": "application/json",
				},
			});
		} catch (err) {
			if (axios.isAxiosError(err) && err.response) {
				log.logWarn("dingtalk.card.create_failed", "Card create failed", {
					reason: JSON.stringify(err.response.data),
					fields: { status: err.response.status },
				});
			} else {
				log.logWarn("dingtalk.card.create_failed", "Card create failed", { reason: errorMessage(err) });
			}
			return null;
		}

		const card: AICard = {
			instanceId,
			conversationId: meta.conversationId,
			accessToken: token,
			templateKey,
			createdAt: Date.now() / 1000,
			lastUpdated: Date.now() / 1000,
			content: initialContent,
			finished: false,
		};
		if (!this.isCardGenerationCurrent(channelId, generation)) {
			await this.streamCard(card, "处理已结束。", { finalize: true, failed: false });
			return null;
		}
		this.activeCards.set(channelId, card);
		return card;
	}

	private async streamCard(card: AICard, content: string, options: CardStreamOptions): Promise<boolean> {
		// A stop/new-session close can arrive while the prior HTTP write is in flight.
		// Order writes by instance so that close remains the last update to the old card.
		const pending = (card.pendingWrite ?? Promise.resolve(true))
			.then(async () => {
				if (card.finished) return false;
				return this.streamCardRequest(card, content, options);
			})
			.catch((error: unknown) => {
				log.logWarn("dingtalk.card.stream_failed", "Card streaming failed", { reason: errorMessage(error) });
				return false;
			});
		card.pendingWrite = pending;
		return pending;
	}

	private async streamCardRequest(card: AICard, content: string, options: CardStreamOptions): Promise<boolean> {
		// Refresh token if needed
		const ageSecs = Date.now() / 1000 - card.createdAt;
		if (ageSecs > TOKEN_REFRESH_SECS) {
			const token = await this.deps.getAccessToken();
			if (token) {
				card.accessToken = token;
			}
		}

		if (!options.finalize && !options.failed && Buffer.byteLength(content) > CARD_REQUEST_MAX_BYTES) {
			log.logWarn("dingtalk.card.frame_too_large", "Card streaming skipped an oversized frame", {
				fields: { bytes: Buffer.byteLength(content) },
			});
			return false;
		}

		// Always send `isFull: true`. Mixing `isFull: false` appends after a shortened full snapshot
		// causes DingTalk's streaming engine to resurrect previously trimmed content.
		const body = {
			outTrackId: card.instanceId,
			guid: `${Date.now()}_${Math.random().toString(36).substring(2, 8)}`,
			key: card.templateKey,
			content,
			isFull: true,
			isFinalize: options.finalize,
			isError: options.failed,
		};

		const start = Date.now();
		try {
			await http.put(`${DINGTALK_API}/v1.0/card/streaming`, body, {
				headers: {
					"x-acs-dingtalk-access-token": card.accessToken,
					"Content-Type": "application/json",
				},
			});

			const duration = Date.now() - start;
			if (duration > 1000) {
				log.logWarn("dingtalk.card.stream_slow", "Card streaming request slow", {
					fields: { durationMs: duration },
				});
			}

			card.lastUpdated = Date.now() / 1000;
			card.content = content;
			if (options.finalize || options.failed) {
				card.finished = true;
			}
			return true;
		} catch (err) {
			if (axios.isAxiosError(err) && err.response) {
				log.logWarn("dingtalk.card.stream_failed", "Card streaming failed", {
					reason: JSON.stringify(err.response.data),
					fields: { status: err.response.status },
				});
			} else {
				log.logWarn("dingtalk.card.stream_failed", "Card streaming failed", { reason: errorMessage(err) });
			}
			return false;
		}
	}
}
