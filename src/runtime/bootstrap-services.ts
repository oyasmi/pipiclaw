/**
 * Cohesive builders for the daemon's background services (`TaskLane`, `MemoryMaintenanceScheduler`,
 * and per-desk `EventsWatcher` wiring) extracted from `bootstrap.ts` to keep the composition root
 * scannable and well under the module line budget.
 */
import { join } from "node:path";
import { loadDeskReflectRuntime, loadDetachedMaintenanceContext } from "../agent/maintenance-context.js";
import { proposeRepair } from "../agent/repair.js";
import { createRunner } from "../agent/runner-factory.js";
import type { AgentRunner, RunnerFactoryPaths } from "../agent/types.js";
import type { BootstrapPaths } from "../app/home.js";
import type { WakeEvent } from "../channel/channel-event.js";
import type { ChannelStore } from "../channel/store.js";
import type { PipiclawSettingsManager } from "../config/settings.js";
import { getDeskDir } from "../desk/paths.js";
import type { DeskConversation } from "../desk/types.js";
import { TriggerService } from "../events/trigger.js";
import { createEventsWatcher, type EventsWatcher } from "../events/watcher.js";
import type { Executor } from "../executor.js";
import type { JobRuntime } from "../jobs/runtime.js";
import * as log from "../log.js";
import type { McpManagerPort } from "../mcp/types.js";
import { MemoryMaintenanceScheduler } from "../memory/scheduler.js";
import { loadSecurityConfigWithDiagnostics } from "../security/config.js";
import { errorMessage } from "../shared/text-utils.js";
import { renderRunNotice } from "../subagents/commands.js";
import type { RunNotifier } from "../subagents/run-record.js";
import type { SubAgentRuntime } from "../subagents/run-registry.js";
import { pinRepair } from "../tasks/repair.js";
import { taskSessionPath } from "../tasks/session-path.js";
import type { ConsoleGlobalEvent } from "../webapi/console/port.js";
import { createRuntimeConsolePort, type RuntimeConsolePort } from "./console-port.js";
import { createRuntimeConsoleReviewPort } from "./console-review-port.js";
import { createConsoleSettings } from "./console-settings.js";
import type { DeskRuntime } from "./desk-runtime.js";
import type { IngressService } from "./ingress.js";
import { TaskLane, type TaskLaneOptions } from "./task-lane.js";
import { checkRepairPaths } from "./task-repair.js";
import { createTaskSpawner } from "./task-spawn.js";
import type { TransportRegistry } from "./transports.js";

export function createBootstrapTaskSpawner(deps: {
	paths: BootstrapPaths;
	deskRuntime: DeskRuntime;
	executor: Executor;
	getTaskLane: () => TaskLane;
}) {
	const { paths, deskRuntime, executor, getTaskLane } = deps;
	return createTaskSpawner({
		pinRepair: async ({ desk, template }) => {
			const cwd = deskRuntime.deskCwd(desk);
			const input = template.repair;
			if (!cwd || !input) throw new Error("Missing repair context.");
			checkRepairPaths(cwd, input, paths);
			return pinRepair(executor, cwd, input);
		},
		getDeskDir: (desk) => getDeskDir(paths.workspaceDir, desk),
		wake: () => getTaskLane().notify(),
		notify: (desk, channelId, text) => deskRuntime.sendFromDesk(desk, channelId, text),
	});
}

export function createBootstrapEventsWatcher(deps: {
	target: { desk: string; deskDir: string; cwd: string };
	paths: BootstrapPaths;
	deskRuntime: DeskRuntime;
	transports: TransportRegistry;
	tasksToolEnabled: () => boolean;
	ingress: IngressService;
	executor: Executor;
	dispatch: (
		event: WakeEvent,
	) => ReturnType<import("./durable-dispatch.js").DurableDispatchService["dispatch"]> | "not_accepted";
	getTaskLane: () => TaskLane;
}) {
	const { target, paths, deskRuntime, transports, tasksToolEnabled, ingress, executor, dispatch, getTaskLane } = deps;
	const security = loadSecurityConfigWithDiagnostics(paths.appHomeDir).config;
	return createEventsWatcher({
		...target,
		isBound: (channelId) => deskRuntime.isBoundTo(channelId, target.desk),
		isReachable: (channelId) => transports.isReachable(channelId),
		isTasksEnabled: tasksToolEnabled,
		sink: ingress,
		executor,
		commandGuardConfig: security.enabled ? security.commandGuard : undefined,
		historyPath: paths.eventHistoryPath,
		dispatch,
		spawnTask: createBootstrapTaskSpawner({ paths, deskRuntime, executor, getTaskLane }),
	});
}

