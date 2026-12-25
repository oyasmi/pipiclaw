/**
 * The SDK session of one channel: building and rebuilding it (resource loader, tools, system prompt,
 * extensions), subscribing to its events, binding it to a task's own session or back to the chat
 * session, and tearing it down. Owns the session-side state — the session itself, the model
 * runtime and registry, the current tools and skills, the last prompt build — and nothing about
 * turns; `ChannelRunner` drives turns through it.
 */
import { Agent, type AgentTool } from "@earendil-works/pi-agent-core";
import type { Api, Model } from "@earendil-works/pi-ai";
import {
	AgentSession,
	AgentSessionRuntime,
	type AgentSessionServices,
	DefaultResourceLoader,
	type ModelRegistry,
	type ModelRuntime,
	type ResourceLoader,
	type SettingsManager as SDKSettingsManager,
	type SessionManager,
	type SessionStartEvent,
} from "@earendil-works/pi-coding-agent";
import { commitActiveSessionRef } from "../../channel/active-session-store.js";
import type { GroupMessenger, SendMedia } from "../../channel/transport.js";
import type { TurnContext } from "../../channel/turn-context.js";
import type { PipiclawSettingsManager } from "../../config/settings.js";
import { type LoadedToolsConfig, loadToolsConfigWithDiagnostics } from "../../config/tools.js";
import type { DeskConversation } from "../../desk/types.js";
import type { Executor } from "../../executor.js";
import type { FileStore } from "../../file-store.js";
import type { DeskJobManager } from "../../jobs/manager.js";
import * as log from "../../log.js";
import { handleMemoryCommand } from "../../memory/commands.js";
import type { MemoryLifecycle } from "../../memory/lifecycle.js";
import { hasMemoryBootstrapBlock } from "../../memory/render.js";
import { trackModelWork } from "../../models/credential-work.js";
import { findExactModelReferenceMatch, formatModelReference, hasKnownModelPricing } from "../../models/reference.js";
import { createModelRequests, type ModelRequests } from "../../models/requests.js";
import {
	createModelRuntime,
	refreshModelRegistry,
	resolveInitialModel,
	wrapModelRegistry,
} from "../../models/runtime.js";
import { loadRuntimePlaybookCatalog, selectRuntimePlaybooks } from "../../playbooks/catalog.js";
import type { LoadedSecurityConfig } from "../../security/config.js";
import { errorMessage } from "../../shared/text-utils.js";
import { isRecord } from "../../shared/type-guards.js";
import { withTimeout } from "../../shared/with-timeout.js";
import { loadPipiclawSkills } from "../../skills/loader.js";
import { getSkillRoots } from "../../skills/roots.js";
import type { PipiclawSkillsResult } from "../../skills/types.js";
import { discoverSubAgents } from "../../subagents/discovery.js";
import { getExternalHarness } from "../../subagents/external/registry.js";
import type { SubAgentThinkingLevel } from "../../subagents/run-record.js";
import type { SubAgentRunManager } from "../../subagents/runs.js";
import type { SubAgentDiscoveryResult } from "../../subagents/types.js";
import type { TaskControl } from "../../tasks/control.js";
import { withExecutionTrace } from "../../tools/contract/execution-trace.js";
import { createPipiclawTools } from "../../tools/index.js";
import { TOOL_NAMES } from "../../tools/registry.js";
import type { UsageLedger } from "../../usage/ledger.js";
import { buildPipiclawSystemPrompt } from "../prompt/builder.js";
import { createPromptBoundaryExtension } from "../prompt/extension.js";
import { measureToolSchemas, TOOL_SCHEMA_TARGET_UNITS, toolSchemaBudgetWarning } from "../prompt/manifest.js";
import { loadWorkspacePromptResources, type WorkspacePromptResources } from "../prompt/resources.js";
import type { PromptBuildResult } from "../prompt/types.js";
import type { RunnerProfile, RunState } from "../types.js";
import { createCommandExtension } from "./command-extension.js";
import { SessionCompaction } from "./compaction.js";
import { RequestContextInput } from "./context-input.js";
import { getLastAssistantUsage, isAutoCompactionEndEvent } from "./event-guards.js";
import { SessionExecutionTrace } from "./execution-trace.js";
import type { ModelSelection } from "./model-selection.js";
import { logProviderHttpError } from "./provider-diagnostics.js";
import {
	asSdkSettingsManager,
	DEFAULT_MAIN_THINKING_LEVEL,
	initializeThinkingLevelCompat,
	setSessionBaseToolsOverride,
} from "./session-adapter.js";
import { handleSessionEvent } from "./session-events.js";
import { SessionResourceGate } from "./session-resource-gate.js";
import { collectReloadWarnings, reportConfigDiagnostics, reportSettingsDiagnostics } from "./settings-diagnostics.js";

