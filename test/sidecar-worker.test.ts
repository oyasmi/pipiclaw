import { Agent } from "@earendil-works/pi-agent-core";
import { createAssistantMessageEventStream, normalizeContext } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { testModelRequests } from "./helpers/model-requests.js";

let promptImpl = vi.fn<(input: string) => Promise<void>>(async () => {});
let waitForIdleImpl = vi.fn<() => Promise<void>>(async () => {});
let abortImpl = vi.fn<() => void>();
let stateMessages: unknown[] = [];
const recordUsage = vi.fn();

vi.mock("@earendil-works/pi-agent-core", () => ({
	Agent: vi.fn(
		class {
			state = {
				get messages() {
					return stateMessages;
				},
			};
			prompt(input: string) {
				return promptImpl(input);
			}
			waitForIdle() {
				return waitForIdleImpl();
			}
			abort() {
				return abortImpl();
			}
		},
	),
}));

vi.mock("@earendil-works/pi-coding-agent", () => ({
	convertToLlm: vi.fn(),
}));

vi.mock("../src/usage/ledger.js", () => ({
	getUsageLedger: () => ({ record: recordUsage }),
}));

import {
	runRetriedSidecarTask,
	runSidecarTask,
	type SidecarParseError,
	SidecarTimeoutError,
} from "../src/memory/sidecar-worker.js";

afterEach(() => {
	promptImpl = vi.fn<(input: string) => Promise<void>>(async () => {});
	waitForIdleImpl = vi.fn<() => Promise<void>>(async () => {});
	abortImpl = vi.fn<() => void>();
	stateMessages = [];
	vi.clearAllMocks();
});

