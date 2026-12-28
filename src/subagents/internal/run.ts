/**
 * The `runtime: internal` half of delegation dispatch: register the durable run
 * record, start the worker, drive it to completion (with the D6 convergence turn), settle it, and
 * return either its real result or — once the sync grace window elapses — a "[Dispatched]"
 * placeholder while the run keeps going in the background.
 *
 * Orchestration only: the worker, provider retry and outcome assembly live in their own files. The
 * lease release on every pre-registration failure, the cancel handle installed before any setup I/O,
 * and the grace/detach split all stay here, in this order.
 */
import type { AgentMessage, AgentTool } from "@earendil-works/pi-agent-core";
import { type Api, cleanupSessionResources, type Model } from "@earendil-works/pi-ai";
import * as log from "../../log.js";
import { formatModelReference } from "../../models/reference.js";
import { errorMessage } from "../../shared/text-utils.js";
import { sleepUnref } from "../../shared/with-timeout.js";
import { graceDeadlineFor, joinTurnDelegationBatch, resolveSyncGraceMs, watchAbort } from "../grace.js";
import { buildDispatchedText, createDetails, formatStatus } from "../result.js";
import type { SubAgentRunManager } from "../runs.js";
import { buildSubAgentTask, resolveContextualBlocks } from "../task-envelope.js";
import type {
	DelegationParams,
	DelegationResult,
	ResolvedInternalSubAgentConfig,
	SubAgentRunContext,
	SubAgentToolOptions,
	SubAgentWorker,
} from "../types.js";
import { releaseWorkspaceLease } from "../workspace-lease.js";
import type { WorkspaceBaseline } from "../workspace-summary.js";
import { prepareForkedWorkerPlan } from "./fork.js";
import { buildInternalOutcome, fatalSettleInput } from "./outcome.js";
import { recoverFromProviderErrors } from "./provider-retry.js";
import {
	attachInternalSessionPersistence,
	internalSessionPathOf,
	persistInternalPrompt,
	persistInternalSystemPrompt,
} from "./session.js";
import { createInternalRunState, createUpdateEmitter, type InternalRunState } from "./state.js";
import { DirectoryExecutor, prepareScopedRoleTools, startWorker, type WorkerHandle } from "./worker.js";

/**
 * when a turn/tool/wall-time budget is hit, the sub-agent gets one more,
 * tool-free turn to summarize what it already found instead of having its work discarded.
 * This is a hard stop on that convergence turn itself, independent of maxWallTimeSec.
 */
const CONVERGENCE_WALL_CLOCK_MS = 60_000;

const CONVERGENCE_PROMPT =
	"Your turn/tool-call/wall-time budget for this task is exhausted. Based only on the work you have already completed, respond now with your conclusions: confirmed facts, what remains unfinished, and suggested next steps. Do not call any more tools.";

export interface InternalRunInput {
	options: SubAgentToolOptions;
	currentModel: Model<Api>;
	config: ResolvedInternalSubAgentConfig;
	runLabel: string;
	mutatesNote: string;
	runContext: SubAgentRunContext;
	leaseKey: string | undefined;
	/** Invoked immediately after `runManager.register()` succeeds to hand off workspace-lease ownership. */
	onRegistered?: () => void;
	params: DelegationParams;
	signal: AbortSignal | undefined;
	onUpdate?: (update: DelegationResult) => void;
	runManager: SubAgentRunManager;
	workspaceBaseline: WorkspaceBaseline | undefined;
	/** Seeded message history for cold `follow_up` resumption. */
	seedMessages?: AgentMessage[];
	/** Prior run id when created by cold `follow_up`. */
	resumedFrom?: string;
	/** True on `follow_up` so initial delegation boilerplate is never re-injected. */
	skipInitialEnvelope?: boolean;
	/** When true, return `[Dispatched]` immediately (used by async `follow_up`). */
	alwaysAsync?: boolean;
}