export function createBootstrapTaskLane(deps: {
	paths: BootstrapPaths;
	settingsManager: PipiclawSettingsManager;
	deskRuntime: DeskRuntime;
	transports: TransportRegistry;
	runnerPaths: (conversation: DeskConversation, channelId: string) => RunnerFactoryPaths;
	runs: SubAgentRuntime;
	jobs: JobRuntime;
	executor: Executor;
	store: ChannelStore;
	tasksToolEnabled: () => boolean;
	activeTasks: Set<Promise<void>>;
	onStep?: TaskLaneOptions["onStep"];
}): TaskLane {
	const {
		paths,
		settingsManager,
		deskRuntime,
		transports,
		runnerPaths,
		runs,
		jobs,
		executor,
		store,
		tasksToolEnabled,
		activeTasks,
		onStep,
	} = deps;
	return new TaskLane({
		checkRepairPaths: (cwd, input) => checkRepairPaths(cwd, input, paths),
		proposeRepair: (request) =>
			proposeRepair(request, {
				authConfigPath: paths.authConfigPath,
				modelsConfigPath: paths.modelsConfigPath,
				settingsManager,
			}),
		getActiveDesks: () => deskRuntime.activeDesks(),
		getDeskDir: (desk) => getDeskDir(paths.workspaceDir, desk),
		getDeskCwd: (desk) => deskRuntime.deskCwd(desk),
		isBoundTo: (channelId, desk) => deskRuntime.isBoundTo(channelId, desk),
		onDeskIdle: (desk) => void deskRuntime.reconcileActivity(desk),
		isReachable: (channelId) => transports.isReachable(channelId),
		// One runner per executing task, built from its desk's conversation record even when the
		// report channel is currently bound to another desk.
		createTaskRunner: (target) => {
			const conversation = deskRuntime.taskConversation(target.desk, target.channelId);
			if (!conversation) {
				throw new Error(
					`Task ${target.taskId}: desk ${target.desk} is unavailable for channel ${target.channelId}`,
				);
			}
			return createRunner(conversation, {
				...runnerPaths(conversation, target.channelId),
				profile: {
					kind: "task",
					sessionPath: taskSessionPath(target.deskDir, target.taskId),
					session: target.session,
				},
			});
		},
		getRuns: (desk) => runs.get(desk),
		getJobs: (desk) => jobs.get(desk),
		executor,
		store,
		deliver: async (desk, channelId, text, deliveryId) => {
			const delivered = await deskRuntime.sendFromDesk(desk, channelId, text, deliveryId);
			if (delivered) {
				try {
					await store.logBotResponse(channelId, text, Date.now().toString());
				} catch (err) {
					log.logWarn("channel.archive.write_failed", "Task delivery archive failed", {
						channelId,
						reason: errorMessage(err),
						fields: { desk, deliveryId },
					});
				}
			}
			return delivered;
		},
		isEnabled: tasksToolEnabled,
		activeTasks,
		onStep,
	});
}

export function createBootstrapMemoryScheduler(deps: {
	paths: BootstrapPaths;
	deskRuntime: DeskRuntime;
	channelRunners: Map<string, AgentRunner>;
	settingsManager: PipiclawSettingsManager;
	intervalMs?: number;
}): MemoryMaintenanceScheduler {
	const { paths, deskRuntime, channelRunners, settingsManager, intervalMs } = deps;
	return new MemoryMaintenanceScheduler({
		appHomeDir: paths.appHomeDir,
		getConversations: () => deskRuntime.boundConversations(),
		// Conversations active this boot reuse their runner's in-memory context; every other one
		// gets a lightweight disk-backed context instead of resurrecting a full runner.
		getRuntimeContext: async (conversation) => {
			const runner = channelRunners.get(conversation.channelId);
			if (runner && runner.conversation.desk === conversation.desk && runner.conversation.cwd === conversation.cwd) {
				return runner.getMemoryMaintenanceContext();
			}
			return loadDetachedMaintenanceContext({
				conversation,
				workspaceDir: paths.workspaceDir,
				authConfigPath: paths.authConfigPath,
				modelsConfigPath: paths.modelsConfigPath,
				settingsManager,
			});
		},
		getReflectRuntime: () =>
			loadDeskReflectRuntime({
				workspaceDir: paths.workspaceDir,
				authConfigPath: paths.authConfigPath,
				modelsConfigPath: paths.modelsConfigPath,
				settingsManager,
			}),
		isChannelActive: (channelId) => channelRunners.get(channelId)?.isBusy() ?? false,
		getSettings: () => {
			settingsManager.reload();
			return { memoryMaintenance: settingsManager.getMemoryMaintenanceSettings() };
		},
		intervalMs,
	});
}

