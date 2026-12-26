/**
 * The worker of an internal run: its directory-pinned executor, its scoped tool set, creation of the
 * SDK agent, and the event subscription that counts turns and tool calls and enforces the budgets.
 */
import { Agent, type AgentEvent, type AgentMessage, type AgentTool } from "@earendil-works/pi-agent-core";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { clampThinkingLevel } from "@earendil-works/pi-ai/compat";
import { convertToLlm } from "@earendil-works/pi-coding-agent";
import type { ExecOptions, ExecResult, Executor, ManagedProcess, ManagedSpawnOptions } from "../../executor.js";
import * as log from "../../log.js";
import { getJournalDir } from "../../memory/journal.js";
import { getMemoryDir, getMemoryIndexPath } from "../../memory/store.js";
import { DEFAULT_SECURITY_CONFIG } from "../../security/config.js";
import type { SecurityConfig } from "../../security/types.js";
import { withExecutionTrace } from "../../tools/contract/execution-trace.js";
import { describeToolCall } from "../../tools/contract/presentation.js";
import { addUsage } from "../../usage/totals.js";
import { withSubAgentsDirWriteDeny } from "../discovery.js";
import { formatStatus } from "../result.js";
import type { SubAgentRunManager } from "../runs.js";
import {
	DEFAULT_THINKING_LEVEL,
	type ResolvedInternalSubAgentConfig,
	type SubAgentRunContext,
	type SubAgentToolOptions,
	type SubAgentWorker,
} from "../types.js";
import { createReportParentTool } from "./session.js";
import type { InternalRunState } from "./state.js";

/**
 * Pins every command a run issues to the run's working directory. It sets the child's real `cwd`
 * rather than prefixing `cd <dir> &&`: the prefix silently produced a *different* command than the
 * guard inspected, and a directory that cannot be entered surfaced as a shell error inside an
 * otherwise successful command line.
 */
export class DirectoryExecutor implements Executor {
	constructor(
		private readonly base: Executor,
		private readonly directory: string,
	) {}

	exec(command: string, options?: ExecOptions): Promise<ExecResult> {
		return this.base.exec(command, { ...options, cwd: this.directory });
	}

	spawnManaged(command: string, options: ManagedSpawnOptions): Promise<ManagedProcess> {
		return this.base.spawnManaged(command, { ...options, cwd: this.directory });
	}
}

export function isAssistantMessage(message: AgentMessage): message is AssistantMessage {
	return typeof message === "object" && message !== null && "role" in message && message.role === "assistant";
}

export function getLastAssistantMessage(messages: AgentMessage[]): AssistantMessage | null {
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i];
		if (isAssistantMessage(message)) {
			return message;
		}
	}
	return null;
}

/**
 * Sub-agents share the main agent's `write`/`edit` tools but only receive the runtime
 * context (task text), never the "the MEMORY.md index is generated, write memory only through
 * memory_save" rule the main agent gets in its system prompt (the memory tools themselves are
 * withheld from sub-agents). Denying these paths at the path-guard level closes that gap
 * structurally instead of relying on a sub-agent to infer an instruction it never received — a
 * stray write/edit here would race the shared memory serial queue (channel-maintenance-queue)
 * and silently corrupt durable memory.
 */
function withSubagentMemoryWriteDeny(
	securityConfig: SecurityConfig,
	deskDir: string,
	workspaceDir: string,
): SecurityConfig {
	const protectedPaths = [getMemoryDir(deskDir), getJournalDir(deskDir), getMemoryIndexPath(deskDir)];
	// The role directory gets the same structural denial: a sub-agent's write/edit
	// tools are exactly as capable of writing a self-authorizing `runtime: external` role file as
	// the main agent's are.
	return withSubAgentsDirWriteDeny(
		{
			...securityConfig,
			pathGuard: {
				...securityConfig.pathGuard,
				writeDeny: [...securityConfig.pathGuard.writeDeny, ...protectedPaths],
			},
		},
		workspaceDir,
	);
}

/**
 * Build a sub-agent's tool set through the injected `buildWorkerTools` (the registry's sub-agent
 * whitelist: files + web), with its own security context and per-invocation bash timeout.
 */
