/**
 * The DingTalk implementation of the turn output port (`ChannelContext`): it reads a turn's
 * structured events and renders them as AI-Card progress, plain messages and a final answer,
 * including the "card failed, send it plainly" fallbacks. Progress grows in a local window,
 * folds at its byte ceiling, and publishes paced deltas between replacement snapshots. The answer
 * is a normal message and the card then folds to one line.
 */
import type { ChannelContext, TurnEvent, TurnOutcome } from "../channel/channel-context.js";
import type { GroupMention, TurnInfo } from "../channel/transport.js";
import * as log from "../log.js";
import { formatElapsedZh } from "../shared/format.js";
import { errorMessage } from "../shared/text-utils.js";
import { describeToolCall } from "../tools/contract/presentation.js";
import { parseDingTalkChannelId } from "./channel-ids.js";
import { type ProgressActivity, ProgressWindow, type ProgressWrite, renderCardStatus } from "./progress.js";
import type { FinalDelivery, ProgressStyle } from "./response-mode.js";

/**
 * What a turn's delivery needs from the DingTalk side: the card surface and the plain-message
 * send. `DingTalkBot` implements it; the shape stays structural so this file does not import it.
 */
export interface DeliveryPort {
	readonly progressStyle: ProgressStyle;
	readonly finalDelivery: FinalDelivery;
	/** Optional group-chat override when `dingtalk.groupResponseMode` is configured. */
	readonly groupProgressStyle?: ProgressStyle;
	readonly groupFinalDelivery?: FinalDelivery;
	sendPlain(
		channelId: string,
		text: string,
		opts?: { title?: string; markdown?: boolean; mentions?: readonly GroupMention[] },
	): Promise<boolean>;
	getCardGeneration(channelId: string): symbol;
	isCardGenerationCurrent(channelId: string, generation: symbol): boolean;
	replaceCard(
		channelId: string,
		content: string,
		finalize?: boolean,
		failed?: boolean,
		generation?: symbol,
	): Promise<boolean>;
	appendToCard(
		channelId: string,
		content: string,
		finalize?: boolean,
		failed?: boolean,
		generation?: symbol,
	): Promise<boolean>;
	supportsStreamingAppend(): boolean;
	finalizeCard(
		channelId: string,
		content: string,
		generation?: symbol,
		mentions?: readonly GroupMention[],
	): Promise<boolean>;
	finalizeExistingCard(channelId: string, content: string, generation?: symbol): Promise<boolean>;
	discardCard(channelId: string, generation?: symbol): void;
}

/** Records a delivered answer in the channel's conversation log. */
export type ArchiveBotResponse = (channelId: string, text: string) => Promise<void>;

// A minimum gap after each completed write gives the client time to display a fold. This is
// a throttle, not a debounce: continuous events cannot postpone the next frame indefinitely.
const PROGRESS_INTERVAL_MS = 800;
/** Grace window before opening a deferred group progress card, so brief actions + `[SILENT]` leave zero cards. */
const GROUP_CARD_GRACE_MS = 1_200;
const WAITING_TEXT = "正在处理…";
const MAX_PROGRESS_FAILURES = 2;
const SILENT_STATUS = "已处理，无需答复。";
// Last-resort ceiling on how long flush() will block a caller. Outbound HTTP now
// has its own timeout, so the sync loop is already bounded; this only guards against
// an unforeseen stall so run()'s finally can never hang the channel forever.
const FLUSH_DEADLINE_MS = 60_000;

type DeliveryMode = "progress" | "finalize-existing" | "finalize-with-fallback" | "silent";