const MODEL_REGISTRY_REFRESH_TIMEOUT_MS = 15_000;
const SESSION_RELOAD_TIMEOUT_MS = 30_000;
const CONTEXT_FAULT_MESSAGE = "会话上下文保存失败。请让部署者检查服务器存储后发送 /new 重新开启会话。";

/** The text of a message's `content`, whether it is a bare string or a multimodal part array. */
function plainTextOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((part) => (isRecord(part) && part.type === "text" && typeof part.text === "string" ? part.text : ""))
		.join("\n");
}

export interface SessionHostDeps {
	profile: RunnerProfile;
	/** Chat only: resolves the task lane's control port when tools are (re)built. */
	getTaskControl?: () => TaskControl | undefined;
	conversation: DeskConversation;
	workspaceDir: string;
	appHomeDir: string;
	authConfigPath: string;
	modelsConfigPath: string;
	onSessionEvent?: (event: unknown, channelId: string) => void;
	sendMedia?: SendMedia;
	groupMessenger?: GroupMessenger;
	/** The agent's working directory: SDK session and resource-loader cwd, and the tools' relative-path base. */
	cwd: string;
	/** A conversation directory's channel name, for labelling `session_search` hits. */
	describeConversation?: (conversation: string) => string | undefined;
	settingsManager: PipiclawSettingsManager;
	/** Re-read per use, not captured once: an edited security.json takes effect without a restart. */
	loadSecurityConfig: () => LoadedSecurityConfig;
	executor: Executor;
	fileStore: FileStore;
	jobManager: DeskJobManager;
	runManager: SubAgentRunManager;
	memoryLifecycle: MemoryLifecycle;
	models: ModelSelection;
	ledger: UsageLedger;
	/** Skill summaries loaded at construction, before the session exists. */
	initialSkills: PipiclawSkillsResult;
	/** The current run's state (replaced by the runner at the start of every run). */
	getRunState: () => RunState;
	/** The agent loop started streaming: steer is now accepted into the session. */
	markStreaming: () => void;
	/** Subscribe to human steer notifications so blocking tool waits (e.g. `job op=output wait=true`) can exit early. */
	onUserSteer?: (listener: () => void) => () => void;
}

export class SessionHost {
	readonly trace: SessionExecutionTrace;
	private readonly contextInput = new RequestContextInput();
	private readonly conversation: DeskConversation;
	private readonly channelId: string;
	private readonly deskDir: string;
	/** Sessions and the active-session pointer live here; tasks, memory and tools use `deskDir`. */
	private readonly conversationDir: string;
	private readonly workspaceDir: string;
	private readonly describeConversation?: (conversation: string) => string | undefined;
	private readonly appHomeDir: string;
	private readonly authConfigPath: string;
	private readonly modelsConfigPath: string;
	private readonly onSessionEvent?: (event: unknown, channelId: string) => void;
	private readonly sendMedia?: SendMedia;
	private readonly cwd: string;
	readonly settingsManager: PipiclawSettingsManager;
	private readonly loadSecurityConfig: () => LoadedSecurityConfig;
	private readonly executor: Executor;
	private readonly fileStore: FileStore;
	private readonly jobManager: DeskJobManager;
	private readonly runManager: SubAgentRunManager;
	private readonly memoryLifecycle: MemoryLifecycle;
	private readonly models: ModelSelection;
	private readonly ledger: UsageLedger;

