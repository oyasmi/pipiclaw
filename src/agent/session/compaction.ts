/** Background preparation, fenced adoption, and bounded foreground recovery. */
import { randomUUIDv7 } from "node:crypto";
import type { AgentSession, CompactionResult, ExtensionFactory } from "@earendil-works/pi-coding-agent";
import * as log from "../../log.js";
import { errorMessage } from "../../shared/text-utils.js";
import { isRecord } from "../../shared/type-guards.js";
import { withAbortSignal } from "../../shared/with-timeout.js";
import { classifyTurnError, describeTurnError } from "../turn/turn-error.js";
import type { RunState } from "../types.js";
import { buildDeterministicFallbackCompaction, pruneOldToolResults } from "./compaction-prune.js";
import {
	type CompactionSnapshot,
	captureCompaction,
	compactionBudget,
	compactionGain,
	estimateContext,
	snapshotInvalidation,
} from "./compaction-snapshot.js";
import { CompactionSummary, type CompactionSummaryOptions } from "./compaction-summary.js";

const FAILURE_COOLDOWN_MS = 30_000;
const CONTEXT_FULL = "会话上下文空间不足，自动压缩暂未完成。请用 /compact 重试，或用 /new 开新会话。";
const TASK_CONTEXT_FULL = "任务会话上下文空间不足，自动压缩暂未完成；当前步骤将重试，请把大段中间产物写入文件再引用。";
interface CompactionOptions extends CompactionSummaryOptions {
	getSession: () => AgentSession;
	getRunState: () => RunState;
	isTaskSession?: boolean;
	onAdopt?: () => void;
	onPersistenceFault?: (session: AgentSession, error: unknown) => Error;
}
interface Candidate {
	id: string;
	snapshot: CompactionSnapshot;
	controller: AbortController;
	promise: Promise<void>;
	result?: CompactionResult;
	failedReason?: string;
	failureKind?: "llm" | "aborted";
	startedAt: number;
}

function summarizeCompactionError(error: unknown): string | undefined {
	const msg = errorMessage(error);
	if (!msg) return undefined;
	if (/timed out/i.test(msg)) return "摘要生成超时";
	if (/token cap|hit the token|incomplete|\blength\b/i.test(msg)) return "摘要输出超过上限";
	if (/too many summary requests|cannot fit/i.test(msg)) return "历史内容过多，超出摘要处理上限";
	return describeTurnError(classifyTurnError(msg)).reason;
}

export class SessionCompaction {
	private readonly cooldowns = new WeakMap<AgentSession, number>();
	private readonly summary: CompactionSummary;
	private candidate?: Candidate;
	private retired = false;
	private urgentActive = false;
	revision = 0;
	constructor(private readonly options: CompactionOptions) {
		this.summary = new CompactionSummary(options);
	}
	canPrevent(): boolean {
		return !this.retired && Date.now() >= (this.cooldowns.get(this.options.getSession()) ?? 0);
	}
	isUrgentCompacting(): boolean {
		return this.urgentActive;
	}
	cancel(reason: string): void {
		const candidate = this.candidate;
		this.candidate = undefined;
		if (candidate && reason !== "failed" && reason !== "low-gain") {
			candidate.failureKind ??= "aborted";
		}
		candidate?.controller.abort(new Error(`Background compaction cancelled: ${reason}`));
		if (candidate) this.record("discarded", candidate, { reason });
		if (reason === "stop" && candidate)
			this.cooldowns.set(candidate.snapshot.session, Date.now() + FAILURE_COOLDOWN_MS);
	}
	retire(): void {
		this.retired = true;
		this.cancel("retired");
	}
	private enabled(): boolean {
		return !this.retired;
	}

	/** A pending candidate never blocks while the complete next input has safe budget. */
	async beforePrompt(incoming: number): Promise<void> {
		if (!this.enabled()) {
			this.cancel("disabled");
			return;
		}
		const session = this.options.getSession();
		if (!session.isIdle) return;
		await this.adopt("background");
		const budget = compactionBudget(session, incoming);
		if (budget.projected >= budget.soft) this.start();
		if (budget.projected < budget.hard) return;
		await this.recoverUrgent(session, incoming);
	}

