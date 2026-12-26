import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { applyRunnerRuntimePatch } from "../src/agent/session/runtime-control.js";
import { SessionRetryAttempt } from "../src/agent/session/session-adapter.js";
import { SessionResourceGate } from "../src/agent/session/session-resource-gate.js";
import * as log from "../src/log.js";

function createDeferred(): { promise: Promise<void>; resolve: () => void } {
	let resolve!: () => void;
	const promise = new Promise<void>((res) => {
		resolve = res;
	});
	return { promise, resolve };
}

describe("SessionResourceGate", () => {
	it("defers refresh requests until the active prompt completes, coalescing them into one reload", async () => {
		const reloadSessionResources = vi.fn(async () => {});
		const gate = new SessionResourceGate(reloadSessionResources);
		const promptDone = createDeferred();

		const promptPromise = gate.runPrompt(async () => {
			await Promise.all([gate.requestRefresh(), gate.requestRefresh(), gate.requestRefresh()]);
			expect(reloadSessionResources).not.toHaveBeenCalled();
			await promptDone.promise;
		});

		await Promise.resolve();
		expect(reloadSessionResources).not.toHaveBeenCalled();

		promptDone.resolve();
		await promptPromise;

		expect(reloadSessionResources).toHaveBeenCalledTimes(1);
		await gate.whenSettled();
		await gate.requestRefresh();
		expect(reloadSessionResources).toHaveBeenCalledTimes(2);
	});

	it("defers refresh while busy, drains re-deferred refreshes, orders next prompt behind reload, and survives failure", async () => {
		let busy = true;
		const reloadSessionResources = vi.fn(async () => {});
		const gate = new SessionResourceGate(reloadSessionResources, () => busy);

		await gate.requestRefresh();
		await gate.flushIfIdle();
		expect(reloadSessionResources).not.toHaveBeenCalled();

		busy = false;
		await gate.flushIfIdle();
		expect(reloadSessionResources).toHaveBeenCalledTimes(1);

		busy = true;
		await gate.requestRefresh();
		busy = false;
		const order: string[] = [];
		reloadSessionResources.mockImplementationOnce(async () => {
			order.push("reload");
		});
		await gate.runPrompt(async () => {
			order.push("prompt");
		});
		expect(order).toEqual(["reload", "prompt"]);

		const firstReload = createDeferred();
		let calls = 0;
		const order2: string[] = [];
		const gate2 = new SessionResourceGate(async () => {
			calls++;
			if (calls === 1) {
				gate2.deferRefresh();
				await firstReload.promise;
				order2.push("reload-1");
			} else {
				order2.push("reload-2");
			}
		});
		const inflight = gate2.requestRefresh();
		const waitingPrompt = gate2.runPrompt(async () => {
			order2.push("prompt");
		});
		firstReload.resolve();
		await Promise.all([inflight, waitingPrompt]);
		expect(order2).toEqual(["reload-1", "reload-2", "prompt"]);

		const warnSpy = vi.spyOn(log, "logWarn").mockImplementation(() => undefined);
		const failing = new SessionResourceGate(async () => {
			throw new Error("provider unreachable");
		});
		await failing.runPrompt(async () => {
			await failing.requestRefresh();
		});
		await failing.whenSettled();
		await expect(failing.runPrompt(async () => "ok")).resolves.toBe("ok");
		expect(warnSpy).toHaveBeenCalledWith("agent.session.resources_reload_failed", expect.any(String), {
			reason: "provider unreachable",
		});
		warnSpy.mockRestore();
	});
});

const error: AssistantMessage = {
	role: "assistant",
	content: [],
	api: "openai-completions",
	provider: "fixture",
	model: "fixture",
	stopReason: "error",
	errorMessage: "429",
	timestamp: 1,
	usage: {
		input: 10,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 10,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	},
};

let directory: string;
afterEach(() => {
	vi.restoreAllMocks();
	if (directory) rmSync(directory, { recursive: true, force: true });
});

function setupRetry() {
	directory = mkdtempSync(join(tmpdir(), "session-retry-"));
	const manager = SessionManager.open(join(directory, "session.jsonl"));
	manager.appendMessage({ role: "user", content: "same input", timestamp: 1 });
	manager.appendMessage({ ...error, stopReason: "stop", content: [{ type: "text", text: "old answer" }] });
	const session = { sessionManager: manager, refreshContext: vi.fn() };
	return { session, manager, attempt: new SessionRetryAttempt(session) };
}

