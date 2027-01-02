import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { BootstrapExitError } from "../src/app/home.js";
import {
	ChannelConfigError,
	generateWebApiKey as generateKey,
	hashWebApiKey as hashKey,
	parseChannelConfig,
} from "../src/channel/config.js";
import { StartupRefusal } from "../src/desk/startup-error.js";
import { parseDingTalkConfig } from "../src/dingtalk/config.js";
import { webapiKeysPath } from "../src/paths.js";
import { loadTransports } from "../src/runtime/transports.js";
import { parseJsoncStrict } from "../src/shared/jsonc.js";
import { authenticate } from "../src/webapi/auth.js";
import { isLoopbackHost, parseTcpAddress, parseWebApiConfig } from "../src/webapi/config.js";
import { runWebApiCommand } from "../src/webapi/key-command.js";
import { loadWebApiKeysFile, parseWebApiKeysList } from "../src/webapi/keys-store.js";
import { useTempDirs } from "./helpers/fixtures.js";
import { bootstrapPathsIn } from "./support/fake-runner.js";

const issuesOf = (run: () => unknown): string[] => {
	try {
		run();
	} catch (error) {
		if (error instanceof ChannelConfigError) return error.issues;
		throw error;
	}
	throw new Error("expected a ChannelConfigError");
};

describe("config.jsonc channels section", () => {
	it("returns only the sections that are switched on, supports JSONC comments, and ignores disabled sections", () => {
		const sections = parseChannelConfig(`{
			// Credentials may stay in the file while a transport is off, even half-filled.
			"channels": {
				"dingtalk": { "enabled": false, "clientId": "your-dingtalk-client-id", "unknownField": 1 },
				"webapi": { "enabled": true, "socket": true, },
			}
		}`);
		expect(Object.keys(sections)).toEqual(["webapi"]);
	});

	it("rejects an unreadable file, legacy top-level channel keys, unknown channel keys, and non-boolean enabled", () => {
		expect(issuesOf(() => parseChannelConfig("{nope"))[0]).toContain("JSONC");
		expect(issuesOf(() => parseChannelConfig("[]"))[0]).toContain("JSONC 对象");
		const issues = issuesOf(() =>
			parseChannelConfig(
				JSON.stringify({
					dingtalk: { enabled: true },
					channels: { slack: { enabled: true }, dingtalk: { enabled: "yes" }, webapi: {} },
				}),
			),
		);
		expect(issues.some((issue) => issue.includes("channels.dingtalk") && issue.includes("configuration.md"))).toBe(
			true,
		);
		expect(issues.some((issue) => issue.includes("`channels.slack`"))).toBe(true);
		expect(issues.some((issue) => issue.includes("`channels.dingtalk.enabled`"))).toBe(true);
		expect(issues.some((issue) => issue.includes("`channels.webapi.enabled`"))).toBe(true);
	});
});

