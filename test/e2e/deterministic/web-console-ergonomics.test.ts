import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { generateWebApiKey, hashWebApiKey } from "../../../src/channel/config.js";
import { createDeskRecord } from "../../../src/desk/registry.js";
import { BUNDLED_WEB_DIR } from "../../../src/paths.js";
import { createWebApiHarness, reply, WEBAPI_DESK, type WebApiHarness } from "../../support/webapi-harness.js";

/**
 * Deterministic full-stack E2E for Web Console workspace review, monotonic unread persistence,
 * zero-chat secret entry (`request_private_input`), and `autoTitle` default-on invariants.
 *
 * Regression class: Web Console coding ergonomics, restart unread preservation, and zero-leak secret entry.
 * Mutation check (verified 2026-12-29): bypassing `isBlockedDotenvFile` in `src/webapi/console/desk-files.ts`
 * causes the `/tree` assertion to fail with `expected [ '.env', 'hello.ts' ] to not include '.env'`.
 */
function scanFilesForText(rootDir: string, needle: string, excludePaths: ReadonlySet<string>): string[] {
	const hits: string[] = [];
	if (!existsSync(rootDir)) return hits;
	const stack = [rootDir];
	while (stack.length > 0) {
		const dir = stack.pop()!;
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const full = join(dir, entry.name);
			if (excludePaths.has(full)) continue;
			if (entry.isDirectory()) {
				stack.push(full);
			} else if (entry.isFile()) {
				try {
					const content = readFileSync(full);
					if (content.includes(Buffer.from(needle, "utf8"))) {
						hits.push(full);
					}
				} catch {
					// Ignore unreadable files.
				}
			}
		}
	}
	return hits;
}

