/**
 * Runtime settings loader backed by `~/.pipiclaw/config.jsonc` (product intent only) plus the
 * always-on code constants for resilience and formatting budgets.
 */
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { existsSync, mkdirSync, readFileSync } from "fs";
import { dirname } from "path";
import * as log from "../log.js";
import { configPath } from "../paths.js";
import { writeFileAtomicallySync } from "../shared/atomic-file.js";
import { type AllowedKeyTree, type ConfigDiagnostic, collectUnknownConfigKeys } from "../shared/config-diagnostic.js";
import { fileStamp } from "../shared/format.js";
import { patchJsoncProperty, readJsoncFile } from "../shared/jsonc.js";
import { isRecord } from "../shared/type-guards.js";
import {
	DELEGATION_NOTICE_VALUES,
	DelegationConfigSchema,
	LOG_LEVEL_VALUES,
	LoggingConfigSchema,
	MemoryMaintenanceConfigSchema,
	ModelConfigSchema,
	schemaAllowedKeyTree,
	THINKING_LEVEL_VALUES,
} from "./schema.js";

type SettingsError = {
	scope: "global" | "project";
	error: Error;
};

export interface PipiclawCompactionSettings {
	enabled: boolean;
	reserveTokens: number;
	keepRecentTokens: number;
}

export interface PipiclawRetrySettings {
	enabled: boolean;
	maxRetries: number;
	baseDelayMs: number;
}

export interface PipiclawTaskDigestSettings {
	maxTasks: number;
	maxChars: number;
}

/** Only the on/off switch is a setting; cadence constants live in `memory/maintenance-tuning.ts`. */
export interface PipiclawMemoryMaintenanceSettings {
	enabled: boolean;
}

export interface PipiclawLoggingSettings {
	level: "debug" | "info" | "warn" | "error";
	file: {
		enabled: boolean;
		maxSizeBytes: number;
		maxFiles: number;
	};
}

export interface PipiclawDelegationSettings {
	notices: "off" | "settled" | "live";
}

export interface ModelReferenceParts {
	provider: string;
	modelId: string;
}

/**
 * Split a canonical `"provider/model"` reference on the first `/`, preserving model IDs that
 * themselves contain `/` (e.g. `openrouter/anthropic/claude-sonnet-4-6`).
 */
export function parseModelReference(raw: unknown): ModelReferenceParts | null {
	if (typeof raw !== "string") return null;
	const trimmed = raw.trim();
	const slash = trimmed.indexOf("/");
	if (slash <= 0 || slash === trimmed.length - 1) return null;
	const provider = trimmed.slice(0, slash).trim();
	const modelId = trimmed.slice(slash + 1).trim();
	return provider && modelId ? { provider, modelId } : null;
}

/** Product-intent subset of `config.jsonc` managed by {@link PipiclawSettingsManager}. */
export interface PipiclawSettings {
	model?: {
		default?: string | null;
		thinking?: ThinkingLevel;
		fallback?: string | null;
		subagent?: string | null;
	};
	memoryMaintenance?: { enabled?: boolean };
	logging?: { level?: PipiclawLoggingSettings["level"]; file?: { enabled?: boolean } };
	delegation?: Partial<PipiclawDelegationSettings>;
}

const DEFAULT_DELEGATION: PipiclawDelegationSettings = {
	notices: "settled",
};

/** Auto-compaction is always on; thresholds stay code constants. */
export const COMPACTION_SETTINGS: PipiclawCompactionSettings = {
	enabled: true,
	reserveTokens: 16384,
	keepRecentTokens: 20000,
};

/** Transient 429/5xx backoff retry is always on; cadence stays code constants. */
export const RETRY_SETTINGS: PipiclawRetrySettings = {
	enabled: true,
	maxRetries: 3,
	baseDelayMs: 2000,
};

export const TASK_DIGEST_SETTINGS: PipiclawTaskDigestSettings = {
	maxTasks: 8,
	maxChars: 1000,
};

const DEFAULT_MEMORY_MAINTENANCE_ENABLED = true;

const DEFAULT_LOGGING: PipiclawLoggingSettings = {
	level: "info",
	file: {
		enabled: true,
		maxSizeBytes: 5_000_000,
		maxFiles: 3,
	},
};