describe("dingtalk section", () => {
	it("normalizes a ready section and names every problem of a bad one", () => {
		expect(
			parseDingTalkConfig({
				enabled: true,
				clientId: "client-id",
				clientSecret: "secret",
				robotCode: "",
				allowFrom: [" alice ", " ", "bob"],
				allowFromGroup: [" cid_team_1 ", " ", "cid_team_2"],
				busyMessageDefault: "followup",
			}),
		).toMatchObject({
			clientId: "client-id",
			robotCode: "client-id",
			cardTemplateKey: "content",
			allowFrom: ["alice", "bob"],
			allowFromGroup: ["cid_team_1", "cid_team_2"],
			busyMessageDefault: "followup",
		});
		// Legacy camelCase `"followUp"` still normalizes cleanly to lowercase `"followup"`.
		expect(
			parseDingTalkConfig({
				enabled: true,
				clientId: "client-id",
				clientSecret: "secret",
				allowFrom: ["alice"],
				busyMessageDefault: "followUp" as never,
			}),
		).toMatchObject({ busyMessageDefault: "followup" });
		expect(
			parseDingTalkConfig({ enabled: true, clientId: "client-id", clientSecret: "secret", allowFrom: [" * "] }),
		).toMatchObject({
			allowFrom: ["*"],
			allowFromGroup: [],
		});
		expect(
			parseDingTalkConfig({
				enabled: true,
				clientId: "client-id",
				clientSecret: "secret",
				allowFrom: [],
				allowFromGroup: ["cid_team"],
			}),
		).toMatchObject({
			allowFrom: [],
			allowFromGroup: ["cid_team"],
		});
		expect(
			parseDingTalkConfig({
				enabled: true,
				clientId: "client-id",
				clientSecret: "secret",
				allowFrom: ["alice"],
				allowFromGroup: ["*"],
			}),
		).toMatchObject({
			allowFrom: ["alice"],
			allowFromGroup: ["*"],
		});

		const issues = issuesOf(() =>
			parseDingTalkConfig({
				enabled: true,
				clientId: "your-dingtalk-client-id",
				allowFrom: ["your-dingtalk-staff-id"],
				allowFromGroup: ["your-dingtalk-group-id"],
				busyMessageDefault: "follow-up",
			}),
		);
		expect(issues.some((issue) => issue.includes("dingtalk:") && issue.includes("`clientId`"))).toBe(true);
		expect(issues.some((issue) => issue.includes("dingtalk:") && issue.includes("`clientSecret`"))).toBe(true);
		expect(issues.some((issue) => issue.includes("allowFrom`"))).toBe(true);
		expect(issues.some((issue) => issue.includes("allowFromGroup`"))).toBe(true);
		expect(issues.some((issue) => issue.includes("busyMessageDefault"))).toBe(true);

		// Empty/omitted allow-lists must never silently open the bot to everyone; refuse at startup.
		for (const bothEmpty of [{}, { allowFrom: [] }, { allowFrom: [], allowFromGroup: [] }]) {
			const emptyIssues = issuesOf(() =>
				parseDingTalkConfig({
					enabled: true,
					clientId: "client-id",
					clientSecret: "secret",
					...bothEmpty,
				}),
			);
			expect(
				emptyIssues.some(
					(issue) => issue.includes("allowFrom") && issue.includes("allowFromGroup") && issue.includes('["*"]'),
				),
			).toBe(true);
		}

		// Bad allowFrom / allowFromGroup shapes, whitespace-only lists, and pasted channel-id prefixes are rejected.
		for (const badAllowFrom of [[""], ["  ", "\t"], "manager1234", [12345], ["dingtalk:dm:manager1234"]]) {
			const badIssues = issuesOf(() =>
				parseDingTalkConfig({
					enabled: true,
					clientId: "client-id",
					clientSecret: "secret",
					allowFrom: badAllowFrom as never,
					allowFromGroup: ["cid_ok"],
				}),
			);
			expect(badIssues.some((issue) => issue.includes("`allowFrom`"))).toBe(true);
		}
		for (const badAllowFromGroup of [
			[""],
			["  ", "\t"],
			"cid_group",
			[12345],
			["dingtalk:group:cid_group"],
			["  DINGTALK:group:cid_group "],
		]) {
			const badIssues = issuesOf(() =>
				parseDingTalkConfig({
					enabled: true,
					clientId: "client-id",
					clientSecret: "secret",
					allowFrom: ["alice"],
					allowFromGroup: badAllowFromGroup as never,
				}),
			);
			expect(badIssues.some((issue) => issue.includes("`allowFromGroup`"))).toBe(true);
		}

		// Unknown keys inside enabled dingtalk section (including internal stateDir and removed cardAutoLayout) are rejected.
		const unknownIssues = issuesOf(() =>
			parseDingTalkConfig({
				enabled: true,
				clientId: "client-id",
				clientSecret: "secret",
				allowFrom: ["alice"],
				appKey: "typo",
				stateDir: "/tmp/leak",
				cardAutoLayout: false,
			}),
		);
		expect(unknownIssues.some((issue) => issue.includes("`appKey`"))).toBe(true);
		expect(unknownIssues.some((issue) => issue.includes("`stateDir`"))).toBe(true);
		expect(unknownIssues.some((issue) => issue.includes("`cardAutoLayout`"))).toBe(true);

		// "$ENV_VAR" / "${ENV_VAR}" expansion works for credentials and fails clearly when unset.
		vi.stubEnv("TEST_DT_ID", "resolved-id");
		vi.stubEnv("TEST_DT_SECRET", "resolved-secret");
		try {
			expect(
				parseDingTalkConfig({
					enabled: true,
					clientId: "$TEST_DT_ID",
					// biome-ignore lint/suspicious/noTemplateCurlyInString: intentional config env-var interpolation syntax
					clientSecret: "${TEST_DT_SECRET}",
					allowFrom: ["alice"],
				}),
			).toMatchObject({
				clientId: "resolved-id",
				clientSecret: "resolved-secret",
				robotCode: "resolved-id",
			});

			const missingEnvIssues = issuesOf(() =>
				parseDingTalkConfig({
					enabled: true,
					clientId: "client-id",
					clientSecret: "$UNSET_DT_SECRET_XYZ",
					allowFrom: ["alice"],
				}),
			);
			expect(missingEnvIssues.some((issue) => issue.includes("UNSET_DT_SECRET_XYZ"))).toBe(true);
			expect(missingEnvIssues.some((issue) => issue.includes("缺少必填项"))).toBe(false);
		} finally {
			vi.unstubAllEnvs();
		}
	});
});