class ChannelDeliveryController {
	private readonly progress: ProgressWindow;
	private nextProgressAt = 0;
	/** What the card shows after the waiting line has been replaced. Empty until the first real frame. */
	private document = "";
	private documentEpoch = -1;
	private mode: DeliveryMode = "progress";
	private desiredRevision = 0;
	private appliedRevision = 0;
	private running = false;
	private closed = false;
	private finalResponseDelivered = false;
	private ending = false;
	private progressFailures = 0;
	private readonly cardGeneration: symbol;
	private readonly progressStartedAt = Date.now();
	private toolCallCount = 0;
	private timer: NodeJS.Timeout | null = null;
	private flushWaiters: Array<() => void> = [];
	private finalReplacementText = "";

	/** Deliveries run one after another in the order the events arrived. */
	private chain: Promise<void> = Promise.resolve();
	private lastAnswer = "";
	private finished: Promise<void> | undefined;
	private readonly event: { channelId: string };
	private readonly isGroup: boolean;
	/** Asker to auto-@mention on group human-turn replies; absent for DMs and background wakes. */
	private readonly replyMentions: readonly GroupMention[] | undefined;
	/** True when this turn eagerly opens a waiting card up front (DMs only; groups defer until real progress, spec 078). */
	private readonly hasWaitingCard: boolean;
	/** True once `publishProgress` has attempted to open or update a progress card for this turn. */
	private cardOpened = false;
	/** Timestamp of the first recorded progress event (anchors `GROUP_CARD_GRACE_MS`). */
	private firstProgressAt: number | undefined;

	constructor(
		turn: TurnInfo,
		private bot: DeliveryPort,
		private archive: ArchiveBotResponse,
		/** A quiet turn (a background wake) shows no progress, whatever the channel is configured for. */
		private readonly quiet: boolean,
	) {
		this.event = { channelId: turn.channelId };
		this.isGroup = parseDingTalkChannelId(turn.channelId)?.kind === "group";
		const rawAskerId = this.isGroup && !quiet && !turn.groupContext?.senderIdUnmentionable ? turn.user.trim() : "";
		const askerId = rawAskerId && !rawAskerId.startsWith("$:") ? rawAskerId : "";
		if (askerId) {
			const rawAskerName = turn.userName?.trim();
			const askerName = rawAskerName && rawAskerName !== "Unknown" ? rawAskerName : undefined;
			this.replyMentions = [askerName ? { userId: askerId, name: askerName } : { userId: askerId }];
		}
		this.progress = new ProgressWindow(this.progressStyle === "rolling" ? "rolling" : "full");
		this.cardGeneration = bot.getCardGeneration(turn.channelId);
		this.hasWaitingCard = this.progressStyle !== "none" && !this.isGroup;
		// DMs open the waiting card immediately in the sync loop; groups defer card creation until
		// real progress arrives so a `[SILENT]` turn leaves zero cards in the group (spec 078).
		if (this.hasWaitingCard) this.bumpRevision(true);
	}

	private get isCurrent(): boolean {
		return this.bot.isCardGenerationCurrent(this.event.channelId, this.cardGeneration);
	}

	/** The style this turn actually delivers with. */
	private get progressStyle(): ProgressStyle {
		if (this.quiet) return "none";
		return this.isGroup ? (this.bot.groupProgressStyle ?? this.bot.progressStyle) : this.bot.progressStyle;
	}

	private get finalDelivery(): FinalDelivery {
		return this.isGroup ? (this.bot.groupFinalDelivery ?? this.bot.finalDelivery) : this.bot.finalDelivery;
	}

	buildContext(): ChannelContext {
		return {
			emit: (event) => this.enqueue(() => this.deliver(event), event.type),
			finish: (outcome) => {
				// /stop and /new end the turn at once: the card is closed and this turn's later writes
				// are dropped now, not after whatever delivery is still in flight has finished.
				if (outcome.kind === "cancelled") {
					this.bot.discardCard(this.event.channelId, this.cardGeneration);
				}
				this.finished ??= this.enqueueFinish(outcome);
				return this.finished;
			},
		};
	}

	private enqueue(work: () => Promise<void>, context: string): void {
		this.chain = this.chain.then(async () => {
			try {
				await work();
			} catch (err) {
				log.logWarn("delivery.api.failed", "DingTalk API call failed", {
					reason: errorMessage(err),
					fields: { context },
				});
			}
		});
	}

