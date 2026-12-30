import { Agent } from "@earendil-works/pi-agent-core";
import type { Api, Model } from "@earendil-works/pi-ai";
import { convertToLlm } from "@earendil-works/pi-coding-agent";
import { shouldFallback } from "../models/fallback.js";
import { formatModelReference } from "../models/reference.js";
import type { ModelRequests } from "../models/requests.js";
import { extractAssistantText } from "../shared/text-utils.js";
import { withAbortSignal } from "../shared/with-timeout.js";
import { getUsageLedger } from "../usage/ledger.js";

export interface SidecarTask<T> {
	name: string;
	model: Model<Api>;
	modelRequests: ModelRequests;
	/** Optional backup-model resolver used once when the primary model fails with a fallback-eligible error (B3). */
	resolveFallbackModel?: () => Promise<Model<Api> | null>;
	systemPrompt: string;
	prompt: string;
	parse: (text: string) => T;
	timeoutMs?: number;
	signal?: AbortSignal;
	/** Attributes this task's LLM spend to a channel in the usage ledger. */
	usageContext?: { channelId: string; desk?: string; correlationId?: string };
	/**
	 * Optional one-shot repair hint. When `parse` fails on the first attempt, the
	 * task is retried once with this text appended to the prompt, so a model that
	 * emitted malformed-but-recoverable output (e.g. a misspelled JSON key) gets a
	 * targeted correction nudge. Omit to keep parse failures fatal.
	 */
	repair?: (error: SidecarParseError) => string;
}

export interface SidecarResult<T> {
	output: T;
	rawText: string;
}

const SIDE_CAR_RETRY_DELAY_MS = 2_000;
const SIDE_CAR_MAX_ATTEMPTS = 2;

export class SidecarTimeoutError extends Error {
	readonly taskName: string;
	readonly timeoutMs: number;

	constructor(taskName: string, timeoutMs: number) {
		super(`Sidecar task "${taskName}" timed out after ${timeoutMs}ms`);
		this.name = "SidecarTimeoutError";
		this.taskName = taskName;
		this.timeoutMs = timeoutMs;
	}
}

export class SidecarParseError extends Error {
	readonly taskName: string;
	readonly rawText: string;

	constructor(taskName: string, rawText: string, cause: unknown) {
		super(`Sidecar task "${taskName}" returned invalid output`);
		this.name = "SidecarParseError";
		this.taskName = taskName;
		this.rawText = rawText;
		this.cause = cause;
	}
}

function createAbortError(taskName: string, reason: unknown): Error {
	return reason instanceof Error ? reason : new Error(`Sidecar task "${taskName}" aborted`);
}

function isExternalAbort(task: SidecarTask<unknown>): boolean {
	return task.signal?.aborted === true;
}

function delay(ms: number, task: SidecarTask<unknown>): Promise<void> {
	if (ms <= 0) {
		return Promise.resolve();
	}

	return new Promise<void>((resolve, reject) => {
		const signal = task.signal;
		const timer = setTimeout(() => {
			removeAbortListener();
			resolve();
		}, ms);

		const abort = () => {
			clearTimeout(timer);
			removeAbortListener();
			reject(createAbortError(task.name, signal?.reason));
		};

		const removeAbortListener = () => {
			signal?.removeEventListener("abort", abort);
		};

		if (!signal) {
			return;
		}
		if (signal.aborted) {
			abort();
			return;
		}

		signal.addEventListener("abort", abort, { once: true });
	});
}

interface MaybeUsage {
	input?: number;
	output?: number;
	cacheRead?: number;
	cacheWrite?: number;
	total?: number;
	cost?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; total?: number };
}

/** Attribute a completed sidecar task's LLM spend to the usage ledger. */
function recordSidecarUsage(task: SidecarTask<unknown>, message: { usage?: MaybeUsage }): void {
	const usage = message.usage;
	if (!usage || !usage.cost) return;
	getUsageLedger().record({
		channelId: task.usageContext?.channelId ?? "",
		desk: task.usageContext?.desk,
		kind: "sidecar",
		model: formatModelReference(task.model),
		label: task.name,
		correlationId: task.usageContext?.correlationId,
		usage: {
			input: usage.input ?? 0,
			output: usage.output ?? 0,
			cacheRead: usage.cacheRead ?? 0,
			cacheWrite: usage.cacheWrite ?? 0,
			total: usage.total ?? 0,
		},
		cost: {
			input: usage.cost.input ?? 0,
			output: usage.cost.output ?? 0,
			cacheRead: usage.cost.cacheRead ?? 0,
			cacheWrite: usage.cost.cacheWrite ?? 0,
			total: usage.cost.total ?? 0,
		},
	});
}

