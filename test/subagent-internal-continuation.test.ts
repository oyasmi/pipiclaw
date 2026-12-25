import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentEvent, AgentMessage } from "@earendil-works/pi-agent-core";
import type { Api, Model } from "@earendil-works/pi-ai";
import { describe, expect, it, vi } from "vitest";
import type { WakeEvent } from "../src/channel/channel-event.js";
import { RecoverableToolError } from "../src/shared/recoverable-error.js";
import { dispatchSubAgentRun } from "../src/subagents/dispatch.js";
import { CHAT_SYNC_GRACE_MS, graceDeadlineFor, joinTurnDelegationBatch } from "../src/subagents/grace.js";
import { followUpInternalRun } from "../src/subagents/internal/follow-up.js";
import {
	createReportParentTool,
	loadInternalSessionMessages,
	MAX_REPORT_PARENT_CALLS,
} from "../src/subagents/internal/session.js";
import { SubAgentRunManager } from "../src/subagents/runs.js";
import type { ResolvedInternalSubAgentConfig, SubAgentToolOptions, SubAgentWorker } from "../src/subagents/types.js";
import { useTempDirs } from "./helpers/fixtures.js";
import { RecordingExecutor } from "./helpers/recording-executor.js";
import { RecordingFileStore } from "./helpers/recording-file-store.js";

const mockModel = {
	id: "qwen4-35b-a3b",
	name: "qwen4",
	api: "openai-completions",
	provider: "strata",
	baseUrl: "http://127.0.0.1:8080/v1",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 128_000,
	maxTokens: 8192,
} as unknown as Model<Api>;

function makeInternalConfig(name = "scout"): ResolvedInternalSubAgentConfig {
	return {
		name,
		description: "scout role",
		runtime: "internal",
		systemPrompt: "Be concise.",
		tools: ["read"],
		model: mockModel,
		modelRef: "strata/qwen4-35b-a3b",
		maxTurns: 10,
		maxToolCalls: 20,
		maxWallTimeSec: 60,
		bashTimeoutSec: 30,
		contextMode: "isolated",
		memory: "none",
		paths: [],
		source: "predefined",
		mutates: "read",
	};
}