	private async enqueueFinish(outcome: TurnOutcome): Promise<void> {
		this.enqueue(() => this.conclude(outcome), "finish");
		await this.chain;
	}

	/** Render one event; what the old pipeline did in its `respond*` calls, now chosen here. */
	private async deliver(event: TurnEvent): Promise<void> {
		switch (event.type) {
			case "tool.start":
				// Outbound relay/attachment tools are often followed by `[SILENT]`; avoid spinning up a
				// progress card in a group just to fold it into "已处理，无需答复。".
				if (this.isGroup && (event.tool === "send_group_message" || event.tool === "send_media")) {
					this.toolCallCount++;
					return;
				}
				await this.remember(describeToolCall(event.tool, event.args), "➜", { countTool: true });
				return;
			case "tool.update":
				await this.remember(event.text, "➜");
				return;
			case "tool.end":
				if (event.failure) await this.remember(event.failure, "✕");
				return;
			case "reasoning":
				// Both modes record thinking chronologically; full retains the latest thought on a fold.
				// In group chats, never start the deferred card timer on reasoning alone — otherwise a
				// thinking model calling `send_group_message` + `[SILENT]` leaks a folded card when
				// round 2 takes longer than `GROUP_CARD_GRACE_MS`.
				await this.remember(event.text, "✦", { tail: true, deferGroupOpen: this.isGroup && !this.cardOpened });
				return;
			case "commentary":
				await this.deliverCommentary(event.text, event.level);
				return;
			case "answer":
				await this.deliverAnswer(event.text, event.title);
				return;
			case "compaction":
				if (event.phase === "start") await this.remember("正在压缩上下文…", "");
				return;
			case "reasoning.delta":
			case "text.delta":
			case "steer.applied":
				return;
		}
	}

	private async deliverCommentary(text: string, level: "error" | "warning" | "notice" | undefined): Promise<void> {
		switch (level) {
			case undefined:
				await this.remember(text, "");
				return;
			case "error":
				await this.remember(text, "✕");
				return;
			case "warning":
				if (this.progressStyle !== "none") {
					await this.remember(text, "✕");
				} else {
					await this.notice(`⚠️ ${text}`);
				}
				return;
			case "notice":
				await this.notice(text);
				return;
		}
	}

	private async deliverAnswer(text: string, title?: string): Promise<void> {
		this.lastAnswer = text;
		if (this.finalDelivery === "card") {
			await this.replaceWithFinal(text, true);
		} else {
			await this.sendFinal(text, true, title);
		}
	}

	/** A standalone side message: not part of the progress, sent even when progress is off. */
	private async notice(text: string): Promise<void> {
		if (this.closed || !this.isCurrent || !text.trim()) {
			return;
		}
		const delivered = await this.bot.sendPlain(this.event.channelId, text);
		if (!delivered) {
			log.logWarn("delivery.notice.failed", "Light notice delivery failed", {
				channelId: this.event.channelId,
				fields: { text: text.substring(0, 200) },
			});
		}
	}

	/**
	 * The turn's end: whatever it settled on is made visible (or cleaned up), then the card is
	 * closed. An answer that never reached the user gets one more try as a card.
	 */
	private async conclude(outcome: TurnOutcome): Promise<void> {
		try {
			switch (outcome.kind) {
				case "failed":
					if ((outcome.message ?? "").trim()) {
						try {
							await this.replaceWithFinal(outcome.message ?? "");
						} catch (err) {
							log.logWarn("delivery.error_reply.failed", "Error reply failed", {
								channelId: this.event.channelId,
								reason: errorMessage(err),
							});
						}
					} else {
						await this.silence();
					}
					break;
				case "silent":
					await this.silence();
					break;
				case "cancelled":
					await this.silence();
					break;
				case "completed":
					if (this.lastAnswer && !this.finalResponseDelivered) {
						try {
							await this.replaceWithFinal(this.lastAnswer, true);
						} catch (err) {
							log.logWarn("delivery.final_reply.failed", "Final reply replacement failed", {
								channelId: this.event.channelId,
								reason: errorMessage(err),
							});
						}
					} else if (!this.finalResponseDelivered) {
						await this.silence();
					}
					break;
			}
			await this.flush();
		} finally {
			await this.close();
		}
	}