export async function runSidecarTask<T>(task: SidecarTask<T>): Promise<SidecarResult<T>> {
	const controller = new AbortController();
	const signal = task.signal ? AbortSignal.any([task.signal, controller.signal]) : controller.signal;
	const timeout =
		task.timeoutMs && task.timeoutMs > 0
			? setTimeout(() => controller.abort(new SidecarTimeoutError(task.name, task.timeoutMs!)), task.timeoutMs)
			: undefined;
	let worker: Agent | undefined;
	const abortWorker = () => {
		try {
			worker?.abort();
		} catch {
			/* cancellation still releases the caller */
		}
	};
	signal.addEventListener("abort", abortWorker, { once: true });
	try {
		return await withAbortSignal(signal, async () => {
			// Auth is part of the same deadline as inference. A late credential cannot start a request.
			await task.modelRequests.ensureAuth(task.model, signal);
			signal.throwIfAborted();
			worker = new Agent({
				initialState: { systemPrompt: task.systemPrompt, model: task.model, thinkingLevel: "off", tools: [] },
				convertToLlm,
				streamFn: (model, context, options) =>
					task.modelRequests.stream(model, context, { ...options, cacheRetention: "none", signal }),
			});
			await worker.prompt(task.prompt);
			await worker.waitForIdle();
			const lastMessage = worker.state.messages[worker.state.messages.length - 1];
			if (!lastMessage || lastMessage.role !== "assistant") {
				throw new Error(`Sidecar task "${task.name}" returned no assistant message`);
			}
			recordSidecarUsage(task, lastMessage);
			signal.throwIfAborted();
			if (lastMessage.stopReason === "error" || lastMessage.stopReason === "aborted") {
				throw new Error(lastMessage.errorMessage || `Sidecar task "${task.name}" failed`);
			}
			const rawText = extractAssistantText(lastMessage);
			try {
				return { output: task.parse(rawText), rawText };
			} catch (error) {
				throw new SidecarParseError(task.name, rawText, error);
			}
		});
	} finally {
		if (timeout) clearTimeout(timeout);
		signal.removeEventListener("abort", abortWorker);
	}
}

/** Appends a non-empty repair hint to the original prompt, or returns it unchanged. */
function withRepairSuffix(prompt: string, suffix: string): string {
	const trimmed = suffix.trim();
	return trimmed ? `${prompt}\n\n${trimmed}` : prompt;
}

export async function runRetriedSidecarTask<T>(task: SidecarTask<T>): Promise<SidecarResult<T>> {
	// Set when a one-shot repair hint has been applied; the next attempt runs with
	// this prompt instead of the original.
	let repairedPrompt: string | undefined;
	let activeModel = task.model;
	let fallbackAttempted = false;
	let attempt = 0;
	let deadline = task.timeoutMs && task.timeoutMs > 0 ? Date.now() + task.timeoutMs : undefined;

	for (;;) {
		attempt += 1;
		if (isExternalAbort(task)) {
			throw createAbortError(task.name, task.signal?.reason);
		}

		const remaining = deadline === undefined ? task.timeoutMs : deadline - Date.now();
		if (remaining !== undefined && remaining <= 0) throw new SidecarTimeoutError(task.name, task.timeoutMs!);
		const current: SidecarTask<T> = {
			...task,
			model: activeModel,
			prompt: repairedPrompt ?? task.prompt,
			timeoutMs: remaining,
		};

		try {
			return await runSidecarTask(current);
		} catch (error) {
			// A parse failure is recoverable exactly once when the caller supplies a
			// repair hint: retry with the nudge appended so a malformed-but-fixable
			// output (e.g. a misspelled JSON key) gets one targeted correction pass.
			if (
				error instanceof SidecarParseError &&
				attempt < SIDE_CAR_MAX_ATTEMPTS &&
				repairedPrompt === undefined &&
				typeof task.repair === "function"
			) {
				repairedPrompt = withRepairSuffix(task.prompt, task.repair(error));
				if (deadline !== undefined) {
					const minRepairMs = Math.min(task.timeoutMs ?? 30_000, 30_000);
					if (deadline - Date.now() < minRepairMs) deadline = Date.now() + minRepairMs;
				}
				await delay(
					Math.min(SIDE_CAR_RETRY_DELAY_MS, Math.max(0, (deadline ?? Number.POSITIVE_INFINITY) - Date.now())),
					task,
				);
				continue;
			}

			// When the primary model hits timeout/quota/auth/provider errors, switch once to the
			// configured backup model with a fresh timeout window.
			if (
				!fallbackAttempted &&
				typeof task.resolveFallbackModel === "function" &&
				!(error instanceof SidecarParseError) &&
				!isExternalAbort(task) &&
				(error instanceof SidecarTimeoutError ||
					shouldFallback(error instanceof Error ? error.message : String(error)))
			) {
				fallbackAttempted = true;
				const candidate = await task.resolveFallbackModel().catch(() => null);
				if (candidate && formatModelReference(candidate) !== formatModelReference(activeModel)) {
					activeModel = candidate;
					attempt = 0;
					deadline = task.timeoutMs && task.timeoutMs > 0 ? Date.now() + task.timeoutMs : undefined;
					continue;
				}
			}

			// Parse failures are otherwise fatal — a blind retry would reproduce the
			// same bad output. Transient failures get the standard retry budget.
			if (
				attempt >= SIDE_CAR_MAX_ATTEMPTS ||
				error instanceof SidecarParseError ||
				error instanceof SidecarTimeoutError ||
				isExternalAbort(task)
			) {
				throw error;
			}

			await delay(
				Math.min(SIDE_CAR_RETRY_DELAY_MS, Math.max(0, (deadline ?? Number.POSITIVE_INFINITY) - Date.now())),
				task,
			);
		}
	}
}
