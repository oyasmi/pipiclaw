import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { BootstrapExitError, type BootstrapIO, bootstrapAppHome } from "../src/app/home.js";
import { generateWebApiKey, hashWebApiKey } from "../src/channel/config.js";
import { collectDoctorReport, parseDoctorArgs, renderDoctorReport, runDoctorCommand } from "../src/runtime/doctor.js";
import { isSupportedNodeVersion, MIN_NODE_ENGINE } from "../src/shared/node-version.js";
import { useTempDirs } from "./helpers/fixtures.js";
import { bootstrapPathsIn } from "./support/fake-runner.js";

const createTempDir = useTempDirs("pipiclaw-doctor-");

function createIO() {
	return { log: vi.fn(), error: vi.fn() } satisfies BootstrapIO;
}

describe("pipiclaw doctor", () => {
	it("parses doctor CLI flags and rejects unknown options", () => {
		expect(parseDoctorArgs([])).toEqual({ kind: "run", json: false });
		expect(parseDoctorArgs(["--json"])).toEqual({ kind: "run", json: true });
		expect(parseDoctorArgs(["--help"])).toEqual({ kind: "help" });
		expect(parseDoctorArgs(["--bogus"])).toMatchObject({ kind: "error" });

		const pkg = JSON.parse(readFileSync(join(process.cwd(), "package.json"), "utf8")) as {
			engines: { node: string };
		};
		expect(MIN_NODE_ENGINE).toBe(pkg.engines.node);
		for (const supported of ["24.16.0", "v24.16.0", "24.24.0", "26.15.1"]) {
			expect(isSupportedNodeVersion(supported), supported).toBe(true);
		}
		for (const unsupported of ["24.15.9", "22.21.0", "20.10.0"]) {
			expect(isSupportedNodeVersion(unsupported), unsupported).toBe(false);
		}
	});

	it("reports healthy setup cleanly without mutating disk, and emits structured --json output", async () => {
		const homeDir = createTempDir();
		const paths = bootstrapPathsIn(homeDir);
		bootstrapAppHome(paths);
		writeFileSync(
			paths.modelsConfigPath,
			JSON.stringify({
				providers: {
					"local-doc": {
						baseUrl: "http://127.0.0.1:11434/v1",
						api: "openai-completions",
						apiKey: "local",
						models: [{ id: "qwen-doc" }],
					},
				},
			}),
			"utf-8",
		);
		chmodSync(paths.modelsConfigPath, 0o600);

		const webDir = join(createTempDir(), "web-dist");
		mkdirSync(webDir, { recursive: true });
		writeFileSync(join(webDir, "index.html"), "<!doctype html><div id='root'></div>", "utf-8");

		const io = createIO();
		const report = await runDoctorCommand(["node", "pipiclaw", "doctor", "--json"], {
			paths,
			io,
			webDir,
			env: { PATH: "" },
			pathEnv: "",
			nodeVersion: "24.16.0",
		});
		expect(report?.ok).toBe(true);
		expect(report?.summary.error).toBe(0);
		const parsedJson = JSON.parse(io.log.mock.calls[0]![0] as string) as { ok: boolean; sections: unknown[] };
		expect(parsedJson.ok).toBe(true);
		expect(parsedJson.sections.length).toBe(7);

		const rendered = renderDoctorReport(report!);
		expect(rendered).toContain("Pipiclaw Doctor");
		expect(rendered).toContain("错误 0");
	});

	it("surfaces legacy unmigrated files, invalid config keys, weak perms, proxy protocol issues, and exits 1 on blockers", async () => {
		// 1. Unmigrated legacy home without config.jsonc -> error, never creates config.jsonc.
		const legacyHome = createTempDir();
		const legacyPaths = bootstrapPathsIn(legacyHome);
		writeFileSync(join(legacyHome, "channel.json"), JSON.stringify({ webapi: { enabled: true } }), "utf-8");
		const legacyReport = await collectDoctorReport({
			paths: legacyPaths,
			env: { PATH: "", PIPICLAW_PROXY: "socks5://127.0.0.1:1080" },
			pathEnv: "",
			nodeVersion: "24.15.9",
		});
		expect(legacyReport.ok).toBe(false);
		expect(existsSync(legacyPaths.configPath)).toBe(false);
		const legacyText = renderDoctorReport(legacyReport);
		expect(legacyText).toContain("版本过低");
		expect(legacyText).toContain("旧版配置文件");
		expect(legacyText).toContain("socks5:");

		// 2. Migrated home with leftover legacy file, unknown key, open TCP without keys/TLS, and bad model ref.
		const warnHome = createTempDir();
		const warnPaths = bootstrapPathsIn(warnHome);
		bootstrapAppHome(warnPaths);
		writeFileSync(join(warnHome, "settings.json"), "{}", "utf-8");
		writeFileSync(
			warnPaths.configPath,
			`{
  "model": { "default": "missing/model-id" },
  "channels": { "webapi": { "enabled": true, "socket": true, "tcp": "0.0.0.0:8787" } },
  "typoRootKey": true
}`,
			"utf-8",
		);
		chmodSync(warnPaths.configPath, 0o644);
		writeFileSync(
			warnPaths.modelsConfigPath,
			JSON.stringify({
				providers: {
					"local-doc": {
						baseUrl: "http://127.0.0.1:11434/v1",
						api: "openai-completions",
						apiKey: "local",
						models: [{ id: "qwen-doc" }],
					},
				},
			}),
			"utf-8",
		);
		const warnReport = await collectDoctorReport({
			paths: warnPaths,
			env: { PATH: "" },
			pathEnv: "",
			nodeVersion: "24.16.0",
		});
		expect(warnReport.ok).toBe(true);
		const warnText = renderDoctorReport(warnReport);
		expect(warnText).toContain("未清理的旧版配置文件");
		expect(warnText).toContain("typoRootKey");
		expect(warnText).toContain("权限过宽");
		expect(warnText).toContain("missing/model-id");
		expect(warnText).toContain("未启用 TLS");
		expect(warnText).toContain("尚无任何密钥");

		// Blocking run exits with BootstrapExitError(1).
		await expect(
			runDoctorCommand(["node", "pipiclaw", "doctor"], {
				paths: legacyPaths,
				io: createIO(),
				env: { PATH: "" },
				pathEnv: "",
				nodeVersion: "24.16.0",
			}),
		).rejects.toBeInstanceOf(BootstrapExitError);
	});

	it("reports offline trigger and MCP configuration warnings without making network calls", async () => {
		const homeDir = createTempDir();
		const paths = bootstrapPathsIn(homeDir);
		bootstrapAppHome(paths);
		writeFileSync(
			paths.modelsConfigPath,
			JSON.stringify({
				providers: {
					"local-doc": {
						baseUrl: "http://127.0.0.1:11434/v1",
						api: "openai-completions",
						apiKey: "local",
						models: [{ id: "qwen-doc" }],
					},
				},
			}),
			"utf-8",
		);
		chmodSync(paths.modelsConfigPath, 0o600);
		writeFileSync(
			paths.configPath,
			JSON.stringify({
				channels: { webapi: { enabled: true, socket: true } },
				tools: {
					mcp: {
						enabled: true,
						servers: {
							"bad-stdio": {
								transport: "stdio",
								command: "definitely-nonexistent-mcp-bin-xyz",
								env: { TOKEN: "$MISSING_MCP_TOKEN" },
							},
							"bad-http": {
								transport: "http",
								url: "https://mcp.example.com/v1",
								headers: { Authorization: `Bearer \${MISSING_HTTP_KEY}` },
							},
						},
					},
				},
			}),
			"utf-8",
		);
		chmodSync(paths.configPath, 0o600);

		const eventsDir = join(paths.workspaceDir, "desk-default", "events");
		mkdirSync(eventsDir, { recursive: true });
		writeFileSync(
			join(eventsDir, "ci-hook.json"),
			JSON.stringify({
				type: "trigger",
				channelId: "webapi:conv_1",
				text: "Handle CI webhook",
				trigger: { auth: "hmac-sha256", secretEnv: "MISSING_HOOK_SECRET" },
			}),
			"utf-8",
		);

		const report = await collectDoctorReport({
			paths,
			env: { PATH: "" },
			pathEnv: "",
			nodeVersion: "24.16.0",
		});
		expect(report.ok).toBe(true);
		const text = renderDoctorReport(report);
		expect(text).toContain("已配置 1 个入站事件触发器");
		expect(text).toContain("MISSING_HOOK_SECRET");
		expect(text).toContain("MCP 服务：已启用 2 / 共 2 个");
		expect(text).toContain("MISSING_MCP_TOKEN");
		expect(text).toContain("MISSING_HTTP_KEY");
		expect(text).toContain("definitely-nonexistent-mcp-bin-xyz");
	});

	it("surfaces Web Console checks, key hints, and non-TLS Cookie Secure warnings in doctor", async () => {
		const makeWebDir = (withIndex: boolean) => {
			const dir = join(createTempDir(), "web-dist");
			mkdirSync(dir, { recursive: true });
			if (withIndex) writeFileSync(join(dir, "index.html"), "<!doctype html><div id='root'></div>");
			return dir;
		};
		const paths = bootstrapPathsIn(createTempDir());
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

		const doctorEnv = { env: { PATH: "" }, pathEnv: "", nodeVersion: "24.16.0" };
		const reportMissing = await collectDoctorReport({ paths, webDir: makeWebDir(false), ...doctorEnv });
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
		const reportWildcard = await collectDoctorReport({ paths, webDir: okWebDir, ...doctorEnv });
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
		const reportOk = await collectDoctorReport({ paths, webDir: okWebDir, ...doctorEnv });
		const okChSection = reportOk.sections.find((s) => s.id === "channels_security")!;
		expect(
			okChSection.items.some((item) => item.severity === "ok" && item.message.includes("Web Console 已启用")),
		).toBe(true);
	});
});