	private archiveBotResponse(text: string): void {
		void this.archive(this.event.channelId, text).catch((err) => {
			log.logWarn("channel.archive.write_failed", "Bot response archive failed", {
				channelId: this.event.channelId,
				reason: errorMessage(err),
			});
		});
	}

	/**
	 * Record the latest desired view; bursts update it while one paced request publishes it.
	 */
	private async remember(
		text: string,
		marker: ProgressActivity["marker"],
		options?: { countTool?: boolean; tail?: boolean; deferGroupOpen?: boolean },
	): Promise<void> {
		if (this.closed || this.ending || !this.isCurrent || !text.trim()) return;
		// Final-card-only mode shows no progress; ignore any stray progress writes
		// so we never create or flicker a card before the final replacement.
		if (this.progressStyle === "none") return;

		if (options?.countTool) this.toolCallCount++;
		const changed = this.progress.record({ marker, text, tail: options?.tail === true });
		if (!changed && !options?.countTool) return;
		if (options?.deferGroupOpen) return;
		this.firstProgressAt ??= Date.now();
		this.mode = "progress";
		this.bumpRevision(false);
	}

	private async sendFinal(text: string, shouldLog: boolean, title?: string): Promise<boolean> {
		if (this.closed || this.ending || !this.isCurrent || !text.trim()) return this.finalResponseDelivered;

		this.ending = true;
		if (this.timer) clearTimeout(this.timer);
		this.timer = null;

		if (this.hasWaitingCard && !this.hasRecordedProgress()) {
			// A waiting card was primed up front and only ever said "正在处理…": put the answer into
			// it rather than sending a second message under a card that would just read "已答复。".
			this.finalReplacementText = text;
			this.mode = "finalize-with-fallback";
			this.bumpRevision(true);
			await this.flush();
		} else {
			const plainOpts =
				title || this.replyMentions
					? {
							...(title ? { title, markdown: true } : {}),
							...(this.replyMentions ? { mentions: this.replyMentions } : {}),
						}
					: undefined;
			if (!(await this.bot.sendPlain(this.event.channelId, text, plainOpts))) {
				return false;
			}
			this.finalResponseDelivered = true;
			this.mode = "finalize-existing";
			this.bumpRevision(true);
		}
		// Do not archive a response we failed to deliver: the conversation log
		// must not claim we answered when the user never received it.
		if (!this.finalResponseDelivered) return false;

		if (shouldLog) {
			this.archiveBotResponse(text);
		}
		return true;
	}

	private async replaceWithFinal(text: string, shouldLog = false): Promise<void> {
		if (this.closed || this.finalResponseDelivered || !this.isCurrent || !text.trim()) return;

		this.ending = true;
		this.finalReplacementText = text;
		this.mode = "finalize-with-fallback";
		this.bumpRevision(true);
		await this.flush();
		if (!this.finalResponseDelivered) {
			if (this.isCurrent) throw new Error("最终答复发送失败，请稍后重试。");
			return;
		}
		if (shouldLog) {
			this.archiveBotResponse(text);
		}
	}

	private async silence(): Promise<void> {
		if (this.closed || this.finalResponseDelivered) return;

		this.ending = true;
		this.mode = "silent";
		this.bumpRevision(true);
	}

	private bumpRevision(forceImmediate: boolean): void {
		this.desiredRevision++;
		this.schedule(forceImmediate);
	}

