/**
 * L12 implementation of `WebConsolePort` connecting `/v1/console/*` routes to the daemon runtime.
 *
 * Read-only methods (`listDesks`, `getConversationRuntime`, `listAvailableModels`, `getUsage`)
 * never instantiate an `AgentRunner` or make LLM requests; mutating/deep-inspection methods
 * (`updateConversationRuntime`, `getConversationContext`, `compactSession`, `reloadSession`)
 * bind the channel if needed and operate through the channel's `AgentRunner`.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { preserveMemoryBeforeNewSession } from "../agent/maintenance-context.js";
import { buildPassiveContextSnapshot } from "../agent/session/runtime-control.js";
import type { AgentRunner, TurnPhase } from "../agent/types.js";
import type { BootstrapPaths } from "../app/home.js";
import {
	createBranchedActiveSession,
	createFreshActiveSession,
	hasSessionEntry,
} from "../channel/active-session-store.js";
import { THINKING_LEVEL_VALUES } from "../config/schema.js";
import type { PipiclawSettingsManager } from "../config/settings.js";
import { loadToolsConfig } from "../config/tools.js";
import { DEFAULT_DESK, getDeskDir, isDeskName, normalizeDeskName } from "../desk/paths.js";
import { listDesks } from "../desk/registry.js";
import type { JobRuntime } from "../jobs/runtime.js";
import type { McpManagerPort } from "../mcp/types.js";
import { retireModelRuntime } from "../models/credential-work.js";
import { formatModelReference } from "../models/reference.js";
import { createModelRuntime, resolveInitialModel, wrapModelRegistry } from "../models/runtime.js";
import { loadSecurityConfigWithDiagnostics } from "../security/config.js";
import { fileStamp } from "../shared/format.js";
import { parseJsoncStrict } from "../shared/jsonc.js";
import { errorMessage } from "../shared/text-utils.js";
import { isPlainObject } from "../shared/type-guards.js";
import type { SubAgentRuntime } from "../subagents/run-registry.js";
import { readActiveTasks } from "../tasks/contract.js";
import { getUsageLedger } from "../usage/ledger.js";
import { usageWindows } from "../usage/render.js";
import type {
	ConsoleContextReport,
	ConsoleDeskSummary,
	ConsoleGlobalEvent,
	ConsoleModelsCatalog,
	ConsoleRuntimeSnapshot,
	ConsoleUsageReport,
	WebConsolePort,
} from "../webapi/console/port.js";
import type { WebConsoleReviewPort } from "../webapi/console/review-port.js";
import { badRequest, conflict, forbidden } from "../webapi/errors.js";
import { executeConsoleImmediateCommand, readTailContextTokens } from "./console-commands.js";
import { generateConsoleConversationTitle } from "./console-naming.js";
import { getTaskLaneForReviewPort } from "./console-review-port.js";
import type { DeskRuntime } from "./desk-runtime.js";
import type { TransportRegistry } from "./transports.js";

export interface RuntimeConsolePortDeps {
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
	jobs: JobRuntime;
	runs: SubAgentRuntime;
	mcpManager?: McpManagerPort;
	transports: TransportRegistry;
	cliVersion: string;
	startedAt?: number;
	webEnabled: boolean;
	review?: WebConsoleReviewPort;
	settings?: WebConsolePort["settings"];
}

export interface RuntimeConsolePort extends WebConsolePort {
	emitEvent(event: ConsoleGlobalEvent): void;
}

export function createLazyWebConsolePort(getPort: () => WebConsolePort | undefined): WebConsolePort {
	const pendingListeners = new Set<{
		listener: (event: ConsoleGlobalEvent) => void;
		unsubscribe?: () => void;
	}>();
	const flushPending = (): WebConsolePort | undefined => {
		const port = getPort();
		if (!port || pendingListeners.size === 0) return port;
		for (const entry of [...pendingListeners]) {
			entry.unsubscribe = port.subscribeConsoleEvents(entry.listener);
			pendingListeners.delete(entry);
		}
		return port;
	};
	const requirePort = (): WebConsolePort => {
		const port = flushPending();
		if (!port) throw new Error("Web Console runtime port is not ready yet.");
		return port;
	};
	return {
		get settings() {
			return flushPending()?.settings;
		},
		get review(): WebConsoleReviewPort | undefined {
			return flushPending()?.review;
		},
		listDesks: (allowedDesks) => requirePort().listDesks(allowedDesks),
		createDesk: (name, cwd) => requirePort().createDesk(name, cwd),
		setDeskCwd: (desk, cwd) => requirePort().setDeskCwd(desk, cwd),
		archiveDesk: (desk) => requirePort().archiveDesk(desk),
		unarchiveDesk: (desk) => requirePort().unarchiveDesk(desk),
		resolveChannelDesk: (channelId) => flushPending()?.resolveChannelDesk(channelId),
		bindChannelDesk: (channelId, desk, allowedDesks) => requirePort().bindChannelDesk(channelId, desk, allowedDesks),
		getTurnPhase: (channelId) => flushPending()?.getTurnPhase(channelId) ?? "idle",
		getConversationRuntime: (channelId, allowedDesks) =>
			requirePort().getConversationRuntime(channelId, allowedDesks),
		getConversationContext: (channelId, allowedDesks) =>
			requirePort().getConversationContext(channelId, allowedDesks),
		listAvailableModels: () => requirePort().listAvailableModels(),
		updateConversationRuntime: (channelId, patch, allowedDesks) =>
			requirePort().updateConversationRuntime(channelId, patch, allowedDesks),
		startNewSession: (channelId, allowedDesks) => requirePort().startNewSession(channelId, allowedDesks),
		forkChannelSession: (input) => {
			const port = requirePort();
			if (!port.forkChannelSession) throw new Error("Conversation fork is not supported.");
			return port.forkChannelSession(input);
		},
		rewindChannelSession: (input) => {
			const port = requirePort();
			if (!port.rewindChannelSession) throw new Error("Conversation rewind is not supported.");
			return port.rewindChannelSession(input);
		},
		compactSession: (channelId, instructions, allowedDesks) =>
			requirePort().compactSession(channelId, instructions, allowedDesks),
		reloadSession: (channelId, allowedDesks) => requirePort().reloadSession(channelId, allowedDesks),
		reloadAllSessions: () => {
			const port = requirePort();
			return port.reloadAllSessions
				? port.reloadAllSessions()
				: Promise.resolve({ reloaded: 0, deferred: 0, warnings: [] });
		},
		executeImmediateCommand: (channelId, text, allowedDesks) => {
			const port = requirePort();
			return port.executeImmediateCommand
				? port.executeImmediateCommand(channelId, text, allowedDesks)
				: Promise.resolve({ handled: false });
		},
		getUsage: (query) => requirePort().getUsage(query),
		resolveDeskPaths: (desk) => flushPending()?.resolveDeskPaths(desk),
		getSecurityConfig: () => requirePort().getSecurityConfig(),
		getCapabilities: () =>
			flushPending()?.getCapabilities() ?? { dingtalkEnabled: false, webEnabled: false, version: "0.0.0" },
		getInstanceInfo: () => flushPending()?.getInstanceInfo?.(),
		isAutoTitleEnabled: () => flushPending()?.isAutoTitleEnabled?.() ?? true,
		generateConversationTitle: (input) => {
			const port = flushPending();
			return port?.generateConversationTitle ? port.generateConversationTitle(input) : Promise.resolve(undefined);
		},
		subscribeConsoleEvents: (listener) => {
			const port = flushPending();
			if (port) return port.subscribeConsoleEvents(listener);
			// Retain subscriptions registered before the backing port exists so SSE streams never drop events silently.
			const entry: { listener: (event: ConsoleGlobalEvent) => void; unsubscribe?: () => void } = { listener };
			pendingListeners.add(entry);
			return () => {
				if (entry.unsubscribe) {
					entry.unsubscribe();
					entry.unsubscribe = undefined;
				} else {
					pendingListeners.delete(entry);
				}
			};
		},
	};
}

function countActiveDesksSync(workspaceDir: string): number {
	try {
		let count = 0;
		for (const entry of readdirSync(workspaceDir, { withFileTypes: true })) {
			if (!entry.isDirectory() || !entry.name.startsWith("desk-")) continue;
			try {
				const raw = readFileSync(join(workspaceDir, entry.name, "desk.json"), "utf8");
				const parsed = JSON.parse(raw) as { archivedAt?: unknown };
				if (parsed && typeof parsed === "object" && parsed.archivedAt) continue;
			} catch {
				// Missing or unreadable desk.json counts as active (matches default desk behavior).
			}
			count += 1;
		}
		return count;
	} catch {
		return 0;
	}
}

export function createRuntimeConsolePort(deps: RuntimeConsolePortDeps): RuntimeConsolePort {
	const listeners = new Set<(event: ConsoleGlobalEvent) => void>();
	const bootTime = deps.startedAt ?? Date.now();
	let cachedAutoTitleStamp: string | undefined;
	let cachedAutoTitleEnabled = deps.webEnabled;

	const isAutoTitleEnabled = (): boolean => {
		const configPath = deps.paths.configPath;
		const stamp = fileStamp(configPath);
		if (stamp === cachedAutoTitleStamp) return cachedAutoTitleEnabled;
		cachedAutoTitleStamp = stamp;
		if (!stamp) {
			cachedAutoTitleEnabled = deps.webEnabled;
			return cachedAutoTitleEnabled;
		}
		try {
			const parsed: unknown = parseJsoncStrict(readFileSync(configPath, "utf8"));
			const channels = isPlainObject(parsed) && isPlainObject(parsed.channels) ? parsed.channels : undefined;
			const web = channels && isPlainObject(channels.web) ? channels.web : undefined;
			cachedAutoTitleEnabled = web?.enabled !== false && web?.autoTitle !== false;
		} catch {
			cachedAutoTitleEnabled = false;
		}
		return cachedAutoTitleEnabled;
	};

	const emitEvent = (event: ConsoleGlobalEvent): void => {
		for (const listener of [...listeners]) {
			try {
				listener(event);
			} catch {
				// Ignore individual subscriber errors.
			}
		}
	};

	const backgroundCountsForDesk = async (desk: string, deskDir: string) => {
		const openTasks = (await readActiveTasks(join(deskDir, "tasks")).catch(() => [])).filter(
			(entry) => !entry.fields.outcome,
		);
		const waitingDecisionTasks = openTasks.filter(
			(entry) =>
				entry.fields.state === "paused" ||
				(entry.fields.state === "waiting" && entry.fields.waiting?.kind === "user"),
		).length;
		const runningRuns = deps.runs.get(desk).runningCount();
		const deskJobs = await deps.jobs.get(desk).list();
		const runningJobs = deskJobs.filter((job) => job.status === "running").length;
		return {
			activeTasks: openTasks.length,
			waitingDecisionTasks,
			runningRuns,
			runningJobs,
		};
	};

	const ensureBoundConversation = async (channelId: string, allowedDesks?: readonly string[]) => {
		let resolution = deps.deskRuntime.resolve(channelId);
		if (resolution.kind === "unbound") {
			const targetDesk = allowedDesks?.[0] ?? DEFAULT_DESK;
			await deps.deskRuntime.ensureDefaultBinding(channelId, targetDesk);
			resolution = deps.deskRuntime.resolve(channelId);
		}
		if (resolution.kind !== "bound") {
			throw conflict("desk_unavailable", `Conversation desk is unavailable (${resolution.kind}).`);
		}
		if (allowedDesks && !allowedDesks.includes(resolution.conversation.desk)) {
			throw forbidden("desk_not_allowed", `This key may not access desk "${resolution.conversation.desk}".`);
		}
		return resolution.conversation;
	};

	const getTurnPhase = (channelId: string): TurnPhase => {
		return deps.channelRunners.get(channelId)?.getTurnStatus().phase ?? "idle";
	};

	return {
		settings: deps.settings,
		...(deps.review ? { review: deps.review } : {}),
		emitEvent,
		async listDesks(allowedDesks): Promise<ConsoleDeskSummary[]> {
			const summaries = await listDesks(deps.paths.workspaceDir);
			const bindings = deps.deskRuntime.bindingTable();
			const channelCountByDesk = new Map<string, number>();
			for (const binding of Object.values(bindings)) {
				channelCountByDesk.set(binding.desk, (channelCountByDesk.get(binding.desk) ?? 0) + 1);
			}
			const visible = allowedDesks ? summaries.filter((summary) => allowedDesks.includes(summary.name)) : summaries;
			return Promise.all(
				visible.map(async (summary): Promise<ConsoleDeskSummary> => {
					const bg =
						summary.availability === "available"
							? await backgroundCountsForDesk(summary.name, summary.deskDir)
							: { activeTasks: 0, waitingDecisionTasks: 0, runningRuns: 0, runningJobs: 0 };
					return {
						name: summary.name,
						deskDir: summary.deskDir,
						cwd: summary.record?.cwd ?? summary.deskDir,
						...(summary.record?.cwd ? { customCwd: summary.record.cwd } : {}),
						archived: Boolean(summary.record?.archivedAt),
						...(summary.record?.archivedAt ? { archivedAt: summary.record.archivedAt } : {}),
						availability: summary.availability,
						...(summary.reason ? { reason: summary.reason } : {}),
						boundChannels: channelCountByDesk.get(summary.name) ?? 0,
						...bg,
					};
				}),
			);
		},

		async createDesk(name, cwd) {
			const outcome = await deps.deskRuntime.create(name, cwd);
			if (outcome.kind === "created") {
				emitEvent({ type: "desk.updated", desk: outcome.record.name, reason: "created" });
			}
			return outcome;
		},

		async setDeskCwd(desk, cwd) {
			const outcome = await deps.deskRuntime.setCwdByDesk(desk, cwd === null ? { reset: true } : { cwd });
			if (outcome.kind === "ok") {
				emitEvent({ type: "desk.updated", desk: outcome.desk, reason: "cwd" });
			}
			return outcome;
		},

		async archiveDesk(desk) {
			const outcome = await deps.deskRuntime.archive(undefined, desk);
			if (outcome.kind === "archived") {
				emitEvent({ type: "desk.updated", desk: outcome.desk, reason: "archived" });
			}
			return outcome;
		},

		async unarchiveDesk(desk) {
			const outcome = await deps.deskRuntime.unarchive(desk);
			if (outcome.kind === "unarchived") {
				emitEvent({ type: "desk.updated", desk: outcome.desk, reason: "unarchived" });
			}
			return outcome;
		},

		resolveChannelDesk(channelId) {
			const resolution = deps.deskRuntime.resolve(channelId);
			if (resolution.kind !== "bound") return undefined;
			return {
				desk: resolution.conversation.desk,
				deskDir: resolution.conversation.deskDir,
				cwd: resolution.conversation.cwd,
			};
		},

		async bindChannelDesk(channelId, desk, allowedDesks) {
			const normalized = normalizeDeskName(desk);
			if (allowedDesks && !allowedDesks.includes(normalized)) {
				return { kind: "forbidden", desk: normalized };
			}
			const outcome = await deps.deskRuntime.bind(channelId, desk);
			if (outcome.kind === "bound") {
				emitEvent({ type: "desk.updated", desk: outcome.desk, reason: "binding" });
			}
			return outcome;
		},

		getTurnPhase,

		async getConversationRuntime(channelId, allowedDesks): Promise<ConsoleRuntimeSnapshot> {
			const resolution = deps.deskRuntime.resolve(channelId);
			const desk = resolution.kind === "bound" ? resolution.conversation.desk : (allowedDesks?.[0] ?? DEFAULT_DESK);
			if (allowedDesks && !allowedDesks.includes(desk)) {
				throw forbidden("desk_not_allowed", `This key may not access desk "${desk}".`);
			}
			const deskDir =
				resolution.kind === "bound" ? resolution.conversation.deskDir : getDeskDir(deps.paths.workspaceDir, desk);
			const cwd =
				resolution.kind === "bound" ? resolution.conversation.cwd : (deps.deskRuntime.deskCwd(desk) ?? deskDir);

			const background = await backgroundCountsForDesk(desk, deskDir);
			const runner = deps.channelRunners.get(channelId);
			const status = runner?.getStatusSnapshot();
			if (runner && status) {
				const turnStatus = runner.getTurnStatus();
				return {
					channelId,
					desk,
					deskDir,
					cwd,
					model: status.model,
					modelConfigured: status.modelConfigured ?? true,
					thinkingLevel: status.thinkingLevel,
					availableThinkingLevels: status.availableThinkingLevels ?? [...THINKING_LEVEL_VALUES],
					...(status.contextTokens !== undefined ? { contextTokens: status.contextTokens } : {}),
					contextWindow: status.contextWindow,
					...(status.fallback ? { fallback: status.fallback } : {}),
					turnPhase: turnStatus.phase,
					stopRequested: turnStatus.stopRequested,
					isCompacting: runner.isCompacting(),
					activeRunner: true,
					...(status.cacheHitRate !== undefined ? { cacheHitRate: status.cacheHitRate } : {}),
					background,
				};
			}

			// Pure read-only fallback when no live AgentRunner exists for this channel yet.
			deps.settingsManager.reload();
			const [runtime, coldContextTokens] = await Promise.all([
				createModelRuntime({
					authConfigPath: deps.paths.authConfigPath,
					modelsConfigPath: deps.paths.modelsConfigPath,
				}),
				resolution.kind === "bound"
					? readTailContextTokens(resolution.conversation.conversationDir).catch(() => undefined)
					: Promise.resolve(undefined),
			]);
			try {
				const registry = wrapModelRegistry(runtime);
				const available = registry.getAvailable();
				const initial = resolveInitialModel(registry, deps.settingsManager, runtime);
				const configured = available.some((m) => m.provider === initial.provider && m.id === initial.id);
				const defaultThinking = deps.settingsManager.getDefaultThinkingLevel() ?? "medium";
				return {
					channelId,
					desk,
					deskDir,
					cwd,
					model: formatModelReference(initial),
					modelConfigured: configured,
					thinkingLevel: initial.reasoning ? defaultThinking : "off",
					availableThinkingLevels: initial.reasoning ? [...THINKING_LEVEL_VALUES] : ["off"],
					...(coldContextTokens !== undefined ? { contextTokens: coldContextTokens } : {}),
					contextWindow: initial.contextWindow || 200_000,
					turnPhase: "idle",
					stopRequested: false,
					isCompacting: false,
					activeRunner: false,
					background,
				};
			} finally {
				await retireModelRuntime(runtime);
			}
		},

		async getConversationContext(channelId, allowedDesks): Promise<ConsoleContextReport> {
			const resolution = deps.deskRuntime.resolve(channelId);
			const desk = resolution.kind === "bound" ? resolution.conversation.desk : (allowedDesks?.[0] ?? DEFAULT_DESK);
			if (allowedDesks && !allowedDesks.includes(desk)) {
				throw forbidden("desk_not_allowed", `This key may not access desk "${desk}".`);
			}
			const live = deps.channelRunners.get(channelId);
			if (live?.getContextSnapshot) {
				return live.getContextSnapshot();
			}
			const deskDir =
				resolution.kind === "bound" ? resolution.conversation.deskDir : getDeskDir(deps.paths.workspaceDir, desk);
			const cwd =
				resolution.kind === "bound" ? resolution.conversation.cwd : (deps.deskRuntime.deskCwd(desk) ?? deskDir);
			return buildPassiveContextSnapshot({
				appHomeDir: deps.paths.appHomeDir,
				workspaceDir: deps.paths.workspaceDir,
				authConfigPath: deps.paths.authConfigPath,
				modelsConfigPath: deps.paths.modelsConfigPath,
				desk,
				deskDir,
				cwd,
				channelId,
				settingsManager: deps.settingsManager,
				jobManager: deps.jobs.get(desk),
				runManager: deps.runs.get(desk),
				mcpManager: deps.mcpManager,
				hasSendMedia: Boolean(deps.transports.forChannel(channelId)?.sendsMedia),
				hasPrivateInput: Boolean(deps.transports.privateInputFor(channelId)),
				hasGroupMessenger: deps.transports.all().some((t) => t.sendGroupMessage !== undefined),
				triggerEndpoints: deps.transports.triggerEndpoints(),
			});
		},

		async listAvailableModels(): Promise<ConsoleModelsCatalog> {
			deps.settingsManager.reload();
			const runtime = await createModelRuntime({
				authConfigPath: deps.paths.authConfigPath,
				modelsConfigPath: deps.paths.modelsConfigPath,
			});
			try {
				const registry = wrapModelRegistry(runtime);
				const available = registry.getAvailable();
				const models = available
					.map((model) => ({
						ref: formatModelReference(model),
						provider: model.provider,
						id: model.id,
						name: model.name || model.id,
						reasoning: Boolean(model.reasoning),
						vision: Array.isArray(model.input) && model.input.includes("image"),
						contextWindow: model.contextWindow || 200_000,
						configured: true,
					}))
					.sort((a, b) => a.ref.localeCompare(b.ref));
				return {
					defaultModel: deps.settingsManager.getDefaultModelReference(),
					automaticModel: available.length
						? formatModelReference(resolveInitialModel(registry, undefined, runtime))
						: null,
					defaultThinking: deps.settingsManager.getDefaultThinkingLevel() ?? "medium",
					availableThinkingLevels: [...THINKING_LEVEL_VALUES],
					models,
				};
			} finally {
				await retireModelRuntime(runtime);
			}
		},

		async updateConversationRuntime(channelId, patch, allowedDesks): Promise<ConsoleRuntimeSnapshot> {
			await ensureBoundConversation(channelId, allowedDesks);
			const runner = deps.getRunner(channelId);
			if (!runner?.updateRuntimeSettings) {
				throw conflict("runner_unavailable", "Unable to initialize session for this conversation.");
			}
			if (runner.isBusy()) {
				throw conflict("conversation_busy", "Cannot switch model or thinking level while a turn is running.");
			}
			try {
				await runner.updateRuntimeSettings(patch);
			} catch (error) {
				const message = errorMessage(error);
				if (message.includes("busy")) throw conflict("conversation_busy", message);
				throw badRequest("invalid_value", message);
			}
			return this.getConversationRuntime(channelId, allowedDesks);
		},

		async startNewSession(channelId, allowedDesks): Promise<{ sessionId: string }> {
			const conversation = await ensureBoundConversation(channelId, allowedDesks);
			if (deps.resetChannelSession) {
				const outcome = await deps.resetChannelSession(channelId, allowedDesks);
				if (outcome.kind === "ok") return { sessionId: outcome.sessionId };
				if (outcome.kind === "forbidden") {
					throw forbidden("desk_forbidden", `Not authorized for desk "${outcome.desk}".`);
				}
				if (outcome.kind === "shutting_down") {
					throw conflict("server_shutting_down", "Server is shutting down.");
				}
				throw conflict("runner_unavailable", "Conversation is no longer bound to a usable desk.");
			}
			await preserveMemoryBeforeNewSession(conversation);
			const result = await createFreshActiveSession(conversation.conversationDir, conversation.cwd);
			const oldRunner = deps.channelRunners.get(channelId);
			if (oldRunner) {
				deps.channelRunners.delete(channelId);
				try {
					oldRunner.retireForNewSession();
				} catch {
					// Active session pointer is already committed; best-effort cleanup.
				}
			}
			return { sessionId: result.sessionId };
		},

		async forkChannelSession({ targetChannelId, desk, contextRef, allowedDesks }) {
			const normalizedDesk = normalizeDeskName(desk);
			if (!isDeskName(normalizedDesk)) {
				throw badRequest("invalid_desk_name", `Invalid desk name "${desk}".`, "desk");
			}
			if (allowedDesks && !allowedDesks.includes(normalizedDesk)) {
				throw forbidden("desk_not_allowed", `This key may not access desk "${normalizedDesk}".`);
			}
			if (!hasSessionEntry(contextRef)) {
				throw conflict("fork_unavailable", "该回复对应的会话快照已不可用，无法创建分支。");
			}
			const bindOutcome = await deps.deskRuntime.bind(targetChannelId, normalizedDesk);
			if (bindOutcome.kind !== "bound" && bindOutcome.kind !== "same") {
				throw conflict("desk_unavailable", `Unable to bind forked conversation to desk "${normalizedDesk}".`);
			}
			const resolution = deps.deskRuntime.resolve(targetChannelId);
			if (resolution.kind !== "bound") {
				throw conflict("desk_unavailable", `Forked conversation desk is unavailable (${resolution.kind}).`);
			}
			const branched = await createBranchedActiveSession(
				resolution.conversation.conversationDir,
				resolution.conversation.cwd,
				contextRef,
			);
			if (!branched) {
				throw conflict("fork_unavailable", "该回复对应的会话快照已不可用，无法创建分支。");
			}
			emitEvent({ type: "desk.updated", desk: resolution.conversation.desk, reason: "binding" });
			return branched;
		},

		async rewindChannelSession({ channelId, targetContextRef, requireMatchingActiveFile, allowedDesks }) {
			await ensureBoundConversation(channelId, allowedDesks);
			if (!deps.rewindChannelSession) {
				throw conflict("rewind_unavailable", "当前运行时不支持对话回退。");
			}
			const outcome = await deps.rewindChannelSession({
				channelId,
				targetContextRef,
				requireMatchingActiveFile,
				allowedDesks,
			});
			if (outcome.kind === "ok") {
				return {
					sessionId: outcome.sessionId,
					...(outcome.sessionFile ? { sessionFile: outcome.sessionFile } : {}),
					...(outcome.leafId ? { leafId: outcome.leafId } : {}),
					...(outcome.entryIds ? { entryIds: outcome.entryIds } : {}),
				};
			}
			if (outcome.kind === "busy") {
				throw conflict("conversation_busy", "当前回合正在运行，请等待完成或停止后再回退。");
			}
			if (outcome.kind === "forbidden") {
				throw forbidden("desk_not_allowed", `This key may not access desk "${outcome.desk}".`);
			}
			if (outcome.kind === "shutting_down") {
				throw conflict("server_shutting_down", "Server is shutting down.");
			}
			throw conflict("runner_unavailable", "Conversation is no longer bound to a usable desk.");
		},

		async compactSession(channelId, instructions, allowedDesks) {
			await ensureBoundConversation(channelId, allowedDesks);
			const runner = deps.getRunner(channelId);
			if (!runner?.compactNow) {
				throw conflict("runner_unavailable", "Unable to initialize session for this conversation.");
			}
			if (runner.isBusy()) {
				throw conflict("conversation_busy", "Cannot compact while a turn is running.");
			}
			return runner.compactNow(instructions);
		},

		async reloadSession(channelId, allowedDesks) {
			await ensureBoundConversation(channelId, allowedDesks);
			const runner = deps.getRunner(channelId);
			if (!runner?.reloadNow) {
				throw conflict("runner_unavailable", "Unable to initialize session for this conversation.");
			}
			if (runner.isBusy()) {
				throw conflict("conversation_busy", "Cannot reload resources while a turn is running.");
			}
			return runner.reloadNow();
		},

		async reloadAllSessions() {
			const warnings = new Set<string>();
			if (deps.mcpManager) {
				try {
					const nextMcp = loadToolsConfig(deps.paths.appHomeDir).tools.mcp;
					await deps.mcpManager.reload(nextMcp);
					emitEvent({ type: "assets.updated", kind: "mcp" });
				} catch (error) {
					warnings.add(`MCP 重载失败：${errorMessage(error)}`);
				}
			}
			let reloaded = 0;
			let deferred = 0;
			for (const runner of [...deps.channelRunners.values()]) {
				if (runner.isBusy() || runner.isCompacting() || !runner.reloadNow) {
					deferred += 1;
					continue;
				}
				try {
					const result = await runner.reloadNow();
					reloaded += 1;
					for (const warning of result.warnings) warnings.add(warning);
				} catch (error) {
					const message = errorMessage(error);
					if (message.includes("busy")) deferred += 1;
					else warnings.add(message);
				}
			}
			return { reloaded, deferred, warnings: [...warnings] };
		},

		executeImmediateCommand(channelId, text, allowedDesks) {
			return executeConsoleImmediateCommand(
				{
					paths: deps.paths,
					deskRuntime: deps.deskRuntime,
					channelRunners: deps.channelRunners,
					getRunner: deps.getRunner,
					getConversationContext: (targetId, desks) => this.getConversationContext(targetId, desks),
					jobs: deps.jobs,
					runs: deps.runs,
					mcpManager: deps.mcpManager,
					transports: deps.transports,
					taskControl: getTaskLaneForReviewPort(deps.review),
					cliVersion: deps.cliVersion,
					startedAt: bootTime,
				},
				channelId,
				text,
				allowedDesks,
			);
		},

		async getUsage({ desk, channelId, mode, includeGlobal }): Promise<ConsoleUsageReport> {
			const ledger = getUsageLedger();
			const now = new Date();
			const targetDesk = desk ?? DEFAULT_DESK;
			const wantGlobal = includeGlobal !== false;
			const windows = await Promise.all(
				usageWindows(mode, now).map(async (window) => {
					const [globalSummary, deskSummary, conversationSummary] = await Promise.all([
						wantGlobal
							? ledger.summarize({ since: window.since, until: window.until })
							: Promise.resolve(undefined),
						ledger.summarize({ since: window.since, until: window.until, desk: targetDesk }),
						channelId
							? ledger.summarize({ since: window.since, until: window.until, desk: targetDesk, channelId })
							: Promise.resolve(undefined),
					]);
					return {
						title: window.title,
						since: window.since.toISOString(),
						until: window.until.toISOString(),
						desk: deskSummary,
						...(conversationSummary ? { conversation: conversationSummary } : {}),
						...(globalSummary ? { global: globalSummary } : {}),
					};
				}),
			);
			return {
				mode,
				...(desk ? { desk } : {}),
				...(channelId ? { channelId } : {}),
				windows,
			};
		},

		resolveDeskPaths(rawDesk) {
			const desk = normalizeDeskName(rawDesk);
			if (!isDeskName(desk)) return undefined;
			const cwd = deps.deskRuntime.deskCwd(desk);
			if (!cwd) return undefined;
			return {
				deskDir: getDeskDir(deps.paths.workspaceDir, desk),
				cwd,
				workspaceDir: deps.paths.workspaceDir,
				appHomeDir: deps.paths.appHomeDir,
			};
		},

		getSecurityConfig() {
			return loadSecurityConfigWithDiagnostics(deps.paths.appHomeDir).config;
		},

		getCapabilities() {
			const names = deps.transports.all().map((t) => t.name);
			return {
				dingtalkEnabled: names.includes("dingtalk"),
				webEnabled: deps.webEnabled,
				version: deps.cliVersion,
			};
		},

		getInstanceInfo() {
			const endpoints = deps.transports.triggerEndpoints();
			return {
				startedAt: new Date(bootTime).toISOString(),
				pid: process.pid,
				nodeVersion: process.version,
				platform: process.platform,
				arch: process.arch,
				appHomeDir: deps.paths.appHomeDir,
				webapi: {
					tcp: endpoints.tcpBaseUrl ?? null,
					socket: Boolean(endpoints.socketPath),
				},
				securityEnabled: loadSecurityConfigWithDiagnostics(deps.paths.appHomeDir).config.enabled,
				deskCount: countActiveDesksSync(deps.paths.workspaceDir),
				activeRunnerCount: deps.channelRunners.size,
			};
		},

		subscribeConsoleEvents(listener) {
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
			};
		},

		isAutoTitleEnabled,

		generateConversationTitle(input) {
			return generateConsoleConversationTitle({
				authConfigPath: deps.paths.authConfigPath,
				modelsConfigPath: deps.paths.modelsConfigPath,
				settingsManager: deps.settingsManager,
				channelId: input.channelId,
				desk: input.desk,
				userText: input.userText,
				assistantText: input.assistantText,
			});
		},
	};
}
