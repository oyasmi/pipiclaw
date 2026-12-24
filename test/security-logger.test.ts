import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_SECURITY_CONFIG } from "../src/security/config.js";
import { logSecurityEvent } from "../src/security/logger.js";

// The audit trail for every blocked path/command/network action goes through
// this ~20-line module. It had no test at all, so a silent regression (e.g.
// the logBlocked gate flipping, or the try/catch swallowing real write
// failures) would go unnoticed — exactly the sort of thing you only find out
// about when you actually need the audit log after an incident.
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

	it("appends a JSON line to the default log path under state/logs/security.jsonl when logBlocked is enabled", async () => {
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

	it("honors a custom logFile path and creates its parent directory", async () => {
		const customPath = join(workspaceDir, "custom", "nested", "audit.log");
		const config = { ...DEFAULT_SECURITY_CONFIG, audit: { logBlocked: true, logFile: customPath } };
		await logSecurityEvent(workspaceDir, config, {
			type: "network",
			tool: "web_fetch",
			url: "http://169.254.169.254/",
			stage: "request",
		});

		expect(existsSync(customPath)).toBe(true);
		expect(existsSync(defaultLogPath())).toBe(false);
	});

	it("never throws even when the log path cannot be written", async () => {
		// A file component in the middle of the path makes mkdirSync fail.
		const blockedPath = join(workspaceDir, "not-a-dir", "audit.log");
		writeFileSync(join(workspaceDir, "not-a-dir"), "i am a file, not a directory");
		const config = { ...DEFAULT_SECURITY_CONFIG, audit: { logBlocked: true, logFile: blockedPath } };

		await expect(
			logSecurityEvent(workspaceDir, config, { type: "command", tool: "bash", command: "whoami" }),
		).resolves.toBeUndefined();
	});
});
