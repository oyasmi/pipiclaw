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

function mergeSecurityConfig(source: unknown, configPath: string, diagnostics: ConfigDiagnostic[]): SecurityConfig {
	if (!isRecord(source)) {
		pushInvalidSecurityDiagnostic(diagnostics, configPath, "root", "expected a JSON object; using defaults");
		return DEFAULT_SECURITY_CONFIG;
	}

	const commandGuard = isRecord(source.commandGuard) ? source.commandGuard : {};
	const pathGuard = isRecord(source.pathGuard) ? source.pathGuard : {};
	const networkGuard = isRecord(source.networkGuard) ? source.networkGuard : {};
	const audit = isRecord(source.audit) ? source.audit : {};

	for (const unknownKey of collectUnknownConfigKeys(source, SECURITY_ALLOWED_KEYS)) {
		pushInvalidSecurityDiagnostic(
			diagnostics,
			configPath,
			unknownKey,
			"unknown key ignored; check the field name in configuration-reference.md",
		);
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
		},
		pathGuard: {
			enabled:
				typeof pathGuard.enabled === "boolean" ? pathGuard.enabled : DEFAULT_SECURITY_CONFIG.pathGuard.enabled,
			readAllow: asStringArray(pathGuard.readAllow),
			readDeny: asStringArray(pathGuard.readDeny),
			writeAllow: asStringArray(pathGuard.writeAllow),
			writeDeny: asStringArray(pathGuard.writeDeny),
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
