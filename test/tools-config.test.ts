import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULT_TOOLS_CONFIG, loadToolsConfig, loadToolsConfigWithDiagnostics } from "../src/config/tools.js";
import { resolveMcpServers } from "../src/mcp/config.js";
import { useTempDirs } from "./helpers/fixtures.js";

const makeTempDir = useTempDirs("pipiclaw-tools-config-");

describe("tools config (config.jsonc)", () => {
	it("merges tools.web overrides including per-backend mode and JSONC comments", () => {
		const appHomeDir = makeTempDir();
		writeFileSync(
			join(appHomeDir, "config.jsonc"),
			`{
  // Web and task switches
  "tools": {
    "web": {
      "enabled": true,
      "proxy": "http://127.0.0.1:7890",
      "search": {
        "provider": "searxng",
        "baseUrl": "https://searx.example",
        "headers": { "Authorization": "Bearer $SEARX_TOKEN" },
        "fallback": [
          { "provider": "parallel", "apiKey": "secondary-key", "mode": "advanced" },
          { "provider": "exa", "apiKey": "exa-key", "mode": "fast" }
        ]
      },
      "fetch": {
        "enableJinaFallback": true
      }
    },
    "tasks": { "enabled": false }
  }
}`,
			"utf-8",
		);

		expect(loadToolsConfig(appHomeDir, {})).toEqual({
			tools: {
				mcp: { enabled: true, servers: {} },
				tasks: { enabled: false },
				web: {
					enabled: true,
					proxy: "http://127.0.0.1:7890",
					search: {
						provider: "searxng",
						apiKey: "",
						baseUrl: "https://searx.example",
						headers: { Authorization: "Bearer $SEARX_TOKEN" },
						fallbacks: [
							{ provider: "parallel", apiKey: "secondary-key", baseUrl: "", mode: "advanced" },
							{ provider: "exa", apiKey: "exa-key", baseUrl: "", mode: "fast" },
						],
					},
					fetch: {
						enableJinaFallback: true,
					},
				},
			},
		});
	});

	it("supports fallback arrays with deduplication, max-3 cap, and per-element diagnostics", () => {
		const appHomeDir = makeTempDir();
		writeFileSync(
			join(appHomeDir, "config.jsonc"),
			JSON.stringify({
				tools: {
					web: {
						search: {
							provider: "exa",
							fallback: [
								{ provider: "exa" },
								{ provider: "bing", typoKey: true },
								{ provider: "duckduckgo" },
								{ provider: "bing" },
								{ provider: "tavily" },
							],
						},
					},
				},
			}),
			"utf-8",
		);
		const loaded = loadToolsConfigWithDiagnostics(appHomeDir, {});
		expect(loaded.config.tools.web.search.fallbacks.map((b) => b.provider)).toEqual(["bing", "duckduckgo"]);
		expect(loaded.diagnostics.map((d) => d.message)).toEqual(
			expect.arrayContaining([
				expect.stringContaining("at most 3 fallback providers"),
				expect.stringContaining("tools.web.search.fallback[1].typoKey: unknown key ignored"),
			]),
		);
	});

	it("reports diagnostics for invalid jsonc, renamed/moved fields, invalid values, and unknown keys", () => {
		const appHomeDir = makeTempDir();
		writeFileSync(
			join(appHomeDir, "config.jsonc"),
			JSON.stringify({
				$schema: "./state/config.schema.json",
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

		const loaded = loadToolsConfigWithDiagnostics(appHomeDir, {});
		expect(loaded.config).toEqual({
			...DEFAULT_TOOLS_CONFIG,
			tools: {
				...DEFAULT_TOOLS_CONFIG.tools,
				web: {
					...DEFAULT_TOOLS_CONFIG.tools.web,
					search: {
						...DEFAULT_TOOLS_CONFIG.tools.web.search,
						fallbacks: [{ provider: "parallel", apiKey: "", baseUrl: "" }],
					},
				},
			},
		});
		expect(loaded.config.tools.web.search.provider).toBe("bing");
		expect(loaded.diagnostics.map((item) => item.message)).toEqual(
			expect.arrayContaining([
				expect.stringContaining("tools.web.enable: renamed to tools.web.enabled"),
				expect.stringContaining("tools.web.search.parallelMode: moved to tools.web.search.mode"),
				expect.stringContaining("tools.bashInterceptor: unknown key ignored"),
				expect.stringContaining("tools.web.search.maxResults: unknown key ignored"),
				expect.stringContaining("tools.web.search.fallback.key: unknown key ignored"),
				expect.stringContaining('tools.web.search.fallback.mode: expected "fast" or "advanced"'),
				expect.stringContaining("tools.web.proxy: expected a string or null"),
				expect.stringContaining('tools.web.search.provider: unknown provider "brave"'),
			]),
		);

		writeFileSync(join(appHomeDir, "config.jsonc"), "{", "utf-8");
		const invalidJson = loadToolsConfigWithDiagnostics(appHomeDir, {});
		expect(invalidJson.config).toEqual(DEFAULT_TOOLS_CONFIG);
		expect(invalidJson.diagnostics[0]?.severity).toBe("error");
	});

	it("enables web by default, auto-upgrades search provider from env priority, and preserves explicit opt-outs", () => {
		const appHomeDir = makeTempDir();
		writeFileSync(join(appHomeDir, "config.jsonc"), "{}\n", "utf-8");

		// No env keys -> web enabled, bing primary + duckduckgo fallback.
		expect(loadToolsConfig(appHomeDir, {})).toEqual(DEFAULT_TOOLS_CONFIG);
		expect(DEFAULT_TOOLS_CONFIG.tools.web.enabled).toBe(true);
		expect(DEFAULT_TOOLS_CONFIG.tools.web.search).toEqual({
			provider: "bing",
			apiKey: "",
			baseUrl: "",
			fallbacks: [{ provider: "duckduckgo", apiKey: "", baseUrl: "" }],
		});

		// Priority: PARALLEL_API_KEY > EXA_API_KEY > TAVILY_API_KEY > JINA_API_KEY, with automatic [bing, duckduckgo] fallback chain.
		const defaultKeylessChain = [
			{ provider: "bing", apiKey: "", baseUrl: "" },
			{ provider: "duckduckgo", apiKey: "", baseUrl: "" },
		];
		expect(
			loadToolsConfig(appHomeDir, {
				PARALLEL_API_KEY: "p-key",
				EXA_API_KEY: "e-key",
				TAVILY_API_KEY: "t-key",
				JINA_API_KEY: "j-key",
			}).tools.web.search,
		).toEqual({
			provider: "parallel",
			apiKey: "",
			baseUrl: "",
			fallbacks: defaultKeylessChain,
		});
		expect(
			loadToolsConfig(appHomeDir, { EXA_API_KEY: "e-key", TAVILY_API_KEY: "t-key", JINA_API_KEY: "j-key" }).tools.web
				.search,
		).toEqual({
			provider: "exa",
			apiKey: "",
			baseUrl: "",
			fallbacks: defaultKeylessChain,
		});
		expect(loadToolsConfig(appHomeDir, { TAVILY_API_KEY: "t-key", JINA_API_KEY: "j-key" }).tools.web.search).toEqual({
			provider: "tavily",
			apiKey: "",
			baseUrl: "",
			fallbacks: defaultKeylessChain,
		});
		expect(loadToolsConfig(appHomeDir, { JINA_API_KEY: "j-key" }).tools.web.search).toEqual({
			provider: "jina",
			apiKey: "",
			baseUrl: "",
			fallbacks: defaultKeylessChain,
		});

		// Explicit `fallback: null` suppresses automatic fallback even when provider auto-upgrades.
		writeFileSync(
			join(appHomeDir, "config.jsonc"),
			JSON.stringify({ tools: { web: { search: { fallback: null } } } }),
		);
		expect(loadToolsConfig(appHomeDir, { TAVILY_API_KEY: "t-key" }).tools.web.search).toEqual({
			provider: "tavily",
			apiKey: "",
			baseUrl: "",
			fallbacks: [],
		});

		// Explicit `provider: "duckduckgo"` suppresses env auto-upgrade, and `proxy: "DIRECT"` normalizes to `"direct"`.
		writeFileSync(
			join(appHomeDir, "config.jsonc"),
			JSON.stringify({ tools: { web: { proxy: "DIRECT", search: { provider: "duckduckgo" } } } }),
		);
		const explicit = loadToolsConfig(appHomeDir, { PARALLEL_API_KEY: "p-key" });
		expect(explicit.tools.web.proxy).toBe("direct");
		expect(explicit.tools.web.search).toEqual({ provider: "duckduckgo", apiKey: "", baseUrl: "", fallbacks: [] });
	});
});

describe("MCP config parsing and resolution", () => {
	it("parses valid stdio and http MCP servers from config.jsonc and rejects invalid entries with diagnostics", () => {
		const home = makeTempDir();
		writeFileSync(
			join(home, "config.jsonc"),
			JSON.stringify({
				tools: {
					mcp: {
						enabled: true,
						servers: {
							playwright: {
								transport: "stdio",
								command: "npx",
								args: ["-y", "@playwright/mcp"],
								description: "Browser automation",
								env: { PW_TOKEN: "$PW_SECRET" },
							},
							linear: {
								transport: "http",
								url: "https://mcp.linear.app/sse?foo=bar",
								headers: { Authorization: `Bearer \${LINEAR_KEY}` },
								description: "Linear issues",
							},
							"bad name!": { transport: "stdio", command: "echo" },
							"bad-creds": { transport: "http", url: "https://user:pass@mcp.example.com/v1" },
							"missing-cmd": { transport: "stdio", command: "   " },
						},
					},
				},
			}),
			"utf-8",
		);

		const loaded = loadToolsConfigWithDiagnostics(home);
		expect(loaded.config.tools.mcp.enabled).toBe(true);
		expect(Object.keys(loaded.config.tools.mcp.servers).sort()).toEqual(["linear", "playwright"]);
		expect(loaded.diagnostics.map((d) => d.message).join("\n")).toContain("bad name!");
		expect(loaded.diagnostics.map((d) => d.message).join("\n")).toContain("bad-creds");
		expect(loaded.diagnostics.map((d) => d.message).join("\n")).toContain("missing-cmd");

		const resolved = resolveMcpServers(loaded.config.tools.mcp, {
			PW_SECRET: "pw-123",
			LINEAR_KEY: "lin-456",
		});
		const pw = resolved.find((s) => s.name === "playwright")!;
		const lin = resolved.find((s) => s.name === "linear")!;
		expect(pw.missingEnvVars).toEqual([]);
		expect(pw.resolvedEnv).toEqual({ PW_TOKEN: "pw-123" });
		expect(pw.target).toBe("npx");
		expect(pw.entry).toMatchObject({ args: ["-y", "@playwright/mcp"] });
		expect(lin.missingEnvVars).toEqual([]);
		expect(lin.resolvedHeaders).toEqual({ Authorization: "Bearer lin-456" });
		expect(lin.target).toBe("https://mcp.linear.app/sse");
	});

	it("tracks missing env vars, fingerprint changes, and enabled toggles", () => {
		const config = {
			enabled: true,
			servers: {
				docs: {
					enabled: true,
					transport: "http" as const,
					url: "https://mcp.example.com/v1",
					headers: { Authorization: "Bearer $DOCS_KEY" },
				},
				off: { enabled: false, transport: "stdio" as const, command: "node" },
			},
		};
		const missing = resolveMcpServers(config, {});
		expect(missing.find((s) => s.name === "docs")?.missingEnvVars).toEqual(["DOCS_KEY"]);
		expect(missing.find((s) => s.name === "off")?.enabled).toBe(false);

		const presentA = resolveMcpServers(config, { DOCS_KEY: "a" });
		const presentA2 = resolveMcpServers(config, { DOCS_KEY: "a" });
		const presentB = resolveMcpServers(config, { DOCS_KEY: "b" });
		expect(presentA[0]!.fingerprint).toBe(presentA2[0]!.fingerprint);
		expect(presentA[0]!.fingerprint).not.toBe(presentB[0]!.fingerprint);
		expect(resolveMcpServers({ ...config, enabled: false }, { DOCS_KEY: "a" }).every((s) => !s.enabled)).toBe(true);
	});
});