export async function dispatchInternalRun(input: InternalRunInput): Promise<DelegationResult> {
	const { options, config, runLabel, runContext, leaseKey, params, signal, onUpdate, runManager } = input;
	let mutatesNote = input.mutatesNote;
	const scopedExecutor = new DirectoryExecutor(options.executor, runContext.workingDirectory);
	try {
		await options.modelRequests.ensureAuth(config.model, signal);
	} catch (error) {
		if (!input.onRegistered) releaseWorkspaceLease(leaseKey, runContext.runId);
		throw error;
	}
	const state = createInternalRunState(config.model);
	/** Wakes a retry backoff early when the run is cancelled or out of wall time. */
	const retryBackoff = new AbortController();
	const handle: WorkerHandle = {};
	const sessionPath = internalSessionPathOf(runContext.artifactDir);

	try {
		await runManager.register({
			runId: runContext.runId,
			channelId: options.runtimeContext.channelId,
			runtime: "internal",
			agent: config.name,
			label: runLabel,
			source: config.source,
			tools: [...config.tools],
			model: formatModelReference(config.model),
			purpose: runContext.purpose,
			taskId: runContext.taskId,
			taskDigest: runContext.taskDigest,
			item: runContext.item,
			workingDirectory: runContext.workingDirectory,
			artifactDir: runContext.artifactDir,
			deskDir: options.deskDir,
			leaseKey,
			mutates: config.mutates,
			workspaceBaseline: input.workspaceBaseline,
			resumable: true,
			...(input.resumedFrom ? { resumedFrom: input.resumedFrom } : {}),
			internalSessionPath: sessionPath,
		});
		input.onRegistered?.();
	} catch (error) {
		if (!input.onRegistered) releaseWorkspaceLease(leaseKey, runContext.runId);
		throw error;
	}
	runManager.registerCancelHandle(runContext.runId, () => {
		state.externallyCancelled = true;
		runManager.markInternalClosing(runContext.runId);
		retryBackoff.abort();
		handle.worker?.abort();
	});

	const emitUpdate = createUpdateEmitter({ config, runContext, state, onUpdate });
	let initialMessages: AgentMessage[] | undefined = input.seedMessages ? [...input.seedMessages] : undefined;
	let overrideSystemPrompt: string | undefined;
	let overrideTools: AgentTool<any>[] | undefined;
	let prebuiltPromptText: string | undefined;
	let sessionPersistence: ReturnType<typeof attachInternalSessionPersistence> | undefined;
	let loopActive = true;

	try {
		if (params.fork && !input.seedMessages) {
			const snapshot = options.captureParentForkSnapshot?.();
			const scopedRoleTools = prepareScopedRoleTools({
				options,
				config,
				runContext,
				scopedExecutor,
				traceFields: () => ({
					desk: options.runtimeContext.desk,
					channelId: options.runtimeContext.channelId,
					runId: runContext.runId,
					taskId: runContext.taskId,
				}),
				includeReportParent: !runContext.taskId && !options.createWorker,
				runManager,
			});
			const contextualBlocks = await resolveContextualBlocks(config, options);
			const basePrompt = buildSubAgentTask(
				params.task,
				config,
				options.runtimeContext,
				contextualBlocks,
				runContext,
			);
			const plan = prepareForkedWorkerPlan({
				snapshot,
				config,
				runContext,
				scopedRoleTools,
				taskPrompt: basePrompt,
			});
			if (plan.mode === "degraded") {
				mutatesNote = `${mutatesNote}${plan.note}\n\n`;
			} else {
				overrideSystemPrompt = plan.systemPrompt;
				overrideTools = plan.tools;
				initialMessages = plan.messages;
				prebuiltPromptText = plan.promptText;
			}
		}

		startWorker({
			handle,
			options,
			config,
			runContext,
			scopedExecutor,
			state,
			retryBackoff,
			runManager,
			emitUpdate,
			overrideSystemPrompt,
			overrideTools,
			initialMessages,
		});

		await persistInternalSystemPrompt(runContext.artifactDir, handle.effectiveSystemPrompt ?? config.systemPrompt);
		sessionPersistence = attachInternalSessionPersistence({
			artifactDir: runContext.artifactDir,
			workingDirectory: runContext.workingDirectory,
			worker: handle.worker!,
			seedMessages: initialMessages,
		});
		if (handle.worker?.steer) {
			runManager.registerInternalLifecycle(
				runContext.runId,
				(message) => {
					handle.worker?.steer?.(message);
				},
				() => loopActive && !state.externallyCancelled && !state.budgetExceeded,
			);
		}
	} catch (error) {
		sessionPersistence?.detach();
		await failSetup(error, handle, state, runManager, runContext);
	}
	const worker = handle.worker!;
	const unsubscribe = handle.unsubscribe!;
	const wallClockTimer = handle.wallClockTimer!;

	const batch = joinTurnDelegationBatch(signal);
	const now = Date.now();
	const deadline = Math.min(
		graceDeadlineFor(signal, resolveSyncGraceMs(options.syncGraceMs), now),
		now + config.maxWallTimeSec * 1000,
	);
	const outcomePromise = runToCompletion({
		options,
		config,
		runContext,
		runManager,
		params,
		state,
		retryBackoff,
		emitUpdate,
		worker,
		unsubscribe,
		wallClockTimer,
		mutatesNote,
		workspaceBaseline: input.workspaceBaseline,
		prebuiltPromptText,
		skipInitialEnvelope: input.skipInitialEnvelope,
		setLoopActive: (active) => {
			loopActive = active;
		},
		detachSession: () => {
			sessionPersistence?.detach();
		},
	}).then(
		(value) => ({ ok: true as const, value }),
		(error: unknown) => ({
			ok: false as const,
			error: error instanceof Error ? error : new Error(String(error)),
		}),
	);

	const abortWatch = watchAbort(signal);
	const skipGrace = Boolean(
		runContext.taskId || input.alwaysAsync || (options.syncGraceMs === undefined && batch.isParallel()),
	);
	const raceResult = skipGrace
		? ("timed-out" as const)
		: await Promise.race([
				outcomePromise,
				sleepUnref(Math.max(0, deadline - now)).then(() => "timed-out" as const),
				abortWatch.aborted,
				...(options.syncGraceMs === undefined ? [batch.onParallel.then(() => "timed-out" as const)] : []),
			]);
	abortWatch.dispose();
	batch.dispose();

	if (raceResult !== "timed-out" && raceResult !== "aborted") {
		runManager.clearCancelHandle(runContext.runId);
		if (!raceResult.ok) {
			await runManager.settle(runContext.runId, fatalSettleInput(state, raceResult.error), { announce: false });
			throw raceResult.error;
		}
		await runManager.settle(runContext.runId, raceResult.value.settleInput, { announce: false });
		const progressNote = runManager.get(runContext.runId)?.latestProgressNote;
		if (progressNote) {
			const firstBlock = raceResult.value.toolResult.content[0];
			if (firstBlock?.type === "text" && !firstBlock.text.includes(progressNote.summary)) {
				firstBlock.text = `${firstBlock.text}\n\n[Latest mid-run progress note #${progressNote.seq}: ${progressNote.summary}]`;
			}
		}
		return raceResult.value.toolResult;
	}

	// Grace window elapsed (or the turn was stopped): hand back a placeholder now and let the run
	// keep going in the background. It settles and announces itself with a completion wake.
	state.detached = true;
	void outcomePromise.then(async (outcome) => {
		runManager.clearCancelHandle(runContext.runId);
		const settleInput = outcome.ok ? outcome.value.settleInput : fatalSettleInput(state, outcome.error);
		await runManager.settle(runContext.runId, settleInput, { announce: true }).catch((error) => {
			log.logWarn("subagent.settle.failed", "Detached run settlement failed", {
				reason: errorMessage(error),
				fields: { runId: runContext.runId },
			});
		});
	});

	return {
		content: [
			{
				type: "text",
				text:
					mutatesNote +
					buildDispatchedText(
						runContext.runId,
						config.name,
						"internal, async",
						runContext.workingDirectory,
						runContext.managedWorktree,
					),
			},
		],
		details: createDetails({
			config,
			runContext,
			usage: state.usage,
			turns: state.assistantTurns,
			toolCalls: state.toolCalls,
			durationMs: Date.now() - state.startedAt,
			dispatched: true,
		}),
	};
}

