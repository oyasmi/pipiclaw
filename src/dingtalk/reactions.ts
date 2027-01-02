/**
 * Per-message emoji reaction feedback for DingTalk (`🤔思考中` on inbound user messages,
 * recalled when the turn settles or is dropped).
 *
 * Reactions are strictly best-effort and non-blocking: every `reply` / `recall` for the same
 * `openMsgId` is serialized so a fast turn's recall can never overtake its reply, and a permanent
 * authorization error trips a per-conversation-kind circuit breaker instead of spamming warnings.
 */
import * as log from "../log.js";
import { errorMessage } from "../shared/text-utils.js";
import { isRecord } from "../shared/type-guards.js";
import { DINGTALK_API, describeDingTalkHttpError, http } from "./api.js";
import type { DingTalkConfig } from "./config.js";

export type ReactionAction = "reply" | "recall";
export type ReactionConversationKind = "dm" | "group";

export interface ReactionTarget {
	channelId: string;
	msgId: string;
	conversationId: string;
	conversationType: string;
}

export interface ReactionRequestResult {
	ok: boolean;
	/** Permanent authorization/capability failure; disables further attempts for this conversation kind. */
	permanentFailure?: boolean;
}

export type SendReactionRequest = (action: ReactionAction, target: ReactionTarget) => Promise<ReactionRequestResult>;

const PROCESSING_EMOTION = {
	emotionType: 2,
	emotionName: "🤔思考中",
	textEmotion: {
		emotionId: "2659900",
		emotionName: "🤔思考中",
		text: "🤔思考中",
		backgroundId: "im_bg_1",
	},
} as const;

const MAX_TRACKED_REACTIONS = 200;
const STOP_CLEAR_TIMEOUT_MS = 2_000;

function conversationKindOf(conversationType: string): ReactionConversationKind {
	return conversationType === "2" ? "group" : "dm";
}

function isPermanentReactionError(status: number | undefined, data: unknown): boolean {
	if (status === 403) return true;
	const code = isRecord(data) && typeof data.code === "string" ? data.code : "";
	return /accessdenied|forbidden|permission/i.test(code);
}

/**
 * Call DingTalk's robot emotion OpenAPI (`POST /v1.0/robot/emotion/reply` or `recall`).
 */
export async function sendRobotEmotionRequest(
	deps: { config: DingTalkConfig; getAccessToken: () => Promise<string | null> },
	action: ReactionAction,
	target: ReactionTarget,
): Promise<ReactionRequestResult> {
	const token = await deps.getAccessToken();
	if (!token) return { ok: false };

	const robotCode = deps.config.robotCode || deps.config.clientId;
	const body = {
		robotCode,
		openMsgId: target.msgId,
		openConversationId: target.conversationId,
		...PROCESSING_EMOTION,
	};

	try {
		await http.post(`${DINGTALK_API}/v1.0/robot/emotion/${action}`, body, {
			headers: {
				"x-acs-dingtalk-access-token": token,
				"Content-Type": "application/json",
			},
		});
		return { ok: true };
	} catch (err) {
		const info = describeDingTalkHttpError(err);
		if (info.status !== undefined) {
			const permanentFailure = isPermanentReactionError(info.status, info.responseData);
			log.logWarn("dingtalk.reaction.failed", "Message reaction request failed", {
				channelId: target.channelId,
				reason: info.reason,
				fields: { action, status: info.status },
			});
			return { ok: false, ...(permanentFailure ? { permanentFailure: true } : {}) };
		}
		log.logWarn("dingtalk.reaction.failed", "Message reaction request failed", {
			channelId: target.channelId,
			reason: info.reason,
			fields: { action },
		});
		return { ok: false };
	}
}

interface ReactionEntry {
	target: ReactionTarget;
	kind: ReactionConversationKind;
	cleared: boolean;
	added: boolean;
	attachedToActiveTurn: boolean;
	chain: Promise<void>;
}

export class ReactionController {
	private readonly entries = new Map<string, ReactionEntry>();
	private readonly activeTurns = new Map<string, number>();
	private readonly disabledKinds = new Set<ReactionConversationKind>();
	private stopped = false;

	constructor(private readonly sendRequest: SendReactionRequest) {}

	/** Mark that a non-quiet human turn is actively running on `channelId`. */
	beginTurn(channelId: string): void {
		this.activeTurns.set(channelId, (this.activeTurns.get(channelId) ?? 0) + 1);
	}

