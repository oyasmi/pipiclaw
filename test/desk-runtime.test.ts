import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, type Mock, vi } from "vitest";
import { getBindingsPath, getDeskDir } from "../src/desk/paths.js";
import { createDeskRecord } from "../src/desk/registry.js";
import { DeskRuntime } from "../src/runtime/desk-runtime.js";
import { createTaskDocument } from "../src/tasks/create.js";
import { bindTestChannel, useTempDirs } from "./helpers/fixtures.js";

const tempDir = useTempDirs("pipiclaw-desk-runtime-");

function runtimeFor(workspaceDir: string) {
	const watchers: Array<{
		desk: string;
		start: Mock<() => void>;
		stop: Mock<() => void>;
		/** The desk each channel was bound to when this watcher started (and ran its recovery scan). */
		bindingsAtStart?: Record<string, string>;
	}> = [];
	const recover = vi.fn(async () => {});
	const send = vi.fn(async () => true);
	const busy = new Set<string>();
	let deskBusyReason: string | undefined;
	const releaseRunner = vi.fn(async (_channelId: string) => {});
	const onBindingChanged = vi.fn();
	const onActivated = vi.fn();
	const runtime = new DeskRuntime({
		workspaceDir,
		conversationKindOf: (channelId) =>
			channelId.startsWith("webapi:") ? "webapi" : channelId.startsWith("dingtalk:group:") ? "group" : "dm",
		recover,
		createWatcher: ({ desk }) => {
			const watcher: (typeof watchers)[number] = {
				desk,
				start: vi.fn(() => {
					watcher.bindingsAtStart = Object.fromEntries(
						Object.entries(runtime.bindingTable()).map(([channelId, binding]) => [channelId, binding.desk]),
					);
				}),
				stop: vi.fn(),
			};
			watchers.push(watcher);
			return watcher;
		},
		send,
		isChannelBusy: (channelId) => busy.has(channelId),
		isDeskBusy: () => deskBusyReason,
		releaseRunner,
		onBindingChanged,
		onActivated,
	});
	return {
		runtime,
		watchers,
		recover,
		send,
		busy,
		setDeskBusy: (reason: string | undefined) => {
			deskBusyReason = reason;
		},
		releaseRunner,
		onBindingChanged,
		onActivated,
	};
}

describe("DeskRuntime (spec 058, D6/D7)", () => {
	it("activates a bound desk — repair first, watcher with the services — and dormancy undoes it", async () => {
		// Failure caught: a dormant desk that keeps its watcher (background work nobody receives) or an
		// activated desk whose channels take traffic before their interrupted turns are repaired.
		const workspaceDir = tempDir();
		const conversation = await bindTestChannel(workspaceDir, "dingtalk:dm:1", "news");
		const { runtime, watchers, recover } = runtimeFor(workspaceDir);
		await runtime.load();
		await runtime.activateBound();

		expect(recover).toHaveBeenCalledWith([conversation]);
		expect(runtime.activeDesks().map((target) => target.desk)).toEqual(["news"]);
		expect(watchers).toHaveLength(0); // services not started yet
		runtime.startServices();
		expect(watchers.map((watcher) => watcher.desk)).toEqual(["news"]);
		expect(watchers[0]?.start).toHaveBeenCalledOnce();

		// Interleaved calls settle on the last one.
		await Promise.all([runtime.deactivate("news"), runtime.activate("news"), runtime.deactivate("news")]);
		expect(runtime.activeDesks()).toEqual([]);
		expect(watchers.every((watcher) => watcher.stop.mock.calls.length === 1)).toBe(true);

		// Hand-editing `desk.json` `cwd` on disk refreshes `resolve()` / `deskCwd()` on the next lookup,
		// and `/desk cwd` refuses to switch directories mid-flight while allowing idempotent same-cwd calls.
		const customRepo = join(workspaceDir, "repo-a");
		const altRepo = join(workspaceDir, "repo-b");
		mkdirSync(customRepo, { recursive: true });
		mkdirSync(altRepo, { recursive: true });
		const newsDir = getDeskDir(workspaceDir, "news");
		const rawRecord = JSON.parse(readFileSync(join(newsDir, "desk.json"), "utf8"));
		writeFileSync(join(newsDir, "desk.json"), `${JSON.stringify({ ...rawRecord, cwd: customRepo }, null, "\t")}\n`);
		expect(runtime.deskCwd("news")).toBe(customRepo);
		const resolved = runtime.resolve("dingtalk:dm:1");
		expect(resolved.kind === "bound" && resolved.conversation.cwd).toBe(customRepo);
	});

	it("sends a background notice only to a channel still bound to the notice's desk", async () => {
		// Failure caught (INV-5): a run, job or task of one desk reporting into a channel now bound to
		// another desk, or to none.
		const workspaceDir = tempDir();
		await bindTestChannel(workspaceDir, "dingtalk:dm:1", "news");
		const { runtime, send } = runtimeFor(workspaceDir);
		await runtime.load();

		await expect(runtime.sendFromDesk("news", "dingtalk:dm:1", "done")).resolves.toBe(true);
		await expect(runtime.sendFromDesk("other", "dingtalk:dm:1", "done")).resolves.toBe(false);
		await expect(runtime.sendFromDesk("news", "dingtalk:dm:unbound", "done")).resolves.toBe(false);
		expect(send).toHaveBeenCalledTimes(1);
		expect(send).toHaveBeenCalledWith("dingtalk:dm:1", "done");
	});
});

