/**
 * The daemon's composition root: loads config and builds the transports, the ingress, durable
 * dispatch, jobs, delegation runs, the events, memory and task services, then wires the ordered
 * shutdown (`shutdown.ts`).
 */

import { join } from "path";
import { loadDeskReflectRuntime, loadDetachedMaintenanceContext } from "../agent/maintenance-context.js";
import { proposeRepair } from "../agent/repair.js";
import { createRunner } from "../agent/runner-factory.js";
import { scanConversationsForInterruptedTurns } from "../agent/turn/turn-recovery.js";
import type { AgentRunner, RunnerFactoryPaths } from "../agent/types.js";
import { ensureModelOnboarding, type ModelReadiness } from "../app/auth-command.js";
import { DAEMON_READY_IPC_TYPE, DAEMON_START_IPC_ENV, type DaemonReadyMessage } from "../app/daemon-command.js";
import {
	BootstrapExitError,
	type BootstrapIO,
	type BootstrapPaths,
	bootstrapAppHome,
	DEFAULT_BOOTSTRAP_PATHS,
	parseArgs,
	printBootstrapSummary,
	printStartupReadySummary,
	readCliVersion,
} from "../app/home.js";
import { prepareAppServices } from "../app/services.js";
import type { WakeEvent } from "../channel/channel-event.js";
import { CHANNELS_INDEX_FILENAME, type ChannelIndex, createChannelIndex } from "../channel/channel-index.js";
import { ChannelStore } from "../channel/store.js";
import type { OutboundMedia, PushMessage, Transport } from "../channel/transport.js";
import { PipiclawSettingsManager } from "../config/settings.js";
import { getToolsConfigPath, loadToolsConfig } from "../config/tools.js";
import { initializeDefaultDesk } from "../desk/default.js";
import { getDeskDir } from "../desk/paths.js";
import { StartupRefusal } from "../desk/startup-error.js";
import type { DeskConversation } from "../desk/types.js";
import { createEventsWatcher } from "../events/watcher.js";
import { createExecutor, type Executor } from "../executor.js";
import { createFileStore, type FileStore } from "../file-store.js";
import { createJobRuntime, type JobRuntime } from "../jobs/runtime.js";
import * as log from "../log.js";
import { MemoryMaintenanceScheduler } from "../memory/scheduler.js";
import { flushModelCredentials } from "../models/credential-work.js";
import { defaultModel } from "../models/runtime.js";
import { loadSecurityConfigWithDiagnostics } from "../security/config.js";
import { logSecurityEvent } from "../security/logger.js";
import type { SecurityLogEvent } from "../security/types.js";
import type { FileLockHandle } from "../shared/file-lock.js";
import { fileStamp } from "../shared/format.js";
import { errorMessage } from "../shared/text-utils.js";
import { renderRunNotice } from "../subagents/commands.js";
import { createSubAgentRuntime, type SubAgentRuntime } from "../subagents/run-registry.js";
import { findConflictingWorkspaceLease } from "../subagents/workspace-lease.js";
import type { TaskControl } from "../tasks/control.js";
import { pinRepair } from "../tasks/repair.js";
import { taskSessionPath } from "../tasks/session-path.js";
import { getUsageLedger } from "../usage/ledger.js";
import { acquireDaemonLock, tryAcquireDaemonLock } from "./daemon-lock.js";
import { DeskRuntime, resolvedDesk } from "./desk-runtime.js";
import { DurableDispatchService, renderDispatchExhaustedNotice } from "./durable-dispatch.js";
import { createIngress, type IngressService } from "./ingress.js";
import type { IngressDeps } from "./ingress-deps.js";
import { createRequestExecution } from "./request-execution.js";
import { createShutdown } from "./shutdown.js";
import { TaskLane, type TaskLaneOptions } from "./task-lane.js";
import { checkRepairPaths } from "./task-repair.js";
import { createTaskSpawner } from "./task-spawn.js";
import { createGroupMessenger, createTransportRegistry, loadTransports, scopeGroupMessenger } from "./transports.js";
import type { ArchivedMessage } from "./turn-run.js";

export interface BootstrapOptions {
	env?: NodeJS.ProcessEnv;
	io?: BootstrapIO;
	paths?: BootstrapPaths;
	registerSignalHandlers?: boolean;
	startServices?: boolean;
	/** Override TTY interactivity detection for first-run model login onboarding. */
	interactive?: boolean;
	confirmModelLogin?: () => Promise<boolean>;
	performModelLogin?: () => Promise<void>;
	/** Host these transports instead of the ones `channel.json` turns on (tests and embedders). */
	transports?: Transport[];
}

