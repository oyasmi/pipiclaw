import { readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { generateWebApiKey, hashWebApiKey } from "../../../src/channel/config.js";
import { createDeskRecord } from "../../../src/desk/registry.js";
import { BUNDLED_WEB_DIR } from "../../../src/paths.js";
import { createWebApiHarness, reply, WEBAPI_DESK, type WebApiHarness } from "../../support/webapi-harness.js";

/**
 * Deterministic full-stack E2E for Web Console core (cookie auth, CSRF, zero-LLM read-only routes,
 * WS chat & mid-turn steer via barrier, send_media attachment delivery, pathGuard Markdown serve,
 * allowedDesks isolation, and instant key revocation).
 *
 * Regression class: Web Console dual-primary-channel security & mechanism invariants.
 * Mutation check (verified 2026-12-25): skipping `keyHashPrefix` check in `auth-cookie.ts` causes
 * the post-revocation request to return 200 instead of 401; setting `sendsMedia = false` causes
 * `send_media` attachment delivery & `/v1/console/media/:id` assertions to fail.
 */
describe("E2E deterministic: Web Console core", () => {
	let harness: WebApiHarness | undefined;

	afterEach(async () => {
		await harness?.shutdown();
		harness = undefined;
	});

	it("onboards an empty instance with an all-desks key and preserves advanced gateway settings", async () => {
		// Mutation verified 2026-12-26. Retaining URL queries exposes the sentinel in the provider response.
		const key = generateWebApiKey();
		harness = await createWebApiHarness({
			config: { keys: [{ name: "operator", desks: ["*"], sha256: hashWebApiKey(key) }] },
			beforeBoot(home) {
				writeFileSync(join(home, "models.json"), '{\n// keep this gateway comment\n"providers":{}\n}');
				writeFileSync(
					join(home, "config.jsonc"),
					JSON.stringify({
						channels: {
							webapi: { enabled: true, socket: true },
							dingtalk: {
								enabled: false,
								clientId: "your-dingtalk-client-id",
								clientSecret: "your-dingtalk-client-secret",
								allowFrom: ["your-dingtalk-staff-id"],
							},
						},
					}),
				);
			},
		});
		const api = async (path: string, method = "GET", body?: object) => {
			const res = await fetch(`http://127.0.0.1:${harness!.port}/v1/console/${path}`, {
				method,
				headers: {
					authorization: `Bearer ${key}`,
					"x-forwarded-for": "203.0.113.2",
					...(body ? { "content-type": "application/json" } : {}),
				},
				body: JSON.stringify(body),
			});
			expect(res.status).toBe(200);
			return res.json() as Promise<Record<string, any>>;
		};
		const initial = await api("settings");
		expect(initial.channels.dingtalk).toMatchObject({ hasSecret: false, allowFrom: [], clientId: "" });
		expect(initial.active.instance).toMatchObject({
			pid: expect.any(Number),
			nodeVersion: process.version,
			appHomeDir: harness.homeDir,
			deskCount: expect.any(Number),
			mcp: expect.objectContaining({ enabled: expect.any(Boolean), total: expect.any(Number) }),
		});
		expect(Date.parse(initial.active.instance.startedAt)).toBeGreaterThan(0);
		expect((await api("models")).models).toEqual([]);
		const snapshot = await api("providers");
		await api("providers/deepseek/credentials", "PUT", { revision: snapshot.authRevision, apiKey: "fixture-only" });
		const catalog = await api("models");
		const ref = catalog.models.find((m: { provider: string }) => m.provider === "deepseek")?.ref;
		expect(ref).toBeTruthy();
		await api("settings", "PATCH", { revision: initial.revision, changes: { model: { default: ref } } });
		expect((await api("settings")).model.default).toBe(ref);
		const models = [{ id: "main/chat", input: ["text", "image"], reasoning: true }, { id: "backup" }];
		await api("providers/example", "PUT", {
			revision: snapshot.revision,
			changes: {
				name: "",
				apiKey: "fixture-gateway",
				baseUrl: "http://127.0.0.1:9/v1?token=hidden-query",
				api: "openai-completions",
				models,
			},
		});
		const file = join(harness.homeDir, "models.json");
		const advanced = readFileSync(file, "utf8").replace(
			'"main/chat"',
			'"main/chat", "compat":{"supportsDeveloperRole":false}',
		);
		writeFileSync(file, advanced);
		const gateways = await api("providers");
		expect(JSON.stringify(gateways)).not.toContain("hidden-query");
		await api("providers/example", "PUT", {
			revision: gateways.revision,
			changes: { models: [{ originalId: "main/chat", name: "Vision" }, { originalId: "backup" }] },
		});
		const edited = readFileSync(file, "utf8");
		for (const item of ["keep this gateway comment", "supportsDeveloperRole", "hidden-query", "Vision"])
			expect(edited).toContain(item);
		const model = { default: "example/main/chat", fallback: "example/backup" };
		await api("settings", "PATCH", { revision: (await api("settings")).revision, changes: { model } });
		expect((await api("settings")).model).toMatchObject(model);
		const refCatalog = await api("providers");
		expect(refCatalog.providers).toContainEqual(
			expect.objectContaining({ id: "example", referencedBy: ["default", "fallback"] }),
		);
		const delBlocked = await fetch(`http://127.0.0.1:${harness!.port}/v1/console/providers/example`, {
			method: "DELETE",
			headers: {
				authorization: `Bearer ${key}`,
				"x-forwarded-for": "203.0.113.2",
				"if-match": refCatalog.revision,
			},
		});
		expect(delBlocked.status).toBe(400);
		const delMsg = ((await delBlocked.json()) as { error: { message: string } }).error.message;
		expect(delMsg).toContain("默认模型、备用模型");
		expect(delMsg).not.toContain("model.default");
		expect(harness.model.requests).toHaveLength(0);
	});

	it("runs full cookie-only Web Console lifecycle: auth, 0-LLM reads, WS chat + steer, send_media, raw .md, desk isolation, and instant revocation", async () => {
		const otherDesk = "restricted-other";
		const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);

		harness = await createWebApiHarness({
			persistKeysFile: true,
			web: { enabled: true, staticDir: BUNDLED_WEB_DIR },
			beforeBoot: (homeDir) => {
				createDeskRecord(join(homeDir, "workspace"), otherDesk, new Date());
				const deskDir = join(homeDir, "workspace", `desk-${WEBAPI_DESK}`);
				writeFileSync(join(deskDir, "README.md"), "# Desk Readme\n\nHello Web Console.\n");
				writeFileSync(join(deskDir, "shot.png"), pngBytes);
				writeFileSync(join(homeDir, "workspace", `desk-${otherDesk}`, "secret.md"), "# Private\n");
			},
		});

		const baseUrl = `http://127.0.0.1:${harness.port}`;
		const origin = baseUrl;

		// 1. Static SPA shell, deep-link fallback, and PWA assets (manifest + SW) are served without auth
		const shellRes = await fetch(`${baseUrl}/`);
		expect(shellRes.status).toBe(200);
		expect(await shellRes.text()).toContain('id="root"');

		const deepLinkRes = await fetch(`${baseUrl}/c/conv_preview_test?desk=default`);
		expect(deepLinkRes.status).toBe(200);
		expect(await deepLinkRes.text()).toContain('id="root"');

		const manifestRes = await fetch(`${baseUrl}/manifest.webmanifest`);
		expect(manifestRes.status).toBe(200);
		expect(manifestRes.headers.get("content-type")).toContain("application/manifest+json");
		expect(manifestRes.headers.get("cache-control")).toBe("no-cache");
		const manifestJson = (await manifestRes.json()) as { display?: string; icons?: unknown[] };
		expect(manifestJson.display).toBe("standalone");
		expect(Array.isArray(manifestJson.icons) && manifestJson.icons.length).toBeGreaterThanOrEqual(2);

		const swRes = await fetch(`${baseUrl}/sw.js`);
		expect(swRes.status).toBe(200);
		expect(swRes.headers.get("cache-control")).toBe("no-cache");
		expect(swRes.headers.get("service-worker-allowed")).toBe("/");

		const missingIconRes = await fetch(`${baseUrl}/icons/does-not-exist.png`);
		expect(missingIconRes.status).toBe(404);

		// 1b. Direct local loopback skips key auth as `local` (sees all desks), while proxied callers still get 401
		const directSession = await fetch(`${baseUrl}/v1/console/auth/session`);
		expect(directSession.status).toBe(200);
		expect(await directSession.json()).toMatchObject({
			authenticated: true,
			principal: { name: "local", desks: null, local: true },
		});
		const directDesks = await fetch(`${baseUrl}/v1/console/desks`);
		expect(directDesks.status).toBe(200);
		expect(((await directDesks.json()) as { desks: Array<{ name: string }> }).desks.map((d) => d.name)).toContain(
			otherDesk,
		);

		const proxiedNoKey = await fetch(`${baseUrl}/v1/console/desks`, {
			headers: { "x-forwarded-for": "203.0.113.10" },
		});
		expect(proxiedNoKey.status).toBe(401);

		// 2. Exchange bearer key for HttpOnly SameSite=Strict session cookie
		const loginRes = await fetch(`${baseUrl}/v1/console/auth/login`, {
			method: "POST",
			headers: { "content-type": "application/json", origin },
			body: JSON.stringify({ key: harness.key }),
		});
		expect(loginRes.status).toBe(200);
		const setCookie = loginRes.headers.get("set-cookie") ?? "";
		expect(setCookie).toContain("HttpOnly");
		expect(setCookie).toContain("SameSite=Strict");
		const cookie = setCookie.split(";")[0]!;

		// 3. Zero-LLM read-only console routes work solely with cookie and trigger 0 provider requests
		const [desksRes, cmdsRes, modelsRes, usageRes] = await Promise.all([
			fetch(`${baseUrl}/v1/console/desks`, { headers: { cookie } }),
			fetch(`${baseUrl}/v1/console/commands`, { headers: { cookie } }),
			fetch(`${baseUrl}/v1/console/models`, { headers: { cookie } }),
			fetch(`${baseUrl}/v1/console/usage?desk=${WEBAPI_DESK}`, { headers: { cookie } }),
		]);
		expect(desksRes.status).toBe(200);
		expect(((await desksRes.json()) as { desks: Array<{ name: string }> }).desks.map((d) => d.name)).toEqual([
			WEBAPI_DESK,
		]);
		expect(cmdsRes.status).toBe(200);
		expect(modelsRes.status).toBe(200);
		expect(usageRes.status).toBe(200);
		expect(harness.model.requests).toHaveLength(0);

		// Mutation verified 2026-12-26. Removing the global access check returns 200 for the restricted cookie instead of 403.
		// A desk-scoped session may chat but must never acquire host-level settings access.
		expect((await fetch(`${baseUrl}/v1/console/settings`, { headers: { cookie } })).status).toBe(403);
		const endpoint = `${baseUrl}/v1/console`;
		const settings = async () => (await fetch(`${endpoint}/settings`)).json() as Promise<Record<string, any>>;
		const write = async (path: string, body: unknown, method = "PUT") =>
			fetch(endpoint + path, {
				method,
				headers: { origin, "content-type": "application/json" },
				body: JSON.stringify(body),
			});
		const initial = await settings();
		expect(initial).toHaveProperty("revision");
		expect(JSON.stringify(initial)).not.toContain("e2e-client-secret");
		const patch = {
			revision: initial.revision,
			changes: { tools: { web: { search: { provider: "duckduckgo", fallback: null } } } },
		};
		expect((await write("/settings", patch, "PATCH")).status).toBe(200);
		expect((await write("/settings", patch, "PATCH")).status).toBe(409);
		expect(
			(
				await write(
					"/settings",
					{ revision: (await settings()).revision, changes: { security: { enabled: false } } },
					"PATCH",
				)
			).status,
		).toBe(400);
		expect(harness.model.requests).toHaveLength(0);

		// 4. Raw Markdown serve works for allowed desk and rejects unauthorized desk
		const mdRes = await fetch(`${baseUrl}/v1/console/desks/${WEBAPI_DESK}/raw/cwd/README.md`, {
			headers: { cookie },
		});
		expect(mdRes.status).toBe(200);
		expect(mdRes.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
		expect(mdRes.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
		expect(await mdRes.text()).toContain("Hello Web Console.");

		const forbiddenDeskRes = await fetch(`${baseUrl}/v1/console/desks/${otherDesk}/raw/cwd/secret.md`, {
			headers: { cookie },
		});
		expect(forbiddenDeskRes.status).toBe(403);

		// 5. CSRF guard rejects cross-origin cookie writes; same-origin succeeds
		const csrfRes = await fetch(`${baseUrl}/v1/conversations`, {
			method: "POST",
			headers: { cookie, origin: "https://attacker.invalid", "content-type": "application/json" },
			body: JSON.stringify({}),
		});
		expect(csrfRes.status).toBe(403);

		const createConvRes = await fetch(`${baseUrl}/v1/conversations`, {
			method: "POST",
			headers: { cookie, origin, "content-type": "application/json" },
			body: JSON.stringify({}),
		});
		expect(createConvRes.status).toBe(200);
		const convId = ((await createConvRes.json()) as { id: string }).id;

		for (const [path, body] of [
			[`/v1/console/conversations/${convId}/runtime`, { setDefault: true }],
			["/v1/responses", { conversation: convId, input: "/thinking low --default" }],
		] as const)
			expect(
				(
					await fetch(baseUrl + path, {
						method: "POST",
						headers: { cookie, origin, "content-type": "application/json" },
						body: JSON.stringify(body),
					})
				).status,
			).toBe(403);
		const patchRes = await fetch(`${baseUrl}/v1/console/conversations/${convId}`, {
			method: "PATCH",
			headers: { cookie, origin, "content-type": "application/json" },
			body: JSON.stringify({ title: "工作台冒烟对话", pinned: true }),
		});
		expect(patchRes.status).toBe(200);
		const listConvsRes = await fetch(`${baseUrl}/v1/console/conversations`, { headers: { cookie } });
		const listed = (
			(await listConvsRes.json()) as { conversations: Array<{ id: string; title: string; pinned: boolean }> }
		).conversations;
		expect(listed.find((c) => c.id === convId)).toMatchObject({ title: "工作台冒烟对话", pinned: true });

		// 5b. Invalid desk names return 400 invalid_desk_name before scoped-key 403 checks
		const invalidDeskRes = await fetch(`${baseUrl}/v1/console/desks`, {
			method: "POST",
			headers: { cookie, origin, "content-type": "application/json" },
			body: JSON.stringify({ name: "../escape" }),
		});
		expect(invalidDeskRes.status).toBe(400);
		expect(((await invalidDeskRes.json()) as { error: { code: string } }).error.code).toBe("invalid_desk_name");

		// 5c. Context & runtime endpoints work immediately on a brand-new conversation before its first turn
		const freshCtxRes = await fetch(`${baseUrl}/v1/console/conversations/${convId}/context`, {
			headers: { cookie },
		});
		expect(freshCtxRes.status).toBe(200);
		const freshCtx = (await freshCtxRes.json()) as { toolCount: number; totalUnits: number };
		expect(freshCtx.toolCount).toBeGreaterThan(0);
		expect(freshCtx.totalUnits).toBeGreaterThan(0);

		const freshRuntimeRes = await fetch(`${baseUrl}/v1/console/conversations/${convId}/runtime`, {
			method: "POST",
			headers: { cookie, origin, "content-type": "application/json" },
			body: JSON.stringify({ thinking: "off" }),
		});
		expect(freshRuntimeRes.status).toBe(200);

		const freshCompactRes = await fetch(`${baseUrl}/v1/console/conversations/${convId}/compact`, {
			method: "POST",
			headers: { cookie, origin, "content-type": "application/json" },
			body: JSON.stringify({}),
		});
		expect(freshCompactRes.status).toBe(409);
		expect(((await freshCompactRes.json()) as { error: { code: string } }).error.code).toBe("nothing_to_compact");
		expect(harness.model.requests).toHaveLength(0);

		// 6. Cookie-authenticated WebSocket runs a streaming turn, mid-turn steer, and send_media delivery
		harness.model.script.route({
			name: "hello-media",
			when: (r) => r.isMainTurn && r.lastUserText.includes("SEND_SHOT"),
			respond: [reply.toolCall("send_media", { path: "shot.png" }), reply.text("截图已发送")],
		});
		harness.model.script.route({
			name: "steer-initial",
			when: (r) => r.isMainTurn && r.lastUserText.includes("SLOW_START") && !r.lastUserText.includes("PIVOT_NOW"),
			respond: [reply.toolCall("read", { path: "README.md" })],
		});
		harness.model.script.route({
			name: "steer-after",
			when: (r) => r.isMainTurn && r.lastUserText.includes("PIVOT_NOW"),
			respond: [reply.text("已按插话转向")],
		});

		// Cross-origin cookie WS must be rejected
		await expect(
			new Promise<void>((resolve, reject) => {
				const badWs = new WebSocket(`ws://127.0.0.1:${harness!.port}/v1/responses`, {
					headers: { cookie, origin: "https://attacker.invalid" },
				});
				badWs.once("open", () => {
					badWs.close();
					resolve();
				});
				badWs.once("error", reject);
			}),
		).rejects.toThrow(/403/);

		// Same-origin cookie WS succeeds
		const ws = new WebSocket(`ws://127.0.0.1:${harness.port}/v1/responses`, {
			headers: { cookie, origin },
		});
		const events: Array<Record<string, unknown>> = [];
		const waitForEvent = (predicate: (e: Record<string, unknown>) => boolean, timeoutMs = 15_000) =>
			new Promise<Record<string, unknown>>((resolve, reject) => {
				const existing = events.find(predicate);
				if (existing) {
					resolve(existing);
					return;
				}
				const timer = setTimeout(() => {
					ws.off("message", onMsg);
					reject(new Error(`Timed out waiting for WS event; seen: ${events.map((e) => e.type).join(",")}`));
				}, timeoutMs);
				const onMsg = () => {
					const found = events.find(predicate);
					if (found) {
						clearTimeout(timer);
						ws.off("message", onMsg);
						resolve(found);
					}
				};
				ws.on("message", onMsg);
			});

		await new Promise<void>((resolve, reject) => {
			ws.once("open", () => resolve());
			ws.once("error", reject);
		});
		ws.on("message", (raw) => {
			events.push(JSON.parse(raw.toString()) as Record<string, unknown>);
		});

		try {
			// 6a. Send message that invokes send_media -> verify attachment delivered and readable via /v1/console/media/:id
			ws.send(JSON.stringify({ type: "response.create", conversation: convId, input: "SEND_SHOT" }));
			const completed = await waitForEvent((e) => e.type === "response.completed");
			const respOutput = (completed.response as { output?: Array<Record<string, unknown>> })?.output ?? [];
			const attachmentItem = respOutput.find((item) => item.pipiclaw_attachment);
			expect(attachmentItem).toBeDefined();
			const att = attachmentItem!.pipiclaw_attachment as { id: string; url: string; fileName: string };
			expect(att.fileName).toBe("shot.png");

			const mediaRes = await fetch(`${baseUrl}${att.url}`, { headers: { cookie } });
			expect(mediaRes.status).toBe(200);
			expect(mediaRes.headers.get("content-type")).toBe("image/png");
			expect(mediaRes.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
			expect(Buffer.from(await mediaRes.arrayBuffer()).equals(pngBytes)).toBe(true);

			// 6b. Mid-turn steer over cookie WS using deterministic provider barrier
			events.length = 0;
			const gate = harness.model.script.hold({
				when: (r) => r.isMainTurn && r.lastUserText.includes("SLOW_START") && !r.lastUserText.includes("PIVOT_NOW"),
			});
			try {
				ws.send(JSON.stringify({ type: "response.create", conversation: convId, input: "SLOW_START" }));
				const created = await waitForEvent((e) => e.type === "response.in_progress");
				const firstRespId = (created.response as { id: string }).id;
				await gate.arrived;
				ws.send(
					JSON.stringify({
						type: "response.steer",
						previous_response_id: firstRespId,
						input: "PIVOT_NOW",
					}),
				);
				await waitForEvent((e) => e.type === "response.steer.accepted");
				gate.release();
				const steeredCompleted = await waitForEvent((e) => e.type === "response.completed");
				expect((steeredCompleted.response as { output_text?: string }).output_text).toContain("已按插话转向");
			} finally {
				gate.release();
			}
		} finally {
			ws.terminate();
		}
		await harness.waitForIdle();

		// 7. Instant revocation: removing key from state/webapi/keys.json immediately invalidates the cookie
		const keysPath = join(harness.stateDir, "keys.json");
		writeFileSync(keysPath, `${JSON.stringify({ version: 1, keys: [] }, null, 2)}\n`, { mode: 0o600 });
		const future = new Date(Date.now() + 2_000);
		utimesSync(keysPath, future, future);

		const afterRevoke = await fetch(`${baseUrl}/v1/console/desks`, { headers: { cookie } });
		expect(afterRevoke.status).toBe(401);
	});

	it("supports assistant fork and in-place user rewind with exact model context isolation", async () => {
		// Regression class: Web Console conversation fork/rewind must materialize durable branched sessions
		// and rewrite responses.jsonl atomically so subsequent model turns see only retained context.
		const key = generateWebApiKey();
		harness = await createWebApiHarness({
			config: { keys: [{ name: "operator", desks: [WEBAPI_DESK], sha256: hashWebApiKey(key) }] },
		});
		const baseUrl = `http://127.0.0.1:${harness.port}`;
		const headers = {
			authorization: `Bearer ${key}`,
			"content-type": "application/json",
		};

		for (const [marker, text] of [
			["TURN_ONE_FACT", "ACK_ONE"],
			["TURN_TWO_FACT", "ACK_TWO"],
			["AFTER_FORK_PROBE", "ACK_FORK"],
			["AFTER_REWIND_PROBE", "ACK_REWIND"],
			["AFTER_FULL_REWIND_PROBE", "ACK_FRESH"],
		] as const) {
			harness.model.script.route({
				name: marker,
				when: (r) => r.isMainTurn && r.lastUserText.includes(marker),
				respond: [reply.text(text)],
			});
		}

		const requestBodyFor = (marker: string): string => {
			const req = harness!.model.requests.find((r) => r.isMainTurn && r.lastUserText.includes(marker));
			expect(req, `missing provider request for ${marker}`).toBeDefined();
			return JSON.stringify(req!.messages);
		};

		const createConv = await fetch(`${baseUrl}/v1/conversations`, {
			method: "POST",
			headers,
			body: JSON.stringify({ metadata: { title: "原始会话" } }),
		});
		expect(createConv.status).toBe(200);
		const convId = ((await createConv.json()) as { id: string }).id;

		const runTurn = async (conversation: string, input: string): Promise<string> => {
			const res = await fetch(`${baseUrl}/v1/responses`, {
				method: "POST",
				headers,
				body: JSON.stringify({ conversation, input }),
			});
			expect(res.status).toBe(200);
			const data = (await res.json()) as { id: string; status: string };
			expect(data.status).toBe("completed");
			return data.id;
		};

		const resp1Id = await runTurn(convId, "TURN_ONE_FACT alpha-77");
		const resp2Id = await runTurn(convId, "TURN_TWO_FACT beta-88");

		// Verify timestamps and fork metadata on conversation items
		const itemsRes = await fetch(`${baseUrl}/v1/conversations/${convId}/items?order=asc`, { headers });
		expect(itemsRes.status).toBe(200);
		const items = ((await itemsRes.json()) as { data: Array<Record<string, unknown>> }).data;
		const turn1User = items.find((item) => item.role === "user" && item.pipiclaw_response_id === resp1Id);
		const turn1Assistant = items.find((item) => item.role === "assistant" && item.pipiclaw_response_id === resp1Id);
		expect(typeof turn1User?.pipiclaw_created_at).toBe("number");
		expect(typeof turn1Assistant?.pipiclaw_created_at).toBe("number");
		expect(turn1Assistant?.pipiclaw_can_fork).toBe(true);

		// 1. Fork at Turn 1 -> new conversation carries Turn 1 only and excludes Turn 2 from model context
		const forkRes = await fetch(`${baseUrl}/v1/console/conversations/${convId}/fork`, {
			method: "POST",
			headers,
			body: JSON.stringify({ responseId: resp1Id }),
		});
		expect(forkRes.status).toBe(200);
		const forked = (await forkRes.json()) as { id: string; title: string; responseCount: number };
		expect(forked.id).not.toBe(convId);
		expect(forked.title).toBe("原始会话 (分支)");
		expect(forked.responseCount).toBe(1);

		await runTurn(forked.id, "AFTER_FORK_PROBE");
		const afterForkCtx = requestBodyFor("AFTER_FORK_PROBE");
		expect(afterForkCtx).toContain("TURN_ONE_FACT alpha-77");
		expect(afterForkCtx).not.toContain("TURN_TWO_FACT beta-88");

		// 2. Rewind original conversation to before Turn 2 -> restores Turn 2 input text and drops Turn 2 from history & model context
		const rewind2Res = await fetch(`${baseUrl}/v1/console/conversations/${convId}/rewind`, {
			method: "POST",
			headers,
			body: JSON.stringify({ responseId: resp2Id }),
		});
		expect(rewind2Res.status).toBe(200);
		const rewind2 = (await rewind2Res.json()) as {
			keptResponseCount: number;
			removedResponseCount: number;
			restoredInputText: string;
		};
		expect(rewind2).toMatchObject({
			keptResponseCount: 1,
			removedResponseCount: 1,
			restoredInputText: "TURN_TWO_FACT beta-88",
		});

		const itemsAfterRewind2 = (
			(await (await fetch(`${baseUrl}/v1/conversations/${convId}/items?order=asc`, { headers })).json()) as {
				data: Array<Record<string, unknown>>;
			}
		).data;
		expect(itemsAfterRewind2.some((item) => item.pipiclaw_response_id === resp2Id)).toBe(false);
		expect(itemsAfterRewind2.some((item) => item.pipiclaw_response_id === resp1Id)).toBe(true);

		await runTurn(convId, "AFTER_REWIND_PROBE");
		const afterRewindCtx = requestBodyFor("AFTER_REWIND_PROBE");
		expect(afterRewindCtx).toContain("TURN_ONE_FACT alpha-77");
		expect(afterRewindCtx).not.toContain("TURN_TWO_FACT beta-88");

		// 3. Rewind to before Turn 1 -> empties conversation and starts from a clean model session
		const rewind1Res = await fetch(`${baseUrl}/v1/console/conversations/${convId}/rewind`, {
			method: "POST",
			headers,
			body: JSON.stringify({ responseId: resp1Id }),
		});
		expect(rewind1Res.status).toBe(200);
		const rewind1 = (await rewind1Res.json()) as {
			keptResponseCount: number;
			removedResponseCount: number;
			restoredInputText: string;
		};
		expect(rewind1).toMatchObject({
			keptResponseCount: 0,
			removedResponseCount: 2,
			restoredInputText: "TURN_ONE_FACT alpha-77",
		});

		await runTurn(convId, "AFTER_FULL_REWIND_PROBE");
		const afterFullRewindCtx = requestBodyFor("AFTER_FULL_REWIND_PROBE");
		expect(afterFullRewindCtx).not.toContain("TURN_ONE_FACT alpha-77");
		expect(afterFullRewindCtx).not.toContain("AFTER_REWIND_PROBE");
	});

	it("keeps native Web Console WS turns running on disconnect (detachOnClose), catches up reconnects, allows cross-connection steer, and cancels explicitly", async () => {
		// Regression class: Web Console turns stream natively over `/v1/console/responses` WS
		// `response.create` while online, detach without cancelling on sudden disconnect (lid close),
		// catch up reconnecting subscribers, allow cross-connection steering on detached turns,
		// and stop cleanly via explicit cancel.
		const key = generateWebApiKey();
		harness = await createWebApiHarness({
			config: { keys: [{ name: "operator", desks: [WEBAPI_DESK], sha256: hashWebApiKey(key) }] },
		});
		const baseUrl = `http://127.0.0.1:${harness.port}`;
		const headers = {
			authorization: `Bearer ${key}`,
			"content-type": "application/json",
		};

		const createConv = await fetch(`${baseUrl}/v1/conversations`, {
			method: "POST",
			headers,
			body: JSON.stringify({ metadata: { title: "断网续跑验证" } }),
		});
		expect(createConv.status).toBe(200);
		const convId = ((await createConv.json()) as { id: string }).id;

		const openConsoleWs = async (subscribe = true) => {
			const ws = new WebSocket(`ws://127.0.0.1:${harness!.port}/v1/console/responses`, {
				headers: { authorization: `Bearer ${key}` },
			});
			const events: Array<Record<string, unknown>> = [];
			await new Promise<void>((resolve, reject) => {
				ws.once("open", () => resolve());
				ws.once("error", reject);
			});
			ws.on("message", (raw) => {
				events.push(JSON.parse(raw.toString()) as Record<string, unknown>);
			});
			const waitFor = (predicate: (e: Record<string, unknown>) => boolean, timeoutMs = 8_000) =>
				new Promise<Record<string, unknown>>((resolve, reject) => {
					const existing = events.find(predicate);
					if (existing) return resolve(existing);
					const timer = setTimeout(() => {
						ws.off("message", onMsg);
						reject(new Error(`WS event timeout; saw: ${events.map((e) => e.type).join(",")}`));
					}, timeoutMs);
					const onMsg = (raw: WebSocket.RawData) => {
						const parsed = JSON.parse(raw.toString()) as Record<string, unknown>;
						if (predicate(parsed)) {
							clearTimeout(timer);
							ws.off("message", onMsg);
							resolve(parsed);
						}
					};
					ws.on("message", onMsg);
				});
			if (subscribe) {
				ws.send(JSON.stringify({ type: "conversation.subscribe", conversation: convId }));
				await waitFor((e) => e.type === "conversation.subscribed");
			}
			return { ws, events, waitFor };
		};

		// Scenario A: Start turn over native WS `response.create` -> disconnect WS mid-turn -> host finishes & persists.
		harness.model.script.route({
			name: "lid-close-turn",
			when: (r) => r.isMainTurn && r.lastUserText.includes("LID_CLOSE_RUN"),
			respond: [reply.text("HOST_FINISHED_WHILE_OFFLINE")],
		});
		const gate1 = harness.model.script.hold({
			when: (r) => r.isMainTurn && r.lastUserText.includes("LID_CLOSE_RUN"),
		});
		const client1 = await openConsoleWs(false);
		let wsResp1Id = "";
		try {
			client1.ws.send(
				JSON.stringify({
					type: "response.create",
					conversation: convId,
					input: "LID_CLOSE_RUN",
					stream_id: convId,
				}),
			);
			const started = await client1.waitFor((e) => e.type === "response.in_progress");
			wsResp1Id = (started.response as { id: string }).id;
			expect(started.stream_id).toBe(convId);
			await gate1.arrived;
			// Simulate laptop lid close / browser disconnect while model is running.
			client1.ws.terminate();
			await new Promise((r) => setTimeout(r, 80));
		} finally {
			gate1.release();
		}
		await harness.waitForIdle();

		const resp1After = (await (await fetch(`${baseUrl}/v1/responses/${wsResp1Id}`, { headers })).json()) as {
			status: string;
			output_text: string;
		};
		expect(resp1After.status).toBe("completed");
		expect(resp1After.output_text).toContain("HOST_FINISHED_WHILE_OFFLINE");

		// Scenario B: Detach WS1 mid-turn -> fresh WS2 reconnects, catches up, steers cross-connection & receives streamed deltas.
		harness.model.script.route({
			name: "bg-steer-start",
			when: (r) =>
				r.isMainTurn && r.lastUserText.includes("BG_STEER_START") && !r.lastUserText.includes("BG_STEER_PIVOT"),
			respond: [reply.toolCall("read", { path: "nonexistent-probe.txt" }), reply.text("FALLBACK_UNSTEERED")],
		});
		harness.model.script.route({
			name: "bg-steer-pivot",
			when: (r) => r.isMainTurn && r.lastUserText.includes("BG_STEER_PIVOT"),
			respond: [reply.text("CROSS_CONN_STEER_OK")],
		});
		const gate2 = harness.model.script.hold({
			when: (r) =>
				r.isMainTurn && r.lastUserText.includes("BG_STEER_START") && !r.lastUserText.includes("BG_STEER_PIVOT"),
		});
		let client2Origin: Awaited<ReturnType<typeof openConsoleWs>> | undefined;
		let client2Reconnected: Awaited<ReturnType<typeof openConsoleWs>> | undefined;
		try {
			client2Origin = await openConsoleWs(false);
			client2Origin.ws.send(
				JSON.stringify({
					type: "response.create",
					conversation: convId,
					input: "BG_STEER_START",
					stream_id: convId,
				}),
			);
			const created2 = await client2Origin.waitFor((e) => e.type === "response.in_progress");
			const resp2Id = (created2.response as { id: string }).id;
			await gate2.arrived;
			client2Origin.ws.terminate();

			// Fresh WS2 subscribes while detached turn is still running -> catches up & steers cross-connection.
			client2Reconnected = await openConsoleWs(true);
			await client2Reconnected.waitFor(
				(e) => e.type === "response.in_progress" && (e.response as { id?: string } | undefined)?.id === resp2Id,
			);
			client2Reconnected.ws.send(
				JSON.stringify({
					type: "response.steer",
					previous_response_id: resp2Id,
					input: "BG_STEER_PIVOT",
				}),
			);
			await client2Reconnected.waitFor((e) => e.type === "response.steer.accepted");
			gate2.release();
			const completed = await client2Reconnected.waitFor((e) => e.type === "response.completed");
			const successor = completed.response as { id: string; output_text?: string };
			expect(successor.output_text).toContain("CROSS_CONN_STEER_OK");

			const streamedToolAdded = client2Reconnected.events.find(
				(e) =>
					e.type === "response.output_item.added" &&
					(e.item as { type?: string } | undefined)?.type === "mcp_call",
			);
			expect(streamedToolAdded?.stream_id).toBe(convId);
			const streamedTextDeltas = client2Reconnected.events.filter((e) => e.type === "response.output_text.delta");
			expect(streamedTextDeltas.length).toBeGreaterThan(0);
			for (const deltaEvent of streamedTextDeltas) {
				expect(deltaEvent.stream_id).toBe(convId);
			}
		} finally {
			gate2.release();
			client2Origin?.ws.terminate();
			client2Reconnected?.ws.terminate();
		}
		await harness.waitForIdle();

		// Scenario C: Explicit cancel endpoint stops a detached Web Console WS turn cleanly.
		harness.model.script.route({
			name: "bg-cancel-turn",
			when: (r) => r.isMainTurn && r.lastUserText.includes("BG_CANCEL_ME"),
			respond: [reply.text("SHOULD_NOT_FINISH")],
		});
		const gate3 = harness.model.script.hold({
			when: (r) => r.isMainTurn && r.lastUserText.includes("BG_CANCEL_ME"),
		});
		let client3: Awaited<ReturnType<typeof openConsoleWs>> | undefined;
		try {
			client3 = await openConsoleWs(false);
			client3.ws.send(
				JSON.stringify({
					type: "response.create",
					conversation: convId,
					input: "BG_CANCEL_ME",
					stream_id: convId,
				}),
			);
			const created3 = await client3.waitFor((e) => e.type === "response.in_progress");
			const resp3Id = (created3.response as { id: string }).id;
			await gate3.arrived;
			client3.ws.terminate();

			const cancelRes = await fetch(`${baseUrl}/v1/console/conversations/${convId}/cancel`, {
				method: "POST",
				headers,
				body: JSON.stringify({}),
			});
			expect(cancelRes.status).toBe(200);
			const cancelData = (await cancelRes.json()) as { cancelledResponseIds: string[] };
			expect(cancelData.cancelledResponseIds).toContain(resp3Id);
			gate3.release();
			await harness.waitForIdle();

			const resp3After = (await (await fetch(`${baseUrl}/v1/responses/${resp3Id}`, { headers })).json()) as {
				status: string;
			};
			expect(resp3After.status).toBe("cancelled");
		} finally {
			gate3.release();
			client3?.ws.terminate();
		}
	});
});
