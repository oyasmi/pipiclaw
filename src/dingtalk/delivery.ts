/**
 * The DingTalk implementation of the turn output port (`ChannelContext`):
 * - Message acknowledgement ("received / processing") is owned by `ReactionController`, so no
 *   turn ever opens an eager waiting card up front.
 * - Direct messages open a rolling AI Card on demand only once real work (after a short grace
 *   window) or sustained thinking (after a longer threshold) warrants live progress visibility.
 * - Group chats and quiet background wakes never open progress cards.
 * - Every final answer (and turn error) is delivered as a clean plain/Markdown message (with
 *   automatic `@mention` of the asker in group chats); any opened DM progress card folds to a
 *   concise one-line summary afterward.
 */
import type { ChannelContext, TurnEvent, TurnOutcome } from "../channel/channel-context.js";
import type { GroupMention, OpenTurnOptions, TurnInfo } from "../channel/transport.js";
import * as log from "../log.js";
import { formatElapsedZh } from "../shared/format.js";
import { errorMessage } from "../shared/text-utils.js";
import { describeToolCall } from "../tools/contract/presentation.js";
import { parseDingTalkChannelId } from "./channel-ids.js";
import { ProgressView, renderCardStatus } from "./progress.js";

/**
 * What a turn's delivery needs from the DingTalk side: the card surface and plain-message send.
 * `DingTalkBot` implements it; the shape stays structural so this file does not import it.
 */
export interface DeliveryPort {
	readonly hasCardTemplate: boolean;
	sendPlain(
		channelId: string,
		text: string,
		opts?: { title?: string; markdown?: boolean; mentions?: readonly GroupMention[] },
	): Promise<boolean>;
	getCardGeneration(channelId: string): symbol;
	isCardGenerationCurrent(channelId: string, generation: symbol): boolean;
	replaceCard(channelId: string, content: string, generation?: symbol): Promise<boolean>;
	finalizeExistingCard(channelId: string, content: string, generation?: symbol): Promise<boolean>;
	discardCard(channelId: string, generation?: symbol): void;
}

/** Records a delivered answer in the channel's conversation log. */
export type ArchiveBotResponse = (channelId: string, text: string) => Promise<void>;

/** Minimum interval between rolling progress snapshots (throttle, not debounce). */
export const PROGRESS_INTERVAL_MS = 1_000;
/** Grace window before opening a DM progress card on substantive tool/work activity. */
export const WORK_CARD_GRACE_MS = 1_200;
/** Threshold before opening a DM progress card during sustained tool-free thinking. */
export const THINKING_CARD_GRACE_MS = 4_500;
/** Safe UTF-8 byte ceiling per plain/Markdown DingTalk reply (well below DingTalk's ~20 KB cap). */
export const MAX_PLAIN_REPLY_BYTES = 14_000;
const FINAL_DELIVERY_FAILED_NOTICE =
	"⚠️ 回复内容发送失败（可能超出平台消息限制），请在工位会话记录或 Web 工作台中查看完整输出。";
const MAX_REASONING_BUFFER_CHARS = 800;
const MAX_PROGRESS_FAILURES = 2;
const SILENT_STATUS = "已处理，无需答复。";
const FAILED_STATUS = "处理异常中断。";
// Last-resort ceiling on how long flush() will block a caller. Outbound HTTP has its own timeout,
// so the sync loop is already bounded; this guards against an unforeseen stall wedging the channel.
const FLUSH_DEADLINE_MS = 60_000;

type DeliveryMode = "progress" | "finalize-existing" | "silent" | "failed";

interface OpenCodeFence {
	marker: string;
	char: "`" | "~";
	len: number;
	opener: string;
}

const FENCE_OPEN_RE = /^(\s*)(`{3,}|~{3,})(.*)$/;

function updateFenceState(fence: OpenCodeFence | null, line: string): OpenCodeFence | null {
	if (!fence) {
		const match = FENCE_OPEN_RE.exec(line);
		if (!match) return null;
		const indent = match[1]!;
		const marker = match[2]!;
		const info = match[3]!;
		const char = marker[0] as "`" | "~";
		if (char === "`" && info.includes("`")) return null;
		return { marker, char, len: marker.length, opener: `${indent}${marker}${info}` };
	}
	const trimmed = line.trim();
	if (trimmed.length >= fence.len && [...trimmed].every((c) => c === fence.char)) {
		return null;
	}
	return fence;
}

