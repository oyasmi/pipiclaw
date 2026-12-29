import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ToolPickupReceipt } from "../channel/dispatch-port.js";
import type { PrivateInputPort } from "../channel/private-input.js";
import type { GroupMessenger, SendMedia, TriggerEndpointInfo } from "../channel/transport.js";
import type { PipiclawToolsConfig, PipiclawWebToolsConfig } from "../config/tools.js";
import type { Executor } from "../executor.js";
import type { FileStore } from "../file-store.js";
import type { DeskJobManager } from "../jobs/manager.js";
import type { McpManagerPort } from "../mcp/types.js";
import type { ModelRequests } from "../models/requests.js";
import type { SecurityConfig, SecurityRuntimeContext } from "../security/types.js";
import type { SubAgentRunManager } from "../subagents/runs.js";
import type { TaskControl, TaskSessionContext } from "../tasks/control.js";
import { createToolAccessGate, type ToolAccess, withToolAccess } from "./access-gate.js";
import { createBashTool } from "./bash.js";
import { type ToolDetailsKind, withToolDetails } from "./contract/details.js";
import { REQUEST_SCOPED_TOOL_NAMES, SUBAGENT_TOOL_NAMES } from "./contract/names.js";
import { createEditTool } from "./edit.js";
import { createEventManageTool } from "./event-manage.js";
import { createFileObservations, type FileObservations } from "./file-observations.js";
import { createGlobTool } from "./glob.js";
import { createGrepTool } from "./grep.js";
import { createJobTool } from "./job.js";
import { createMcpCallTool, createMcpDiscoverTool } from "./mcp.js";
import { createMemoryForgetTool, createMemorySaveTool, createMemorySearchTool } from "./memory-manage.js";
import { createPrivateInputTool } from "./private-input.js";
import { createReadTool } from "./read.js";
import { createSendGroupMessageTool } from "./send-group-message.js";
import { createSendMediaTool } from "./send-media.js";
import { createSessionSearchTool } from "./session-search.js";
import { createSkillTool } from "./skill.js";
import {
	createTaskAskTool,
	createTaskCloseTool,
	createTaskCreateTool,
	createTaskListTool,
	createTaskLogTool,
	createTaskMessageTool,
	createTaskPauseTool,
	createTaskReportTool,
	createTaskResumeTool,
	createTaskTrialTool,
	createTaskWaitTool,
} from "./task-manage/factory.js";
import { createWebFetchTool } from "./web-fetch.js";
import { createWebSearchTool } from "./web-search.js";
import { createWriteTool } from "./write.js";

/**
 * Unified build context passed to every tool's `create` closure. It carries the union
 * of everything any registered tool might need; each closure reads only its own fields.
 *
 * Fields used exclusively by main-agent-only tools (models,
 * memory store) are optional: the sub-agent tool set never builds those tools, so it
 * does not supply them. Closures assert presence via `req()` to turn a missing
 * dependency into a loud error instead of a silent undefined.
 */