	/**
	 * Attach a processing reaction to an inbound message. Non-blocking; serialized per `msgId`
	 * so a later `clear()` always runs after (or short-circuits) this request.
	 */
	add(rawTarget: ReactionTarget): void {
		const msgId = rawTarget.msgId.trim();
		const conversationId = rawTarget.conversationId.trim();
		if (!msgId || !conversationId || this.stopped) return;
		const kind = conversationKindOf(rawTarget.conversationType);
		if (this.disabledKinds.has(kind) || this.entries.has(msgId)) return;

		this.evictIfFull();
		const target: ReactionTarget = {
			channelId: rawTarget.channelId,
			msgId,
			conversationId,
			conversationType: rawTarget.conversationType,
		};
		const entry: ReactionEntry = {
			target,
			kind,
			cleared: false,
			added: false,
			attachedToActiveTurn: false,
			chain: Promise.resolve(),
		};
		this.entries.set(msgId, entry);

		entry.chain = entry.chain
			.then(async () => {
				if (entry.cleared || this.stopped || this.disabledKinds.has(kind)) {
					if (entry.cleared && this.entries.get(msgId) === entry) this.entries.delete(msgId);
					return;
				}
				const result = await this.sendRequest("reply", target);
				if (result.ok) {
					entry.added = true;
					return;
				}
				if (result.permanentFailure) {
					this.disabledKinds.add(kind);
					log.logWarn("dingtalk.reaction.disabled", "Message reactions disabled after permission error", {
						channelId: target.channelId,
						fields: { conversationKind: kind },
					});
				}
				if (!entry.cleared && this.entries.get(msgId) === entry) {
					this.entries.delete(msgId);
				}
			})
			.catch((err: unknown) => {
				log.logWarn("dingtalk.reaction.failed", "Message reaction request failed", {
					channelId: target.channelId,
					reason: errorMessage(err),
					fields: { action: "reply" },
				});
				if (!entry.cleared && this.entries.get(msgId) === entry) {
					this.entries.delete(msgId);
				}
			});
	}

	/**
	 * Hand a steered message's reaction to the currently active turn on `channelId` so it clears
	 * when that turn ends; if no turn is active anymore, clear it immediately.
	 */
	attachToActiveTurn(channelId: string, msgId: string): Promise<void> {
		const trimmed = msgId.trim();
		const entry = this.entries.get(trimmed);
		if (!entry || entry.cleared) return Promise.resolve();
		if ((this.activeTurns.get(channelId) ?? 0) > 0) {
			entry.attachedToActiveTurn = true;
			return Promise.resolve();
		}
		return this.clear(trimmed);
	}

	/** Recall a single message's reaction (or cancel its unstarted reply). Idempotent. */
	clear(msgId: string): Promise<void> {
		const trimmed = msgId.trim();
		const entry = this.entries.get(trimmed);
		if (!entry) return Promise.resolve();
		if (entry.cleared) return entry.chain;
		entry.cleared = true;
		entry.chain = entry.chain.then(async () => {
			try {
				if (entry.added && !this.disabledKinds.has(entry.kind)) {
					await this.sendRequest("recall", entry.target);
					entry.added = false;
				}
			} catch (err) {
				log.logWarn("dingtalk.reaction.failed", "Message reaction request failed", {
					channelId: entry.target.channelId,
					reason: errorMessage(err),
					fields: { action: "recall" },
				});
			} finally {
				if (this.entries.get(trimmed) === entry) this.entries.delete(trimmed);
			}
		});
		return entry.chain;
	}

	/** Clear multiple queued message reactions (e.g. when `/stop` or `/new` drops the queue). */
	async clearMany(msgIds: readonly string[]): Promise<void> {
		if (msgIds.length === 0) return;
		await Promise.allSettled(msgIds.map((id) => this.clear(id)));
	}

	/**
	 * End an active turn on `channelId`: clear the turn's own message reaction plus any steered
	 * message reactions attached to it.
	 */
	async endTurn(channelId: string, msgId?: string): Promise<void> {
		const current = this.activeTurns.get(channelId) ?? 0;
		if (current <= 1) {
			this.activeTurns.delete(channelId);
		} else {
			this.activeTurns.set(channelId, current - 1);
		}

		const toClear = new Set<string>();
		if (msgId?.trim()) toClear.add(msgId.trim());
		if ((this.activeTurns.get(channelId) ?? 0) === 0) {
			for (const [id, entry] of this.entries) {
				if (entry.target.channelId === channelId && entry.attachedToActiveTurn) {
					toClear.add(id);
				}
			}
		}
		if (toClear.size === 0) return;
		await Promise.allSettled([...toClear].map((id) => this.clear(id)));
	}

	/** Best-effort recall of all outstanding reactions during graceful shutdown. */
	async stop(timeoutMs = STOP_CLEAR_TIMEOUT_MS): Promise<void> {
		this.stopped = true;
		const ids = [...this.entries.keys()];
		if (ids.length === 0) return;
		let timer: NodeJS.Timeout | null = null;
		try {
			await Promise.race([
				Promise.allSettled(ids.map((id) => this.clear(id))),
				new Promise<void>((resolve) => {
					timer = setTimeout(resolve, timeoutMs);
					timer.unref?.();
				}),
			]);
		} finally {
			if (timer) clearTimeout(timer);
		}
	}

	private evictIfFull(): void {
		while (this.entries.size >= MAX_TRACKED_REACTIONS) {
			const oldest = this.entries.keys().next().value;
			if (oldest === undefined) break;
			const entry = this.entries.get(oldest);
			this.entries.delete(oldest);
			if (entry && !entry.cleared) {
				entry.cleared = true;
				void entry.chain
					.then(async () => {
						if (entry.added && !this.disabledKinds.has(entry.kind)) {
							await this.sendRequest("recall", entry.target);
							entry.added = false;
						}
					})
					.catch(() => undefined);
			}
		}
	}
}
