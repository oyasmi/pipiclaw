import { existsSync, readFileSync } from "node:fs";
import { errorMessage } from "./text-utils.js";
import { isRecord } from "./type-guards.js";

/** A single configuration validation finding, rendered by `formatConfigDiagnostic`. */
export interface ConfigDiagnostic {
	source: "settings" | "tools" | "security";
	path: string;
	severity: "warning" | "error";
	message: string;
}

/** Declarative allowed-key tree for warning on unknown keys (typos) in JSON config files. */
export type AllowedKeyTree = { readonly [key: string]: true | AllowedKeyTree };

/**
 * Walk a parsed JSON object against an allowed-key tree and return every unknown key's dotted path.
 * Keys in `skip` (e.g. retired keys already reported with dedicated guidance) are omitted; retired
 * parent namespaces in `skipContainers` recurse so only non-retired typo keys inside them surface.
 */
export function collectUnknownConfigKeys(
	value: unknown,
	schema: AllowedKeyTree,
	options?: { prefix?: string; skip?: ReadonlySet<string>; skipContainers?: ReadonlySet<string> },
): string[] {
	if (!isRecord(value)) return [];
	const prefix = options?.prefix ?? "";
	const skip = options?.skip;
	const skipContainers = options?.skipContainers;
	const unknown: string[] = [];
	for (const key of Object.keys(value)) {
		const path = prefix ? `${prefix}.${key}` : key;
		if (skip?.has(path)) continue;
		if (Object.hasOwn(schema, key)) {
			const childSchema = schema[key];
			if (childSchema !== true && isRecord(value[key])) {
				unknown.push(...collectUnknownConfigKeys(value[key], childSchema, { prefix: path, skip, skipContainers }));
			}
			continue;
		}
		if (skipContainers?.has(path) && isRecord(value[key]) && Object.keys(value[key]).length > 0) {
			unknown.push(...collectUnknownConfigKeys(value[key], {}, { prefix: path, skip, skipContainers }));
			continue;
		}
		unknown.push(path);
	}
	return unknown;
}

export function formatConfigDiagnostic(diagnostic: ConfigDiagnostic): string {
	return `${diagnostic.source}.json: ${diagnostic.message}`;
}

/**
 * Push a field-scoped warning, prefixing `field: ` onto the message — shared by every app-level
 * JSON config loader's per-field validators (`tools.json`, `security.json`).
 */
export function pushConfigWarning(
	diagnostics: ConfigDiagnostic[],
	source: ConfigDiagnostic["source"],
	path: string,
	field: string,
	message: string,
): void {
	diagnostics.push({ source, path, severity: "warning", message: `${field}: ${message}` });
}

/**
 * Shared "read JSON, merge onto defaults, collect diagnostics" shape for the app-level config
 * files (`tools.json`, `security.json`, spec 035): defaults when the file is absent, one `error`
 * diagnostic (never a thrown exception) when it fails to parse, otherwise whatever field-level
 * `warning`s `merge` collected. `merge` owns everything past "valid JSON" — structural validation,
 * per-field fallbacks, and pushing its own warnings via {@link pushConfigWarning}.
 */
export function loadJsonConfig<T>(input: {
	source: ConfigDiagnostic["source"];
	path: string;
	defaults: T;
	merge: (raw: unknown, path: string, diagnostics: ConfigDiagnostic[]) => T;
}): { config: T; diagnostics: ConfigDiagnostic[] } {
	if (!existsSync(input.path)) {
		return { config: input.defaults, diagnostics: [] };
	}
	try {
		const raw = JSON.parse(readFileSync(input.path, "utf-8"));
		const diagnostics: ConfigDiagnostic[] = [];
		return { config: input.merge(raw, input.path, diagnostics), diagnostics };
	} catch (error) {
		return {
			config: input.defaults,
			diagnostics: [{ source: input.source, path: input.path, severity: "error", message: errorMessage(error) }],
		};
	}
}
