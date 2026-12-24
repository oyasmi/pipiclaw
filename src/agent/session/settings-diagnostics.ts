import { join } from "node:path";
import type { PipiclawSettingsManager } from "../../config/settings.js";
import * as log from "../../log.js";
import { type ConfigDiagnostic, formatConfigDiagnostic } from "../../shared/config-diagnostic.js";
import type { PipiclawSkillsResult } from "../../skills/types.js";
import type { SubAgentDiscoveryResult } from "../../subagents/types.js";

/** Surface settings.json load errors (once drained) as warnings; shared by construction and reload. */
export function reportSettingsDiagnostics(
	settingsManager: PipiclawSettingsManager,
	channelId: string,
	appHomeDir: string,
): void {
	for (const { scope, error } of settingsManager.drainErrors()) {
		log.logWarn("config.settings.load_failed", "Settings load failed", {
			channelId,
			reason: error.message,
			fields: { scope, path: join(appHomeDir, "settings.json") },
		});
	}
}

export function reportConfigDiagnostics(diagnostics: ConfigDiagnostic[], channelId: string): void {
	for (const diagnostic of diagnostics) {
		log.logWarn("config.diagnostic", formatConfigDiagnostic(diagnostic), {
			channelId: channelId,
			fields: { path: diagnostic.path },
		});
	}
}

/** Collect human-readable reload diagnostics across config files, models, skills, and sub-agents. */
export function collectReloadWarnings(input: {
	settings: ConfigDiagnostic[];
	tools: ConfigDiagnostic[];
	security: ConfigDiagnostic[];
	modelsError?: string;
	skills: PipiclawSkillsResult;
	subAgents: SubAgentDiscoveryResult;
}): string[] {
	const warnings: string[] = [];
	for (const diagnostic of input.settings) warnings.push(`settings.json：${diagnostic.message}`);
	for (const diagnostic of input.tools) warnings.push(`tools.json：${diagnostic.message}`);
	for (const diagnostic of input.security) warnings.push(`security.json：${diagnostic.message}`);
	if (input.modelsError) warnings.push(`models.json：${input.modelsError}`);
	for (const skill of input.skills.diagnostics) {
		if (skill.rejected) warnings.push(`技能 ${skill.name ?? skill.path ?? "unknown"}：${skill.message}`);
	}
	for (const warning of input.subAgents.warnings) warnings.push(`角色目录：${warning}`);
	return warnings;
}
