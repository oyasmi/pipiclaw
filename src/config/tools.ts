/**
 * `tools.json`: the web and autonomous-task tool settings — their types, defaults,
 * the loader with diagnostics, and the path of the file.
 */
import { join } from "node:path";
import { APP_HOME_DIR } from "../paths.js";
import {
	type AllowedKeyTree,
	type ConfigDiagnostic,
	collectUnknownConfigKeys,
	loadJsonConfig,
	pushConfigWarning,
} from "../shared/config-diagnostic.js";
import type { AssertNoMissingKeys } from "../shared/exact-keys.js";
import { isRecord } from "../shared/type-guards.js";

const WEB_SEARCH_PROVIDERS = ["tavily", "jina", "searxng", "duckduckgo", "parallel"] as const;
export type WebSearchProvider = (typeof WEB_SEARCH_PROVIDERS)[number];
export type ParallelSearchMode = "fast" | "advanced";

export interface WebSearchBackendConfig {
	provider: WebSearchProvider;
	apiKey: string;
	baseUrl: string;
	/** Only used by `provider: "parallel"` (`"fast"` default, or `"advanced"`). */
	mode?: ParallelSearchMode;
}

export interface PipiclawWebSearchConfig extends WebSearchBackendConfig {
	fallback: WebSearchBackendConfig | null;
}

export interface PipiclawWebFetchConfig {
	enableJinaFallback: boolean;
}

export interface PipiclawWebToolsConfig {
	enabled: boolean;
	proxy: string | null;
	search: PipiclawWebSearchConfig;
	fetch: PipiclawWebFetchConfig;
}

export interface PipiclawToolsConfig {
	tools: {
		web: PipiclawWebToolsConfig;
		/**
		 * Master switch for the autonomous long-running task mechanism: gates the
		 * task_* tools, the task lane (new steps), and the per-turn task digest
		 * together. Core capabilities (read/bash/edit/write/grep/glob, memory, skills,
		 * events, background jobs, subagent delegation) are always on and have no switches.
		 */
		tasks: {
			enabled: boolean;
		};
	};
}

export interface LoadedToolsConfig {
	config: PipiclawToolsConfig;
	diagnostics: ConfigDiagnostic[];
}

/**
 * Every `tools.<key>` section in `tools.json`. Kept in sync with
 * `PipiclawToolsConfig["tools"]` by `satisfies` (rejects an extra/misspelled entry) and
 * `AssertNoMissingKeys` (rejects a section with no entry here) — both at `npm run typecheck`.
 */
export const TOOLS_CONFIG_SECTION_KEYS = [
	"web",
	"tasks",
] as const satisfies readonly (keyof PipiclawToolsConfig["tools"])[];
const _toolsConfigKeysComplete: AssertNoMissingKeys<PipiclawToolsConfig["tools"], typeof TOOLS_CONFIG_SECTION_KEYS> =
	true;
void _toolsConfigKeysComplete;

const DEFAULT_SEARCH_BACKEND: WebSearchBackendConfig = { provider: "duckduckgo", apiKey: "", baseUrl: "" };

export const DEFAULT_TOOLS_CONFIG: PipiclawToolsConfig = {
	tools: {
		web: {
			enabled: false,
			proxy: null,
			search: {
				...DEFAULT_SEARCH_BACKEND,
				fallback: null,
			},
			fetch: {
				enableJinaFallback: false,
			},
		},
		tasks: {
			enabled: true,
		},
	},
};

function asTrimmedString(value: unknown, fallback = ""): string {
	return typeof value === "string" ? value.trim() : fallback;
}

function asOptionalProxy(value: unknown): string | null {
	if (value === null || value === undefined || typeof value !== "string") {
		return null;
	}
	const trimmed = value.trim();
	return trimmed.length > 0 ? trimmed : null;
}

function pushInvalidValueDiagnostic(
	diagnostics: ConfigDiagnostic[],
	configPath: string,
	field: string,
	message: string,
): void {
	pushConfigWarning(diagnostics, "tools", configPath, field, message);
}

const TOOLS_ALLOWED_KEYS: AllowedKeyTree = {
	$schema: true,
	_examples: true,
	_notes: true,
	tools: {
		web: {
			enabled: true,
			proxy: true,
			search: {
				provider: true,
				apiKey: true,
				baseUrl: true,
				mode: true,
				fallback: {
					provider: true,
					apiKey: true,
					baseUrl: true,
					mode: true,
				},
			},
			fetch: {
				enableJinaFallback: true,
			},
		},
		tasks: { enabled: true },
	},
};

const TOOLS_RENAMED_KEYS = new Set(["tools.web.enable", "tools.web.search.parallelMode"]);