	session!: AgentSession;
	/** Settings manager owned by the currently bound AgentSession. */
	sessionSettingsManager!: SDKSettingsManager;
	// modelRuntime is the canonical async model/auth facade (pi 0.80.8+); modelRegistry
	// is the synchronous read shell wrapped over it. Both are assigned in initializeSession
	// because ModelRuntime.create is async, so a placeholder model is used until then.
	modelRuntime!: ModelRuntime;
	modelRegistry!: ModelRegistry;
	modelRequests!: ModelRequests;
	/** Mutual exclusion between prompt submission and session-resource reloads. */
	private readonly sessionResourceGate: SessionResourceGate;
	sessionReady!: Promise<void>;
	/**
	 * Flips true only once `initializeSession` has fully assigned `this.session`
	 * and loaded its resources. Synchronous dispatch-path callers (`isKnownSlashCommand`)
	 * must not touch `this.session` before this — the model runtime takes hundreds
	 * of ms to build and the first message can arrive first.
	 */
	sessionInitialized = false;
	private sessionRuntime!: AgentSessionRuntime;
	sessionUnsubscribe?: () => void;
	subAgentDiscovery!: SubAgentDiscoveryResult;
	currentSkills: PipiclawSkillsResult;
	/** Last built system prompt: feeds the boundary footer, /context and the debug manifest. */
	lastPromptBuild?: PromptBuildResult;
	/** SOUL/AGENTS as resolved for the last build, for the `/context` independent-budget lines. */
	lastWorkspaceResources?: WorkspacePromptResources;
	/** The exact system prompt the provider last received (our prompt + pi's tail + footer). */
	lastFinalPrompt?: string;
	private lastReloadWarnings: string[] = [];
	currentTools: AgentTool<any>[] = [];
	private retired = false;
	firstTurnMemoryBootstrapPending = true;
	/** Fingerprint of the last `<runtime_turn_context>` successfully committed to the current session. */
	lastCommittedTurnContextFingerprint?: string;
	readonly compaction: SessionCompaction;
	/** Mirror of `tools.tasks.enabled` from the last tools-config load (see buildRuntimeTools). */
	tasksEnabled = true;
	constructor(private readonly deps: SessionHostDeps) {
		this.conversation = deps.conversation;
		this.channelId = deps.conversation.channelId;
		this.deskDir = deps.conversation.deskDir;
		this.conversationDir = deps.conversation.conversationDir;
		this.trace = new SessionExecutionTrace(deps.profile, () => ({
			desk: this.conversation.desk,
			channelId: this.channelId,
			conversation: this.conversationDir,
			session: this.session?.sessionManager.getSessionId(),
		}));
		this.workspaceDir = deps.workspaceDir;
		this.describeConversation = deps.describeConversation;
		this.appHomeDir = deps.appHomeDir;
		this.authConfigPath = deps.authConfigPath;
		this.modelsConfigPath = deps.modelsConfigPath;
		this.onSessionEvent = deps.onSessionEvent;
		this.sendMedia = deps.sendMedia;
		this.cwd = deps.cwd;
		this.settingsManager = deps.settingsManager;
		this.loadSecurityConfig = deps.loadSecurityConfig;
		this.executor = deps.executor;
		this.fileStore = deps.fileStore;
		this.jobManager = deps.jobManager;
		this.runManager = deps.runManager;
		this.memoryLifecycle = deps.memoryLifecycle;
		this.models = deps.models;
		this.ledger = deps.ledger;
		this.currentSkills = deps.initialSkills;
		this.compaction = new SessionCompaction({
			conversation: this.conversation,
			getSession: () => this.session,
			getRuntime: () => this.modelRuntime,
			preserveMemory: (event) => this.memoryLifecycle.prepareCompaction(event),
			ledger: this.ledger,
			getRunState: () => this.runState,
			isTaskSession: deps.profile?.kind === "task",
			onPersistenceFault: (session, error) => this.markContextFault(session, error, "background-compaction"),
			onAdopt: () => {
				this.firstTurnMemoryBootstrapPending = true;
				this.lastCommittedTurnContextFingerprint = undefined;
				void this.memoryLifecycle.resumeBoundaryReflect();
			},
		});
		this.sessionResourceGate = new SessionResourceGate(
			async () => {
				await this.reloadSessionResources();
			},
			() => this.isSessionReloadBlocked(),
		);
	}

	private get runState(): RunState {
		return this.deps.getRunState();
	}

	get agent(): Agent {
		return this.session.agent;
	}

	importContext(context: TurnContext): void {
		this.contextInput.import(this.session, context);
	}

	async promptContext(context: TurnContext, submit?: () => Promise<void>): Promise<void> {
		await this.contextInput.prompt(this.session, context, submit ? "" : (this.lastPromptBuild?.footer ?? ""), submit);
	}

	get sessionManager(): SessionManager {
		return this.session.sessionManager;
	}

	/** Kick off asynchronous session construction. The first message can arrive before it settles. */
	start(sessionManager: SessionManager): void {
		this.sessionReady = this.initializeSession(sessionManager);
	}

	private readonly contextFaults = new WeakSet<AgentSession>();

	markContextFault(session: AgentSession, error: unknown, stage = "fallback-context-edit"): Error {
		this.contextFaults.add(session);
		log.logWarn("agent.session.context_failed", "Session context persistence failed", {
			channelId: this.channelId,
			reason: errorMessage(error),
			fields: { sessionId: session.sessionManager.getSessionId(), stage },
		});
		return new Error(CONTEXT_FAULT_MESSAGE, { cause: error });
	}

	assertContextHealthy(): void {
		if (this.contextFaults.has(this.session)) throw new Error(CONTEXT_FAULT_MESSAGE);
	}

	/** Run a prompt (or steer) with the resource gate and the context-fault guard. */
	runPrompt<T>(fn: () => Promise<T>): Promise<T> {
		return this.sessionResourceGate.runPrompt(async () => {
			this.assertContextHealthy();
			return fn();
		});
	}

	/** Stop listening to the live session and dispose it (no-op error handling is the caller's). */
	retireLiveSession(): void {
		this.retired = true;
		this.compaction.retire();
		this.sessionUnsubscribe?.();
		this.sessionUnsubscribe = undefined;
		this.session?.dispose();
	}

	/**
	 * Release the session once idle. Guards a dispose() racing construction: initializeSession
	 * assigns `this.session` asynchronously, so a runner disposed the instant after creation may
	 * not have one yet.
	 */
	async disposeSession(): Promise<void> {
		this.compaction.retire();
		await this.sessionReady;
		this.sessionUnsubscribe?.();
		this.sessionUnsubscribe = undefined;
		try {
			this.session.dispose();
		} catch (error) {
			log.logWarn("agent.session.dispose_failed", "Session dispose failed", {
				channelId: this.channelId,
				reason: errorMessage(error),
			});
		}
	}

