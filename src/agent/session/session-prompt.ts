/**
 * Session-level system prompt assembly and `DefaultResourceLoader` construction, extracted from
 * `session-host.ts` so prompt/extension wiring stays focused and `session-host.ts` keeps headroom.
 */
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { DefaultResourceLoader, type ResourceLoader } from "@earendil-works/pi-coding-agent";
import type { PipiclawSettingsManager } from "../../config/settings.js";
import type { DeskConversation } from "../../desk/types.js";
import * as log from "../../log.js";
import { handleMemoryCommand } from "../../memory/commands.js";
import type { MemoryLifecycle } from "../../memory/lifecycle.js";
import { formatModelReference } from "../../models/reference.js";
import { refreshModelRegistry } from "../../models/runtime.js";
import { loadRuntimePlaybookCatalog, selectRuntimePlaybooks } from "../../playbooks/catalog.js";
import type { PipiclawSkillsResult } from "../../skills/types.js";
import { getExternalHarness } from "../../subagents/external/registry.js";
import type { SubAgentDiscoveryResult } from "../../subagents/types.js";
import { TOOL_NAMES } from "../../tools/registry.js";
import { buildPipiclawSystemPrompt } from "../prompt/builder.js";
import { createPromptBoundaryExtension } from "../prompt/extension.js";
import { loadWorkspacePromptResources, type WorkspacePromptResources } from "../prompt/resources.js";
import type { McpServerPromptSummary, PromptBuildResult } from "../prompt/types.js";
import type { RunnerProfile } from "../types.js";
import { createCommandExtension } from "./command-extension.js";
import type { SessionCompaction } from "./compaction.js";
import { getLastAssistantUsage } from "./event-guards.js";
import type { ModelSelection } from "./model-selection.js";
import { asSdkSettingsManager } from "./session-adapter.js";

