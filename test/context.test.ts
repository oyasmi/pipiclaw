import { existsSync, readFileSync, writeFileSync } from "fs";
import { join } from "path";
import { describe, expect, it } from "vitest";
import { PipiclawSettingsManager } from "../src/config/settings.js";
import { useTempDirs } from "./helpers/fixtures.js";

const createTempDir = useTempDirs("pipiclaw-context-");

describe("PipiclawSettingsManager", () => {
	it("persists updated model defaults to config.jsonc", () => {
		const baseDir = createTempDir();
		const manager = new PipiclawSettingsManager(baseDir);
		const configFile = join(baseDir, "config.jsonc");

		manager.setDefaultModelReference("anthropic/claude-sonnet-4-5");
		manager.setDefaultThinkingLevel("medium");

		expect(existsSync(configFile)).toBe(true);
		expect(JSON.parse(readFileSync(configFile, "utf-8"))).toMatchObject({
			model: {
				default: "anthropic/claude-sonnet-4-5",
				thinking: "medium",
			},
		});

		const reloaded = new PipiclawSettingsManager(baseDir);
		expect(reloaded.getDefaultModelReference()).toBe("anthropic/claude-sonnet-4-5");
		expect(reloaded.getDefaultModelParts()).toEqual({ provider: "anthropic", modelId: "claude-sonnet-4-5" });
		expect(reloaded.getDefaultThinkingLevel()).toBe("medium");
	});

	it("keeps supported switches working while ignoring retired or unknown keys", () => {
		const baseDir = createTempDir();
		const defaults = new PipiclawSettingsManager(createTempDir());
		writeFileSync(
			join(baseDir, "config.jsonc"),
			JSON.stringify({
				compaction: { enabled: false, reserveTokens: 4096 },
				retry: { enabled: false, maxRetries: 99 },
				memoryRecall: { rerankWithModel: false, maxInjected: 99 },
				memoryMaintenance: { enabled: false, checkpointIntervalMinutes: 45 },
				logging: { level: "debug", file: { enabled: false, maxFiles: 99 } },
			}),
			"utf-8",
		);

		const manager = new PipiclawSettingsManager(baseDir);

		expect(manager.getMemoryMaintenanceSettings()).toEqual({ enabled: false });
		expect(manager.getLoggingSettings()).toEqual({
			...defaults.getLoggingSettings(),
			level: "debug",
			file: { ...defaults.getLoggingSettings().file, enabled: false },
		});
		const messages = manager.getDiagnostics().map((diagnostic) => diagnostic.message);
		expect(messages).toEqual(
			expect.arrayContaining([
				expect.stringContaining("compaction: unknown key ignored"),
				expect.stringContaining("retry: unknown key ignored"),
				expect.stringContaining("memoryMaintenance.checkpointIntervalMinutes: unknown key ignored"),
				expect.stringContaining("logging.file.maxFiles: unknown key ignored"),
			]),
		);
	});

	it("warns on moved or unknown settings keys and stays silent for supported-only files", () => {
		const baseDir = createTempDir();
		writeFileSync(
			join(baseDir, "config.jsonc"),
			JSON.stringify({
				defaultProvider: "anthropic",
				defaultModel: "claude-sonnet-4-5",
				tui: { responseMode: "final" },
				sessionSearch: { summarizeWithModel: true },
				taskDriver: { maxDispatchesPerTick: 9 },
			}),
			"utf-8",
		);

		const diagnostics = new PipiclawSettingsManager(baseDir).getDiagnostics();

		expect(diagnostics.every((d) => d.source === "config" && d.severity === "warning")).toBe(true);
		const messages = diagnostics.map((d) => d.message);
		expect(messages).toEqual(
			expect.arrayContaining([
				expect.stringContaining("defaultProvider: moved to model.default"),
				expect.stringContaining("defaultModel: moved to model.default"),
				expect.stringContaining("tui: moved out of config.jsonc"),
				expect.stringContaining("sessionSearch: unknown key ignored"),
				expect.stringContaining("taskDriver: unknown key ignored"),
			]),
		);

		const cleanDir = createTempDir();
		writeFileSync(
			join(cleanDir, "config.jsonc"),
			JSON.stringify({ model: { default: "anthropic/claude-sonnet-4-5" }, memoryMaintenance: { enabled: false } }),
			"utf-8",
		);

		expect(new PipiclawSettingsManager(cleanDir).getDiagnostics()).toEqual([]);
	});

	// The task driver reloads on every tick — and ticks after every turn — so an unchanged
	// file must not be re-read. A *changed* file still must be, which is the risk being pinned.
	it("tolerates invalid JSONC with defaults, re-parses only when the file changed", () => {
		const baseDir = createTempDir();
		const file = join(baseDir, "config.jsonc");
		writeFileSync(file, "{invalid", "utf-8");

		const manager = new PipiclawSettingsManager(baseDir);
		expect(manager.getMemoryMaintenanceSettings().enabled).toBe(true);
		expect(manager.drainErrors()).toEqual([
			expect.objectContaining({
				scope: "global",
				error: expect.objectContaining({
					message: expect.stringContaining("JSONC syntax error"),
				}),
			}),
		]);

		manager.reload();
		// A re-parse would have produced the same parse error again.
		expect(manager.drainErrors()).toEqual([]);

		writeFileSync(file, JSON.stringify({ model: { default: "anthropic/claude-sonnet-4-5" } }), "utf-8");
		manager.reload();
		expect(manager.getDefaultModelReference()).toBe("anthropic/claude-sonnet-4-5");
	});
});
