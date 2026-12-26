import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { generateWebApiKey, hashWebApiKey, parseChannelConfig } from "../src/channel/config.js";
import { StartupRefusal } from "../src/desk/startup-error.js";
import { collectDoctorReport } from "../src/runtime/doctor.js";
import { loadTransports } from "../src/runtime/transports.js";
import { useTempDirs } from "./helpers/fixtures.js";
import { bootstrapPathsIn } from "./support/fake-runner.js";

describe("channels.web joint configuration and doctor validation", () => {
	const tempDir = useTempDirs("pipiclaw-web-channel-");

	function makeWebDir(withIndex = true): string {
		const dir = join(tempDir(), "web-dist");
		mkdirSync(dir, { recursive: true });
		if (withIndex) writeFileSync(join(dir, "index.html"), "<!doctype html><div id='root'></div>");
		return dir;
	}

	async function loadWith(channels: Record<string, unknown>, webDir: string) {
		const paths = bootstrapPathsIn(tempDir());
		writeFileSync(paths.configPath, JSON.stringify({ channels }));
		return loadTransports({
			paths,
			stateDir: join(paths.appHomeDir, "state"),
			archiveBotResponse: async () => undefined,
			audit: () => undefined,
			webDir,
		});
	}

	it("parses channels.web cleanly and rejects unknown keys or missing webapi/tcp/bundle dependencies", async () => {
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

		// Missing channels.webapi
		await expect(loadWith({ web: { enabled: true } }, okWebDir)).rejects.toThrow(StartupRefusal);
		await expect(loadWith({ web: { enabled: true } }, okWebDir)).rejects.toThrow(/channels\.webapi/);

		// channels.webapi enabled without tcp
		await expect(
			loadWith({ webapi: { enabled: true, socket: true, tcp: null }, web: { enabled: true } }, okWebDir),
		).rejects.toThrow(/channels\.webapi\.tcp/);

		// Missing dist/web/index.html
		await expect(
			loadWith(
				{ webapi: { enabled: true, socket: true, tcp: "127.0.0.1:8787" }, web: { enabled: true } },
				missingWebDir,
			),
		).rejects.toThrow(/build:web/);

		// Unknown key inside channels.web
		await expect(
			loadWith(
				{ webapi: { enabled: true, socket: true, tcp: "127.0.0.1:8787" }, web: { enabled: true, port: 3000 } },
				okWebDir,
			),
		).rejects.toThrow(/未知配置项/);

		// Pure Web Console without DingTalk loads cleanly and enables sendsMedia
		const transports = await loadWith(
			{
				dingtalk: { enabled: false },
				webapi: { enabled: true, socket: true, tcp: "127.0.0.1:8787" },
				web: { enabled: true },
			},
			okWebDir,
		);
		expect(transports.map((t) => t.name)).toEqual(["webapi"]);
		expect(transports[0]?.sendsMedia).toBe(true);

		// Disabled web channel keeps sendsMedia=false even with webapi tcp enabled
		const apiOnly = await loadWith(
			{ webapi: { enabled: true, socket: true, tcp: "127.0.0.1:8787" }, web: { enabled: false } },
			missingWebDir,
		);
		expect(apiOnly[0]?.sendsMedia).toBe(false);
	});

	it("surfaces Web Console checks, key hints, and non-TLS Cookie Secure warnings in doctor", async () => {
		const paths = bootstrapPathsIn(tempDir());
		mkdirSync(join(paths.appHomeDir, "state", "webapi"), { recursive: true });
		writeFileSync(paths.authConfigPath, "{}");
		writeFileSync(paths.modelsConfigPath, JSON.stringify({ providers: {} }));
		writeFileSync(
			paths.configPath,
			JSON.stringify({
				channels: {
					dingtalk: { enabled: false },
					webapi: { enabled: true, socket: true, tcp: "0.0.0.0:8787" },
					web: { enabled: true },
				},
			}),
		);

		const reportMissing = await collectDoctorReport({ paths, webDir: makeWebDir(false) });
		const chSection = reportMissing.sections.find((s) => s.id === "channels_security")!;
		expect(chSection.items.some((item) => item.severity === "error" && item.message.includes("build:web"))).toBe(
			true,
		);
		expect(chSection.items.some((item) => item.severity === "warn" && item.message.includes("Secure"))).toBe(true);
		expect(
			chSection.items.some((item) => item.severity === "warn" && item.hint?.includes("webapi key add web")),
		).toBe(true);

		// Wildcard bind keeps the exact listening address instead of rewriting to 127.0.0.1
		const okWebDir = makeWebDir(true);
		const reportWildcard = await collectDoctorReport({ paths, webDir: okWebDir });
		const wildcardChSection = reportWildcard.sections.find((s) => s.id === "channels_security")!;
		const wildcardWebItem = wildcardChSection.items.find(
			(item) => item.severity === "ok" && item.message.includes("Web Console 已启用"),
		);
		expect(wildcardWebItem?.message).toContain("http://0.0.0.0:8787/");
		expect(wildcardWebItem?.message).not.toContain("127.0.0.1:8787");

		// With valid bundle + key on loopback, Web Console reports ok
		const key = generateWebApiKey();
		writeFileSync(
			join(paths.appHomeDir, "state", "webapi", "keys.json"),
			JSON.stringify({ version: 1, keys: [{ name: "web", sha256: hashWebApiKey(key), desks: ["default"] }] }),
			{ mode: 0o600 },
		);
		writeFileSync(
			paths.configPath,
			JSON.stringify({
				channels: {
					dingtalk: { enabled: false },
					webapi: { enabled: true, socket: true, tcp: "127.0.0.1:8787" },
					web: { enabled: true },
				},
			}),
		);
		const reportOk = await collectDoctorReport({ paths, webDir: okWebDir });
		const okChSection = reportOk.sections.find((s) => s.id === "channels_security")!;
		expect(
			okChSection.items.some((item) => item.severity === "ok" && item.message.includes("Web Console 已启用")),
		).toBe(true);
	});
});
