import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
	type Api,
	type AssistantMessage,
	createAssistantMessageEventStream,
	type Model,
	registerSessionResourceCleanup,
} from "@earendil-works/pi-ai";
import { getBuiltinModel as getModel } from "@earendil-works/pi-ai/providers/all";
import { describe, expect, it, vi } from "vitest";
import type { WakeEvent } from "../src/channel/channel-event.js";
import type { Executor } from "../src/executor.js";
import { createFileStore } from "../src/file-store.js";
import { RecoverableToolError } from "../src/shared/recoverable-error.js";
import type { SubAgentToolOptions } from "../src/subagents/types.js";
import { createSubAgentInlineTool, type SubAgentToolDetails } from "../src/tools/subagent.js";
import {
	configureSubAgentRuntime,
	getSubAgentRunManager,
	testDesk,
	testManagers,
} from "./helpers/background-runtime.js";
import { useTempDirs } from "./helpers/fixtures.js";
import { testModelRequests } from "./helpers/model-requests.js";

/**
 * The internal run's tool-call side: how long one turn can be held by delegations (the grace
 * deadline is shared per turn), and how a provider error is survived (retry in place, then the
 * backup model) instead of failing the run on the first 429.
 */

const model = getModel("openai", "gpt-4o-mini")!;
const backupModel = getModel("openai", "gpt-4o")!;
const createTempWorkspace = useTempDirs("pipiclaw-subagent-resilience-");
const fakeExecutor: Executor = {
	spawnManaged: async () => {
		throw new Error("not implemented");
	},
	async exec() {
		return { stdout: "", stderr: "", code: 0 };
	},
};

function barrier() {
	let resolve!: () => void;
	const promise = new Promise<void>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

function assistant(text: string, options: { error?: string } = {}): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: options.error ? "error" : "stop",
		errorMessage: options.error,
		timestamp: Date.now(),
	};
}

/** A worker whose prompt and each continue() append the next scripted assistant message. */
function scriptedWorker(script: AssistantMessage[], seen: { continues: number; models: string[] }) {
	const state: { messages: AgentMessage[]; tools: []; model?: Model<Api> } = { messages: [], tools: [], model };
	const step = async () => {
		seen.models.push(state.model?.id ?? "?");
		const next = script.shift();
		if (next) state.messages = [...state.messages, next];
	};
	return {
		state,
		subscribe: () => () => {},
		abort: () => {},
		prompt: async (input: string) => {
			state.messages = [{ role: "user", content: input, timestamp: Date.now() } as AgentMessage];
			await step();
		},
		continue: async () => {
			seen.continues++;
			await step();
		},
		waitForIdle: async () => {},
	};
}

function makeTool(overrides: Partial<SubAgentToolOptions>) {
	const workspaceDir = createTempWorkspace();
	const deskDir = join(workspaceDir, "dingtalk:dm:123");
	mkdirSync(deskDir, { recursive: true });
	return createSubAgentInlineTool({
		...testManagers("dingtalk:dm:123"),
		executor: fakeExecutor,
		fileStore: createFileStore(),
		getCurrentModel: () => model,
		getAvailableModels: () => [model, backupModel],
		modelRequests: testModelRequests(),
		workspaceDir,
		deskDir,
		runtimeContext: { workspaceDir, desk: "news", deskDir, channelId: "dingtalk:dm:123" },
		retryBaseDelayMs: 1,
		...overrides,
	});
}

function textOf(result: { content: Array<{ type: string; text?: string }> }): string {
	return result.content.map((part) => part.text ?? "").join("");
}