describe("loading the configured transports", () => {
	const tempDir = useTempDirs("pipiclaw-channel-config-");
	const load = async (channels: unknown, webDir?: string) => {
		const paths = bootstrapPathsIn(tempDir());
		writeFileSync(paths.configPath, typeof channels === "string" ? channels : JSON.stringify({ channels }));
		return loadTransports({
			paths,
			stateDir: join(paths.appHomeDir, "state"),
			archiveBotResponse: async () => {},
			audit: () => {},
			...(webDir ? { webDir } : {}),
		});
	};

	it("starts only what is switched on, and refuses when nothing is", async () => {
		const ready = { enabled: true, clientId: "id", clientSecret: "secret", allowFrom: ["*"] };
		const transports = await load({ dingtalk: ready, webapi: { enabled: false } });
		expect(transports.map((transport) => transport.name)).toEqual(["dingtalk"]);

		const nothing = load({ dingtalk: { ...ready, enabled: false }, webapi: { enabled: false } });
		await expect(nothing).rejects.toThrow(StartupRefusal);
		await expect(nothing).rejects.toThrow(/webapi\.enabled.*dingtalk\.enabled|dingtalk\.enabled.*webapi\.enabled/);
	});

	it("turns a bad file into a refusal that says what to fix and where", async () => {
		const refusal = load({ dingtalk: { enabled: true, clientId: "your-dingtalk-client-id" } });
		await expect(refusal).rejects.toThrow(StartupRefusal);
		await expect(refusal).rejects.toThrow(/config\.jsonc[\s\S]*clientId[\s\S]*config\.jsonc/);
	});

	it("parses channels.web cleanly and rejects unknown keys or missing webapi/tcp/bundle dependencies", async () => {
		const { mkdirSync } = await import("node:fs");
		const makeWebDir = (withIndex: boolean) => {
			const dir = join(tempDir(), "web-dist");
			mkdirSync(dir, { recursive: true });
			if (withIndex) writeFileSync(join(dir, "index.html"), "<!doctype html><div id='root'></div>");
			return dir;
		};
		const parsed = parseChannelConfig(
			JSON.stringify({
				channels: {
					dingtalk: { enabled: false },
					webapi: { enabled: true, socket: true, tcp: "127.0.0.1:8787" },
					web: { enabled: true },
				},
			}),
		);
		expect(Object.keys(parsed).sort()).toEqual(["web", "webapi"]);

		const okWebDir = makeWebDir(true);
		const missingWebDir = makeWebDir(false);

		await expect(load({ web: { enabled: true } }, okWebDir)).rejects.toThrow(StartupRefusal);
		await expect(load({ web: { enabled: true } }, okWebDir)).rejects.toThrow(/channels\.webapi/);
		await expect(
			load({ webapi: { enabled: true, socket: true, tcp: null }, web: { enabled: true } }, okWebDir),
		).rejects.toThrow(/channels\.webapi\.tcp/);
		await expect(
			load(
				{ webapi: { enabled: true, socket: true, tcp: "127.0.0.1:8787" }, web: { enabled: true } },
				missingWebDir,
			),
		).rejects.toThrow(/build:web/);
		await expect(
			load(
				{ webapi: { enabled: true, socket: true, tcp: "127.0.0.1:8787" }, web: { enabled: true, port: 3000 } },
				okWebDir,
			),
		).rejects.toThrow(/未知配置项/);

		const transports = await load(
			{
				dingtalk: { enabled: false },
				webapi: { enabled: true, socket: true, tcp: "127.0.0.1:8787" },
				web: { enabled: true },
			},
			okWebDir,
		);
		expect(transports.map((t) => t.name)).toEqual(["webapi"]);
		expect(transports[0]?.sendsMedia).toBe(true);

		const apiOnly = await load(
			{ webapi: { enabled: true, socket: true, tcp: "127.0.0.1:8787" }, web: { enabled: false } },
			missingWebDir,
		);
		expect(apiOnly[0]?.sendsMedia).toBe(false);
	});
});