	private commitCompaction(session: AgentSession, result: CompactionResult): void {
		try {
			session.sessionManager.appendCompaction(
				result.summary,
				result.firstKeptEntryId,
				session.getContextUsage()?.tokens ?? result.tokensBefore,
				result.details,
				true,
				result.usage,
			);
			session.refreshContext();
		} catch (error) {
			// SDK indexing precedes disk append: never reuse a generation after a partial commit.
			this.retire();
			const fault = this.options.onPersistenceFault?.(session, error) ?? error;
			void session.abort().catch(() => undefined);
			throw fault;
		}
		this.revision++;
		this.options.onAdopt?.();
	}

	private notifyDeterministicFallback(reason: string): void {
		if (this.options.isTaskSession) return;
		const detail = summarizeCompactionError(reason);
		const suffix = detail ? `（${detail}）` : "";
		this.options.getRunState().ctx?.emit({
			type: "commentary",
			level: "notice",
			text: `⚠️ 自动摘要暂不可用${suffix}，已启用保底压缩以保持会话可用；可用 \`/compact\` 重新生成完整摘要。`,
		});
	}

	/** Multi-tier urgent recovery: adopt candidate → prune old tool outputs → adaptive LLM summary → deterministic checkpoint. */
	private async recoverUrgent(session: AgentSession, incoming: number): Promise<void> {
		const candidate = this.candidate;
		this.urgentActive = true;
		let lastError = "";
		try {
			if (candidate) await this.wait(candidate);
			if (session !== this.options.getSession() || this.retired || candidate?.failureKind === "aborted") {
				throw new Error(this.contextFullMessage());
			}
			const candidateFailedLlm = candidate?.failureKind === "llm";
			if (candidateFailedLlm && candidate.failedReason) lastError = candidate.failedReason;
			await this.adopt("urgent");
			let budget = compactionBudget(session, incoming);
			if (budget.projected < budget.hard) return;

			// Tier 1: deterministic clearing of older bulky tool results via context_edit.
			// Use a 16 KiB headroom buffer so consecutive turns do not micro-prune and thrash KV cache.
			try {
				const pruned = pruneOldToolResults(session, {
					targetTokens: Math.max(1, budget.projected - budget.hard + 16384),
				});
				if (pruned.prunedCount > 0) {
					this.revision++;
					log.logInfoEvent("agent.compaction.pruned", "Pruned older tool results to recover context", {
						channelId: this.options.conversation.channelId,
						fields: { prunedCount: pruned.prunedCount, savedTokens: pruned.savedTokens },
					});
					budget = compactionBudget(session, incoming);
					if (budget.projected < budget.hard) {
						if (budget.projected >= budget.soft) this.start();
						return;
					}
				}
			} catch (error) {
				this.retire();
				const fault = this.options.onPersistenceFault?.(session, error) ?? error;
				void session.abort().catch(() => undefined);
				throw fault;
			}

			// Tier 2: adaptive foreground LLM compaction shrinking keepRecentTokens if needed.
			const defaultKeep = session.settingsManager.getCompactionSettings(session.model).keepRecentTokens;
			const keepLadder = [...new Set([defaultKeep, 10_000, 4_000, 0])];
			let chosenSnapshot: CompactionSnapshot | undefined;
			const targetTail = Math.max(0, budget.hard - incoming - 4096);
			for (const keepRecentTokens of keepLadder) {
				const snap = captureCompaction(session, { keepRecentTokens });
				if (!snap) continue;
				chosenSnapshot = snap;
				const tailEstimate = Math.max(
					0,
					estimateContext(session.messages) - estimateContext(snap.preparation.messagesToSummarize),
				);
				if (keepRecentTokens === 0 || tailEstimate <= targetTail) break;
			}

			if (chosenSnapshot && !candidateFailedLlm && !this.retired && session === this.options.getSession()) {
				const controller = new AbortController();
				try {
					const result = await this.summary.generate(session, {
						type: "session_before_compact",
						reason: "overflow",
						willRetry: false,
						branchEntries: chosenSnapshot.entries,
						preparation: chosenSnapshot.preparation,
						signal: controller.signal,
					});
					if (!this.retired && session === this.options.getSession()) {
						const gain = compactionGain(chosenSnapshot, result, "urgent");
						if (gain.accepted || gain.after < gain.before) {
							this.commitCompaction(session, result);
							this.cooldowns.delete(session);
							budget = compactionBudget(session, incoming);
							if (budget.projected < budget.hard) return;
						}
					}
				} catch (error) {
					lastError = errorMessage(error);
					log.logWarn("agent.compaction.urgent_llm_failed", "Urgent LLM compaction failed", {
						channelId: this.options.conversation.channelId,
						reason: lastError,
					});
				}
			}

			// Tier 3: deterministic emergency checkpoint so the session never bricks at hard budget.
			const tightest = captureCompaction(session, { keepRecentTokens: 0 }) ?? chosenSnapshot;
			if (tightest && !this.retired && session === this.options.getSession()) {
				const fallback = buildDeterministicFallbackCompaction(session, tightest, lastError);
				const gain = compactionGain(tightest, fallback, "urgent");
				if (gain.after < gain.before) {
					await this.preserveMemoryBestEffort(tightest, new AbortController().signal, "overflow");
					if (!this.retired && session === this.options.getSession()) {
						this.commitCompaction(session, fallback);
						log.logWarn("agent.compaction.deterministic_fallback", "Applied deterministic fallback compaction", {
							channelId: this.options.conversation.channelId,
							reason: lastError || "llm unavailable",
							fields: { before: gain.before, after: gain.after },
						});
						this.notifyDeterministicFallback(lastError);
						budget = compactionBudget(session, incoming);
						if (budget.projected < budget.hard) return;
					}
				}
			}

			// Last-resort recovery: clear even the most recent bulky tool results when Tier 2/3
			// could not shrink below hard budget, keeping the session alive instead of erroring.
			if (!this.retired && session === this.options.getSession()) {
				budget = compactionBudget(session, incoming);
				if (budget.projected >= budget.hard) {
					try {
						const lastResort = pruneOldToolResults(session, {
							targetTokens: Math.max(1, budget.projected - budget.hard + 4096),
							keepRecentToolResults: 0,
						});
						if (lastResort.prunedCount > 0) {
							this.revision++;
							log.logInfoEvent(
								"agent.compaction.pruned_last_resort",
								"Cleared recent tool results as last-resort context recovery",
								{
									channelId: this.options.conversation.channelId,
									fields: {
										prunedCount: lastResort.prunedCount,
										savedTokens: lastResort.savedTokens,
									},
								},
							);
							budget = compactionBudget(session, incoming);
							if (budget.projected < budget.hard) {
								if (budget.projected >= budget.soft) this.start();
								return;
							}
						}
					} catch (error) {
						this.retire();
						const fault = this.options.onPersistenceFault?.(session, error) ?? error;
						void session.abort().catch(() => undefined);
						throw fault;
					}
				}
			}

			throw new Error(this.contextFullMessage());
		} finally {
			this.urgentActive = false;
		}
	}

