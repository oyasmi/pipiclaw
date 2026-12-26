import { loadToolsConfig } from "../config/tools.js";
import { retireModelRuntime } from "../models/credential-work.js";
import { createModelRuntime, wrapModelRegistry } from "../models/runtime.js";
import { discoverSubAgents } from "./discovery.js";
import type { SubAgentDiscoveryResult } from "./types.js";

/**
 * Resolve the role directory for `/subagents roles` when no `ChannelRunner` is currently active
 * for the channel — mirrors `loadDetachedMaintenanceContext` in
 * `agent/maintenance-context.ts`: deliberately much lighter than a full runner (no Agent, no
 * AgentSession, no tool set), just enough to resolve model references in role frontmatter so
 * `unavailable` reasons are accurate instead of guessed from an empty model list.
 */
export async function loadDetachedSubAgentDiscovery(options: {
	workspaceDir: string;
	appHomeDir?: string;
	authConfigPath: string;
	modelsConfigPath: string;
}): Promise<SubAgentDiscoveryResult> {
	const modelRuntime = await createModelRuntime({
		authConfigPath: options.authConfigPath,
		modelsConfigPath: options.modelsConfigPath,
	});
	try {
		const modelRegistry = wrapModelRegistry(modelRuntime);
		const webEnabled = options.appHomeDir ? loadToolsConfig(options.appHomeDir).tools.web.enabled : true;
		return discoverSubAgents(options.workspaceDir, modelRegistry.getAvailable(), { webEnabled });
	} finally {
		await retireModelRuntime(modelRuntime);
	}
}
