import type {
	AgentSession,
	ExtensionAPI,
	ModelRuntime,
	SessionBeforeCompactEvent,
} from "@earendil-works/pi-coding-agent";
import { SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SessionCompaction } from "../src/agent/session/compaction.js";
import { reduceSummaryPayloads, splitSummaryInput } from "../src/agent/session/compaction-input.js";
import { buildDeterministicFallbackCompaction, pruneOldToolResults } from "../src/agent/session/compaction-prune.js";
import {
	captureCompaction,
	compactionGain,
	estimateContext,
	snapshotInvalidation,
} from "../src/agent/session/compaction-snapshot.js";
import { COMPACTION_IDLE_TIMEOUT_MS, CompactionSummary } from "../src/agent/session/compaction-summary.js";
import { estimateIncomingMessageTokens, getPreventiveCompactionDecision } from "../src/agent/turn/context-budget.js";
import { createEmptyRunState } from "../src/agent/types.js";

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

describe("compaction deadline and stale requests", () => {
	it.each(["snapshot", "auth"])(
		"cancels blocked %s without falling back or starting a late provider request",
		async (phase) => {
			// New failure: SDK emit swallows hook exceptions; cancellation must explicitly forbid default inference.
			vi.useFakeTimers();
			let release!: () => void;
			const blocked = new Promise<void>((resolve) => {
				release = resolve;
			});
			const abort = new AbortController();
			const model = { id: "mock", provider: "mock", contextWindow: 200000 };
			const stream = vi.fn();
			const session = {
				model,
				messages: [],
				agent: { streamFunction: stream },
				abortCompaction: () => abort.abort(),
			} as unknown as AgentSession;
			const runtime = {
				getPhysicalModel: () => model,
				getAuth: async () => {
					if (phase === "auth") await blocked;
					return { auth: { apiKey: "offline" } };
				},
			} as unknown as ModelRuntime;
			let handler!: (event: SessionBeforeCompactEvent) => Promise<unknown>;
			const compaction = new SessionCompaction({
				conversation: { channelId: "dingtalk:dm:test" } as never,
				getSession: () => session,
				getRuntime: () => runtime,
				preserveMemory: async () => {
					if (phase === "snapshot") await blocked;
				},
				ledger: { record: vi.fn(), summarize: vi.fn() },
				getRunState: () => createEmptyRunState(),
			});
			compaction.createExtensionFactory()({
				on: (name: string, fn: typeof handler) => {
					if (name === "session_before_compact") handler = fn;
				},
			} as unknown as ExtensionAPI);
			const pending = handler({
				signal: abort.signal,
				reason: "manual",
				preparation: {},
			} as SessionBeforeCompactEvent);
			await vi.advanceTimersByTimeAsync(COMPACTION_IDLE_TIMEOUT_MS);
			await expect(pending).resolves.toEqual({ cancel: true });
			expect(compaction.canPrevent()).toBe(false);
			release();
			await vi.advanceTimersByTimeAsync(0);
			expect(stream).not.toHaveBeenCalled();
		},
	);
});

function backgroundHarness() {
	const manager = SessionManager.inMemory("/tmp");
	const user = (content: string) => manager.appendMessage({ role: "user", content, timestamp: 1 });
	user(`ORIGINAL_GOAL ${"中".repeat(20000)}`);
	user(`VERIFIED ${"文".repeat(20000)}`);
	user("RECENT_WORK");
	user("x".repeat(90000));
	// Oversized final result: the cut must move back to the assistant call, keeping the pair intact.
	manager.appendMessage({
		role: "assistant",
		content: [{ type: "toolCall", id: "large-read", name: "read", arguments: { path: "large.txt" } }],
		api: "openai-completions",
		provider: "mock",
		model: "mock",
		stopReason: "toolUse",
		timestamp: 2,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
	});
	manager.appendMessage({
		role: "toolResult",
		toolCallId: "large-read",
		toolName: "read",
		content: [{ type: "text", text: "R".repeat(120000) }],
		isError: false,
		timestamp: 3,
	});
	const session = {
		model: { provider: "mock", id: "mock", contextWindow: 200000 },
		sessionManager: manager,
		isIdle: true,
		settingsManager: SettingsManager.inMemory(),
		get messages() {
			return manager.buildSessionProjection().messages;
		},
		getContextUsage: () => ({
			tokens: manager.getBranch().some((entry) => entry.type === "compaction") ? null : 130000,
			contextWindow: 200000,
		}),
		refreshContext: vi.fn(),
		abort: vi.fn(async () => {}),
	} as unknown as AgentSession;
	let finish!: () => void;
	const gate = new Promise<void>((resolve) => {
		finish = resolve;
	});
	const generate = vi.spyOn(CompactionSummary.prototype, "generate").mockImplementation(async (_session, event) => {
		await gate;
		return {
			summary: "WORKING_CHECKPOINT",
			firstKeptEntryId: event.preparation.firstKeptEntryId,
			tokensBefore: 130000,
			details: { pipiclawSummary: 1 },
		} as Awaited<ReturnType<CompactionSummary["generate"]>>;
	});
	const fault = vi.fn((_session: AgentSession, error: unknown) => new Error("quarantined", { cause: error }));
	const compaction = new SessionCompaction({
		conversation: { channelId: "dingtalk:dm:test" } as never,
		getSession: () => session,
		getRuntime: () => ({}) as ModelRuntime,
		preserveMemory: async () => {},
		ledger: { record: vi.fn(), summarize: vi.fn() },
		getRunState: createEmptyRunState,
		onPersistenceFault: fault,
	});
	return {
		manager,
		user,
		session,
		generate,
		compaction,
		fault,
		ready: async () => {
			finish();
			await gate;
			await Promise.resolve();
		},
	};
}