	async refreshSessionResources(): Promise<string[]> {
		await this.ensureSessionReady();
		await this.sessionResourceGate.requestRefresh();
		return [...this.lastReloadWarnings];
	}

	private async initializeSession(sessionManager: SessionManager): Promise<void> {
		// Build the canonical async model/auth runtime and its synchronous read shell.
		this.modelRuntime = await createModelRuntime({
			authConfigPath: this.authConfigPath,
			modelsConfigPath: this.modelsConfigPath,
		});
		this.modelRegistry = wrapModelRegistry(this.modelRuntime);
		this.modelRequests = createModelRequests(this.modelRuntime);

		// Resolve model: prefer saved global default, fall back to first available model.
		this.models.activeModel = resolveInitialModel(this.modelRegistry, this.settingsManager);
		log.logInfo(
			`Using model: ${this.models.activeModel.provider}/${this.models.activeModel.id} (${this.models.activeModel.name})`,
		);
		this.subAgentDiscovery = await this.refreshSubAgentDiscovery(
			loadToolsConfigWithDiagnostics(this.appHomeDir).config.tools.web.enabled,
		);

		const initial = await this.createSessionRuntime(sessionManager);
		this.session = initial.session;
		if (this.retired) {
			this.session.dispose();
			throw new Error("Session generation retired");
		}
		this.sessionRuntime = new AgentSessionRuntime(
			this.session,
			this.createAgentSessionServices(initial.resourceLoader),
			async ({ sessionManager, sessionStartEvent }) => {
				if (this.retired) throw new Error("Session generation retired");
				// `/new`, fork, and switch already wrote the target session's durable header by
				// this point (the SDK does it synchronously before invoking this callback); commit
				// the pointer before we rebuild and rebind to it, so a crash between "SDK created
				// session" and "we finished rebinding" leaves the old ref (and old session)
				// authoritative rather than an orphaned new file (spec 043, D1.3).
				// Only a chat owns an active-session ref: a task session or a request must never
				// repoint it, or `/new` and restart recovery would adopt their transcript as the
				// conversation (spec 051, D3; spec 064, D13).
				if (this.deps.profile.kind === "chat") {
					await commitActiveSessionRef(this.conversationDir, sessionManager);
				}
				const next = await this.createSessionRuntime(sessionManager, sessionStartEvent);
				return {
					session: next.session,
					extensionsResult: next.resourceLoader.getExtensions(),
					services: this.createAgentSessionServices(next.resourceLoader),
					diagnostics: [],
				};
			},
		);
		this.sessionRuntime.setRebindSession(async (session) => {
			this.compaction.cancel("session-rebind");
			if (this.retired) {
				session.dispose();
				throw new Error("Session generation retired");
			}
			this.session = session;
			await this.bindSessionExtensions();
			this.subscribeToSessionEvents();
		});

		// Subscribe to session events
		this.subscribeToSessionEvents();

		await this.bindSessionExtensions();
		// A restart resumes an existing transcript: if that session was already handed its
		// bootstrap before the daemon went down, the first turn after recovery must not inject a
		// second copy just because a process-local field starts out `true`.
		this.syncMemoryBootstrapPendingFromSession();
		this.sessionInitialized = true;
	}

	private isSessionReloadBlocked(): boolean {
		return Boolean(this.session?.isStreaming || this.session?.isCompacting);
	}

	private async reloadSessionResources(): Promise<void> {
		if (this.retired) return;
		this.settingsManager.reload();
		const settingsDiagnostics = this.settingsManager.getDiagnostics();
		reportSettingsDiagnostics(this.settingsManager, this.channelId, this.appHomeDir);
		const securityLoad = this.loadSecurityConfig();
		const toolsLoad = loadToolsConfigWithDiagnostics(this.appHomeDir);
		this.currentSkills = loadPipiclawSkills({
			workspaceDir: this.workspaceDir,
			securityConfig: securityLoad.config,
			securityContext: { agentWorkspaceDir: this.workspaceDir, cwd: this.cwd, appHomeDir: this.appHomeDir },
		});
		this.subAgentDiscovery = await this.refreshSubAgentDiscovery(toolsLoad.config.tools.web.enabled);
		this.lastReloadWarnings = collectReloadWarnings({
			settings: settingsDiagnostics,
			tools: toolsLoad.diagnostics,
			security: securityLoad.diagnostics,
			modelsError: this.modelRuntime.getError(),
			skills: this.currentSkills,
			subAgents: this.subAgentDiscovery,
		});
		if (this.retired) return;
		// Pi 1.5.1+ rejects AgentSession.reload() while streaming or compacting (#9222).
		// Re-check after async model refresh before mutating tools so a busy session defers cleanly.
		if (this.isSessionReloadBlocked()) {
			this.sessionResourceGate.deferRefresh();
			return;
		}
		this.rebuildSessionTools({ securityLoad, toolsLoad });
		try {
			await withTimeout(`[${this.channelId}] session reload`, SESSION_RELOAD_TIMEOUT_MS, () =>
				trackModelWork(this.modelRuntime, () => this.session.reload()),
			);
		} catch (error) {
			if (this.isSessionReloadBlocked()) {
				this.sessionResourceGate.deferRefresh();
				return;
			}
			log.logWarn("agent.session.reload_unsettled", "Session reload did not settle", {
				channelId: this.channelId,
				reason: errorMessage(error),
			});
		}
	}

