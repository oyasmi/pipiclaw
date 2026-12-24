import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	DEFAULT_SECURITY_CONFIG,
	loadSecurityConfig,
	loadSecurityConfigWithDiagnostics,
} from "../src/security/config.js";
import { useTempDirs } from "./helpers/fixtures.js";

const makeTempDir = useTempDirs("pipiclaw-security-config-");

describe("security config", () => {
	it("returns defaults when no app-home config exists", () => {
		const appHomeDir = makeTempDir();
		const loaded = loadSecurityConfig(appHomeDir);
		expect(loaded).toEqual(DEFAULT_SECURITY_CONFIG);
		expect(loaded.networkGuard.enabled).toBe(false);
	});

	it("merges app-home overrides with defaults", () => {
		const appHomeDir = makeTempDir();
		writeFileSync(
			join(appHomeDir, "security.json"),
			JSON.stringify({
				commandGuard: { allowPatterns: ["sudo apt install"] },
				pathGuard: { writeAllow: ["~/notes/"] },
				networkGuard: { allowedHosts: ["example.com"] },
				audit: { logBlocked: false },
			}),
			"utf-8",
		);

		expect(loadSecurityConfig(appHomeDir)).toEqual({
			...DEFAULT_SECURITY_CONFIG,
			commandGuard: {
				...DEFAULT_SECURITY_CONFIG.commandGuard,
				allowPatterns: ["sudo apt install"],
			},
			pathGuard: {
				...DEFAULT_SECURITY_CONFIG.pathGuard,
				writeAllow: ["~/notes/"],
			},
			networkGuard: {
				...DEFAULT_SECURITY_CONFIG.networkGuard,
				allowedHosts: ["example.com"],
			},
			audit: {
				...DEFAULT_SECURITY_CONFIG.audit,
				logBlocked: false,
			},
		});
	});

	it("reports diagnostics for invalid json, invalid regexes, and unknown/retired keys", () => {
		const appHomeDir = makeTempDir();
		writeFileSync(
			join(appHomeDir, "security.json"),
			JSON.stringify({
				$schema: "https://example.com/security.schema.json",
				commandGuard: { blockObfuscation: false, additionalDenyPatterns: ["[broken"] },
				pathGuard: { resolveSymlinks: false },
				networkGuard: { maxRedirects: 7, allowHost: ["example.com"] },
				audit: { logFile: "/tmp/custom.log" },
				projectAccess: { defaultRoot: "/srv/app" },
			}),
			"utf-8",
		);

		const loaded = loadSecurityConfigWithDiagnostics(appHomeDir);
		expect(loaded.config).toEqual(DEFAULT_SECURITY_CONFIG);
		expect(loaded.diagnostics.map((item) => item.message)).toEqual(
			expect.arrayContaining([
				expect.stringContaining("commandGuard.blockObfuscation: unknown key ignored"),
				expect.stringContaining("commandGuard.additionalDenyPatterns: invalid regex"),
				expect.stringContaining("pathGuard.resolveSymlinks: unknown key ignored"),
				expect.stringContaining("networkGuard.maxRedirects: unknown key ignored"),
				expect.stringContaining("networkGuard.allowHost: unknown key ignored"),
				expect.stringContaining("audit.logFile: unknown key ignored"),
				expect.stringContaining("projectAccess: unknown key ignored"),
			]),
		);
		expect(loaded.diagnostics.some((item) => item.message.includes("$schema"))).toBe(false);
		expect(loaded.diagnostics.every((item) => item.severity === "warning")).toBe(true);

		writeFileSync(join(appHomeDir, "security.json"), "{", "utf-8");
		const invalidJson = loadSecurityConfigWithDiagnostics(appHomeDir);
		expect(invalidJson.config).toEqual(DEFAULT_SECURITY_CONFIG);
		expect(invalidJson.diagnostics[0]?.severity).toBe("error");
	});
});