function sliceUtf8ByBytes(text: string, maxBytes: number): [string, string] {
	if (Buffer.byteLength(text, "utf-8") <= maxBytes) return [text, ""];
	let bytes = 0;
	let idx = 0;
	let lastBreakIdx = 0;
	for (const ch of text) {
		const chBytes = Buffer.byteLength(ch, "utf-8");
		if (bytes + chBytes > maxBytes) {
			if (idx === 0) idx = ch.length;
			break;
		}
		bytes += chBytes;
		idx += ch.length;
		if (ch === " " || ch === "\t" || ch === "，" || ch === "。" || ch === "；") {
			lastBreakIdx = idx;
		}
	}
	const cut = lastBreakIdx > 0 && lastBreakIdx >= Math.floor(idx * 0.5) ? lastBreakIdx : idx;
	return [text.slice(0, cut), text.slice(cut)];
}

/**
 * Split an oversized Markdown reply into UTF-8 byte-bounded chunks, preferring paragraph/line
 * boundaries and cleanly closing/re-opening fenced code blocks across chunk boundaries.
 */
export function splitOversizedMarkdown(text: string, maxBytes = MAX_PLAIN_REPLY_BYTES): string[] {
	if (Buffer.byteLength(text, "utf-8") <= maxBytes) return [text];

	const lines = text.split("\n");
	const chunks: string[] = [];
	let currentLines: string[] = [];
	let currentBytes = 0;
	let openFence: OpenCodeFence | null = null;
	let lastParagraphBreakIdx = -1;
	let lastParagraphBreakBytes = 0;

	const closeSuffixBytes = (fence: OpenCodeFence | null): number =>
		fence ? 1 + Buffer.byteLength(fence.marker, "utf-8") : 0;

	const pushLine = (line: string): void => {
		const sep = currentLines.length > 0 ? 1 : 0;
		currentLines.push(line);
		currentBytes += sep + Buffer.byteLength(line, "utf-8");
	};

	const resetToOpenFence = (fence: OpenCodeFence | null): void => {
		currentLines = [];
		currentBytes = 0;
		lastParagraphBreakIdx = -1;
		lastParagraphBreakBytes = 0;
		if (fence) pushLine(fence.opener);
	};

	const flushChunk = (fenceAtBoundary: OpenCodeFence | null): void => {
		if (currentLines.length === 0) return;
		if (fenceAtBoundary && currentLines.length > 1 && currentLines.at(-1) === fenceAtBoundary.opener) {
			const prior = currentLines.slice(0, -1).join("\n");
			if (prior.trim().length > 0) chunks.push(prior);
			resetToOpenFence(fenceAtBoundary);
			return;
		}
		if (!fenceAtBoundary && lastParagraphBreakIdx > 0 && lastParagraphBreakBytes >= Math.floor(maxBytes * 0.5)) {
			const head = currentLines.slice(0, lastParagraphBreakIdx).join("\n");
			const tail = currentLines.slice(lastParagraphBreakIdx + 1);
			if (head.length > 0) chunks.push(head);
			currentLines = [];
			currentBytes = 0;
			lastParagraphBreakIdx = -1;
			lastParagraphBreakBytes = 0;
			let carriedFence: OpenCodeFence | null = null;
			for (const carried of tail) {
				carriedFence = updateFenceState(carriedFence, carried);
				pushLine(carried);
				if (!carriedFence && carried.trim() === "") {
					lastParagraphBreakIdx = currentLines.length - 1;
					lastParagraphBreakBytes = currentBytes;
				}
			}
			openFence = carriedFence;
			return;
		}
		const body = fenceAtBoundary ? `${currentLines.join("\n")}\n${fenceAtBoundary.marker}` : currentLines.join("\n");
		chunks.push(body);
		resetToOpenFence(fenceAtBoundary);
	};

	for (const line of lines) {
		const nextFence = updateFenceState(openFence, line);
		const lineBytes = Buffer.byteLength(line, "utf-8");
		const sepBytes = currentLines.length > 0 ? 1 : 0;
		const reserveBytes = closeSuffixBytes(nextFence);

		if (currentBytes + sepBytes + lineBytes + reserveBytes <= maxBytes) {
			pushLine(line);
			openFence = nextFence;
			if (!openFence && line.trim() === "") {
				lastParagraphBreakIdx = currentLines.length - 1;
				lastParagraphBreakBytes = currentBytes;
			}
			continue;
		}

		if (openFence !== null && nextFence === null) {
			chunks.push(`${currentLines.join("\n")}\n${openFence.marker}`);
			resetToOpenFence(null);
			openFence = null;
			continue;
		}

		if (currentLines.length > 0) {
			const onlyReopenedOpener =
				openFence !== null && currentLines.length === 1 && currentLines[0] === openFence.opener;
			if (!onlyReopenedOpener) {
				flushChunk(openFence);
				const carriedSep = currentLines.length > 0 ? 1 : 0;
				if (
					currentLines.length > 0 &&
					currentBytes + carriedSep + lineBytes + reserveBytes > maxBytes &&
					!(openFence !== null && currentLines.length === 1 && currentLines[0] === openFence.opener)
				) {
					lastParagraphBreakIdx = -1;
					flushChunk(openFence);
				}
			}
		}

		const freshSep = currentLines.length > 0 ? 1 : 0;
		if (currentBytes + freshSep + lineBytes + reserveBytes <= maxBytes) {
			pushLine(line);
			openFence = nextFence;
			if (!openFence && line.trim() === "") {
				lastParagraphBreakIdx = currentLines.length - 1;
				lastParagraphBreakBytes = currentBytes;
			}
			continue;
		}

		let remaining = line;
		while (remaining.length > 0) {
			const sep = currentLines.length > 0 ? 1 : 0;
			const budget = Math.max(16, maxBytes - currentBytes - sep - closeSuffixBytes(openFence));
			const [head, rest] = sliceUtf8ByBytes(remaining, budget);
			pushLine(head);
			if (rest.length === 0) break;
			flushChunk(openFence);
			remaining = rest;
		}
		openFence = nextFence;
	}

	if (currentLines.length > 0) {
		chunks.push(currentLines.join("\n"));
	}

	return chunks.length > 0 ? chunks : [text];
}