function normalizeOptionalModelReference(raw: unknown): string | null {
	if (typeof raw !== "string") {
		return null;
	}
	const trimmed = raw.trim();
	return trimmed.length > 0 ? trimmed : null;
}

/**
 * Top-level allowed key tree owned by `PipiclawSettingsManager`: `channels`, `tools`, and
 * `security` are checked by their dedicated section loaders so nested warnings are never duplicated.
 */
const SETTINGS_MANAGED_ALLOWED_KEYS: AllowedKeyTree = {
	$schema: true,
	model: schemaAllowedKeyTree(ModelConfigSchema),
	channels: true,
	tools: true,
	security: true,
	delegation: schemaAllowedKeyTree(DelegationConfigSchema),
	memoryMaintenance: schemaAllowedKeyTree(MemoryMaintenanceConfigSchema),
	logging: schemaAllowedKeyTree(LoggingConfigSchema),
};

const MOVED_KEY_HINTS: Readonly<Record<string, string>> = {
	defaultProvider: 'moved to model.default ("provider/model") in config.jsonc and ignored',
	defaultModel: 'moved to model.default ("provider/model") in config.jsonc and ignored',
	defaultThinkingLevel: "moved to model.thinking in config.jsonc and ignored",
	fallbackModel: 'moved to model.fallback ("provider/model") in config.jsonc and ignored',
	subagentModel: 'moved to model.subagent ("provider/model") in config.jsonc and ignored',
	tui: "moved out of config.jsonc and ignored; use `pipiclaw tui --final` or press Ctrl-O in the TUI",
};

const MOVED_KEY_SET = new Set(Object.keys(MOVED_KEY_HINTS));
// Legacy top-level `dingtalk` / `webapi` are hard-rejected by `parseChannelConfig`; skip them here
// so they aren't double-reported as generic unknown keys.
const CHANNEL_SECTION_SKIP = new Set(["dingtalk", "webapi", "web"]);

function findMovedKeyWarnings(parsed: Record<string, unknown>): string[] {
	const warnings: string[] = [];
	for (const [key, hint] of Object.entries(MOVED_KEY_HINTS)) {
		if (Object.hasOwn(parsed, key)) {
			warnings.push(`${key}: ${hint}`);
		}
	}
	return warnings;
}

function findUnknownSettingsKeys(parsed: unknown): string[] {
	const skip = new Set([...MOVED_KEY_SET, ...CHANNEL_SECTION_SKIP]);
	return collectUnknownConfigKeys(parsed, SETTINGS_MANAGED_ALLOWED_KEYS, {
		skip,
		skipContainers: skip,
	});
}

const ENUM_SETTINGS: readonly { path: string; values: readonly string[] }[] = [
	{ path: "model.thinking", values: THINKING_LEVEL_VALUES },
	{ path: "logging.level", values: LOG_LEVEL_VALUES },
	{ path: "delegation.notices", values: DELEGATION_NOTICE_VALUES },
];

const MODEL_REF_PATHS = ["model.default", "model.fallback", "model.subagent"] as const;
const BOOLEAN_PATHS = ["memoryMaintenance.enabled", "logging.file.enabled"] as const;

function readNestedKey(
	root: unknown,
	dottedPath: string,
): { parent: Record<string, unknown>; key: string } | undefined {
	const segments = dottedPath.split(".");
	const key = segments.pop();
	if (!key) return undefined;
	let node = root;
	for (const segment of segments) {
		if (!node || typeof node !== "object" || Array.isArray(node)) return undefined;
		node = (node as Record<string, unknown>)[segment];
	}
	if (!node || typeof node !== "object" || Array.isArray(node)) return undefined;
	const parent = node as Record<string, unknown>;
	return Object.hasOwn(parent, key) ? { parent, key } : undefined;
}