	private schedule(forceImmediate: boolean): void {
		if (this.running) return;
		if (forceImmediate || this.mode !== "progress") {
			if (this.timer) clearTimeout(this.timer);
			this.timer = null;
			void this.runSyncLoop();
			return;
		}
		if (this.timer) return;
		const delayMs =
			!this.cardOpened && !this.hasWaitingCard && this.firstProgressAt !== undefined
				? Math.max(0, this.firstProgressAt + GROUP_CARD_GRACE_MS - Date.now())
				: Math.max(0, this.nextProgressAt - Date.now());
		// One macrotask coalesces the first burst (DMs); groups hold for a short grace window so
		// quick turns ending in `[SILENT]` leave zero cards, and subsequent frames respect the minimum gap.
		this.timer = setTimeout(() => {
			this.timer = null;
			void this.runSyncLoop();
		}, delayMs);
	}

	private async runSyncLoop(): Promise<void> {
		if (this.running) return;
		this.running = true;

		try {
			while (this.appliedRevision < this.desiredRevision) {
				const mode = this.mode;
				const revision = this.desiredRevision;
				const replacementText = this.finalReplacementText;
				let touchedRemote = false;

				try {
					if (mode === "progress") {
						if (this.isCurrent && this.progressFailures < MAX_PROGRESS_FAILURES) {
							touchedRemote = await this.publishProgress();
						}
					} else if (mode === "finalize-existing") {
						if (this.progressStyle !== "none" && this.cardOpened) {
							touchedRemote = await this.bot.finalizeExistingCard(
								this.event.channelId,
								this.buildSummaryText(),
								this.cardGeneration,
							);
						}
					} else if (mode === "finalize-with-fallback") {
						if (replacementText.trim()) {
							touchedRemote = await this.bot.finalizeCard(
								this.event.channelId,
								replacementText,
								this.cardGeneration,
								this.replyMentions,
							);
							this.finalResponseDelivered = touchedRemote;
						}
					} else if (mode === "silent") {
						if (this.progressStyle !== "none" && this.cardOpened) {
							touchedRemote = await this.bot.finalizeExistingCard(
								this.event.channelId,
								renderCardStatus(SILENT_STATUS),
								this.cardGeneration,
							);
						}
					}
				} catch (err) {
					log.logWarn("delivery.sync.failed", "Delivery sync failed", {
						channelId: this.event.channelId,
						reason: errorMessage(err),
					});
					if (mode === "progress") this.progressFailures++;
				}

				this.appliedRevision = revision;
				// Events received during HTTP must wait for the next display interval. An ending
				// still runs immediately after the in-flight write, without draining old progress.
				if (mode === "progress" && this.mode === "progress") break;
			}
		} finally {
			this.running = false;
			this.resolveFlushWaiters();

			if (this.appliedRevision < this.desiredRevision && !this.timer) {
				this.schedule(false);
			}
		}
	}

	private isSettled(): boolean {
		return !this.running && !this.timer && this.appliedRevision >= this.desiredRevision;
	}

	private resolveFlushWaiters(): void {
		if (!this.isSettled()) return;
		const waiters = this.flushWaiters;
		this.flushWaiters = [];
		for (const resolve of waiters) {
			resolve();
		}
	}

	private async flush(): Promise<void> {
		if (this.isSettled()) return;
		let deadlineTimer: NodeJS.Timeout | null = null;
		await new Promise<void>((resolve) => {
			this.flushWaiters.push(resolve);
			deadlineTimer = setTimeout(() => {
				if (this.flushWaiters.includes(resolve)) {
					log.logWarn("delivery.flush.timeout", "Delivery flush deadline exceeded; releasing caller", {
						channelId: this.event.channelId,
						fields: { deadlineMs: FLUSH_DEADLINE_MS },
					});
					this.flushWaiters = this.flushWaiters.filter((waiter) => waiter !== resolve);
					resolve();
				}
			}, FLUSH_DEADLINE_MS);
			deadlineTimer.unref?.();
		}).finally(() => {
			if (deadlineTimer) {
				clearTimeout(deadlineTimer);
			}
		});
	}

