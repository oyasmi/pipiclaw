import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { CompactionSummary } from "../../../src/agent/session/compaction-summary.js";
import { getDeskMemoryQueue } from "../../../src/memory/desk-memory-queue.js";
import { renderMemoryBootstrap } from "../../../src/memory/render.js";
import { contractOpenTag, contractSha } from "../../../src/tasks/brief.js";
import { renderTaskDocument } from "../../../src/tasks/contract.js";
import { appendTaskLog, readTaskLog } from "../../../src/tasks/loop-log.js";
import { taskSessionPath } from "../../../src/tasks/session-path.js";
import { crash, startDaemon } from "../../support/daemon-process.js";
import { startMockProvider } from "../../support/mock-provider/server.js";
import { bindChannelOnDisk, createDeterministicHarness, reply } from "../../support/runtime-harness.js";
import { cleanupE2ETestHome, createDeterministicHome } from "../../support/setup.js";

function seed(conversationDir: string, deskDir: string, homeDir: string): void {
	const manager = SessionManager.open(join(conversationDir, "context.jsonl"), conversationDir, deskDir);
	const usage = {
		input: 160000,
		output: 10,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 160010,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
	manager.appendMessage({ role: "user", content: "PRESERVED_GOAL keep the deployment restriction", timestamp: 1 });
	manager.appendMessage({
		role: "assistant",
		content: [
			{ type: "text", text: "confirmed" },
			{ type: "toolCall", id: "historic-read", name: "read", arguments: { path: "critical-config.ts" } },
		],
		timestamp: 2,
		api: "openai-completions",
		provider: "e2e-mock",
		model: "mock-main",
		stopReason: "stop",
		usage,
	});
	manager.appendMessage({
		role: "toolResult",
		toolCallId: "historic-read",
		toolName: "read",
		content: [{ type: "text", text: "historic contents" }],
		isError: false,
		timestamp: 2,
	});
	manager.appendMessage({ role: "user", content: "RECENT_WORK continue", timestamp: 3 });
	manager.appendMessage({
		role: "assistant",
		content: [{ type: "text", text: "x".repeat(90000) }],
		timestamp: 4,
		api: "openai-completions",
		provider: "e2e-mock",
		model: "mock-main",
		stopReason: "stop",
		usage,
	});
	const modelsPath = join(homeDir, "models.json");
	const models = JSON.parse(readFileSync(modelsPath, "utf8"));
	models.providers["e2e-mock"].models[0].reasoning = true;
	models.providers["e2e-mock"].compat.supportsReasoningEffort = true;
	writeFileSync(modelsPath, JSON.stringify(models));
}

const summaryRequest = (request: { systemPrompt: string }) =>
	request.systemPrompt.includes("context summarization assistant");
const reflectRequest = (request: { systemPrompt: string }) => request.systemPrompt.includes("memory reflection worker");

describe("E2E deterministic: compaction", () => {
	it("prepares without blocking tools, adopts a completed checkpoint with its tail, and discards the next candidate on /new", async () => {
		// New cross-module failure: a detached session.compact() aborts the live tool loop or overwrites its newer tail.
		// The same lifecycle then exercises /new while a second candidate is held; no old generation may commit later.
		// Mutation checked 2026-10-22: disable adopt(); this case fails on the persisted compaction count.
		// Mutation checked 2026-10-23: remove early shutdown cancellation; the source-signal assertion fails.
		let firstReady!: () => void;
		let secondFinished!: () => void;
		let thirdFinished!: () => void;
		let shutdownCancelled = false;
		const ready = new Promise<void>((resolve) => {
			firstReady = resolve;
		});
		const finished = new Promise<void>((resolve) => {
			secondFinished = resolve;
		});
		const stopped = new Promise<void>((resolve) => {
			thirdFinished = resolve;
		});
		const original = CompactionSummary.prototype.generate;
		let generation = 0;
		const observe = vi.spyOn(CompactionSummary.prototype, "generate").mockImplementation(async function (
			this: CompactionSummary,
			...args
		) {
			const current = ++generation;
			try {
				const result = await original.apply(this, args);
				if (current === 1) firstReady();
				return result;
			} finally {
				if (current === 2) secondFinished();
				if (current === 3) {
					shutdownCancelled = args[1].signal.aborted;
					thirdFinished();
				}
			}
		});
		const harness = await createDeterministicHarness({
			seed: (paths) => {
				const manager = SessionManager.open(
					join(paths.conversationDir, "context.jsonl"),
					paths.conversationDir,
					paths.deskDir,
				);
				manager.appendMessage({ role: "user", content: `PREFIX_TO_REPLACE ${"中".repeat(40000)}`, timestamp: 0 });
				seed(paths.conversationDir, paths.deskDir, paths.homeDir);
				writeFileSync(join(paths.deskDir, "critical-config.ts"), "TAIL_FILE_RESULT");
			},
		});
		harness.model.script.route({
			name: "checkpoint",
			when: summaryRequest,
			respond: [reply.text("WORKING_CHECKPOINT")],
			repeat: true,
		});
		harness.model.script.route({
			name: "foreground",
			when: (request) => request.isMainTurn,
			respond: [
				reply.toolCall("read", { path: "critical-config.ts" }, "tail-read"),
				reply.toolCall("read", { path: "critical-config.ts" }, "tail-read-next"),
				reply.text("TAIL_COMPLETE"),
			],
			repeat: true,
		});
		const summary = harness.model.script.hold({ when: summaryRequest });
		const next = harness.model.script.hold({
			when: (request) => request.isMainTurn && JSON.stringify(request.raw).includes("tail-read"),
		});
		let later: ReturnType<typeof harness.model.script.hold> | undefined;
		let shutdownSummary: ReturnType<typeof harness.model.script.hold> | undefined;
		let shutdownMemory: ReturnType<typeof harness.model.script.hold> | undefined;
		let closing: Promise<void> | undefined;
		try {
			const running = harness.sendUserMessage("BACKGROUND_START");
			await summary.arrived;
			const inFlight = await next.arrived;
			expect(JSON.stringify(inFlight.raw)).toContain("TAIL_FILE_RESULT");
			summary.release();
			await ready;
			next.release();
			await running;
			// The next request in the same tool loop must already use the adopted projection.
			expect(JSON.stringify(harness.lastMainTurnRequest()!.raw)).toContain("WORKING_CHECKPOINT");
			expect(JSON.stringify(harness.lastMainTurnRequest()!.raw)).not.toContain("PREFIX_TO_REPLACE");
			const oldPath = join(harness.conversationDir, "context.jsonl");
			const entries = () =>
				readFileSync(oldPath, "utf8")
					.trim()
					.split("\n")
					.map((line) => JSON.parse(line));
			expect(entries().filter((entry) => entry.type === "compaction")).toHaveLength(1);
			await harness.sendUserMessage("AFTER_ADOPTION");
			const request = JSON.stringify(harness.lastMainTurnRequest()!.raw);
			expect(request).toContain("WORKING_CHECKPOINT");
			expect(request).toContain("tail-read");
			expect(request).toContain("BACKGROUND_START");
			expect(request).not.toContain("PREFIX_TO_REPLACE");
			later = harness.model.script.hold({ when: summaryRequest });
			harness.model.script.prependRoute({
				name: "grow",
				when: (request) => request.isMainTurn && request.lastUserText.includes("GROW_AGAIN"),
				repeat: true,
				respond: [
					{
						...reply.text("文".repeat(60000)),
						usage: { prompt_tokens: 130000, completion_tokens: 1, total_tokens: 130001 },
					},
				],
			});
			await harness.sendUserMessage("GROW_AGAIN");
			await later.arrived;
			await harness.sendUserMessage("/new");
			await finished;
			await harness.sendUserMessage("NEW_GENERATION");
			const fresh = JSON.stringify(harness.lastMainTurnRequest()!.raw);
			expect(fresh).not.toContain("WORKING_CHECKPOINT");
			expect(fresh).not.toContain("BACKGROUND_START");
			later.release();
			expect(entries().filter((entry) => entry.type === "compaction")).toHaveLength(1);
			// Accurate token chunking splits the initial seeded history into 2 parts, plus the 1 held candidate.
			expect(harness.model.requests.filter(summaryRequest)).toHaveLength(3);
			shutdownSummary = harness.model.script.hold({ when: summaryRequest });
			await harness.sendUserMessage("GROW_AGAIN");
			await harness.sendUserMessage("GROW_AGAIN");
			await shutdownSummary.arrived;
			shutdownMemory = harness.model.script.hold({ when: reflectRequest });
			closing = harness.shutdown();
			await shutdownMemory.arrived;
			// Cancellation must settle before a blocked memory flush can finish, so exit cannot wait on the summary deadline.
			await stopped;
			expect(shutdownCancelled).toBe(true);
			shutdownMemory.release();
			shutdownSummary.release();
			await closing;
		} finally {
			summary.release();
			next.release();
			later?.release();
			shutdownSummary?.release();
			shutdownMemory?.release();
			observe.mockRestore();
			await (closing ?? harness.shutdown());
		}
	});

	it("compacts once with its own budget while a blocked memory worker leaves the channel usable", async () => {
		// Catches double /compact and synchronous reflect. Mutation (2026-10-22): remove the slash-command guard in turn-pipeline; custom instructions are lost and this case fails.
		// Pi 1.4 mutation checked 2026-10-31: without our explicit maxTokens, the request cap is 8192 and the budget assertion fails.
		const harness = await createDeterministicHarness({
			seed: (paths) => seed(paths.conversationDir, paths.deskDir, paths.homeDir),
		});
		harness.model.script.route({
			name: "compact",
			when: summaryRequest,
			respond: [reply.text("## Goal\nPRESERVED_GOAL")],
			repeat: true,
		});
		harness.model.script.route({
			name: "next",
			when: (request) => request.isMainTurn,
			respond: [reply.text(`continued${"y".repeat(90000)}`)],
			repeat: true,
		});
		const memory = harness.model.script.hold({ when: reflectRequest });
		try {
			await harness.sendUserMessage("/compact 保留部署限制");
			await memory.arrived;
			const summaries = harness.model.requests.filter(summaryRequest);
			expect(summaries).toHaveLength(1);
			expect(summaries[0]!.raw.max_completion_tokens ?? summaries[0]!.raw.max_tokens).toBeLessThanOrEqual(12288);
			expect(summaries[0]!.raw.reasoning_effort).not.toBe("medium");
			expect(summaries[0]!.lastUserText).toContain("保留部署限制");
			const entries = readFileSync(join(harness.conversationDir, "context.jsonl"), "utf8")
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line));
			expect(entries.filter((entry) => entry.type === "compaction")).toHaveLength(1);
			expect(
				readdirSync(join(harness.deskDir, ".memory-work", "dm-1")).filter((file) => file.endsWith(".json")),
			).toHaveLength(1);
			// The reflect request remains held: no cancellation or ordinary completion can hide a blocking hook.
			await harness.sendUserMessage("AFTER_COMPACTION");
			expect(harness.lastMainTurnRequest()?.matchedRoute).toBe("next");
			await harness.sendUserMessage("/compact");
			const twice = readFileSync(join(harness.conversationDir, "context.jsonl"), "utf8")
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line));
			expect(twice.filter((entry) => entry.type === "compaction")).toHaveLength(2);
			const latest = twice.filter((entry) => entry.type === "compaction").at(-1);
			expect(latest.details.readFiles).toContain("critical-config.ts");
			expect(harness.model.requests.filter(summaryRequest)).toHaveLength(2);
		} finally {
			memory.release();
			await getDeskMemoryQueue().run({ desk: harness.desk, deskDir: harness.deskDir }, async () => {});
			await harness.shutdown();
		}
	});

	it("restores the task contract and desk memory on the request that adopts a checkpoint before sending", async () => {
		// A delta assembled against the previous projection can lose its only Goal/DoD and memory before the provider sees it.
		// Mutation checked 2026-11-18: separately skip contract restoration and memory refresh; each loses its marker in this request.
		const taskId = "compacting-task";
		const goal = "KEEP_DEPLOYMENT_RESTRICTION";
		const body = `# Task\n\n## Goal\n${goal}\n\n## DoD\n- [ ] Deliver`;
		const tag = contractOpenTag(taskId, contractSha(body));
		const harness = await createDeterministicHarness({
			seed: ({ deskDir, homeDir }) => {
				writeFileSync(join(homeDir, "workspace", "MEMORY.md"), "FRESH_WORKSPACE_FACT");
				const sessionFile = taskSessionPath(deskDir, taskId);
				mkdirSync(dirname(sessionFile), { recursive: true });
				const session = SessionManager.open(sessionFile, dirname(sessionFile), deskDir);
				const assistant = (text: string, timestamp: number) =>
					session.appendMessage({
						role: "assistant",
						content: [{ type: "text", text }],
						timestamp,
						api: "openai-completions",
						provider: "e2e-mock",
						model: "mock-main",
						stopReason: "stop",
						usage: {
							input: 190000,
							output: 1,
							cacheRead: 0,
							cacheWrite: 0,
							totalTokens: 190001,
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
						},
					});
				session.appendMessage({
					role: "user",
					content: `${renderMemoryBootstrap({ workspaceMemory: "OLD_WORKSPACE_FACT" })}\n${tag}\n${body}\n</task_contract>`,
					timestamp: 1,
				});
				assistant(`OLD_HISTORY ${"旧".repeat(55000)}`, 2);
				session.appendMessage({ role: "user", content: "Recent work", timestamp: 3 });
				assistant("近".repeat(23000), 4);
			},
		});
		const lane = harness.runtime.taskLane;
		const taskRequest = (r: { lastUserText: string }) => r.lastUserText.includes(`[TASK_STEP:${taskId} #1]`);
		const hold = harness.model.script.hold({ when: taskRequest });
		try {
			writeFileSync(
				join(harness.deskDir, "tasks", `${taskId}.md`),
				renderTaskDocument({ state: "queued", channel: harness.channelId }, body),
			);
			await appendTaskLog(harness.deskDir, taskId, {
				kind: "message",
				from: "user",
				channel: harness.channelId,
				text: "PENDING_INPUT",
			});
			harness.model.script.route({
				name: "checkpoint",
				when: summaryRequest,
				respond: [reply.text("CHECKPOINT")],
				repeat: true,
			});
			harness.model.script.route({
				name: "task",
				when: taskRequest,
				respond: [reply.toolCall("task_wait", { until: "+1h" }), reply.text("waiting")],
			});
			await lane.runOnce();
			const request = await hold.arrived;
			const log = await readTaskLog(harness.deskDir, taskId);
			expect(log.find((record) => record.kind === "step")).toMatchObject({ brief: "delta" });
			expect(request.lastUserText).toContain(`${tag}\n${body}\n</task_contract>`);
			expect(request.lastUserText).toContain("FRESH_WORKSPACE_FACT");
			expect(request.lastUserText).toContain("PENDING_INPUT");
			expect(JSON.stringify(request.raw)).not.toContain("OLD_HISTORY");
			hold.release();
			await lane.drained();
			expect((await readTaskLog(harness.deskDir, taskId)).some(({ kind }) => kind === "input_ack")).toBe(true);
		} finally {
			hold.release();
			await harness.shutdown();
		}
	});

	it("recovers pending boundary memory after SIGKILL with idle maintenance disabled", async () => {
		// Catches lost detached reflect closures: only the real compaction producer may create the recovered work.
		// Mutation (2026-10-22): restore scheduler enabled-only gating; pending work remains and this case fails.
		// Mutation 2026-10-31: remove runtime /new snapshot persistence; the cold reset creates no work.
		const model = await startMockProvider();
		const home = createDeterministicHome({ mockBaseUrl: model.baseUrl });
		const channelId = "dingtalk:dm:e2e_user";
		const conversation = await bindChannelOnDisk(home.workspaceDir, channelId);
		seed(conversation.conversationDir, conversation.deskDir, home.homeDir);
		const configPath = join(home.homeDir, "config.jsonc");
		const cfg = JSON.parse(readFileSync(configPath, "utf8"));
		cfg.memoryMaintenance = { enabled: false };
		writeFileSync(configPath, JSON.stringify(cfg));
		model.script.route({
			name: "compact",
			when: summaryRequest,
			respond: [reply.text("## Goal\nPRESERVED_GOAL")],
			repeat: true,
		});
		const memory = model.script.hold({ when: reflectRequest });
		let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined;
		try {
			daemon = await startDaemon(home.homeDir);
			await daemon.call("turn", { channelId, text: "/compact" });
			await memory.arrived;
			const dir = join(conversation.deskDir, ".memory-work", conversation.conversation);
			expect(readdirSync(dir).filter((file) => file.endsWith(".json"))).toHaveLength(1);
			await crash(daemon.child);
			memory.release();
			daemon = await startDaemon(home.homeDir);
			// The actual runtime scheduler loads disk-backed work, without resurrecting the old callbacks.
			await daemon.call("maintenance");
			expect(readdirSync(dir).filter((file) => file.endsWith(".json"))).toHaveLength(0);
			expect(model.requests.filter(reflectRequest).length).toBeGreaterThanOrEqual(2);
			const state = JSON.parse(readFileSync(join(home.homeDir, "state/memory/e2e/dm-1.json"), "utf8"));
			expect(state.lastReflectedEntryId).toBeTruthy();
			// This restarted daemon has no live runner. /new must preserve its old branch too,
			// and a second crash must leave work recoverable with no old closures in memory.
			const cold = SessionManager.open(
				join(conversation.conversationDir, "context.jsonl"),
				conversation.conversationDir,
				conversation.deskDir,
			);
			cold.appendMessage({ role: "user", content: "COLD_NEW_UNREFLECTED_FACT", timestamp: 5 });
			cold.appendMessage({
				role: "assistant",
				content: [{ type: "text", text: "confirmed" }],
				timestamp: 6,
				api: "openai-completions",
				provider: "e2e-mock",
				model: "mock-main",
				stopReason: "stop",
				usage: {
					input: 1,
					output: 1,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 2,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
			});
			const beforeReset = model.requests.filter(reflectRequest).length;
			await daemon.call("send", { channelId, text: "/new" });
			expect(model.requests.filter(reflectRequest)).toHaveLength(beforeReset);
			expect(readdirSync(dir).filter((file) => file.endsWith(".json"))).toHaveLength(1);
			await crash(daemon.child);
			daemon = await startDaemon(home.homeDir);
			for (let batch = 0; batch < 8 && readdirSync(dir).some((file) => file.endsWith(".json")); batch++) {
				await daemon.call("maintenance");
			}
			expect(readdirSync(dir).filter((file) => file.endsWith(".json"))).toHaveLength(0);
			expect(model.requests.filter(reflectRequest).length).toBeGreaterThan(beforeReset);
			expect(model.requests.filter(reflectRequest).at(-1)?.lastUserText).toContain("COLD_NEW_UNREFLECTED_FACT");
			expect(model.unmatched()).toHaveLength(0);
		} finally {
			memory.release();
			if (daemon) await crash(daemon.child);
			await model.close();
			cleanupE2ETestHome(home.homeDir);
		}
	});

	it("recovers from hard-budget LLM failure via deterministic fallback without forcing /new", async () => {
		// Regression: repeated summary failure at hard budget used to leave the session bricked until /new.
		// Mutation checked 2026-12-30: removing Tier 3 deterministic fallback in compaction.ts makes the turn fail.
		const harness = await createDeterministicHarness({
			seed: (paths) => {
				const manager = SessionManager.open(
					join(paths.conversationDir, "context.jsonl"),
					paths.conversationDir,
					paths.deskDir,
				);
				manager.appendMessage({ role: "user", content: `PREFIX_OLD ${"旧".repeat(40000)}`, timestamp: 0 });
				seed(paths.conversationDir, paths.deskDir, paths.homeDir);
				const seeded = SessionManager.open(
					join(paths.conversationDir, "context.jsonl"),
					paths.conversationDir,
					paths.deskDir,
				);
				seeded.appendMessage({
					role: "assistant",
					content: [{ type: "text", text: "OVER_HARD_BUDGET" }],
					timestamp: 5,
					api: "openai-completions",
					provider: "e2e-mock",
					model: "mock-main",
					stopReason: "stop",
					usage: {
						input: 190000,
						output: 0,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 190000,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
				});
			},
		});
		harness.model.script.route({
			name: "summary-fail",
			when: summaryRequest,
			respond: [{ steps: [{ text: "summary service unavailable" }], httpStatus: 503 }],
			repeat: true,
		});
		harness.model.script.route({
			name: "main-ok",
			when: (request) => request.isMainTurn,
			respond: [reply.text("RECOVERED_AFTER_FALLBACK")],
			repeat: true,
		});
		try {
			await harness.sendUserMessage("CONTINUE_DESPITE_SUMMARY_OUTAGE");
			const mainReq = harness.lastMainTurnRequest();
			expect(mainReq?.matchedRoute).toBe("main-ok");
			const raw = JSON.stringify(mainReq?.raw ?? {});
			expect(raw).toContain("PRESERVED_GOAL");
			expect(raw).toContain("session_search");
			const entries = readFileSync(join(harness.conversationDir, "context.jsonl"), "utf8")
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line));
			const compactions = entries.filter((entry) => entry.type === "compaction");
			expect(compactions.length).toBeGreaterThanOrEqual(1);
			expect(compactions.at(-1)?.details?.fallbackDeterministic).toBe(true);
		} finally {
			await harness.shutdown();
		}
	});
});
