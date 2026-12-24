/**
 * `config.jsonc`'s `tools` section: web and autonomous-task tool settings, defaults,
 * and diagnostics loader backed by the TypeBox schema SSOT.
 */
import { APP_HOME_DIR, configPath } from "../paths.js";
import {
	type ConfigDiagnostic,
	collectUnknownConfigKeys,
	loadConfigSection,
	pushConfigWarning,
} from "../shared/config-diagnostic.js";
import type { AssertNoMissingKeys } from "../shared/exact-keys.js";
import { isRecord } from "../shared/type-guards.js";
import {
	type PARALLEL_SEARCH_MODE_VALUES,
	schemaAllowedKeyTree,
	ToolsConfigSchema,
	WEB_SEARCH_PROVIDER_VALUES,
} from "./schema.js";

export type WebSearchProvider = (typeof WEB_SEARCH_PROVIDER_VALUES)[number];
export type ParallelSearchMode = (typeof PARALLEL_SEARCH_MODE_VALUES)[number];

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
	/** Explicit proxy URL, `"direct"` to force bypassing env proxies, or `null` to inherit env proxies. */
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

export const TOOLS_CONFIG_SECTION_KEYS = [
	"web",
	"tasks",
] as const satisfies readonly (keyof PipiclawToolsConfig["tools"])[];
const _toolsConfigKeysComplete: AssertNoMissingKeys<PipiclawToolsConfig["tools"], typeof TOOLS_CONFIG_SECTION_KEYS> =
	true;
void _toolsConfigKeysComplete;

const DEFAULT_SEARCH_BACKEND: WebSearchBackendConfig = { provider: "duckduckgo", apiKey: "", baseUrl: "" };

const AUTO_SEARCH_ENV_PRIORITY: readonly { envVar: string; provider: WebSearchProvider }[] = [
	{ envVar: "PARALLEL_API_KEY", provider: "parallel" },
	{ envVar: "TAVILY_API_KEY", provider: "tavily" },
	{ envVar: "JINA_API_KEY", provider: "jina" },
];