export function createBootstrapTriggerService(deps: {
	paths: BootstrapPaths;
	deskRuntime: DeskRuntime;
	transports: TransportRegistry;
	executor: Executor;
	tasksToolEnabled: () => boolean;
	dispatch: (
		event: WakeEvent,
	) => ReturnType<import("./durable-dispatch.js").DurableDispatchService["dispatch"]> | "not_accepted";
	getTaskLane: () => TaskLane;
}): TriggerService {
	const { paths, deskRuntime, transports, executor, tasksToolEnabled, dispatch, getTaskLane } = deps;
	return new TriggerService({
		stateDir: join(paths.appHomeDir, "state"),
		getWatcher: (desk) => deskRuntime.getWatcher(desk) as EventsWatcher | undefined,
		getDeskDir: (desk) => getDeskDir(paths.workspaceDir, desk),
		getDeskCwd: (desk) => deskRuntime.deskCwd(desk),
		executor,
		getCommandGuardConfig: () => {
			const security = loadSecurityConfigWithDiagnostics(paths.appHomeDir).config;
			return security.enabled ? security.commandGuard : undefined;
		},
		isBound: (channelId, desk) => deskRuntime.isBoundTo(channelId, desk),
		isReachable: (channelId) => transports.isReachable(channelId),
		isTasksEnabled: tasksToolEnabled,
		dispatch,
		spawnTask: createBootstrapTaskSpawner({ paths, deskRuntime, executor, getTaskLane }),
		historyPath: paths.eventHistoryPath,
	});
}

export function createBootstrapRunNotifier(deps: {
	settingsManager: PipiclawSettingsManager;
	transports: TransportRegistry;
	deskRuntime: DeskRuntime;
	emitConsoleEvent: (event: ConsoleGlobalEvent) => void;
}): RunNotifier {
	const { settingsManager, transports, deskRuntime, emitConsoleEvent } = deps;
	return (desk, channelId, notice) => {
		emitConsoleEvent({
			type: "run.updated",
			desk,
			runId: notice.runId,
			...(notice.taskId ? { taskId: notice.taskId } : {}),
			...(notice.status ? { status: notice.status } : {}),
			...(notice.kind === "stalled" ? { stalled: true } : {}),
			reason: notice.kind,
		});
		const level = settingsManager.getDelegationSettings().notices;
		if (level === "off") return;
		if (level === "settled" && notice.kind === "progress") return;
		if (
			transports.conversationKindOf(channelId) === "group" &&
			(notice.kind === "progress" ||
				(notice.kind === "settled" && (notice.status === "completed" || notice.status === "cancelled")))
		) {
			return;
		}
		const text = renderRunNotice(notice);
		if (text) void deskRuntime.sendFromDesk(desk, channelId, text);
	};
}

export function createBootstrapConsolePort(deps: {
	paths: BootstrapPaths;
	deskRuntime: DeskRuntime;
	channelRunners: Map<string, AgentRunner>;
	getRunner: (channelId: string) => AgentRunner | undefined;
	resetChannelSession?: (
		channelId: string,
		allowedDesks?: readonly string[],
	) => Promise<import("./ingress-commands.js").SessionResetOutcome>;
	rewindChannelSession?: (
		input: import("./ingress-commands.js").SessionRewindInput,
	) => Promise<import("./ingress-commands.js").SessionRewindOutcome>;
	settingsManager: PipiclawSettingsManager;
	taskLane: TaskLane;
	jobs: JobRuntime;
	runs: SubAgentRuntime;
	transports: TransportRegistry;
	mcpManager: McpManagerPort;
	cliVersion: string;
	startedAt?: number;
}): RuntimeConsolePort {
	let portRef: RuntimeConsolePort | undefined;
	const emitEvent = (event: ConsoleGlobalEvent): void => {
		portRef?.emitEvent(event);
	};
	const review = createRuntimeConsoleReviewPort({
		paths: deps.paths,
		deskRuntime: deps.deskRuntime,
		transports: deps.transports,
		taskLane: deps.taskLane,
		runs: deps.runs,
		jobs: deps.jobs,
		mcpManager: deps.mcpManager,
		emitEvent,
	});
	portRef = createRuntimeConsolePort({
		settings: createConsoleSettings(
			deps.paths,
			deps.settingsManager,
			deps.mcpManager,
			() => portRef!,
			() => review.reloadMcp(),
		),
		paths: deps.paths,
		deskRuntime: deps.deskRuntime,
		channelRunners: deps.channelRunners,
		getRunner: deps.getRunner,
		resetChannelSession: deps.resetChannelSession,
		rewindChannelSession: deps.rewindChannelSession,
		settingsManager: deps.settingsManager,
		jobs: deps.jobs,
		runs: deps.runs,
		mcpManager: deps.mcpManager,
		transports: deps.transports,
		cliVersion: deps.cliVersion,
		startedAt: deps.startedAt,
		webEnabled: Boolean(deps.transports.all().find((t) => t.name === "webapi")?.sendsMedia),
		review,
	});
	return portRef;
}