interface RunToCompletionContext {
	options: SubAgentToolOptions;
	config: ResolvedInternalSubAgentConfig;
	runContext: SubAgentRunContext;
	runManager: SubAgentRunManager;
	params: DelegationParams;
	state: InternalRunState;
	retryBackoff: AbortController;
	emitUpdate: (text: string) => void;
	worker: SubAgentWorker;
	unsubscribe: () => void;
	wallClockTimer: ReturnType<typeof setTimeout>;
	mutatesNote: string;
	workspaceBaseline: WorkspaceBaseline | undefined;
	prebuiltPromptText?: string;
	skipInitialEnvelope?: boolean;
	setLoopActive: (active: boolean) => void;
	detachSession: () => void;
}

/**
 * Runs the worker to completion, including the convergence turn, atomically closes live steer
 * input inside `runManager`, and returns the tool result plus the data `runs.ts` needs to settle.
 */
async function runToCompletion(ctx: RunToCompletionContext) {
	const { options, config, runContext, runManager, params, state, retryBackoff, emitUpdate, worker } = ctx;
	let unappliedSteerCount = 0;
	let promptPersist: Promise<void> | undefined;
	try {
		if (state.externallyCancelled) {
			state.failureReason = state.failureReason || "Cancelled by request.";
		} else {
			let promptText: string;
			if (ctx.prebuiltPromptText !== undefined) {
				promptText = ctx.prebuiltPromptText;
			} else if (ctx.skipInitialEnvelope) {
				promptText = params.task;
			} else {
				const contextualBlocks = await resolveContextualBlocks(config, options);
				promptText = buildSubAgentTask(params.task, config, options.runtimeContext, contextualBlocks, runContext);
			}
			// Persist asynchronously so disk I/O never delays `worker.prompt()` or eats the sync grace window;
			// awaited in `finally` so `prompt.txt` is durable before settlement.
			promptPersist = persistInternalPrompt(runContext.artifactDir, promptText);
			await worker.prompt(promptText);
			await worker.waitForIdle();
			await recoverFromProviderErrors({ worker, options, config, state, retryBackoff, emitUpdate });

			// Close live steer admission atomically under the per-run lock. If a steer arrived
			// right as the last turn ended and the worker can consume it in-place, run `continue()`
			// instead of dropping it silently.
			while (true) {
				const closing = await runManager.beginInternalClosing(runContext.runId, {
					canContinue:
						!state.externallyCancelled && !state.budgetExceeded && typeof worker.continue === "function",
					workerMessages: worker.state.messages,
					hasQueuedOnWorker: () => worker.hasQueuedMessages?.() ?? false,
				});
				if (closing.closed) {
					unappliedSteerCount = closing.unappliedSteers.length;
					break;
				}
				await worker.continue!();
				await worker.waitForIdle();
				await recoverFromProviderErrors({ worker, options, config, state, retryBackoff, emitUpdate });
			}
		}

		if (state.budgetExceeded && !state.externallyCancelled) {
			runManager.markInternalClosing(runContext.runId);
			clearTimeout(ctx.wallClockTimer);
			emitUpdate(formatStatus(config.name, "converging on budget exhaustion"));
			const preConvergenceMessageCount = worker.state.messages.length;
			worker.state.tools = [];
			let convergenceTimedOut = false;
			const convergenceTimer = setTimeout(() => {
				convergenceTimedOut = true;
				worker.abort();
			}, options.convergenceWallClockMs ?? CONVERGENCE_WALL_CLOCK_MS);
			convergenceTimer.unref?.();
			try {
				await worker.prompt(CONVERGENCE_PROMPT);
				await worker.waitForIdle();
			} catch {
				// Best effort: fall through to whatever worker.state.messages holds.
			} finally {
				clearTimeout(convergenceTimer);
			}
			if (convergenceTimedOut) {
				worker.state.messages = worker.state.messages.slice(0, preConvergenceMessageCount);
			}
		}
	} finally {
		await promptPersist;
		ctx.setLoopActive(false);
		runManager.markInternalClosing(runContext.runId);
		ctx.detachSession();
		ctx.unsubscribe();
		clearTimeout(ctx.wallClockTimer);
		releaseSessionResources(runContext.runId);
	}
	const built = await buildInternalOutcome({
		worker,
		config,
		runContext,
		state,
		mutatesNote: ctx.mutatesNote,
		workspaceBaseline: ctx.workspaceBaseline,
		emitUpdate,
	});
	if (unappliedSteerCount > 0 && !state.externallyCancelled && typeof worker.hasQueuedMessages === "function") {
		const note =
			"\n\n[Note: queued follow_up guidance arrived as this run was ending and was not applied before completion; call subagent_run op=follow_up to resume with it.]";
		built.settleInput.outputText = `${built.settleInput.outputText}${note}`;
	}
	return built;
}

