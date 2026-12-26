import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	DEFAULT_SECURITY_CONFIG,
	loadSecurityConfig,
	loadSecurityConfigWithDiagnostics,
} from "../src/security/config.js";
import { logSecurityEvent } from "../src/security/logger.js";
import { useTempDirs } from "./helpers/fixtures.js";

const makeTempDir = useTempDirs("pipiclaw-security-config-");

describe("security config", () => {
	it("returns defaults when no config.jsonc or security section exists", () => {
		const appHomeDir = makeTempDir();
		const loaded = loadSecurityConfig(appHomeDir);
		expect(loaded).toEqual(DEFAULT_SECURITY_CONFIG);
		expect(loaded.networkGuard.enabled).toBe(false);
	});

	it("merges config.jsonc security overrides (with JSONC comments) onto defaults", () => {
		const appHomeDir = makeTempDir();
		writeFileSync(
			join(appHomeDir, "config.jsonc"),
			`{
  // Allow controlled apt install
  "security": {
    "commandGuard": { "allowPatterns": ["sudo apt install"] },
    "pathGuard": { "writeAllow": ["~/notes/"] },
    "networkGuard": { "allowedHosts": ["example.com"] },
    "audit": { "logBlocked": false },
  }
}`,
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

	it("reports diagnostics for invalid jsonc, invalid regexes, and unknown/retired keys", () => {
		const appHomeDir = makeTempDir();
		writeFileSync(
			join(appHomeDir, "config.jsonc"),
			JSON.stringify({
				$schema: "./state/config.schema.json",
				security: {
					commandGuard: { blockObfuscation: false, additionalDenyPatterns: ["[broken"] },
					pathGuard: { resolveSymlinks: false },
					networkGuard: { maxRedirects: 7, allowHost: ["example.com"] },
					audit: { logFile: "/tmp/custom.log" },
					projectAccess: { defaultRoot: "/srv/app" },
				},
			}),
			"utf-8",
		);

		const loaded = loadSecurityConfigWithDiagnostics(appHomeDir);
		expect(loaded.config).toEqual(DEFAULT_SECURITY_CONFIG);
		expect(loaded.diagnostics.map((item) => item.message)).toEqual(
			expect.arrayContaining([
				expect.stringContaining("security.commandGuard.blockObfuscation: unknown key ignored"),
				expect.stringContaining("security.commandGuard.additionalDenyPatterns: invalid regex"),
				expect.stringContaining("security.pathGuard.resolveSymlinks: unknown key ignored"),
				expect.stringContaining("security.networkGuard.maxRedirects: unknown key ignored"),
				expect.stringContaining("security.networkGuard.allowHost: unknown key ignored"),
				expect.stringContaining("security.audit.logFile: unknown key ignored"),
				expect.stringContaining("security.projectAccess: unknown key ignored"),
			]),
		);
		expect(loaded.diagnostics.every((item) => item.severity === "warning")).toBe(true);

		writeFileSync(join(appHomeDir, "config.jsonc"), "{", "utf-8");
		const invalidJson = loadSecurityConfigWithDiagnostics(appHomeDir);
		expect(invalidJson.config).toEqual(DEFAULT_SECURITY_CONFIG);
		expect(invalidJson.diagnostics[0]?.severity).toBe("error");

		writeFileSync(
			join(appHomeDir, "config.jsonc"),
			JSON.stringify({ security: { pathGuard: { readDeny: ["secret-qa/**"] } } }),
			"utf-8",
		);
		const globDiag = loadSecurityConfigWithDiagnostics(appHomeDir);
		expect(globDiag.diagnostics.map((item) => item.message)).toEqual(
			expect.arrayContaining([expect.stringContaining("glob wildcard")]),
		);
	});
});

describe("logSecurityEvent", () => {
	it("appends JSON lines when enabled, stays silent when disabled, and never throws on unwritable paths", async () => {
		const workspaceDir = makeTempDir();
		const logPath = join(workspaceDir, "state", "logs", "security.jsonl");
		const enabled = { ...DEFAULT_SECURITY_CONFIG, audit: { logBlocked: true } };
		await logSecurityEvent(
			workspaceDir,
			{ ...DEFAULT_SECURITY_CONFIG, audit: { logBlocked: false } },
			{
				type: "command",
				tool: "bash",
				command: "rm -rf /",
			},
		);
		expect(existsSync(logPath)).toBe(false);

		await logSecurityEvent(workspaceDir, enabled, {
			type: "path",
			tool: "read",
			rawPath: "/etc/passwd",
			operation: "read",
		});
		expect(JSON.parse(readFileSync(logPath, "utf-8").trim())).toMatchObject({
			type: "path",
			tool: "read",
			rawPath: "/etc/passwd",
			operation: "read",
			date: expect.any(String),
		});

		const standardHome = join(workspaceDir, "app-home");
		await logSecurityEvent(join(standardHome, "workspace"), enabled, {
			type: "command",
			tool: "bash",
			command: "rm -rf /",
		});
		expect(existsSync(join(standardHome, "state", "logs", "security.jsonl"))).toBe(true);

		const blockedDir = makeTempDir();
		writeFileSync(join(blockedDir, "state"), "not a dir");
		await expect(
			logSecurityEvent(blockedDir, enabled, { type: "command", tool: "bash", command: "whoami" }),
		).resolves.toBeUndefined();
	});
});
