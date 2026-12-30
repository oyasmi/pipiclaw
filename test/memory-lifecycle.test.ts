import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { preserveMemoryBeforeNewSession } from "../src/agent/maintenance-context.js";
import {
	drainBoundaryReflectWork,
	enqueueBoundaryReflectEntries,
	getBoundaryReflectStatus,
	hasBoundaryReflectWork,
	hasDueBoundaryReflectWork,
	requeueFailedBoundaryWork,
} from "../src/memory/boundary-work.js";
import { readMemoryMaintenanceState, updateMemoryMaintenanceState } from "../src/memory/maintenance-state.js";
import { useTempDirs } from "./helpers/fixtures.js";
import { testModelRequests } from "./helpers/model-requests.js";

vi.mock("../src/memory/reflect.js", () => ({ runReflect: vi.fn() }));
vi.mock("../src/memory/review-log.js", async (original) => ({
	...(await original<typeof import("../src/memory/review-log.js")>()),
	appendMemoryReviewLog: vi.fn(),
}));

import { MemoryLifecycle } from "../src/memory/lifecycle.js";
import { runReflect } from "../src/memory/reflect.js";
import { appendMemoryReviewLog } from "../src/memory/review-log.js";

const tempDir = useTempDirs("pipiclaw-boundary-work-");

const CONVERSATION = {
	desk: "news",
	deskDir: "/tmp/desk-news",
	cwd: "/tmp/desk-news",
	channelId: "dingtalk:dm:123",
	conversation: "dm-1",
	conversationDir: "/tmp/desk-news/conversations/dm-1",
};

const DEFAULT_REFLECT_RESULT = {
	skipped: false,
	condensed: false,
	journalAppended: 1,
	journalSkippedDuplicate: 0,
	added: ["x"],
	updated: [],
	deleted: [],
	touched: [],
	renamed: [],
	expiredProbation: [],
	rejected: [],
	discarded: [],
} as never;

beforeEach(() => {
	vi.mocked(runReflect).mockResolvedValue(DEFAULT_REFLECT_RESULT);
	vi.mocked(appendMemoryReviewLog).mockResolvedValue(undefined);
});

afterEach(() => {
	vi.useRealTimers();
	vi.resetAllMocks();
});

function createFakePi() {
	const handlers = new Map<string, (event: any) => Promise<void> | void>();
	return {
		api: {
			on(eventName: string, handler: (event: any) => Promise<void> | void) {
				handlers.set(eventName, handler);
			},
		},
		handlers,
	};
}

function createLifecycle(
	recordMemoryActivity?: ConstructorParameters<typeof MemoryLifecycle>[0]["recordMemoryActivity"],
) {
	return new MemoryLifecycle({
		conversation: CONVERSATION,
		workspaceDir: "/tmp",
		getMessages: () => [{ role: "assistant", content: "live state" }] as never[],
		getSessionEntries: () => [],
		getModel: () => ({ provider: "test", id: "noop" }) as never,
		modelRequests: testModelRequests(),
		recordMemoryActivity,
	});
}

