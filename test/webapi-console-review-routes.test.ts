import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { hashWebApiKey } from "../src/channel/config.js";
import { createConsoleReviewRunsAndJobs } from "../src/runtime/console-review-runs.js";
import type { RunRecord } from "../src/subagents/run-record.js";
import { createEmptyUsageTotals } from "../src/usage/totals.js";
import { ConsoleEventsHub } from "../src/webapi/console/events-hub.js";
import { ConversationReadStateStore } from "../src/webapi/console/read-state.js";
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

			// 6. Global MCP reload is forbidden for desk-scoped keys
			const reloadMcpRes = await app.inject({
				method: "POST",
				url: "/v1/console/mcp/reload",
				headers: authHeaders,
			});
			expect(reloadMcpRes.statusCode).toBe(403);
			expect(reloadMcpRes.json().error.code).toBe("settings_forbidden");

			// 7. Desk params are normalized and validated consistently
			const upperRuns = await app.inject({
				method: "GET",
				url: "/v1/console/desks/ALPHA/runs",
				headers: authHeaders,
			});
			expect(upperRuns.statusCode).toBe(200);
			expect(upperRuns.json().desk).toBe("alpha");

			const badDeskRuns = await app.inject({
				method: "GET",
				url: "/v1/console/desks/BAD!DESK/runs",
				headers: authHeaders,
			});
			expect(badDeskRuns.statusCode).toBe(400);
			expect(badDeskRuns.json().error.code).toBe("invalid_desk_name");
		} finally {
			await app.close();
			await store.close();
		}
	});

	it("omits placeholder channel on task message without conversationId, supports atomic adopt on frozen tasks, and preserves held_frozen/held_paused outcomes", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pipiclaw-wa-task-msg-"));
		temps.push(dir);
		const store = await WebApiStore.open(dir);
		const service = new WebApiService({ store });
		const rawKey = "pk_test_task_msg_key_0123456789abcdef";

		const callOrder: string[] = [];
		let frozen = true;
		let paused = false;
		const reviewPort = makeStubReviewPort({
			adoptTask: vi.fn(async (_desk, _id, _channelId) => {
				callOrder.push("adopt");
				frozen = false;
				return { kind: "ok" as const };
			}),
			messageTask: vi.fn(async (_desk, _id, _input) => {
				callOrder.push("message");
				if (paused) return { kind: "held_paused" as const };
				if (frozen) return { kind: "held_frozen" as const };
				return { kind: "woke" as const };
			}),
		});

		const boundDesks = new Map<string, string>();
		const bindChannelDesk = vi.fn(async (channelId: string, desk: string) => {
			boundDesks.set(channelId, desk);
			return { kind: "bound" as const };
		});
		const app = await WebApiServer.build("tcp", {
			config: {
				socket: false,
				tcp: { host: "127.0.0.1", port: 8787, loopback: true },
				keys: [{ name: "operator", sha256: hashWebApiKey(rawKey), desks: ["alpha", "beta"] }],
			},
			service,
			reviewPort,
			consolePort: {
				resolveChannelDesk: (channelId: string) => {
					const d = boundDesks.get(channelId);
					return d ? { desk: d, deskDir: dir, cwd: dir } : undefined;
				},
				bindChannelDesk,
			} as never,
			socketPath: join(dir, "api.sock"),
			audit: () => undefined,
		});

		const authHeaders = {
			authorization: `Bearer ${rawKey}`,
			host: "127.0.0.1:8787",
			"content-type": "application/json",
		};

		try {
			const convAlpha = await store.createConversation("operator", null);
			const convBeta = await store.createConversation("operator", null);
			boundDesks.set(`webapi:${convBeta.id}`, "beta");

			// 1. Omitting conversationId records no fake "webapi:console" channel and reports held_frozen honestly
			const noConvRes = await app.inject({
				method: "POST",
				url: "/v1/console/desks/alpha/tasks/t1/message",
				headers: authHeaders,
				payload: { text: "先记录这条留言" },
			});
			expect(noConvRes.statusCode).toBe(200);
			expect(noConvRes.json()).toEqual({ taskId: "t1", outcome: "held_frozen" });
			expect(reviewPort.messageTask).toHaveBeenLastCalledWith("alpha", "t1", {
				from: "operator",
				text: "先记录这条留言",
			});

			// 2. adopt=true requires conversationId
			const adoptMissingConv = await app.inject({
				method: "POST",
				url: "/v1/console/desks/alpha/tasks/t1/message",
				headers: authHeaders,
				payload: { text: "reply", adopt: true },
			});
			expect(adoptMissingConv.statusCode).toBe(400);
			expect(adoptMissingConv.json().error.code).toBe("missing_required_parameter");

			// 3. adopt=true rejects conversation bound to a different desk without mutating task
			callOrder.length = 0;
			const mismatchRes = await app.inject({
				method: "POST",
				url: "/v1/console/desks/alpha/tasks/t1/message",
				headers: authHeaders,
				payload: { text: "reply", conversationId: convBeta.id, adopt: true },
			});
			expect(mismatchRes.statusCode).toBe(409);
			expect(mismatchRes.json().error.code).toBe("conversation_desk_mismatch");
			expect(callOrder).toEqual([]);

			// 4. adopt=true with unbound conversation binds to desk, adopts first, then messages -> woke
			const adoptRes = await app.inject({
				method: "POST",
				url: "/v1/console/desks/alpha/tasks/t1/message",
				headers: authHeaders,
				payload: { text: "继续执行", conversationId: convAlpha.id, adopt: true },
			});
			expect(adoptRes.statusCode).toBe(200);
			expect(adoptRes.json()).toEqual({
				taskId: "t1",
				outcome: "woke",
				adopted: true,
				conversationId: convAlpha.id,
				channelId: `webapi:${convAlpha.id}`,
			});
			expect(bindChannelDesk).toHaveBeenCalledWith(`webapi:${convAlpha.id}`, "alpha", ["alpha", "beta"]);
			expect(callOrder).toEqual(["adopt", "message"]);
			expect(reviewPort.messageTask).toHaveBeenLastCalledWith("alpha", "t1", {
				from: "operator",
				channel: `webapi:${convAlpha.id}`,
				text: "继续执行",
			});

			// 5. Paused task returns held_paused honestly
			paused = true;
			const pausedRes = await app.inject({
				method: "POST",
				url: "/v1/console/desks/alpha/tasks/t1/message",
				headers: authHeaders,
				payload: { text: "恢复后再看", conversationId: convAlpha.id },
			});
			expect(pausedRes.statusCode).toBe(200);
			expect(pausedRes.json()).toEqual({ taskId: "t1", outcome: "held_paused" });
		} finally {
			await app.close();
			await store.close();
		}
	});

	it("enforces usage desk existence and omits global usage for desk-scoped keys", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pipiclaw-wa-usage-"));
		temps.push(dir);
		const store = await WebApiStore.open(dir);
		const service = new WebApiService({ store });
		const rawKey = "pk_test_usage_key_0123456789abcdef";
		const getUsage = vi.fn(async ({ desk, includeGlobal }: { desk?: string; includeGlobal?: boolean }) => ({
			mode: "default" as const,
			desk,
			windows: [
				{
					title: "今天",
					since: "2026-12-26T00:00:00.000Z",
					until: "2026-12-26T12:00:00.000Z",
					desk: {
						totalCost: 0,
						totalTokens: 0,
						entryCount: 0,
						byKind: {},
						byModel: {},
						byChannel: {},
						byTask: {},
						unknownUsageCount: 0,
						unknownCostCount: 0,
					},
					...(includeGlobal
						? {
								global: {
									totalCost: 1,
									totalTokens: 100,
									entryCount: 1,
									byKind: {},
									byModel: {},
									byChannel: {},
									byTask: {},
									unknownUsageCount: 0,
									unknownCostCount: 0,
								},
							}
						: {}),
				},
			],
		}));
		const app = await WebApiServer.build("tcp", {
			config: {
				socket: false,
				tcp: { host: "127.0.0.1", port: 8787, loopback: true },
				keys: [{ name: "scoped", sha256: hashWebApiKey(rawKey), desks: ["alpha"] }],
			},
			service,
			consolePort: {
				getUsage,
				resolveDeskPaths: (desk: string) =>
					desk === "alpha" ? { deskDir: dir, cwd: dir, workspaceDir: dir, appHomeDir: dir } : undefined,
			} as never,
			socketPath: join(dir, "api.sock"),
			audit: () => undefined,
		});
		const authHeaders = { authorization: `Bearer ${rawKey}`, host: "127.0.0.1:8787" };
		try {
			const missing = await app.inject({
				method: "GET",
				url: "/v1/console/usage?desk=unknown",
				headers: authHeaders,
			});
			expect(missing.statusCode).toBe(403);

			const localMissing = await app.inject({
				method: "GET",
				url: "/v1/console/usage?desk=unknown",
				headers: { host: "127.0.0.1:8787" },
			});
			expect(localMissing.statusCode).toBe(404);

			const scopedOk = await app.inject({
				method: "GET",
				url: "/v1/console/usage",
				headers: authHeaders,
			});
			expect(scopedOk.statusCode).toBe(200);
			expect(getUsage).toHaveBeenLastCalledWith(expect.objectContaining({ desk: "alpha", includeGlobal: false }));
			expect(scopedOk.json().windows[0].global).toBeUndefined();
		} finally {
			await app.close();
			await store.close();
		}
	});

	it("isolates conversation.updated events by owner and strips owner before wire delivery", async () => {
		const hub = new ConsoleEventsHub(0);
		const aliceEvents: Array<Record<string, unknown>> = [];
		const bobEvents: Array<Record<string, unknown>> = [];
		const localEvents: Array<Record<string, unknown>> = [];

		hub.subscribe({
			principal: { name: "alice", local: false, desks: ["alpha"] },
			onEvent: (e) => aliceEvents.push(e as unknown as Record<string, unknown>),
		});
		hub.subscribe({
			principal: { name: "bob", local: false, desks: ["alpha"] },
			onEvent: (e) => bobEvents.push(e as unknown as Record<string, unknown>),
		});
		hub.subscribe({
			principal: { name: "local", local: true },
			onEvent: (e) => localEvents.push(e as unknown as Record<string, unknown>),
		});

		hub.publish({
			type: "conversation.updated",
			conversationId: "conv_123",
			desk: "alpha",
			owner: "alice",
			reason: "metadata",
		});

		expect(aliceEvents).toHaveLength(1);
		expect(localEvents).toHaveLength(1);
		expect(bobEvents).toHaveLength(0);
		expect("owner" in aliceEvents[0]!).toBe(false);
		expect("owner" in localEvents[0]!).toBe(false);
		hub.closeAll();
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

	it("suppresses no-op PATCH / read SSE events and notifies previous desk on DELETE", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pipiclaw-wa-sse-noop-"));
		temps.push(dir);
		const store = await WebApiStore.open(dir);
		const readState = await ConversationReadStateStore.open(dir);
		const eventsHub = new ConsoleEventsHub(0);
		const received: Array<Record<string, unknown>> = [];
		eventsHub.subscribe({
			principal: { name: "local", local: true },
			onEvent: (e) => received.push(e as unknown as Record<string, unknown>),
		});

		let currentDesk: string | undefined = "alpha";
		const service = new WebApiService({
			store,
			resolveConversationDesk: () => currentDesk,
			onConversationEvent: (conversationId, reason, desk, owner) => {
				if (reason === "deleted" && desk) {
					eventsHub.publish({ type: "desk.updated", desk, reason: "binding" });
				}
				eventsHub.publish({
					type: "conversation.updated",
					conversationId,
					...(desk ? { desk } : {}),
					...(owner ? { owner } : {}),
					reason,
				});
			},
		});
		service.setIngress({
			closeChannel: async () => {
				currentDesk = undefined;
				return "closed";
			},
		} as never);

		const app = await WebApiServer.build("tcp", {
			config: {
				socket: false,
				tcp: { host: "127.0.0.1", port: 8787, loopback: true },
				keys: [],
			},
			service,
			readState,
			eventsHub,
			consolePort: {
				resolveChannelDesk: () => (currentDesk ? { desk: currentDesk, deskDir: dir, cwd: dir } : undefined),
			} as never,
			socketPath: join(dir, "api.sock"),
			audit: () => undefined,
		});

		try {
			const created = await store.createConversation("local", { title: "Alpha" });
			const patchSame = await app.inject({
				method: "PATCH",
				url: `/v1/console/conversations/${created.id}`,
				headers: { host: "127.0.0.1:8787", "content-type": "application/json" },
				payload: { title: "Alpha" },
			});
			expect(patchSame.statusCode).toBe(200);
			expect(received).toHaveLength(0);

			const patchReal = await app.inject({
				method: "PATCH",
				url: `/v1/console/conversations/${created.id}`,
				headers: { host: "127.0.0.1:8787", "content-type": "application/json" },
				payload: { title: "Beta" },
			});
			expect(patchReal.statusCode).toBe(200);
			expect(received).toHaveLength(1);
			expect(received[0]).toMatchObject({ type: "conversation.updated", reason: "metadata" });

			received.length = 0;
			const readFirst = await app.inject({
				method: "POST",
				url: `/v1/console/conversations/${created.id}/read`,
				headers: { host: "127.0.0.1:8787", "content-type": "application/json" },
				payload: { action: "read" },
			});
			expect(readFirst.statusCode).toBe(200);
			expect(received).toHaveLength(1);
			const readSecond = await app.inject({
				method: "POST",
				url: `/v1/console/conversations/${created.id}/read`,
				headers: { host: "127.0.0.1:8787", "content-type": "application/json" },
				payload: { action: "read" },
			});
			expect(readSecond.statusCode).toBe(200);
			expect(received).toHaveLength(1);

			received.length = 0;
			await service.deleteConversation({ name: "local", local: true }, created.id);
			expect(received).toEqual([
				expect.objectContaining({ type: "desk.updated", desk: "alpha", reason: "binding" }),
				expect.objectContaining({
					type: "conversation.updated",
					conversationId: created.id,
					desk: "alpha",
					reason: "deleted",
				}),
			]);
		} finally {
			eventsHub.closeAll();
			await app.close();
			await store.close();
		}
	});

	it("projects run prompt, system prompt, output, stderr, usage, redacted argv, recent activity, and internal session fallback", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pipiclaw-run-detail-"));
		temps.push(dir);
		const deskDir = join(dir, "desk-default");
		const extArtifactDir = join(deskDir, "subagent-artifacts", "run_ext001");
		const intArtifactDir = join(deskDir, "subagent-artifacts", "run_int001");
		mkdirSync(extArtifactDir, { recursive: true });
		mkdirSync(intArtifactDir, { recursive: true });

		writeFileSync(join(extArtifactDir, "prompt.txt"), "Review auth flow carefully.\n", "utf8");
		writeFileSync(join(extArtifactDir, "system-prompt.txt"), "You are a strict reviewer.\n", "utf8");
		writeFileSync(join(extArtifactDir, "output.md"), "## Findings\n\nAll checks passed.\n", "utf8");
		writeFileSync(join(extArtifactDir, "stderr.log"), "warn: transient retry\n", "utf8");
		writeFileSync(
			join(extArtifactDir, "events.jsonl"),
			`${JSON.stringify({ type: "tool_use", name: "run_command", input: { CommandLine: "npm test" } })}\n`,
			"utf8",
		);

		// Legacy internal run without prompt.txt: falls back to reading user prompt from session.jsonl
		const sm = SessionManager.open(join(intArtifactDir, "session.jsonl"), intArtifactDir, dir);
		sm.appendMessage({
			role: "user",
			content: [{ type: "text", text: "Summarize recent commits" }],
			timestamp: Date.now(),
		});

		const extRecord: RunRecord = {
			runId: "run_ext001",
			channelId: "webapi:conv_1",
			runtime: "external",
			harness: "antigravity-cli",
			agent: "agy-high",
			label: "Review auth flow",
			source: "predefined",
			tools: [],
			model: "gemini-4-carbon",
			purpose: "work",
			taskId: "task_1",
			workingDirectory: dir,
			artifactDir: extArtifactDir,
			status: "failed",
			startedAt: 1_700_000_000_000,
			finishedAt: 1_700_000_030_000,
			durationMs: 30_000,
			failureKind: "timeout",
			failureReason: "wall time exceeded",
			usage: {
				...createEmptyUsageTotals(),
				input: 12000,
				output: 3400,
				cacheRead: 8000,
				total: 15400,
			},
			usageKnown: true,
			costKnown: false,
			argv: ["agy", "--api-key=secret_abc", "--token", "secret_xyz", "--model", "gemini-4-carbon"],
			maxWallTimeSec: 1800,
			cliVersion: "agy 1.5.9",
			parserVersion: 2,
			mutates: "read",
		};
		const intRecord: RunRecord = {
			runId: "run_int001",
			channelId: "webapi:conv_1",
			runtime: "internal",
			agent: "researcher",
			label: "Summarize recent commits",
			source: "predefined",
			tools: ["read", "grep"],
			model: "anthropic/claude-sonnet",
			purpose: "work",
			workingDirectory: dir,
			artifactDir: intArtifactDir,
			status: "completed",
			startedAt: 1_700_000_010_000,
			finishedAt: 1_700_000_020_000,
			durationMs: 10_000,
			usage: { ...createEmptyUsageTotals(), input: 500, output: 200, total: 700 },
			usageKnown: true,
			costKnown: true,
			resumable: true,
		};

		const records = new Map<string, RunRecord>([
			[extRecord.runId, extRecord],
			[intRecord.runId, intRecord],
		]);
		const projection = createConsoleReviewRunsAndJobs({
			runs: {
				get: () =>
					({
						list: () => Array.from(records.values()),
						get: (id: string) => records.get(id),
						isExternalStalled: () => false,
						isExternalCpuActive: () => false,
					}) as never,
			} as never,
			jobs: { get: () => ({ list: async () => [] }) as never } as never,
			resolveDesk: () => ({ desk: "default", deskDir, cwd: dir }),
			rawDeskUrlForPath: (_desk, base, abs) =>
				abs.startsWith(base) ? `/v1/console/desks/default/raw/desk/${abs.slice(base.length + 1)}` : undefined,
		});

		const extDetail = await projection.methods.getRunDetail("default", "run_ext001");
		expect(extDetail).toBeDefined();
		expect(extDetail?.prompt?.text).toContain("Review auth flow carefully.");
		expect(extDetail?.systemPrompt?.text).toContain("strict reviewer");
		expect(extDetail?.output?.text).toContain("All checks passed.");
		expect(extDetail?.stderr?.text).toContain("transient retry");
		expect(extDetail?.usage).toEqual({ input: 12000, output: 3400, cacheRead: 8000, cacheWrite: 0, total: 15400 });
		expect(extDetail?.run.totalTokens).toBe(15400);
		expect(extDetail?.argv).toEqual(["agy", "--api-key=***", "--token", "***", "--model", "gemini-4-carbon"]);
		expect(extDetail?.failureGuidance).toBeTruthy();
		expect(extDetail?.maxWallTimeSec).toBe(1800);
		expect(extDetail?.artifacts.map((a) => a.name)).toContain("prompt.txt");

		const intDetail = await projection.methods.getRunDetail("default", "run_int001");
		expect(intDetail?.prompt?.text).toBe("Summarize recent commits");
		expect(intDetail?.prompt?.rawUrl).toContain("session.jsonl");
	});
});
