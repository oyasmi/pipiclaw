import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { PipiclawSettingsManager } from "../src/config/settings.js";
import { useTempDirs } from "./helpers/fixtures.js";

const makeTempDir = useTempDirs("pipiclaw-settings-");

describe("settings manager", () => {
	// Parse-error fallback and the memory-maintenance-cadence-ignores-config behavior are both
	// covered against the real settings authority in context.test.ts (`tolerates invalid JSON
	// settings files…` / `re-parses settings.json only when the file changed`, and `keeps the
	// enabled switch configurable while ignoring retired numeric keys`, respectively).

	it("resolves the fallback model reference, treating empty/missing as unset", () => {
		const setDir = makeTempDir();
		const blankDir = makeTempDir();
		const missingDir = makeTempDir();
		writeFileSync(
			join(setDir, "settings.json"),
			JSON.stringify({ fallbackModel: "  openai/gpt-4o-mini  " }),
			"utf-8",
		);
		writeFileSync(join(blankDir, "settings.json"), JSON.stringify({ fallbackModel: "   " }), "utf-8");
		writeFileSync(join(missingDir, "settings.json"), JSON.stringify({}), "utf-8");

		expect(new PipiclawSettingsManager(setDir).getFallbackModelReference()).toBe("openai/gpt-4o-mini");
		expect(new PipiclawSettingsManager(blankDir).getFallbackModelReference()).toBeNull();
		expect(new PipiclawSettingsManager(missingDir).getFallbackModelReference()).toBeNull();
	});

	it("drops unrecognized enum values, warns on unknown keys, and keeps valid siblings", () => {
		const dir = makeTempDir();
		writeFileSync(
			join(dir, "settings.json"),
			JSON.stringify({
				$schema: "https://example.com/settings.schema.json",
				defaultModle: "typo",
				defaultThinkingLevel: "meduim",
				// A silenced log is the worst of these: an unknown level compares as NaN against
				// every record's own level, so nothing is ever written.
				logging: { level: "verbos", file: { enabled: true, enable: false } },
				// Reads like "off" and used to behave as "live" — it passes both negative checks.
				delegation: { notices: "liv" },
				tui: { responseMode: "final_card" },
			}),
			"utf-8",
		);

		const manager = new PipiclawSettingsManager(dir);

		expect(manager.getDefaultThinkingLevel()).toBeUndefined();
		expect(manager.getLoggingSettings().level).toBe("info");
		expect(manager.getLoggingSettings().file.enabled).toBe(true); // siblings survive
		expect(manager.getDelegationSettings().notices).toBe("settled");
		expect(manager.getTuiSettings().responseMode).toBe("progress");

		const messages = manager.getDiagnostics().map((diagnostic) => diagnostic.message);
		expect(messages).toEqual(
			expect.arrayContaining([
				expect.stringContaining("defaultModle: unknown key ignored"),
				expect.stringContaining("logging.file.enable: unknown key ignored"),
				expect.stringContaining('defaultThinkingLevel: "meduim"'),
				expect.stringContaining('logging.level: "verbos"'),
				expect.stringContaining('delegation.notices: "liv"'),
				expect.stringContaining('tui.responseMode: "final_card"'),
			]),
		);
		expect(messages.some((message) => message.includes("$schema"))).toBe(false);
		expect(manager.getDiagnostics().every((diagnostic) => diagnostic.severity === "warning")).toBe(true);
	});

	it("passes a valid enum value through untouched and reports nothing", () => {
		const dir = makeTempDir();
		writeFileSync(
			join(dir, "settings.json"),
			JSON.stringify({
				logging: { level: "warn" },
				delegation: { notices: "off" },
				tui: { responseMode: "final" },
			}),
			"utf-8",
		);

		const manager = new PipiclawSettingsManager(dir);

		expect(manager.getLoggingSettings().level).toBe("warn");
		expect(manager.getDelegationSettings().notices).toBe("off");
		expect(manager.getTuiSettings().responseMode).toBe("final");
		expect(manager.getDiagnostics()).toEqual([]);
	});
});