describe("background compaction provenance and adoption", () => {
	it("continues input while inference is held, then preserves the appended tail and consumes the candidate once", async () => {
		// Regression: a background worker must never abort the live session or overwrite newer messages.
		const h = backgroundHarness();
		await h.compaction.beforePrompt(1);
		const tail = h.user("APPENDED_DURING_SUMMARY");
		await h.compaction.beforePrompt(1);
		expect(h.generate).toHaveBeenCalledOnce();
		expect(h.session.abort).not.toHaveBeenCalled();
		const waiting = h.compaction.beforePrompt(50000);
		await h.ready();
		await waiting;
		expect(
			h.manager
				.buildSessionProjection()
				.entries.some((entry) => entry.sourceEntry.id === tail && entry.messages.length > 0),
		).toBe(true);
		expect(h.manager.getBranch().filter((entry) => entry.type === "compaction")).toHaveLength(1);
		await h.compaction.beforePrompt(1);
		expect(h.session.refreshContext).toHaveBeenCalledOnce();
	});

	it.each(["edit", "model", "branch", "retire", "compaction"])(
		"discards a late candidate after %s changes its provenance",
		async (change) => {
			// Each transition invalidates a distinct part of the immutable-prefix proof.
			const h = backgroundHarness();
			await h.compaction.beforePrompt(1);
			const original = h.manager.getBranch();
			if (change === "edit") h.manager.appendContextEdit(original[0]!.id, null);
			if (change === "model") Object.assign(h.session.model!, { id: "other" });
			if (change === "branch") h.manager.branch(original[0]!.id);
			if (change === "retire") h.compaction.retire();
			if (change === "compaction") h.manager.appendCompaction("other", original.at(-1)!.id, 130000);
			await h.ready();
			await h.compaction.beforePrompt(1);
			expect(
				h.manager
					.getBranch()
					.filter((entry) => entry.type === "compaction" && entry.summary.includes("WORKING_CHECKPOINT")),
			).toHaveLength(0);
			expect(h.session.refreshContext).not.toHaveBeenCalled();
			h.compaction.retire();
		},
	);

	it("keeps the original context and cools down when tail growth makes the checkpoint ineffective", async () => {
		const h = backgroundHarness();
		await h.compaction.beforePrompt(1);
		h.user("z".repeat(600000));
		await h.ready();
		await h.compaction.beforePrompt(0);
		expect(h.manager.getBranch().some((entry) => entry.type === "compaction")).toBe(false);
		expect(h.compaction.canPrevent()).toBe(false);
		expect(h.generate).toHaveBeenCalledOnce();
	});

	it("quarantines a persistence failure before a partial SDK commit can be used by another request", async () => {
		const h = backgroundHarness();
		await h.compaction.beforePrompt(1);
		await h.ready();
		vi.spyOn(h.manager, "appendCompaction").mockImplementation(() => {
			throw new Error("ENOSPC");
		});
		await expect(h.compaction.beforePrompt(1)).rejects.toThrow("quarantined");
		expect(h.fault).toHaveBeenCalledOnce();
		expect(h.session.abort).toHaveBeenCalledOnce();
		expect(h.session.refreshContext).not.toHaveBeenCalled();
	});
});

