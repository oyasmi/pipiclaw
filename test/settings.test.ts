import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { PipiclawSettingsManager, parseModelReference } from "../src/config/settings.js";
import { useTempDirs } from "./helpers/fixtures.js";

const makeTempDir = useTempDirs("pipiclaw-settings-");

describe("settings manager (config.jsonc)", () => {
	it("parses canonical provider/model references including nested slashes", () => {
		expect(parseModelReference("anthropic/claude-sonnet-4-6")).toEqual({
			provider: "anthropic",
			modelId: "claude-sonnet-4-6",
		});
		expect(parseModelReference("  openrouter/anthropic/claude-sonnet-4-6  ")).toEqual({
			provider: "openrouter",
			modelId: "anthropic/claude-sonnet-4-6",
		});
		expect(parseModelReference("claude-sonnet-4-6")).toBeNull();
		expect(parseModelReference("/claude-sonnet-4-6")).toBeNull();
		expect(parseModelReference("anthropic/")).toBeNull();
	});

	it("resolves model references from config.jsonc (including JSONC comments), treating empty/missing as unset", () => {
		const setDir = makeTempDir();
		const blankDir = makeTempDir();
		const missingDir = makeTempDir();
		writeFileSync(
			join(setDir, "config.jsonc"),
			`{
  // Primary and backup model
  "model": {
    "default": "  openrouter/anthropic/claude-sonnet-4-6  ",
    "fallback": "  openai/gpt-4o-mini  ",
    "subagent": "  openai/gpt-4o-mini  ",
  }
}`,
			"utf-8",
		);
		writeFileSync(
			join(blankDir, "config.jsonc"),
			JSON.stringify({ model: { default: "   ", fallback: "   " } }),
			"utf-8",
		);
		writeFileSync(join(missingDir, "config.jsonc"), "{}\n", "utf-8");

		const setManager = new PipiclawSettingsManager(setDir);
		expect(setManager.getDefaultModelReference()).toBe("openrouter/anthropic/claude-sonnet-4-6");
		expect(setManager.getDefaultModelParts()).toEqual({
			provider: "openrouter",
			modelId: "anthropic/claude-sonnet-4-6",
		});
		expect(setManager.getFallbackModelReference()).toBe("openai/gpt-4o-mini");
		expect(setManager.getSubAgentModelReference()).toBe("openai/gpt-4o-mini");

		expect(new PipiclawSettingsManager(blankDir).getDefaultModelReference()).toBeNull();
		expect(new PipiclawSettingsManager(blankDir).getFallbackModelReference()).toBeNull();
		expect(new PipiclawSettingsManager(missingDir).getDefaultModelReference()).toBeNull();
		expect(new PipiclawSettingsManager(missingDir).getFallbackModelReference()).toBeNull();
	});

	it("drops invalid model/enum values, warns on unknown and moved keys, and keeps valid siblings", () => {
		const dir = makeTempDir();
		writeFileSync(
			join(dir, "config.jsonc"),
			JSON.stringify({
				$schema: "./state/config.schema.json",
				model: {
					default: "missing-provider-slash",
					thinking: "meduim",
					extraTypo: true,
				},
				defaultModle: "typo",
				defaultProvider: "anthropic",
				logging: { level: "verbos", file: { enabled: true, enable: false } },
				delegation: { notices: "liv" },
				tui: { responseMode: "final" },
			}),
			"utf-8",
		);

		const manager = new PipiclawSettingsManager(dir);

		expect(manager.getDefaultModelReference()).toBeNull();
		expect(manager.getDefaultThinkingLevel()).toBeUndefined();
		expect(manager.getLoggingSettings().level).toBe("info");
		expect(manager.getLoggingSettings().file.enabled).toBe(true); // siblings survive
		expect(manager.getDelegationSettings().notices).toBe("settled");

		const messages = manager.getDiagnostics().map((diagnostic) => diagnostic.message);
		expect(messages).toEqual(
			expect.arrayContaining([
				expect.stringContaining('model.default: "missing-provider-slash" is not a valid "provider/model"'),
				expect.stringContaining("model.extraTypo: unknown key ignored"),
				expect.stringContaining("defaultModle: unknown key ignored"),
				expect.stringContaining("defaultProvider: moved to model.default"),
				expect.stringContaining("logging.file.enable: unknown key ignored"),
				expect.stringContaining("tui: moved out of config.jsonc"),
				expect.stringContaining('model.thinking: "meduim"'),
				expect.stringContaining('logging.level: "verbos"'),
				expect.stringContaining('delegation.notices: "liv"'),
			]),
		);
		expect(messages.some((message) => message.includes("$schema"))).toBe(false);
		expect(manager.getDiagnostics().every((diagnostic) => diagnostic.severity === "warning")).toBe(true);
	});

	it("preserves user JSONC comments and unrelated sections when updating model.default, model.fallback, and model.thinking", () => {
		const dir = makeTempDir();
		const configFile = join(dir, "config.jsonc");
		writeFileSync(
			configFile,
			`{
  "$schema": "./state/config.schema.json",
  // Keep my personal comment intact!
  "model": {
    "default": "anthropic/claude-sonnet-4-6",
    "thinking": "high"
  },
  /* Multi-line comment on logging */
  "logging": { "level": "warn" },
  "delegation": { "notices": "off" }
}
`,
			"utf-8",
		);

		const manager = new PipiclawSettingsManager(dir);
		expect(manager.getDefaultModelReference()).toBe("anthropic/claude-sonnet-4-6");
		expect(manager.getDefaultThinkingLevel()).toBe("high");
		expect(manager.getLoggingSettings().level).toBe("warn");
		expect(manager.getDelegationSettings().notices).toBe("off");
		expect(manager.getDiagnostics()).toEqual([]);

		manager.setDefaultModelReference("openai/gpt-5");
		manager.setFallbackModelReference("openai/gpt-4o-mini");
		manager.setDefaultThinkingLevel("medium");

		const rawAfter = readFileSync(configFile, "utf-8");
		expect(rawAfter).toContain("// Keep my personal comment intact!");
		expect(rawAfter).toContain("/* Multi-line comment on logging */");

		const reloaded = new PipiclawSettingsManager(dir);
		expect(reloaded.getDefaultModelReference()).toBe("openai/gpt-5");
		expect(reloaded.getFallbackModelReference()).toBe("openai/gpt-4o-mini");
		expect(reloaded.getDefaultThinkingLevel()).toBe("medium");
		expect(reloaded.getLoggingSettings().level).toBe("warn");
		expect(reloaded.getDiagnostics()).toEqual([]);

		reloaded.setFallbackModelReference(null);
		expect(new PipiclawSettingsManager(dir).getFallbackModelReference()).toBeNull();

		writeFileSync(configFile, "{invalid");
		expect(() => reloaded.setDefaultThinkingLevel("high")).toThrow();
		expect(reloaded.getDefaultThinkingLevel()).toBe("medium");
		expect(readFileSync(configFile, "utf8")).toBe("{invalid");
	});

	it("keeps supported switches working and tolerates invalid JSONC while re-parsing only on change", () => {
		const dir = makeTempDir();
		const file = join(dir, "config.jsonc");
		writeFileSync(
			file,
			JSON.stringify({
				memoryMaintenance: { enabled: false, checkpointIntervalMinutes: 45 },
				logging: { level: "debug", file: { enabled: false } },
			}),
			"utf-8",
		);
		const switches = new PipiclawSettingsManager(dir);
		expect(switches.getMemoryMaintenanceSettings()).toEqual({ enabled: false });
		expect(switches.getLoggingSettings().file.enabled).toBe(false);
		expect(switches.getDiagnostics().map((d) => d.message)).toEqual(
			expect.arrayContaining([expect.stringContaining("memoryMaintenance.checkpointIntervalMinutes")]),
		);

		writeFileSync(file, "{invalid", "utf-8");
		const manager = new PipiclawSettingsManager(dir);
		expect(manager.getMemoryMaintenanceSettings().enabled).toBe(true);
		expect(manager.drainErrors()).toEqual([
			expect.objectContaining({
				scope: "global",
				error: expect.objectContaining({ message: expect.stringContaining("JSONC syntax error") }),
			}),
		]);
		manager.reload();
		expect(manager.drainErrors()).toEqual([]);

		writeFileSync(file, JSON.stringify({ model: { default: "anthropic/claude-sonnet-4-5" } }), "utf-8");
		manager.reload();
		expect(manager.getDefaultModelReference()).toBe("anthropic/claude-sonnet-4-5");
	});
});
