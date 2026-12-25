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

export interface McpStdioServerEntry {
	enabled: boolean;
	transport: "stdio";
	command: string;
	args?: string[];
	env?: Record<string, string>;
	cwd?: string;
	description?: string;
}

export interface McpHttpServerEntry {
	enabled: boolean;
	transport: "http";
	url: string;
	headers?: Record<string, string>;
	description?: string;
}

export type McpServerEntry = McpStdioServerEntry | McpHttpServerEntry;

export interface PipiclawMcpToolsConfig {
	enabled: boolean;
	servers: Record<string, McpServerEntry>;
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
		mcp: PipiclawMcpToolsConfig;
	};
}

export interface LoadedToolsConfig {
	config: PipiclawToolsConfig;
	diagnostics: ConfigDiagnostic[];
}

export const TOOLS_CONFIG_SECTION_KEYS = [
	"web",
	"tasks",
	"mcp",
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
		mcp: {
			enabled: true,
			servers: {},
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
			mcp: { enabled: DEFAULT_TOOLS_CONFIG.tools.mcp.enabled, servers: {} },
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

export const MCP_SERVER_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const MCP_STDIO_KEYS = new Set(["enabled", "transport", "command", "args", "env", "cwd", "description"]);
const MCP_HTTP_KEYS = new Set(["enabled", "transport", "url", "headers", "description"]);

function readStringRecord(
	value: unknown,
	field: string,
	filePath: string,
	diagnostics: ConfigDiagnostic[],
): Record<string, string> | undefined {
	if (value === undefined) return undefined;
	if (!isRecord(value)) {
		pushInvalidValueDiagnostic(diagnostics, filePath, field, "expected a string map; ignoring");
		return undefined;
	}
	const result: Record<string, string> = {};
	for (const [key, item] of Object.entries(value)) {
		if (typeof item === "string") {
			result[key] = item;
		} else {
			pushInvalidValueDiagnostic(diagnostics, filePath, `${field}.${key}`, "expected a string; ignoring entry");
		}
	}
	return Object.keys(result).length > 0 ? result : undefined;
}

function readMcpSection(source: unknown, filePath: string, diagnostics: ConfigDiagnostic[]): PipiclawMcpToolsConfig {
	if (source === undefined) return { enabled: true, servers: {} };
	if (!isRecord(source)) {
		pushInvalidValueDiagnostic(diagnostics, filePath, "tools.mcp", "expected a JSON object; using defaults");
		return { enabled: true, servers: {} };
	}
	if (source.enabled !== undefined && typeof source.enabled !== "boolean") {
		pushInvalidValueDiagnostic(diagnostics, filePath, "tools.mcp.enabled", "expected a boolean; using true");
	}
	const enabled = typeof source.enabled === "boolean" ? source.enabled : true;
	const servers: Record<string, McpServerEntry> = {};
	if (source.servers !== undefined) {
		if (!isRecord(source.servers)) {
			pushInvalidValueDiagnostic(diagnostics, filePath, "tools.mcp.servers", "expected an object map; ignoring");
		} else {
			for (const [name, rawEntry] of Object.entries(source.servers)) {
				const prefix = `tools.mcp.servers.${name}`;
				if (!MCP_SERVER_NAME_PATTERN.test(name)) {
					pushInvalidValueDiagnostic(
						diagnostics,
						filePath,
						prefix,
						"invalid MCP server name (use lowercase letters, digits, '-' or '_', max 32 chars); skipping",
					);
					continue;
				}
				if (!isRecord(rawEntry)) {
					pushInvalidValueDiagnostic(diagnostics, filePath, prefix, "expected an object; skipping");
					continue;
				}
				const entryEnabled = typeof rawEntry.enabled === "boolean" ? rawEntry.enabled : true;
				if (rawEntry.enabled !== undefined && typeof rawEntry.enabled !== "boolean") {
					pushInvalidValueDiagnostic(diagnostics, filePath, `${prefix}.enabled`, "expected a boolean; using true");
				}
				const description = asTrimmedString(rawEntry.description) || undefined;
				if (rawEntry.transport === "stdio") {
					for (const key of Object.keys(rawEntry)) {
						if (!MCP_STDIO_KEYS.has(key)) {
							pushInvalidValueDiagnostic(diagnostics, filePath, `${prefix}.${key}`, "unknown key ignored");
						}
					}
					const command = asTrimmedString(rawEntry.command);
					if (!command) {
						pushInvalidValueDiagnostic(
							diagnostics,
							filePath,
							`${prefix}.command`,
							"missing non-empty command; skipping",
						);
						continue;
					}
					const args: string[] = [];
					if (rawEntry.args !== undefined) {
						if (!Array.isArray(rawEntry.args) || !rawEntry.args.every((item) => typeof item === "string")) {
							pushInvalidValueDiagnostic(
								diagnostics,
								filePath,
								`${prefix}.args`,
								"expected string array; ignoring",
							);
						} else {
							args.push(...rawEntry.args);
						}
					}
					const env = readStringRecord(rawEntry.env, `${prefix}.env`, filePath, diagnostics);
					const cwd = asTrimmedString(rawEntry.cwd) || undefined;
					servers[name] = {
						enabled: entryEnabled,
						transport: "stdio",
						command,
						args,
						...(env ? { env } : {}),
						...(cwd ? { cwd } : {}),
						...(description ? { description } : {}),
					};
				} else if (rawEntry.transport === "http") {
					for (const key of Object.keys(rawEntry)) {
						if (!MCP_HTTP_KEYS.has(key)) {
							pushInvalidValueDiagnostic(diagnostics, filePath, `${prefix}.${key}`, "unknown key ignored");
						}
					}
					const url = asTrimmedString(rawEntry.url);
					if (!url) {
						pushInvalidValueDiagnostic(diagnostics, filePath, `${prefix}.url`, "missing non-empty url; skipping");
						continue;
					}
					try {
						const parsedUrl = new URL(url);
						if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
							pushInvalidValueDiagnostic(
								diagnostics,
								filePath,
								`${prefix}.url`,
								`unsupported protocol "${parsedUrl.protocol}" (expected http or https); skipping`,
							);
							continue;
						}
						if (parsedUrl.username || parsedUrl.password) {
							pushInvalidValueDiagnostic(
								diagnostics,
								filePath,
								`${prefix}.url`,
								"embedded credentials in URL are forbidden (use headers with $ENV_VAR instead); skipping",
							);
							continue;
						}
					} catch {
						pushInvalidValueDiagnostic(diagnostics, filePath, `${prefix}.url`, "invalid URL; skipping");
						continue;
					}
					const headers = readStringRecord(rawEntry.headers, `${prefix}.headers`, filePath, diagnostics);
					servers[name] = {
						enabled: entryEnabled,
						transport: "http",
						url,
						...(headers ? { headers } : {}),
						...(description ? { description } : {}),
					};
				} else {
					pushInvalidValueDiagnostic(
						diagnostics,
						filePath,
						`${prefix}.transport`,
						'expected "stdio" or "http"; skipping server',
					);
				}
			}
		}
	}
	return { enabled, servers };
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
			mcp: readMcpSection(source.mcp, filePath, diagnostics),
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