function stripInvalidValues(parsed: Record<string, unknown>): string[] {
	const problems: string[] = [];
	if (Object.hasOwn(parsed, "model") && parsed.model !== undefined && !isRecord(parsed.model)) {
		delete parsed.model;
		problems.push("model: expected an object ({ default, thinking, fallback, subagent }); using defaults");
	}
	for (const path of MODEL_REF_PATHS) {
		const found = readNestedKey(parsed, path);
		if (!found) continue;
		const raw = found.parent[found.key];
		if (raw === undefined || raw === null) continue;
		if (typeof raw !== "string" || (raw.trim().length > 0 && !parseModelReference(raw))) {
			delete found.parent[found.key];
			problems.push(`${path}: ${JSON.stringify(raw)} is not a valid "provider/model" reference; using default`);
		}
	}
	for (const { path, values } of ENUM_SETTINGS) {
		const found = readNestedKey(parsed, path);
		if (!found) continue;
		const value = found.parent[found.key];
		if (value === undefined || values.includes(value as string)) continue;
		delete found.parent[found.key];
		problems.push(`${path}: ${JSON.stringify(value)} is not one of ${values.join(" | ")}; using default`);
	}
	for (const path of BOOLEAN_PATHS) {
		const found = readNestedKey(parsed, path);
		if (!found) continue;
		const value = found.parent[found.key];
		if (value === undefined || typeof value === "boolean") continue;
		delete found.parent[found.key];
		problems.push(`${path}: expected a boolean; using default`);
	}
	return problems;
}

/**
 * Settings manager backed by `<appHomeDir>/config.jsonc`.
 * Scalar updates (`model.default`, `model.fallback`, `model.thinking`) patch `config.jsonc`
 * in place with `jsonc-parser` so user comments and formatting stay intact.
 */
export class PipiclawSettingsManager {
	private configFilePath: string;
	private settings: PipiclawSettings;
	private loadErrors: SettingsError[] = [];
	private movedKeyWarnings: string[] = [];
	private unknownKeys: string[] = [];
	private invalidValues: string[] = [];
	/** The file's change token as of the last actual parse; see `reload`. */
	private loadedStamp = "";

	constructor(baseDir: string) {
		this.configFilePath = configPath(baseDir);
		this.settings = this.load();
	}

	private load(): PipiclawSettings {
		this.loadErrors = [];
		this.movedKeyWarnings = [];
		this.unknownKeys = [];
		this.invalidValues = [];
		this.loadedStamp = fileStamp(this.configFilePath);

		const read = readJsoncFile(this.configFilePath);
		if (!read.exists) {
			return {};
		}
		if (!read.ok) {
			this.loadErrors.push({ scope: "global", error: new Error(read.error) });
			return {};
		}
		if (!isRecord(read.value)) {
			this.loadErrors.push({
				scope: "global",
				error: new Error(`Expected a JSON object in ${this.configFilePath}`),
			});
			return {};
		}

		const record = read.value;
		this.movedKeyWarnings = findMovedKeyWarnings(record);
		this.unknownKeys = findUnknownSettingsKeys(record);
		this.invalidValues = stripInvalidValues(record);
		return {
			...(isRecord(record.model) ? { model: record.model as PipiclawSettings["model"] } : {}),
			...(isRecord(record.memoryMaintenance)
				? { memoryMaintenance: record.memoryMaintenance as PipiclawSettings["memoryMaintenance"] }
				: {}),
			...(isRecord(record.logging) ? { logging: record.logging as PipiclawSettings["logging"] } : {}),
			...(isRecord(record.delegation) ? { delegation: record.delegation as PipiclawSettings["delegation"] } : {}),
		};
	}

	private saveProperty(path: readonly (string | number)[], value: unknown): void {
		try {
			const dir = dirname(this.configFilePath);
			if (!existsSync(dir)) {
				mkdirSync(dir, { recursive: true });
			}
			const existing = existsSync(this.configFilePath) ? readFileSync(this.configFilePath, "utf-8") : "{}\n";
			const updated = patchJsoncProperty(existing, path, value);
			writeFileAtomicallySync(this.configFilePath, updated, { mode: 0o600 });
			this.loadedStamp = fileStamp(this.configFilePath);
		} catch (error) {
			log.logWarn("config.settings.save_failed", "Config file save failed", {
				reason: String(error),
				fields: { path: this.configFilePath },
			});
		}
	}