class ChannelDeliveryController {
	private readonly progress = new ProgressView();
	private nextProgressAt = 0;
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
	private timerTargetAt = Infinity;
	private flushWaiters: Array<() => void> = [];
	private lastPublishedFrame = "";
	private reasoningBuffer = "";
	private reasoningBlockSettled = true;
	private firstWorkAt: number | undefined;
	private firstThinkingAt: number | undefined;
	private cardOpened = false;
	private discarded = false;

	/** Deliveries run one after another in the order the events arrived. */
	private chain: Promise<void> = Promise.resolve();
	private lastAnswer = "";
	private lastAnswerTitle: string | undefined;
	private deliveredChunkCount = 0;
	private finished: Promise<void> | undefined;
	private readonly channelId: string;
	private readonly isGroup: boolean;
	/** True for DM `awaited` background wakes: cards wait for substantive work, never pure thinking. */
	private readonly isAwaitedWake: boolean;
	/** True for DM human turns and DM awaited background wakes when an AI Card template is configured. */
	private readonly canShowProgress: boolean;
	/** Asker to auto-@mention on group human-turn replies; absent for DMs and background wakes. */
	private readonly replyMentions: readonly GroupMention[] | undefined;

	constructor(
		turn: TurnInfo,
		private bot: DeliveryPort,
		private archive: ArchiveBotResponse,
		/** A quiet turn (built-in command or periodic event) never draws progress; DM `awaited` wakes allow deferred progress cards. */
		opts: boolean | OpenTurnOptions,
	) {
		const quiet = typeof opts === "boolean" ? opts : opts.quiet;
		const allowWakeProgress = typeof opts !== "boolean" && opts.presentation === "awaited";
		this.channelId = turn.channelId;
		this.isGroup = parseDingTalkChannelId(turn.channelId)?.kind === "group";
		this.isAwaitedWake = allowWakeProgress;
		this.canShowProgress = (!quiet || allowWakeProgress) && !this.isGroup && bot.hasCardTemplate;
		const rawAskerId = this.isGroup && !quiet && !turn.groupContext?.senderIdUnmentionable ? turn.user.trim() : "";
		const askerId = rawAskerId && !rawAskerId.startsWith("$:") ? rawAskerId : "";
		if (askerId) {
			const rawAskerName = turn.userName?.trim();
			const askerName = rawAskerName && rawAskerName !== "Unknown" ? rawAskerName : undefined;
			this.replyMentions = [askerName ? { userId: askerId, name: askerName } : { userId: askerId }];
		}
		this.cardGeneration = bot.getCardGeneration(turn.channelId);
	}

	private get isCurrent(): boolean {
		return this.bot.isCardGenerationCurrent(this.channelId, this.cardGeneration);
	}