describe("persistent retry admission", () => {
	it("rejects raw side effects even when omitted, and additional input or changed branches", () => {
		const { manager, attempt } = setupRetry();
		const origin = manager.getLeafId()!;
		manager.appendMessage({ role: "user", content: "same input", timestamp: 1 });
		const tool = manager.appendMessage({
			...error,
			content: [{ type: "toolCall", id: "t", name: "write", arguments: {} }],
		});
		manager.appendContextEdit(tool, null);
		expect(attempt.classify()).toBeNull();
		manager.branch(origin);
		manager.appendMessage({ role: "user", content: "same input", timestamp: 1 });
		manager.appendMessage(error);
		manager.appendMessage({ role: "user", content: "steer", timestamp: 1 });
		expect(attempt.classify()).toBeNull();
		manager.branch(origin);
		manager.appendMessage({ role: "user", content: "same input", timestamp: 1 });
		manager.appendMessage(error);
		expect(attempt.prepare()?.kind).toBe("failed-turn");
		manager.branch(origin);
		expect(attempt.classify()).toBeNull();
		manager.branch(manager.getBranch()[0]!.id);
		expect(attempt.classify()).toBeNull();
	});

	it("omits only this attempt by ID, is idempotent, and survives reopening without deleting raw usage", () => {
		const { manager, attempt } = setupRetry();
		const user = manager.appendMessage({ role: "user", content: "same input", timestamp: 1 });
		const failed = manager.appendMessage(error);
		expect(attempt.omitFailedContext()).toBe(true);
		expect(attempt.omitFailedContext()).toBe(true);
		const reopened = SessionManager.open(manager.getSessionFile()!);
		expect(
			reopened
				.getBranch()
				.filter((entry) => entry.type === "context_edit")
				.map((entry) => entry.targetId),
		).toEqual([user, failed]);
		expect(reopened.buildSessionContext().messages.filter((message) => message.role === "user")).toHaveLength(1);
		expect(reopened.getEntry(failed)).toMatchObject({ message: { usage: error.usage, stopReason: "error" } });
	});

	it("propagates partial append and refresh faults rather than authorizing cached-context reuse", () => {
		const { session, manager, attempt } = setupRetry();
		const user = manager.appendMessage({ role: "user", content: "same input", timestamp: 1 });
		manager.appendMessage(error);
		const append = manager.appendContextEdit.bind(manager);
		vi.spyOn(manager, "appendContextEdit").mockImplementation((id, replacement) => {
			if (id !== user) throw new Error("injected write failure");
			return append(id, replacement);
		});
		const refresh = vi.spyOn(session, "refreshContext");
		expect(() => attempt.omitFailedContext()).toThrow("injected write failure");
		expect(refresh).not.toHaveBeenCalled();
		vi.restoreAllMocks();
		vi.spyOn(session, "refreshContext").mockImplementation(() => {
			throw new Error("refresh fault");
		});
		expect(() => attempt.omitFailedContext()).toThrow("refresh fault");
	});
});

describe("applyRunnerRuntimePatch", () => {
	it("preserves activeModel and fallback state when switching model fails", async () => {
		const currentModel = { provider: "openai", id: "gpt-4o-mini", api: "openai-completions" };
		const nextModel = { provider: "openai", id: "gpt-4o", api: "openai-completions" };
		const refreshModel = vi.fn(async () => undefined);
		const clearFallbackState = vi.fn();
		const models = {
			activeModel: currentModel,
			clearFallbackState,
			setModelWithThinkingPreservation: vi.fn(async () => {
				throw new Error("switch rejected");
			}),
		};
		const host = {
			ensureSessionReady: async () => undefined,
			session: { model: currentModel },
			modelRuntime: { refresh: refreshModel },
			modelRegistry: { getAvailable: () => [currentModel, nextModel] },
		};
		await expect(
			applyRunnerRuntimePatch(host as never, models as never, {} as never, { model: "openai/gpt-4o" }),
		).rejects.toThrow("switch rejected");
		expect(models.activeModel).toBe(currentModel);
		expect(clearFallbackState).not.toHaveBeenCalled();
	});
});
