import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { hashWebApiKey } from "../src/channel/config.js";
import { ConsoleEventsHub } from "../src/webapi/console/events-hub.js";
import type { WebConsoleReviewPort } from "../src/webapi/console/review-port.js";
import { WebApiServer } from "../src/webapi/server.js";
import { WebApiService } from "../src/webapi/service.js";
import { WebApiStore } from "../src/webapi/store.js";

function makeStubReviewPort(overrides: Partial<WebConsoleReviewPort> = {}): WebConsoleReviewPort {
	return {
		listTasks: vi.fn(async (desk) => ({ desk, active: [], archived: [], archivedTotal: 0, archivedHasMore: false })),
		getTaskDetail: vi.fn(async () => undefined),
		getTaskLog: vi.fn(async () => undefined),
		getTaskDiff: vi.fn(async () => undefined),
		messageTask: vi.fn(async () => ({ kind: "woke" as const })),
		pauseTask: vi.fn(async () => ({ kind: "ok" as const })),
		resumeTask: vi.fn(async () => ({ kind: "ok" as const })),
		adoptTask: vi.fn(async () => ({ kind: "ok" as const })),
		cancelTask: vi.fn(async () => ({ kind: "cancelled" as const, cancelled: [] })),
		listRuns: vi.fn(async () => []),
		getRunDetail: vi.fn(async () => undefined),
		readRunOutput: vi.fn(async () => undefined),
		steerRun: vi.fn(async () => ({ kind: "accepted" as const, runId: "run_abc123" })),
		cancelRun: vi.fn(async () => ({ kind: "ok" as const, status: "cancelled" as const })),
		listJobs: vi.fn(async () => []),
		readJobOutput: vi.fn(async () => undefined),
		cancelJob: vi.fn(async () => ({ kind: "ok" as const, status: "cancelled" as const })),
		listMemory: vi.fn(async (desk) => ({
			desk,
			overview: {
				total: 0,
				byType: { user: 0, feedback: 0, project: 0, reference: 0 },
				probationaryCount: 0,
				staleCount: 0,
				malformedCount: 0,
				indexUnits: 0,
				indexMaxUnits: 1400,
				indexOverBudget: false,
			},
			entries: [],
		})),
		getMemoryEntry: vi.fn(async () => undefined),
		forgetMemoryEntry: vi.fn(async () => ({ kind: "deleted" as const })),
		listJournal: vi.fn(async (desk) => ({ desk, dates: [] })),
		getJournalDay: vi.fn(async () => undefined),
		listEvents: vi.fn(async (desk) => ({
			desk,
			events: [
				{
					name: "gh-hook",
					type: "trigger" as const,
					valid: true,
					hasRecentError: false,
					channelBound: true,
					hasPreAction: false,
					trigger: {
						endpointPath: `/v1/triggers/${desk}/gh-hook`,
						auth: "hmac-sha256" as const,
						secretEnv: "PIPICLAW_TEST_WEBHOOK_SECRET",
						secretConfigured: true,
						signatureHeader: "x-hub-signature-256",
						dedupeWindowSec: 300,
						cooldownSec: 0,
						curlSnippet: "curl -X POST ... $PIPICLAW_TEST_WEBHOOK_SECRET",
					},
				},
			],
		})),
		getEventHistory: vi.fn(async (desk) => ({ desk, records: [] })),
		deleteEvent: vi.fn(async (_desk, name) => ({ kind: "deleted" as const, name })),
		listSkills: vi.fn(async () => ({ skills: [], diagnostics: [] })),
		getSkillDetail: vi.fn(async () => undefined),
		getMcpStatus: vi.fn(() => ({ servers: [], refreshedAt: new Date().toISOString() })),
		reloadMcp: vi.fn(async () => ({ servers: [], refreshedAt: new Date().toISOString() })),
		...overrides,
	};
}

