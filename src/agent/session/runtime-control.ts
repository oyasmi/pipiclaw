/**
 * Structured runtime-control operations on a live `SessionHost` (used by Web Console without
 * scraping slash-command Markdown replies).
 */
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import type { PipiclawSettingsManager } from "../../config/settings.js";
import { findModelReferenceMatch, formatModelReference } from "../../models/reference.js";
import { estimateTokens } from "../../shared/format.js";
import {
	measureToolSchemas,
	type PromptTurnContextStats,
	renderContextReport,
	TOOL_SCHEMA_TARGET_UNITS,
} from "../prompt/manifest.js";
import type { RunnerCompactResult, RunnerContextSnapshot, RunnerRuntimePatch } from "../types.js";
import type { ModelSelection } from "./model-selection.js";
import type { SessionHost } from "./session-host.js";

export async function buildRunnerContextSnapshot(
	host: SessionHost,
	session: AgentSession,
	lastTurn: PromptTurnContextStats | undefined,
): Promise<RunnerContextSnapshot> {
	await host.ensureSessionReady();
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
	session: AgentSession,
	models: ModelSelection,
	settingsManager: PipiclawSettingsManager,
	patch: RunnerRuntimePatch,
): Promise<void> {
	await host.ensureSessionReady();

	if (patch.model !== undefined) {
		const available = host.modelRegistry.getAvailable();
		const resolution = findModelReferenceMatch(patch.model, available);
		if (!resolution.match) {
			if (resolution.ambiguous) {
				throw new Error(`Ambiguous model reference "${patch.model}". Specify "provider/model".`);
			}
			throw new Error(`Unknown or unconfigured model "${patch.model}".`);
		}
		const targetModel = resolution.match;
		models.activeModel = targetModel;
		models.clearFallbackState();
		await models.setModelWithThinkingPreservation(targetModel);
		if (patch.setDefault) {
			settingsManager.setDefaultModelReference(formatModelReference(targetModel));
		}
	} else if (patch.setDefault && patch.thinking === undefined) {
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

export async function runRunnerCompaction(
	host: SessionHost,
	session: AgentSession,
	instructions?: string,
): Promise<RunnerCompactResult> {
	await host.ensureSessionReady();
	const result = await session.compact(instructions);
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