function readSearchBackend(
	value: Record<string, unknown>,
	fieldPrefix: string,
	configPath: string,
	diagnostics: ConfigDiagnostic[],
): WebSearchBackendConfig | null {
	const name = asTrimmedString(value.provider).toLowerCase();
	const provider = WEB_SEARCH_PROVIDERS.find((candidate) => candidate === name);
	if (!provider) return null;
	let mode: ParallelSearchMode | undefined;
	if (value.mode !== undefined) {
		if (value.mode === "fast" || value.mode === "advanced") {
			mode = value.mode;
		} else {
			pushInvalidValueDiagnostic(
				diagnostics,
				configPath,
				`${fieldPrefix}.mode`,
				'expected "fast" or "advanced"; using fast',
			);
		}
	}
	return {
		provider,
		apiKey: asTrimmedString(value.apiKey),
		baseUrl: asTrimmedString(value.baseUrl),
		...(mode ? { mode } : {}),
	};
}

function mergeToolsConfig(source: unknown, configPath: string, diagnostics: ConfigDiagnostic[]): PipiclawToolsConfig {
	if (!isRecord(source)) {
		pushInvalidValueDiagnostic(diagnostics, configPath, "root", "expected a JSON object; using defaults");
		return DEFAULT_TOOLS_CONFIG;
	}

	const tools = isRecord(source.tools) ? source.tools : {};
	const web = isRecord(tools.web) ? tools.web : {};
	const tasks = isRecord(tools.tasks) ? tools.tasks : {};
	const search = isRecord(web.search) ? web.search : {};
	const fetch = isRecord(web.fetch) ? web.fetch : {};

	if (web.enable !== undefined) {
		pushInvalidValueDiagnostic(
			diagnostics,
			configPath,
			"tools.web.enable",
			"renamed to tools.web.enabled and ignored; rename it to tools.web.enabled in tools.json",
		);
	}
	if (search.parallelMode !== undefined) {
		pushInvalidValueDiagnostic(
			diagnostics,
			configPath,
			"tools.web.search.parallelMode",
			"moved to tools.web.search.mode (or tools.web.search.fallback.mode) and ignored; update tools.json",
		);
	}
	for (const unknownKey of collectUnknownConfigKeys(source, TOOLS_ALLOWED_KEYS, {
		skip: TOOLS_RENAMED_KEYS,
	})) {
		pushInvalidValueDiagnostic(
			diagnostics,
			configPath,
			unknownKey,
			"unknown key ignored; check the field name in configuration-reference.md",
		);
	}
	for (const [field, value] of [
		["tools.web.enabled", web.enabled],
		["tools.web.fetch.enableJinaFallback", fetch.enableJinaFallback],
		["tools.tasks.enabled", tasks.enabled],
	] as const) {
		if (value !== undefined && typeof value !== "boolean") {
			pushInvalidValueDiagnostic(diagnostics, configPath, field, "expected a boolean; using default");
		}
	}

	const backend = readSearchBackend(search, "tools.web.search", configPath, diagnostics);
	if (!backend && search.provider !== undefined) {
		pushInvalidValueDiagnostic(
			diagnostics,
			configPath,
			"tools.web.search.provider",
			`unknown provider "${String(search.provider)}"; using duckduckgo`,
		);
	}
	const fallback =
		search.fallback === undefined || search.fallback === null
			? null
			: isRecord(search.fallback)
				? readSearchBackend(search.fallback, "tools.web.search.fallback", configPath, diagnostics)
				: null;
	if (search.fallback != null && !fallback) {
		pushInvalidValueDiagnostic(
			diagnostics,
			configPath,
			"tools.web.search.fallback",
			"expected null or a known provider object; disabling fallback",
		);
	}
	if (web.proxy !== undefined && web.proxy !== null && typeof web.proxy !== "string") {
		pushInvalidValueDiagnostic(diagnostics, configPath, "tools.web.proxy", "expected a string or null; using null");
	}

	return {
		tools: {
			web: {
				enabled: typeof web.enabled === "boolean" ? web.enabled : DEFAULT_TOOLS_CONFIG.tools.web.enabled,
				proxy: asOptionalProxy(web.proxy),
				search: {
					...(backend ?? DEFAULT_SEARCH_BACKEND),
					fallback,
				},
				fetch: {
					enableJinaFallback:
						typeof fetch.enableJinaFallback === "boolean"
							? fetch.enableJinaFallback
							: DEFAULT_TOOLS_CONFIG.tools.web.fetch.enableJinaFallback,
				},
			},
			tasks: {
				enabled: typeof tasks.enabled === "boolean" ? tasks.enabled : DEFAULT_TOOLS_CONFIG.tools.tasks.enabled,
			},
		},
	};
}

export function getToolsConfigPath(appHomeDir = APP_HOME_DIR): string {
	return join(appHomeDir, "tools.json");
}

export function loadToolsConfigWithDiagnostics(appHomeDir = APP_HOME_DIR): LoadedToolsConfig {
	return loadJsonConfig({
		source: "tools",
		path: getToolsConfigPath(appHomeDir),
		defaults: DEFAULT_TOOLS_CONFIG,
		merge: mergeToolsConfig,
	});
}

export function loadToolsConfig(appHomeDir = APP_HOME_DIR): PipiclawToolsConfig {
	return loadToolsConfigWithDiagnostics(appHomeDir).config;
}
