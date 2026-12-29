import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ToolPickupReceipt } from "../channel/dispatch-port.js";
import type { PrivateInputPort } from "../channel/private-input.js";
import type { GroupMessenger, SendMedia, TriggerEndpointInfo } from "../channel/transport.js";
import type { PipiclawToolsConfig } from "../config/tools.js";
import type { Executor } from "../executor.js";
import type { FileStore } from "../file-store.js";
import type { DeskJobManager } from "../jobs/manager.js";
import type { McpManagerPort } from "../mcp/types.js";
import type { ModelRequests } from "../models/requests.js";
import type { SecurityConfig } from "../security/types.js";
import { withSubAgentsDirWriteDeny } from "../subagents/discovery.js";
import type { SubAgentRunManager } from "../subagents/runs.js";
import type { ParentForkSnapshot, SubAgentDiscoveryResult, WorkerToolRequest } from "../subagents/types.js";
import type { TaskControl, TaskSessionContext } from "../tasks/control.js";
import { withToolDetails } from "./contract/details.js";
import { buildToolSet } from "./registry.js";
import { createSubAgentInlineTool, createSubAgentTool } from "./subagent.js";
import { createSubAgentListTool, createSubAgentRunTool } from "./subagent-manage.js";

export interface CreatePipiclawToolsOptions {
	jobManager: DeskJobManager;
	/** Subscribe to human steer notifications so `job op=output wait=true` exits wait early without killing jobs. */
	onUserSteer?: (listener: () => void) => () => void;
	/** Register job pickup receipts with the active runner for history-confirmed settlement. */
	registerJobPickup?: (receipt: ToolPickupReceipt) => void;
	/** A standalone Web API request has no persistent delivery address. */
	requestScoped?: boolean;
	runManager: SubAgentRunManager;
	executor: Executor;
	/** File-content port for the generic file tools; `Executor` stays command-only. */
	fileStore: FileStore;
	getCurrentModel: () => Model<Api>;
	getAvailableModels: () => Model<Api>[];
	modelRequests: ModelRequests;
	workspaceDir: string;
	appHomeDir?: string;
	/** Base for relative paths in the generic file tools, the shell's cwd and the default delegation `workingDirectory`. */
	cwd: string;
	desk: string;
	deskDir: string;
	channelId: string;
	describeConversation?: (conversation: string) => string | undefined;
	getSubAgentDiscovery: () => SubAgentDiscoveryResult;
	getSubAgentModelReference?: () => string | null;
	/** `settings.fallbackModel`, resolved; an internal sub-agent switches to it once on a failed run. */
	resolveFallbackModel?: () => Promise<Model<Api> | null>;
	securityConfig: SecurityConfig;
	toolsConfig: PipiclawToolsConfig;
	/** Transport-provided attachment port; when present, enables the `send_media` tool. */
	sendMedia?: SendMedia;
	/** Transport-provided private input port; when present, enables `request_private_input` on main chat. */
	privateInput?: PrivateInputPort;
	/** Transport-provided group messaging port; when present, enables `send_group_message`. */
	groupMessenger?: GroupMessenger;
	/**
	 * Present only while this tool set belongs to a task session. It selects the
	 * task-session surface (`task_report`, `task_ask`, `task_wait`), binds every delegation and job
	 * started here to the task, and removes the two tools a task must not use: `memory_save` (task
	 * state is not a channel fact — memory v2's single biggest pollution source) and `event_manage`.
	 */
	taskSession?: TaskSessionContext;
	/** Chat only: the task lane's control port. */
	taskControl?: TaskControl;
	/** Chat only: read-only parent snapshot for `fork: true` internal sub-agents. */
	captureParentForkSnapshot?: () => ParentForkSnapshot | undefined;
	/** Daemon-wide MCP connection pool; enables `mcp_discover` and `mcp_call` when configured. */
	mcpManager?: McpManagerPort;
	/** Read-only inbound trigger endpoint reachability forwarded to `event_manage`. */
	triggerEndpoints?: TriggerEndpointInfo;
}