	private async bindSessionExtensions(): Promise<void> {
		await this.session.bindExtensions({
			commandContextActions: {
				waitForIdle: () => this.session.agent.waitForIdle(),
				newSession: async (options) => {
					return await this.sessionRuntime.newSession(options);
				},
				fork: async (entryId, options) => {
					const result = await this.sessionRuntime.fork(entryId, options);
					this.syncMemoryBootstrapPendingFromSession();
					return { cancelled: result.cancelled };
				},
				navigateTree: async (targetId, options) => {
					const result = await trackModelWork(this.modelRuntime, () =>
						this.session.navigateTree(targetId, options),
					);
					this.syncMemoryBootstrapPendingFromSession();
					return { cancelled: result.cancelled };
				},
				switchSession: async (sessionPath, options) => {
					const result = await this.sessionRuntime.switchSession(sessionPath, options);
					this.syncMemoryBootstrapPendingFromSession();
					return result;
				},
				reload: async () => {
					await this.refreshSessionResources();
				},
			},
		});
	}

	async ensureSessionReady(): Promise<void> {
		await this.sessionReady;
	}

	private async refreshSubAgentDiscovery(webEnabled = true): Promise<SubAgentDiscoveryResult> {
		// Re-resolves models.json *and* every provider's auth, which for an OAuth
		// provider is a network call. Failing open keeps the last known model
		// snapshot — stale availability is a far smaller problem than a reload
		// (and, through it, a `/new` turn) that never returns.
		try {
			await withTimeout(`[${this.channelId}] model registry refresh`, MODEL_REGISTRY_REFRESH_TIMEOUT_MS, () =>
				refreshModelRegistry(this.modelRuntime),
			);
		} catch (error) {
			log.logWarn(
				"agent.models.refresh_unsettled",
				"Model registry refresh did not settle; using the previous snapshot",
				{ channelId: this.channelId, reason: errorMessage(error) },
			);
		}
		const discovery = discoverSubAgents(this.workspaceDir, this.modelRegistry.getAvailable(), { webEnabled });
		for (const warning of discovery.warnings) {
			log.logWarn("config.subagents.warning", "Sub-agent config warning", {
				channelId: this.channelId,
				reason: warning,
			});
		}
		return discovery;
	}

	/** Build the shared Pipiclaw prompt; channel facts stay in turn context and pi appends its tail. */
	buildSystemPrompt(): PromptBuildResult {
		const toolNames = this.currentTools.map((tool) => tool.name);
		const resources = loadWorkspacePromptResources(this.workspaceDir);
		this.lastWorkspaceResources = resources;
		const build = buildPipiclawSystemPrompt({
			tools: this.currentTools.map((tool) => ({
				name: tool.name,
				description: tool.description,
			})),
			soul: resources.soul,
			agents: resources.agents,
			playbooks: selectRuntimePlaybooks(loadRuntimePlaybookCatalog(TOOL_NAMES), toolNames, {
				taskMode: this.deps.profile.kind === "task" ? this.deps.profile.session.mode : undefined,
			}),
			subAgents: this.subAgentDiscovery.agents.map((agent) => ({
				name: agent.name,
				description: agent.description,
				runtime: agent.runtime,
				harness: agent.harness,
				model: agent.runtime === "external" ? agent.externalModelRef : agent.modelRef,
				thinkingLevel: agent.thinkingLevel,
				resumable:
					agent.runtime === "external" && agent.harness
						? Boolean(getExternalHarness(agent.harness)?.resumable)
						: undefined,
				workload: agent.workload ?? (agent.runtime === "external" ? "heavy" : "light"),
				mutates: agent.mutates,
				unavailable: agent.unavailable,
			})),
		});

		for (const diagnostic of [...resources.diagnostics, ...build.diagnostics]) {
			if (diagnostic.level === "info") continue;
			log.logWarn("agent.prompt.diagnostic", "Prompt section diagnostic", {
				channelId: this.channelId,
				reason: diagnostic.message,
				fields: { level: diagnostic.level, section: diagnostic.sectionId },
			});
		}
		// Only a real change is worth a line: a reload that produced the same bytes is noise.
		if (this.lastPromptBuild?.fingerprint !== build.fingerprint) {
			log.logInfo(
				`[${this.channelId}] System prompt rebuilt: ${build.totalChars} chars, ~${build.estimatedTokens} tokens, sha256:${build.fingerprint.slice(0, 12)} (was ${this.lastPromptBuild ? `sha256:${this.lastPromptBuild.fingerprint.slice(0, 12)}` : "none"})`,
			);
		}
		this.lastPromptBuild = build;
		return build;
	}