describe("internal sub-agent: provider error recovery", () => {
	it.each(["model", "credentials"])(
		"does not resume after explicit cancellation while awaiting backup %s",
		async (waitingFor) => {
			const seen = { continues: 0, models: [] as string[] };
			const entered = barrier();
			const release = barrier();
			const keysFor: string[] = [];
			const tool = makeTool({
				resolveFallbackModel: async () => {
					if (waitingFor === "model") {
						entered.resolve();
						await release.promise;
					}
					return backupModel;
				},
				modelRequests: testModelRequests(async (requested) => {
					keysFor.push(requested.id);
					if (requested.id === backupModel.id && waitingFor === "credentials") {
						entered.resolve();
						await release.promise;
					}
					return "test-key";
				}),
				createWorker: () =>
					scriptedWorker([assistant("", { error: "400 unsupported parameter" }), assistant("Done.")], seen),
			});
			const execution = tool.execute("call-cancel-fallback", { task: "Find it.", systemPrompt: "Look." });
			const outcome = execution.then(
				() => null,
				(error: unknown) => error,
			);
			await entered.promise;
			const manager = getSubAgentRunManager("dingtalk:dm:123");
			const run = manager.list().find((record) => record.status === "running")!;
			await manager.cancel(run.runId);
			// A second cancel must keep the same live handle until normal settlement owns cleanup.
			await manager.cancel(run.runId);
			release.resolve();
			const error = await outcome;
			expect(seen.continues).toBe(0);
			expect(error).toMatchObject({ name: "RecoverableToolError" });
			expect(seen.models).toEqual([model.id]);
			expect(manager.get(run.runId)?.status).toBe("cancelled");
			expect(manager.get(run.runId)?.model).toBe(`${model.provider}/${model.id}`);
			if (waitingFor === "model") expect(keysFor).toEqual([model.id]);
		},
	);

	it("retries a transient provider error in place and returns the recovered result", async () => {
		const requestedSessions: Array<string | undefined> = [];
		const releasedSessions: Array<string | undefined> = [];
		const script = [assistant("", { error: "429 Too Many Requests" }), assistant("Recovered answer.")];
		const tool = makeTool({
			modelRequests: {
				...testModelRequests(),
				stream: (_model, _context, options) => {
					expect(releasedSessions).toEqual([]);
					requestedSessions.push(options?.sessionId);
					const events = createAssistantMessageEventStream();
					const message = script.shift()!;
					events.push(
						message.stopReason === "error"
							? { type: "error", reason: "error", error: message }
							: { type: "done", reason: "stop", message },
					);
					return events;
				},
			},
		});

		const unregister = registerSessionResourceCleanup((sessionId) => releasedSessions.push(sessionId));
		try {
			const result = await tool.execute("call-retry", { task: "Find it.", systemPrompt: "Look." });

			expect(textOf(result)).toContain("Recovered answer.");
			expect(result.details.failed).toBe(false);
			expect(requestedSessions).toEqual([result.details.runId, result.details.runId]);
			expect(releasedSessions).toEqual([result.details.runId]);
		} finally {
			unregister();
		}
	});

	it("releases the worker session and settles the run when setup fails after registration", async () => {
		const releasedSessions: Array<string | undefined> = [];
		const tool = makeTool({
			createWorker: () => ({
				...scriptedWorker([], { continues: 0, models: [] }),
				subscribe: () => {
					throw new Error("Cannot subscribe");
				},
			}),
		});
		const unregister = registerSessionResourceCleanup((sessionId) => releasedSessions.push(sessionId));
		try {
			await expect(tool.execute("call-setup", { task: "Find it.", systemPrompt: "Look." })).rejects.toThrow(
				"Cannot subscribe",
			);
			const run = getSubAgentRunManager("dingtalk:dm:123")
				.list()
				.find((item) => item.failureReason === "Cannot subscribe");
			expect(run?.status).toBe("failed");
			expect(releasedSessions).toEqual([run?.runId]);
		} finally {
			unregister();
		}
	});

	it("switches to the backup model once retries cannot help, and bills the run to it", async () => {
		const seen = { continues: 0, models: [] as string[] };
		const keysFor: string[] = [];
		const tool = makeTool({
			modelRequests: testModelRequests(async (requested) => {
				keysFor.push(requested.id);
				return "test-key";
			}),
			resolveFallbackModel: async () => backupModel,
			createWorker: () =>
				scriptedWorker(
					[assistant("", { error: "400 invalid_request: unsupported parameter" }), assistant("Done.")],
					seen,
				),
		});

		const result = await tool.execute("call-fallback", { task: "Find it.", systemPrompt: "Look." });

		expect(textOf(result)).toContain("Done.");
		expect(textOf(result)).toContain("backup model");
		// The continuation ran on the backup model with the backup model's own key.
		expect(seen.models).toEqual([model.id, backupModel.id]);
		expect(keysFor).toContain(backupModel.id);
		const record = getSubAgentRunManager("dingtalk:dm:123").get(result.details.runId);
		expect(record?.model).toBe(`${backupModel.provider}/${backupModel.id}`);
	});

	it("does not retry or switch models on a context overflow, and fails recoverably", async () => {
		const seen = { continues: 0, models: [] as string[] };
		let fallbackAsked = false;
		const tool = makeTool({
			resolveFallbackModel: async () => {
				fallbackAsked = true;
				return backupModel;
			},
			createWorker: () =>
				scriptedWorker([assistant("", { error: "prompt is too long: 250000 tokens > 200000 maximum" })], seen),
		});

		await expect(tool.execute("call-overflow", { task: "Find it.", systemPrompt: "Look." })).rejects.toMatchObject({
			name: "RecoverableToolError",
		});
		expect(seen.continues).toBe(0);
		expect(fallbackAsked).toBe(false);
	});
});

