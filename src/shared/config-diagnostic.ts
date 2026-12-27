import { parseJsoncStrict, readJsoncFile } from "./jsonc.js";
import { isPlainObject, isRecord } from "./type-guards.js";

/** A single configuration validation finding, rendered by `formatConfigDiagnostic`. */
export interface ConfigDiagnostic {
	source: "config" | "tools" | "security";
	path: string;
	severity: "warning" | "error";
	message: string;
}

/** Declarative allowed-key tree for warning on unknown keys (typos) in JSONC config files. */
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
	if (!isPlainObject(value)) return [];
	const prefix = options?.prefix ?? "";
	const skip = options?.skip;
	const skipContainers = options?.skipContainers;
	const unknown: string[] = [];
	for (const key of Object.keys(value)) {
		const path = prefix ? `${prefix}.${key}` : key;
		if (skip?.has(path)) continue;
		if (Object.hasOwn(schema, key)) {
			const childSchema = schema[key];
			if (childSchema !== true && isPlainObject(value[key])) {
				unknown.push(...collectUnknownConfigKeys(value[key], childSchema, { prefix: path, skip, skipContainers }));
			}
			continue;
		}
		if (skipContainers?.has(path) && isPlainObject(value[key]) && Object.keys(value[key]).length > 0) {
			unknown.push(...collectUnknownConfigKeys(value[key], {}, { prefix: path, skip, skipContainers }));
			continue;
		}
		unknown.push(path);
	}
	return unknown;
}

export function formatConfigDiagnostic(diagnostic: ConfigDiagnostic): string {
	return `config.jsonc: ${diagnostic.message}`;
}

/**
 * Push a field-scoped warning, prefixing `field: ` onto the message — shared by every app-level
 * config section loader (`config.jsonc`).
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
 * Shared "read `config.jsonc`, extract one top-level section, merge onto defaults, collect
 * diagnostics" helper: returns defaults when the file or section is absent, one `error`
 * diagnostic (never a thrown exception) when JSONC fails to parse, and field-level warnings
 * otherwise.
 */
export function loadConfigSection<T>(input: {
	source: ConfigDiagnostic["source"];
	path: string;
	section: string;
	defaults: T;
	merge: (sectionValue: unknown, path: string, diagnostics: ConfigDiagnostic[]) => T;
}): { config: T; diagnostics: ConfigDiagnostic[] } {
	const read = readJsoncFile(input.path);
	if (!read.exists) {
		return { config: input.defaults, diagnostics: [] };
	}
	if (!read.ok) {
		return {
			config: input.defaults,
			diagnostics: [{ source: input.source, path: input.path, severity: "error", message: read.error }],
		};
	}
	if (!isRecord(read.value)) {
		return {
			config: input.defaults,
			diagnostics: [
				{
					source: input.source,
					path: input.path,
					severity: "warning",
					message: "root: expected a JSON object; using defaults",
				},
			],
		};
	}
	const sectionValue = read.value[input.section];
	if (sectionValue === undefined) {
		return { config: input.defaults, diagnostics: [] };
	}
	const diagnostics: ConfigDiagnostic[] = [];
	return { config: input.merge(sectionValue, input.path, diagnostics), diagnostics };
}

/** Deduplicate identical root-level config.jsonc diagnostics collected across multiple loaders. */
export function dedupeConfigDiagnostics(diagnostics: readonly ConfigDiagnostic[]): ConfigDiagnostic[] {
	const seen = new Set<string>();
	const result: ConfigDiagnostic[] = [];
	for (const diagnostic of diagnostics) {
		const key = `${diagnostic.severity}:${diagnostic.message}`;
		if (seen.has(key)) continue;
		seen.add(key);
		result.push(diagnostic);
	}
	return result;
}

export { parseJsoncStrict };