describe("MemoryLifecycle", () => {
	it("contains boundary discovery I/O failures before they escape detached lifecycle work", async () => {
		// Regression: discovery used to reject outside the worker's catch, risking an unhandled rejection.
		const root = tempDir();
		const conversation = { ...CONVERSATION, deskDir: root };
		const appHomeDir = join(root, "app");
		await writeFile(join(root, ".memory-work"), "unavailable directory");
		await expect(
			drainBoundaryReflectWork({
				conversation,
				workspaceDir: root,
				appHomeDir,
				model: { provider: "test", id: "noop" } as never,
				modelRequests: testModelRequests(),
			}),
		).resolves.toBeUndefined();
		expect(runReflect).not.toHaveBeenCalled();
		expect((await readMemoryMaintenanceState(appHomeDir, conversation)).failureBackoffUntil).toBeTruthy();
	});

	it("persists compaction memory without waiting on inference and resumes the work after recreation", async () => {
		const root = tempDir();
		const conversation = { ...CONVERSATION, deskDir: root, conversationDir: join(root, "conversations/dm-1") };
		const entries = [
			{
				type: "message",
				id: "u1",
				message: { role: "user", content: `remember the deployment decision ${"中".repeat(16000)}`, timestamp: 1 },
			},
			{
				type: "message",
				id: "a1",
				message: {
					role: "assistant",
					content: [{ type: "text", text: `confirmed ${"文".repeat(1000)}` }],
					timestamp: 2,
				},
			},
			...Array.from({ length: 3 }, (_, index) => [
				{
					type: "message",
					id: `extra-u-${index}`,
					message: { role: "user", content: `BATCH-${index} ${"中".repeat(16000)}`, timestamp: 2 },
				},
				{
					type: "message",
					id: `extra-a-${index}`,
					message: { role: "assistant", content: [{ type: "text", text: "文".repeat(1000) }], timestamp: 2 },
				},
			]).flat(),
			{ type: "message", id: "keep", message: { role: "user", content: "continue", timestamp: 3 } },
		] as never[];
		const options = {
			conversation,
			workspaceDir: root,
			appHomeDir: join(root, "app"),
			getMessages: () => [],
			getSessionEntries: () => entries,
			getModel: () => ({ provider: "test", id: "noop" }) as never,
			modelRequests: testModelRequests(),
		};
		await mkdir(join(root, "memory-review.jsonl")); // Audit I/O must not make committed work fail.
		const lifecycle = new MemoryLifecycle(options);
		await lifecycle.prepareCompaction({
			branchEntries: entries,
			preparation: { firstKeptEntryId: "keep" },
			signal: new AbortController().signal,
		} as never);
		expect(runReflect).not.toHaveBeenCalled();
		expect(await hasBoundaryReflectWork(conversation)).toBe(true);
		const dir = join(root, ".memory-work", conversation.conversation);
		const file = (await readdir(dir)).find((name) => name.endsWith(".json"))!;
		const snapshot = await readFile(join(dir, file), "utf8");
		vi.mocked(runReflect).mockRejectedValueOnce(new Error("provider unavailable"));
		const baseNow = Date.now();
		const nowSpy = vi.spyOn(Date, "now").mockReturnValue(baseNow);
		try {
			await new MemoryLifecycle(options).resumeBoundaryReflect();
			expect(await hasBoundaryReflectWork(conversation)).toBe(true);
			// Failed work remains pending during per-item backoff; no captured closure is needed to retry later.
			await new MemoryLifecycle(options).resumeBoundaryReflect();
			expect(runReflect).toHaveBeenCalledOnce();
			nowSpy.mockReturnValue(baseNow + 61_000);
			await new MemoryLifecycle(options).resumeBoundaryReflect();
		} finally {
			nowSpy.mockRestore();
		}
		expect(runReflect).toHaveBeenCalledTimes(2);
		expect(vi.mocked(runReflect).mock.calls[0]![0].messages).toHaveLength(2);
		expect(await hasBoundaryReflectWork(conversation)).toBe(true);
		expect((await readMemoryMaintenanceState(options.appHomeDir, conversation)).failureBackoffUntil).toBeNull();
		await rm(join(root, "memory-review.jsonl"), { recursive: true });
		const progressed = await readFile(join(dir, file), "utf8");
		// A late enqueue cannot replace a partially consumed snapshot; a newer global cursor
		// must neither erase its remaining batches nor be regressed by this older work.
		await lifecycle.prepareCompaction({
			branchEntries: entries,
			preparation: { firstKeptEntryId: "keep" },
			signal: new AbortController().signal,
		} as never);
		expect(await readFile(join(dir, file), "utf8")).toBe(progressed);
		await updateMemoryMaintenanceState(options.appHomeDir, conversation, (state) => ({
			...state,
			lastReflectedEntryId: "later-session-entry",
		}));
		for (let index = 0; index < 3; index++) await new MemoryLifecycle(options).resumeBoundaryReflect();
		expect(runReflect).toHaveBeenCalledTimes(5);
		expect(await hasBoundaryReflectWork(conversation)).toBe(false);
		expect((await readMemoryMaintenanceState(options.appHomeDir, conversation)).lastReflectedEntryId).toBe(
			"later-session-entry",
		);
		const audit = await readFile(join(root, "memory-review.jsonl"), "utf8");
		expect(audit).not.toContain("BATCH-");
		// A late/replayed enqueue cannot resurrect a completed operation.
		await writeFile(join(dir, file), snapshot);
		await new MemoryLifecycle(options).resumeBoundaryReflect();
		expect(runReflect).toHaveBeenCalledTimes(5);
	});

	it("persists a new-session switch before returning, without waiting for inference", async () => {
		const root = tempDir();
		const conversation = { ...CONVERSATION, deskDir: root };
		let release!: () => void;
		let arrived!: () => void;
		const called = new Promise<void>((resolve) => {
			arrived = resolve;
		});
		vi.mocked(runReflect).mockImplementation(
			() =>
				new Promise((resolve) => {
					release = () => resolve(DEFAULT_REFLECT_RESULT);
					arrived();
				}),
		);
		const entries = [
			{ type: "message", id: "u", message: { role: "user", content: "Remember the release window", timestamp: 1 } },
			{
				type: "message",
				id: "a",
				message: { role: "assistant", content: [{ type: "text", text: "Confirmed" }], timestamp: 2 },
			},
		] as never[];
		const lifecycle = new MemoryLifecycle({
			conversation,
			workspaceDir: root,
			appHomeDir: join(root, "app"),
			getMessages: () => [],
			getSessionEntries: () => entries,
			getModel: () => ({ provider: "test", id: "noop" }) as never,
			modelRequests: testModelRequests(),
		});
		const fakePi = createFakePi();
		lifecycle.createExtensionFactory()(fakePi.api as never);
		await fakePi.handlers.get("session_before_switch")?.({ reason: "new" });
		expect(runReflect).not.toHaveBeenCalled();
		expect(await hasBoundaryReflectWork(conversation)).toBe(true);
		entries.length = 0; // The outgoing SDK session can now be discarded.
		const drain = lifecycle.resumeBoundaryReflect();
		await called;
		expect(await hasBoundaryReflectWork(conversation)).toBe(true);
		release();
		await drain;
		expect(await hasBoundaryReflectWork(conversation)).toBe(false);
		expect(vi.mocked(runReflect).mock.calls[0][0].messages).toHaveLength(2);
	});

	it("flushes pending durable memory on shutdown only when activity was recorded", async () => {
		const active = createLifecycle();
		active.noteCompletedAssistantTurn();
		await active.flushForShutdown();
		expect(runReflect).toHaveBeenCalledTimes(1);

		const toolOnly = createLifecycle();
		toolOnly.noteToolCall();
		await toolOnly.flushForShutdown();
		expect(runReflect).toHaveBeenCalledTimes(2);

		const idle = createLifecycle();
		await idle.flushForShutdown();
		expect(runReflect).toHaveBeenCalledTimes(2);
	});

	it("isolates poisoned snapshots, strips base64 images, preserves tool anchors, and fails open on corrupt /new", async () => {
		const root = tempDir();
		const appHomeDir = join(root, "app");
		const conversation = { ...CONVERSATION, deskDir: root, conversationDir: join(root, "conversations/dm-1") };
		const poisonEntries = [
			{ type: "message", id: "p-u", message: { role: "user", content: "POISON_FACT", timestamp: 1 } },
			{
				type: "message",
				id: "p-a",
				message: { role: "assistant", content: [{ type: "text", text: "ok" }], timestamp: 2 },
			},
		] as never[];
		const goodEntries = [
			{
				type: "message",
				id: "g-u",
				message: {
					role: "user",
					content: [
						{ type: "text", text: "GOOD_FACT" },
						{ type: "image", data: "X".repeat(60_000), mimeType: "image/png" },
					],
					timestamp: 3,
				},
			},
			{
				type: "message",
				id: "g-t",
				message: {
					role: "toolResult",
					toolCallId: "tc1",
					toolName: "read",
					content: [{ type: "text", text: "config lives at /srv/app/config.yaml on port 8443" }],
					isError: false,
					timestamp: 4,
				},
			},
			{
				type: "message",
				id: "g-a",
				message: { role: "assistant", content: [{ type: "text", text: "noted" }], timestamp: 5 },
			},
		] as never[];

		await enqueueBoundaryReflectEntries(conversation, poisonEntries);
		await enqueueBoundaryReflectEntries(conversation, goodEntries);
		const dir = join(root, ".memory-work", conversation.conversation);
		const files = (await readdir(dir)).filter((name) => name.endsWith(".json"));
		expect(files).toHaveLength(2);
		for (const file of files) {
			const raw = await readFile(join(dir, file), "utf8");
			expect(raw).not.toContain("X".repeat(1000));
		}

		let now = 1_000_000;
		vi.mocked(runReflect).mockImplementation(async (input) => {
			if (JSON.stringify(input.messages).includes("POISON_FACT")) {
				throw new Error("persistent 500 error");
			}
			expect(input.extraProvenance).toEqual(expect.arrayContaining(["/srv/app/config.yaml"]));
			return DEFAULT_REFLECT_RESULT;
		});

		await drainBoundaryReflectWork({
			conversation,
			workspaceDir: root,
			appHomeDir,
			model: { provider: "test", id: "noop" } as never,
			modelRequests: testModelRequests(),
			maxBatches: 2,
			now: () => now,
		});
		// Good snapshot finished even though poison snapshot failed.
		const afterFirst = await getBoundaryReflectStatus(conversation, now);
		expect(afterFirst).toMatchObject({ pending: 1, due: 0, backedOff: 1, failed: 0 });
		expect(await hasDueBoundaryReflectWork(conversation, now)).toBe(false);

		// Drive remaining 3 attempts until quarantined into failed/.
		for (let i = 0; i < 3; i++) {
			now += 20 * 60_000;
			await drainBoundaryReflectWork({
				conversation,
				workspaceDir: root,
				appHomeDir,
				model: { provider: "test", id: "noop" } as never,
				modelRequests: testModelRequests(),
				now: () => now,
			});
		}
		expect(await getBoundaryReflectStatus(conversation, now)).toMatchObject({ pending: 0, failed: 1 });
		expect(await requeueFailedBoundaryWork(conversation)).toEqual({ requeuedFailed: 1, resetPending: 0 });
		expect(await getBoundaryReflectStatus(conversation, now)).toMatchObject({ pending: 1, due: 1, failed: 0 });

		// Corrupt session JSONL must not prevent /new from proceeding.
		await mkdir(conversation.conversationDir, { recursive: true });
		await writeFile(join(conversation.conversationDir, "context.jsonl"), "{corrupt", "utf8");
		await expect(preserveMemoryBeforeNewSession(conversation)).resolves.toBeUndefined();
	});
});
