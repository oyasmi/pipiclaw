import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { inspectModelReadiness } from "../src/app/auth-command.js";
import { bootstrapAppHome } from "../src/app/home.js";
import { ReadlineLoginUi } from "../src/models/login-ui.js";
import { listProviderLoginOptions, loginProvider, renderAuthStatus } from "../src/models/provider-login.js";
import { createModelRuntime } from "../src/models/runtime.js";

const originalHome = process.env.PIPICLAW_HOME;
const originalOffline = process.env.PI_OFFLINE;
const originalUltraId = process.env.PIPICLAW_GOOGLE_AI_ULTRA_CLIENT_ID;
const originalUltraSecret = process.env.PIPICLAW_GOOGLE_AI_ULTRA_CLIENT_SECRET;

let home: string;

function restoreEnv(name: string, value: string | undefined): void {
	if (value === undefined) delete process.env[name];
	else process.env[name] = value;
}

async function loadPaths() {
	vi.resetModules();
	return import("../src/paths.js");
}

describe("auth.json path guardrails (spec 039 §4.2)", () => {
	beforeEach(() => {
		home = mkdtempSync(join(tmpdir(), "auth-path-"));
	});

	afterEach(() => {
		rmSync(home, { recursive: true, force: true });
		restoreEnv("PIPICLAW_HOME", originalHome);
		restoreEnv("PI_OFFLINE", originalOffline);
		restoreEnv("PIPICLAW_GOOGLE_AI_ULTRA_CLIENT_ID", originalUltraId);
		restoreEnv("PIPICLAW_GOOGLE_AI_ULTRA_CLIENT_SECRET", originalUltraSecret);
	});

	it("createModelRuntime rejects a missing or relative authConfigPath", async () => {
		await expect(
			createModelRuntime({ authConfigPath: "", modelsConfigPath: join(home, "models.json") }),
		).rejects.toThrow(/absolute path/);
		await expect(
			createModelRuntime({ authConfigPath: "auth.json", modelsConfigPath: join(home, "models.json") }),
		).rejects.toThrow(/absolute path/);
	}, 20_000);

	it("login orchestration writes to the configured authConfigPath, not ~/.pi/agent/auth.json", async () => {
		const authConfigPath = join(home, "auth.json");
		const modelsConfigPath = join(home, "models.json");
		const runtime = await createModelRuntime({ authConfigPath, modelsConfigPath });
		await loginProvider(
			runtime,
			"anthropic",
			"api_key",
			{ signal: new AbortController().signal, ask: async () => "sk-test-key", notify: () => {} },
			{ appHomeDir: home },
		);

		expect(existsSync(authConfigPath)).toBe(true);
		expect(existsSync(join(home, "state", "auth", "identity.json"))).toBe(false);
		const written = JSON.parse(readFileSync(authConfigPath, "utf-8"));
		expect(written.anthropic).toMatchObject({ type: "api_key", key: "sk-test-key" });
	});

	it("renderAuthStatus labels a stored !command credential that failed to resolve", async () => {
		const prevAnthropicKey = process.env.ANTHROPIC_API_KEY;
		delete process.env.ANTHROPIC_API_KEY;
		try {
			const authConfigPath = join(home, "auth.json");
			const modelsConfigPath = join(home, "models.json");
			writeFileSync(authConfigPath, JSON.stringify({ anthropic: { type: "api_key", key: "!exit 1" } }), "utf-8");

			delete process.env.PIPICLAW_GOOGLE_AI_ULTRA_CLIENT_ID;
			delete process.env.PIPICLAW_GOOGLE_AI_ULTRA_CLIENT_SECRET;
			const runtime = await createModelRuntime({ authConfigPath, modelsConfigPath });

			const report = await renderAuthStatus(runtime, authConfigPath);
			expect(report).toMatch(/Anthropic\s+no\s+-\s+stored \(key did not resolve\)/);
			expect(report).not.toContain("Google AI Ultra");
			expect(listProviderLoginOptions(runtime).some((option) => option.id === "google-ai-ultra")).toBe(false);
			await expect(
				loginProvider(
					runtime,
					"google-ai-ultra",
					"oauth",
					{ signal: new AbortController().signal, ask: async () => "", notify: () => {} },
					{ appHomeDir: home },
				),
			).rejects.toThrow(/PIPICLAW_GOOGLE_AI_ULTRA_CLIENT_ID/);

			process.env.PIPICLAW_GOOGLE_AI_ULTRA_CLIENT_ID = "custom-client-id";
			process.env.PIPICLAW_GOOGLE_AI_ULTRA_CLIENT_SECRET = "custom-client-secret";
			const configuredRuntime = await createModelRuntime({ authConfigPath, modelsConfigPath });
			expect(listProviderLoginOptions(configuredRuntime).some((option) => option.id === "google-ai-ultra")).toBe(
				true,
			);
			expect(await renderAuthStatus(configuredRuntime, authConfigPath)).toContain("Google AI Ultra");
			expect(configuredRuntime.getProvider("google-ai-ultra")?.auth.oauth?.signedInLabel).toBe(
				"Google AI Ultra plan connected",
			);
		} finally {
			restoreEnv("ANTHROPIC_API_KEY", prevAnthropicKey);
		}
	});

	it("inspectModelReadiness reports ready only when real models are available (no legacy env special-casing)", async () => {
		const bootstrapPaths = {
			appName: "pipiclaw",
			appHomeDir: home,
			workspaceDir: join(home, "workspace"),
			configPath: join(home, "config.jsonc"),
			authConfigPath: join(home, "auth.json"),
			modelsConfigPath: join(home, "models.json"),
			eventHistoryPath: join(home, "state", "events", "history.jsonl"),
		};
		bootstrapAppHome(bootstrapPaths);
		writeFileSync(
			bootstrapPaths.modelsConfigPath,
			JSON.stringify({
				providers: {
					"local-test": {
						baseUrl: "http://127.0.0.1:11434/v1",
						api: "openai-completions",
						apiKey: "local",
						models: [{ id: "qwen-test" }],
					},
				},
			}),
			"utf-8",
		);
		const ready = await inspectModelReadiness(bootstrapPaths);
		expect(ready.ready).toBe(true);
		expect(ready.activeModelRef).toBeTruthy();
	});

	it("ReadlineLoginUi displays verificationUriComplete and honors select.default on empty Enter", async () => {
		const input = new PassThrough();
		const output = new PassThrough();
		let rendered = "";
		output.setEncoding("utf8");
		output.on("data", (chunk: string) => {
			rendered += chunk;
		});
		const ui = new ReadlineLoginUi({ input, output, noBrowser: true });
		try {
			ui.notify({
				type: "device_code",
				userCode: "ABCD-1234",
				verificationUri: "https://example.invalid/device",
				verificationUriComplete: "https://example.invalid/device?user_code=ABCD-1234",
				expiresInSeconds: 600,
			});
			expect(rendered).toContain("https://example.invalid/device?user_code=ABCD-1234");
			expect(rendered).toContain("ABCD-1234");

			const choicePromise = ui.ask({
				type: "select",
				message: "选择登录方式：",
				default: "browser",
				options: [
					{ id: "device_code", label: "设备码" },
					{ id: "browser", label: "浏览器" },
				],
			});
			input.write("\n");
			await expect(choicePromise).resolves.toBe("browser");
			expect(rendered).toContain("浏览器（默认）");
		} finally {
			ui.close();
		}
	});

	it("places AUTH_CONFIG_PATH under default app home and moves it when PIPICLAW_HOME is set", async () => {
		delete process.env.PIPICLAW_HOME;
		const defaultPaths = await loadPaths();
		expect(defaultPaths.AUTH_CONFIG_PATH).toBe(join(defaultPaths.DEFAULT_APP_HOME_DIR, "auth.json"));

		process.env.PIPICLAW_HOME = home;
		const customPaths = await loadPaths();
		expect(customPaths.AUTH_CONFIG_PATH).toBe(join(home, "auth.json"));
		expect(customPaths.AUTH_CONFIG_PATH.startsWith(home)).toBe(true);
	});
});