	private contextFullMessage(): string {
		return this.options.isTaskSession ? TASK_CONTEXT_FULL : CONTEXT_FULL;
	}

	private start(): void {
		if (this.candidate || !this.canPrevent() || !this.enabled()) return;
		const session = this.options.getSession();
		const snapshot = captureCompaction(session);
		if (
			!snapshot ||
			estimateContext(snapshot.preparation.messagesToSummarize) <
				Math.min(8192, compactionBudget(session).window * 0.04) + 4096
		)
			return;
		const candidate: Candidate = {
			id: randomUUIDv7(),
			snapshot,
			controller: new AbortController(),
			promise: Promise.resolve(),
			startedAt: Date.now(),
		};
		this.candidate = candidate;
		this.record("started", candidate);
		candidate.promise = this.summary
			.generate(
				session,
				{
					type: "session_before_compact",
					reason: "threshold",
					willRetry: false,
					branchEntries: snapshot.entries,
					preparation: snapshot.preparation,
					signal: candidate.controller.signal,
				},
				candidate.id,
				// Persist boundary memory only when this candidate is actually adopted.
				{ skipPreserveMemory: true },
			)
			.then((result) => {
				if (this.candidate !== candidate || candidate.controller.signal.aborted || this.retired) return;
				candidate.result = {
					...result,
					details: {
						...result.details,
						background: true,
						operationId: candidate.id,
						sessionId: snapshot.sessionId,
						baseCompactionId: snapshot.baseCompactionId,
						throughEntryId: snapshot.throughEntryId,
						prefixHash: snapshot.prefixHash,
					},
				};
				this.record("ready", candidate);
			})
			.catch((error: unknown) => {
				if (this.candidate !== candidate) return;
				candidate.failedReason = errorMessage(error);
				candidate.failureKind = candidate.controller.signal.aborted ? "aborted" : "llm";
				this.cooldowns.set(session, Date.now() + FAILURE_COOLDOWN_MS);
				this.cancel("failed");
				log.logWarn("agent.compaction.background_failed", "Background compaction failed", {
					channelId: this.options.conversation.channelId,
					reason: errorMessage(error),
					fields: { operationId: candidate.id },
				});
			});
	}