describe("preventive compaction budget", () => {
	it("compacts before a large Chinese message pushes the context over the threshold", () => {
		const chinese = "中".repeat(12_000);
		expect(estimateIncomingMessageTokens(chinese)).toBe(12_000);
		expect(estimateIncomingMessageTokens("a".repeat(12_000))).toBe(3_000);

		const decision = getPreventiveCompactionDecision(74_000, estimateIncomingMessageTokens(chinese), 100_000);
		expect(decision.thresholdTokens).toBe(75_000);
		expect(decision.projectedTokens).toBe(86_000);
		expect(decision.shouldCompact).toBe(true);
		expect(
			getPreventiveCompactionDecision(10_000, estimateIncomingMessageTokens("你好"), 100_000).shouldCompact,
		).toBe(false);
	});
});

describe("compaction summary input splitting", () => {
	it("covers a large Chinese transcript across bounded chunks, including its middle", () => {
		const input = `ORIGINAL_GOAL ${"中".repeat(2000)} MIDDLE_CONSTRAINT ${"文".repeat(2000)} CURRENT_STATE`;
		const tool = {
			role: "toolResult" as const,
			toolCallId: "source-call",
			toolName: "read",
			content: [
				{ type: "text" as const, text: `FILE_HEAD ${"x".repeat(1200)}` },
				{ type: "text" as const, text: "y".repeat(1200) },
				{ type: "text" as const, text: `${"z".repeat(1200)} FAILURE_AT_END` },
			],
			isError: true,
			timestamp: 2,
		};
		const reduced = reduceSummaryPayloads(
			[{ role: "user", content: input, timestamp: 1 }, tool, { ...tool, toolCallId: "source-call-2" }],
			[],
			"/tmp/original.jsonl",
		);
		const chunks = splitSummaryInput(reduced, 5600, 200);
		expect(chunks.length).toBeGreaterThan(1);
		const all = JSON.stringify(chunks);
		expect(all).toContain("ORIGINAL_GOAL");
		expect(all).toContain("MIDDLE_CONSTRAINT");
		expect(all).toContain("CURRENT_STATE");
		expect(all).toContain("FAILURE_AT_END");
		expect(all).toContain("/tmp/original.jsonl");
		expect(all).toContain("sha256=");
		expect(all).toContain("Repeated payload");
		expect(tool.content.map((part) => part.text).join("\n").length).toBeGreaterThan(3600);
		expect(() =>
			splitSummaryInput([{ role: "user", content: "中".repeat(40000), timestamp: 1 }], 5600, 200),
		).toThrow();
	});

	it("aggressively reduces bulky tool outputs and messages when requested", () => {
		const tool = {
			role: "toolResult" as const,
			toolCallId: "t1",
			toolName: "read",
			content: [{ type: "text" as const, text: `HEAD_${"x".repeat(1000)}_TAIL` }],
			isError: false,
			timestamp: 1,
		};
		const user = {
			role: "user" as const,
			content: [
				{ type: "text" as const, text: `START_${"a".repeat(5000)}_END` },
				{ type: "image" as const, data: "B".repeat(50_000), mimeType: "image/png" },
			],
			timestamp: 2,
		};
		const reduced = reduceSummaryPayloads([tool, user], [], "/tmp/s.jsonl", "aggressive");
		const serialized = JSON.stringify(reduced);
		expect(serialized).toContain("HEAD_");
		expect(serialized).toContain("_TAIL");
		expect(serialized).toContain("Long message excerpted");
		expect(serialized).toContain("[Image omitted from summary input]");
		expect(serialized).not.toContain("B".repeat(1000));
		expect(serialized.length).toBeLessThan(5000);
	});
});

