/** Settings management for pipiclaw: `settings.json` (product intent only) and the code constants that replaced retired knobs. */

import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { existsSync, mkdirSync, readFileSync } from "fs";
import { dirname, join } from "path";
import * as log from "../log.js";
import { writeFileAtomicallySync } from "../shared/atomic-file.js";
import { type AllowedKeyTree, type ConfigDiagnostic, collectUnknownConfigKeys } from "../shared/config-diagnostic.js";
import type { AssertNoMissingKeys } from "../shared/exact-keys.js";
import { fileStamp } from "../shared/format.js";

type SettingsError = {
	scope: "global" | "project";
	error: Error;
};

// ============================================================================
// PipiclawSettingsManager - Simple settings for pipiclaw
// ============================================================================
//
// Two layers, deliberately different shapes:
//
// - The `Pipiclaw*Settings` interfaces and exported constants below are the
//   *runtime* contract. Algorithm thresholds and always-on resilience mechanisms
//   (compaction, retry, task digest) live as exported code constants rather than
//   `settings.json` knobs.
// - `PipiclawSettings` is the *user input* contract — what may appear in
//   `settings.json`: model references, product-intent switches, and output enums.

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

// Whether the autonomous task mechanism runs at all is governed by the single
// `tools.tasks.enabled` switch in tools.json (task_* tools + the task lane +
// task digest together). The digest's size is a fixed constant — settings.json has no field for
// it, so it is a plain exported constant (`TASK_DIGEST_SETTINGS` below), not a
// `PipiclawSettingsManager` getter.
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

/**
 * How much out-of-band commentary a delegation run (`src/subagents/`) or background job produces
 * outside of its own completion wake — plain text, not an LLM turn, so it reaches the channel in
 * roughly the time the run itself takes rather than waiting on a wake turn's latency.
 * `"off"` silences all out-of-band notices; `"settled"` (default) keeps the one-line completion
 * receipt and the "may be stuck" warning for an external run that stopped producing output;
 * `"live"` also adds a sparse trickle of running-progress notices for long runs (external, or
 * internal ones gone async).
 */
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

/**
 * Everything `settings.json` may contain.
 *
 * The rule: a key earns a place here only if it expresses product intent —
 * which model to use, whether an optional background subsystem runs, what
 * runtime notices/logs look like. Algorithm thresholds and always-on core
 * resilience (compaction, retry) live as code constants.
 */
export interface PipiclawSettings {
	/** Default model reference (`provider/model`) for new sessions. */
	model?: string | null;
	defaultThinkingLevel?: ThinkingLevel;
	/** Single backup model reference (`provider/model`) used when the primary model's turn fails. */
	fallbackModel?: string | null;
	/**
	 * Default model reference (`provider/model`) for sub-agents that don't otherwise name one.
	 * Lower priority than an invocation's `model` or a predefined agent's frontmatter `model`;
	 * falls back to the parent's current model when unset.
	 */
	subagentModel?: string | null;
	memoryMaintenance?: { enabled?: boolean };
	logging?: { level?: PipiclawLoggingSettings["level"]; file?: { enabled?: boolean } };
	delegation?: Partial<PipiclawDelegationSettings>;
}

/**
 * Every top-level `settings.json` key. The two lines below keep this list from drifting out of
 * sync with `PipiclawSettings` itself: `satisfies` rejects an extra or misspelled entry, and
 * `AssertNoMissingKeys` rejects an interface field with no entry here — both at `npm run typecheck`.
 */
export const SETTINGS_TOP_LEVEL_KEYS = [
	"model",
	"defaultThinkingLevel",
	"fallbackModel",
	"subagentModel",
	"memoryMaintenance",
	"logging",
	"delegation",
] as const satisfies readonly (keyof PipiclawSettings)[];
const _settingsKeysComplete: AssertNoMissingKeys<PipiclawSettings, typeof SETTINGS_TOP_LEVEL_KEYS> = true;
void _settingsKeysComplete;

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

// Cheap and high-value: reading a handful of task frontmatters and always surfacing
// the in-flight agenda is worth more than the tokens it costs, so it defaults on.
export const TASK_DIGEST_SETTINGS: PipiclawTaskDigestSettings = {
	maxTasks: 8,
	maxChars: 1000,
};

const DEFAULT_MEMORY_MAINTENANCE_ENABLED = true;

// `file.enabled` defaults to true: for a long-lived daemon, persisting logs is
// worth more than the surprise of a new file under state/logs/. See docs.
const DEFAULT_LOGGING: PipiclawLoggingSettings = {
	level: "info",
	file: {
		enabled: true,
		maxSizeBytes: 5_000_000,
		maxFiles: 3,
	},
};