	private createResourceLoader(): ResourceLoader {
		return new DefaultResourceLoader({
			cwd: this.cwd,
			agentDir: this.appHomeDir,
			settingsManager: asSdkSettingsManager(this.settingsManager),
			extensionFactories: [
				this.compaction.createExtensionFactory(),
				this.memoryLifecycle.createExtensionFactory(),
				createPromptBoundaryExtension({
					getFooter: () => this.lastPromptBuild?.footer ?? "",
					onFinalPrompt: (systemPrompt) => {
						this.lastFinalPrompt = systemPrompt;
					},
				}),
				createCommandExtension({
					getCurrentModel: () => this.session.model ?? this.models.activeModel,
					getAvailableModels: async () => {
						await refreshModelRegistry(this.modelRuntime);
						return this.modelRegistry.getAvailable();
					},
					getSessionStats: () => this.session.getSessionStats(),
					getThinkingLevel: () => this.session.thinkingLevel,
					getAvailableThinkingLevels: () => this.session.getAvailableThinkingLevels(),
					setThinkingLevel: (level) => this.models.setThinkingLevelCompat(level),
					setDefaultThinkingLevel: (level) => this.settingsManager.setDefaultThinkingLevel(level),
					cycleThinkingLevel: () => this.models.cycleThinkingLevelCompat(),
					getLastResponseModel: () => getLastAssistantUsage(this.session.messages)?.responseModel,
					switchModel: async (model) => {
						await this.models.setModelWithThinkingPreservation(model);
						this.models.activeModel = model;
						// Manual /model switch redefines the preferred model and clears fallback state.
						this.models.clearFallbackState();
					},
					setDefaultModel: (model) => this.settingsManager.setDefaultModelReference(formatModelReference(model)),
					refreshSessionResources: () => this.refreshSessionResources(),
					runMemoryCommand: async (args) =>
						handleMemoryCommand({
							conversation: this.conversation,
							appHomeDir: this.appHomeDir,
							args,
						}),
				}),
			],
			// Pipiclaw owns the base prompt: with a custom prompt present, pi emits no
			// default identity, no pi docs index and no `Available tools: (none)` block.
			systemPromptOverride: () => this.buildSystemPrompt().text,
			// Nothing may slip in behind the section pipeline — not pi's app-level
			// APPEND_SYSTEM.md, not a base append. SOUL/AGENTS are rendered as sections.
			appendSystemPromptOverride: () => [],
			agentsFilesOverride: () => ({ agentsFiles: [] }),
			// SDK renders/expands skills; only our two-source catalog may enter the session.
			noSkills: true,
			skillsOverride: () => {
				for (const diagnostic of this.currentSkills.diagnostics) {
					log.logWarn("agent.skills.load", "Skill loading failed", {
						channelId: this.channelId,
						reason: diagnostic.message,
						fields: { type: diagnostic.type, path: diagnostic.path },
					});
				}
				return this.currentSkills;
			},
		});
	}

	private createAgentSessionServices(resourceLoader: ResourceLoader): AgentSessionServices {
		return {
			cwd: this.cwd,
			agentDir: this.appHomeDir,
			settingsManager: asSdkSettingsManager(this.settingsManager),
			modelRuntime: this.modelRuntime,
			resourceLoader,
			diagnostics: [],
		};
	}

	/**
	 * Load a freshly constructed ResourceLoader before an `AgentSession` is built on top of it.
	 *
	 * `AgentSession` reads `resourceLoader.getExtensions()` in its constructor, and a loader that
	 * has never been loaded answers with an *empty* set. Skipping this leaves a replacement session
	 * with no extensions at all — no command extension (so `/model`, `/thinking`, `/session`,
	 * `/compact` and `/memory` fall through to the model as plain text), no memory lifecycle, no
	 * prompt-boundary footer, and no prompt templates. Tolerated on failure the same way
	 * `reloadSessionResources` tolerates a stuck reload: a degraded session still answers chat.
	 */
	private async loadSessionResources(resourceLoader: ResourceLoader): Promise<void> {
		try {
			await withTimeout(`[${this.channelId}] session resource load`, SESSION_RELOAD_TIMEOUT_MS, () =>
				resourceLoader.reload(),
			);
		} catch (error) {
			log.logWarn("agent.session.resources_failed", "Session resources did not load", {
				channelId: this.channelId,
				reason: errorMessage(error),
			});
		}
	}

