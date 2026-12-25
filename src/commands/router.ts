import { renderStatusReport } from "../agent/status-render.js";
import type { AgentRunner } from "../agent/types.js";
import type { ChannelDescription } from "../channel/channel-id.js";
import { type DeskCommandPort, handleDeskCommand } from "../desk/commands.js";
import type { DeskConversation } from "../desk/types.js";
import { handleEventsCommand } from "../events/commands.js";
import type { DeskJobManager } from "../jobs/manager.js";
import { handleMcpCommand } from "../mcp/commands.js";
import type { McpManagerPort } from "../mcp/types.js";
import { loadSecurityConfigWithDiagnostics } from "../security/config.js";
import { handleSkillsCommand } from "../skills/commands.js";
import { handleSubagentsCommand } from "../subagents/commands.js";
import { loadDetachedSubAgentDiscovery } from "../subagents/detached-discovery.js";
import type { SubAgentRunManager } from "../subagents/runs.js";
import { handleTasksCommand, renderTaskStatusLine } from "../tasks/commands.js";
import type { TaskControl } from "../tasks/control.js";
import { getUsageLedger } from "../usage/ledger.js";
import { parseUsageMode, renderUsageReport } from "../usage/render.js";
import type { RuntimeCommandName } from "./catalog.js";

/**
 * The stateless report commands (`/desk /events /tasks /status /usage /context /subagents /skills`) as
 * one transport-neutral handler. The DingTalk runtime and the terminal TUI both route through it,
 * so a report cannot behave differently depending on where it was typed; each transport supplies
 * only what is genuinely its own (how to find its runner, whether a task can be woken immediately).
 */
/** The path fields the reports read; structurally satisfied by the app's `BootstrapPaths`. */
export interface ReportCommandPaths {
	workspaceDir: string;
	appHomeDir: string;
	eventHistoryPath: string;
	authConfigPath: string;
	modelsConfigPath: string;
}

export interface ReportCommandContext {
	kind: "bound";
	/** The asking channel's conversation in its desk. */
	conversation: DeskConversation;
	deskPort: DeskCommandPort;
	paths: ReportCommandPaths;
	/** Names a delivery channel and says whether it is still bound to this desk. */
	describeChannel: (channelId: string) => ChannelDescription;
	version: string;
	startedAt: number;
	/** The channel's live runner, if one exists; never builds one. */
	peekRunner: () => AgentRunner | undefined;
	/** The channel's runner, built on demand (`/context` needs a session to report on). */
	getRunner: () => AgentRunner;
	runManager: SubAgentRunManager;
	/** Read-only access to the desk's running background jobs for `/status`; never triggers refresh/sweep. */
	jobManager?: Pick<DeskJobManager, "listRunning">;
	/** Read-only active inbound trigger names for this channel in `/status` (zero disk I/O). */
	activeTriggers?: readonly string[];
	/** The task lane's control port: what `/tasks` and the `/status` task line read and write. */
	taskControl: TaskControl;
	/** Read-only access to the daemon-wide MCP connection pool for `/mcp`. */
	mcpManager?: McpManagerPort;
	/** Who typed the command, for the `message` record a `/tasks msg` writes. */
	senderName: string;
}

/**
 * A channel with no usable desk: `/desk` is the one report it can run; every other
 * name gets `refusal` — why there is no desk, and the next step.
 */
export interface NoDeskCommandContext {
	kind: "no-desk";
	deskPort: DeskCommandPort;
	refusal: string;
}

export async function runReportCommand(
	context: ReportCommandContext | NoDeskCommandContext,
	name: RuntimeCommandName,
	args: string,
): Promise<string> {
	if (name === "desk") return handleDeskCommand(args, context.deskPort);
	if (context.kind === "no-desk") return context.refusal;
	const { conversation, paths } = context;
	const { channelId, desk, deskDir } = conversation;
	switch (name) {
		case "events": {
			const security = loadSecurityConfigWithDiagnostics(paths.appHomeDir).config;
			return handleEventsCommand({
				args,
				desk,
				deskDir,
				historyPath: paths.eventHistoryPath,
				commandGuardConfig: security.enabled ? security.commandGuard : undefined,
				describeChannel: context.describeChannel,
			});
		}
		case "tasks":
			return handleTasksCommand({
				args,
				desk,
				deskDir,
				currentChannelId: channelId,
				senderName: context.senderName,
				describeChannel: context.describeChannel,
				control: context.taskControl,
			});
		case "status": {
			const now = Date.now();
			const taskSnapshots = await context.taskControl.snapshot(desk).catch(() => []);
			const taskSummaryLine = renderTaskStatusLine(taskSnapshots);
			const otherDeskTasks = (await context.deskPort.list().catch(() => []))
				.filter((item) => !item.current && (item.activeTasks ?? 0) > 0)
				.map((item) => `\`${item.name}\`（${item.activeTasks}）`);
			const otherDeskLine =
				otherDeskTasks.length > 0
					? `- 其他工位后台任务：${otherDeskTasks.join("、")}（切走工位后仍继续运行，用 \`/desk list\` 查看）`
					: undefined;
			return renderStatusReport({
				runner: context.peekRunner(),
				version: context.version,
				uptimeMs: now - context.startedAt,
				taskSummaryLine,
				otherDeskLine,
				activity: {
					channelId,
					tasks: taskSnapshots,
					runningJobs: context.jobManager?.listRunning() ?? [],
					runs: context.runManager.list(),
					activeTriggers: context.activeTriggers,
					isRunStalled: (runId) => context.runManager.isExternalStalled(runId),
					now,
				},
			});
		}
		case "usage":
			return renderUsageReport(getUsageLedger(), { desk, channelId }, parseUsageMode(args), new Date());
		// Read-only prompt accounting; safe mid-turn.
		case "context":
			return context.getRunner().renderContextReport(args);
		// A human control path independent of the model: `/stop` does not kill a
		// dispatched delegation, so cancel must work whether or not a runner is currently active.
		case "subagents":
			return handleSubagentsCommand({
				args,
				runManager: context.runManager,
				channelId,
				discovery: context.peekRunner()?.getSubAgentDiscoverySnapshot(),
				// `roles` needs a role directory even for a channel that has never spoken this boot —
				// resolved from disk, without spinning up a full runner.
				getDetachedDiscovery: () =>
					loadDetachedSubAgentDiscovery({
						workspaceDir: paths.workspaceDir,
						appHomeDir: paths.appHomeDir,
						authConfigPath: paths.authConfigPath,
						modelsConfigPath: paths.modelsConfigPath,
					}),
			});
		case "skills":
			return handleSkillsCommand({
				args,
				workspaceDir: paths.workspaceDir,
				appHomeDir: paths.appHomeDir,
				channelId,
			});
		case "mcp":
			return handleMcpCommand({
				args,
				mcpManager: context.mcpManager,
			});
	}
}
