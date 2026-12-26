import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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

	it("places AUTH_CONFIG_PATH under the default app home", async () => {
		delete process.env.PIPICLAW_HOME;
		const paths = await loadPaths();
		expect(paths.AUTH_CONFIG_PATH).toBe(join(paths.DEFAULT_APP_HOME_DIR, "auth.json"));
	});

	it("moves AUTH_CONFIG_PATH when PIPICLAW_HOME is set", async () => {
		process.env.PIPICLAW_HOME = home;
		const paths = await loadPaths();
		expect(paths.AUTH_CONFIG_PATH).toBe(join(home, "auth.json"));
		expect(paths.AUTH_CONFIG_PATH.startsWith(home)).toBe(true);
	});

	it("createModelRuntime rejects a missing authConfigPath", async () => {
		const { createModelRuntime } = await import("../src/models/runtime.js");
		await expect(
			createModelRuntime({ authConfigPath: "", modelsConfigPath: join(home, "models.json") }),
		).rejects.toThrow(/absolute path/);
	}, 20_000);

	it("createModelRuntime rejects a relative authConfigPath", async () => {
		const { createModelRuntime } = await import("../src/models/runtime.js");
		await expect(
			createModelRuntime({ authConfigPath: "auth.json", modelsConfigPath: join(home, "models.json") }),
		).rejects.toThrow(/absolute path/);
	}, 20_000);

	it("login orchestration writes to the configured authConfigPath, not ~/.pi/agent/auth.json", async () => {
		process.env.PIPICLAW_HOME = home;
		// ModelRuntime.login() refreshes the model catalog from pi.dev with no timeout of its own;
		// force offline so this test's outcome depends on file writes, not live network latency.
		process.env.PI_OFFLINE = "1";
		const paths = await loadPaths();
		const { createModelRuntime } = await import("../src/models/runtime.js");
		const { loginProvider } = await import("../src/models/provider-login.js");

		const runtime = await createModelRuntime({
			authConfigPath: paths.AUTH_CONFIG_PATH,
			modelsConfigPath: paths.MODELS_CONFIG_PATH,
		});

		const controller = new AbortController();
		await loginProvider(
			runtime,
			"anthropic",
			"api_key",
			{
				signal: controller.signal,
				ask: async () => "sk-test-key",
				notify: () => {},
			},
			{ appHomeDir: home },
		);

		expect(existsSync(paths.AUTH_CONFIG_PATH)).toBe(true);
		expect(existsSync(join(home, "state", "auth", "identity.json"))).toBe(false);
		const written = JSON.parse(readFileSync(paths.AUTH_CONFIG_PATH, "utf-8"));
		expect(written.anthropic).toMatchObject({ type: "api_key", key: "sk-test-key" });
	});

	it("renderAuthStatus labels a stored !command credential that failed to resolve", async () => {
		process.env.PIPICLAW_HOME = home;
		process.env.PI_OFFLINE = "1";
		const prevAnthropicKey = process.env.ANTHROPIC_API_KEY;
		delete process.env.ANTHROPIC_API_KEY;
		try {
			const paths = await loadPaths();
			writeFileSync(
				paths.AUTH_CONFIG_PATH,
				JSON.stringify({ anthropic: { type: "api_key", key: "!exit 1" } }),
				"utf-8",
			);
			const { createModelRuntime } = await import("../src/models/runtime.js");
			const { listProviderLoginOptions, loginProvider, renderAuthStatus } = await import(
				"../src/models/provider-login.js"
			);

			delete process.env.PIPICLAW_GOOGLE_AI_ULTRA_CLIENT_ID;
			delete process.env.PIPICLAW_GOOGLE_AI_ULTRA_CLIENT_SECRET;
			const runtime = await createModelRuntime({
				authConfigPath: paths.AUTH_CONFIG_PATH,
				modelsConfigPath: paths.MODELS_CONFIG_PATH,
			});

			const report = await renderAuthStatus(runtime, paths.AUTH_CONFIG_PATH);
			expect(report).toMatch(/Anthropic\s+no\s+-\s+stored \(key did not resolve\)/);
			// Pi 1.9.0 bundles pi's own Google AI Ultra OAuth client; Pipiclaw hides and rejects it until configured.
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
			const configuredRuntime = await createModelRuntime({
				authConfigPath: paths.AUTH_CONFIG_PATH,
				modelsConfigPath: paths.MODELS_CONFIG_PATH,
			});
			expect(listProviderLoginOptions(configuredRuntime).some((option) => option.id === "google-ai-ultra")).toBe(
				true,
			);
			expect(await renderAuthStatus(configuredRuntime, paths.AUTH_CONFIG_PATH)).toContain("Google AI Ultra");
			expect(configuredRuntime.getProvider("google-ai-ultra")?.auth.oauth?.signedInLabel).toBe(
				"Google AI Ultra plan connected",
			);
		} finally {
			restoreEnv("ANTHROPIC_API_KEY", prevAnthropicKey);
		}
	});

	it("inspectModelReadiness reports ready only when real models are available (no legacy env special-casing)", async () => {
		process.env.PIPICLAW_HOME = home;
		process.env.PI_OFFLINE = "1";
		const paths = await loadPaths();
		const { inspectModelReadiness } = await import("../src/app/auth-command.js");
		const { bootstrapAppHome } = await import("../src/app/home.js");
		const bootstrapPaths = {
			appName: "pipiclaw",
			appHomeDir: home,
			workspaceDir: join(home, "workspace"),
			configPath: paths.CONFIG_PATH,
			authConfigPath: paths.AUTH_CONFIG_PATH,
			modelsConfigPath: paths.MODELS_CONFIG_PATH,
			eventHistoryPath: join(home, "state", "events", "history.jsonl"),
		};
		bootstrapAppHome(bootstrapPaths);

		// Adding a custom provider in models.json makes readiness true without any provider-specific env var.
		writeFileSync(
			paths.MODELS_CONFIG_PATH,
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
		const { ReadlineLoginUi } = await import("../src/models/login-ui.js");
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
});
