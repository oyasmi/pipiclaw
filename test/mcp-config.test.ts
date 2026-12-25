import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadToolsConfigWithDiagnostics } from "../src/config/tools.js";
import { resolveMcpServers } from "../src/mcp/config.js";
import { useTempDirs } from "./helpers/fixtures.js";

const makeTempDir = useTempDirs("pipiclaw-mcp-config-");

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
							"bad name!": {
								transport: "stdio",
								command: "echo",
							},
							"bad-creds": {
								transport: "http",
								url: "https://user:pass@mcp.example.com/v1",
							},
							"missing-cmd": {
								transport: "stdio",
								command: "   ",
							},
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
		expect(pw.target).toBe("npx"); // Status summaries omit potentially sensitive command arguments.
		expect(pw.entry).toMatchObject({ args: ["-y", "@playwright/mcp"] });
		expect(lin.missingEnvVars).toEqual([]);
		expect(lin.resolvedHeaders).toEqual({ Authorization: "Bearer lin-456" });
		// Query strings must not leak into display target.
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
				off: {
					enabled: false,
					transport: "stdio" as const,
					command: "node",
				},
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

		const globalOff = resolveMcpServers({ ...config, enabled: false }, { DOCS_KEY: "a" });
		expect(globalOff.every((s) => !s.enabled)).toBe(true);
	});
});
