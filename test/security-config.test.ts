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
				networkGuard: { allowedHosts: ["example.com"], maxRedirects: 7 },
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
				maxRedirects: 7,
			},
			audit: {
				...DEFAULT_SECURITY_CONFIG.audit,
				logBlocked: false,
			},
		});
	});

	it("reports diagnostics for invalid json, invalid fields, unknown keys, and retired keys", () => {
		const appHomeDir = makeTempDir();
		writeFileSync(
			join(appHomeDir, "security.json"),
			JSON.stringify({
				$schema: "https://example.com/security.schema.json",
				networkGuard: { maxRedirects: 0, allowHost: ["example.com"] },
				// Spec 058 D9: an upgraded deployment still carrying the retired key must keep
				// starting, with the key named in a warning and its value ignored.
				projectAccess: { defaultRoot: "/srv/app", allowedRoots: ["/srv"] },
			}),
			"utf-8",
		);

		const loaded = loadSecurityConfigWithDiagnostics(appHomeDir);
		expect(loaded.config).toEqual(DEFAULT_SECURITY_CONFIG);
		expect(loaded.diagnostics.map((item) => item.message)).toEqual(
			expect.arrayContaining([
				expect.stringContaining("networkGuard.maxRedirects: expected a positive integer"),
				expect.stringContaining("networkGuard.allowHost: unknown key ignored"),
				expect.stringContaining("projectAccess: retired key ignored"),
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
