import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearDetachedMaintenanceCache, loadDetachedMaintenanceContext } from "../src/agent/maintenance-context.js";
import { PipiclawSettingsManager } from "../src/config/settings.js";
import { shouldRunReflect } from "../src/memory/maintenance-gates.js";
import type { MemoryMaintenanceState } from "../src/memory/maintenance-state.js";
import { updateMemoryMaintenanceState } from "../src/memory/maintenance-state.js";
import { MemoryMaintenanceScheduler } from "../src/memory/scheduler.js";
import { formatLocalTime } from "../src/shared/local-time.js";
import { testConversation, useTempDirs } from "./helpers/fixtures.js";

const createTempDir = useTempDirs("pipiclaw-maintenance-scheduler-");

function maintenanceSettings(enabled = true) {
	return {
		enabled,
		minIdleMinutesBeforeLlmWork: 10,
		reflectIntervalMinutes: 20,
		failureBackoffMinutes: 30,
	};
}

/** Bound conversations of an active desk, as the runtime would inject them (spec 058, D12). */
function conv(channelId: string) {
	const index = channelId.slice(channelId.lastIndexOf("_") + 1);
	return {
		desk: "news",
		deskDir: "/tmp/desk-news",
		cwd: "/tmp/desk-news",
		channelId,
		conversation: `dm-${index}`,
		conversationDir: `/tmp/desk-news/conversations/dm-${index}`,
	};
}

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

describe("memory maintenance scheduler", () => {
	it("does not request runtime context when disabled", async () => {
		const root = createTempDir();
		const getRuntimeContext = vi.fn(async () => null);
		const syncSearchIndex = vi.fn(async () => {});
		const scheduler = new MemoryMaintenanceScheduler({
			syncSearchIndex,
			appHomeDir: join(root, "app"),
			getConversations: () => [
				conv("dingtalk:dm:1"),
				conv("dingtalk:dm:2"),
				{ ...conv("dingtalk:dm:3"), desk: "other", deskDir: join(root, "desk-other") },
			],
			getRuntimeContext,
			isChannelActive: () => false,
			getSettings: () => ({ memoryMaintenance: maintenanceSettings(false) }),
		});

		await scheduler.runOnce();
		expect(getRuntimeContext).not.toHaveBeenCalled();
		expect(syncSearchIndex).toHaveBeenCalledTimes(2);
		expect(syncSearchIndex).toHaveBeenCalledWith({
			appHomeDir: join(root, "app"),
			desk: "news",
			deskDir: "/tmp/desk-news",
		});
		expect(syncSearchIndex).toHaveBeenCalledWith({
			appHomeDir: join(root, "app"),
			desk: "other",
			deskDir: join(root, "desk-other"),
		});
	});

	it("reflects one channel per tick", async () => {
		const root = createTempDir();
		const appHomeDir = join(root, "app");
		await updateMemoryMaintenanceState(appHomeDir, conv("dingtalk:dm:1"), (state) => ({ ...state, dirty: true }));
		await updateMemoryMaintenanceState(appHomeDir, conv("dingtalk:dm:2"), (state) => ({ ...state, dirty: true }));
		const getRuntimeContext = vi.fn(async () => null);
		const scheduler = new MemoryMaintenanceScheduler({
			syncSearchIndex: async () => {},
			appHomeDir,
			getConversations: () => [conv("dingtalk:dm:1"), conv("dingtalk:dm:2")],
			getRuntimeContext,
			isChannelActive: () => false,
			getSettings: () => ({
				memoryMaintenance: {
					...maintenanceSettings(true),
				},
			}),
		});

		await scheduler.runOnce();
		expect(getRuntimeContext).toHaveBeenCalledTimes(1);
	});

	it("skips active channels in the ring", async () => {
		const root = createTempDir();
		const appHomeDir = join(root, "app");
		for (const id of ["dingtalk:dm:1", "dingtalk:dm:2", "dingtalk:dm:3"]) {
			await updateMemoryMaintenanceState(appHomeDir, conv(id), (state) => ({ ...state, dirty: true }));
		}
		const getRuntimeContext = vi.fn(async () => null);
		const scheduler = new MemoryMaintenanceScheduler({
			syncSearchIndex: async () => {},
			appHomeDir,
			getConversations: () => [conv("dingtalk:dm:1"), conv("dingtalk:dm:2"), conv("dingtalk:dm:3")],
			getRuntimeContext,
			isChannelActive: (channelId) => channelId === "dingtalk:dm:1",
			getSettings: () => ({
				memoryMaintenance: {
					...maintenanceSettings(true),
				},
			}),
		});

		await scheduler.runOnce();
		expect(getRuntimeContext).toHaveBeenCalledTimes(1);
		expect(getRuntimeContext).toHaveBeenCalledWith(conv("dingtalk:dm:2"));
	});

	it("skips channels with nothing due without requesting runtime context", async () => {
		const root = createTempDir();
		const appHomeDir = join(root, "app");
		const now = new Date("2026-04-19T12:00:00.000Z");

		// dingtalk:dm:1 has already reflected within its interval and is clean: reflect could not possibly
		// be due, so the cheap pre-check should skip it without touching the runtime.
		await updateMemoryMaintenanceState(appHomeDir, conv("dingtalk:dm:1"), (state) => ({
			...state,
			dirty: false,
			lastReflectAt: formatLocalTime(now),
		}));
		// dingtalk:dm:2 is dirty with no prior reflect, so it is a candidate.
		await updateMemoryMaintenanceState(appHomeDir, conv("dingtalk:dm:2"), (state) => ({ ...state, dirty: true }));

		const getRuntimeContext = vi.fn(async () => null);
		const scheduler = new MemoryMaintenanceScheduler({
			syncSearchIndex: async () => {},
			appHomeDir,
			getConversations: () => [conv("dingtalk:dm:1"), conv("dingtalk:dm:2")],
			getRuntimeContext,
			isChannelActive: () => false,
			getSettings: () => ({
				memoryMaintenance: { ...maintenanceSettings(true) },
			}),
		});

		await scheduler.runOnce(now);
		expect(getRuntimeContext).toHaveBeenCalledTimes(1);
		expect(getRuntimeContext).toHaveBeenCalledWith(conv("dingtalk:dm:2"));
	});

	it("starts and stops an idempotent interval regardless of the enabled setting", async () => {
		vi.useFakeTimers();
		const root = createTempDir();
		let enabled = false;
		const getRuntimeContext = vi.fn(async () => null);
		const scheduler = new MemoryMaintenanceScheduler({
			syncSearchIndex: async () => {},
			appHomeDir: join(root, "app"),
			getConversations: () => [conv("dingtalk:dm:1")],
			getRuntimeContext,
			isChannelActive: () => false,
			getSettings: () => ({
				memoryMaintenance: maintenanceSettings(enabled),
			}),
			intervalMs: 1000,
		});
		const runOnce = vi.spyOn(scheduler, "runOnce").mockResolvedValue(undefined);

		// Starting while disabled now still arms the timer; runOnce itself is the enabled gate.
		scheduler.start();
		await vi.advanceTimersByTimeAsync(1000);
		expect(runOnce).toHaveBeenCalledTimes(1);

		// Flipping the setting on at runtime (no restart) takes effect on the next tick.
		enabled = true;
		scheduler.start();
		await vi.advanceTimersByTimeAsync(1000);
		expect(runOnce).toHaveBeenCalledTimes(2);

		scheduler.stop();
		await vi.advanceTimersByTimeAsync(1000);
		expect(runOnce).toHaveBeenCalledTimes(2);
		scheduler.stop();
	});
});

