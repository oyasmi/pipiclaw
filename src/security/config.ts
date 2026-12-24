import { join } from "node:path";
import { APP_HOME_DIR } from "../paths.js";
import {
	type AllowedKeyTree,
	type ConfigDiagnostic,
	collectUnknownConfigKeys,
	loadJsonConfig,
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
		blockObfuscation: true,
	},
	pathGuard: {
		enabled: true,
		readAllow: [],
		readDeny: [],
		writeAllow: [],
		writeDeny: [],
		resolveSymlinks: true,
	},
	networkGuard: {
		enabled: false,
		allowedCidrs: [],
		allowedHosts: [],
		maxRedirects: 5,
	},
	audit: {
		logBlocked: true,
	},
};

function asStringArray(value: unknown): string[] {
	return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function asOptionalString(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() ? value : undefined;
}

// Deny patterns are compiled as case-insensitive regexes in command-guard. Validate them at
// load time so an operator who fat-fingers a pattern gets a diagnostic instead of silently
// losing that protection (the guard itself swallows the compile error at match time).
function asDenyPatternArray(
	value: unknown,
	diagnostics: ConfigDiagnostic[],
	configPath: string,
	field: string,
): string[] {
	return asStringArray(value).filter((pattern) => {
		try {
			new RegExp(pattern, "i");
			return true;
		} catch (error) {
			pushInvalidSecurityDiagnostic(
				diagnostics,
				configPath,
				field,
				`invalid regex ${JSON.stringify(pattern)} ignored: ${errorMessage(error)}`,
			);
			return false;
		}
	});
}

function pushInvalidSecurityDiagnostic(
	diagnostics: ConfigDiagnostic[],
	configPath: string,
	field: string,
	message: string,
): void {
	pushConfigWarning(diagnostics, "security", configPath, field, message);
}

const SECURITY_ALLOWED_KEYS: AllowedKeyTree = {
	$schema: true,
	enabled: true,
	commandGuard: {
		enabled: true,
		additionalDenyPatterns: true,
		allowPatterns: true,
		blockObfuscation: true,
	},
	pathGuard: {
		enabled: true,
		readAllow: true,
		readDeny: true,
		writeAllow: true,
		writeDeny: true,
		resolveSymlinks: true,
	},
	networkGuard: {
		enabled: true,
		allowedCidrs: true,
		allowedHosts: true,
		maxRedirects: true,
	},
	audit: {
		logBlocked: true,
		logFile: true,
	},
};

const SECURITY_RETIRED_KEYS = new Set(["projectAccess"]);

function mergeSecurityConfig(source: unknown, configPath: string, diagnostics: ConfigDiagnostic[]): SecurityConfig {
	if (!isRecord(source)) {
		pushInvalidSecurityDiagnostic(diagnostics, configPath, "root", "expected a JSON object; using defaults");
		return DEFAULT_SECURITY_CONFIG;
	}

	const commandGuard = isRecord(source.commandGuard) ? source.commandGuard : {};
	const pathGuard = isRecord(source.pathGuard) ? source.pathGuard : {};
	const networkGuard = isRecord(source.networkGuard) ? source.networkGuard : {};
	const audit = isRecord(source.audit) ? source.audit : {};
	// Retired by spec 058 (D9): project scope is gone and a desk's directory is the working
	// directory. Warned about, then ignored — the same treatment as `RETIRED_SETTINGS_KEYS`.
	if ("projectAccess" in source) {
		pushInvalidSecurityDiagnostic(
			diagnostics,
			configPath,
			"projectAccess",
			"retired key ignored: project scope was removed; the desk directory is now the working directory",
		);
	}
	for (const unknownKey of collectUnknownConfigKeys(source, SECURITY_ALLOWED_KEYS, { skip: SECURITY_RETIRED_KEYS })) {
		pushInvalidSecurityDiagnostic(
			diagnostics,
			configPath,
			unknownKey,
			"unknown key ignored; check the field name in configuration-reference.md",
		);
	}

	if (networkGuard.maxRedirects !== undefined) {
		const maxRedirects = networkGuard.maxRedirects;
		const isValidMaxRedirects = typeof maxRedirects === "number" && Number.isFinite(maxRedirects) && maxRedirects > 0;
		if (!isValidMaxRedirects) {
			pushInvalidSecurityDiagnostic(
				diagnostics,
				configPath,
				"networkGuard.maxRedirects",
				"expected a positive integer; using default",
			);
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
				configPath,
				"commandGuard.additionalDenyPatterns",
			),
			allowPatterns: asStringArray(commandGuard.allowPatterns),
			blockObfuscation:
				typeof commandGuard.blockObfuscation === "boolean"
					? commandGuard.blockObfuscation
					: DEFAULT_SECURITY_CONFIG.commandGuard.blockObfuscation,
		},
		pathGuard: {
			enabled:
				typeof pathGuard.enabled === "boolean" ? pathGuard.enabled : DEFAULT_SECURITY_CONFIG.pathGuard.enabled,
			readAllow: asStringArray(pathGuard.readAllow),
			readDeny: asStringArray(pathGuard.readDeny),
			writeAllow: asStringArray(pathGuard.writeAllow),
			writeDeny: asStringArray(pathGuard.writeDeny),
			resolveSymlinks:
				typeof pathGuard.resolveSymlinks === "boolean"
					? pathGuard.resolveSymlinks
					: DEFAULT_SECURITY_CONFIG.pathGuard.resolveSymlinks,
		},
		networkGuard: {
			enabled:
				typeof networkGuard.enabled === "boolean"
					? networkGuard.enabled
					: DEFAULT_SECURITY_CONFIG.networkGuard.enabled,
			allowedCidrs: asStringArray(networkGuard.allowedCidrs),
			allowedHosts: asStringArray(networkGuard.allowedHosts),
			maxRedirects:
				typeof networkGuard.maxRedirects === "number" &&
				Number.isFinite(networkGuard.maxRedirects) &&
				networkGuard.maxRedirects > 0
					? Math.floor(networkGuard.maxRedirects)
					: DEFAULT_SECURITY_CONFIG.networkGuard.maxRedirects,
		},
		audit: {
			logBlocked:
				typeof audit.logBlocked === "boolean" ? audit.logBlocked : DEFAULT_SECURITY_CONFIG.audit.logBlocked,
			logFile: asOptionalString(audit.logFile),
		},
	};
}

export function getSecurityConfigPath(appHomeDir = APP_HOME_DIR): string {
	return join(appHomeDir, "security.json");
}

export function loadSecurityConfigWithDiagnostics(appHomeDir = APP_HOME_DIR): LoadedSecurityConfig {
	return loadJsonConfig({
		source: "security",
		path: getSecurityConfigPath(appHomeDir),
		defaults: DEFAULT_SECURITY_CONFIG,
		merge: mergeSecurityConfig,
	});
}

export function loadSecurityConfig(appHomeDir = APP_HOME_DIR): SecurityConfig {
	return loadSecurityConfigWithDiagnostics(appHomeDir).config;
}