export interface ToolBuildContext {
	executor: Executor;
	/** File-content port for the generic file tools; `Executor` stays command-only. */
	fileStore: FileStore;
	securityConfig: SecurityConfig;
	securityContext: SecurityRuntimeContext;
	channelId: string;
	/** Main path only: the desk this tool set acts for; its name keys the memory queue. */
	desk?: string;
	deskDir: string;
	workspaceDir: string;
	/** Main set: `toolsConfig.tools.web`; sub-agent set: the sub-agent's own webConfig. */
	webConfig?: PipiclawWebToolsConfig;
	/** Present only on the main path; gates the task_* tools. */
	toolsConfig?: PipiclawToolsConfig;
	/** Sub-agent set passes its per-invocation bash timeout; the main set relies on the built-in default. */
	bashDefaultTimeoutSeconds?: number;
	/** Internal sub-agent run id that owns this worker's checkout lease, so it does not block itself. */
	leaseOwnerRunId?: string;
	/**
	 * Present in persistent chat and task sessions. Enables bash `async` and the `job` tool.
	 */
	jobManager?: DeskJobManager;
	/** Subscribe to human steer notifications so `job op=output wait=true` exits wait early without killing jobs. */
	onUserSteer?: (listener: () => void) => () => void;
	/** Register job pickup receipts with the active runner for history-confirmed settlement. */
	registerJobPickup?: (receipt: ToolPickupReceipt) => void;
	runManager?: SubAgentRunManager;
	getCurrentModel?: () => Model<Api>;
	getAvailableModels?: () => Model<Api>[];
	modelRequests?: ModelRequests;
	/** Names a conversation directory of this desk after its channel, for `session_search` results. */
	describeConversation?: (conversation: string) => string | undefined;
	/**
	 * Present only on the main path, and only when the driving transport can deliver
	 * files. Gates the `send_media` tool; sub-agents never receive it.
	 */
	sendMedia?: SendMedia;
	/**
	 * Present only on Web Console main chat sessions when the transport supports inline secret entry.
	 */
	privateInput?: PrivateInputPort;
	/**
	 * Present on main chat and task paths whenever any enabled transport supports proactive
	 * group messaging. Gates `send_group_message`; sub-agents never receive it.
	 */
	groupMessenger?: GroupMessenger;
	/**
	 * Present only in a task session: which task this tool set belongs to and how
	 * its step reports back to the lane. The step tools (`task_report`, `task_ask`, `task_wait`) are
	 * registered only when this is set, and the chat management tools only when it is not.
	 */
	taskSession?: TaskSessionContext;
	/** Chat only: the lane's control port, behind `task_message`, `task_pause`, `task_resume` and the live part of `task_list`. */
	taskControl?: TaskControl;
	/** Daemon-wide MCP connection pool; gates `mcp_discover` and `mcp_call` when at least one server is enabled. */
	mcpManager?: McpManagerPort;
	/** Read-only inbound trigger endpoint reachability reported by `event_manage`. */
	triggerEndpoints?: TriggerEndpointInfo;
}

interface ToolRegistrationContext extends ToolBuildContext {
	/** One per build, shared only by this session's file tools. */
	observations: FileObservations;
	forSubagent?: boolean;
}

export interface ToolRegistration {
	/** Also the tool's `details.kind`: the name is the authoritative discriminator. */
	name: ToolDetailsKind;
	/** Config gate; when omitted the tool is always enabled. */
	enabledBy?: (ctx: ToolBuildContext) => boolean;
	/** How its calls order against other file-touching calls in a batch; omitted = not gated. */
	access?: ToolAccess;
	create: (ctx: ToolRegistrationContext) => AgentTool<any>;
}

function req<T>(value: T | undefined, name: string): T {
	if (value === undefined) {
		throw new Error(`Tool build context is missing required dependency "${name}"`);
	}
	return value;
}

function fileToolOptions(ctx: ToolBuildContext) {
	return {
		securityConfig: ctx.securityConfig,
		securityContext: ctx.securityContext,
		channelId: ctx.channelId,
	};
}

function memoryToolOptions(ctx: ToolBuildContext) {
	return {
		appHomeDir: req(ctx.securityContext.appHomeDir, "appHomeDir"),
		channelId: ctx.channelId,
		desk: req(ctx.desk, "desk"),
		deskDir: ctx.deskDir,
		workspaceDir: ctx.workspaceDir,
	};
}

function taskToolOptions(ctx: ToolBuildContext) {
	return {
		jobManager: req(ctx.jobManager, "jobManager"),
		runManager: req(ctx.runManager, "runManager"),
		desk: req(ctx.desk, "desk"),
		deskDir: ctx.deskDir,
		channelId: ctx.channelId,
		control: ctx.taskControl,
		session: ctx.taskSession,
		executor: ctx.executor,
		securityConfig: ctx.securityConfig,
		securityContext: ctx.securityContext,
	};
}

/** `tools.tasks` is the master switch for the whole background-task mechanism: the lane and the per-turn agenda honor it too. */
function tasksEnabled(ctx: ToolBuildContext): boolean {
	return ctx.toolsConfig?.tools.tasks.enabled !== false;
}

/** Chat-only tools: managing tasks is the chat's job, a task session works inside one. */
function chatTasksEnabled(ctx: ToolBuildContext): boolean {
	return tasksEnabled(ctx) && ctx.taskSession === undefined;
}