/** Shared by model reference getters: empty or whitespace-only counts as unset, same as absent. */
function normalizeOptionalModelReference(raw: unknown): string | null {
	if (typeof raw !== "string") {
		return null;
	}
	const trimmed = raw.trim();
	return trimmed.length > 0 ? trimmed : null;
}

/**
 * Full allowed-key tree for `settings.json`. Top-level keys stay pinned to `PipiclawSettings` via
 * `SETTINGS_TOP_LEVEL_KEYS`; `$schema` is allowed for IDE autocompletion.
 */
const SETTINGS_ALLOWED_KEYS: AllowedKeyTree = {
	$schema: true,
	model: true,
	defaultThinkingLevel: true,
	fallbackModel: true,
	subagentModel: true,
	memoryMaintenance: { enabled: true },
	logging: { level: true, file: { enabled: true } },
	delegation: { notices: true },
};

const SETTINGS_MOVED_KEY_HINTS: Readonly<Record<string, string>> = {
	defaultProvider:
		'replaced by model ("provider/model") and ignored; update settings.json to use "model": "provider/model"',
	defaultModel:
		'replaced by model ("provider/model") and ignored; update settings.json to use "model": "provider/model"',
	tui: "moved out of settings.json and ignored; use `pipiclaw tui --final` or press Ctrl-O in the TUI",
};

const SETTINGS_MOVED_KEY_SET = new Set(Object.keys(SETTINGS_MOVED_KEY_HINTS));

function findMovedKeyWarnings(parsed: Record<string, unknown>): string[] {
	const warnings: string[] = [];
	for (const [key, hint] of Object.entries(SETTINGS_MOVED_KEY_HINTS)) {
		if (Object.hasOwn(parsed, key)) {
			warnings.push(`${key}: ${hint}`);
		}
	}
	return warnings;
}

function findUnknownSettingsKeys(parsed: unknown): string[] {
	return collectUnknownConfigKeys(parsed, SETTINGS_ALLOWED_KEYS, {
		skip: SETTINGS_MOVED_KEY_SET,
		skipContainers: SETTINGS_MOVED_KEY_SET,
	});
}

/**
 * Enum-valued keys validated on load: unrecognized values are dropped (falling back to the
 * documented default) with a startup warning instead of silently passing invalid strings into
 * runtime threshold or equality checks. The `satisfies` clauses keep each list aligned with its
 * union type.
 */
const ENUM_SETTINGS: readonly { path: string; values: readonly string[] }[] = [
	{
		path: "defaultThinkingLevel",
		values: ["off", "minimal", "low", "medium", "high", "xhigh", "max"] satisfies ThinkingLevel[],
	},
	{ path: "logging.level", values: ["debug", "info", "warn", "error"] satisfies PipiclawLoggingSettings["level"][] },
	{ path: "delegation.notices", values: ["off", "settled", "live"] satisfies PipiclawDelegationSettings["notices"][] },
];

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

/**
 * Drop every enum or `model` key whose value is not valid, and describe what was dropped.
 * Deleting rather than coercing ensures `??` yields the same default as a missing key.
 */
function stripInvalidValues(parsed: Record<string, unknown>): string[] {
	const problems: string[] = [];
	if (Object.hasOwn(parsed, "model") && parsed.model !== undefined && parsed.model !== null) {
		const raw = parsed.model;
		if (typeof raw !== "string" || (raw.trim().length > 0 && !parseModelReference(raw))) {
			delete parsed.model;
			problems.push(
				`model: ${JSON.stringify(raw)} is not a valid "provider/model" reference; using the default instead`,
			);
		}
	}
	for (const { path, values } of ENUM_SETTINGS) {
		const found = readNestedKey(parsed, path);
		if (!found) continue;
		const value = found.parent[found.key];
		if (value === undefined || values.includes(value as string)) continue;
		delete found.parent[found.key];
		problems.push(`${path}: ${JSON.stringify(value)} is not one of ${values.join(" | ")}; using the default instead`);
	}
	return problems;
}

/**
 * Settings manager for pipiclaw.
 * Stores global settings in the pipiclaw root directory.
 */
export class PipiclawSettingsManager {
	private settingsPath: string;
	private settings: PipiclawSettings;
	private loadErrors: SettingsError[] = [];
	private movedKeyWarnings: string[] = [];
	private unknownKeys: string[] = [];
	private invalidValues: string[] = [];
	/** The file's change token as of the last actual parse; see `reload`. */
	private loadedStamp = "";

	constructor(baseDir: string) {
		this.settingsPath = join(baseDir, "settings.json");
		this.settings = this.load();
	}