export const DEFAULT_TOOLS_CONFIG: PipiclawToolsConfig = {
	tools: {
		web: {
			enabled: true,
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

/**
 * When `tools.web.search.provider` is omitted, auto-upgrade to a configured API-key search
 * provider from process env (with DuckDuckGo as automatic fallback).
 */
function resolveAutoSearchDefaults(env: NodeJS.ProcessEnv): {
	backend: WebSearchBackendConfig;
	fallback: WebSearchBackendConfig | null;
} {
	for (const candidate of AUTO_SEARCH_ENV_PRIORITY) {
		if (env[candidate.envVar]?.trim()) {
			return {
				backend: { provider: candidate.provider, apiKey: "", baseUrl: "" },
				fallback: { ...DEFAULT_SEARCH_BACKEND },
			};
		}
	}
	return { backend: DEFAULT_SEARCH_BACKEND, fallback: null };
}

function buildDefaultToolsConfig(env: NodeJS.ProcessEnv): PipiclawToolsConfig {
	const auto = resolveAutoSearchDefaults(env);
	return {
		tools: {
			web: {
				...DEFAULT_TOOLS_CONFIG.tools.web,
				search: {
					...auto.backend,
					fallback: auto.fallback,
				},
				fetch: { ...DEFAULT_TOOLS_CONFIG.tools.web.fetch },
			},
			tasks: { ...DEFAULT_TOOLS_CONFIG.tools.tasks },
		},
	};
}

function asTrimmedString(value: unknown, fallback = ""): string {
	return typeof value === "string" ? value.trim() : fallback;
}

function asOptionalProxy(value: unknown): string | null {
	if (value === null || value === undefined || typeof value !== "string") {
		return null;
	}
	const trimmed = value.trim();
	if (trimmed.length === 0) return null;
	return trimmed.toLowerCase() === "direct" ? "direct" : trimmed;
}

function pushInvalidValueDiagnostic(
	diagnostics: ConfigDiagnostic[],
	filePath: string,
	field: string,
	message: string,
): void {
	pushConfigWarning(diagnostics, "tools", filePath, field, message);
}

const TOOLS_ALLOWED_KEYS = schemaAllowedKeyTree(ToolsConfigSchema);
const TOOLS_RENAMED_KEYS = new Set(["tools.web.enable", "tools.web.search.parallelMode"]);

function readSearchBackend(
	value: Record<string, unknown>,
	fieldPrefix: string,
	filePath: string,
	diagnostics: ConfigDiagnostic[],
): WebSearchBackendConfig | null {
	const name = asTrimmedString(value.provider).toLowerCase();
	const provider = WEB_SEARCH_PROVIDER_VALUES.find((candidate) => candidate === name);
	if (!provider) return null;
	let mode: ParallelSearchMode | undefined;
	if (value.mode !== undefined) {
		if (value.mode === "fast" || value.mode === "advanced") {
			mode = value.mode;
		} else {
			pushInvalidValueDiagnostic(
				diagnostics,
				filePath,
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

function mergeToolsSection(
	source: unknown,
	filePath: string,
	diagnostics: ConfigDiagnostic[],
	env: NodeJS.ProcessEnv,
): PipiclawToolsConfig {
	const defaults = buildDefaultToolsConfig(env);
	if (!isRecord(source)) {
		pushInvalidValueDiagnostic(diagnostics, filePath, "tools", "expected a JSON object; using defaults");
		return defaults;
	}

	const web = isRecord(source.web) ? source.web : {};
	const tasks = isRecord(source.tasks) ? source.tasks : {};
	const search = isRecord(web.search) ? web.search : {};
	const fetch = isRecord(web.fetch) ? web.fetch : {};

	if (web.enable !== undefined) {
		pushInvalidValueDiagnostic(
			diagnostics,
			filePath,
			"tools.web.enable",
			"renamed to tools.web.enabled and ignored; rename it to tools.web.enabled in config.jsonc",
		);
	}
	if (search.parallelMode !== undefined) {
		pushInvalidValueDiagnostic(
			diagnostics,
			filePath,
			"tools.web.search.parallelMode",
			"moved to tools.web.search.mode (or tools.web.search.fallback.mode) and ignored; update config.jsonc",
		);
	}
	for (const unknownKey of collectUnknownConfigKeys(source, TOOLS_ALLOWED_KEYS, {
		prefix: "tools",
		skip: TOOLS_RENAMED_KEYS,
	})) {
		pushInvalidValueDiagnostic(
			diagnostics,
			filePath,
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
			pushInvalidValueDiagnostic(diagnostics, filePath, field, "expected a boolean; using default");
		}
	}

	const auto = resolveAutoSearchDefaults(env);
	const hasExplicitProvider = search.provider !== undefined;
	const backend = readSearchBackend(search, "tools.web.search", filePath, diagnostics);
	if (!backend && hasExplicitProvider) {
		pushInvalidValueDiagnostic(
			diagnostics,
			filePath,
			"tools.web.search.provider",
			`unknown provider "${String(search.provider)}"; using duckduckgo`,
		);
	}
	const resolvedBackend = hasExplicitProvider ? (backend ?? DEFAULT_SEARCH_BACKEND) : auto.backend;
	const fallback =
		search.fallback === undefined
			? hasExplicitProvider
				? null
				: auto.fallback
			: search.fallback === null
				? null
				: isRecord(search.fallback)
					? readSearchBackend(search.fallback, "tools.web.search.fallback", filePath, diagnostics)
					: null;
	if (search.fallback != null && !fallback) {
		pushInvalidValueDiagnostic(
			diagnostics,
			filePath,
			"tools.web.search.fallback",
			"expected null or a known provider object; disabling fallback",
		);
	}
	if (web.proxy !== undefined && web.proxy !== null && typeof web.proxy !== "string") {
		pushInvalidValueDiagnostic(diagnostics, filePath, "tools.web.proxy", "expected a string or null; using null");
	}

	return {
		tools: {
			web: {
				enabled: typeof web.enabled === "boolean" ? web.enabled : DEFAULT_TOOLS_CONFIG.tools.web.enabled,
				proxy: asOptionalProxy(web.proxy),
				search: {
					...resolvedBackend,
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
	return configPath(appHomeDir);
}

export function loadToolsConfigWithDiagnostics(
	appHomeDir = APP_HOME_DIR,
	env: NodeJS.ProcessEnv = process.env,
): LoadedToolsConfig {
	return loadConfigSection({
		source: "tools",
		path: configPath(appHomeDir),
		section: "tools",
		defaults: buildDefaultToolsConfig(env),
		merge: (sectionValue, filePath, diagnostics) => mergeToolsSection(sectionValue, filePath, diagnostics, env),
	});
}

export function loadToolsConfig(appHomeDir = APP_HOME_DIR, env: NodeJS.ProcessEnv = process.env): PipiclawToolsConfig {
	return loadToolsConfigWithDiagnostics(appHomeDir, env).config;
}