export function createPipiclawTools(options: CreatePipiclawToolsOptions): AgentTool<any>[] {
	// the main agent's own write/edit tools can write a self-authorizing
	// `runtime: external` role file just as readily as a sub-agent's can; deny it here too.
	const securityConfig = withSubAgentsDirWriteDeny(options.securityConfig, options.workspaceDir);
	const { toolsConfig } = options;
	const securityContext = {
		agentWorkspaceDir: options.workspaceDir,
		cwd: options.cwd,
		...(options.appHomeDir ? { appHomeDir: options.appHomeDir } : {}),
	};
	// The leaf tools (files, web, memory, skills) come from the single declarative
	// registry so this set, the sub-agent set, and the prompt hints share one source.
	// The `subagent` tool is appended separately: it is never available to sub-agents
	// and needs dispatch-time context the registry does not model.
	const taskSessionExcluded = new Set(["memory_save", "event_manage"]);
	const leafTools = buildToolSet(
		{
			executor: options.executor,
			fileStore: options.fileStore,
			securityConfig,
			securityContext,
			channelId: options.channelId,
			desk: options.desk,
			deskDir: options.deskDir,
			describeConversation: options.describeConversation,
			workspaceDir: options.workspaceDir,
			webConfig: toolsConfig.tools.web,
			toolsConfig,
			jobManager: options.requestScoped ? undefined : options.jobManager,
			onUserSteer: options.onUserSteer,
			registerJobPickup: options.registerJobPickup,
			runManager: options.runManager,
			getCurrentModel: options.getCurrentModel,
			getAvailableModels: options.getAvailableModels,
			modelRequests: options.modelRequests,
			sendMedia: options.sendMedia,
			privateInput: options.privateInput,
			groupMessenger: options.groupMessenger,
			taskSession: options.taskSession,
			taskControl: options.taskControl,
			mcpManager: options.mcpManager,
			triggerEndpoints: options.triggerEndpoints,
		},
		{ requestScoped: options.requestScoped },
	);
	if (options.requestScoped) return leafTools;
	const subAgentToolOptions = {
		buildWorkerTools: (request: WorkerToolRequest) => buildToolSet(request, { forSubagent: true }),
		getRunManager: () => options.runManager,
		executor: options.executor,
		fileStore: options.fileStore,
		getCurrentModel: options.getCurrentModel,
		getAvailableModels: options.getAvailableModels,
		modelRequests: options.modelRequests,
		workspaceDir: options.workspaceDir,
		appHomeDir: options.appHomeDir,
		// A delegation runs in the parent's cwd unless the model passes an explicit workingDirectory.
		workingDirectory: options.cwd,
		deskDir: options.deskDir,
		getSubAgentDiscovery: options.getSubAgentDiscovery,
		getSubAgentModelReference: options.getSubAgentModelReference,
		resolveFallbackModel: options.resolveFallbackModel,
		securityConfig,
		webConfig: toolsConfig.tools.web,
		runtimeContext: {
			workspaceDir: options.workspaceDir,
			desk: options.desk,
			deskDir: options.deskDir,
			channelId: options.channelId,
		},
		// Inside a task session every delegation binds to that task automatically.
		boundTaskId: options.taskSession?.taskId,
		captureParentForkSnapshot: options.captureParentForkSnapshot,
	};
	const subAgentManageOptions = {
		runManager: options.runManager,
		channelId: options.channelId,
		deskDir: options.deskDir,
		getSubAgentDiscovery: options.getSubAgentDiscovery,
		workspaceDir: options.workspaceDir,
		appHomeDir: options.appHomeDir,
		securityConfig,
		subAgentOptions: subAgentToolOptions,
	};
	const all = [
		...leafTools,
		// Bound to the same `details` contract as the registry's tools; registered here rather than
		// in TOOL_REGISTRY because it needs dispatch-time context the registry does not model.
		withToolDetails(createSubAgentTool(subAgentToolOptions), "subagent"),
		withToolDetails(createSubAgentInlineTool(subAgentToolOptions), "subagent_inline"),
		withToolDetails(createSubAgentListTool(subAgentManageOptions), "subagent_list"),
		withToolDetails(createSubAgentRunTool(subAgentManageOptions), "subagent_run"),
	];
	if (!options.taskSession) return all;
	return all
		.filter((tool) => !taskSessionExcluded.has(tool.name))
		.map((tool) => ({
			...tool,
			execute: (...args: Parameters<typeof tool.execute>) => {
				args[2]?.throwIfAborted();
				options.taskSession?.assertActive?.();
				return tool.execute(...args);
			},
		}));
}