describe("shouldRunReflect", () => {
	const now = new Date("2026-04-19T01:00:00.000Z");
	const state: MemoryMaintenanceState = {
		channelId: "dingtalk:dm:1",
		dirty: true,
		eligibleAfter: "2026-04-19T00:00:00.000Z",
		failureBackoffUntil: null,
	};
	const maintenance = maintenanceSettings();
	const material = (hasNewEntry: boolean, hasMeaningfulExchange: boolean) => () => ({
		hasNewEntry,
		hasMeaningfulExchange,
	});

	it("denies locally before material is ever evaluated", () => {
		const spy = vi.fn(material(true, true));
		expect(
			shouldRunReflect({
				now,
				state: { ...state, dirty: false },
				maintenance,
				channelActive: false,
				material: spy,
			}),
		).toMatchObject({ allowed: false, skipReason: "clean" });
		expect(shouldRunReflect({ now, state, maintenance, channelActive: true, material: spy })).toMatchObject({
			allowed: false,
			skipReason: "channel-active",
		});
		expect(
			shouldRunReflect({
				now,
				state: { ...state, eligibleAfter: "2026-04-19T02:00:00.000Z" },
				maintenance,
				channelActive: false,
				material: spy,
			}),
		).toMatchObject({ allowed: false, skipReason: "not-idle-yet" });
		expect(
			shouldRunReflect({
				now,
				state: { ...state, failureBackoffUntil: "2026-04-19T02:00:00.000Z" },
				maintenance,
				channelActive: false,
				material: spy,
			}),
		).toMatchObject({ allowed: false, skipReason: "backoff-active" });
		expect(
			shouldRunReflect({
				now,
				state: { ...state, lastReflectAt: "2026-04-19T00:55:00.000Z" },
				maintenance,
				channelActive: false,
				material: spy,
			}),
		).toMatchObject({ allowed: false, skipReason: "interval-not-elapsed" });
		expect(spy).not.toHaveBeenCalled();
	});

	it("checks material only after the cheap gates pass", () => {
		expect(
			shouldRunReflect({ now, state, maintenance, channelActive: false, material: material(false, true) }),
		).toMatchObject({ allowed: false, skipReason: "no-new-entry" });
		expect(
			shouldRunReflect({ now, state, maintenance, channelActive: false, material: material(true, false) }),
		).toMatchObject({ allowed: false, skipReason: "no-meaningful-exchange" });
		expect(
			shouldRunReflect({ now, state, maintenance, channelActive: false, material: material(true, true) }),
		).toMatchObject({ allowed: true });
	});
});