const webApiIssuesOf = (section: unknown): string[] => {
	try {
		parseWebApiConfig(section);
	} catch (error) {
		if (error instanceof ChannelConfigError) return error.issues;
		throw error;
	}
	return [];
};

const goodWebApiKey = { name: "ci", sha256: hashKey("k"), desks: ["default"] };

describe("webapi config", () => {
	it("tells loopback from reachable-by-others addresses", () => {
		for (const host of ["127.0.0.1", "127.8.9.10", "::1", "[::1]", "localhost"]) {
			expect(isLoopbackHost(host), host).toBe(true);
		}
		// 127.0.0.1.evil.com and 128.x must not pass for loopback: a non-loopback bind without TLS leaks the key.
		for (const host of ["0.0.0.0", "10.0.0.5", "8.8.8.8", "128.0.0.1", "127.0.0.1.evil.com", "::", "127.0.0"]) {
			expect(isLoopbackHost(host), host).toBe(false);
		}
		expect(parseTcpAddress("[::1]:8787")).toEqual({ host: "::1", port: 8787, loopback: true });
		expect(parseTcpAddress("localhost:99999")).toBeUndefined();
	});

	it("refuses unsafe, empty, or legacy inline-keys setups, and validates key entries in keys-store", () => {
		expect(webApiIssuesOf({ socket: false })[0]).toMatch(/监听/);
		expect(webApiIssuesOf({ socket: true, tcp: null, tls: null })).toEqual([]);
		expect(webApiIssuesOf({ socket: true, tcp: "", tls: { cert: "", key: "" } })).toEqual([]);
		expect(webApiIssuesOf({ tcp: "0.0.0.0:8787" })).toEqual([]);
		expect(webApiIssuesOf({ tcp: "0.0.0.0:8787", tls: { cert: "/c.pem", key: "/k.pem" } })).toEqual([]);
		expect(webApiIssuesOf({ tls: { cert: "rel.pem", key: "/k.pem" } })[0]).toMatch(/绝对路径/);
		expect(webApiIssuesOf({ tcp: "127.0.0.1:8787", keys: [goodWebApiKey] })[0]).toContain("state/webapi/keys.json");

		const keyIssues = parseWebApiKeysList([
			goodWebApiKey,
			{ ...goodWebApiKey },
			{ name: "Bad Name", sha256: "abc", desks: [] },
			{ name: "no-desk", sha256: hashKey("x"), desks: ["UPPER"] },
			{ ...goodWebApiKey, name: "extra-field", secret: "nope" },
		]).issues;
		expect(keyIssues.join("\n")).toMatch(/重复/);
		expect(keyIssues.join("\n")).toMatch(/keys\[2\]\.name/);
		expect(keyIssues.join("\n")).toMatch(/keys\[2\]\.sha256/);
		expect(keyIssues.join("\n")).toMatch(/keys\[3\]\.desks/);
		expect(keyIssues.join("\n")).toContain("`secret`");

		expect(parseWebApiKeysList([{ name: "admin", sha256: hashKey("a"), desks: ["*"] }]).issues).toEqual([]);

		const unknownIssues = webApiIssuesOf({
			socket: true,
			port: 8787,
			tls: { cert: "/c.pem", key: "/k.pem", extra: true },
		});
		expect(unknownIssues.join("\n")).toContain("`port`");
		expect(unknownIssues.join("\n")).toContain("`extra`");
	});
});