export interface AppContext {
	store: ChannelStore;
	shutdown: () => Promise<void>;
}

export interface RuntimeContext {
	jobs: JobRuntime;
	runs: SubAgentRuntime;
	/** Bindings and active desks; exposed for the e2e harness and evals. */
	desks: DeskRuntime;
	/** The inbound pipeline; exposed for the e2e harness and evals. */
	ingress: IngressService;
	transports: ReturnType<typeof createTransportRegistry>;
	store: ChannelStore;
	/** Production task lane, exposed so evals and the e2e harness can invoke the real scan path. */
	taskLane: TaskLane;
	/**
	 * Production maintenance scheduler, exposed for the same reason as `taskLane`.
	 *
	 * Evaluation workers run with `startServices: false`, so the background timer never fires and
	 * no trial could otherwise reach the reflect pass — the whole memory pipeline was structurally
	 * untestable from a behavior eval.
	 * Exposing the instance lets a case drive one real pass at a chosen time instead of faking a
	 * clock or re-implementing the job order.
	 */
	memoryMaintenance: { start(): void; stop(): void; runOnce?: (now?: Date) => Promise<void> };
	shutdown: (reason?: NodeJS.Signals | "manual") => Promise<void>;
}

/**
 * Ceiling on cached runners per daemon process. A long-lived daemon otherwise accumulates one
 * `ChannelRunner` (session, subscriptions, memory state) per distinct channel it has ever heard
 * from, unbounded, for the life of the process. Eviction below only ever touches idle runners —
 * a busy one is left cached past the cap rather than mid-turn disposed.
 */
const MAX_CACHED_RUNNERS = 50;

/**
 * Drop the least-recently-used *idle* runners until the cache is back at the cap, disposing each
 * one (flush memory, unsubscribe, release the SDK session) before dropping it. `channelRunners`
 * is a `Map`, so insertion order is iteration order; `getRunner` below re-inserts on every cache
 * hit to keep that order equal to recency of use — the standard "LRU via Map" idiom.
 */
async function evictIdleRunnersOverCap(channelRunners: Map<string, AgentRunner>): Promise<void> {
	if (channelRunners.size <= MAX_CACHED_RUNNERS) return;
	for (const [channelId, runner] of channelRunners) {
		if (channelRunners.size <= MAX_CACHED_RUNNERS) break;
		if (runner.isBusy()) continue;
		await releaseCachedRunner(channelRunners, channelId);
	}
}

/**
 * Take a channel's runner out of the cache, then dispose it: the next message builds a fresh one
 * from the channel's current binding. Used by LRU eviction and by `/desk bind`, whose final
 * reflect writes into the desk the runner belonged to.
 */
async function releaseCachedRunner(channelRunners: Map<string, AgentRunner>, channelId: string): Promise<void> {
	const runner = channelRunners.get(channelId);
	if (!runner) return;
	channelRunners.delete(channelId);
	await runner.dispose().catch((err) => {
		log.logWarn("runtime.runner.dispose_failed", "Released runner dispose failed", {
			channelId: channelId,
			reason: errorMessage(err),
		});
	});
}

interface RuntimeContextOptions {
	executor?: Executor;
	fileStore?: FileStore;
	paths: BootstrapPaths;
	/** Replaces the transports `channel.json` turns on (tests and embedders). */
	transports?: Transport[];
	/** A `state/daemon.lock` the caller already holds (the embedded runtime); taken here when absent. */
	daemonLock?: FileLockHandle;
	/** Builds one desk's events watcher (tests pass an inert one). */
	createEventsWatcher?: (target: { desk: string; deskDir: string; cwd: string }) => {
		start(): void;
		stop(): void;
		flush?(): Promise<void>;
	};
	createMemoryMaintenanceScheduler?: () => { start(): void; stop(): void };
	memoryMaintenanceSchedulerIntervalMs?: number;
	/** Background-job sweep cadence override (tests use a short one for timely completion wakes). */
	jobSweepIntervalMs?: number;
	dispatchIntervalMs?: number;
	adoptedRunCheckIntervalMs?: number;
	/** Receives raw SDK session events after subscription, without changing runtime handling. */
	observer?: (event: unknown, channelId: string) => void;
	/** Observes task steps starting and ending; used only by isolated evaluation workers. */
	onTaskStep?: TaskLaneOptions["onStep"];
	startServices?: boolean;
	registerSignalHandlers?: boolean;
	/** Override the `/stop` watchdog's grace window (tests use a short one). */
	stopForceEndGraceMs?: number;
	/**
	 * The app-level settings manager, shared by every channel's runner (see
	 * `agent/runner-factory.ts`'s `RunnerFactoryPaths.settingsManager`). `bootstrap()` passes the
	 * same instance `prepareAppServices()` already constructed and diagnosed; a caller that skips
	 * `prepareAppServices()` (tests) gets one built here instead.
	 */
	settingsManager?: PipiclawSettingsManager;
}