	private async close(): Promise<void> {
		if (this.closed) {
			await this.flush();
			return;
		}

		this.closed = true;
		if (this.mode === "progress") {
			this.mode = "silent";
			this.bumpRevision(true);
		}
		await this.flush();
		this.bot.discardCard(this.event.channelId, this.cardGeneration);
	}

	/** True once this turn has something to show besides the waiting line. */
	private hasRecordedProgress(): boolean {
		return this.progress.hasContent || this.document !== "";
	}

	/** Publish one bounded write per display interval, anchored to the last successful write. */
	private async publishProgress(): Promise<boolean> {
		if (this.ending || !this.isCurrent) return false;
		const hasProgress = this.progress.hasContent;
		const planned: ProgressWrite | undefined = hasProgress
			? this.progress.plan(
					this.buildLiveHeader(),
					{ epoch: this.documentEpoch, content: this.document },
					this.bot.supportsStreamingAppend(),
				)
			: { epoch: -1, content: WAITING_TEXT, append: false, document: "", complete: true };
		if (!planned) return false;
		this.cardOpened = true;
		try {
			const write = planned.append ? this.bot.appendToCard.bind(this.bot) : this.bot.replaceCard.bind(this.bot);
			const ok = await write(this.event.channelId, planned.content, false, false, this.cardGeneration);
			if (ok) {
				if (hasProgress) {
					// Apply this immutable request's baseline, even if newer events folded the desired
					// view during HTTP. Its epoch forces the next write to replace that old cycle.
					this.document = planned.document;
					this.documentEpoch = planned.epoch;
				}
				this.progressFailures = 0;
				if (!planned.complete && !this.ending) this.bumpRevision(false);
			} else {
				this.progressFailures++;
				if (planned.append) {
					// The server may have applied an append whose response was lost. Replacing a short
					// new cycle restores certainty without duplicating that delta or replaying history.
					this.progress.rebase();
					if (this.progressFailures < MAX_PROGRESS_FAILURES && !this.ending) this.bumpRevision(false);
				}
			}
			return ok;
		} finally {
			this.nextProgressAt = Date.now() + PROGRESS_INTERVAL_MS;
		}
	}

	/** Clock-style elapsed time (`0:42`, `1:02`, `1:05:09`) for the card's first line. */
	private formatClock(ms: number): string {
		const seconds = Math.max(0, Math.round(ms / 1000));
		const minutes = Math.floor(seconds / 60);
		const ss = String(seconds % 60).padStart(2, "0");
		if (minutes < 60) return `${minutes}:${ss}`;
		return `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, "0")}:${ss}`;
	}

	private elapsedMs(): number {
		return Date.now() - this.progressStartedAt;
	}

	/**
	 * Cycle header, refreshed on replacement so it remains a stable prefix for appended progress.
	 * A long turn can retain only the latest thought and a few activity lines after a fold, so
	 * without this a long turn looks identical to one that just started. Counted as tool calls,
	 * never "steps" — a step is a task's unit (spec 053, D4).
	 */
	private buildLiveHeader(): string {
		return `⏱ ${this.formatClock(this.elapsedMs())} · 工具 ${this.toolCallCount}`;
	}

	private buildSummaryText(): string {
		return renderCardStatus(`完成 · 工具调用 ${this.toolCallCount} 次 · ${formatElapsedZh(this.elapsedMs())}`);
	}
}

/**
 * The output port for one turn. A `quiet` turn (a background wake) draws no progress; its answer is
 * delivered the same way, so a wake that has something to say still says it.
 */
export function createDingTalkContext(
	turn: TurnInfo,
	port: DeliveryPort,
	archive: ArchiveBotResponse,
	quiet: boolean,
): ChannelContext {
	const controller = new ChannelDeliveryController(turn, port, archive, quiet);
	return controller.buildContext();
}