describe("webapi keys (state/webapi/keys.json)", () => {
	const tempDir = useTempDirs();

	it("stores keys in state/webapi/keys.json (0600) without mutating config.jsonc comments, authenticates, and removes cleanly", async () => {
		const home = tempDir();
		const paths = bootstrapPathsIn(home);
		const lines: string[] = [];
		const io = {
			log: (...args: unknown[]) => void lines.push(args.join(" ")),
			error: (...args: unknown[]) => void lines.push(args.join(" ")),
		};

		const untouchedPaths = bootstrapPathsIn(join(home, "help-only"));
		await runWebApiCommand(["node", "pipiclaw", "webapi", "--help"], untouchedPaths, io);
		expect(existsSync(untouchedPaths.appHomeDir)).toBe(false);

		lines.length = 0;
		await runWebApiCommand(["node", "pipiclaw", "webapi", "key", "add", "ci"], paths, io);
		const printedKeys = lines.map((line) => line.trim()).filter((line) => line.startsWith("pk_"));
		expect(printedKeys).toHaveLength(1);
		const key = printedKeys[0]!;
		expect(lines.join("\n")).not.toContain("channels.webapi.tcp");

		await expect(runWebApiCommand(["node", "pipiclaw", "webapi", "key", "list", "extra"], paths, io)).rejects.toThrow(
			BootstrapExitError,
		);

		const rawConfigText = readFileSync(paths.configPath, "utf-8");
		expect(rawConfigText).toContain("// 渠道接入");
		const parsedConfig = parseJsoncStrict(rawConfigText) as { channels: { webapi: Record<string, unknown> } };
		expect(parsedConfig.channels.webapi.tcp).toBe("127.0.0.1:8787");
		expect(parsedConfig.channels.webapi).not.toHaveProperty("keys");

		const keysPath = webapiKeysPath(home);
		const loaded = loadWebApiKeysFile(keysPath);
		expect(loaded.issues).toEqual([]);
		expect(loaded.keys.map((entry) => entry.name)).toEqual(["ci"]);
		expect(JSON.stringify(loaded.keys)).not.toContain(key);
		expect(authenticate(`Bearer ${key}`, loaded.keys)).toMatchObject({
			name: "ci",
			desks: ["default"],
			local: false,
		});
		expect(authenticate(`Bearer ${generateKey()}`, loaded.keys)).toBeUndefined();
		expect(authenticate(`Basic ${key}`, loaded.keys)).toBeUndefined();
		expect(authenticate(undefined, loaded.keys)).toBeUndefined();
		expect(statSync(keysPath).mode & 0o777).toBe(0o600);

		await runWebApiCommand(["node", "pipiclaw", "webapi", "key", "add", "admin", "--all-desks"], paths, io);
		const allPrinted = lines.map((line) => line.trim()).filter((line) => line.startsWith("pk_"));
		expect(allPrinted).toHaveLength(2);
		const adminKey = allPrinted[1]!;
		const loadedWithAdmin = loadWebApiKeysFile(keysPath);
		expect(loadedWithAdmin.issues).toEqual([]);
		expect(authenticate(`Bearer ${adminKey}`, loadedWithAdmin.keys)).toEqual({
			name: "admin",
			desks: undefined,
			local: false,
		});

		await runWebApiCommand(["node", "pipiclaw", "webapi", "key", "remove", "admin"], paths, io);
		await runWebApiCommand(["node", "pipiclaw", "webapi", "key", "remove", "ci"], paths, io);
		expect(loadWebApiKeysFile(keysPath).keys).toEqual([]);
		expect(readFileSync(paths.configPath, "utf-8")).toBe(rawConfigText);
	});
});