	buildContext(): ChannelContext {
		return {
			emit: (event) => this.enqueue(() => this.deliver(event), event.type),
			finish: (outcome) => {
				// /stop and /new end the turn at once: any open card is closed and late writes
				// are dropped now, not after whatever delivery is still in flight has finished.
				if (outcome.kind === "cancelled") {
					this.discardCardOnce();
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

	private async deliver(event: TurnEvent): Promise<void> {
		switch (event.type) {
			case "tool.start":
				this.toolCallCount++;
				this.reasoningBlockSettled = true;
				if (!this.canShowProgress || this.closed || this.ending || !this.isCurrent) return;
				if (this.progress.startTool(event.callId, describeToolCall(event.tool, event.args))) {
					this.scheduleWorkProgress();
				}
				return;
			case "tool.update":
				if (!this.canShowProgress || this.closed || this.ending || !this.isCurrent) return;
				if (this.progress.updateTool(event.callId, event.text)) {
					this.scheduleWorkProgress();
				}
				return;
			case "tool.end":
				if (!this.canShowProgress || this.closed || this.ending || !this.isCurrent) return;
				if (this.progress.finishTool(event.callId, event.failure)) {
					this.scheduleWorkProgress();
				}
				return;
			case "reasoning.delta":
				if (!this.canShowProgress || this.closed || this.ending || !this.isCurrent || !event.delta) return;
				if (this.reasoningBlockSettled) {
					this.reasoningBuffer = "";
					this.reasoningBlockSettled = false;
				}
				this.reasoningBuffer = `${this.reasoningBuffer}${event.delta}`.slice(-MAX_REASONING_BUFFER_CHARS);
				if (this.progress.setThinking(this.reasoningBuffer)) {
					this.scheduleThinkingProgress();
				}
				return;
			case "reasoning":
				if (!this.canShowProgress || this.closed || this.ending || !this.isCurrent || !event.text.trim()) return;
				this.reasoningBuffer = event.text.slice(-MAX_REASONING_BUFFER_CHARS);
				this.reasoningBlockSettled = true;
				if (this.progress.setThinking(this.reasoningBuffer)) {
					this.scheduleThinkingProgress();
				}
				return;
			case "commentary":
				await this.deliverCommentary(event.text, event.level);
				return;
			case "answer":
				await this.deliverAnswer(event.text, event.title);
				return;
			case "compaction":
				if (event.phase === "start" && this.canShowProgress && !this.closed && !this.ending && this.isCurrent) {
					if (this.progress.recordActivity("", "正在压缩上下文…")) {
						this.scheduleWorkProgress();
					}
				}
				return;
			case "text.delta":
				return;
			case "steer.applied":
				// Defensive recovery: if a steer or mid-turn wake landed in the microsecond after an
				// earlier `answer` set `ending`, re-open final delivery so the post-steer reply is never dropped.
				if (this.ending && !this.closed && this.isCurrent) {
					this.ending = false;
					this.finalResponseDelivered = false;
					this.deliveredChunkCount = 0;
					this.cardOpened = false;
					this.mode = "progress";
				}
				return;
		}
	}

	private async deliverCommentary(text: string, level: "error" | "warning" | "notice" | undefined): Promise<void> {
		if (this.closed || !this.isCurrent || !text.trim()) return;
		switch (level) {
			case undefined:
				if (this.canShowProgress && !this.ending && this.progress.recordActivity("", text)) {
					this.scheduleWorkProgress();
				}
				return;
			case "error":
				if (this.canShowProgress && !this.ending && this.progress.recordActivity("✕", text)) {
					this.scheduleWorkProgress();
				}
				return;
			case "warning":
				if (this.canShowProgress && this.cardOpened && !this.ending) {
					if (this.progress.recordActivity("✕", text)) this.scheduleWorkProgress();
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
		this.lastAnswerTitle = title;
		this.deliveredChunkCount = 0;
		await this.sendFinalPlain(text, true, title);
	}

	/** A standalone side message: not part of progress, sent even when progress cards are off. */
	private async notice(text: string): Promise<void> {
		if (this.closed || !this.isCurrent || !text.trim()) {
			return;
		}
		const delivered = await this.bot.sendPlain(this.channelId, text);
		if (!delivered) {
			log.logWarn("delivery.notice.failed", "Light notice delivery failed", {
				channelId: this.channelId,
				fields: { chars: text.length },
			});
		}
	}

	private async conclude(outcome: TurnOutcome): Promise<void> {
		try {
			switch (outcome.kind) {
				case "failed": {
					const errText = outcome.message?.trim() ?? "";
					if (errText && !this.finalResponseDelivered && this.isCurrent) {
						this.stopProgressTimer();
						this.ending = true;
						const sent = await this.bot.sendPlain(
							this.channelId,
							errText,
							this.replyMentions ? { mentions: this.replyMentions } : undefined,
						);
						if (!sent) {
							log.logWarn("delivery.error_reply.failed", "Error reply failed", {
								channelId: this.channelId,
								reason: "sendPlain returned false",
							});
						}
						this.finalResponseDelivered = sent;
						this.closeOpenCard("failed");
					} else {
						this.silence();
					}
					break;
				}
				case "silent":
				case "cancelled":
					this.silence();
					break;
				case "completed":
					if (this.lastAnswer && !this.finalResponseDelivered) {
						const retried = await this.sendFinalPlain(this.lastAnswer, true, this.lastAnswerTitle, true);
						if (!retried && this.isCurrent) {
							log.logWarn("delivery.final_reply.failed", "Final reply delivery failed", {
								channelId: this.channelId,
								reason: "sendPlain returned false after retry",
							});
							if (!this.cardOpened) {
								await this.bot.sendPlain(
									this.channelId,
									FINAL_DELIVERY_FAILED_NOTICE,
									this.replyMentions ? { mentions: this.replyMentions } : undefined,
								);
							}
							this.closeOpenCard("failed");
						}
					} else if (!this.finalResponseDelivered) {
						this.silence();
					}
					break;
			}
			await this.flush();
		} finally {
			await this.close();
		}
	}

	private archiveBotResponse(text: string): void {
		void this.archive(this.channelId, text).catch((err) => {
			log.logWarn("channel.archive.write_failed", "Bot response archive failed", {
				channelId: this.channelId,
				reason: errorMessage(err),
			});
		});
	}

	private scheduleWorkProgress(): void {
		this.firstWorkAt ??= Date.now();
		this.mode = "progress";
		this.bumpRevision(false);
	}

	private scheduleThinkingProgress(): void {
		if (this.isAwaitedWake) {
			// Awaited background wakes never open a progress card for pure thinking alone so a
			// think-then-[SILENT] wake makes zero remote card calls even past 4.5s. Once
			// substantive activity has started or opened the card, reasoning refreshes it normally.
			if (!this.cardOpened && this.firstWorkAt === undefined) return;
			this.mode = "progress";
			this.bumpRevision(false);
			return;
		}
		this.firstThinkingAt ??= Date.now();
		this.mode = "progress";
		this.bumpRevision(false);
	}

	private async sendFinalPlain(
		text: string,
		shouldLog: boolean,
		title?: string,
		allowRetry = false,
	): Promise<boolean> {
		if (this.closed || !this.isCurrent || !text.trim()) return this.finalResponseDelivered;
		if (this.ending && !allowRetry) return this.finalResponseDelivered;

		this.ending = true;
		this.stopProgressTimer();

		const plainOpts =
			title || this.replyMentions
				? {
						...(title ? { title, markdown: true } : {}),
						...(this.replyMentions ? { mentions: this.replyMentions } : {}),
					}
				: undefined;
		const chunks = splitOversizedMarkdown(text);
		for (let i = this.deliveredChunkCount; i < chunks.length; i++) {
			const chunk = chunks[i]!;
			const chunkOpts =
				i === 0 ? plainOpts : title ? { title: `${title} (${i + 1}/${chunks.length})`, markdown: true } : undefined;
			if (!(await this.bot.sendPlain(this.channelId, chunk, chunkOpts))) {
				return false;
			}
			this.deliveredChunkCount = i + 1;
		}
		this.finalResponseDelivered = true;
		this.closeOpenCard("finalize-existing");

		if (shouldLog) {
			this.archiveBotResponse(text);
		}
		return true;
	}

	private silence(): void {
		if (this.closed || this.finalResponseDelivered) return;
		this.ending = true;
		this.stopProgressTimer();
		this.closeOpenCard("silent");
	}

	private closeOpenCard(mode: Exclude<DeliveryMode, "progress">): void {
		this.mode = mode;
		if (this.cardOpened || this.running) {
			this.bumpRevision(true);
		} else {
			// No card was ever opened and nothing is in flight: mark pending pre-open revisions
			// applied so flush() settles immediately after cancelling the grace timer.
			this.appliedRevision = this.desiredRevision;
			this.resolveFlushWaiters();
		}
	}

	private stopProgressTimer(): void {
		if (this.timer) {
			clearTimeout(this.timer);
			this.timer = null;
			this.timerTargetAt = Infinity;
		}
	}

	private bumpRevision(forceImmediate: boolean): void {
		this.desiredRevision++;
		this.schedule(forceImmediate);
	}

	private nextDesiredProgressAt(): number {
		if (this.cardOpened) return this.nextProgressAt;
		const workOpenAt = this.firstWorkAt !== undefined ? this.firstWorkAt + WORK_CARD_GRACE_MS : Infinity;
		const thinkingOpenAt =
			this.firstThinkingAt !== undefined ? this.firstThinkingAt + THINKING_CARD_GRACE_MS : Infinity;
		return Math.min(workOpenAt, thinkingOpenAt);
	}

	private schedule(forceImmediate: boolean): void {
		if (this.running) return;
		if (forceImmediate || this.mode !== "progress") {
			this.stopProgressTimer();
			void this.runSyncLoop();
			return;
		}
		const targetAt = this.nextDesiredProgressAt();
		if (!Number.isFinite(targetAt)) return;
		if (this.timer && this.timerTargetAt <= targetAt) return;
		this.stopProgressTimer();
		const delayMs = Math.max(0, targetAt - Date.now());
		this.timerTargetAt = targetAt;
		this.timer = setTimeout(() => {
			this.timer = null;
			this.timerTargetAt = Infinity;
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

				try {
					if (mode === "progress") {
						if (this.isCurrent && this.progressFailures < MAX_PROGRESS_FAILURES) {
							await this.publishProgress();
						}
					} else if (mode === "finalize-existing") {
						if (this.cardOpened) {
							await this.bot.finalizeExistingCard(this.channelId, this.buildSummaryText(), this.cardGeneration);
						}
					} else if (mode === "silent") {
						if (this.cardOpened) {
							await this.bot.finalizeExistingCard(
								this.channelId,
								renderCardStatus(SILENT_STATUS),
								this.cardGeneration,
							);
						}
					} else if (mode === "failed") {
						if (this.cardOpened) {
							await this.bot.finalizeExistingCard(
								this.channelId,
								renderCardStatus(FAILED_STATUS),
								this.cardGeneration,
							);
						}
					}
				} catch (err) {
					log.logWarn("delivery.sync.failed", "Delivery sync failed", {
						channelId: this.channelId,
						reason: errorMessage(err),
					});
					if (mode === "progress") this.progressFailures++;
				}

				this.appliedRevision = revision;
				// Events received during HTTP wait for the next display interval. An ending still runs
				// immediately after the in-flight write, without draining old progress.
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
						channelId: this.channelId,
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
		this.stopProgressTimer();
		if (this.mode === "progress") {
			this.closeOpenCard("silent");
		}
		await this.flush();
		this.discardCardOnce();
	}

	private discardCardOnce(): void {
		if (this.discarded) return;
		this.discarded = true;
		this.bot.discardCard(this.channelId, this.cardGeneration);
	}

	/** Publish one bounded rolling snapshot per display interval (`isFull: true`). */
	private async publishProgress(): Promise<boolean> {
		if (this.ending || !this.isCurrent || !this.canShowProgress) return false;
		const frame = this.progress.render(this.buildLiveHeader());
		if (!frame || frame === this.lastPublishedFrame) return false;
		try {
			const ok = await this.bot.replaceCard(this.channelId, frame, this.cardGeneration);
			if (ok) {
				this.cardOpened = true;
				this.lastPublishedFrame = frame;
				this.progressFailures = 0;
			} else {
				this.progressFailures++;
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

	private buildLiveHeader(): string {
		const clock = this.formatClock(this.elapsedMs());
		return this.toolCallCount > 0 ? `⏳ ${clock} · 工具 ${this.toolCallCount} 次` : `⏳ ${clock} · 思考中`;
	}

	private buildSummaryText(): string {
		const elapsed = formatElapsedZh(this.elapsedMs());
		return renderCardStatus(
			this.toolCallCount > 0 ? `完成 · 工具调用 ${this.toolCallCount} 次 · ${elapsed}` : `完成 · ${elapsed}`,
		);
	}
}

/**
 * The output port for one turn. A `quiet` turn (a background wake or built-in command) draws no
 * progress; its answer is delivered as a normal message.
 */
export function createDingTalkContext(
	turn: TurnInfo,
	port: DeliveryPort,
	archive: ArchiveBotResponse,
	opts: boolean | OpenTurnOptions,
): ChannelContext {
	const controller = new ChannelDeliveryController(turn, port, archive, opts);
	return controller.buildContext();
}
