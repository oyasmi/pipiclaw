import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentEvent, AgentMessage } from "@earendil-works/pi-agent-core";
import type { Api, Model } from "@earendil-works/pi-ai";
import { describe, expect, it, vi } from "vitest";
import type { WakeEvent } from "../src/channel/channel-event.js";
import { RecoverableToolError } from "../src/shared/recoverable-error.js";
import { dispatchSubAgentRun } from "../src/subagents/dispatch.js";
import { CHAT_SYNC_GRACE_MS, joinTurnDelegationBatch } from "../src/subagents/grace.js";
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
		expect(steerOutcome).toEqual({ kind: "steered", runId: firstRunId });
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

	it("enforces report_parent cap (max 3) and dispatches SUBAGENT_UPDATE wakes", async () => {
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
		for (let i = 1; i <= MAX_REPORT_PARENT_CALLS; i++) {
			await tool.execute(`c${i}`, { summary: `Finding #${i}` }, undefined, undefined);
		}
		expect(wakes).toHaveLength(MAX_REPORT_PARENT_CALLS);
		expect(wakes[0].dispatchId).toBe("subagent:default:run_rpt1:update:1");
		expect(wakes[0].text).toContain("[SUBAGENT_UPDATE:run_rpt1]");
		expect(wakes[0].text).toContain("Finding #1");
		expect(wakes[0].presentation).toBe("awaited");

		await expect(tool.execute("c4", { summary: "Too many" }, undefined, undefined)).rejects.toBeInstanceOf(
			RecoverableToolError,
		);
	});

	it("uses 2s default solo grace and notifies parallel batches immediately (0ms)", async () => {
		expect(CHAT_SYNC_GRACE_MS).toBe(2_000);
		const ac = new AbortController();
		const first = joinTurnDelegationBatch(ac.signal);
		expect(first.isParallel()).toBe(false);

		let parallelFired = false;
		void first.onParallel.then(() => {
			parallelFired = true;
		});
		const second = joinTurnDelegationBatch(ac.signal);
		expect(first.isParallel()).toBe(true);
		expect(second.isParallel()).toBe(true);
		await first.onParallel;
		expect(parallelFired).toBe(true);

		first.dispose();
		second.dispose();
	});
});