function createFakeWorker(options: {
	holdPrompt?: boolean;
	replyText?: string;
	onSteer?: (msg: AgentMessage) => void;
}) {
	const listeners = new Set<(event: AgentEvent) => void>();
	const steeredMessages: AgentMessage[] = [];
	const promptedTexts: string[] = [];
	let releaseHold: (() => void) | undefined;

	const worker: SubAgentWorker = {
		state: { messages: [], tools: [], model: mockModel, thinkingLevel: "medium" },
		subscribe: (listener) => {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		abort: () => {
			releaseHold?.();
		},
		steer: (msg) => {
			steeredMessages.push(msg);
			options.onSteer?.(msg);
		},
		prompt: async (input) => {
			promptedTexts.push(input);
			const userMsg = {
				role: "user",
				content: [{ type: "text", text: input }],
				timestamp: Date.now(),
			} as AgentMessage;
			worker.state.messages.push(userMsg);
			for (const l of listeners) l({ type: "message_end", message: userMsg } as AgentEvent);
			if (options.holdPrompt) {
				await new Promise<void>((resolve) => {
					releaseHold = resolve;
				});
			}
			const assistantMsg = {
				role: "assistant",
				content: [{ type: "text", text: options.replyText ?? "done" }],
				stopReason: "stop",
				usage: {
					input: 10,
					output: 5,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 15,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				timestamp: Date.now(),
			} as unknown as AgentMessage;
			worker.state.messages.push(assistantMsg);
			for (const l of listeners) l({ type: "message_end", message: assistantMsg } as AgentEvent);
		},
		waitForIdle: async () => undefined,
	};

	return {
		worker,
		steeredMessages,
		promptedTexts,
		release: () => releaseHold?.(),
	};
}

describe("internal sub-agent continuation, live steer, report_parent, and parallel grace (P2-D1 / P2-D3)", () => {
	const tempDir = useTempDirs("pipiclaw-subagent-cont-");

	it("persists session.jsonl, supports live steer while running, and cold-resumes after settlement without re-injecting boilerplate", async () => {
		const dir = tempDir();
		const wakes: WakeEvent[] = [];
		const runManager = new SubAgentRunManager(
			{ desk: "default", deskDir: dir },
			{
				dispatch: (event) => {
					wakes.push(event);
					return "delivered";
				},
			},
		);

		const createdWorkers: Array<ReturnType<typeof createFakeWorker>> = [];
		const config = makeInternalConfig("scout");
		const options: SubAgentToolOptions = {
			buildWorkerTools: () => [],
			executor: new RecordingExecutor(),
			fileStore: new RecordingFileStore(),
			workingDirectory: dir,
			getCurrentModel: () => mockModel,
			getAvailableModels: () => [mockModel],
			modelRequests: { ensureAuth: async () => undefined, stream: (() => {}) as never },
			workspaceDir: dir,
			deskDir: dir,
			getSubAgentDiscovery: () => ({ directory: join(dir, "sub-agents"), agents: [config], warnings: [] }),
			runtimeContext: { workspaceDir: dir, desk: "default", deskDir: dir, channelId: "dingtalk:dm:1" },
			getRunManager: () => runManager,
			syncGraceMs: 20,
			createWorker: () => {
				const fake = createFakeWorker({
					holdPrompt: createdWorkers.length === 0,
					replyText: createdWorkers.length === 0 ? "first round finding" : "second round resumed finding",
				});
				createdWorkers.push(fake);
				return fake.worker;
			},
		};

		// 1. Start internal run (detaches after 20ms while worker is still running).
		const dispatched = await dispatchSubAgentRun(
			options,
			mockModel,
			config,
			undefined,
			{ task: "Inspect module A" },
			undefined,
		);
		expect(dispatched.details.dispatched).toBe(true);
		const firstRunId = dispatched.details.runId;
		expect(runManager.get(firstRunId)?.status).toBe("running");
		expect(runManager.get(firstRunId)?.resumable).toBe(true);

		// 2. While running, follow_up delivers live steer in-place without opening a new runId!
		const steerOutcome = await followUpInternalRun({
			runManager,
			runId: firstRunId,
			task: "Also check edge case B",
			channelId: "dingtalk:dm:1",
			subAgentOptions: options,
		});
		expect(steerOutcome).toEqual({ kind: "steered", runId: firstRunId, delivery: "queued" });
		expect(createdWorkers[0].steeredMessages).toHaveLength(1);
		const eventsLog = readFileSync(join(dispatched.details.artifactDir, "events.jsonl"), "utf-8");
		expect(eventsLog).toContain("follow_up.steer");
		expect(eventsLog).toContain("Also check edge case B");

		// 3. Release first worker and wait for settlement + session.jsonl persistence.
		createdWorkers[0].release();
		await vi.waitFor(() => expect(runManager.get(firstRunId)?.status).toBe("completed"));
		expect(existsSync(join(dispatched.details.artifactDir, "session.jsonl"))).toBe(true);
		const persisted = loadInternalSessionMessages(dispatched.details.artifactDir, dir);
		expect(persisted && persisted.length >= 2).toBe(true);

		// 4. After terminal settlement, follow_up cold-resumes under a new runId without initial envelope boilerplate.
		const resumeOutcome = await followUpInternalRun({
			runManager,
			runId: firstRunId,
			task: "Now summarize the diff",
			channelId: "dingtalk:dm:1",
			subAgentOptions: options,
		});
		expect(resumeOutcome.kind).toBe("resumed");
		if (resumeOutcome.kind !== "resumed") throw new Error("expected resumed");
		expect(resumeOutcome.newRunId).not.toBe(firstRunId);
		expect(resumeOutcome.resumedFrom).toBe(firstRunId);

		await vi.waitFor(() => expect(runManager.get(resumeOutcome.newRunId)?.status).toBe("completed"));
		expect(runManager.get(resumeOutcome.newRunId)?.resumedFrom).toBe(firstRunId);
		// Second worker received raw follow-up text (no initial Working directory / role envelope) and seeded history.
		expect(createdWorkers[1].promptedTexts).toEqual(["Now summarize the diff"]);
		expect(createdWorkers[1].worker.state.messages.length).toBeGreaterThanOrEqual(4);
	});

	it("distinguishes urgent vs non-urgent report_parent updates, enforces max 3 + clipping, and piggybacks normal progress onto completion", async () => {
		const dir = tempDir();
		const wakes: WakeEvent[] = [];
		const runManager = new SubAgentRunManager(
			{ desk: "default", deskDir: dir },
			{
				dispatch: (event) => {
					wakes.push(event);
					return "delivered";
				},
			},
		);
		await runManager.register({
			runId: "run_rpt1",
			channelId: "dingtalk:dm:1",
			runtime: "internal",
			agent: "reviewer",
			label: "review",
			source: "predefined",
			tools: ["read"],
			purpose: "work",
			workingDirectory: dir,
			artifactDir: join(dir, "run_rpt1"),
			deskDir: dir,
		});

		const tool = createReportParentTool({ runManager, runId: "run_rpt1" });
		// 1. Non-urgent progress (`urgent: false`): 0 dispatches (0 parent turns), bounded clipping, truthful text.
		const bigNote = `HEAD_MARKER ${"x".repeat(1200)} TAIL_MARKER`;
		const quiet1 = await tool.execute("c1", { summary: bigNote, urgent: false }, undefined, undefined);
		expect(wakes).toHaveLength(0);
		expect(quiet1.details).toMatchObject({ status: "recorded", delivered: false, seq: 1 });
		expect((quiet1.content[0] as { text: string }).text).toContain("parent was not woken");
		const stored = runManager.get("run_rpt1")?.latestProgressNote;
		expect(stored?.seq).toBe(1);
		expect(stored?.summary).toContain("HEAD_MARKER");
		expect(stored?.summary).toContain("TAIL_MARKER");
		expect(stored!.summary.length).toBeLessThanOrEqual(900);

		// 2. Second non-urgent progress replaces latestProgressNote while still causing 0 parent wakes.
		const quiet2 = await tool.execute(
			"c2",
			{ summary: "LATEST_QUIET_PROGRESS", urgent: false },
			undefined,
			undefined,
		);
		expect(wakes).toHaveLength(0);
		expect(quiet2.details).toMatchObject({ status: "recorded", seq: 2 });
		expect(runManager.get("run_rpt1")?.latestProgressNote).toMatchObject({
			seq: 2,
			summary: "LATEST_QUIET_PROGRESS",
		});

		// 3. Urgent update (default true) dispatches immediately.
		const urgent3 = await tool.execute("c3", { summary: "URGENT_BLOCKER" }, undefined, undefined);
		expect(urgent3.details).toMatchObject({ status: "dispatched", delivered: true, seq: 3 });
		expect(wakes).toHaveLength(1);
		expect(wakes[0].dispatchId).toBe("subagent:default:run_rpt1:update:3");
		expect(wakes[0].text).toContain("[SUBAGENT_UPDATE:run_rpt1]");
		expect(wakes[0].text).toContain("URGENT_BLOCKER");
		expect(wakes[0].presentation).toBe("awaited");

		// 4. Max 3 cap enforced across both urgent and non-urgent calls.
		expect(MAX_REPORT_PARENT_CALLS).toBe(3);
		await expect(tool.execute("c4", { summary: "Too many" }, undefined, undefined)).rejects.toBeInstanceOf(
			RecoverableToolError,
		);

		// 5. Settlement completion wake piggybacks `latestProgressNote` after final conclusion.
		await runManager.settle(
			"run_rpt1",
			{
				status: "completed",
				usage: {
					input: 10,
					output: 5,
					cacheRead: 0,
					cacheWrite: 0,
					total: 15,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				usageKnown: true,
				costKnown: true,
				turns: 2,
				toolCalls: 1,
				durationMs: 100,
				outputText: "FINAL_CONCLUSION_WINS",
			},
			{ announce: true },
		);
		expect(wakes).toHaveLength(2);
		expect(wakes[1].dispatchId).toBe("subagent:default:run_rpt1:done");
		expect(wakes[1].text).toContain("FINAL_CONCLUSION_WINS");
		expect(wakes[1].text).toContain("LATEST_QUIET_PROGRESS");
		expect(wakes[1].text.indexOf("FINAL_CONCLUSION_WINS")).toBeLessThan(
			wakes[1].text.indexOf("LATEST_QUIET_PROGRESS"),
		);
	});

	it("tracks active overlap in joinTurnDelegationBatch (sequential dispatches stay solo while true overlap wakes immediately)", async () => {
		expect(CHAT_SYNC_GRACE_MS).toBe(2_000);
		const ac = new AbortController();
		const deadline1 = graceDeadlineFor(ac.signal, CHAT_SYNC_GRACE_MS, 1000);

		// Sequential call 1 finishes and disposes (double-dispose must be idempotent).
		const seq1 = joinTurnDelegationBatch(ac.signal);
		expect(seq1.isParallel()).toBe(false);
		seq1.dispose();
		seq1.dispose();

		// Sequential call 2 on the SAME AbortSignal must NOT be miscounted as parallel,
		// while preserving the shared per-turn 2s deadline!
		const seq2 = joinTurnDelegationBatch(ac.signal);
		expect(seq2.isParallel()).toBe(false);
		expect(graceDeadlineFor(ac.signal, CHAT_SYNC_GRACE_MS, 1500)).toBe(deadline1);

		// True overlap: call 3 joins while call 2 is still active -> flips parallel and wakes call 2 immediately!
		let parallelFired = false;
		void seq2.onParallel.then(() => {
			parallelFired = true;
		});
		const overlap3 = joinTurnDelegationBatch(ac.signal);
		expect(seq2.isParallel()).toBe(true);
		expect(overlap3.isParallel()).toBe(true);
		await seq2.onParallel;
		expect(parallelFired).toBe(true);

		seq2.dispose();
		overlap3.dispose();

		// After both dispose, a subsequent solo call starts fresh again (active === 0 cleared batch state).
		const seq4 = joinTurnDelegationBatch(ac.signal);
		expect(seq4.isParallel()).toBe(false);
		seq4.dispose();
	});

	it("closes the follow_up teardown-to-settle race across closing, session flush, settle barrier, shutdown, and in-place continue", async () => {
		const dir = tempDir();
		const ledgerRecords: Array<{ runId?: string }> = [];
		const runManager = new SubAgentRunManager(
			{ desk: "default", deskDir: dir },
			{
				ledger: { record: (entry: { runId?: string }) => ledgerRecords.push({ runId: entry.runId }) } as never,
			},
		);
		const config = makeInternalConfig("scout");

		// --- Barrier 1: follow_up arrives while run is closing & blocked inside settle() ---
		let settleEntered!: () => void;
		let releaseSettle!: () => void;
		const settleArrived = new Promise<void>((resolve) => {
			settleEntered = resolve;
		});
		const settleHold = new Promise<void>((resolve) => {
			releaseSettle = resolve;
		});
		const originalSettle = runManager.settle.bind(runManager);
		let blockOnce = true;
		const settleSpy = vi.spyOn(runManager, "settle").mockImplementation(async (runId, input, opts) => {
			if (blockOnce) {
				blockOnce = false;
				settleEntered();
				await settleHold;
			}
			return originalSettle(runId, input, opts);
		});

		let releaseFirstWorker!: () => void;
		let workerIndex = 0;
		const options: SubAgentToolOptions = {
			buildWorkerTools: () => [],
			executor: new RecordingExecutor(),
			fileStore: new RecordingFileStore(),
			workingDirectory: dir,
			getCurrentModel: () => mockModel,
			getAvailableModels: () => [mockModel],
			modelRequests: { ensureAuth: async () => undefined, stream: (() => {}) as never },
			workspaceDir: dir,
			deskDir: dir,
			getSubAgentDiscovery: () => ({ directory: join(dir, "sub-agents"), agents: [config], warnings: [] }),
			runtimeContext: { workspaceDir: dir, desk: "default", deskDir: dir, channelId: "dingtalk:dm:1" },
			getRunManager: () => runManager,
			syncGraceMs: 10,
			createWorker: () => {
				workerIndex++;
				const fake = createFakeWorker({ holdPrompt: workerIndex === 1, replyText: `reply-${workerIndex}` });
				if (workerIndex === 1) releaseFirstWorker = fake.release;
				return fake.worker;
			},
		};

		const first = await dispatchSubAgentRun(options, mockModel, config, undefined, { task: "Round 1" }, undefined);
		expect(first.details.dispatched).toBe(true);
		const firstId = first.details.runId;
		// Let worker 1 finish prompt -> close input -> persist session -> block inside settle().
		releaseFirstWorker();
		await settleArrived;
		// Worker has closed input and detached session, while record.status is still "running" inside settle()!
		expect(runManager.get(firstId)?.status).toBe("running");

		// Call follow_up while settle() is held: must NOT fail or deadlock on runManager.queue,
		// must wait outside the lock, then seamlessly cold-resume once settle() finishes.
		const followUpPromise = followUpInternalRun({
			runManager,
			runId: firstId,
			task: "Follow up right during settle",
			channelId: "dingtalk:dm:1",
			subAgentOptions: options,
		});
		releaseSettle();
		const outcome = await followUpPromise;
		expect(outcome.kind).toBe("resumed");
		if (outcome.kind !== "resumed") throw new Error("expected resumed");
		expect(outcome.resumedFrom).toBe(firstId);
		await vi.waitFor(() => expect(runManager.get(outcome.newRunId)?.status).toBe("completed"));
		// No duplicate billing: each runId was billed exactly once.
		expect(ledgerRecords.filter((e) => e.runId === firstId)).toHaveLength(1);
		expect(ledgerRecords.filter((e) => e.runId === outcome.newRunId)).toHaveLength(1);
		settleSpy.mockRestore();

		// --- Barrier 2: steer submitted right as worker exits without consuming it -> worker.continue() applies it in-place ---
		const continued: AgentMessage[] = [];
		let holdAfterPrompt!: () => void;
		let promptReturned!: () => void;
		const promptDone = new Promise<void>((resolve) => {
			promptReturned = resolve;
		});
		const continueGate = new Promise<void>((resolve) => {
			holdAfterPrompt = resolve;
		});
		const continuableOptions: SubAgentToolOptions = {
			...options,
			syncGraceMs: 10,
			createWorker: () => {
				const listeners = new Set<(event: AgentEvent) => void>();
				const queuedSteers: AgentMessage[] = [];
				const w: SubAgentWorker = {
					state: { messages: [], tools: [], model: mockModel, thinkingLevel: "medium" },
					subscribe: (l) => {
						listeners.add(l);
						return () => listeners.delete(l);
					},
					abort: () => undefined,
					steer: (msg) => {
						queuedSteers.push(msg);
					},
					hasQueuedMessages: () => queuedSteers.length > 0,
					prompt: async (text) => {
						const u = { role: "user", content: [{ type: "text", text }], timestamp: Date.now() } as AgentMessage;
						const a = {
							role: "assistant",
							content: [{ type: "text", text: "initial" }],
							stopReason: "stop",
							usage: {
								input: 5,
								output: 5,
								cacheRead: 0,
								cacheWrite: 0,
								totalTokens: 10,
								cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
							},
							timestamp: Date.now(),
						} as unknown as AgentMessage;
						w.state.messages.push(u, a);
						for (const l of listeners) l({ type: "message_end", message: a } as AgentEvent);
						promptReturned();
						await continueGate;
					},
					continue: async () => {
						while (queuedSteers.length > 0) {
							const steered = queuedSteers.shift()!;
							continued.push(steered);
							w.state.messages.push(steered);
							for (const l of listeners) l({ type: "message_start", message: steered } as AgentEvent);
							const a = {
								role: "assistant",
								content: [{ type: "text", text: "steered-applied" }],
								stopReason: "stop",
								usage: {
									input: 5,
									output: 5,
									cacheRead: 0,
									cacheWrite: 0,
									totalTokens: 10,
									cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
								},
								timestamp: Date.now(),
							} as unknown as AgentMessage;
							w.state.messages.push(a);
							for (const l of listeners) l({ type: "message_end", message: a } as AgentEvent);
						}
					},
					waitForIdle: async () => undefined,
				};
				return w;
			},
		};
		const run2 = await dispatchSubAgentRun(
			continuableOptions,
			mockModel,
			config,
			undefined,
			{ task: "Edge steer" },
			undefined,
		);
		await promptDone;
		const edgeSteer = await followUpInternalRun({
			runManager,
			runId: run2.details.runId,
			task: "Late edge guidance",
			channelId: "dingtalk:dm:1",
			subAgentOptions: continuableOptions,
		});
		expect(edgeSteer).toEqual({ kind: "steered", runId: run2.details.runId, delivery: "queued" });
		holdAfterPrompt();
		await vi.waitFor(() => expect(runManager.get(run2.details.runId)?.status).toBe("completed"));
		expect(continued).toHaveLength(1);
		expect(ledgerRecords.filter((e) => e.runId === run2.details.runId)).toHaveLength(1);

		// --- Barrier 3: shutdown while follow_up is waiting on closing signal -> rejects cleanly, never hangs ---
		const shutdownManager = new SubAgentRunManager({ desk: "default", deskDir: dir }, {});
		await shutdownManager.register({
			runId: "run_shut1",
			channelId: "dingtalk:dm:1",
			runtime: "internal",
			agent: "scout",
			label: "closing-run",
			source: "predefined",
			tools: ["read"],
			purpose: "work",
			workingDirectory: dir,
			artifactDir: join(dir, "run_shut1"),
		});
		shutdownManager.registerInternalLifecycle(
			"run_shut1",
			() => undefined,
			() => false,
		);
		shutdownManager.markInternalClosing("run_shut1");
		const waitingFollowUp = followUpInternalRun({
			runManager: shutdownManager,
			runId: "run_shut1",
			task: "Should wake on stop",
			channelId: "dingtalk:dm:1",
			subAgentOptions: options,
		});
		shutdownManager.stop();
		await expect(waitingFollowUp).rejects.toBeInstanceOf(RecoverableToolError);
	});
});
