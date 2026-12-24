import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_SECURITY_CONFIG } from "../src/security/config.js";
import { logSecurityEvent } from "../src/security/logger.js";

// The audit trail for every blocked path/command/network action goes through
// this module. Pin default state/logs/security.jsonl resolution, logBlocked
// gating, and best-effort error resilience.
describe("logSecurityEvent", () => {
	let workspaceDir: string;

	beforeEach(() => {
		workspaceDir = mkdtempSync(join(tmpdir(), "security-logger-"));
	});

	afterEach(() => {
		rmSync(workspaceDir, { recursive: true, force: true });
	});

	function defaultLogPath(): string {
		return join(workspaceDir, "state", "logs", "security.jsonl");
	}

	it("appends a JSON line to state/logs/security.jsonl when logBlocked is enabled", async () => {
		const config = { ...DEFAULT_SECURITY_CONFIG, audit: { logBlocked: true } };
		await logSecurityEvent(workspaceDir, config, {
			type: "path",
			tool: "read",
			rawPath: "/etc/passwd",
			operation: "read",
		});

		expect(existsSync(defaultLogPath())).toBe(true);
		const line = readFileSync(defaultLogPath(), "utf-8").trim();
		const parsed = JSON.parse(line);
		expect(parsed).toMatchObject({ type: "path", tool: "read", rawPath: "/etc/passwd", operation: "read" });
		expect(typeof parsed.date).toBe("string");

		// A standard `<appHome>/workspace` layout resolves into `<appHome>/state/logs/security.jsonl`.
		const standardHome = join(workspaceDir, "app-home");
		await logSecurityEvent(join(standardHome, "workspace"), config, {
			type: "command",
			tool: "bash",
			command: "rm -rf /",
		});
		expect(existsSync(join(standardHome, "state", "logs", "security.jsonl"))).toBe(true);
	});

	it("does nothing when logBlocked is disabled", async () => {
		const config = { ...DEFAULT_SECURITY_CONFIG, audit: { logBlocked: false } };
		await logSecurityEvent(workspaceDir, config, { type: "command", tool: "bash", command: "rm -rf /" });
		expect(existsSync(defaultLogPath())).toBe(false);
	});

	it("never throws even when the log path cannot be written", async () => {
		// A file at `state` blocks creating `state/logs/security.jsonl`.
		writeFileSync(join(workspaceDir, "state"), "i am a file, not a directory");
		const config = { ...DEFAULT_SECURITY_CONFIG, audit: { logBlocked: true } };

		await expect(
			logSecurityEvent(workspaceDir, config, { type: "command", tool: "bash", command: "whoami" }),
		).resolves.toBeUndefined();
	});
});
