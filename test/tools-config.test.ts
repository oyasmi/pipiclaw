import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULT_TOOLS_CONFIG, loadToolsConfig, loadToolsConfigWithDiagnostics } from "../src/config/tools.js";
import { useTempDirs } from "./helpers/fixtures.js";

const makeTempDir = useTempDirs("pipiclaw-tools-config-");

describe("tools config", () => {
	it("merges tools.web overrides including per-backend mode", () => {
		const appHomeDir = makeTempDir();
		writeFileSync(
			join(appHomeDir, "tools.json"),
			JSON.stringify({
				tools: {
					web: {
						enabled: true,
						proxy: "http://127.0.0.1:7890",
						search: {
							provider: "searxng",
							baseUrl: "https://searx.example",
							fallback: { provider: "parallel", apiKey: "secondary-key", mode: "advanced" },
						},
						fetch: {
							enableJinaFallback: true,
						},
					},
					tasks: { enabled: false },
				},
			}),
			"utf-8",
		);

		expect(loadToolsConfig(appHomeDir)).toEqual({
			tools: {
				tasks: { enabled: false },
				web: {
					enabled: true,
					proxy: "http://127.0.0.1:7890",
					search: {
						provider: "searxng",
						apiKey: "",
						baseUrl: "https://searx.example",
						fallback: { provider: "parallel", apiKey: "secondary-key", baseUrl: "", mode: "advanced" },
					},
					fetch: {
						enableJinaFallback: true,
					},
				},
			},
		});
	});

	it("reports diagnostics for invalid json, renamed/moved fields, invalid values, and unknown keys", () => {
		const appHomeDir = makeTempDir();
		writeFileSync(
			join(appHomeDir, "tools.json"),
			JSON.stringify({
				$schema: "https://example.com/tools.schema.json",
				_notes: ["ignored"],
				topTypo: true,
				tools: {
					bashInterceptor: { enabled: true },
					web: {
						enable: true,
						proxy: 42,
						search: {
							provider: "brave",
							parallelMode: "advanced",
							maxResults: 9,
							fallback: { provider: "parallel", mode: "turbo", key: "typo-for-apiKey" },
						},
					},
				},
			}),
			"utf-8",
		);

		const loaded = loadToolsConfigWithDiagnostics(appHomeDir);
		expect(loaded.config).toEqual({
			...DEFAULT_TOOLS_CONFIG,
			tools: {
				...DEFAULT_TOOLS_CONFIG.tools,
				web: {
					...DEFAULT_TOOLS_CONFIG.tools.web,
					search: {
						...DEFAULT_TOOLS_CONFIG.tools.web.search,
						fallback: { provider: "parallel", apiKey: "", baseUrl: "" },
					},
				},
			},
		});
		expect(loaded.config.tools.web.search.provider).toBe("duckduckgo");
		expect(loaded.diagnostics.map((item) => item.message)).toEqual(
			expect.arrayContaining([
				expect.stringContaining("tools.web.enable: renamed to tools.web.enabled"),
				expect.stringContaining("tools.web.search.parallelMode: moved to tools.web.search.mode"),
				expect.stringContaining("topTypo: unknown key ignored"),
				expect.stringContaining("tools.bashInterceptor: unknown key ignored"),
				expect.stringContaining("tools.web.search.maxResults: unknown key ignored"),
				expect.stringContaining("tools.web.search.fallback.key: unknown key ignored"),
				expect.stringContaining('tools.web.search.fallback.mode: expected "fast" or "advanced"'),
				expect.stringContaining("tools.web.proxy: expected a string or null"),
				expect.stringContaining('tools.web.search.provider: unknown provider "brave"'),
			]),
		);
		expect(loaded.diagnostics.some((item) => item.message.includes("$schema"))).toBe(false);
		expect(loaded.diagnostics.some((item) => item.message.includes("_notes"))).toBe(false);

		writeFileSync(join(appHomeDir, "tools.json"), "{", "utf-8");
		const invalidJson = loadToolsConfigWithDiagnostics(appHomeDir);
		expect(invalidJson.config).toEqual(DEFAULT_TOOLS_CONFIG);
		expect(invalidJson.diagnostics[0]?.severity).toBe("error");
	});
});