	private ready(mode: "background" | "urgent" = "background"): Candidate | undefined {
		if (!this.enabled()) {
			this.cancel("disabled");
			return;
		}
		const candidate = this.candidate;
		if (!candidate?.result) return;
		const reason = snapshotInvalidation(candidate.snapshot, this.options.getSession());
		if (reason) {
			this.cancel(reason);
			return;
		}
		const gain = compactionGain(candidate.snapshot, candidate.result, mode);
		if (!gain.accepted) {
			this.cooldowns.set(candidate.snapshot.session, Date.now() + FAILURE_COOLDOWN_MS);
			this.record("low_gain", candidate, { ...gain, mode });
			this.cancel("low-gain");
			return;
		}
		return candidate;
	}

	private async preserveMemoryBestEffort(
		snapshot: CompactionSnapshot,
		signal: AbortSignal,
		reason: "threshold" | "overflow" = "threshold",
	): Promise<void> {
		try {
			await this.options.preserveMemory({
				type: "session_before_compact",
				reason,
				willRetry: false,
				branchEntries: snapshot.entries,
				preparation: snapshot.preparation,
				signal,
			});
		} catch (error) {
			log.logWarn("memory.boundary.preserve_failed", "Boundary memory snapshot failed", {
				channelId: this.options.conversation.channelId,
				reason: errorMessage(error),
			});
		}
	}

	/** Commit a validated candidate at idle or after all results of a tool batch are persisted. */
	private async adopt(mode: "background" | "urgent" = "background"): Promise<boolean> {
		let candidate = this.ready(mode);
		if (!candidate) return false;
		await this.preserveMemoryBestEffort(candidate.snapshot, candidate.controller.signal);
		// Re-validate after awaiting snapshot persistence in case the session mutated meanwhile.
		candidate = this.ready(mode);
		if (!candidate) return false;
		const session = candidate.snapshot.session;
		const result = candidate.result!;
		const gain = compactionGain(candidate.snapshot, result, mode);
		this.candidate = undefined;
		this.commitCompaction(session, result);
		this.record("adopted", candidate, gain);
		return true;
	}

	private async boundary(completed: boolean): Promise<void> {
		const session = this.options.getSession();
		if (!completed || !this.enabled()) {
			this.cancel(completed ? "disabled" : "aborted");
			return;
		}
		try {
			await this.adopt("background");
			const budget = compactionBudget(this.options.getSession());
			if (budget.projected < budget.soft) return;
			this.start();
			if (budget.projected < budget.hard) return;
			await this.recoverUrgent(session, 0);
		} catch (error) {
			this.failure(error);
			void session.abort().catch(() => undefined);
		}
	}