/** The security audit log as a transport's `audit` callback; the config is read when the first event arrives. */
function securityAudit(paths: BootstrapPaths): (event: SecurityLogEvent) => void {
	let config: ReturnType<typeof loadSecurityConfigWithDiagnostics>["config"] | undefined;
	return (event) => {
		config ??= loadSecurityConfigWithDiagnostics(paths.appHomeDir).config;
		void logSecurityEvent(paths.workspaceDir, config, event);
	};
}

export async function createRuntimeContext(options: RuntimeContextOptions): Promise<RuntimeContext> {
	// One runtime per app home (INV-11): a second one would write the same desks, sessions and
	// state files with no lock between them. Taken before anything is touched.
	const daemonLock = options.daemonLock ?? (await acquireDaemonLock(options.paths.appHomeDir));
	try {
		initializeDefaultDesk(options.paths);
		return await buildRuntimeContext(options, daemonLock);
	} catch (error) {
		await daemonLock.release();
		throw error;
	}
}

async function buildRuntimeContext(
	options: RuntimeContextOptions,
	daemonLock: FileLockHandle,
): Promise<RuntimeContext> {
	const startServices = options.startServices ?? true;
	const registerSignalHandlers = options.registerSignalHandlers ?? true;
	const { workspaceDir, appHomeDir } = options.paths;
	const runtimeSettingsManager = options.settingsManager ?? new PipiclawSettingsManager(appHomeDir);
	log.configureLogging(runtimeSettingsManager.getLoggingSettings());
	const startedAt = Date.now();
	const cliVersion = readCliVersion();
	const channelRunners = new Map<string, AgentRunner>();
	const sessionResetChains = new Map<string, Promise<void>>();
	const activeTasks = new Set<Promise<void>>();
	/** Channels with a `/stop` watchdog in flight, so a burst of `/stop` starts only one. */
	const stopWatchdogs: IngressDeps["stopWatchdogs"] = new Map();
	let durableDispatch: DurableDispatchService | undefined;
	let shuttingDown = false;
	const executor = options.executor ?? createExecutor();
	const fileStore = options.fileStore ?? createFileStore();
	const dispatch = (event: WakeEvent) => durableDispatch?.dispatch(event) ?? ("not_accepted" as const);

	// The transports this process hosts. A delivered answer is archived through `store`, which is
	// built below: the closure only runs once a turn is under way.
	const transports = createTransportRegistry(
		options.transports ??
			(await loadTransports({
				paths: options.paths,
				stateDir: join(appHomeDir, "state"),
				audit: securityAudit(options.paths),
				archiveBotResponse: (channelId, text) => store.logBotResponse(channelId, text, Date.now().toString()),
			})),
	);
	/** Say something to a channel outside any turn; whether it was delivered. */
	const pushTo = (channelId: string, message: PushMessage): Promise<boolean> =>
		transports.forChannel(channelId)?.push(channelId, message) ?? Promise.resolve(false);

	// `tools.json` is re-read on every driver tick and task-template event trigger — cache the parse
	// behind the file's change token so both `TaskLane` and `EventsWatcher` share one live view.
	let cachedToolsStamp: string | undefined;
	let cachedTasksEnabled = true;
	const tasksToolEnabled = (): boolean => {
		const stamp = fileStamp(getToolsConfigPath(appHomeDir));
		if (stamp !== cachedToolsStamp) {
			cachedToolsStamp = stamp;
			cachedTasksEnabled = loadToolsConfig(appHomeDir).tools.tasks.enabled;
		}
		return cachedTasksEnabled;
	};

	// The one authority on bindings and active desks. `ingress`, `taskLane` and the
	// spawner are resolved lazily by its callbacks: none of them runs before this function returns.
	const deskRuntime: DeskRuntime = new DeskRuntime({
		workspaceDir,
		conversationKindOf: (channelId) => transports.conversationKindOf(channelId),
		recover: async (conversations) => {
			// Repair turns interrupted by the last shutdown/crash before any of these channels takes
			// traffic — a dangling session would 400 against the provider on every attempt until a
			// human ran /new.
			const report = await scanConversationsForInterruptedTurns(conversations, {
				api: defaultModel.api,
				provider: defaultModel.provider,
				model: defaultModel.id,
			});
			if (report.repaired.length > 0) {
				log.logWarn("runtime.recovery.repaired", "Interrupted turns repaired on restart", {
					fields: {
						repaired: report.repaired.length,
						scanned: report.scanned,
						channels: report.repaired.map((r) => r.conversation.channelId),
					},
				});
			}
			if (report.blocked.length > 0) {
				log.logWarn("runtime.recovery.blocked", "Channels with an unrecoverable session will refuse new turns", {
					reason: report.blocked.map((b) => `${b.conversation.channelId}: ${b.reason}`).join("; "),
				});
			}
		},
		createWatcher: (target) => {
			if (options.createEventsWatcher) return options.createEventsWatcher(target);
			const security = loadSecurityConfigWithDiagnostics(appHomeDir).config;
			return createEventsWatcher({
				...target,
				isBound: (channelId) => deskRuntime.isBoundTo(channelId, target.desk),
				isReachable: (channelId) => transports.isReachable(channelId),
				isTasksEnabled: tasksToolEnabled,
				sink: ingress,
				executor,
				commandGuardConfig: security.enabled ? security.commandGuard : undefined,
				historyPath: options.paths.eventHistoryPath,
				dispatch,
				spawnTask: createTaskSpawner({
					pinRepair: async ({ desk, template }) => {
						const cwd = deskRuntime.deskCwd(desk);
						const input = template.repair;
						if (!cwd || !input) throw new Error("Missing repair context.");
						checkRepairPaths(cwd, input, options.paths);
						return pinRepair(executor, cwd, input);
					},
					getDeskDir: (desk) => getDeskDir(workspaceDir, desk),
					wake: () => taskLane.notify(),
					notify: (desk, channelId, text) => deskRuntime.sendFromDesk(desk, channelId, text),
				}),
			});
		},
		send: (channelId, text, deliveryId) => pushTo(channelId, deliveryId ? { text, deliveryId } : { text }),
		isChannelBusy: (channelId) => channelRunners.get(channelId)?.isBusy() ?? false,
		isDeskBusy: (desk, currentCwd) => {
			const runningTask = taskLane?.runningTaskInDesk(desk);
			if (runningTask) return `后台任务 \`${runningTask}\` 正在执行当前步骤`;
			const lease = findConflictingWorkspaceLease(currentCwd, {
				mode: "write",
				deskDir: getDeskDir(workspaceDir, desk),
			});
			if (lease) return `委派 \`${lease.runId}\` 正在占用当前工作目录`;
			return undefined;
		},
		describeChannel: (channelId) => labelOf(channelId),
		releaseRunner: (channelId) => releaseCachedRunner(channelRunners, channelId),
		onBindingChanged: () => channelIndex.noteBindingChanged(),
		onActivated: () => taskLane?.notify(),
	});
	await deskRuntime.load();
	const isBoundTo = (channelId: string, desk: string) => deskRuntime.isBoundTo(channelId, desk);

	const store = new ChannelStore({
		resolveArchiveDir: (channelId) => {
			const resolution = deskRuntime.resolve(channelId);
			return resolution.kind === "bound" ? resolution.conversation.conversationDir : undefined;
		},
	});
	// `workspace/CHANNELS.md`: names every channel id (and shows its desk) so the workspace, the logs
	// and `/desk` stop dealing in `group_cid...`. Writes are debounced internally.
	const channelIndex: ChannelIndex = createChannelIndex({
		workspaceDir,
		getBoundDesk: (channelId) => deskRuntime.boundDesk(channelId),
	});
	await channelIndex.load();
	// How a channel is named to a user: its transport says.
	const labelOf = (channelId: string) => transports.describeChannel(channelId, channelIndex.nameOf(channelId));
	const describeChannel = (desk: string, channelId: string) => ({
		label: labelOf(channelId),
		boundHere: deskRuntime.isBoundTo(channelId, desk),
		reachable: transports.isReachable(channelId),
	});

	const archiveIncomingMessage = async (
		channelId: string,
		message: ArchivedMessage,
		contextLabel: string,
	): Promise<void> => {
		try {
			await store.logMessage(channelId, message);
		} catch (err) {
			log.logWarn("channel.archive.write_failed", "Message archive failed", {
				channelId: channelId,
				reason: errorMessage(err),
				fields: { label: contextLabel },
			});
		}
	};

	let groupArchiveSeq = 0;
	const channelAllowedDesks = new Map<string, readonly string[]>();
	const groupMessenger = createGroupMessenger(transports, {
		nameOf: (id) => channelIndex.nameOf(id),
		archiveBotResponse: (id, text) => store.logBotResponse(id, text, `${Date.now()}.${++groupArchiveSeq}`),
	});
	const groupMessengerFor = (channelId: string) => {
		if (!groupMessenger) return undefined;
		const allowedDesks = () =>
			transports.forChannel(channelId)?.allowedDesksForChannel?.(channelId) ?? channelAllowedDesks.get(channelId);
		return scopeGroupMessenger(groupMessenger, (groupId) => {
			const allowed = allowedDesks();
			if (allowed === undefined) return true;
			const targetDesk = resolvedDesk(deskRuntime.resolve(groupId));
			return targetDesk !== undefined && allowed.includes(targetDesk);
		});
	};

	/** What every runner of a channel shares: the desk's managers, settings and how the channel is named and answered. */
	const runnerPaths = (conversation: DeskConversation, channelId: string): RunnerFactoryPaths => {
		const scopedGroupMessenger = groupMessengerFor(channelId);
		return {
			fileStore,
			executor,
			jobManager: jobs.get(conversation.desk),
			runManager: runs.get(conversation.desk),
			appHomeDir,
			workspaceDir,
			authConfigPath: options.paths.authConfigPath,
			modelsConfigPath: options.paths.modelsConfigPath,
			settingsManager: runtimeSettingsManager,
			onSessionEvent: options.observer,
			describeChannel: (id) => (channelIndex.nameOf(id) ? labelOf(id) : undefined),
			describeConversation: (dir) => {
				const owner = deskRuntime.channelOfConversation(conversation.desk, dir);
				return owner ? labelOf(owner) : undefined;
			},
			// Enables `send_group_message` across DMs, groups, TUI, events and tasks when any transport supports it (spec 077).
			...(scopedGroupMessenger ? { groupMessenger: scopedGroupMessenger } : {}),
			// Enables `send_media`: the file goes out through the transport that owns this channel.
			...(transports.forChannel(channelId)?.sendsMedia === false
				? {}
				: {
						sendMedia: async (id: string, media: OutboundMedia) =>
							(await transports.forChannel(id)?.sendMedia(id, media)) ?? {
								ok: false,
								error: "This channel cannot receive attachments. Tell the user the file's path on the server instead.",
							},
					}),
		};
	};

	/**
	 * The channel's runner, or `undefined` when it is not bound to an available desk — the runtime
	 * never builds a runner (or a directory) for an unbound channel (INV-2).
	 */
	const getRunner = (channelId: string): AgentRunner | undefined => {
		const resolution = deskRuntime.resolve(channelId);
		if (resolution.kind !== "bound") return undefined;
		const { conversation } = resolution;
		const existing = channelRunners.get(channelId);
		if (existing) {
			if (existing.conversation.desk === conversation.desk && existing.conversation.cwd === conversation.cwd) {
				// Re-insert to move this channel to the end (most-recently-used) of the Map's
				// iteration order, which evictIdleRunnersOverCap relies on.
				channelRunners.delete(channelId);
				channelRunners.set(channelId, existing);
				return existing;
			}
			// Keep the in-flight runner reachable for `/stop` and steer until its turn settles; the
			// next call after it finishes replaces it with one built for the updated desk/cwd.
			if (existing.isBusy()) return existing;
			void releaseCachedRunner(channelRunners, channelId);
		}

		runtimeSettingsManager.reload();
		const runner = createRunner(conversation, { ...runnerPaths(conversation, channelId), getTaskControl });
		channelRunners.set(channelId, runner);
		void evictIdleRunnersOverCap(channelRunners);
		return runner;
	};

	const isShuttingDown = (): boolean => shuttingDown;
	const getDurableDispatch = (): DurableDispatchService | undefined => durableDispatch;
	// `jobs`/`runs`/`taskLane` are declared further down; these closures resolve them lazily.
	const getJobs = (): JobRuntime => jobs;
	const getRuns = (): SubAgentRuntime => runs;
	const getTaskControl = (): TaskControl | undefined => taskLane;

	const ingress = createIngress({
		requestExecution: createRequestExecution({
			workspaceDir,
			runners: channelRunners,
			activeTasks,
			transports,
			store,
			isShuttingDown,
			createRunner: (conversation) =>
				createRunner(conversation, {
					profile: { kind: "request" },
					executor,
					jobManager: jobs.get(conversation.desk),
					runManager: runs.get(conversation.desk),
					appHomeDir,
					workspaceDir,
					authConfigPath: options.paths.authConfigPath,
					modelsConfigPath: options.paths.modelsConfigPath,
					settingsManager: runtimeSettingsManager,
					onSessionEvent: options.observer,
				}),
		}),
		options,
		transports,
		store,
		channelRunners,
		sessionResetChains,
		activeTasks,
		stopWatchdogs,
		channelIndex,
		archiveIncomingMessage,
		getRunner,
		resolveChannel: (channelId) => deskRuntime.resolve(channelId),
		ensureBinding: (channelId, desk) => deskRuntime.ensureDefaultBinding(channelId, desk),
		unbind: (channelId) => deskRuntime.unbind(channelId),
		deskPort: (channelId) => ({
			list: () => deskRuntime.listDeskItems(channelId, labelOf),
			channelIndexPath: join(workspaceDir, CHANNELS_INDEX_FILENAME),
			create: (name, cwd) => deskRuntime.create(name, cwd),
			bind: (name) => deskRuntime.bind(channelId, name),
			cwd: (input) => deskRuntime.cwd(channelId, input),
			archive: (name) => deskRuntime.archive(channelId, name),
			unarchive: (name) => deskRuntime.unarchive(name),
		}),
		describeChannel,
		cliVersion,
		startedAt,
		isShuttingDown,
		getDurableDispatch,
		getJobs,
		getRuns,
		getTaskControl,
		pushTo,
		noteChannelAllowedDesks: (channelId, allowedDesks) => {
			if (allowedDesks === undefined) channelAllowedDesks.delete(channelId);
			else channelAllowedDesks.set(channelId, allowedDesks);
		},
	});

	const dispatchStateDir = join(appHomeDir, "state", "dispatch");
	durableDispatch = new DurableDispatchService({
		intervalMs: options.dispatchIntervalMs,
		stateDir: dispatchStateDir,
		bot: ingress,
		isReachable: (channelId) => transports.isReady(channelId),
		// A structured wake that keeps failing before it can mark itself complete would otherwise
		// redeliver forever. Surface it once instead of looping silently; the record stays on disk
		// for inspection until a human clears it. Like every background notice, only to a channel
		// still bound to the wake's desk (D7).
		onExhausted: async (record) => {
			log.logEvent("warn", "dispatch.exhausted", "Dispatch exhausted", {
				ctx: { channelId: record.event.channelId },
				details: record.event.text.slice(0, 500),
				fields: { dispatchId: record.id, deliveries: record.deliveries, producer: record.event.producer },
			});
			await deskRuntime.sendFromDesk(
				record.event.desk,
				record.event.channelId,
				renderDispatchExhaustedNotice(record, dispatchStateDir),
			);
		},
	});
	// Background jobs and delegation runs are owned per desk (spec 058, D15); their completion wakes
	// pass the producer-side binding check before they are dispatched.
	const jobs = createJobRuntime(executor, {
		fileStore,
		jobsStateDir: join(appHomeDir, "state", "jobs"),
		workspaceDir,
		dispatch,
		isBoundTo,
		onTaskInput: (desk, taskId) => taskLane.inputAvailable(desk, taskId),
		...(options.jobSweepIntervalMs ? { sweepIntervalMs: options.jobSweepIntervalMs } : {}),
	});
	const runs = createSubAgentRuntime({
		adoptedCheckIntervalMs: options.adoptedRunCheckIntervalMs,
		stateDir: join(appHomeDir, "state", "subagent-runs"),
		workspaceDir,
		dispatch,
		isBoundTo,
		onTaskInput: (desk, taskId) => taskLane.inputAvailable(desk, taskId),
		// A best-effort out-of-band notice, independent of the completion wake. `notices: "off"`
		// (settings.json) restores the silent behavior.
		notify: (desk, channelId, notice) => {
			const level = runtimeSettingsManager.getDelegationSettings().notices;
			if (level === "off") return;
			if (level === "settled" && notice.kind === "progress") return;
			// Group chats stay quiet for routine delegation progress/completion chatter; stalls & failures still surface.
			if (
				transports.conversationKindOf(channelId) === "group" &&
				(notice.kind === "progress" ||
					(notice.kind === "settled" && (notice.status === "completed" || notice.status === "cancelled")))
			) {
				return;
			}
			const text = renderRunNotice(notice);
			if (text) void deskRuntime.sendFromDesk(desk, channelId, text);
		},
		ledger: getUsageLedger(),
		store,
	});
	// Producers can complete during restore; construct their scoped consumer before observing them.
	const taskLane = new TaskLane({
		checkRepairPaths: (cwd, input) => checkRepairPaths(cwd, input, options.paths),
		proposeRepair: (request) =>
			proposeRepair(request, {
				authConfigPath: options.paths.authConfigPath,
				modelsConfigPath: options.paths.modelsConfigPath,
				settingsManager: runtimeSettingsManager,
			}),
		getActiveDesks: () => deskRuntime.activeDesks(),
		getDeskDir: (desk) => getDeskDir(workspaceDir, desk),
		getDeskCwd: (desk) => deskRuntime.deskCwd(desk),
		isBoundTo,
		onDeskIdle: (desk) => void deskRuntime.reconcileActivity(desk),
		isReachable: (channelId) => transports.isReachable(channelId),
		// One runner per executing task, built from its desk's conversation record even when the
		// report channel is currently bound to another desk (Direction 1.2).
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
		onStep: options.onTaskStep,
	});

	// Admission (bot.start() below) must not open until every persisted job and run is back in
	// memory, and restore is independent of bindings (D6): a dormant desk's runs still settle.
	await jobs.restore();
	await runs.restore();
	runs.start();
	// Activation repairs each bound desk's conversations before its channels can take traffic.
	await deskRuntime.activateBound();

	const memoryMaintenanceScheduler = options.createMemoryMaintenanceScheduler
		? options.createMemoryMaintenanceScheduler()
		: new MemoryMaintenanceScheduler({
				appHomeDir,
				getConversations: () => deskRuntime.boundConversations(),
				// Conversations active this boot reuse their runner's in-memory context; every other one
				// gets a lightweight disk-backed context instead of resurrecting a full runner.
				getRuntimeContext: async (conversation) => {
					const runner = channelRunners.get(conversation.channelId);
					if (
						runner &&
						runner.conversation.desk === conversation.desk &&
						runner.conversation.cwd === conversation.cwd
					) {
						return runner.getMemoryMaintenanceContext();
					}
					return loadDetachedMaintenanceContext({
						conversation,
						workspaceDir,
						authConfigPath: options.paths.authConfigPath,
						modelsConfigPath: options.paths.modelsConfigPath,
						settingsManager: runtimeSettingsManager,
					});
				},
				getReflectRuntime: () =>
					loadDeskReflectRuntime({
						workspaceDir,
						authConfigPath: options.paths.authConfigPath,
						modelsConfigPath: options.paths.modelsConfigPath,
						settingsManager: runtimeSettingsManager,
					}),
				isChannelActive: (channelId) => channelRunners.get(channelId)?.isBusy() ?? false,
				getSettings: () => {
					runtimeSettingsManager.reload();
					return { memoryMaintenance: runtimeSettingsManager.getMemoryMaintenanceSettings() };
				},
				intervalMs: options.memoryMaintenanceSchedulerIntervalMs,
			});

	const shutdownWithReason = createShutdown({
		taskLane,
		getDurableDispatch,
		memoryMaintenanceScheduler,
		deskRuntime,
		runs,
		jobs,
		transports,
		ingress,
		store,
		channelIndex,
		channelRunners,
		activeTasks,
		flushCredentials: () => flushModelCredentials(options.paths.authConfigPath),
		markShuttingDown: () => {
			shuttingDown = true;
		},
		releaseDaemonLock: () => daemonLock.release(),
	});

	if (registerSignalHandlers) {
		process.once("SIGINT", () => {
			void shutdownWithReason("SIGINT").finally(() => {
				process.exit(0);
			});
		});

		process.once("SIGTERM", () => {
			void shutdownWithReason("SIGTERM").finally(() => {
				process.exit(0);
			});
		});
	}

	if (startServices) {
		try {
			await transports.startAll(ingress);
			deskRuntime.startServices();
			memoryMaintenanceScheduler.start();
			taskLane.start();
			durableDispatch.start();
		} catch (error) {
			await shutdownWithReason("manual").catch(() => undefined);
			throw error;
		}
	}

	return {
		ingress,
		transports,
		jobs,
		runs,
		desks: deskRuntime,
		store,
		taskLane,
		memoryMaintenance: memoryMaintenanceScheduler,
		shutdown: shutdownWithReason,
	};
}