export function buildSubagentTools(
	executor: Executor,
	bashTimeoutSec: number,
	options: SubAgentToolOptions,
	runContext: SubAgentRunContext,
): AgentTool<any>[] {
	const securityConfig = withSubagentMemoryWriteDeny(
		options.securityConfig ?? DEFAULT_SECURITY_CONFIG,
		options.deskDir,
		options.workspaceDir,
	);
	const tools = options.buildWorkerTools({
		executor,
		fileStore: options.fileStore,
		securityConfig,
		securityContext: {
			agentWorkspaceDir: options.workspaceDir,
			cwd: runContext.workingDirectory,
			...(options.appHomeDir ? { appHomeDir: options.appHomeDir } : {}),
		},
		channelId: options.runtimeContext.channelId,
		deskDir: options.deskDir,
		workspaceDir: options.workspaceDir,
		webConfig: options.webConfig,
		bashDefaultTimeoutSeconds: bashTimeoutSec,
		leaseOwnerRunId: runContext.runId,
	});
	if (runContext.purpose !== "verify") return tools;
	return tools
		.filter((tool) => tool.name !== "write" && tool.name !== "edit")
		.map((tool) =>
			tool.name === "bash"
				? {
						...tool,
						description: `${tool.description} Verification mode (purpose=verify): run read-only checks and tests only; do NOT modify tracked workspace files.`,
					}
				: tool,
		);
}

export function filterToolsByName(allTools: AgentTool<any>[], names: string[]): AgentTool<any>[] {
	const allowed = new Set(names);
	return allTools.filter((tool) => allowed.has(tool.name));
}

/** Build trace-wrapped, role-filtered worker tools for an internal run. */
export function prepareScopedRoleTools(input: {
	options: SubAgentToolOptions;
	config: ResolvedInternalSubAgentConfig;
	runContext: SubAgentRunContext;
	scopedExecutor: Executor;
	traceFields: () => Record<string, unknown>;
	includeReportParent: boolean;
	runManager: SubAgentRunManager;
}): AgentTool<any>[] {
	const availableTools = (input.options.buildTools ?? buildSubagentTools)(
		input.scopedExecutor,
		input.config.bashTimeoutSec,
		input.options,
		input.runContext,
	).map((tool) => withExecutionTrace(tool, input.traceFields));
	const filtered = filterToolsByName(availableTools, input.config.tools);
	if (input.includeReportParent) {
		filtered.push(
			withExecutionTrace(
				createReportParentTool({ runManager: input.runManager, runId: input.runContext.runId }),
				input.traceFields,
			),
		);
	}
	return filtered;
}

/** What `startWorker` fills in as it goes, so a failure part-way still leaves the cleanup its handles. */
export interface WorkerHandle {
	worker?: SubAgentWorker;
	unsubscribe?: () => void;
	wallClockTimer?: ReturnType<typeof setTimeout>;
	effectiveSystemPrompt?: string;
}

/**
 * Build the scoped tool set, create the worker, arm the wall-clock budget and subscribe to its
 * events. Everything is recorded on `handle` immediately, before the next step can throw.
 */