describe("Web Console review routes validation, isolation & debounced SSE", () => {
	const temps: string[] = [];

	afterEach(() => {
		for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	it("enforces allowedDesks isolation, validates resume grants/diff params/event names, and keeps trigger secrets redacted", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pipiclaw-wa-review-"));
		temps.push(dir);
		const store = await WebApiStore.open(dir);
		const service = new WebApiService({ store });
		const rawKey = "pk_test_review_key_0123456789abcdef";
		const reviewPort = makeStubReviewPort();
		const app = await WebApiServer.build("tcp", {
			config: {
				socket: false,
				tcp: { host: "127.0.0.1", port: 8787, loopback: true },
				keys: [{ name: "scoped", sha256: hashWebApiKey(rawKey), desks: ["alpha"] }],
			},
			service,
			reviewPort,
			socketPath: join(dir, "api.sock"),
			audit: () => undefined,
		});

		const authHeaders = { authorization: `Bearer ${rawKey}`, host: "127.0.0.1:8787" };

		try {
			// 1. allowedDesks isolation across every review domain
			for (const path of [
				"/v1/console/desks/beta/tasks",
				"/v1/console/desks/beta/runs",
				"/v1/console/desks/beta/jobs",
				"/v1/console/desks/beta/memory",
				"/v1/console/desks/beta/journal",
				"/v1/console/desks/beta/events",
			]) {
				const res = await app.inject({ method: "GET", url: path, headers: authHeaders });
				expect(res.statusCode).toBe(403);
			}

			// Allowed desk succeeds
			const okTasks = await app.inject({
				method: "GET",
				url: "/v1/console/desks/alpha/tasks",
				headers: authHeaders,
			});
			expect(okTasks.statusCode).toBe(200);

			// 2. Resume budget grant boundary checks reject 0, negative, float steps, and huge numbers
			for (const badBody of [
				{ addSteps: 0 },
				{ addSteps: -3 },
				{ addSteps: 1.5 },
				{ addUsd: 0 },
				{ addUsd: -1 },
				{ addUsd: 9999 },
			]) {
				const res = await app.inject({
					method: "POST",
					url: "/v1/console/desks/alpha/tasks/t1/resume",
					headers: { ...authHeaders, "content-type": "application/json" },
					payload: badBody,
				});
				expect(res.statusCode).toBe(400);
			}
			const goodResume = await app.inject({
				method: "POST",
				url: "/v1/console/desks/alpha/tasks/t1/resume",
				headers: { ...authHeaders, "content-type": "application/json" },
				payload: { addSteps: 10, addUsd: 2.5 },
			});
			expect(goodResume.statusCode).toBe(200);
			expect(reviewPort.resumeTask).toHaveBeenCalledWith("alpha", "t1", { steps: 10, usd: 2.5 });

			// 3. Diff rejects invalid rev & path traversal file
			const badRev = await app.inject({
				method: "GET",
				url: "/v1/console/desks/alpha/tasks/t1/diff?rev=HEAD~1",
				headers: authHeaders,
			});
			expect(badRev.statusCode).toBe(400);

			const badFile = await app.inject({
				method: "GET",
				url: "/v1/console/desks/alpha/tasks/t1/diff?file=../secret.txt",
				headers: authHeaders,
			});
			expect(badFile.statusCode).toBe(400);

			// 4. Event delete & memory delete reject traversal names
			const badEventDel = await app.inject({
				method: "DELETE",
				url: "/v1/console/desks/alpha/events/..%2Fescape",
				headers: authHeaders,
			});
			expect(badEventDel.statusCode).toBe(400);

			const badMemDel = await app.inject({
				method: "DELETE",
				url: "/v1/console/desks/alpha/memory/..%2Fescape",
				headers: authHeaders,
			});
			expect(badMemDel.statusCode).toBe(400);

			// 5. Trigger listing exposes env var name, never secret plaintext
			const eventsRes = await app.inject({
				method: "GET",
				url: "/v1/console/desks/alpha/events",
				headers: authHeaders,
			});
			expect(eventsRes.statusCode).toBe(200);
			const eventsBody = eventsRes.json() as { events: Array<{ trigger?: { secretEnv?: string } }> };
			expect(eventsBody.events[0]?.trigger?.secretEnv).toBe("PIPICLAW_TEST_WEBHOOK_SECRET");
		} finally {
			await app.close();
			await store.close();
		}
	});

	it("coalesces burst task.updated events in ConsoleEventsHub and filters by Principal.desks", async () => {
		const hub = new ConsoleEventsHub(30);
		const alphaEvents: unknown[] = [];
		const betaEvents: unknown[] = [];

		hub.subscribe({
			principal: { name: "a", local: false, desks: ["alpha"] },
			onEvent: (e) => alphaEvents.push(e),
		});
		hub.subscribe({
			principal: { name: "b", local: false, desks: ["beta"] },
			onEvent: (e) => betaEvents.push(e),
		});

		hub.publish({ type: "task.updated", desk: "alpha", taskId: "t1", reason: "step_started" });
		hub.publish({ type: "task.updated", desk: "alpha", taskId: "t1", reason: "step_ended" });
		hub.publish({ type: "task.updated", desk: "alpha", taskId: "t1", state: "waiting", reason: "woke" });

		await new Promise((resolve) => setTimeout(resolve, 80));
		expect(alphaEvents).toHaveLength(1);
		expect(alphaEvents[0]).toMatchObject({ taskId: "t1", reason: "woke" });
		expect(betaEvents).toHaveLength(0);
		hub.closeAll();
	});
});