describe("E2E deterministic: Web Console ergonomics and private input", () => {
	let harness: WebApiHarness | undefined;

	afterEach(async () => {
		await harness?.shutdown();
		harness = undefined;
	});

	it("serves read-only workspace routes with allowedDesks isolation, .env blocking, and 0 provider requests", async () => {
		const scopedKey = generateWebApiKey();
		harness = await createWebApiHarness({
			config: {
				keys: [{ name: "scoped", desks: [WEBAPI_DESK], sha256: hashWebApiKey(scopedKey) }],
			},
			beforeBoot(home) {
				const deskDir = join(home, "workspace", `desk-${WEBAPI_DESK}`);
				mkdirSync(deskDir, { recursive: true });
				writeFileSync(join(deskDir, "hello.ts"), "export const ok = true;\n");
				writeFileSync(join(deskDir, ".env"), "SECRET=never-expose\n");
				createDeskRecord(join(home, "workspace"), "other", new Date());
			},
			web: { enabled: true, staticDir: BUNDLED_WEB_DIR },
		});

		const base = `http://127.0.0.1:${harness.port}`;
		const authHeaders = {
			authorization: `Bearer ${scopedKey}`,
			"x-forwarded-for": "203.0.113.5",
		};

		const treeRes = await fetch(`${base}/v1/console/desks/${WEBAPI_DESK}/tree?scope=cwd`, { headers: authHeaders });
		expect(treeRes.status).toBe(200);
		const tree = (await treeRes.json()) as { entries: Array<{ name: string }> };
		expect(tree.entries.map((e) => e.name)).toContain("hello.ts");
		expect(tree.entries.map((e) => e.name)).not.toContain(".env");

		const suggestRes = await fetch(`${base}/v1/console/desks/${WEBAPI_DESK}/file-suggestions?scope=all&q=env`, {
			headers: authHeaders,
		});
		expect(suggestRes.status).toBe(200);
		const suggested = (await suggestRes.json()) as { suggestions: Array<{ path: string }> };
		expect(suggested.suggestions.map((s) => s.path)).not.toContain(".env");

		const gitStatusRes = await fetch(`${base}/v1/console/desks/${WEBAPI_DESK}/git/status`, { headers: authHeaders });
		expect(gitStatusRes.status).toBe(404);

		const gitDiffRes = await fetch(`${base}/v1/console/desks/${WEBAPI_DESK}/git/diff`, { headers: authHeaders });
		expect(gitDiffRes.status).toBe(200);
		expect(await gitDiffRes.json()).toMatchObject({ isGitRepo: false, files: [] });

		const forbiddenDesk = await fetch(`${base}/v1/console/desks/other/tree?scope=cwd`, { headers: authHeaders });
		expect(forbiddenDesk.status).toBe(403);

		expect(harness.model.requests).toHaveLength(0);
	});

	it("preserves unread arrivals across daemon restarts and enables autoTitle by default", async () => {
		const key = generateWebApiKey();
		harness = await createWebApiHarness({
			config: { keys: [{ name: "owner", desks: [WEBAPI_DESK], sha256: hashWebApiKey(key) }] },
			web: { enabled: true, staticDir: BUNDLED_WEB_DIR },
		});
		harness.model.script.route({
			name: "first-turn",
			when: (r) => r.isMainTurn && r.lastUserText.includes("hello world"),
			respond: [reply.text("已完成第一轮回复。")],
		});
		harness.model.script.prependRoute({
			name: "auto-title",
			when: (r) => !r.isMainTurn && r.systemPrompt.includes("Generate a concise conversation title"),
			respond: [reply.text("第一轮测试对话")],
		});

		const base = `http://127.0.0.1:${harness.port}`;
		const headers = {
			authorization: `Bearer ${key}`,
			"x-forwarded-for": "203.0.113.6",
			"content-type": "application/json",
		};

		const convRes = await fetch(`${base}/v1/conversations`, {
			method: "POST",
			headers,
			body: JSON.stringify({}),
		});
		expect(convRes.status).toBe(200);
		const conv = (await convRes.json()) as { id: string };

		const respRes = await fetch(`${base}/v1/responses`, {
			method: "POST",
			headers,
			body: JSON.stringify({ conversation: conv.id, input: "hello world" }),
		});
		expect(respRes.status).toBe(200);
		await harness.waitForIdle();
		expect(harness.runtime.consolePort.isAutoTitleEnabled?.()).toBe(true);
		expect(harness.mainTurnRequests()).toHaveLength(1);

		const listHeaders = { authorization: headers.authorization, "x-forwarded-for": headers["x-forwarded-for"] };
		const listBefore = (await (await fetch(`${base}/v1/console/conversations`, { headers: listHeaders })).json()) as {
			readCatalogId: string;
			conversations: Array<{ id: string; unread: boolean; completionOrder: number }>;
		};
		const beforeRow = listBefore.conversations.find((c) => c.id === conv.id);
		expect(beforeRow?.unread).toBe(true);
		expect(beforeRow?.completionOrder).toBeGreaterThanOrEqual(1);

		const snapRes = await fetch(`${base}/v1/console/conversations/${conv.id}/snapshot`, { headers: listHeaders });
		expect(snapRes.status).toBe(200);
		expect(await snapRes.json()).toMatchObject({
			conversationId: conv.id,
			streamEpoch: expect.any(String),
			streamSeq: expect.any(Number),
			queuedResponses: [],
		});

		// Restart daemon and confirm unread survives.
		await harness.restart();
		const baseAfter = `http://127.0.0.1:${harness.port}`;
		const listAfter = (await (
			await fetch(`${baseAfter}/v1/console/conversations`, { headers: listHeaders })
		).json()) as {
			readCatalogId: string;
			conversations: Array<{ id: string; unread: boolean; completionOrder: number }>;
		};
		expect(listAfter.readCatalogId).toBe(listBefore.readCatalogId);
		const afterRow = listAfter.conversations.find((c) => c.id === conv.id);
		expect(afterRow?.unread).toBe(true);
	});

	it("writes request_private_input secrets directly to disk (0600) with zero sentinel leak anywhere in app home", async () => {
		const key = generateWebApiKey();
		const sentinelSecret = "PIPI_E2E_SENTINEL_SECRET_XZ998877";

		harness = await createWebApiHarness({
			config: { keys: [{ name: "owner", desks: [WEBAPI_DESK], sha256: hashWebApiKey(key) }] },
			web: { enabled: true, staticDir: BUNDLED_WEB_DIR },
		});
		const secretFilePath = join(harness.homeDir, "workspace", `desk-${WEBAPI_DESK}`, "api-secret.txt");

		const base = `http://127.0.0.1:${harness.port}`;
		const headers = {
			authorization: `Bearer ${key}`,
			"x-forwarded-for": "203.0.113.7",
			"content-type": "application/json",
		};

		const apiConvRes = await fetch(`${base}/v1/conversations`, {
			method: "POST",
			headers,
			body: JSON.stringify({}),
		});
		const apiConv = (await apiConvRes.json()) as { id: string };
		expect(harness.runtime.transports.privateInputFor(`webapi:${apiConv.id}`)).toBeUndefined();

		const convRes = await fetch(`${base}/v1/console/conversations`, {
			method: "POST",
			headers,
			body: JSON.stringify({}),
		});
		expect(convRes.status).toBe(200);
		const conv = (await convRes.json()) as { id: string };
		expect(harness.runtime.transports.privateInputFor(`webapi:${conv.id}`)).toBeDefined();

		harness.model.script.prependRoute({
			name: "auto-title",
			when: (r) => !r.isMainTurn && r.systemPrompt.includes("Generate a concise conversation title"),
			respond: [reply.text("私密凭据录入")],
		});

		harness.model.script.route({
			name: "wake-private-input-done",
			when: (r) => r.isMainTurn && r.lastUserText.includes("私密内容录入已完成"),
			respond: [reply.text("已收到写入完成通知。")],
		});
		harness.model.script.route({
			name: "ask-private-input",
			when: (r) =>
				r.isMainTurn && r.lastUserText.includes("api-secret.txt") && !r.lastUserText.includes("私密内容录入已完成"),
			respond: [
				reply.toolCall("request_private_input", { destination: secretFilePath, purpose: "写入测试凭据" }),
				reply.text("已发起私密内容录入请求，等待你填写。"),
			],
		});

		const turnRes = await fetch(`${base}/v1/responses`, {
			method: "POST",
			headers,
			body: JSON.stringify({ conversation: conv.id, input: "帮我安全写入 api-secret.txt" }),
		});
		expect(turnRes.status).toBe(200);
		const turnBody = (await turnRes.json()) as {
			output: Array<{ type: string; name?: string; pipiclaw_private_input?: { requestId: string } }>;
		};
		const pinItem = turnBody.output.find((item) => item.type === "mcp_call" && item.name === "request_private_input");
		const requestId = pinItem?.pipiclaw_private_input?.requestId;
		expect(requestId).toBeTruthy();

		// Submit secret and wait for post-wake turn persistence before scanning disk.
		const submitRes = await fetch(`${base}/v1/console/private-inputs/${requestId}/submit`, {
			method: "POST",
			headers,
			body: JSON.stringify({ value: sentinelSecret }),
		});
		expect(submitRes.status).toBe(200);
		const submitText = await submitRes.text();
		expect(submitText).not.toContain(sentinelSecret);
		expect(JSON.parse(submitText)).toMatchObject({ status: "saved" });
		await harness.waitForIdle();

		expect(readFileSync(secretFilePath, "utf8")).toBe(sentinelSecret);
		expect(statSync(secretFilePath).mode & 0o777).toBe(0o600);

		// Confirm zero sentinel leak across the entire app home (except the destination file itself).
		const leaks = scanFilesForText(harness.homeDir, sentinelSecret, new Set([secretFilePath]));
		expect(leaks).toEqual([]);
	});
});
