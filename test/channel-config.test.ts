import { writeFileSync } from "fs";
import { join } from "path";
import { describe, expect, it, vi } from "vitest";
import { ChannelConfigError, parseChannelConfig } from "../src/channel/config.js";
import { StartupRefusal } from "../src/desk/startup-error.js";
import { parseDingTalkConfig } from "../src/dingtalk/config.js";
import { loadTransports } from "../src/runtime/transports.js";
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
	const load = async (channels: unknown) => {
		const paths = bootstrapPathsIn(tempDir());
		writeFileSync(join(tempDir(), "unused"), "");
		writeFileSync(paths.configPath, typeof channels === "string" ? channels : JSON.stringify({ channels }));
		return loadTransports({
			paths,
			stateDir: join(paths.appHomeDir, "state"),
			archiveBotResponse: async () => {},
			audit: () => {},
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
});
