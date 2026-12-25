import { utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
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

		// 1. Static SPA shell is served without auth
		const shellRes = await fetch(`${baseUrl}/`);
		expect(shellRes.status).toBe(200);
		expect(await shellRes.text()).toContain('id="root"');

		// 1b. Direct local loopback skips key auth as `local` (sees all desks), while proxied callers still get 401
		const directSession = await fetch(`${baseUrl}/v1/console/auth/session`);
		expect(directSession.status).toBe(200);
		expect(await directSession.json()).toMatchObject({
			authenticated: true,
			principal: { name: "local", desks: null, local: true },
		});
		const directDesks = await fetch(`${baseUrl}/v1/console/desks`);
		expect(directDesks.status).toBe(200);
		expect((await directDesks.json()).desks.map((d: { name: string }) => d.name)).toContain(otherDesk);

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
		expect((await desksRes.json()).desks.map((d: { name: string }) => d.name)).toEqual([WEBAPI_DESK]);
		expect(cmdsRes.status).toBe(200);
		expect(modelsRes.status).toBe(200);
		expect(usageRes.status).toBe(200);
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
		const convId = (await createConvRes.json()).id as string;

		const patchRes = await fetch(`${baseUrl}/v1/console/conversations/${convId}`, {
			method: "PATCH",
			headers: { cookie, origin, "content-type": "application/json" },
			body: JSON.stringify({ title: "工作台冒烟对话", pinned: true }),
		});
		expect(patchRes.status).toBe(200);
		const listConvsRes = await fetch(`${baseUrl}/v1/console/conversations`, { headers: { cookie } });
		const listed = (await listConvsRes.json()).conversations as Array<{ id: string; title: string; pinned: boolean }>;
		expect(listed.find((c) => c.id === convId)).toMatchObject({ title: "工作台冒烟对话", pinned: true });

		// 5b. Invalid desk names return 400 invalid_desk_name before scoped-key 403 checks
		const invalidDeskRes = await fetch(`${baseUrl}/v1/console/desks`, {
			method: "POST",
			headers: { cookie, origin, "content-type": "application/json" },
			body: JSON.stringify({ name: "../escape" }),
		});
		expect(invalidDeskRes.status).toBe(400);
		expect((await invalidDeskRes.json()).error.code).toBe("invalid_desk_name");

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
		expect((await freshCompactRes.json()).error.code).toBe("nothing_to_compact");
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
});