	/**
	 * Resolve the initial thinking level using the same precedence as pi's SDK:
	 * session history, configured default, then medium. The effective value is
	 * clamped to the selected model before the session starts.
	 */
	private initializeThinkingLevel(agent: Agent, model: Model<Api>, sessionManager: SessionManager): void {
		initializeThinkingLevelCompat(agent, model, sessionManager, this.settingsManager.getDefaultThinkingLevel());
	}

	private async createSessionRuntime(
		sessionManager: SessionManager,
		sessionStartEvent?: SessionStartEvent,
	): Promise<{ session: AgentSession; resourceLoader: ResourceLoader }> {
		if (this.retired) throw new Error("Session generation retired");
		const tools = this.buildRuntimeTools();
		const agent = new Agent({
			sessionId: sessionManager.getSessionId(),
			initialState: {
				systemPrompt: "",
				model: this.models.activeModel,
				thinkingLevel: DEFAULT_MAIN_THINKING_LEVEL,
				tools: [],
				messages: sessionManager.buildSessionContext().messages,
			},
			convertToLlm: (messages) => this.contextInput.convert(messages),
			streamFn: (model, context, options) => {
				this.trace.startRequest();
				const upstreamOnResponse = options?.onResponse;
				return this.modelRequests.stream(model, context, {
					...options,
					onResponse: async (response, resolvedModel) => {
						logProviderHttpError(response, resolvedModel, {
							channelId: this.channelId,
							fields: this.trace.fields(),
						});
						await upstreamOnResponse?.(response, resolvedModel);
					},
				});
			},
		});
		this.initializeThinkingLevel(agent, this.models.activeModel, sessionManager);
		const resourceLoader = this.createResourceLoader();
		// Must precede `new AgentSession`: the session snapshots the loader's extensions in its
		// constructor (see `loadSessionResources`).
		await this.loadSessionResources(resourceLoader);
		if (this.retired) throw new Error("Session generation retired");
		const sessionSettingsManager = asSdkSettingsManager(this.settingsManager);
		const session = new AgentSession({
			agent,
			sessionManager,
			settingsManager: sessionSettingsManager,
			cwd: this.cwd,
			modelRuntime: this.modelRuntime,
			resourceLoader,
			baseToolsOverride: Object.fromEntries(tools.map((tool) => [tool.name, tool])),
			initialActiveToolNames: tools.map((tool) => tool.name),
			sessionStartEvent,
		});
		this.sessionSettingsManager = sessionSettingsManager;
		return { session, resourceLoader };
	}

	/** Bootstrap presence follows canonical context, including omissions and compaction.
	 * Restarting must neither duplicate a visible bootstrap nor mistake an omitted failed input for
	 * one. Raw messages remain available to memory/recovery.
	 */
	private syncMemoryBootstrapPendingFromSession(): void {
		this.firstTurnMemoryBootstrapPending = !this.contextIncludes((text) => hasMemoryBootstrapBlock(text));
	}

	/** Whether any user message of the session's canonical context satisfies `matches` (spec 064, D15). */
	contextIncludes(matches: (userText: string) => boolean): boolean {
		return this.sessionManager.buildSessionContext().messages.some((value) => {
			const message: unknown = value;
			if (!isRecord(message)) return false;
			return message.role === "user" && matches(plainTextOf(message.content));
		});
	}

	private buildRuntimeTools(preloaded?: {
		securityLoad: LoadedSecurityConfig;
		toolsLoad: LoadedToolsConfig;
	}): AgentTool<any>[] {
		const securityLoad = preloaded?.securityLoad ?? this.loadSecurityConfig();
		const toolsLoad = preloaded?.toolsLoad ?? loadToolsConfigWithDiagnostics(this.appHomeDir);
		reportConfigDiagnostics([...securityLoad.diagnostics, ...toolsLoad.diagnostics], this.channelId);
		this.tasksEnabled = toolsLoad.config.tools.tasks.enabled;

		const active = createPipiclawTools({
			requestScoped: this.deps.profile.kind === "request",
			jobManager: this.jobManager,
			onUserSteer: this.deps.onUserSteer,
			registerJobPickup: (receipt) => {
				this.runState.pendingJobPickups.push(receipt);
			},
			runManager: this.runManager,
			executor: this.executor,
			fileStore: this.fileStore,
			getCurrentModel: () => this.models.activeModel,
			getAvailableModels: () => this.modelRegistry.getAvailable(),
			modelRequests: this.modelRequests,
			workspaceDir: this.workspaceDir,
			appHomeDir: this.appHomeDir,
			cwd: this.cwd,
			desk: this.conversation.desk,
			deskDir: this.deskDir,
			channelId: this.channelId,
			describeConversation: this.describeConversation,
			getSubAgentDiscovery: () => this.subAgentDiscovery,
			getSubAgentModelReference: () => this.settingsManager.getSubAgentModelReference(),
			resolveFallbackModel: () => this.models.resolveFallbackModel(),
			securityConfig: securityLoad.config,
			toolsConfig: toolsLoad.config,
			sendMedia: this.sendMedia,
			groupMessenger: this.deps.groupMessenger,
			...(this.deps.profile.kind === "task" ? { taskSession: this.deps.profile.session } : {}),
			...(this.deps.profile.kind === "chat"
				? {
						taskControl: this.deps.getTaskControl?.(),
						captureParentForkSnapshot: () => {
							if (!this.sessionInitialized) return undefined;
							const model = this.session.model ?? this.models.activeModel;
							return {
								sessionSystemPrompt: this.agent.state.systemPrompt,
								finalSystemPrompt: this.lastFinalPrompt,
								tools: [...this.agent.state.tools],
								messages: [...this.session.messages],
								model,
								thinkingLevel: this.session.thinkingLevel as SubAgentThinkingLevel,
							};
						},
					}
				: {}),
		});
		this.currentTools = active;
		// Tool schemas are billed with the system prompt and, unlike it, nothing trims them.
		// Warn where the prompt's own budget diagnostics are reported, once per tool rebuild.
		const schemas = measureToolSchemas(active);
		if (schemas.units > TOOL_SCHEMA_TARGET_UNITS) {
			log.logWarn("agent.tools.schema_over_budget", "Tool schemas over budget", {
				channelId: this.channelId,
				reason: toolSchemaBudgetWarning(schemas),
			});
		}
		return active.map((tool) => withExecutionTrace(tool, () => this.trace.fields()));
	}