/** Setup threw after the run was registered: undo what was armed, settle it failed, rethrow. */
async function failSetup(
	error: unknown,
	handle: WorkerHandle,
	state: InternalRunState,
	runManager: SubAgentRunManager,
	runContext: SubAgentRunContext,
): Promise<never> {
	handle.unsubscribe?.();
	if (handle.wallClockTimer) clearTimeout(handle.wallClockTimer);
	runManager.markInternalClosing(runContext.runId);
	runManager.clearCancelHandle(runContext.runId);
	try {
		handle.worker?.abort();
	} catch {
		// Preserve the setup error; settlement below is the lifecycle authority.
	}
	releaseSessionResources(runContext.runId);
	const setupError = error instanceof Error ? error : new Error(String(error));
	await runManager.settle(
		runContext.runId,
		{
			status: "failed",
			failureReason: setupError.message,
			usage: state.usage,
			usageKnown: true,
			costKnown: true,
			turns: state.assistantTurns,
			toolCalls: state.toolCalls,
			durationMs: Date.now() - state.startedAt,
			outputText: "",
		},
		{ announce: false },
	);
	throw setupError;
}

function releaseSessionResources(runId: string): void {
	try {
		cleanupSessionResources(runId);
	} catch (error) {
		log.logWarn("subagent.session.cleanup_failed", "Worker session cleanup failed", {
			reason: errorMessage(error),
			fields: { runId },
		});
	}
}
