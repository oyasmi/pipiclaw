import { APP_HOME_DIR, configPath } from "../paths.js";
import {
	type AllowedKeyTree,
	type ConfigDiagnostic,
	collectUnknownConfigKeys,
	loadConfigSection,
	pushConfigWarning,
} from "../shared/config-diagnostic.js";
import { errorMessage } from "../shared/text-utils.js";
import { isRecord } from "../shared/type-guards.js";
import type { SecurityConfig } from "./types.js";

export interface LoadedSecurityConfig {
	config: SecurityConfig;
	diagnostics: ConfigDiagnostic[];
}

export const DEFAULT_SECURITY_CONFIG: SecurityConfig = {
	enabled: true,
	commandGuard: {
		enabled: true,
		additionalDenyPatterns: [],
		allowPatterns: [],
	},
	pathGuard: {
		enabled: true,
		readAllow: [],
		readDeny: [],
		writeAllow: [],
		writeDeny: [],
	},
	networkGuard: {
		enabled: false,
		allowedCidrs: [],
		allowedHosts: [],
	},
	audit: {
		logBlocked: true,
	},
};

function asStringArray(value: unknown): string[] {
	return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

// Deny patterns are compiled as case-insensitive regexes in command-guard. Validate them at
// load time so an operator who fat-fingers a pattern gets a diagnostic instead of silently
// losing that protection (the guard itself swallows the compile error at match time).
function asDenyPatternArray(
	value: unknown,
	diagnostics: ConfigDiagnostic[],
	filePath: string,
	field: string,
): string[] {
	return asStringArray(value).filter((pattern) => {
		try {
			new RegExp(pattern, "i");
			return true;
		} catch (error) {
			pushInvalidSecurityDiagnostic(
				diagnostics,
				filePath,
				field,
				`invalid regex ${JSON.stringify(pattern)} ignored: ${errorMessage(error)}`,
			);
			return false;
		}
	});
}

function asPathPrefixArray(value: unknown, diagnostics: ConfigDiagnostic[], filePath: string, field: string): string[] {
	const entries = asStringArray(value);
	for (const entry of entries) {
		if (entry.includes("*") || entry.includes("?")) {
			pushInvalidSecurityDiagnostic(
				diagnostics,
				filePath,
				field,
				`path prefix ${JSON.stringify(entry)} contains glob wildcard (* or ?); pathGuard matches path prefixes, not globs (e.g. use "dir/" instead of "dir/**")`,
			);
		}
	}
	return entries;
}

function pushInvalidSecurityDiagnostic(
	diagnostics: ConfigDiagnostic[],
	filePath: string,
	field: string,
	message: string,
): void {
	pushConfigWarning(diagnostics, "security", filePath, field, message);
}

const SECURITY_ALLOWED_KEYS: AllowedKeyTree = {
	enabled: true,
	commandGuard: {
		enabled: true,
		additionalDenyPatterns: true,
		allowPatterns: true,
	},
	pathGuard: {
		enabled: true,
		readAllow: true,
		readDeny: true,
		writeAllow: true,
		writeDeny: true,
	},
	networkGuard: {
		enabled: true,
		allowedCidrs: true,
		allowedHosts: true,
	},
	audit: {
		logBlocked: true,
	},
};

function mergeSecurityConfig(source: unknown, filePath: string, diagnostics: ConfigDiagnostic[]): SecurityConfig {
	if (!isRecord(source)) {
		pushInvalidSecurityDiagnostic(diagnostics, filePath, "security", "expected a JSON object; using defaults");
		return DEFAULT_SECURITY_CONFIG;
	}

	const commandGuard = isRecord(source.commandGuard) ? source.commandGuard : {};
	const pathGuard = isRecord(source.pathGuard) ? source.pathGuard : {};
	const networkGuard = isRecord(source.networkGuard) ? source.networkGuard : {};
	const audit = isRecord(source.audit) ? source.audit : {};

	for (const unknownKey of collectUnknownConfigKeys(source, SECURITY_ALLOWED_KEYS, { prefix: "security" })) {
		pushInvalidSecurityDiagnostic(
			diagnostics,
			filePath,
			unknownKey,
			"unknown key ignored; check the field name in configuration-reference.md",
		);
	}

	for (const [field, value] of [
		["security.enabled", source.enabled],
		["security.commandGuard.enabled", commandGuard.enabled],
		["security.pathGuard.enabled", pathGuard.enabled],
		["security.networkGuard.enabled", networkGuard.enabled],
		["security.audit.logBlocked", audit.logBlocked],
	] as const) {
		if (value !== undefined && typeof value !== "boolean") {
			pushInvalidSecurityDiagnostic(diagnostics, filePath, field, "expected a boolean; using default");
		}
	}

	return {
		enabled: typeof source.enabled === "boolean" ? source.enabled : DEFAULT_SECURITY_CONFIG.enabled,
		commandGuard: {
			enabled:
				typeof commandGuard.enabled === "boolean"
					? commandGuard.enabled
					: DEFAULT_SECURITY_CONFIG.commandGuard.enabled,
			additionalDenyPatterns: asDenyPatternArray(
				commandGuard.additionalDenyPatterns,
				diagnostics,
				filePath,
				"security.commandGuard.additionalDenyPatterns",
			),
			allowPatterns: asStringArray(commandGuard.allowPatterns),
		},
		pathGuard: {
			enabled:
				typeof pathGuard.enabled === "boolean" ? pathGuard.enabled : DEFAULT_SECURITY_CONFIG.pathGuard.enabled,
			readAllow: asPathPrefixArray(pathGuard.readAllow, diagnostics, filePath, "security.pathGuard.readAllow"),
			readDeny: asPathPrefixArray(pathGuard.readDeny, diagnostics, filePath, "security.pathGuard.readDeny"),
			writeAllow: asPathPrefixArray(pathGuard.writeAllow, diagnostics, filePath, "security.pathGuard.writeAllow"),
			writeDeny: asPathPrefixArray(pathGuard.writeDeny, diagnostics, filePath, "security.pathGuard.writeDeny"),
		},
		networkGuard: {
			enabled:
				typeof networkGuard.enabled === "boolean"
					? networkGuard.enabled
					: DEFAULT_SECURITY_CONFIG.networkGuard.enabled,
			allowedCidrs: asStringArray(networkGuard.allowedCidrs),
			allowedHosts: asStringArray(networkGuard.allowedHosts),
		},
		audit: {
			logBlocked:
				typeof audit.logBlocked === "boolean" ? audit.logBlocked : DEFAULT_SECURITY_CONFIG.audit.logBlocked,
		},
	};
}

export function loadSecurityConfigWithDiagnostics(appHomeDir = APP_HOME_DIR): LoadedSecurityConfig {
	return loadConfigSection({
		source: "security",
		path: configPath(appHomeDir),
		section: "security",
		defaults: DEFAULT_SECURITY_CONFIG,
		merge: mergeSecurityConfig,
	});
}

export function loadSecurityConfig(appHomeDir = APP_HOME_DIR): SecurityConfig {
	return loadSecurityConfigWithDiagnostics(appHomeDir).config;
}
