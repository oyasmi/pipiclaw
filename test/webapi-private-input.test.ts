import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_SECURITY_CONFIG } from "../src/security/config.js";
import { describeToolCall } from "../src/tools/contract/presentation.js";
import { buildToolSet } from "../src/tools/registry.js";
import { PrivateInputStore } from "../src/webapi/console/private-input-store.js";
import { WebApiServer } from "../src/webapi/server.js";
import { WebApiService } from "../src/webapi/service.js";
import { WebApiStore } from "../src/webapi/store.js";

describe("request_private_input store, routes, and tool gating", () => {
	const temps: string[] = [];

	afterEach(() => {
		for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	it("marks leftover writing records as failed on reopen and never stores secrets", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pipiclaw-pin-store-"));
		temps.push(dir);

		const store = await PrivateInputStore.open(dir);
		const rec = await store.register({
			conversationId: "conv_1",
			channelId: "webapi:conv_1",
			desk: "default",
			owner: "local",
			destination: join(dir, "secret.env"),
			purpose: "写入 API Key",
		});
		await store.updateStatus(rec.id, "writing");

		const reopened = await PrivateInputStore.open(dir);
		const recovered = reopened.get(rec.id);
		expect(recovered?.status).toBe("failed");
		expect(recovered?.error).toContain("中断");
	});

	it("writes secret exclusively with mode 0600, rejects existing/symlink/oversize, and never leaks secret in API or store", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pipiclaw-pin-route-"));
		temps.push(dir);
		const cwd = join(dir, "repo");
		const workspaceDir = join(dir, "workspace");
		const deskDir = join(workspaceDir, "desk-default");
		mkdirSync(cwd, { recursive: true });
		mkdirSync(deskDir, { recursive: true });

		const secretSentinel = "PIPI_ULTRA_SENTINEL_SECRET_987654321";
		const targetPath = join(cwd, "token.txt");
		const existingPath = join(cwd, "exists.txt");
		const symlinkTarget = join(cwd, "real.txt");
		const symlinkPath = join(cwd, "link.txt");
		writeFileSync(existingPath, "already-here");
		writeFileSync(symlinkTarget, "real");
		symlinkSync(symlinkTarget, symlinkPath);

		const webStore = await WebApiStore.open(dir);
		const pinStore = await PrivateInputStore.open(dir);
		const wakes: string[] = [];
		const service = new WebApiService({ store: webStore });
		service.setIngress({
			receive: async (msg: { text: string }) => {
				wakes.push(msg.text);
				return { kind: "started" };
			},
		} as never);

		const app = await WebApiServer.build("tcp", {
			config: { socket: false, tcp: { host: "127.0.0.1", port: 8787, loopback: true }, keys: [] },
			service,
			privateInputStore: pinStore,
			consolePort: {
				resolveDeskPaths: () => ({ deskDir, cwd, workspaceDir, appHomeDir: dir }),
				getSecurityConfig: () => DEFAULT_SECURITY_CONFIG,
			} as never,
			socketPath: join(dir, "api.sock"),
			audit: () => undefined,
		});

		try {
			const recOk = await pinStore.register({
				conversationId: "conv_1",
				channelId: "webapi:conv_1",
				desk: "default",
				owner: "local",
				destination: targetPath,
				purpose: "测试密钥",
			});

			// Oversize rejected without echoing secret.
			const tooBig = await app.inject({
				method: "POST",
				url: `/v1/console/private-inputs/${recOk.id}/submit`,
				headers: { host: "127.0.0.1:8787", "content-type": "application/json" },
				payload: { value: "x".repeat(65 * 1024) },
			});
			expect(tooBig.statusCode).toBe(400);

			// Valid exclusive write creates 0600 file and sends non-secret wake.
			const okRes = await app.inject({
				method: "POST",
				url: `/v1/console/private-inputs/${recOk.id}/submit`,
				headers: { host: "127.0.0.1:8787", "content-type": "application/json" },
				payload: { value: secretSentinel },
			});
			expect(okRes.statusCode).toBe(200);
			expect(okRes.body).not.toContain(secretSentinel);
			expect(readFileSync(targetPath, "utf8")).toBe(secretSentinel);
			expect(statSync(targetPath).mode & 0o777).toBe(0o600);
			expect(wakes[0]).toBeDefined();
			expect(wakes[0]).not.toContain(secretSentinel);
			expect(readFileSync(join(dir, "private-inputs.json"), "utf8")).not.toContain(secretSentinel);

			// Existing file refused.
			const recExists = await pinStore.register({
				conversationId: "conv_1",
				channelId: "webapi:conv_1",
				desk: "default",
				owner: "local",
				destination: existingPath,
				purpose: "覆盖测试",
			});
			const existsRes = await app.inject({
				method: "POST",
				url: `/v1/console/private-inputs/${recExists.id}/submit`,
				headers: { host: "127.0.0.1:8787", "content-type": "application/json" },
				payload: { value: secretSentinel },
			});
			expect(existsRes.statusCode).toBe(200);
			expect(existsRes.json()).toMatchObject({ status: "failed" });
			expect(existsRes.body).not.toContain(secretSentinel);
			expect(readFileSync(existingPath, "utf8")).toBe("already-here");

			// Symlink refused.
			const recSym = await pinStore.register({
				conversationId: "conv_1",
				channelId: "webapi:conv_1",
				desk: "default",
				owner: "local",
				destination: symlinkPath,
				purpose: "符号链接测试",
			});
			const symRes = await app.inject({
				method: "POST",
				url: `/v1/console/private-inputs/${recSym.id}/submit`,
				headers: { host: "127.0.0.1:8787", "content-type": "application/json" },
				payload: { value: secretSentinel },
			});
			expect(symRes.statusCode).toBe(200);
			expect(symRes.json()).toMatchObject({ status: "failed" });
			expect(symRes.body).not.toContain(secretSentinel);
		} finally {
			await app.close();
			await webStore.close();
		}
	});

	it("excludes request_private_input from non-console, subagent, request-scoped, and task tool sets and never leaks English tool name in user label", () => {
		const baseCtx = {
			executor: {} as never,
			fileStore: {} as never,
			jobManager: {} as never,
			runManager: {} as never,
			securityConfig: DEFAULT_SECURITY_CONFIG,
			securityContext: { agentWorkspaceDir: "/tmp", cwd: "/tmp", appHomeDir: "/tmp" },
			channelId: "webapi:conv_1",
			desk: "default",
			deskDir: "/tmp",
			workspaceDir: "/tmp",
		};
		const withoutPort = buildToolSet(baseCtx);
		expect(withoutPort.some((t) => t.name === "request_private_input")).toBe(false);

		const port = { registerRequest: async () => ({}) as never, getRecord: () => undefined };
		const withPortMain = buildToolSet({ ...baseCtx, privateInput: port });
		expect(withPortMain.some((t) => t.name === "request_private_input")).toBe(true);

		const taskSet = buildToolSet({
			...baseCtx,
			privateInput: port,
			taskSession: { taskId: "t1", mode: "standard" } as never,
		});
		expect(taskSet.some((t) => t.name === "request_private_input")).toBe(false);

		const subagentSet = buildToolSet({ ...baseCtx, privateInput: port }, { forSubagent: true });
		expect(subagentSet.some((t) => t.name === "request_private_input")).toBe(false);

		const reqScopedSet = buildToolSet({ ...baseCtx, privateInput: port }, { requestScoped: true });
		expect(reqScopedSet.some((t) => t.name === "request_private_input")).toBe(false);

		const label = describeToolCall("request_private_input", { purpose: "配置 API 密钥" });
		expect(label).toContain("私密内容录入");
		expect(label).not.toContain("request_private_input");
	});
});
