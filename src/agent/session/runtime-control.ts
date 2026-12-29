/**
 * Structured runtime-control operations on a live `SessionHost` (used by Web Console without
 * scraping slash-command Markdown replies).
 */
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { PrivateInputPort } from "../../channel/private-input.js";
import type { GroupMessenger, SendMedia, TriggerEndpointInfo } from "../../channel/transport.js";
import type { PipiclawSettingsManager } from "../../config/settings.js";
import { loadToolsConfigWithDiagnostics } from "../../config/tools.js";
import type { Executor } from "../../executor.js";
import type { FileStore } from "../../file-store.js";
import type { DeskJobManager } from "../../jobs/manager.js";
import type { McpManagerPort } from "../../mcp/types.js";
import { retireModelRuntime } from "../../models/credential-work.js";
import { findModelReferenceMatch, formatModelReference } from "../../models/reference.js";
import type { ModelRequests } from "../../models/requests.js";
import {
	createModelRuntime,
	refreshModelRegistry,
	resolveInitialModel,
	wrapModelRegistry,
} from "../../models/runtime.js";
import { loadSecurityConfigWithDiagnostics } from "../../security/config.js";
import { estimateTokens } from "../../shared/format.js";
import { loadPipiclawSkills } from "../../skills/loader.js";
import { discoverSubAgents } from "../../subagents/discovery.js";
import type { SubAgentRunManager } from "../../subagents/runs.js";
import { createPipiclawTools } from "../../tools/index.js";
import {
	measureToolSchemas,
	type PromptTurnContextStats,
	renderContextReport,
	TOOL_SCHEMA_TARGET_UNITS,
} from "../prompt/manifest.js";
import type { RunnerCompactResult, RunnerContextSnapshot, RunnerRuntimePatch } from "../types.js";
import type { ModelSelection } from "./model-selection.js";
import type { SessionHost } from "./session-host.js";
import { buildSessionSystemPrompt } from "./session-prompt.js";

export async function buildRunnerContextSnapshot(
	host: SessionHost,
	lastTurn: PromptTurnContextStats | undefined,
): Promise<RunnerContextSnapshot> {
	await host.ensureSessionReady();
	const session = host.session;
	const build = host.lastPromptBuild ?? host.buildSystemPrompt();
	const skills = host.currentSkills.skills.map((skill) => ({ name: skill.name, description: skill.description }));
	const toolNames = host.currentTools.map((tool) => tool.name);
	const toolSchemas = measureToolSchemas(host.currentTools);
	const tokens = session.getSessionStats().tokens;
	const markdown = renderContextReport({
		build,
		skills,
		finalPrompt: host.lastFinalPrompt,
		toolNames,
		toolSchemas,
		soul: host.lastWorkspaceResources?.soul,
		agents: host.lastWorkspaceResources?.agents,
		lastTurn,
		sessionUsage: tokens,
		detail: true,
	});
	const totalInput = tokens.input + tokens.cacheRead + tokens.cacheWrite;
	const cacheHitRate = totalInput > 0 ? tokens.cacheRead / totalInput : undefined;
	return {
		markdown,
		totalUnits: build.totalUnits,
		runtimeAuthoredUnits: build.runtimeAuthoredUnits,
		estimatedTokens: build.estimatedTokens,
		toolSchemaUnits: toolSchemas.units,
		toolSchemaTargetUnits: TOOL_SCHEMA_TARGET_UNITS,
		toolCount: toolNames.length,
		tools: toolNames,
		skills,
		sections: build.sections.map((section) => ({
			id: section.id,
			source: section.source,
			cacheClass: section.cacheClass,
			injectedUnits: section.injectedUnits,
			truncated: section.truncated,
		})),
		...(lastTurn
			? {
					lastTurn: {
						durableMemoryUnits: lastTurn.durableMemoryUnits,
						taskDigestUnits: lastTurn.taskDigestUnits,
						channelCapsuleUnits: lastTurn.channelCapsuleUnits,
						userMessageChars: lastTurn.userMessageChars,
					},
				}
			: {}),
		sessionUsage: {
			input: tokens.input,
			cacheRead: tokens.cacheRead,
			cacheWrite: tokens.cacheWrite,
			...(cacheHitRate !== undefined ? { cacheHitRate } : {}),
		},
	};
}

export async function applyRunnerRuntimePatch(
	host: SessionHost,
	models: ModelSelection,
	settingsManager: PipiclawSettingsManager,
	patch: RunnerRuntimePatch,
): Promise<void> {
	await host.ensureSessionReady();
	const session = host.session;

	if (patch.model !== undefined) {
		await refreshModelRegistry(host.modelRuntime);
		const available = host.modelRegistry.getAvailable();
		const resolution = findModelReferenceMatch(patch.model, available);
		if (!resolution.match) {
			if (resolution.ambiguous) {
				throw new Error(`Ambiguous model reference "${patch.model}". Specify "provider/model".`);
			}
			throw new Error(`Unknown or unconfigured model "${patch.model}".`);
		}
		const targetModel = resolution.match;
		await models.setModelWithThinkingPreservation(targetModel);
		models.activeModel = targetModel;
		models.clearFallbackState();
		if (patch.setDefault) {
			settingsManager.setDefaultModelReference(formatModelReference(targetModel));
		}
	} else if (patch.setDefault && patch.thinking === undefined) {
		await refreshModelRegistry(host.modelRuntime);
		const current = session.model ?? models.activeModel;
		const available = host.modelRegistry.getAvailable();
		const configured = available.some((m) => m.provider === current.provider && m.id === current.id);
		if (!configured) {
			throw new Error("Current model has no configured credentials and cannot be saved as default.");
		}
		settingsManager.setDefaultModelReference(formatModelReference(current));
	}

	if (patch.thinking !== undefined) {
		const availableLevels = session.getAvailableThinkingLevels();
		const target = patch.thinking.toLowerCase() as ThinkingLevel;
		if (!availableLevels.includes(target)) {
			throw new Error(
				`Thinking level "${patch.thinking}" is not supported by the current model. Available: ${availableLevels.join(", ")}`,
			);
		}
		models.setThinkingLevelCompat(target);
		if (patch.setDefault) {
			settingsManager.setDefaultThinkingLevel(target);
		}
	}
}

