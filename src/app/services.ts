import { PipiclawSettingsManager } from "../config/settings.js";
import { loadToolsConfigWithDiagnostics } from "../config/tools.js";
import * as log from "../log.js";
import { loadSecurityConfigWithDiagnostics } from "../security/config.js";
import { dedupeConfigDiagnostics, formatConfigDiagnostic } from "../shared/config-diagnostic.js";
import { type BootstrapPaths, DEFAULT_BOOTSTRAP_PATHS } from "./home.js";
import { installLlmProxy } from "./proxy.js";

/**
 * Transport-neutral app services shared by the daemon runtime, the terminal TUI, and the
 * `pipiclaw auth` CLI: installs the LLM proxy, loads `config.jsonc` settings, and logs config
 * diagnostics without touching channel credentials.
 */
export function prepareAppServices(paths: BootstrapPaths = DEFAULT_BOOTSTRAP_PATHS): {
	settingsManager: PipiclawSettingsManager;
} {
	installLlmProxy();

	const settingsManager = new PipiclawSettingsManager(paths.appHomeDir);
	for (const { scope, error } of settingsManager.drainErrors()) {
		log.logWarn("config.settings.load_failed", "Config load failed", {
			reason: error.message,
			fields: { scope, path: paths.configPath },
		});
	}
	const diagnostics = dedupeConfigDiagnostics([
		...settingsManager.getDiagnostics().filter((d) => d.severity !== "error"),
		...loadToolsConfigWithDiagnostics(paths.appHomeDir).diagnostics,
		...loadSecurityConfigWithDiagnostics(paths.appHomeDir).diagnostics,
	]);
	for (const diagnostic of diagnostics) {
		log.logWarn("config.diagnostic", formatConfigDiagnostic(diagnostic), { fields: { path: diagnostic.path } });
	}

	return { settingsManager };
}