export async function bootstrap(argv: string[], options: BootstrapOptions = {}): Promise<AppContext> {
	const io = options.io ?? console;
	const paths = options.paths ?? DEFAULT_BOOTSTRAP_PATHS;
	const registerSignalHandlers = options.registerSignalHandlers ?? true;
	const startServices = options.startServices ?? true;
	// Consume our private launch handshake flag immediately so tools/subagents never inherit it.
	const notifyStartIpc = process.env[DAEMON_START_IPC_ENV] === "1";
	if (notifyStartIpc) delete process.env[DAEMON_START_IPC_ENV];

	parseArgs(argv, paths, io);
	const bootstrapResult = bootstrapAppHome(paths);
	printBootstrapSummary(bootstrapResult, io, paths);

	let daemonLock: FileLockHandle | undefined;
	try {
		daemonLock = await acquireDaemonLock(paths.appHomeDir);
	} catch (error) {
		if (!(error instanceof StartupRefusal)) throw error;
		io.error(error.message);
		throw new BootstrapExitError(1);
	}

	let readiness: ModelReadiness | undefined;
	if (startServices || options.interactive !== undefined) {
		const interactive =
			options.interactive ??
			(startServices && options.io === undefined && process.stdin.isTTY === true && process.stderr.isTTY === true);
		try {
			readiness = await ensureModelOnboarding({
				paths,
				io,
				interactive,
				confirmLogin: options.confirmModelLogin,
				performLogin: options.performModelLogin,
			});
		} catch (error) {
			await daemonLock.release();
			throw error;
		}
	}

	let settingsManager: PipiclawSettingsManager;
	try {
		({ settingsManager } = prepareAppServices(paths));
	} catch (error) {
		await daemonLock.release();
		throw error;
	}

	log.logStartup(paths.workspaceDir);
	let runtime: RuntimeContext;
	try {
		runtime = await createRuntimeContext({
			paths,
			daemonLock,
			...(options.transports ? { transports: options.transports } : {}),
			registerSignalHandlers,
			startServices,
			settingsManager,
		});
	} catch (error) {
		await daemonLock.release().catch(() => undefined);
		if (!(error instanceof StartupRefusal)) throw error;
		io.error(error.message);
		throw new BootstrapExitError(1);
	}

	if (startServices) {
		const transportNames = runtime.transports.all().map((transport) => transport.name);
		printStartupReadySummary(io, paths, transportNames, readiness);
		if (notifyStartIpc && process.connected && typeof process.send === "function") {
			const warnings: string[] = [];
			if (readiness?.modelsError) {
				warnings.push(`models.json 加载异常：${readiness.modelsError}`);
			} else if (readiness && !readiness.ready) {
				warnings.push(
					`尚未检测到可用模型凭据，请执行 \`${paths.appName} auth login\` 或配置 ${paths.modelsConfigPath}`,
				);
			}
			const message: DaemonReadyMessage = {
				type: DAEMON_READY_IPC_TYPE,
				pid: process.pid,
				transports: transportNames,
				...(warnings.length > 0 ? { warnings } : {}),
			};
			try {
				await new Promise<void>((resolve) => {
					process.send?.(message, undefined, undefined, () => resolve());
				});
				if (process.connected) process.disconnect?.();
			} catch {
				// Parent may have timed out or been cancelled; the daemon itself is healthy and keeps running.
			}
		}
	}

	return {
		store: runtime.store,
		shutdown: async () => {
			await runtime.shutdown("manual");
		},
	};
}

