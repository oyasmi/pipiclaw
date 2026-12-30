/** Bounded, side-effect-free summary inference shared by foreground recovery and background preparation. */
import { randomUUIDv7 } from "node:crypto";
import type { AgentMessage, StreamFn } from "@earendil-works/pi-agent-core";
import { type Api, contentText, type Model, normalizeContext } from "@earendil-works/pi-ai";
import {
	type AgentSession,
	buildSessionProjection,
	compact,
	convertToLlm,
	type ModelRuntime,
	type SessionBeforeCompactEvent,
} from "@earendil-works/pi-coding-agent";
import type { DeskConversation } from "../../desk/types.js";
import * as log from "../../log.js";
import { formatModelReference } from "../../models/reference.js";
import { createModelRequests } from "../../models/requests.js";
import { estimateTokens } from "../../shared/format.js";
import { errorMessage } from "../../shared/text-utils.js";
import { isRecord } from "../../shared/type-guards.js";
import { OperationTimeoutError, withAbortSignal } from "../../shared/with-timeout.js";
import type { UsageLedger } from "../../usage/ledger.js";
import { addUsage, createEmptyUsageTotals } from "../../usage/totals.js";
import { reduceSummaryPayloads, splitSummaryInput } from "./compaction-input.js";
import { estimateContext } from "./compaction-snapshot.js";

const CACHE_WARM_APIS = new Set([
	"anthropic-messages",
	"openai-responses",
	"openai-codex-responses",
	"openai-completions",
	"google-generative-ai",
	"google-vertex",
]);

export const COMPACTION_TIMEOUT_MS = 180_000;
export const COMPACTION_IDLE_TIMEOUT_MS = 20_000;
export const COMPACTION_TTFT_TIMEOUT_MS = 90_000;
export const COMPACTION_STREAM_IDLE_TIMEOUT_MS = 30_000;
const SUMMARY_RESERVE_TOKENS = 12_288;
const SUMMARY_MAX_OUTPUT_TOKENS = 12_288;
const SUMMARY_INSTRUCTIONS = `Write a concise working checkpoint, aiming for 1500-3000 tokens.
Preserve the current goal, user constraints and prohibitions, verified results versus assumptions,
unresolved errors, exact paths/identifiers and the next concrete actions. Supersede and drop outdated
or resolved progress from previous summaries so the checkpoint stays compact. Do not reproduce file
contents or routine tool output. Exception: when completing the active task requires exact small file
contents, JSON objects, field names/types, command flags or opaque values, quote those literals
verbatim. Do not rename keys, translate identifiers, or infer substitute values. Preserve corrections
and prohibitions. If an exact value is unavailable, mark it unknown and give its raw-history reference
rather than guessing. Older raw conversation remains available via session_search; retain useful search
identifiers. This checkpoint must let the next model continue the task without asking the user to repeat it.`;

export interface CompactionSummaryOptions {
	conversation: DeskConversation;
	getRuntime: () => ModelRuntime;
	preserveMemory: (event: SessionBeforeCompactEvent) => Promise<void>;
	resolveFallbackModel?: () => Promise<Model<Api> | null>;
	ledger: UsageLedger;
}

export interface CompactionGenerateOptions {
	skipPreserveMemory?: boolean;
}

export class CompactionSummary {
	constructor(private readonly options: CompactionSummaryOptions) {}

