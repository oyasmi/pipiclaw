import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { PipiclawSettingsManager, parseModelReference } from "../src/config/settings.js";
import { useTempDirs } from "./helpers/fixtures.js";

const makeTempDir = useTempDirs("pipiclaw-settings-");

describe("settings manager", () => {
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

	it("resolves model references, treating empty/missing as unset", () => {
		const setDir = makeTempDir();
		const blankDir = makeTempDir();
		const missingDir = makeTempDir();
		writeFileSync(
			join(setDir, "settings.json"),
			JSON.stringify({
				model: "  openrouter/anthropic/claude-sonnet-4-6  ",
				fallbackModel: "  openai/gpt-4o-mini  ",
			}),
			"utf-8",
		);
		writeFileSync(join(blankDir, "settings.json"), JSON.stringify({ model: "   ", fallbackModel: "   " }), "utf-8");
		writeFileSync(join(missingDir, "settings.json"), JSON.stringify({}), "utf-8");

		const setManager = new PipiclawSettingsManager(setDir);
		expect(setManager.getDefaultModelReference()).toBe("openrouter/anthropic/claude-sonnet-4-6");
		expect(setManager.getDefaultModelParts()).toEqual({
			provider: "openrouter",
			modelId: "anthropic/claude-sonnet-4-6",
		});
		expect(setManager.getFallbackModelReference()).toBe("openai/gpt-4o-mini");

		expect(new PipiclawSettingsManager(blankDir).getDefaultModelReference()).toBeNull();
		expect(new PipiclawSettingsManager(blankDir).getFallbackModelReference()).toBeNull();
		expect(new PipiclawSettingsManager(missingDir).getDefaultModelReference()).toBeNull();
		expect(new PipiclawSettingsManager(missingDir).getFallbackModelReference()).toBeNull();
	});

	it("drops invalid model/enum values, warns on unknown and moved keys, and keeps valid siblings", () => {
		const dir = makeTempDir();
		writeFileSync(
			join(dir, "settings.json"),
			JSON.stringify({
				$schema: "https://example.com/settings.schema.json",
				model: "missing-provider-slash",
				defaultModle: "typo",
				defaultThinkingLevel: "meduim",
				// A silenced log is the worst of these: an unknown level compares as NaN against
				// every record's own level, so nothing is ever written.
				logging: { level: "verbos", file: { enabled: true, enable: false } },
				// Reads like "off" and used to behave as "live" — it passes both negative checks.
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
				expect.stringContaining('model: "missing-provider-slash" is not a valid "provider/model"'),
				expect.stringContaining("defaultModle: unknown key ignored"),
				expect.stringContaining("logging.file.enable: unknown key ignored"),
				expect.stringContaining("tui: moved out of settings.json"),
				expect.stringContaining('defaultThinkingLevel: "meduim"'),
				expect.stringContaining('logging.level: "verbos"'),
				expect.stringContaining('delegation.notices: "liv"'),
			]),
		);
		expect(messages.some((message) => message.includes("$schema"))).toBe(false);
		expect(manager.getDiagnostics().every((diagnostic) => diagnostic.severity === "warning")).toBe(true);
	});

	it("passes valid values through untouched and reports nothing", () => {
		const dir = makeTempDir();
		writeFileSync(
			join(dir, "settings.json"),
			JSON.stringify({
				model: "anthropic/claude-sonnet-4-6",
				defaultThinkingLevel: "high",
				logging: { level: "warn" },
				delegation: { notices: "off" },
			}),
			"utf-8",
		);

		const manager = new PipiclawSettingsManager(dir);

		expect(manager.getDefaultModelReference()).toBe("anthropic/claude-sonnet-4-6");
		expect(manager.getDefaultThinkingLevel()).toBe("high");
		expect(manager.getLoggingSettings().level).toBe("warn");
		expect(manager.getDelegationSettings().notices).toBe("off");
		expect(manager.getDiagnostics()).toEqual([]);

		manager.setFallbackModelReference("openai/gpt-4o-mini");
		expect(new PipiclawSettingsManager(dir).getFallbackModelReference()).toBe("openai/gpt-4o-mini");
		manager.setFallbackModelReference(null);
		expect(new PipiclawSettingsManager(dir).getFallbackModelReference()).toBeNull();
	});
});