describe("loadDetachedMaintenanceContext", () => {
	beforeEach(() => {
		clearDetachedMaintenanceCache();
	});

	const writeTranscript = (deskDir: string): void => {
		const dir = testConversation(deskDir).conversationDir;
		const manager = SessionManager.open(join(dir, "context.jsonl"), dir);
		manager.appendMessage({ role: "user", content: "请记住我喜欢简洁回复", timestamp: Date.now() } as never);
		manager.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "好的，已记录。" }],
			stopReason: "stop",
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet-4-5",
			usage: {
				input: 1,
				output: 1,
				cacheRead: 0,
				cacheWrite: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
		} as never);
	};

	const makeOptions = (appHomeDir: string, deskDir: string) => ({
		conversation: testConversation(deskDir, { channelId: "dingtalk:dm:cold" }),
		workspaceDir: appHomeDir,
		authConfigPath: join(appHomeDir, "auth.json"),
		modelsConfigPath: join(appHomeDir, "models.json"),
		settingsManager: new PipiclawSettingsManager(appHomeDir),
	});

	it("returns null when there is no persisted or unreadable transcript", async () => {
		const appHomeDir = createTempDir();
		await expect(loadDetachedMaintenanceContext(makeOptions(appHomeDir, createTempDir()))).resolves.toBeNull();

		const corruptDir = createTempDir();
		writeFileSync(join(testConversation(corruptDir).conversationDir, "context.jsonl"), "not json at all\n{", "utf-8");
		await expect(loadDetachedMaintenanceContext(makeOptions(appHomeDir, corruptDir))).resolves.toBeNull();
	});

	it("reuses the cached transcript while context.jsonl is unchanged", async () => {
		const appHomeDir = createTempDir();
		const deskDir = createTempDir();
		writeTranscript(deskDir);

		const openSpy = vi.spyOn(SessionManager, "open");
		const first = await loadDetachedMaintenanceContext(makeOptions(appHomeDir, deskDir));
		expect(first?.conversation.channelId).toBe("dingtalk:dm:cold");
		expect(first?.messages().length).toBeGreaterThanOrEqual(2);
		expect(first?.sessionEntries().length).toBeGreaterThanOrEqual(2);
		expect(first?.model.id).toBeTruthy();
		expect(first?.settings.memoryMaintenance).toBeDefined();
		const opensAfterInitialRead = openSpy.mock.calls.length;
		expect(opensAfterInitialRead).toBeGreaterThan(0);
		const second = await loadDetachedMaintenanceContext(makeOptions(appHomeDir, deskDir));
		expect(openSpy).toHaveBeenCalledTimes(opensAfterInitialRead);
		expect(second?.sessionEntries().map((entry) => entry.id)).toEqual(
			first?.sessionEntries().map((entry) => entry.id),
		);

		const dir = testConversation(deskDir).conversationDir;
		const manager = SessionManager.open(join(dir, "context.jsonl"), dir);
		const opensBeforeInvalidationRead = openSpy.mock.calls.length;
		manager.appendMessage({ role: "user", content: "再补一句", timestamp: Date.now() } as never);
		const third = await loadDetachedMaintenanceContext(makeOptions(appHomeDir, deskDir));
		expect(openSpy).toHaveBeenCalledTimes(opensBeforeInvalidationRead + 1);
		expect(third?.sessionEntries().length).toBeGreaterThan(first?.sessionEntries().length ?? 0);
	});
});