	createExtensionFactory(): ExtensionFactory {
		return (pi) => {
			pi.on("turn_end", async (event, ctx) => {
				if (ctx.sessionManager === this.options.getSession().sessionManager)
					await this.boundary(event.outcome === "completed");
			});
			pi.on("session_before_switch", () => {
				this.cancel("session-switch");
			});
			pi.on("session_before_fork", () => {
				this.cancel("fork");
			});
			pi.on("session_before_tree", () => {
				this.cancel("tree");
			});
			pi.on("model_select", () => {
				this.cancel("model-switch");
			});
			pi.on("session_compact", (event) => {
				this.revision++;
				const details = event.compactionEntry.details;
				if (isRecord(details) && details.background === true)
					log.logInfoEvent("agent.compaction.adopted", "Background compaction adopted", {
						channelId: this.options.conversation.channelId,
						fields: { operationId: details.operationId, sessionId: details.sessionId, mode: "sdk" },
					});
			});
			pi.on("session_before_compact", async (event, ctx) => {
				const session = this.options.getSession();
				if (this.retired || (ctx && ctx.sessionManager !== session.sessionManager)) return { cancel: true };
				const urgent =
					event.reason === "overflow" ||
					(event.reason === "threshold" && compactionBudget(session).projected >= compactionBudget(session).hard);
				// Cooldown suppresses repeated preventive attempts, never overflow or manual recovery.
				if (event.reason === "threshold" && !urgent && !this.canPrevent()) return { cancel: true };
				if (urgent) this.urgentActive = true;
				try {
					if (event.reason === "manual") {
						this.cancel("manual");
					} else if (this.candidate) {
						const pending = this.candidate;
						await withAbortSignal(event.signal, () => pending.promise);
						if (event.signal.aborted) {
							this.cancel("foreground-cancelled");
							return { cancel: true };
						}
						const candidate = this.ready(urgent ? "urgent" : "background");
						if (candidate) {
							await this.preserveMemoryBestEffort(candidate.snapshot, event.signal, event.reason);
							const validated = this.ready(urgent ? "urgent" : "background");
							if (validated && !event.signal.aborted) {
								this.candidate = undefined;
								this.record("offered_to_sdk", validated);
								return { compaction: validated.result! };
							}
						}
						// Candidate failed or became stale; fall through to a fresh foreground summary.
					}
					const compaction = await this.summary.generate(session, event);
					this.cooldowns.delete(session);
					return { compaction };
				} catch (error) {
					if (event.signal.aborted) {
						this.cancel("foreground-cancelled");
					} else {
						const reason = errorMessage(error);
						this.cooldowns.set(session, Date.now() + FAILURE_COOLDOWN_MS);
						if (event.reason === "overflow" && !this.retired) {
							try {
								pruneOldToolResults(session, { keepRecentToolResults: 4 });
							} catch {
								// Proceed directly to deterministic checkpoint if pruning fails.
							}
							const snap = captureCompaction(session, { keepRecentTokens: 0 });
							if (snap) {
								const fallback = buildDeterministicFallbackCompaction(session, snap, reason);
								const gain = compactionGain(snap, fallback, "urgent");
								if (gain.after < gain.before) {
									await this.preserveMemoryBestEffort(snap, event.signal, "overflow");
									log.logWarn(
										"agent.compaction.deterministic_fallback",
										"Applied deterministic fallback compaction",
										{
											channelId: this.options.conversation.channelId,
											reason,
											fields: { before: gain.before, after: gain.after, mode: "sdk-overflow" },
										},
									);
									this.notifyDeterministicFallback(reason);
									return { compaction: fallback };
								}
							}
						}
						this.failure(error);
					}
					// SDK emit swallows exceptions; explicit cancellation forbids default inference.
					session.abortCompaction();
					return { cancel: true };
				} finally {
					if (urgent) this.urgentActive = false;
				}
			});
		};
	}

	private failure(error: unknown): void {
		const state = this.options.getRunState();
		state.lastCompactionError = errorMessage(error);
		log.logWarn("agent.compaction.failed", "Compaction failed", {
			channelId: this.options.conversation.channelId,
			reason: errorMessage(error),
		});
		if (!this.options.isTaskSession) {
			const detail = summarizeCompactionError(error);
			const suffix = detail ? `（${detail}）` : "";
			state.ctx?.emit({
				type: "commentary",
				level: "notice",
				text: `⚠️ 上下文压缩未完成${suffix}，原会话已保留。可用 \`/compact\` 重试，或用 \`/new\` 开新会话。`,
			});
		}
	}
	private wait(candidate: Candidate): Promise<void> {
		this.record("waiting", candidate);
		if (!this.options.isTaskSession) {
			const state = this.options.getRunState();
			state.ctx?.emit({
				type: "commentary",
				level: "notice",
				text: "⏳ 正在整理上下文，可用 `/stop` 停止当前回合，或用 `/new` 开新会话。",
			});
		}
		return candidate.promise;
	}
	private record(state: string, candidate: Candidate, fields: Record<string, unknown> = {}): void {
		log.logInfoEvent(`agent.compaction.${state}`, "Background compaction state changed", {
			channelId: this.options.conversation.channelId,
			fields: {
				operationId: candidate.id,
				sessionId: candidate.snapshot.sessionId,
				state,
				durationMs: Date.now() - candidate.startedAt,
				...fields,
			},
		});
	}
}