	async generate(
		session: AgentSession,
		event: SessionBeforeCompactEvent,
		operationId: string = randomUUIDv7(),
		genOptions?: CompactionGenerateOptions,
	) {
		const controller = new AbortController();
		const signal = AbortSignal.any([event.signal, controller.signal]);
		const startedAt = Date.now();
		let total = setTimeout(
			() => controller.abort(new OperationTimeoutError("compaction", COMPACTION_TIMEOUT_MS)),
			COMPACTION_TIMEOUT_MS,
		);
		total.unref?.();
		let idle: NodeJS.Timeout | undefined;
		let active = true;
		const armIdle = (ms: number, label = "compaction progress") => {
			if (!active) return;
			if (idle) clearTimeout(idle);
			idle = setTimeout(() => controller.abort(new OperationTimeoutError(label, ms)), ms);
			idle.unref?.();
		};
		const clearTimers = () => {
			clearTimeout(total);
			if (idle) clearTimeout(idle);
		};
		const resetForFallback = (budgetMs: number) => {
			clearTimers();
			total = setTimeout(() => controller.abort(new OperationTimeoutError("compaction", budgetMs)), budgetMs);
			total.unref?.();
		};
		armIdle(COMPACTION_IDLE_TIMEOUT_MS);

		const runWithModel = async (
			model: Model<Api>,
			runtime: ModelRuntime,
			attemptSignal: AbortSignal,
			armAttemptIdle: (ms: number, label?: string) => void,
		) => {
			await createModelRequests(runtime).ensureAuth(model, attemptSignal);
			attemptSignal.throwIfAborted();
			const reserveTokens = Math.min(SUMMARY_RESERVE_TOKENS, Math.floor(model.contextWindow / 4));
			const previousTokens = estimateTokens(event.preparation.previousSummary ?? "");
			if (model.contextWindow - previousTokens <= reserveTokens + 2048) {
				throw new Error("Previous checkpoint cannot fit this model. Select a larger /model or start /new.");
			}
			const combinedMessages = [...event.preparation.messagesToSummarize, ...event.preparation.turnPrefixMessages];
			const sessionFile = session.sessionManager.getSessionFile();
			const inputWindow = model.contextWindow - Math.max(previousTokens, reserveTokens);
			let chunks: ReturnType<typeof splitSummaryInput>;
			try {
				chunks = splitSummaryInput(
					reduceSummaryPayloads(combinedMessages, event.branchEntries, sessionFile, "normal"),
					inputWindow,
					reserveTokens,
				);
			} catch (error) {
				if (!/too many summary requests/i.test(errorMessage(error))) throw error;
				chunks = splitSummaryInput(
					reduceSummaryPayloads(combinedMessages, event.branchEntries, sessionFile, "aggressive"),
					inputWindow,
					reserveTokens,
				);
			}
			const stream: StreamFn = async (target, context, options) => {
				attemptSignal.throwIfAborted();
				armAttemptIdle(COMPACTION_TTFT_TIMEOUT_MS, "compaction first token");
				const maxTokens = Math.min(
					SUMMARY_MAX_OUTPUT_TOKENS,
					Math.floor(model.contextWindow / 4),
					target.maxTokens > 0 ? target.maxTokens : Number.POSITIVE_INFINITY,
					options?.maxTokens ?? Number.POSITIVE_INFINITY,
				);
				const response = await session.agent.streamFunction(target, context, {
					...options,
					maxTokens,
				});
				// The SDK awaits result(); consuming deltas here does not change the result promise.
				void (async () => {
					for await (const item of response) {
						if ((item.type === "text_delta" || item.type === "thinking_delta") && item.delta.trim())
							armAttemptIdle(COMPACTION_STREAM_IDLE_TIMEOUT_MS, "compaction progress");
					}
				})().catch(() => undefined);
				const completion = response.result();
				void completion
					.then(
						(message) =>
							this.options.ledger.record({
								channelId: this.options.conversation.channelId,
								desk: this.options.conversation.desk,
								kind: "sidecar",
								label: "compaction",
								correlationId: operationId,
								model: `${target.provider}/${target.id}`,
								usage: { ...message.usage, total: message.usage.totalTokens },
								cost: message.usage.cost,
							}),
						() => undefined,
					)
					.catch(() => undefined);
				return response;
			};
			// SDK treats custom summaries as opaque; restore our cumulative file metadata explicitly.
			const previous = [...event.branchEntries].reverse().find((entry) => entry.type === "compaction");
			if (previous?.type === "compaction" && isRecord(previous.details) && previous.details.pipiclawSummary === 1) {
				for (const [field, target] of [
					["readFiles", event.preparation.fileOps.read],
					["modifiedFiles", event.preparation.fileOps.edited],
				] as const) {
					const files = previous.details[field];
					if (Array.isArray(files)) for (const file of files) if (typeof file === "string") target.add(file);
				}
			}
			const emptyFileOps = { read: new Set<string>(), written: new Set<string>(), edited: new Set<string>() };
			const readFiles = [...event.preparation.fileOps.read].filter(
				(file) => !event.preparation.fileOps.edited.has(file) && !event.preparation.fileOps.written.has(file),
			);
			const modifiedFiles = [
				...new Set([...event.preparation.fileOps.edited, ...event.preparation.fileOps.written]),
			].sort();
			readFiles.sort();

			// Cache-warm fast path: reuse the live conversation prefix and system prompt so providers
			// with prompt caching serve the summary from cache instead of re-prefilling serialized text.
			const canCacheWarm =
				event.reason !== "overflow" &&
				!event.preparation.isSplitTurn &&
				event.preparation.turnPrefixMessages.length === 0 &&
				model.cost.cacheRead > 0 &&
				CACHE_WARM_APIS.has(model.api) &&
				event.preparation.messagesToSummarize.length > 0 &&
				estimateContext(event.preparation.messagesToSummarize) <= model.contextWindow - reserveTokens - 8192;
			if (canCacheWarm) {
				try {
					const projected = buildSessionProjection(event.branchEntries).entries;
					const cutIndex = projected.findIndex(
						(entry) => entry.sourceEntry.id === event.preparation.firstKeptEntryId,
					);
					if (cutIndex > 0) {
						const prefixMessages: AgentMessage[] = projected
							.slice(0, cutIndex)
							.flatMap((entry) => entry.messages);
						const promptInstruction = `${SUMMARY_INSTRUCTIONS}${event.customInstructions ? `\n\nAdditional focus: ${event.customInstructions}` : ""}\n\nProduce the checkpoint summary now. Do not call any tools and do not continue the conversation.`;
						const context = normalizeContext({
							systemPrompt: session.agent.state.systemPrompt,
							tools: session.agent.state.tools.slice(),
							messages: [
								...convertToLlm(prefixMessages),
								{
									role: "user" as const,
									content: [{ type: "text" as const, text: promptInstruction }],
									timestamp: Date.now(),
								},
							],
						});
						const maxTokens = Math.min(
							SUMMARY_MAX_OUTPUT_TOKENS,
							Math.floor(model.contextWindow / 4),
							model.maxTokens > 0 ? model.maxTokens : Number.POSITIVE_INFINITY,
						);
						const response = await (
							await stream(model, context, {
								signal: attemptSignal,
								maxTokens,
								cacheRetention: "short",
								toolChoice: "none",
								sessionId: session.sessionManager.getSessionId(),
							})
						).result();
						attemptSignal.throwIfAborted();
						if (
							response.stopReason !== "error" &&
							response.stopReason !== "length" &&
							response.stopReason !== "aborted" &&
							!response.content.some((part) => part.type === "toolCall")
						) {
							let text = contentText(response.content).trim();
							if (text) {
								const fileSections: string[] = [];
								if (readFiles.length > 0)
									fileSections.push(`<read-files>\n${readFiles.join("\n")}\n</read-files>`);
								if (modifiedFiles.length > 0)
									fileSections.push(`<modified-files>\n${modifiedFiles.join("\n")}\n</modified-files>`);
								if (fileSections.length > 0) text = `${text}\n\n${fileSections.join("\n\n")}`;
								log.logInfoEvent("agent.compaction.summary_ready", "Compaction summary ready", {
									channelId: this.options.conversation.channelId,
									fields: {
										operationId,
										durationMs: Date.now() - startedAt,
										model: `${model.provider}/${model.id}`,
										mode: "cache-warm",
									},
								});
								return {
									summary: text,
									firstKeptEntryId: event.preparation.firstKeptEntryId,
									tokensBefore: event.preparation.tokensBefore,
									usage: response.usage,
									details: { readFiles, modifiedFiles, pipiclawSummary: 1, cacheWarm: true },
								};
							}
						}
						log.logInfoEvent(
							"agent.compaction.cache_warm_fallback",
							"Cache-warm compaction fell back to serialized summary",
							{
								channelId: this.options.conversation.channelId,
								fields: { operationId, stopReason: response.stopReason },
							},
						);
					}
				} catch (error) {
					if (attemptSignal.aborted) throw error;
					log.logInfoEvent(
						"agent.compaction.cache_warm_fallback",
						"Cache-warm compaction fell back to serialized summary",
						{
							channelId: this.options.conversation.channelId,
							fields: { operationId, reason: errorMessage(error) },
						},
					);
				}
			}

			let summary: Awaited<ReturnType<typeof compact>> | undefined;
			const totals = createEmptyUsageTotals();
			for (let index = 0; index < chunks.length; index++) {
				const isFinalChunk = index === chunks.length - 1;
				summary = await compact(
					{
						...event.preparation,
						messagesToSummarize: chunks[index]!,
						previousSummary: summary?.summary ?? event.preparation.previousSummary,
						turnPrefixMessages: [],
						isSplitTurn: false,
						// Attach cumulative file lists only once on the final chunk to avoid repeating them across parts.
						fileOps: isFinalChunk ? event.preparation.fileOps : emptyFileOps,
						settings: { ...event.preparation.settings, reserveTokens },
					},
					model,
					undefined,
					undefined,
					`${SUMMARY_INSTRUCTIONS}\nTranscript part ${index + 1}/${chunks.length}; incorporate this part into the checkpoint, retaining earlier constraints and recovery references.\n${event.customInstructions ?? ""}`,
					attemptSignal,
					"off",
					stream,
					undefined,
					{ ...session.settingsManager.getRetrySettings(), maxRetries: 1 },
				);
				attemptSignal.throwIfAborted();
				if (summary.usage) addUsage(totals, summary.usage);
			}
			if (!summary) throw new Error("No summary generated. Retry /compact or use /new.");
			if (!summary.summary.trim()) throw new Error("Empty compaction summary. Retry /compact or use /new.");
			log.logInfoEvent("agent.compaction.summary_ready", "Compaction summary ready", {
				channelId: this.options.conversation.channelId,
				fields: {
					operationId,
					durationMs: Date.now() - startedAt,
					model: `${model.provider}/${model.id}`,
					parts: chunks.length,
				},
			});
			return {
				...summary,
				usage: { ...totals, totalTokens: totals.total },
				details: { ...(isRecord(summary.details) ? summary.details : {}), pipiclawSummary: 1 },
			};
		};

		try {
			const result = await withAbortSignal(signal, async () => {
				if (!genOptions?.skipPreserveMemory) {
					await this.options.preserveMemory({ ...event, signal });
					signal.throwIfAborted();
				}
				const runtime = this.options.getRuntime();
				const selected = session.model;
				if (!selected) throw new Error("No model selected. Use /model to select a model.");
				const model =
					runtime.getPhysicalModel(selected.provider, selected.id) ??
					(
						await runtime.resolveModel(selected, convertToLlm(session.messages), {
							reason: "direct",
							thinkingLevel: "off",
							signal,
						})
					).model;
				try {
					return await runWithModel(model, runtime, signal, armIdle);
				} catch (primaryError) {
					if (event.signal.aborted || !this.options.resolveFallbackModel) throw primaryError;
					const candidate = await this.options.resolveFallbackModel().catch(() => null);
					if (!candidate || formatModelReference(candidate) === formatModelReference(model)) {
						throw primaryError;
					}
					log.logInfoEvent("agent.compaction.fallback", "Compaction switching to fallback model", {
						channelId: this.options.conversation.channelId,
						fields: {
							operationId,
							from: formatModelReference(model),
							to: formatModelReference(candidate),
							reason: errorMessage(primaryError),
						},
					});
					const fallbackController = new AbortController();
					const fallbackSignal = AbortSignal.any([event.signal, fallbackController.signal]);
					const fallbackBudget = Math.max(60_000, COMPACTION_TIMEOUT_MS - (Date.now() - startedAt));
					let fallbackIdle: NodeJS.Timeout | undefined;
					const fallbackTotal = setTimeout(
						() => fallbackController.abort(new OperationTimeoutError("compaction", fallbackBudget)),
						fallbackBudget,
					);
					fallbackTotal.unref?.();
					const armFallbackIdle = (ms: number, label = "compaction progress") => {
						if (!active) return;
						if (fallbackIdle) clearTimeout(fallbackIdle);
						fallbackIdle = setTimeout(() => fallbackController.abort(new OperationTimeoutError(label, ms)), ms);
						fallbackIdle.unref?.();
					};
					resetForFallback(fallbackBudget + 1000);
					armFallbackIdle(COMPACTION_IDLE_TIMEOUT_MS);
					try {
						return await withAbortSignal(fallbackSignal, () =>
							runWithModel(candidate, runtime, fallbackSignal, armFallbackIdle),
						);
					} finally {
						clearTimeout(fallbackTotal);
						if (fallbackIdle) clearTimeout(fallbackIdle);
					}
				}
			});
			return result;
		} catch (error) {
			controller.abort(error);
			throw error;
		} finally {
			active = false;
			clearTimers();
		}
	}
}