function taskSessionEnabled(ctx: ToolBuildContext): boolean {
	return tasksEnabled(ctx) && ctx.taskSession !== undefined;
}

function webEnabled(ctx: ToolBuildContext): boolean {
	return ctx.webConfig != null && ctx.webConfig.enabled !== false;
}

/**
 * Single source of truth for the agent's leaf tools. The `subagent` tool is intentionally
 * NOT here: it is never available to sub-agents and needs dispatch-time context (role
 * discovery, model resolvers, the run manager) that `ToolBuildContext` does not model; see
 * `tools/subagent.ts` and `tools/index.ts`.
 */
export const TOOL_REGISTRY: ToolRegistration[] = [
	{
		name: "read",
		access: "shared",
		create: (ctx) =>
			createReadTool(ctx.executor, ctx.fileStore, {
				...fileToolOptions(ctx),
				observations: ctx.observations,
				getImageResizeOptions: () => ctx.getCurrentModel?.()?.inputLimits?.images?.resize,
			}),
	},
	{
		name: "bash",
		access: "shared",
		create: (ctx) =>
			createBashTool(ctx.executor, {
				...fileToolOptions(ctx),
				// Sub-agents get no channel dir (their guard context has none); their spill stays in tmpdir.
				...(ctx.forSubagent ? {} : { deskDir: ctx.deskDir }),
				...(ctx.taskSession ? { boundTaskId: ctx.taskSession.taskId } : {}),
				...(ctx.jobManager ? { jobManager: ctx.jobManager } : {}),
				...(ctx.bashDefaultTimeoutSeconds !== undefined
					? { defaultTimeoutSeconds: ctx.bashDefaultTimeoutSeconds }
					: {}),
			}),
	},
	{
		name: "edit",
		access: "exclusive",
		create: (ctx) =>
			createEditTool(ctx.fileStore, {
				observations: ctx.observations,
				...fileToolOptions(ctx),
				deskDir: ctx.deskDir,
				leaseOwnerRunId: ctx.leaseOwnerRunId,
			}),
	},
	{
		name: "grep",
		access: "shared",
		create: (ctx) => createGrepTool(ctx.executor, fileToolOptions(ctx)),
	},
	{
		name: "glob",
		access: "shared",
		create: (ctx) => createGlobTool(ctx.fileStore, fileToolOptions(ctx)),
	},
	{
		name: "write",
		access: "exclusive",
		create: (ctx) =>
			createWriteTool(ctx.fileStore, {
				observations: ctx.observations,
				...fileToolOptions(ctx),
				deskDir: ctx.deskDir,
				leaseOwnerRunId: ctx.leaseOwnerRunId,
			}),
	},
	{
		name: "web_search",
		enabledBy: webEnabled,
		create: (ctx) =>
			createWebSearchTool({
				webConfig: req(ctx.webConfig, "webConfig"),
				securityConfig: ctx.securityConfig,
				workspaceDir: ctx.workspaceDir,
				appHomeDir: ctx.securityContext.appHomeDir,
				channelId: ctx.channelId,
			}),
	},
	{
		name: "web_fetch",
		enabledBy: webEnabled,
		create: (ctx) =>
			createWebFetchTool({
				webConfig: req(ctx.webConfig, "webConfig"),
				securityConfig: ctx.securityConfig,
				workspaceDir: ctx.workspaceDir,
				appHomeDir: ctx.securityContext.appHomeDir,
				channelId: ctx.channelId,
				deskDir: ctx.deskDir,
				getImageResizeOptions: () => ctx.getCurrentModel?.()?.inputLimits?.images?.resize,
			}),
	},
	{
		name: "send_media",
		access: "shared",
		// Enabled when the driving transport delivers files OR any active group transport can receive files.
		enabledBy: (ctx) => ctx.sendMedia != null || ctx.groupMessenger?.sendMedia != null,
		create: (ctx) =>
			createSendMediaTool(ctx.fileStore, {
				sendMedia: ctx.sendMedia,
				groupMessenger: ctx.groupMessenger,
				channelId: ctx.channelId,
				securityConfig: ctx.securityConfig,
				securityContext: ctx.securityContext,
			}),
	},
	{
		name: "request_private_input",
		enabledBy: (ctx) => ctx.privateInput != null && ctx.taskSession === undefined,
		create: (ctx) =>
			createPrivateInputTool({
				privateInput: req(ctx.privateInput, "privateInput"),
				desk: req(ctx.desk, "desk"),
				deskDir: ctx.deskDir,
				channelId: ctx.channelId,
				securityConfig: ctx.securityConfig,
				securityContext: ctx.securityContext,
				leaseOwnerRunId: ctx.leaseOwnerRunId,
			}),
	},
	{
		name: "send_group_message",
		// Enabled whenever an active transport supports proactive group messaging.
		enabledBy: (ctx) => ctx.groupMessenger != null,
		create: (ctx) =>
			createSendGroupMessageTool({
				groupMessenger: req(ctx.groupMessenger, "groupMessenger"),
				channelId: ctx.channelId,
				isTaskSession: ctx.taskSession !== undefined,
			}),
	},
	{
		name: "session_search",
		create: (ctx) =>
			createSessionSearchTool({
				appHomeDir: req(ctx.securityContext.appHomeDir, "appHomeDir"),
				desk: ctx.desk,
				deskDir: ctx.deskDir,
				describeConversation: ctx.describeConversation,
			}),
	},
	// one tool per payload shape. All three share the same build options.
	{
		name: "memory_save",
		create: (ctx) => createMemorySaveTool(memoryToolOptions(ctx)),
	},
	{
		name: "memory_search",
		create: (ctx) => createMemorySearchTool(memoryToolOptions(ctx)),
	},
	{
		name: "memory_forget",
		create: (ctx) => createMemoryForgetTool(memoryToolOptions(ctx)),
	},
	{
		name: "skill",
		create: (ctx) => createSkillTool({ workspaceDir: ctx.workspaceDir, ...fileToolOptions(ctx) }),
	},
	{
		name: "event_manage",
		create: (ctx) =>
			createEventManageTool({
				tasksEnabled: tasksEnabled(ctx),
				deskDir: ctx.deskDir,
				channelId: ctx.channelId,
				commandGuardConfig: ctx.securityConfig.enabled
					? ctx.securityConfig.commandGuard
					: { ...ctx.securityConfig.commandGuard, enabled: false },
				...(ctx.triggerEndpoints ? { triggerEndpoints: ctx.triggerEndpoints } : {}),
			}),
	},
	// two surfaces. Chat creates, lists, messages, pauses, resumes, closes and reads
	// tasks; a task session reads, closes and talks to the user. Each tool has one call shape.
	{
		name: "task_list",
		enabledBy: chatTasksEnabled,
		create: (ctx) =>
			createTaskListTool({
				desk: req(ctx.desk, "desk"),
				deskDir: ctx.deskDir,
				channelId: ctx.channelId,
				control: ctx.taskControl,
			}),
	},
	{
		name: "task_create",
		enabledBy: chatTasksEnabled,
		create: (ctx) => createTaskCreateTool(taskToolOptions(ctx)),
	},
	{
		name: "task_close",
		enabledBy: tasksEnabled,
		create: (ctx) => createTaskCloseTool(taskToolOptions(ctx)),
	},
	{
		name: "task_log",
		enabledBy: tasksEnabled,
		create: (ctx) => createTaskLogTool(taskToolOptions(ctx)),
	},
	{
		name: "task_message",
		enabledBy: chatTasksEnabled,
		create: (ctx) => createTaskMessageTool(taskToolOptions(ctx)),
	},
	{
		name: "task_pause",
		enabledBy: chatTasksEnabled,
		create: (ctx) => createTaskPauseTool(taskToolOptions(ctx)),
	},
	{
		name: "task_resume",
		enabledBy: chatTasksEnabled,
		create: (ctx) => createTaskResumeTool(taskToolOptions(ctx)),
	},
	{
		name: "task_report",
		enabledBy: taskSessionEnabled,
		create: (ctx) => createTaskReportTool(taskToolOptions(ctx)),
	},
	{
		name: "task_ask",
		enabledBy: taskSessionEnabled,
		create: (ctx) => createTaskAskTool(taskToolOptions(ctx)),
	},
	{
		name: "task_wait",
		enabledBy: taskSessionEnabled,
		create: (ctx) => createTaskWaitTool(taskToolOptions(ctx)),
	},
	{
		name: "task_trial",
		enabledBy: (ctx) => taskSessionEnabled(ctx) && ctx.taskSession?.mode === "optimize",
		create: (ctx) => createTaskTrialTool(taskToolOptions(ctx)),
	},
	{
		name: "job",
		enabledBy: (ctx) => ctx.jobManager !== undefined,
		create: (ctx) =>
			createJobTool({
				jobManager: req(ctx.jobManager, "jobManager"),
				channelId: ctx.channelId,
				...(ctx.taskSession ? { taskId: ctx.taskSession.taskId } : {}),
				onUserSteer: ctx.onUserSteer,
				registerJobPickup: ctx.registerJobPickup,
			}),
	},
	{
		name: "mcp_discover",
		enabledBy: (ctx) => Boolean(ctx.mcpManager?.hasEnabledServers()),
		create: (ctx) => createMcpDiscoverTool({ mcpManager: req(ctx.mcpManager, "mcpManager") }),
	},
	{
		name: "mcp_call",
		enabledBy: (ctx) => Boolean(ctx.mcpManager?.hasEnabledServers()),
		create: (ctx) => createMcpCallTool({ mcpManager: req(ctx.mcpManager, "mcpManager"), deskDir: ctx.deskDir }),
	},
];