export function startWorker(input: {
	handle: WorkerHandle;
	options: SubAgentToolOptions;
	config: ResolvedInternalSubAgentConfig;
	runContext: SubAgentRunContext;
	scopedExecutor: Executor;
	state: InternalRunState;
	retryBackoff: AbortController;
	runManager: SubAgentRunManager;
	emitUpdate: (text: string) => void;
	/** Optional overrides supplied by `fork: true` or cold `follow_up` resume. */
	overrideSystemPrompt?: string;
	overrideTools?: AgentTool<any>[];
	initialMessages?: AgentMessage[];
}): void {
	const { handle, options, config, runContext, scopedExecutor, state, retryBackoff, runManager, emitUpdate } = input;
	let request = 0;
	let requestStartedAt = 0;
	let firstOutput = false;
	const traceFields = () => ({
		desk: options.runtimeContext.desk,
		channelId: options.runtimeContext.channelId,
		runId: runContext.runId,
		taskId: runContext.taskId,
		generation: runContext.runId,
		request,
		batch: request,
	});
	const workerTools =
		input.overrideTools ??
		prepareScopedRoleTools({
			options,
			config,
			runContext,
			scopedExecutor,
			traceFields,
			includeReportParent: !runContext.taskId && !options.createWorker,
			runManager,
		});
	const effectiveSystemPrompt = input.overrideSystemPrompt ?? config.systemPrompt;
	handle.effectiveSystemPrompt = effectiveSystemPrompt;

	handle.worker =
		options.createWorker?.({
			subAgent: config,
			tools: workerTools,
		}) ??
		new Agent({
			sessionId: runContext.runId,
			initialState: {
				systemPrompt: effectiveSystemPrompt,
				model: config.model,
				thinkingLevel: clampThinkingLevel(config.model, config.thinkingLevel ?? DEFAULT_THINKING_LEVEL),
				tools: workerTools,
				...(input.initialMessages && input.initialMessages.length > 0 ? { messages: input.initialMessages } : {}),
			},
			convertToLlm,
			...(runContext.purpose === "verify"
				? {
						missingToolError: (toolCall) =>
							toolCall.name === "write" || toolCall.name === "edit"
								? `Tool "${toolCall.name}" is disabled in verification mode (purpose=verify); run read-only checks and report findings instead.`
								: undefined,
					}
				: {}),
			streamFn: (model, context, streamOptions) => {
				request++;
				requestStartedAt = Date.now();
				firstOutput = false;
				log.logEvent("debug", "agent.provider.started", "Provider request started", { fields: traceFields() });
				return options.modelRequests.stream(model, context, streamOptions);
			},
		});
	if (options.createWorker && input.initialMessages && input.initialMessages.length > 0) {
		handle.worker.state.messages = [...input.initialMessages];
	}

	handle.wallClockTimer = setTimeout(() => {
		state.failureReason = `Wall time budget exceeded (${config.maxWallTimeSec}s)`;
		state.budgetExceeded = true;
		runManager.markInternalClosing(runContext.runId);
		retryBackoff.abort();
		handle.worker?.abort();
	}, config.maxWallTimeSec * 1000);
	handle.wallClockTimer.unref?.();

	handle.unsubscribe = handle.worker.subscribe((event: AgentEvent) => {
		if (event.type === "message_start" || event.type === "message_end") {
			runManager.markInternalSteerApplied(runContext.runId, event.message);
		}
		if (!firstOutput && event.type === "message_update" && event.assistantMessageEvent.type.endsWith("_delta")) {
			firstOutput = true;
			log.logEvent("debug", "agent.provider.output", "Provider first output observed", {
				fields: { ...traceFields(), elapsedMs: Date.now() - requestStartedAt },
			});
		}
		if (event.type === "message_end" && isAssistantMessage(event.message)) {
			state.assistantTurns++;
			addUsage(state.usage, event.message.usage);
		}

		if (event.type === "tool_execution_start") {
			log.logEvent("debug", "agent.tool.preparing", "Tool preparation started", {
				fields: { ...traceFields(), toolCallId: event.toolCallId, tool: event.toolName },
			});
			state.toolCalls++;
			const label = describeToolCall(event.toolName, event.args);
			emitUpdate(formatStatus(config.name, label));
			// After detaching, the step goes out as a paced run notice instead, like an external
			// run's progress tail — otherwise an async internal run is silent until it settles.
			if (state.detached) runManager.noteProgress(runContext.runId, label);
			if (state.toolCalls > config.maxToolCalls) {
				state.failureReason = `Tool call budget exceeded (${config.maxToolCalls})`;
				state.budgetExceeded = true;
				runManager.markInternalClosing(runContext.runId);
				emitUpdate(formatStatus(config.name, "tool budget reached"));
				handle.worker?.abort();
			}
		}

		if (
			event.type === "turn_end" &&
			isAssistantMessage(event.message) &&
			event.toolResults.length > 0 &&
			state.assistantTurns >= config.maxTurns
		) {
			state.failureReason = `Turn budget exceeded (${config.maxTurns})`;
			state.budgetExceeded = true;
			runManager.markInternalClosing(runContext.runId);
			emitUpdate(formatStatus(config.name, "turn budget reached"));
			handle.worker?.abort();
		}
	});

	emitUpdate(formatStatus(config.name, "started"));
}