	/** Re-read `config.jsonc`, but only when the file actually changed. */
	reload(): void {
		if (fileStamp(this.configFilePath) === this.loadedStamp) return;
		this.settings = this.load();
	}

	drainErrors(): SettingsError[] {
		const errors = this.loadErrors;
		this.loadErrors = [];
		return errors;
	}

	getDiagnostics(): ConfigDiagnostic[] {
		const diagnostics: ConfigDiagnostic[] = this.loadErrors.map(({ error }) => ({
			source: "config",
			path: this.configFilePath,
			severity: "error",
			message: error.message,
		}));
		for (const message of this.movedKeyWarnings) {
			diagnostics.push({ source: "config", path: this.configFilePath, severity: "warning", message });
		}
		for (const key of this.unknownKeys) {
			diagnostics.push({
				source: "config",
				path: this.configFilePath,
				severity: "warning",
				message: `${key}: unknown key ignored; check the field name in configuration-reference.md`,
			});
		}
		for (const message of this.invalidValues) {
			diagnostics.push({ source: "config", path: this.configFilePath, severity: "warning", message });
		}
		return diagnostics;
	}

	getMemoryMaintenanceSettings(): PipiclawMemoryMaintenanceSettings {
		return {
			enabled: this.settings.memoryMaintenance?.enabled ?? DEFAULT_MEMORY_MAINTENANCE_ENABLED,
		};
	}

	getLoggingSettings(): PipiclawLoggingSettings {
		return {
			...DEFAULT_LOGGING,
			level: this.settings.logging?.level ?? DEFAULT_LOGGING.level,
			file: {
				...DEFAULT_LOGGING.file,
				enabled: this.settings.logging?.file?.enabled ?? DEFAULT_LOGGING.file.enabled,
			},
		};
	}

	getDelegationSettings(): PipiclawDelegationSettings {
		return {
			...DEFAULT_DELEGATION,
			notices: this.settings.delegation?.notices ?? DEFAULT_DELEGATION.notices,
		};
	}

	/** Default model reference (`provider/model`) for new sessions, or null when unset. */
	getDefaultModelReference(): string | null {
		const ref = normalizeOptionalModelReference(this.settings.model?.default);
		return ref && parseModelReference(ref) ? ref : null;
	}

	/** Split `{ provider, modelId }` of the configured `model.default`, or null when unset. */
	getDefaultModelParts(): ModelReferenceParts | null {
		return parseModelReference(this.settings.model?.default);
	}

	setDefaultModelReference(reference: string): void {
		const parts = parseModelReference(reference);
		if (!parts) {
			throw new Error(`Invalid model reference "${reference}": expected "provider/model"`);
		}
		const canonical = `${parts.provider}/${parts.modelId}`;
		this.settings.model = { ...this.settings.model, default: canonical };
		this.saveProperty(["model", "default"], canonical);
	}

	/**
	 * Backup model reference (`provider/model`) for fallback, or null when unset.
	 * Empty / whitespace-only values are treated as unset (fallback disabled).
	 */
	getFallbackModelReference(): string | null {
		return normalizeOptionalModelReference(this.settings.model?.fallback);
	}

	setFallbackModelReference(reference: string | null): void {
		if (reference === null) {
			this.settings.model = { ...this.settings.model, fallback: null };
			this.saveProperty(["model", "fallback"], null);
			return;
		}
		const parts = parseModelReference(reference);
		if (!parts) {
			throw new Error(`Invalid fallback model reference "${reference}": expected "provider/model"`);
		}
		const canonical = `${parts.provider}/${parts.modelId}`;
		this.settings.model = { ...this.settings.model, fallback: canonical };
		this.saveProperty(["model", "fallback"], canonical);
	}

	/** Default model reference (`provider/model`) for sub-agents, or null when unset. */
	getSubAgentModelReference(): string | null {
		return normalizeOptionalModelReference(this.settings.model?.subagent);
	}

	getDefaultThinkingLevel(): ThinkingLevel | undefined {
		return this.settings.model?.thinking;
	}

	setDefaultThinkingLevel(level: ThinkingLevel): void {
		this.settings.model = { ...this.settings.model, thinking: level };
		this.saveProperty(["model", "thinking"], level);
	}
}
