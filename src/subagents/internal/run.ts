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
	clearInternalSteerHandle,
	internalSessionPathOf,
	persistInternalSystemPrompt,
	registerInternalSteerHandle,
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
		releaseWorkspaceLease(leaseKey, runContext.runId);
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
	} catch (error) {
		releaseWorkspaceLease(leaseKey, runContext.runId);
		throw error;
	}
	runManager.registerCancelHandle(runContext.runId, () => {
		state.externallyCancelled = true;
		retryBackoff.abort();
		handle.worker?.abort();
	});

	const emitUpdate = createUpdateEmitter({ config, runContext, state, onUpdate });
	let initialMessages: AgentMessage[] | undefined = input.seedMessages ? [...input.seedMessages] : undefined;
	let overrideSystemPrompt: string | undefined;
	let overrideTools: AgentTool<any>[] | undefined;
	let prebuiltPromptText: string | undefined;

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
				includeReportParent: false,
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
				if (plan.mode === "scoped" && !runContext.taskId && !options.createWorker) {
					overrideTools = prepareScopedRoleTools({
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
						includeReportParent: true,
						runManager,
					});
				}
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
	} catch (error) {
		await failSetup(error, handle, state, runManager, runContext);
	}
	const worker = handle.worker!;
	const unsubscribe = handle.unsubscribe!;
	const wallClockTimer = handle.wallClockTimer!;

	await persistInternalSystemPrompt(runContext.artifactDir, handle.effectiveSystemPrompt ?? config.systemPrompt);
	const sessionPersistence = attachInternalSessionPersistence({
		artifactDir: runContext.artifactDir,
		workingDirectory: runContext.workingDirectory,
		worker,
		seedMessages: initialMessages,
	});
	if (worker.steer) {
		registerInternalSteerHandle(runManager, runContext.runId, (guidance) => {
			worker.steer?.({
				role: "user",
				content: [{ type: "text", text: guidance }],
				timestamp: Date.now(),
			});
		});
	}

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
		detachSession: () => {
			clearInternalSteerHandle(runManager, runContext.runId);
			sessionPersistence.detach();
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
		return raceResult.value.toolResult;
	}

	// Grace window elapsed (or the turn was stopped): hand back a placeholder now and let the run
	// keep going in the background. It settles and, this time, announces itself with a completion
	// wake — the same "runtime guarantees completion" contract background jobs already keep.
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
	detachSession: () => void;
}

/**
 * Runs the worker to completion, including the D6 convergence turn, and returns the
 * tool result plus the data `runs.ts` needs to settle.
 */
async function runToCompletion(ctx: RunToCompletionContext) {
	const { options, config, runContext, params, state, retryBackoff, emitUpdate, worker } = ctx;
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
			await worker.prompt(promptText);
			await worker.waitForIdle();
			await recoverFromProviderErrors({ worker, options, config, state, retryBackoff, emitUpdate });
		}

		// a self-inflicted budget abort gets one tool-free turn to converge on a
		// conclusion instead of discarding the work outright. An explicit cancel skips
		// this — the model asked this run to stop now, not to wrap up.
		if (state.budgetExceeded && !state.externallyCancelled) {
			clearTimeout(ctx.wallClockTimer);
			emitUpdate(formatStatus(config.name, "converging on budget exhaustion"));
			const preConvergenceMessageCount = worker.state.messages.length;
			worker.state.tools = [];
			let convergenceTimedOut = false;
			const convergenceTimer = setTimeout(() => {
				convergenceTimedOut = true;
				worker.abort();
			}, options.convergenceWallClockMs ?? CONVERGENCE_WALL_CLOCK_MS);
			try {
				await worker.prompt(CONVERGENCE_PROMPT);
				await worker.waitForIdle();
			} catch {
				// Best effort: fall through to whatever worker.state.messages holds.
			} finally {
				clearTimeout(convergenceTimer);
			}
			if (convergenceTimedOut) {
				// Drop the aborted, possibly partial convergence turn and fall back to the
				// messages collected before the convergence prompt.
				worker.state.messages = worker.state.messages.slice(0, preConvergenceMessageCount);
			}
		}
	} finally {
		ctx.detachSession();
		ctx.unsubscribe();
		clearTimeout(ctx.wallClockTimer);
		releaseSessionResources(runContext.runId);
	}
	return buildInternalOutcome({
		worker,
		config,
		runContext,
		state,
		mutatesNote: ctx.mutatesNote,
		workspaceBaseline: ctx.workspaceBaseline,
		emitUpdate,
	});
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
	clearInternalSteerHandle(runManager, runContext.runId);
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