describe("semantic context estimation, tail context_edit, urgent gain, and multi-tier recovery", () => {
	it("excludes base64 image payloads, thinking signatures, and tool details from estimateContext", () => {
		const tokens = estimateContext([
			{
				role: "user",
				content: [
					{ type: "text", text: "look" },
					{ type: "image", data: "A".repeat(680_000), mimeType: "image/png" },
				],
				timestamp: 1,
			},
			{
				role: "assistant",
				content: [
					{ type: "thinking", thinking: "brief", thinkingSignature: "S".repeat(200_000) },
					{ type: "text", text: "done" },
				],
				api: "anthropic-messages",
				provider: "mock",
				model: "mock",
				stopReason: "stop",
				timestamp: 2,
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
			},
			{
				role: "toolResult",
				toolCallId: "c1",
				toolName: "edit",
				content: [{ type: "text", text: "ok" }],
				details: { patch: "D".repeat(100_000) },
				isError: false,
				timestamp: 3,
			},
		] as never[]);
		expect(tokens).toBeLessThan(2000);
		expect(tokens).toBeGreaterThan(1200);
	});

	it("preserves snapshot validity across tail context_edits targeting newer entries and accepts urgent gain below hard", () => {
		const h = backgroundHarness();
		const snapshot = captureCompaction(h.session)!;
		const failedId = h.user("NEW_FAILED_ATTEMPT");
		h.manager.appendContextEdit(failedId, null);
		expect(snapshotInvalidation(snapshot, h.session)).toBeUndefined();
		h.manager.appendContextEdit(snapshot.entries[0]!.id, null);
		expect(snapshotInvalidation(snapshot, h.session)).toBe("history-changed");

		// Fresh harness where retained tail exceeds soft (70% of hard) yet stays safely under hard.
		const h2 = backgroundHarness();
		const snap2 = captureCompaction(h2.session)!;
		const result = {
			summary: "URGENT_SUMMARY",
			firstKeptEntryId: snap2.preparation.firstKeptEntryId,
			tokensBefore: 130_000,
			details: { pipiclawSummary: 1 },
		};
		expect(compactionGain(snap2, result, "urgent").accepted).toBe(true);
	});

	it("falls through to foreground generation when a background candidate fails during session_before_compact", async () => {
		const h = backgroundHarness();
		await h.compaction.beforePrompt(1);
		// Force the background candidate to be invalidated after completion.
		const firstId = h.manager.getBranch()[0]!.id;
		let handler!: (event: SessionBeforeCompactEvent) => Promise<unknown>;
		h.compaction.createExtensionFactory()({
			on: (name: string, fn: typeof handler) => {
				if (name === "session_before_compact") handler = fn;
			},
		} as unknown as ExtensionAPI);
		h.manager.appendContextEdit(firstId, null);
		const snap = captureCompaction(h.session)!;
		const pending = handler({
			type: "session_before_compact",
			reason: "overflow",
			willRetry: true,
			branchEntries: snap.entries,
			preparation: snap.preparation,
			signal: new AbortController().signal,
		} as SessionBeforeCompactEvent);
		await h.ready();
		const outcome = await pending;
		expect(outcome).toMatchObject({ compaction: { summary: "WORKING_CHECKPOINT" } });
		expect(h.generate).toHaveBeenCalledTimes(2);
	});

	it("prunes older bulky tool results while protecting recent ones and applies deterministic fallback when LLM fails at hard budget", async () => {
		const manager = SessionManager.inMemory("/tmp");
		manager.appendMessage({ role: "user", content: "GOAL_KEEP_ME deploy cleanly", timestamp: 1 });
		for (let i = 0; i < 6; i++) {
			const callId = `call-${i}`;
			manager.appendMessage({
				role: "assistant",
				content: [{ type: "toolCall", id: callId, name: "read", arguments: { path: `f-${i}.ts` } }],
				api: "openai-completions",
				provider: "mock",
				model: "mock",
				stopReason: "toolUse",
				timestamp: 2 + i * 2,
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
			});
			manager.appendMessage({
				role: "toolResult",
				toolCallId: callId,
				toolName: "read",
				content: [{ type: "text", text: `PAYLOAD_${i}_${"z".repeat(4000)}` }],
				isError: false,
				timestamp: 3 + i * 2,
			});
		}
		const session = {
			model: { provider: "mock", id: "mock", contextWindow: 200_000 },
			sessionManager: manager,
			isIdle: true,
			settingsManager: SettingsManager.inMemory(),
			get messages() {
				return manager.buildSessionProjection().messages;
			},
			getContextUsage: () => ({ tokens: null, contextWindow: 200_000, percent: null }),
			refreshContext: vi.fn(),
			abort: vi.fn(async () => {}),
		} as unknown as AgentSession;

		const outcome = pruneOldToolResults(session, { keepRecentToolResults: 4, minCharsToPrune: 1200 });
		expect(outcome.prunedCount).toBe(2);
		expect(outcome.savedTokens).toBeGreaterThan(1500);
		const projectedText = JSON.stringify(manager.buildSessionProjection().messages);
		expect(projectedText).toContain("output cleared to free context");
		expect(projectedText).toContain("PAYLOAD_5_");
		expect(session.refreshContext).toHaveBeenCalledOnce();

		const snap = captureCompaction(session, { keepRecentTokens: 0 })!;
		const fallback = buildDeterministicFallbackCompaction(session, snap, "timed out after 90000ms");
		expect(fallback.summary).toContain("GOAL_KEEP_ME");
		expect(fallback.summary).toContain("session_search");
		expect(fallback.details).toMatchObject({
			fallbackDeterministic: true,
			readFiles: expect.arrayContaining(["f-0.ts"]),
		});
	});

	it("switches to fallback model and supports cache-warm compaction with transparent fallback on failure", async () => {
		const manager = SessionManager.inMemory("/tmp");
		manager.appendMessage({ role: "user", content: "CACHE_WARM_GOAL", timestamp: 1 });
		manager.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "working response" }],
			api: "anthropic-messages",
			provider: "mock",
			model: "primary",
			stopReason: "stop",
			timestamp: 2,
			usage: {
				input: 10,
				output: 10,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 20,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
		});
		manager.appendMessage({ role: "user", content: "TAIL_MSG", timestamp: 3 });

		const primary = {
			provider: "mock",
			id: "primary",
			api: "anthropic-messages",
			contextWindow: 200_000,
			maxTokens: 16_384,
			cost: { input: 1, output: 1, cacheRead: 0.1, cacheWrite: 1 },
		};
		const backup = {
			provider: "mock",
			id: "backup",
			api: "openai-completions",
			contextWindow: 200_000,
			maxTokens: 16_384,
			cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
		};
		const calls: Array<{ model: string; cacheRetention?: string; toolChoice?: string; maxTokens?: number }> = [];
		const makeStream = (text: string, stopReason = "stop") => {
			const msg = {
				role: "assistant" as const,
				content: [{ type: "text" as const, text }],
				stopReason,
				errorMessage: stopReason === "error" ? "503 unavailable" : undefined,
				api: "anthropic-messages",
				provider: "mock",
				model: "mock",
				timestamp: Date.now(),
				usage: {
					input: 10,
					output: 10,
					cacheRead: 5,
					cacheWrite: 0,
					totalTokens: 25,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
			};
			return {
				async *[Symbol.asyncIterator]() {
					yield { type: "text_delta", delta: text };
				},
				result: async () => msg,
			};
		};

		let mode: "warm-ok" | "fallback" = "warm-ok";
		const session = {
			model: primary,
			sessionManager: manager,
			settingsManager: SettingsManager.inMemory(),
			get messages() {
				return manager.buildSessionProjection().messages;
			},
			getContextUsage: () => ({ tokens: 1000, contextWindow: 200_000 }),
			agent: {
				state: { systemPrompt: "SYS", tools: [] },
				streamFunction: async (target: { id: string }, _ctx: unknown, opts?: Record<string, unknown>) => {
					calls.push({
						model: target.id,
						cacheRetention: opts?.cacheRetention as string | undefined,
						toolChoice: opts?.toolChoice as string | undefined,
						maxTokens: opts?.maxTokens as number | undefined,
					});
					if (mode === "warm-ok") return makeStream("## Goal\nWARM_OK");
					if (target.id === "primary") return makeStream("", "error");
					return makeStream("## Goal\nBACKUP_OK");
				},
			},
		} as unknown as AgentSession;
		const runtime = {
			getPhysicalModel: (provider: string, id: string) =>
				provider === "mock" && id === "primary"
					? primary
					: provider === "mock" && id === "backup"
						? backup
						: undefined,
			getAuth: async () => ({ auth: { apiKey: "offline" } }),
		} as unknown as ModelRuntime;
		const summary = new CompactionSummary({
			conversation: { channelId: "dingtalk:dm:test", desk: "default" } as never,
			getRuntime: () => runtime,
			preserveMemory: async () => {},
			resolveFallbackModel: async () => backup as never,
			ledger: { record: vi.fn(), summarize: vi.fn() },
		});
		const snap = captureCompaction(session, { keepRecentTokens: 0 })!;
		const warmRes = await summary.generate(session, {
			type: "session_before_compact",
			reason: "threshold",
			willRetry: false,
			branchEntries: snap.entries,
			preparation: snap.preparation,
			signal: new AbortController().signal,
		});
		expect(warmRes.summary).toContain("WARM_OK");
		expect(calls[0]).toMatchObject({
			model: "primary",
			cacheRetention: "short",
			toolChoice: "none",
			maxTokens: 12288,
		});

		calls.length = 0;
		mode = "fallback";
		const fallbackRes = await summary.generate(session, {
			type: "session_before_compact",
			reason: "threshold",
			willRetry: false,
			branchEntries: snap.entries,
			preparation: snap.preparation,
			signal: new AbortController().signal,
		});
		expect(fallbackRes.summary).toContain("BACKUP_OK");
		expect(calls.some((c) => c.model === "backup")).toBe(true);
	});
});