/** A runtime started inside the terminal process (spec 061, D26). */
export interface EmbeddedRuntime {
	/** Shut the runtime down in the daemon's order and release the app home. */
	stop(): Promise<void>;
}

/**
 * Start the runtime for `pipiclaw tui` when no daemon is running: only the Web API's local socket
 * is switched on (the terminal is its client), whatever `channel.json` says. Returns `undefined`
 * when another process already holds the app home — a daemon is running and the terminal should
 * connect to it. The lock is taken exactly once and handed to the runtime.
 */
export async function bootstrapEmbedded(paths: BootstrapPaths, io: BootstrapIO): Promise<EmbeddedRuntime | undefined> {
	printBootstrapSummary(bootstrapAppHome(paths), io, paths);
	const lock = await tryAcquireDaemonLock(paths.appHomeDir, "embedded");
	if (lock.kind === "held") return undefined;
	// The full-screen terminal owns stdout: the runtime logs to its file sink only.
	log.setConsoleLoggingEnabled(false);
	let runtime: RuntimeContext;
	try {
		const { settingsManager } = prepareAppServices(paths);
		log.logStartup(paths.workspaceDir);
		const { WebApiTransport } = await import("../webapi/transport.js");
		runtime = await createRuntimeContext({
			paths,
			daemonLock: lock.handle,
			transports: [
				new WebApiTransport({
					config: { socket: true, keys: [] },
					stateDir: join(paths.appHomeDir, "state", "webapi"),
					audit: securityAudit(paths),
				}),
			],
			registerSignalHandlers: false,
			startServices: true,
			settingsManager,
		});
	} catch (error) {
		await lock.handle.release().catch(() => undefined);
		throw error;
	}
	return { stop: () => runtime.shutdown("manual") };
}