describe("internal sub-agent: the sync grace window is shared per turn", () => {
	/** A worker that never finishes on its own — only the grace deadline returns the call. */
	function hangingWorker() {
		const state: { messages: AgentMessage[]; tools: [] } = { messages: [], tools: [] };
		return {
			state,
			subscribe: () => () => {},
			abort: () => {},
			prompt: () => new Promise<void>(() => {}),
			waitForIdle: async () => {},
		};
	}

	// Regression: delegations issued back to back in one turn used to block the channel for
	// three consecutive grace windows.
	it("gives a later delegation in the same turn only what is left of the first one's deadline", async () => {
		const graceMs = 50;
		const tool = makeTool({ syncGraceMs: graceMs, createWorker: hangingWorker });
		const turn = new AbortController();

		const first = await tool.execute("call-a", { task: "One.", systemPrompt: "Look." }, turn.signal);
		const startedSecond = Date.now();
		const second = await tool.execute("call-b", { task: "Two.", systemPrompt: "Look." }, turn.signal);
		const secondWaited = Date.now() - startedSecond;

		expect(first.details.dispatched).toBe(true);
		expect(second.details.dispatched).toBe(true);
		expect(secondWaited).toBeLessThan(graceMs / 2);

		// A new turn (a new signal) gets a full window again.
		const startedNextTurn = Date.now();
		await tool.execute("call-c", { task: "Three.", systemPrompt: "Look." }, new AbortController().signal);
		expect(Date.now() - startedNextTurn).toBeGreaterThanOrEqual(graceMs - 20);
	});
});

describe("subagent tool: async dispatch past the sync grace window (spec 040, D2)", () => {
	it("returns a dispatched placeholder once the grace window elapses, then wakes the channel once the run actually finishes", async () => {
		const workspaceDir = createTempWorkspace();
		const deskDir = join(workspaceDir, "dingtalk:dm:123");
		mkdirSync(deskDir, { recursive: true });
		const dispatched: WakeEvent[] = [];
		configureSubAgentRuntime({
			dispatch: (event) => {
				dispatched.push(event);
				return true;
			},
		});

		let releasePrompt: (() => void) | undefined;
		const tool = createSubAgentInlineTool({
			...testManagers("dingtalk:dm:123"),
			executor: fakeExecutor,
			fileStore: createFileStore(),
			getCurrentModel: () => model,
			getAvailableModels: () => [model],
			modelRequests: testModelRequests(),
			workspaceDir,
			deskDir,
			runtimeContext: { workspaceDir, desk: "news", deskDir, channelId: "dingtalk:dm:123" },
			syncGraceMs: 20,
			createWorker: () => {
				const state: { messages: AgentMessage[]; tools: [] } = { messages: [], tools: [] };
				return {
					state,
					subscribe: () => () => {},
					abort: () => {},
					prompt: () =>
						new Promise<void>((resolve) => {
							releasePrompt = () => {
								state.messages = [assistant("Found it in src/index.ts.")];
								resolve();
							};
						}),
					waitForIdle: async () => {},
				};
			},
		});

		const resultPromise = tool.execute("dispatch-call-1", {
			systemPrompt: "Explore the codebase.",
			task: "Find where the entrypoint is.",
		});
		await expect(
			tool.execute("dispatch-call-duplicate", {
				systemPrompt: "Explore the codebase.",
				task: "  Find where the entrypoint is.  ",
			}),
		).rejects.toBeInstanceOf(RecoverableToolError);

		const result = (await resultPromise) as {
			content: Array<{ type: string; text?: string }>;
			details: SubAgentToolDetails;
		};
		const runId = result.details.runId;
		expect(runId).toMatch(/^run_[a-z0-9]{6}$/);
		expect(result.content[0]?.text ?? "").toContain(`[Dispatched] runId=${runId}`);
		expect(result.details.dispatched).toBe(true);
		expect(dispatched).toHaveLength(0);

		const run = getSubAgentRunManager("dingtalk:dm:123").get(runId);
		expect(run?.status).toBe("running");
		expect(run?.taskDigest).toMatch(/^[a-f0-9]{16}$/);
		await expect(
			tool.execute("dispatch-call-running", {
				systemPrompt: "Explore the codebase.",
				task: "Find where the entrypoint is.",
			}),
		).rejects.toThrow(runId);

		releasePrompt?.();
		await vi.waitFor(() => expect(dispatched).toHaveLength(1), { interval: 5 });
		expect(dispatched[0]?.dispatchId).toBe(`subagent:${testDesk("dingtalk:dm:123")}:${runId}:done`);
		expect(dispatched[0]?.text).toContain(`[SUBAGENT:${runId}]`);
		expect(getSubAgentRunManager("dingtalk:dm:123").get(runId)?.status).toBe("completed");

		const rerun = await tool.execute("dispatch-call-rerun", {
			systemPrompt: "Explore the codebase.",
			task: "Find where the entrypoint is.",
		});
		expect(rerun.details.runId).not.toBe(runId);
		releasePrompt?.();
		await vi.waitFor(() => expect(dispatched).toHaveLength(2), { interval: 5 });
	});
});