	private load(): PipiclawSettings {
		this.loadErrors = [];
		this.movedKeyWarnings = [];
		this.unknownKeys = [];
		this.invalidValues = [];
		this.loadedStamp = fileStamp(this.settingsPath);
		if (!existsSync(this.settingsPath)) {
			return {};
		}

		try {
			const content = readFileSync(this.settingsPath, "utf-8");
			const parsed = JSON.parse(content) as unknown;
			if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
				this.loadErrors.push({
					scope: "global",
					error: new Error(`Expected a JSON object in ${this.settingsPath}`),
				});
				return {};
			}
			const record = parsed as Record<string, unknown>;
			this.movedKeyWarnings = findMovedKeyWarnings(record);
			this.unknownKeys = findUnknownSettingsKeys(record);
			this.invalidValues = stripInvalidValues(record);
			return record as PipiclawSettings;
		} catch (error) {
			this.loadErrors.push({
				scope: "global",
				error: error instanceof Error ? error : new Error(String(error)),
			});
			return {};
		}
	}

	private save(): void {
		try {
			const dir = dirname(this.settingsPath);
			if (!existsSync(dir)) {
				mkdirSync(dir, { recursive: true });
			}
			writeFileAtomicallySync(this.settingsPath, JSON.stringify(this.settings, null, 2));
		} catch (error) {
			log.logWarn("config.settings.save_failed", "Settings file save failed", {
				reason: String(error),
				fields: { path: this.settingsPath },
			});
		}
	}

	/**
	 * Re-read `settings.json`, but only when the file actually changed.
	 *
	 * The task driver and the memory scheduler call this on every tick — and the driver ticks
	 * after every turn — so an unchanged file was being read, JSON-parsed and scanned for unknown
	 * keys many times a minute. Skipping keeps the last parse *and* its diagnostics, which is the
	 * same thing a re-parse of identical bytes would produce.
	 */
	reload(): void {
		if (fileStamp(this.settingsPath) === this.loadedStamp) return;
		this.settings = this.load();
	}

	drainErrors(): SettingsError[] {
		const errors = this.loadErrors;
		this.loadErrors = [];
		return errors;
	}

	getDiagnostics(): ConfigDiagnostic[] {
		const diagnostics: ConfigDiagnostic[] = this.loadErrors.map(({ error }) => ({
			source: "settings",
			path: this.settingsPath,
			severity: "error",
			message: error.message,
		}));
		for (const message of this.movedKeyWarnings) {
			diagnostics.push({ source: "settings", path: this.settingsPath, severity: "warning", message });
		}
		for (const key of this.unknownKeys) {
			diagnostics.push({
				source: "settings",
				path: this.settingsPath,
				severity: "warning",
				message: `${key}: unknown key ignored; check the field name in configuration-reference.md`,
			});
		}
		for (const message of this.invalidValues) {
			diagnostics.push({ source: "settings", path: this.settingsPath, severity: "warning", message });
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
		const ref = normalizeOptionalModelReference(this.settings.model);
		return ref && parseModelReference(ref) ? ref : null;
	}

	/** Split `{ provider, modelId }` of the configured `model`, or null when unset. */
	getDefaultModelParts(): ModelReferenceParts | null {
		return parseModelReference(this.settings.model);
	}

	setDefaultModelReference(reference: string): void {
		const parts = parseModelReference(reference);
		if (!parts) {
			throw new Error(`Invalid model reference "${reference}": expected "provider/model"`);
		}
		this.settings.model = `${parts.provider}/${parts.modelId}`;
		this.save();
	}

	/**
	 * Backup model reference (`provider/model`) for fallback, or null when unset.
	 * Empty / whitespace-only values are treated as unset (fallback disabled).
	 */
	getFallbackModelReference(): string | null {
		return normalizeOptionalModelReference(this.settings.fallbackModel);
	}

	setFallbackModelReference(reference: string | null): void {
		if (reference === null) {
			this.settings.fallbackModel = null;
			this.save();
			return;
		}
		const parts = parseModelReference(reference);
		if (!parts) {
			throw new Error(`Invalid fallback model reference "${reference}": expected "provider/model"`);
		}
		this.settings.fallbackModel = `${parts.provider}/${parts.modelId}`;
		this.save();
	}

	/**
	 * Default model reference (`provider/model`) for sub-agents, or null when unset.
	 * Empty / whitespace-only values are treated as unset.
	 */
	getSubAgentModelReference(): string | null {
		return normalizeOptionalModelReference(this.settings.subagentModel);
	}

	getDefaultThinkingLevel(): ThinkingLevel | undefined {
		return this.settings.defaultThinkingLevel;
	}

	setDefaultThinkingLevel(level: ThinkingLevel): void {
		this.settings.defaultThinkingLevel = level;
		this.save();
	}
}