describe("DeskRuntime.bind (spec 058, D5)", () => {
	it("refuses without side effects, then rebinds: old runner released, old desk suspended or dormant", async () => {
		// Failure caught: a refused bind that still writes bindings or drops the runner; a release
		// failure that rolls back a committed binding; an old desk left active with no channel, or
		// its suspended work not reported; a target whose watcher starts (and skips this channel's
		// overdue one-shots as unbound) before the binding is committed.
		const workspaceDir = tempDir();
		await bindTestChannel(workspaceDir, "dingtalk:dm:1", "news");
		await bindTestChannel(workspaceDir, "dingtalk:dm:2", "news");
		createDeskRecord(workspaceDir, "lab", new Date());
		const newsDir = getDeskDir(workspaceDir, "news");
		await createTaskDocument({
			deskDir: newsDir,
			id: "weekly",
			input: { title: "Weekly", goal: "g", dod: "d" },
			channel: "dingtalk:dm:1",
		});
		mkdirSync(join(newsDir, "events"), { recursive: true });
		writeFileSync(
			join(newsDir, "events", "digest.json"),
			JSON.stringify({ type: "periodic", channelId: "dingtalk:dm:1", schedule: "0 9 * * *", text: "digest" }),
		);
		const { runtime, watchers, busy, setDeskBusy, releaseRunner, onBindingChanged, onActivated } =
			runtimeFor(workspaceDir);
		await runtime.load();
		await runtime.activateBound();
		runtime.startServices();
		const bindingsBefore = readFileSync(getBindingsPath(workspaceDir), "utf8");

		// `/desk cwd` refuses switching while a task step / lease is running, unless target matches current cwd.
		const nextRepo = join(workspaceDir, "next-repo");
		mkdirSync(nextRepo, { recursive: true });
		setDeskBusy("后台任务 `weekly` 正在执行当前步骤");
		await expect(runtime.cwd("dingtalk:dm:1", { cwd: newsDir })).resolves.toMatchObject({ kind: "ok" });
		await expect(runtime.cwd("dingtalk:dm:1", { cwd: nextRepo })).resolves.toMatchObject({ kind: "busy" });
		setDeskBusy(undefined);

		busy.add("dingtalk:dm:1");
		await expect(runtime.bind("dingtalk:dm:1", "lab")).resolves.toMatchObject({ kind: "busy" });
		busy.clear();
		await expect(runtime.bind("dingtalk:dm:1", "news")).resolves.toMatchObject({ kind: "same" });
		await expect(runtime.bind("dingtalk:dm:1", "nope")).resolves.toMatchObject({ kind: "unknown" });
		await expect(runtime.bind("dingtalk:dm:1", "-bad-")).resolves.toMatchObject({ kind: "invalid" });
		expect(readFileSync(getBindingsPath(workspaceDir), "utf8")).toBe(bindingsBefore);
		expect(releaseRunner).not.toHaveBeenCalled();

		releaseRunner.mockRejectedValueOnce(new Error("dispose failed"));
		await expect(runtime.bind("dingtalk:dm:1", "lab")).resolves.toEqual({
			kind: "bound",
			desk: "lab",
			previousDesk: "news",
			backgroundTasks: 1,
			suspendedEvents: 1,
		});
		expect(runtime.isBoundTo("dingtalk:dm:1", "lab")).toBe(true);
		expect(releaseRunner).toHaveBeenCalledWith("dingtalk:dm:1");
		expect(onBindingChanged).toHaveBeenCalledWith("dingtalk:dm:1");
		expect(onActivated).toHaveBeenCalledWith("lab");
		expect(runtime.activeDesks().map((target) => target.desk)).toEqual(["lab", "news"]);
		expect(watchers.find((watcher) => watcher.desk === "lab")?.bindingsAtStart?.["dingtalk:dm:1"]).toBe("lab");

		// Even when the last channel leaves `news`, `news` stays active while `weekly` is open,
		// warns about the retained background task, and goes dormant once `weekly` finishes (`reconcileActivity`).
		await expect(runtime.bind("dingtalk:dm:2", "lab")).resolves.toEqual({
			kind: "bound",
			desk: "lab",
			previousDesk: "news",
			backgroundTasks: 1,
		});
		expect(runtime.activeDesks().map((target) => target.desk)).toEqual(["lab", "news"]);

		// `/desk archive` refuses while open tasks or DingTalk bindings exist, then unbinds leaked TUI
		// conversations, stops events, and `/desk bind` (or `unarchive`) restores it.
		await expect(runtime.archive("dingtalk:dm:1", "default")).resolves.toEqual({ kind: "default" });
		await expect(runtime.archive("dingtalk:dm:1", "lab")).resolves.toEqual({ kind: "current_channel", desk: "lab" });
		await expect(runtime.archive("dingtalk:dm:1", "news")).resolves.toMatchObject({
			kind: "open_tasks",
			desk: "news",
			sampleId: "weekly",
		});
		rmSync(join(newsDir, "tasks", "weekly.md"));
		await runtime.reconcileActivity("news");
		expect(runtime.activeDesks().map((target) => target.desk)).toEqual(["lab"]);

		await runtime.bind("webapi:conv_leaked", "news");
		expect(runtime.isBoundTo("webapi:conv_leaked", "news")).toBe(true);
		await expect(runtime.archive("dingtalk:dm:1", "news")).resolves.toEqual({
			kind: "archived",
			desk: "news",
			unboundTerminals: 1,
			stoppedEvents: 1,
		});
		expect(runtime.boundDesk("webapi:conv_leaked")).toBeUndefined();
		expect(runtime.activeDesks().map((target) => target.desk)).toEqual(["lab"]);

		// What is on disk is what the next process starts from (archived `news` stays dormant on boot).
		const restarted = runtimeFor(workspaceDir).runtime;
		await restarted.load();
		await restarted.activateBound();
		expect(restarted.activeDesks().map((target) => target.desk)).toEqual(["lab"]);
		expect(restarted.isBoundTo("dingtalk:dm:1", "lab") && restarted.isBoundTo("dingtalk:dm:2", "lab")).toBe(true);

		await expect(restarted.bind("dingtalk:dm:1", "news")).resolves.toMatchObject({
			kind: "bound",
			desk: "news",
			unarchived: true,
		});
	});

	it("leaves the binding, the runner and the target's dormancy alone when the bindings write fails", async () => {
		// Failure caught: a bind that half-happens — the runner disposed or the target desk left
		// active while the channel still points at its old desk.
		const workspaceDir = tempDir();
		await bindTestChannel(workspaceDir, "dingtalk:dm:1", "news");
		createDeskRecord(workspaceDir, "lab", new Date());
		const { runtime, releaseRunner } = runtimeFor(workspaceDir);
		await runtime.load();
		await runtime.activateBound();
		// A directory where the file should be: the atomic rename onto it fails.
		const bindingsPath = getBindingsPath(workspaceDir);
		rmSync(bindingsPath);
		mkdirSync(join(bindingsPath, "blocker"), { recursive: true });

		await expect(runtime.bind("dingtalk:dm:1", "lab")).rejects.toThrow();
		expect(runtime.isBoundTo("dingtalk:dm:1", "news")).toBe(true);
		expect(releaseRunner).not.toHaveBeenCalled();
		expect(runtime.activeDesks().map((target) => target.desk)).toEqual(["news"]);
	});
});