export async function runRunnerCompaction(host: SessionHost, instructions?: string): Promise<RunnerCompactResult> {
	await host.ensureSessionReady();
	const result = await host.session.compact(instructions);
	return {
		summary: result.summary,
		tokensBefore: result.tokensBefore,
		estimatedTokensAfter: result.estimatedTokensAfter ?? estimateTokens(result.summary),
	};
}

export async function runRunnerReload(host: SessionHost): Promise<{ warnings: string[] }> {
	await host.ensureSessionReady();
	const warnings = await host.refreshSessionResources();
	return { warnings };
}

function passiveStub<T extends object>(label: string): T {
	return new Proxy({} as T, {
		get: () => () => {
			throw new Error(`Passive context snapshot cannot invoke ${label}.`);
		},
	});
}

/**
 * Assemble a read-only `RunnerContextSnapshot` without instantiating an `AgentRunner` or binding
 * the channel. Used when inspecting a brand-new or idle conversation in Web Console.
 */
export async function buildPassiveContextSnapshot(input: {
	appHomeDir: string;
	workspaceDir: string;
	authConfigPath: string;
	modelsConfigPath: string;
	desk: string;
	deskDir: string;
	cwd: string;
	channelId: string;
	settingsManager: PipiclawSettingsManager;
	jobManager: DeskJobManager;
	runManager: SubAgentRunManager;
	mcpManager?: McpManagerPort;
	hasSendMedia?: boolean;
	hasPrivateInput?: boolean;
	hasGroupMessenger?: boolean;
	triggerEndpoints?: TriggerEndpointInfo;
}): Promise<RunnerContextSnapshot> {
	const toolsConfig = loadToolsConfigWithDiagnostics(input.appHomeDir).config;
	const securityConfig = loadSecurityConfigWithDiagnostics(input.appHomeDir).config;
	const skillResult = loadPipiclawSkills({
		workspaceDir: input.workspaceDir,
		securityConfig,
		securityContext: {
			agentWorkspaceDir: input.workspaceDir,
			cwd: input.cwd,
			appHomeDir: input.appHomeDir,
		},
		channelId: input.channelId,
	});
	const skills = skillResult.skills.map((skill) => ({ name: skill.name, description: skill.description }));

	input.settingsManager.reload();
	const runtime = await createModelRuntime({
		authConfigPath: input.authConfigPath,
		modelsConfigPath: input.modelsConfigPath,
	});
	try {
		const registry = wrapModelRegistry(runtime);
		const available = registry.getAvailable();
		const initial = resolveInitialModel(registry, input.settingsManager, runtime);
		const subAgentDiscovery = discoverSubAgents(input.workspaceDir, available, {
			webEnabled: toolsConfig.tools.web.enabled,
		});
		const tools = createPipiclawTools({
			jobManager: input.jobManager,
			runManager: input.runManager,
			executor: passiveStub<Executor>("executor"),
			fileStore: passiveStub<FileStore>("fileStore"),
			getCurrentModel: () => initial,
			getAvailableModels: () => available,
			modelRequests: passiveStub<ModelRequests>("modelRequests"),
			workspaceDir: input.workspaceDir,
			appHomeDir: input.appHomeDir,
			cwd: input.cwd,
			desk: input.desk,
			deskDir: input.deskDir,
			channelId: input.channelId,
			getSubAgentDiscovery: () => subAgentDiscovery,
			getSubAgentModelReference: () => input.settingsManager.getSubAgentModelReference(),
			securityConfig,
			toolsConfig,
			...(input.hasSendMedia ? { sendMedia: passiveStub<SendMedia>("sendMedia") } : {}),
			...(input.hasPrivateInput ? { privateInput: passiveStub<PrivateInputPort>("privateInput") } : {}),
			...(input.hasGroupMessenger ? { groupMessenger: passiveStub<GroupMessenger>("groupMessenger") } : {}),
			mcpManager: input.mcpManager,
			triggerEndpoints: input.triggerEndpoints,
		});
		const { build, resources } = buildSessionSystemPrompt({
			channelId: input.channelId,
			workspaceDir: input.workspaceDir,
			profile: { kind: "chat" },
			tools,
			subAgentDiscovery,
			mcpServers: input.mcpManager?.listEnabledServerSummaries(),
		});
		const toolNames = tools.map((tool) => tool.name);
		const toolSchemas = measureToolSchemas(tools);
		const markdown = renderContextReport({
			build,
			skills,
			toolNames,
			toolSchemas,
			soul: resources.soul,
			agents: resources.agents,
			detail: true,
		});
		return {
			markdown,
			totalUnits: build.totalUnits,
			runtimeAuthoredUnits: build.runtimeAuthoredUnits,
			estimatedTokens: build.estimatedTokens,
			toolSchemaUnits: toolSchemas.units,
			toolSchemaTargetUnits: TOOL_SCHEMA_TARGET_UNITS,
			toolCount: toolNames.length,
			tools: toolNames,
			skills,
			sections: build.sections.map((section) => ({
				id: section.id,
				source: section.source,
				cacheClass: section.cacheClass,
				injectedUnits: section.injectedUnits,
				truncated: section.truncated,
			})),
		};
	} finally {
		await retireModelRuntime(runtime);
	}
}
