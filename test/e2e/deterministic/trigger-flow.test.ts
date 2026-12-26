import { createHmac } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createWebApiHarness, reply, WEBAPI_DESK, type WebApiHarness } from "../../support/webapi-harness.js";

function postUnixSocket(
	socketPath: string,
	path: string,
	body: string,
	headers: Record<string, string> = {},
): Promise<{ status: number; body: string }> {
	return new Promise((resolve, reject) => {
		const req = http.request(
			{
				socketPath,
				path,
				method: "POST",
				headers: {
					"content-type": "application/json",
					"content-length": Buffer.byteLength(body, "utf-8"),
					...headers,
				},
			},
			(res) => {
				const chunks: Buffer[] = [];
				res.on("data", (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
				res.on("end", () =>
					resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf-8") }),
				);
			},
		);
		req.on("error", reject);
		req.end(body);
	});
}

function hmacHeader(secret: string, body: string): string {
	return `sha256=${createHmac("sha256", secret).update(Buffer.from(body, "utf-8")).digest("hex")}`;
}

function parseSseFrames(raw: string): Array<{ event: string; data: Record<string, unknown> }> {
	const frames: Array<{ event: string; data: Record<string, unknown> }> = [];
	for (const block of raw.split("\n\n")) {
		const trimmed = block.trim();
		if (!trimmed || trimmed.startsWith(":")) continue;
		let event = "";
		let dataLine = "";
		for (const line of trimmed.split("\n")) {
			if (line.startsWith("event:")) event = line.slice("event:".length).trim();
			else if (line.startsWith("data:")) dataLine += line.slice("data:".length).trim();
		}
		if (event && dataLine) frames.push({ event, data: JSON.parse(dataLine) as Record<string, unknown> });
	}
	return frames;
}

describe("E2E deterministic: inbound event triggers", () => {
	let harness: WebApiHarness | undefined;
	const savedEnv = new Map<string, string | undefined>();

	function setEnv(name: string, value: string): void {
		if (!savedEnv.has(name)) savedEnv.set(name, process.env[name]);
		process.env[name] = value;
	}

	afterEach(async () => {
		await harness?.shutdown();
		harness = undefined;
		for (const [k, v] of savedEnv) {
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
		}
		savedEnv.clear();
	});

	it("handles zero-delay creation/deletion, HMAC auth, local socket bypass, preAction 0-LLM filtering, dedupe, awaited SSE streaming, mid-turn injection, /status, and task spawn", async () => {
		// Regression class: inbound webhook trigger pipeline + reactive orchestration integration
		// (100ms debounce 404 race on newly written/deleted triggers, raw-body HMAC, zero-LLM
		// preAction filtering, persistent dedupe, awaited SSE streaming + [SILENT] zero-noise,
		// busy-turn WakeInjector mid-turn steering, read-only /status visibility, task spawn).
		// Mutation check: dropping `presentation: "awaited"` in `src/events/trigger.ts` causes the
		// SSE `mcp_call` streaming assertion below to fail immediately; bypassing `resolveTrigger`
		// fails the zero-delay immediate POST / immediate 404-after-delete checks.
		const secret = "e2e-trigger-hmac-secret";
		setEnv("PIPICLAW_E2E_TRIG_SECRET", secret);

		harness = await createWebApiHarness({ services: true, eventsWatcher: true });
		const deskDir = join(harness.workspaceDir, `desk-${WEBAPI_DESK}`);
		const eventsDir = join(deskDir, "events");
		mkdirSync(eventsDir, { recursive: true });

		// Establish a bound conversation on `WEBAPI_DESK` (TCP key defaults to `WEBAPI_DESK`).
		harness.model.script.route({
			name: "init",
			when: (r) => r.isMainTurn && r.lastUserText.includes("bind"),
			respond: [reply.text("bound")],
		});
		const conv = await harness.tcp.conversations.create();
		await harness.tcp.responses.create({ conversation: conv.id, input: "bind" });
		const channelId = `webapi:${conv.id}`;
		const baseRequests = harness.model.requests.length;

		// 1. Chat wake trigger with HMAC-SHA256 + preAction filter (only fires when conclusion === "failure").
		writeFileSync(
			join(eventsDir, "ci-alert.json"),
			`${JSON.stringify(
				{
					type: "trigger",
					channelId,
					text: "Analyze CI failure payload",
					trigger: {
						auth: "hmac-sha256",
						secretEnv: "PIPICLAW_E2E_TRIG_SECRET",
						dedupeHeader: "x-github-delivery",
						dedupeWindowSec: 300,
					},
					preAction: {
						type: "bash",
						command:
							'node -e \'const d=JSON.parse(require("fs").readFileSync(process.env.PIPICLAW_TRIGGER_PAYLOAD_FILE,"utf8")); if(d.conclusion!=="failure") process.exit(1); console.log("CI_FAIL sha="+d.sha);\'',
						timeout: 5000,
					},
				},
				null,
				2,
			)}\n`,
		);

		// 2. Task-template trigger (webapi auth).
		writeFileSync(
			join(eventsDir, "nightly-fix.json"),
			`${JSON.stringify(
				{
					type: "trigger",
					channelId,
					task: {
						title: "Handle webhook task",
						goal: "Investigate webhook payload",
						dod: "- [ ] investigated",
					},
					trigger: { auth: "webapi", dedupeField: "jobId" },
				},
				null,
				2,
			)}\n`,
		);

		const tcpBase = `http://127.0.0.1:${harness.port}`;

		// A. Zero-delay TCP HMAC failure (bad signature) immediately after file write -> 401 (not 404!), 0 provider requests.
		const filteredPayload = JSON.stringify({ conclusion: "success", sha: "ok111" });
		const badSig = await fetch(`${tcpBase}/v1/triggers/${WEBAPI_DESK}/ci-alert`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"x-hub-signature-256": hmacHeader("wrong-secret", filteredPayload),
				"x-github-delivery": "gh-1",
			},
			body: filteredPayload,
		});
		expect(badSig.status).toBe(401);
		expect(harness.model.requests.length).toBe(baseRequests);

		// B. TCP valid HMAC, but preAction filters out conclusion="success" -> 202 filtered, 0 provider requests!
		const filteredRes = await fetch(`${tcpBase}/v1/triggers/${WEBAPI_DESK}/ci-alert`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"x-hub-signature-256": hmacHeader(secret, filteredPayload),
				"x-github-delivery": "gh-filtered",
			},
			body: filteredPayload,
		});
		expect(filteredRes.status).toBe(202);
		expect(((await filteredRes.json()) as { status: string }).status).toBe("filtered");
		expect(harness.model.requests.length).toBe(baseRequests);

		// C. Read-only /status reports active channel triggers with 0 provider requests.
		const statusRes = await harness.tcp.responses.create({ conversation: conv.id, input: "/status" });
		expect(harness.model.requests.length).toBe(baseRequests);
		expect(statusRes.output_text).toContain("ci-alert");
		expect(statusRes.output_text).toContain("/events list");

		// D. Subscribe to conversation SSE and verify awaited streaming (tool call + answer) + [SILENT] zero-noise.
		const sseAbort = new AbortController();
		const sseRes = await fetch(`${tcpBase}/v1/conversations/${conv.id}/events`, {
			headers: { authorization: `Bearer ${harness.key}` },
			signal: sseAbort.signal,
		});
		expect(sseRes.status).toBe(200);
		const sseReader = sseRes.body!.getReader();
		const sseDecoder = new TextDecoder();
		let sseBuffer = "";
		const readSseUntil = async (predicate: (frames: ReturnType<typeof parseSseFrames>) => boolean) => {
			const deadline = Date.now() + 5_000;
			while (Date.now() < deadline) {
				const parsed = parseSseFrames(sseBuffer);
				if (predicate(parsed)) return parsed;
				const next = await Promise.race([
					sseReader.read(),
					new Promise<never>((_, reject) => setTimeout(() => reject(new Error("SSE timeout")), 3_000)),
				]);
				if (next.done) break;
				sseBuffer += sseDecoder.decode(next.value, { stream: true });
			}
			return parseSseFrames(sseBuffer);
		};

		try {
			// Local Unix socket bypasses HMAC even on an `hmac-sha256` trigger and wakes the chat channel
			// with `presentation: "awaited"`, streaming live tool activity (`mcp_call`) over SSE.
			harness.model.script.route({
				name: "ci-wake-tool",
				when: (r) => r.isMainTurn && r.lastUserText.includes("CI_FAIL sha=deadbeef"),
				respond: [
					reply.toolCall("bash", { command: "echo INSPECTED_DEADBEEF" }),
					reply.text("Noted CI failure deadbeef"),
				],
			});
			const wakeGate = harness.model.script.hold({
				when: (r) => r.isMainTurn && r.lastUserText.includes("CI_FAIL sha=deadbeef"),
			});
			const failPayload = JSON.stringify({ conclusion: "failure", sha: "deadbeef" });
			const socketRes = await postUnixSocket(
				harness.socketPath,
				`/v1/triggers/${WEBAPI_DESK}/ci-alert`,
				failPayload,
				{
					"x-github-delivery": "gh-fail-1",
				},
			);
			expect(socketRes.status).toBe(202);
			expect(JSON.parse(socketRes.body).status).toBe("accepted");

			const wakeReq = await wakeGate.arrived;
			expect(wakeReq.lastUserText).toContain('<trigger_payload untrusted="true"');
			expect(wakeReq.lastUserText).toContain("CI_FAIL sha=deadbeef");
			const pathMatch = /path="([^"]+)"/.exec(wakeReq.lastUserText);
			expect(pathMatch?.[1] && existsSync(pathMatch[1])).toBe(true);
			expect(readFileSync(pathMatch![1]!, "utf-8")).toContain("deadbeef");
			wakeGate.release();
			await harness.waitForIdle();

			const streamedFrames = await readSseUntil((frames) => frames.some((f) => f.event === "response.completed"));
			expect(
				streamedFrames.some(
					(f) =>
						f.event === "response.output_item.added" && (f.data.item as { type?: string })?.type === "mcp_call",
				),
				"awaited trigger wake must stream tool activity over SSE",
			).toBe(true);
			const completedBeforeSilent = streamedFrames.filter((f) => f.event === "response.completed").length;

			// [SILENT] trigger wake without substantive tool activity must produce zero SSE responses.
			harness.model.script.route({
				name: "ci-wake-silent",
				when: (r) => r.isMainTurn && r.lastUserText.includes("CI_FAIL sha=silent00"),
				respond: [reply.text("[SILENT]")],
			});
			const silentGate = harness.model.script.hold({
				when: (r) => r.isMainTurn && r.lastUserText.includes("CI_FAIL sha=silent00"),
			});
			const silentRes = await postUnixSocket(
				harness.socketPath,
				`/v1/triggers/${WEBAPI_DESK}/ci-alert`,
				JSON.stringify({ conclusion: "failure", sha: "silent00" }),
				{ "x-github-delivery": "gh-silent-1" },
			);
			expect(silentRes.status).toBe(202);
			await silentGate.arrived;
			silentGate.release();
			await harness.waitForIdle();
			expect(parseSseFrames(sseBuffer).filter((f) => f.event === "response.completed").length).toBe(
				completedBeforeSilent,
			);
		} finally {
			sseAbort.abort();
			sseReader.cancel().catch(() => undefined);
		}

		// E. Duplicate delivery with same `x-github-delivery` -> 200 duplicate, 0 additional provider requests!
		const reqCountAfterWake = harness.model.requests.length;
		const dupRes = await fetch(`${tcpBase}/v1/triggers/${WEBAPI_DESK}/ci-alert`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"x-hub-signature-256": hmacHeader(secret, JSON.stringify({ conclusion: "failure", sha: "deadbeef" })),
				"x-github-delivery": "gh-fail-1",
			},
			body: JSON.stringify({ conclusion: "failure", sha: "deadbeef" }),
		});
		expect(dupRes.status).toBe(200);
		expect(((await dupRes.json()) as { status: string }).status).toBe("duplicate");
		expect(harness.model.requests.length).toBe(reqCountAfterWake);

		// F. Busy chat turn + inbound trigger -> mid-turn WakeInjector delivers into the SAME running turn.
		harness.model.script.route({
			name: "busy-turn-step1",
			when: (r) => r.isMainTurn && r.lastUserText.includes("BUSY_WITH_TRIGGER"),
			respond: [reply.toolCall("bash", { command: "echo BUSY_STEP_ONE" })],
		});
		harness.model.script.route({
			name: "busy-turn-after-trigger",
			when: (r) => r.isMainTurn && r.lastUserText.includes("CI_FAIL sha=midturn99"),
			respond: [reply.text("Merged busy step and mid-turn trigger midturn99")],
		});
		const busyGate = harness.model.script.hold({
			when: (r) => r.isMainTurn && r.lastUserText.includes("BUSY_WITH_TRIGGER"),
		});
		const dispatchDir = join(harness.homeDir, "state", "dispatch");
		const busyPromise = harness.tcp.responses.create({ conversation: conv.id, input: "BUSY_WITH_TRIGGER" });
		await busyGate.arrived;
		try {
			const midTurnRes = await postUnixSocket(
				harness.socketPath,
				`/v1/triggers/${WEBAPI_DESK}/ci-alert`,
				JSON.stringify({ conclusion: "failure", sha: "midturn99" }),
				{ "x-github-delivery": "gh-midturn-1" },
			);
			expect(midTurnRes.status).toBe(202);
			await vi.waitFor(
				() => {
					const files = readdirSync(dispatchDir).filter((f) => f.endsWith(".json"));
					const claimed = files.some((file) => {
						const raw = readFileSync(join(dispatchDir, file), "utf-8");
						return raw.includes("CI_FAIL sha=midturn99") && raw.includes('"status":"running"');
					});
					expect(claimed).toBe(true);
				},
				{ timeout: 5_000 },
			);
		} finally {
			busyGate.release();
		}
		await busyPromise;
		await harness.waitForIdle();
		const mergedReq = harness.model.requests.find(
			(r) =>
				r.isMainTurn &&
				JSON.stringify(r.messages).includes("BUSY_STEP_ONE") &&
				JSON.stringify(r.messages).includes("CI_FAIL sha=midturn99"),
		);
		expect(mergedReq, "inbound trigger arriving during a busy turn must inject into the active turn").toBeDefined();
		expect(readdirSync(dispatchDir).filter((f) => f.endsWith(".json"))).toEqual([]);

		// G. Task-template trigger via TCP Bearer spawns a real task document in `desk/tasks/`.
		harness.model.script.route({
			name: "task-step",
			when: () => true,
			respond: [reply.text("working")],
			repeat: true,
		});
		const taskRes = await fetch(`${tcpBase}/v1/triggers/${WEBAPI_DESK}/nightly-fix`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				authorization: `Bearer ${harness.key}`,
			},
			body: JSON.stringify({ jobId: "job-77", branch: "main" }),
		});
		expect(taskRes.status).toBe(202);
		const taskBody = (await taskRes.json()) as { status: string; outcome: string; task_id?: string };
		expect(taskBody.status).toBe("accepted");
		expect(taskBody.outcome).toBe("spawned");
		expect(taskBody.task_id).toContain("nightly-fix-");
		const taskFiles = readdirSync(join(deskDir, "tasks")).filter((f) => f.endsWith(".md"));
		expect(taskFiles.some((f) => f.startsWith("nightly-fix-"))).toBe(true);

		// H. Immediate deletion removes the trigger on the very next HTTP request (zero 100ms stale window).
		rmSync(join(eventsDir, "ci-alert.json"));
		const afterDeleteRes = await postUnixSocket(
			harness.socketPath,
			`/v1/triggers/${WEBAPI_DESK}/ci-alert`,
			JSON.stringify({ conclusion: "failure", sha: "afterdel" }),
			{ "x-github-delivery": "gh-afterdel-1" },
		);
		expect(afterDeleteRes.status).toBe(404);
	});
});