	private rebuildSessionTools(preloaded?: { securityLoad: LoadedSecurityConfig; toolsLoad: LoadedToolsConfig }): void {
		const tools = this.buildRuntimeTools(preloaded);
		setSessionBaseToolsOverride(this.session, tools, this.channelId);
		this.agent.state.tools = tools;
		this.session.setActiveToolsByName(tools.map((tool) => tool.name));
	}

	// === Session event subscription ===

	private subscribeToSessionEvents(): void {
		this.sessionUnsubscribe?.();
		this.sessionUnsubscribe = this.session.subscribe((event: unknown) => {
			// Observation is deliberately before our consumer and must never alter a turn.
			try {
				this.onSessionEvent?.(event, this.channelId);
			} catch (err) {
				log.logWarn("agent.session.observer_failed", "Session observer failed", {
					channelId: this.channelId,
					reason: errorMessage(err),
				});
			}
			this.trace.observe(event);
			if (isRecord(event) && event.type === "message_start") {
				this.deps.markStreaming();
			}
			if (isRecord(event) && "reason" in event && event.reason === "new") {
				this.firstTurnMemoryBootstrapPending = true;
				this.lastCommittedTurnContextFingerprint = undefined;
			}
			// Compaction rewrites the first-turn bootstrap into a summary; re-inject the authoritative
			// index and turn context on the next turn so memory and environment facts stay current.
			if (isAutoCompactionEndEvent(event) && !event.aborted && !event.errorMessage) {
				this.firstTurnMemoryBootstrapPending = true;
				this.lastCommittedTurnContextFingerprint = undefined;
			}
			// Pi 1.8 clears `_isAgentRunActive` right before emitting `agent_settled` (after `agent_end`
			// and any post-run compaction). Use a macrotask on `compaction_end` so `finally` clears
			// compaction flags before `flushIfIdle` checks busy state.
			if (isRecord(event) && event.type === "agent_settled") {
				queueMicrotask(() => {
					if (!this.retired) void this.sessionResourceGate.flushIfIdle();
				});
			} else if (isAutoCompactionEndEvent(event)) {
				setTimeout(() => {
					if (!this.retired) void this.sessionResourceGate.flushIfIdle();
				}, 0);
			}
			if (!this.runState.ctx || !this.runState.logCtx || !this.runState.queue) return;
			// The SDK listener signature is `(event) => void`, so the promise below is fire-and-forget.
			// Without this catch, a rejection inside handleSessionEvent becomes an unhandled rejection
			// that terminates the daemon under Node's default policy.
			handleSessionEvent(event, {
				ctx: this.runState.ctx,
				logCtx: this.runState.logCtx,
				queue: this.runState.queue,
				pendingTools: this.runState.pendingTools,
				store: this.runState.store,
				runState: this.runState,
				memoryLifecycle: this.memoryLifecycle,
				ledger: this.ledger,
				isModelCostKnown: (reference) => {
					const model = findExactModelReferenceMatch(reference, this.modelRegistry.getAvailable()).match;
					return model ? hasKnownModelPricing(model) : false;
				},
				refreshSessionResources: () => this.refreshSessionResources(),
				skillsDirs: getSkillRoots(this.workspaceDir).map(({ dir }) => dir),
				hasQueuedMessages: () => this.session.agent.hasQueuedMessages(),
			}).catch((err) => {
				log.logWarn("agent.session.handler_failed", "Session event handler failed", {
					channelId: this.channelId,
					reason: errorMessage(err),
				});
			});
		});
	}
}