export function buildSessionSystemPrompt(input: {
	channelId: string;
	workspaceDir: string;
	profile: RunnerProfile;
	tools: readonly AgentTool<any>[];
	subAgentDiscovery: SubAgentDiscoveryResult;
	mcpServers?: readonly McpServerPromptSummary[];
	previousFingerprint?: string;
}): { build: PromptBuildResult; resources: WorkspacePromptResources } {
	const toolNames = input.tools.map((tool) => tool.name);
	const resources = loadWorkspacePromptResources(input.workspaceDir);
	const build = buildPipiclawSystemPrompt({
		tools: input.tools.map((tool) => ({
			name: tool.name,
			description: tool.description,
		})),
		soul: resources.soul,
		agents: resources.agents,
		playbooks: selectRuntimePlaybooks(loadRuntimePlaybookCatalog(TOOL_NAMES), toolNames, {
			taskMode: input.profile.kind === "task" ? input.profile.session.mode : undefined,
		}),
		subAgents: input.subAgentDiscovery.agents.map((agent) => ({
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
		mcpServers: input.mcpServers,
	});

	for (const diagnostic of [...resources.diagnostics, ...build.diagnostics]) {
		if (diagnostic.level === "info") continue;
		log.logWarn("agent.prompt.diagnostic", "Prompt section diagnostic", {
			channelId: input.channelId,
			reason: diagnostic.message,
			fields: { level: diagnostic.level, section: diagnostic.sectionId },
		});
	}
	// Only a real change is worth a line: a reload that produced the same bytes is noise.
	if (input.previousFingerprint !== build.fingerprint) {
		log.logInfo(
			`[${input.channelId}] System prompt rebuilt: ${build.totalChars} chars, ~${build.estimatedTokens} tokens, sha256:${build.fingerprint.slice(0, 12)} (was ${input.previousFingerprint ? `sha256:${input.previousFingerprint.slice(0, 12)}` : "none"})`,
		);
	}
	return { build, resources };
}

export function createSessionResourceLoader(deps: {
	cwd: string;
	appHomeDir: string;
	channelId: string;
	conversation: DeskConversation;
	settingsManager: PipiclawSettingsManager;
	compaction: SessionCompaction;
	memoryLifecycle: MemoryLifecycle;
	models: ModelSelection;
	getSession: () => import("@earendil-works/pi-coding-agent").AgentSession;
	getModelRuntime: () => import("@earendil-works/pi-coding-agent").ModelRuntime;
	getModelRegistry: () => import("@earendil-works/pi-coding-agent").ModelRegistry;
	getCurrentSkills: () => PipiclawSkillsResult;
	getLastPromptFooter: () => string;
	setLastFinalPrompt: (prompt: string) => void;
	buildSystemPrompt: () => PromptBuildResult;
	refreshSessionResources: () => Promise<string[]>;
}): ResourceLoader {
	let lastDiagnosticFingerprint = "";
	return new DefaultResourceLoader({
		cwd: deps.cwd,
		agentDir: deps.appHomeDir,
		settingsManager: asSdkSettingsManager(deps.settingsManager),
		extensionFactories: [
			deps.compaction.createExtensionFactory(),
			deps.memoryLifecycle.createExtensionFactory(),
			createPromptBoundaryExtension({
				getFooter: deps.getLastPromptFooter,
				onFinalPrompt: deps.setLastFinalPrompt,
			}),
			createCommandExtension({
				getCurrentModel: () => deps.getSession().model ?? deps.models.activeModel,
				getAvailableModels: async () => {
					await refreshModelRegistry(deps.getModelRuntime());
					return deps.getModelRegistry().getAvailable();
				},
				getSessionStats: () => deps.getSession().getSessionStats(),
				getThinkingLevel: () => deps.getSession().thinkingLevel,
				getAvailableThinkingLevels: () => deps.getSession().getAvailableThinkingLevels(),
				setThinkingLevel: (level) => deps.models.setThinkingLevelCompat(level),
				setDefaultThinkingLevel: (level) => deps.settingsManager.setDefaultThinkingLevel(level),
				cycleThinkingLevel: () => deps.models.cycleThinkingLevelCompat(),
				getLastResponseModel: () => getLastAssistantUsage(deps.getSession().messages)?.responseModel,
				switchModel: async (model) => {
					await deps.models.setModelWithThinkingPreservation(model);
					deps.models.activeModel = model;
					// Manual /model switch redefines the preferred model and clears fallback state.
					deps.models.clearFallbackState();
				},
				setDefaultModel: (model) => deps.settingsManager.setDefaultModelReference(formatModelReference(model)),
				refreshSessionResources: deps.refreshSessionResources,
				runMemoryCommand: async (args) =>
					handleMemoryCommand({
						conversation: deps.conversation,
						appHomeDir: deps.appHomeDir,
						args,
						triggerBoundaryReflect: () => {
							void deps.memoryLifecycle.resumeBoundaryReflect({ ignoreBackoff: true, maxBatches: 5 });
						},
					}),
			}),
		],
		// Pipiclaw owns the base prompt: with a custom prompt present, pi emits no
		// default identity, no pi docs index and no `Available tools: (none)` block.
		systemPromptOverride: () => deps.buildSystemPrompt().text,
		// Nothing may slip in behind the section pipeline — not pi's app-level
		// APPEND_SYSTEM.md, not a base append. SOUL/AGENTS are rendered as sections.
		appendSystemPromptOverride: () => [],
		agentsFilesOverride: () => ({ agentsFiles: [] }),
		// SDK renders/expands skills; only our two-source catalog may enter the session.
		noSkills: true,
		skillsOverride: () => {
			const skills = deps.getCurrentSkills();
			const fingerprint = JSON.stringify(
				skills.diagnostics.map((d) => [d.type, d.rejected ?? false, d.path ?? "", d.message]),
			);
			if (fingerprint !== lastDiagnosticFingerprint) {
				lastDiagnosticFingerprint = fingerprint;
				for (const diagnostic of skills.diagnostics) {
					if (diagnostic.type === "collision" && !diagnostic.rejected) {
						log.logEvent("debug", "agent.skills.shadowed", "Skill shadowed by higher-priority root", {
							ctx: { channelId: deps.channelId },
							fields: { path: diagnostic.path, reason: diagnostic.message },
						});
					} else {
						log.logWarn("agent.skills.load", "Skill loading failed", {
							channelId: deps.channelId,
							reason: diagnostic.message,
							fields: { type: diagnostic.type, path: diagnostic.path },
						});
					}
				}
			}
			return skills;
		},
	});
}