/**
 * Every tool name a tool set can contain: the registry plus `subagent`, which is registered
 * outside it. Used to validate authored references to tools (playbook `requires-tools`), so a
 * typo fails loudly instead of silently dropping the playbook from the catalog.
 *
 * This deliberately carries no per-tool prose. Tool name, description and parameter schema
 * already reach the model with every request, so repeating a tool list in the system prompt
 * wastes prompt budget without adding capability. Guidance on *when* to prefer a tool belongs
 * in that tool's own `description` (see `grep`, which tells the model to prefer it over `bash grep -rn`).
 */
export const TOOL_NAMES: ReadonlySet<string> = new Set<string>([
	...TOOL_REGISTRY.map((registration) => registration.name),
	"subagent",
	"subagent_inline",
	"subagent_list",
	"subagent_run",
]);

export interface BuildToolSetOptions {
	/** When true, include only tools in the sub-agent whitelist. */
	forSubagent?: boolean;
	requestScoped?: boolean;
}

/**
 * Build a tool set from the registry, honoring sub-agent availability and config gates.
 *
 * Every tool is bound to the `details` contract here rather than in its own factory: the
 * registration name is stamped as `details.kind`, and a `RecoverableToolError` becomes a
 * normal result the model can act on. Doing it at this single seam means a new tool conforms
 * without its author having to remember, and `kind` can never disagree with the name.
 *
 * File-touching tools also share one access gate per build (see `access-gate.ts`): the SDK runs
 * a batch concurrently, and the gate keeps only `edit`/`write` ordered against the rest.
 */
export function buildToolSet(context: ToolBuildContext, options: BuildToolSetOptions = {}): AgentTool<any>[] {
	const ctx = { ...context, forSubagent: options.forSubagent, observations: createFileObservations() };
	const accessGate = createToolAccessGate();
	const result: AgentTool<any>[] = [];
	for (const registration of TOOL_REGISTRY) {
		if (options.forSubagent && !SUBAGENT_TOOL_NAMES.some((name) => name === registration.name)) {
			continue;
		}
		if (options.requestScoped && !REQUEST_SCOPED_TOOL_NAMES.some((name) => name === registration.name)) {
			continue;
		}
		if (registration.enabledBy && !registration.enabledBy(ctx)) {
			continue;
		}
		const tool = registration.create(ctx);
		const gated = registration.access ? withToolAccess(tool, accessGate, registration.access) : tool;
		result.push(withToolDetails(gated, registration.name));
	}
	return result;
}