describe("sidecar-worker", () => {
	it("aborts and times out long-running tasks", async () => {
		waitForIdleImpl = vi.fn(() => new Promise<void>(() => {}));

		await expect(
			runSidecarTask({
				name: "slow-task",
				model: { provider: "test", id: "noop" } as never,
				modelRequests: testModelRequests(),
				systemPrompt: "System",
				prompt: "Prompt",
				parse: (text) => text,
				timeoutMs: 10,
			}),
		).rejects.toBeInstanceOf(SidecarTimeoutError);

		expect(abortImpl).toHaveBeenCalledTimes(1);

		// Auth used to sit before the deadline; late credentials must never start inference.
		promptImpl.mockClear();
		let release!: (key: string) => void;
		const auth = new Promise<string>((resolve) => {
			release = resolve;
		});
		await expect(
			runSidecarTask({
				name: "stuck-auth",
				model: { provider: "test", id: "noop" } as never,
				modelRequests: testModelRequests(() => auth),
				systemPrompt: "",
				prompt: "",
				parse: String,
				timeoutMs: 10,
			}),
		).rejects.toBeInstanceOf(SidecarTimeoutError);
		release("late");
		await Promise.resolve();
		expect(promptImpl).not.toHaveBeenCalled();
	});

	it("wraps parser failures with raw text context", async () => {
		stateMessages = [
			{
				role: "assistant",
				content: [{ type: "text", text: '{"ok":true}' }],
				stopReason: "stop",
			},
		];

		await expect(
			runSidecarTask({
				name: "bad-parse",
				model: { provider: "test", id: "noop" } as never,
				modelRequests: testModelRequests(),
				systemPrompt: "System",
				prompt: "Prompt",
				parse: () => {
					throw new Error("boom");
				},
			}),
		).rejects.toMatchObject({
			name: "SidecarParseError",
			rawText: '{"ok":true}',
		} satisfies Partial<SidecarParseError>);
	});

	it("records sidecar cost with the memory correlation id, and still records it when the task aborts before throwing", async () => {
		stateMessages = [
			{
				role: "assistant",
				content: [{ type: "text", text: "ok" }],
				stopReason: "stop",
				usage: {
					input: 10,
					output: 2,
					total: 12,
					cost: { input: 0.01, output: 0.02, total: 0.03 },
				},
			},
		];

		const stream = vi.fn(createAssistantMessageEventStream);
		const model = { provider: "test", id: "noop" } as never;
		promptImpl.mockImplementationOnce(async (prompt) => {
			const workerOptions = vi.mocked(Agent).mock.calls.at(-1)?.[0];
			await workerOptions?.streamFn?.(
				model,
				normalizeContext({ messages: [{ role: "user", content: prompt, timestamp: 0 }] }),
			);
		});
		await runSidecarTask({
			name: "memory-inline-consolidation",
			model,
			modelRequests: { ...testModelRequests(), stream },
			systemPrompt: "System",
			prompt: "Prompt",
			parse: (text) => text,
			usageContext: { channelId: "dingtalk:dm:1", correlationId: "window-123" },
		});

		expect(stream).toHaveBeenCalledWith(
			model,
			expect.anything(),
			expect.objectContaining({ cacheRetention: "none" }),
		);
		expect(recordUsage).toHaveBeenCalledWith(
			expect.objectContaining({
				channelId: "dingtalk:dm:1",
				kind: "sidecar",
				label: "memory-inline-consolidation",
				correlationId: "window-123",
				cost: expect.objectContaining({ total: 0.03 }),
			}),
		);

		stateMessages = [
			{
				role: "assistant",
				content: [{ type: "text", text: "" }],
				stopReason: "aborted",
				errorMessage: "sidecar timed out",
				usage: {
					input: 10,
					output: 0,
					total: 10,
					cost: { input: 0.01, output: 0, total: 0.01 },
				},
			},
		];

		recordUsage.mockClear();
		await expect(
			runSidecarTask({
				name: "memory-recall-rerank",
				model: { provider: "test", id: "noop" } as never,
				modelRequests: testModelRequests(),
				systemPrompt: "System",
				prompt: "Prompt",
				parse: (text) => text,
				usageContext: { channelId: "dingtalk:dm:1" },
			}),
		).rejects.toThrow("sidecar timed out");

		expect(recordUsage).toHaveBeenCalledWith(
			expect.objectContaining({
				channelId: "dingtalk:dm:1",
				kind: "sidecar",
				label: "memory-recall-rerank",
				cost: expect.objectContaining({ total: 0.01 }),
			}),
		);
	});

	it("retries once after a transient sidecar failure", async () => {
		vi.useFakeTimers();
		promptImpl = vi
			.fn<(input: string) => Promise<void>>()
			.mockRejectedValueOnce(new Error("transient upstream error"))
			.mockResolvedValueOnce(undefined);
		stateMessages = [
			{
				role: "assistant",
				content: [{ type: "text", text: "ok" }],
				stopReason: "stop",
			},
		];

		const taskPromise = runRetriedSidecarTask({
			name: "retry-task",
			model: { provider: "test", id: "noop" } as never,
			modelRequests: testModelRequests(),
			systemPrompt: "System",
			prompt: "Prompt",
			parse: (text) => text,
		});

		await vi.advanceTimersByTimeAsync(2_000);
		await expect(taskPromise).resolves.toMatchObject({
			rawText: "ok",
			output: "ok",
		});
		expect(promptImpl).toHaveBeenCalledTimes(2);
		vi.useRealTimers();
	});

	it("switches once to the backup model when the primary fails with a quota error (B3)", async () => {
		const primary = { provider: "openai", id: "primary" } as never;
		const backup = { provider: "anthropic", id: "backup" } as never;
		promptImpl = vi
			.fn<(input: string) => Promise<void>>()
			.mockRejectedValueOnce(new Error("Codex error: The usage limit has been reached"))
			.mockResolvedValueOnce(undefined);
		stateMessages = [
			{
				role: "assistant",
				content: [{ type: "text", text: "fallback-ok" }],
				stopReason: "stop",
			},
		];
		const resolveFallbackModel = vi.fn(async () => backup);

		const result = await runRetriedSidecarTask({
			name: "memory-reflect",
			model: primary,
			modelRequests: testModelRequests(),
			resolveFallbackModel,
			systemPrompt: "System",
			prompt: "Prompt",
			parse: (text) => text,
		});

		expect(result.output).toBe("fallback-ok");
		expect(resolveFallbackModel).toHaveBeenCalledTimes(1);
		expect(vi.mocked(Agent).mock.calls.map((call) => call[0]?.initialState?.model)).toEqual([primary, backup]);
	});

	it("switches to the backup model with a fresh deadline after a primary timeout", async () => {
		const primary = { provider: "openai", id: "slow-primary" } as never;
		const backup = { provider: "anthropic", id: "fast-backup" } as never;
		promptImpl = vi
			.fn<(input: string) => Promise<void>>()
			.mockRejectedValueOnce(new SidecarTimeoutError("memory-reflect", 50))
			.mockResolvedValueOnce(undefined);
		stateMessages = [
			{
				role: "assistant",
				content: [{ type: "text", text: "timeout-fallback-ok" }],
				stopReason: "stop",
			},
		];
		const resolveFallbackModel = vi.fn(async () => backup);
		const result = await runRetriedSidecarTask({
			name: "memory-reflect",
			model: primary,
			modelRequests: testModelRequests(),
			resolveFallbackModel,
			systemPrompt: "System",
			prompt: "Prompt",
			timeoutMs: 50,
			parse: (text) => text,
		});
		expect(result.output).toBe("timeout-fallback-ok");
		expect(resolveFallbackModel).toHaveBeenCalledOnce();
		expect(vi.mocked(Agent).mock.calls.map((call) => call[0]?.initialState?.model)).toEqual([primary, backup]);
	});

	it("does not retry parse failures", async () => {
		stateMessages = [
			{
				role: "assistant",
				content: [{ type: "text", text: '{"ok":true}' }],
				stopReason: "stop",
			},
		];

		await expect(
			runRetriedSidecarTask({
				name: "no-retry-parse",
				model: { provider: "test", id: "noop" } as never,
				modelRequests: testModelRequests(),
				systemPrompt: "System",
				prompt: "Prompt",
				parse: () => {
					throw new Error("boom");
				},
			}),
		).rejects.toBeInstanceOf(Error);

		expect(promptImpl).toHaveBeenCalledTimes(1);
	});

	it("does not retry when the caller aborts during the retry delay", async () => {
		vi.useFakeTimers();
		const controller = new AbortController();
		promptImpl = vi.fn<(input: string) => Promise<void>>().mockRejectedValue(new Error("transient upstream error"));

		const taskPromise = runRetriedSidecarTask({
			name: "abort-retry-task",
			model: { provider: "test", id: "noop" } as never,
			modelRequests: testModelRequests(),
			systemPrompt: "System",
			prompt: "Prompt",
			parse: (text) => text,
			signal: controller.signal,
		});
		const rejection = expect(taskPromise).rejects.toThrow("caller aborted");

		await vi.advanceTimersByTimeAsync(0);
		controller.abort(new Error("caller aborted"));
		await vi.runAllTimersAsync();
		await rejection;
		expect(promptImpl).toHaveBeenCalledTimes(1);
		vi.useRealTimers();
	});

	it("applies a repair hint exactly once — succeeding when the model corrects, failing after a single attempt otherwise", async () => {
		vi.useFakeTimers();
		const seenPrompts: string[] = [];
		promptImpl = vi.fn<(input: string) => Promise<void>>(async (input) => {
			seenPrompts.push(input);
		});
		stateMessages = [
			{
				role: "assistant",
				content: [{ type: "text", text: '{"rationation":"oops"}' }],
				stopReason: "stop",
			},
		];
		let parseCalls = 0;

		const taskPromise = runRetriedSidecarTask({
			name: "repair-task",
			model: { provider: "test", id: "noop" } as never,
			modelRequests: testModelRequests(),
			systemPrompt: "System",
			prompt: "Prompt",
			parse: (text) => {
				parseCalls += 1;
				if (parseCalls === 1) {
					// The model fixes its output on the correction pass.
					stateMessages = [
						{ role: "assistant", content: [{ type: "text", text: '{"ok":true}' }], stopReason: "stop" },
					];
					throw new Error("missing rationale key");
				}
				return text;
			},
			repair: () => "Return a JSON object with a 'rationale' key.",
		});

		await vi.advanceTimersByTimeAsync(2_000);
		await expect(taskPromise).resolves.toMatchObject({ output: '{"ok":true}' });
		expect(parseCalls).toBe(2);
		expect(seenPrompts).toHaveLength(2);
		expect(seenPrompts[0]).toBe("Prompt");
		expect(seenPrompts[1]).toBe("Prompt\n\nReturn a JSON object with a 'rationale' key.");

		// Now the model never corrects: the hint is applied once and the task still fails.
		vi.clearAllMocks();
		seenPrompts.length = 0;
		promptImpl = vi.fn<(input: string) => Promise<void>>(async (input) => {
			seenPrompts.push(input);
		});
		stateMessages = [{ role: "assistant", content: [{ type: "text", text: "bad" }], stopReason: "stop" }];
		let stubbornParseCalls = 0;

		const stubbornPromise = runRetriedSidecarTask({
			name: "repair-once-task",
			model: { provider: "test", id: "noop" } as never,
			modelRequests: testModelRequests(),
			systemPrompt: "System",
			prompt: "Prompt",
			parse: () => {
				stubbornParseCalls += 1;
				throw new Error("always bad");
			},
			repair: () => "fix it",
		});
		// Attach a handler synchronously: the second attempt rejects during the
		// fake-timer flush, before `expect().rejects` would otherwise attach one.
		const outcome = stubbornPromise.then(
			(result) => ({ ok: true as const, result }),
			(error: unknown) => ({ ok: false as const, error }),
		);

		await vi.advanceTimersByTimeAsync(2_000);
		const result = await outcome;
		if (result.ok) throw new Error("expected the task to fail after a single repair attempt");
		expect(result.error).toBeInstanceOf(Error);
		expect(stubbornParseCalls).toBe(2);
		expect(seenPrompts.filter((prompt) => prompt.includes("fix it"))).toHaveLength(1);
		vi.useRealTimers();
	});
});
