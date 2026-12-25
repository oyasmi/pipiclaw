import { createHmac } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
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

async function waitFor<T>(fn: () => T | undefined, timeoutMs = 5_000): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const value = fn();
		if (value !== undefined) return value;
		await new Promise((r) => setTimeout(r, 25));
	}
	throw new Error(`Condition not met within ${timeoutMs}ms`);
}

describe("E2E deterministic: inbound event triggers (spec 082)", () => {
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

	it("handles HMAC verification, local socket bypass, preAction 0-LLM filtering, dedupe, chat wake, and task spawn", async () => {
		// Regression class: inbound webhook trigger pipeline (auth isolation, raw-body HMAC, zero-LLM
		// preAction filtering, persistent dedupe, untrusted payload wrapping, task-template spawn).
		// Mutation check: disabling dedupe commit or skipping preAction filter causes provider request
		// counts or duplicate-wake assertions below to fail immediately.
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

		// Wait until watcher loads both triggers.
		await waitFor(() =>
			harness!.runtime.triggers.lookupAuth(WEBAPI_DESK, "ci-alert") &&
			harness!.runtime.triggers.lookupAuth(WEBAPI_DESK, "nightly-fix")
				? true
				: undefined,
		);

		const tcpBase = `http://127.0.0.1:${harness.port}`;

		// A. TCP HMAC failure (bad signature) -> 401, 0 provider requests.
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
		expect((await filteredRes.json()).status).toBe("filtered");
		expect(harness.model.requests.length).toBe(baseRequests);

		// C. Local Unix socket bypasses HMAC even on an `hmac-sha256` trigger and wakes the chat channel!
		harness.model.script.route({
			name: "ci-wake",
			when: (r) => r.isMainTurn && r.lastUserText.includes("CI_FAIL sha=deadbeef"),
			respond: [reply.text("Noted CI failure deadbeef")],
		});
		const wakeGate = harness.model.script.hold({
			when: (r) => r.isMainTurn && r.lastUserText.includes("CI_FAIL sha=deadbeef"),
		});
		const failPayload = JSON.stringify({ conclusion: "failure", sha: "deadbeef" });
		const socketRes = await postUnixSocket(harness.socketPath, `/v1/triggers/${WEBAPI_DESK}/ci-alert`, failPayload, {
			"x-github-delivery": "gh-fail-1",
		});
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

		// D. Duplicate delivery with same `x-github-delivery` -> 200 duplicate, 0 additional provider requests!
		const reqCountAfterWake = harness.model.requests.length;
		const dupRes = await fetch(`${tcpBase}/v1/triggers/${WEBAPI_DESK}/ci-alert`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"x-hub-signature-256": hmacHeader(secret, failPayload),
				"x-github-delivery": "gh-fail-1",
			},
			body: failPayload,
		});
		expect(dupRes.status).toBe(200);
		expect((await dupRes.json()).status).toBe("duplicate");
		expect(harness.model.requests.length).toBe(reqCountAfterWake);

		// E. Task-template trigger via TCP Bearer spawns a real task document in `desk/tasks/`.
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
	});
});
