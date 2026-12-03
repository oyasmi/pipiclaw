import { existsSync, readdirSync, readFileSync, utimesSync, writeFileSync } from "fs";
import { join } from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WakeEvent } from "../src/channel/channel-event.js";
import { handleEventsCommand } from "../src/events/commands.js";
import type { EventAction, EventsWatcherOptions } from "../src/events/types.js";
import { EventsWatcher } from "../src/events/watcher.js";
import type { ExecOptions, ExecResult, Executor } from "../src/executor.js";
import * as log from "../src/log.js";
import { DurableDispatchService } from "../src/runtime/durable-dispatch.js";
import { useTempDirs } from "./helpers/fixtures.js";

const createTempDir = useTempDirs("pipiclaw-events-");

function getEventsWatcherPrivateApi(watcher: EventsWatcher): {
	parseEvent(content: string, filename: string): unknown;
	handleOneShot(
		filename: string,
		event: { type: "one-shot"; channelId: string; text: string; at: string },
	): Promise<void>;
	handlePeriodic(
		filename: string,
		event: { type: "periodic"; channelId: string; text: string; schedule: string },
	): void;
	scanExisting(): Promise<void>;
	started: boolean;
	crons: Map<string, { options: { protect?: boolean; catch?: boolean } }>;
	handleFile(filename: string): Promise<void>;
	sleep(ms: number): Promise<void>;
	execute(
		filename: string,
		event: {
			type: "one-shot" | "periodic";
			channelId: string;
			text?: string;
			task?: unknown;
			at?: string;
			schedule?: string;
			preAction?: EventAction;
		},
		deleteAfter?: boolean,
		occurrence?: Date,
	): Promise<void>;
	runPreAction(action: EventAction, filename: string): Promise<void>;
} {
	return watcher as unknown as {
		parseEvent(content: string, filename: string): unknown;
		handleOneShot(
			filename: string,
			event: { type: "one-shot"; channelId: string; text: string; at: string },
		): Promise<void>;
		handlePeriodic(
			filename: string,
			event: { type: "periodic"; channelId: string; text: string; schedule: string },
		): void;
		scanExisting(): Promise<void>;
		started: boolean;
		crons: Map<string, { options: { protect?: boolean; catch?: boolean } }>;
		handleFile(filename: string): Promise<void>;
		sleep(ms: number): Promise<void>;
		execute(
			filename: string,
			event: {
				type: "one-shot" | "periodic";
				channelId: string;
				text?: string;
				task?: unknown;
				at?: string;
				schedule?: string;
				preAction?: EventAction;
			},
			deleteAfter?: boolean,
		): Promise<void>;
		runPreAction(action: EventAction, filename: string): Promise<void>;
	};
}

class FakeBot {
	public readonly events: WakeEvent[] = [];

	constructor(private readonly enqueueResult: boolean = true) {}

	enqueueEvent(event: WakeEvent): boolean {
		this.events.push(event);
		return this.enqueueResult;
	}
}

function createMockExecutor(execImpl?: (command: string, options?: ExecOptions) => Promise<ExecResult>): Executor {
	return {
		exec:
			execImpl ??
			(async (command: string, options?: ExecOptions): Promise<ExecResult> => {
				switch (command) {
					case "true":
						return { stdout: "", stderr: "", code: 0 };
					case "false":
						return { stdout: "", stderr: "", code: 1 };
					case "sleep 30":
						if ((options?.timeout ?? Number.POSITIVE_INFINITY) < 30) {
							throw new Error(`Command timed out after ${options?.timeout} seconds`);
						}
						return { stdout: "", stderr: "", code: 0 };
					case "/nonexistent/binary/xyz":
						throw new Error("spawn ENOENT");
					default:
						return { stdout: "", stderr: "", code: 0 };
				}
			}),
	};
}

function createWatcher(
	dir: string,
	bot: FakeBot = new FakeBot(),
	executor: Executor = createMockExecutor(),
	guardConfig?: {
		enabled: boolean;
		additionalDenyPatterns: string[];
		allowPatterns: string[];
		blockObfuscation: boolean;
	},
	historyPath?: string,
	spawnTask?: EventsWatcherOptions["spawnTask"],
	isBound: EventsWatcherOptions["isBound"] = () => true,
	isReachable: EventsWatcherOptions["isReachable"] = () => true,
	isTasksEnabled?: EventsWatcherOptions["isTasksEnabled"],
): EventsWatcher {
	return new EventsWatcher(dir, bot, executor, guardConfig, {
		desk: "news",
		isBound,
		isReachable,
		...(isTasksEnabled ? { isTasksEnabled } : {}),
		historyPath,
		spawnTask,
	});
}

function readHistory(historyPath: string): Array<Record<string, unknown>> {
	const content = readFileSync(historyPath, "utf-8").trim();
	return content ? content.split("\n").map((line) => JSON.parse(line) as Record<string, unknown>) : [];
}

beforeEach(() => {
	vi.useFakeTimers();
});

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

describe("EventsWatcher", () => {
	it("bounds startup restoration concurrency", async () => {
		const dir = createTempDir();
		for (let i = 0; i < 9; i++) {
			writeFileSync(join(dir, `event-${i}.json`), "{}");
		}
		const watcher = createWatcher(dir);
		const privateApi = getEventsWatcherPrivateApi(watcher);
		let active = 0;
		let maxActive = 0;
		const handleFile = vi.spyOn(privateApi, "handleFile").mockImplementation(async () => {
			active++;
			maxActive = Math.max(maxActive, active);
			await Promise.resolve();
			active--;
		});

		privateApi.started = true;
		await privateApi.scanExisting();

		expect(handleFile).toHaveBeenCalledTimes(9);
		expect(maxActive).toBe(4);
	});

	it("parses valid event payloads and rejects invalid ones", () => {
		const watcher = createWatcher(createTempDir());
		const privateApi = getEventsWatcherPrivateApi(watcher);

		// Immediate events are rejected at the parse boundary itself (spec 031, D4), so no
		// hand-written file can re-introduce a self-triggering wake.
		expect(() =>
			privateApi.parseEvent(
				JSON.stringify({ type: "immediate", channelId: "dingtalk:dm:1", text: "hello" }),
				"a.json",
			),
		).toThrow("Immediate events are no longer supported");

		expect(() =>
			privateApi.parseEvent(
				JSON.stringify({ type: "periodic", channelId: "dingtalk:dm:1", text: "hello" }),
				"b.json",
			),
		).toThrow("Missing 'schedule' field");

		expect(() =>
			privateApi.parseEvent(
				JSON.stringify({ type: "unknown", channelId: "dingtalk:dm:1", text: "hello" }),
				"c.json",
			),
		).toThrow("Unknown event type");
	});

	it("initializes an empty event history file on start and rotates bounded shards across desks", async () => {
		const dir = createTempDir();
		const historyPath = join(createTempDir(), "state", "events", "history.jsonl");
		const watcher = createWatcher(dir, new FakeBot(), createMockExecutor(), undefined, historyPath);

		watcher.start();
		watcher.stop();

		expect(existsSync(historyPath)).toBe(true);
		expect(readFileSync(historyPath, "utf-8")).toBe("");

		// Regression (P2-3d): size-based rotation shares one appender across desks and `/events history`
		// reads across `.1` + active shard so recent records do not disappear right after rotation.
		const rotatedPath = join(createTempDir(), "state", "events", "rotated.jsonl");
		const deskA = new EventsWatcher(createTempDir(), new FakeBot(true), createMockExecutor(), undefined, {
			desk: "news",
			isBound: () => true,
			isReachable: () => true,
			historyPath: rotatedPath,
			historyMaxBytes: 850,
		});
		const deskB = new EventsWatcher(createTempDir(), new FakeBot(true), createMockExecutor(), undefined, {
			desk: "ops",
			isBound: () => true,
			isReachable: () => true,
			historyPath: rotatedPath,
			historyMaxBytes: 850,
		});
		for (let i = 1; i <= 4; i++) {
			await getEventsWatcherPrivateApi(i % 2 === 1 ? deskA : deskB).execute(
				`job-${i}.json`,
				{ type: "periodic", channelId: "dingtalk:dm:1", text: `check-${i}`, schedule: "0 * * * *" },
				false,
			);
		}
		await deskA.flush();
		await deskB.flush();
		expect(existsSync(`${rotatedPath}.1`)).toBe(true);
		expect(existsSync(`${rotatedPath}.3`)).toBe(false);
		const report = await handleEventsCommand({
			args: "history",
			desk: "news",
			deskDir: dir,
			historyPath: rotatedPath,
			describeChannel: (id) => ({ label: id, boundHere: true }),
		});
		expect(report).toContain("job-1");
		expect(report).toContain("job-3");
	});

	it("refuses to schedule a hand-written immediate event (spec 031, D4)", async () => {
		const dir = createTempDir();
		const historyPath = join(createTempDir(), "history.jsonl");
		const filename = "loop.json";
		writeFileSync(
			join(dir, filename),
			JSON.stringify({ type: "immediate", channelId: "dingtalk:dm:1", text: "again" }),
		);
		const bot = new FakeBot(true);
		const watcher = createWatcher(dir, bot, createMockExecutor(), undefined, historyPath);
		const privateApi = getEventsWatcherPrivateApi(watcher);
		vi.spyOn(privateApi, "sleep").mockResolvedValue(undefined);

		await privateApi.handleFile(filename);
		await watcher.flush();

		expect(bot.events).toHaveLength(0);
		expect(readFileSync(join(dir, `${filename}.error.txt`), "utf-8")).toContain(
			"Immediate events are no longer supported",
		);
		expect(readHistory(historyPath)).toEqual([
			expect.objectContaining({ eventName: "loop", action: "invalid", result: "error" }),
		]);
	});

	it("marks invalid one-shots and recovers past one-shots once", async () => {
		const dir = createTempDir();
		const bot = new FakeBot();
		const watcher = createWatcher(dir, bot);
		const privateApi = getEventsWatcherPrivateApi(watcher);

		const invalidPath = join(dir, "invalid.json");
		writeFileSync(invalidPath, "{}");
		await privateApi.handleOneShot("invalid.json", {
			type: "one-shot",
			channelId: "dingtalk:dm:1",
			text: "hello",
			at: "nope",
		});
		expect(existsSync(invalidPath)).toBe(true);
		expect(existsSync(join(dir, "invalid.json.error.txt"))).toBe(true);

		const pastPath = join(dir, "past.json");
		writeFileSync(pastPath, "{}");
		await privateApi.handleOneShot("past.json", {
			type: "one-shot",
			channelId: "dingtalk:dm:1",
			text: "hello",
			at: "2020-01-01T00:00:00.000Z",
		});
		expect(existsSync(pastPath)).toBe(false);
		expect(bot.events).toHaveLength(1);
	});

	describe("task templates (spec 052, D2)", () => {
		const template = {
			title: "Weekly report",
			goal: "Write it.",
			dod: "- [ ] Delivered",
			items: [{ text: "collect" }],
		};
		const templateEvent = {
			type: "periodic" as const,
			channelId: "dingtalk:dm:1",
			schedule: "0 9 * * 1",
			task: template,
		};

		it("asks the runtime for an instance of the occurrence instead of waking the chat", async () => {
			const dir = createTempDir();
			const bot = new FakeBot();
			const spawnTask = vi.fn(async () => ({ outcome: "spawned" as const, id: "weekly-20260105-0900" }));
			const watcher = createWatcher(dir, bot, createMockExecutor(), undefined, undefined, spawnTask);
			const occurrence = new Date("2026-01-05T09:00:00+08:00");

			await getEventsWatcherPrivateApi(watcher).execute("weekly.json", templateEvent, false, occurrence);

			expect(bot.events).toHaveLength(0);
			expect(spawnTask).toHaveBeenCalledWith({
				eventName: "weekly",
				desk: "news",
				channelId: "dingtalk:dm:1",
				template: expect.objectContaining({ title: "Weekly report" }),
				occurrence,
			});
		});

		it("keys a one-shot template on its own `at`, so a post-restart replay maps to the same instance", async () => {
			const dir = createTempDir();
			const spawnTask = vi.fn(async () => ({ outcome: "exists" as const, id: "x" }));
			const watcher = createWatcher(dir, new FakeBot(), createMockExecutor(), undefined, undefined, spawnTask);
			const filePath = join(dir, "once.json");
			writeFileSync(filePath, "{}");

			await getEventsWatcherPrivateApi(watcher).execute(
				"once.json",
				{ type: "one-shot", channelId: "dingtalk:dm:1", at: "2026-02-01T10:00:00+08:00", task: template },
				true,
				new Date("2030-01-01T00:00:00Z"),
			);

			const request = spawnTask.mock.calls[0] as unknown as [{ occurrence: Date }];
			expect(request[0].occurrence.toISOString()).toBe(new Date("2026-02-01T10:00:00+08:00").toISOString());
			// Handled (even as a replay): a one-shot is consumed.
			expect(existsSync(filePath)).toBe(false);
		});

		it("keeps a one-shot file with an error marker when the instance could not be created", async () => {
			const dir = createTempDir();
			const spawnTask = vi.fn(async () => {
				throw new Error("disk full");
			});
			const watcher = createWatcher(dir, new FakeBot(), createMockExecutor(), undefined, undefined, spawnTask);
			const filePath = join(dir, "once.json");
			writeFileSync(filePath, "{}");

			await getEventsWatcherPrivateApi(watcher).execute(
				"once.json",
				{ type: "one-shot", channelId: "dingtalk:dm:1", at: "2026-02-01T10:00:00+08:00", task: template },
				true,
			);

			expect(readFileSync(`${filePath}.error.txt`, "utf-8")).toContain("disk full");
		});

		it("does not spawn when the preAction gate blocks the occurrence or the desk goes dormant during it", async () => {
			const dir = createTempDir();
			const spawnTask = vi.fn(async () => ({ outcome: "spawned" as const, id: "x" }));
			const watcher = createWatcher(dir, new FakeBot(), createMockExecutor(), undefined, undefined, spawnTask);
			await getEventsWatcherPrivateApi(watcher).execute(
				"gated.json",
				{ ...templateEvent, preAction: { type: "bash", command: "false" } },
				false,
			);
			expect(spawnTask).not.toHaveBeenCalled();

			// The gate passes, but while it ran the desk went dormant or the transport became unreachable:
			// do not spawn. By contrast, if only the chat channel rebound away (Direction 1.2), a task
			// template STILL spawns in the background while a plain text event is skipped (INV-5).
			for (const lose of ["stop", "unreachable"] as const) {
				let reachable = true;
				const gate = createMockExecutor(async () => {
					if (lose === "stop") dormant.stop();
					else reachable = false;
					return { stdout: "", stderr: "", code: 0 };
				});
				const dormant = createWatcher(
					dir,
					new FakeBot(),
					gate,
					undefined,
					undefined,
					spawnTask,
					() => true,
					() => reachable,
				);
				await getEventsWatcherPrivateApi(dormant).execute(
					"gated.json",
					{ ...templateEvent, preAction: { type: "bash", command: "check-feed" } },
					false,
				);
			}
			expect(spawnTask).not.toHaveBeenCalled();

			const reboundBot = new FakeBot();
			const reboundWatcher = createWatcher(
				dir,
				reboundBot,
				createMockExecutor(),
				undefined,
				undefined,
				spawnTask,
				() => false,
			);
			await getEventsWatcherPrivateApi(reboundWatcher).execute("gated.json", templateEvent, false);
			expect(spawnTask).toHaveBeenCalledTimes(1);
			await getEventsWatcherPrivateApi(reboundWatcher).execute(
				"chat.json",
				{ type: "periodic", channelId: "dingtalk:dm:1", schedule: "0 9 * * *", text: "hello" },
				false,
			);
			expect(reboundBot.events).toHaveLength(0);

			// When `tools.tasks.enabled` is false, template occurrences skip before running `preAction` or
			// spawning a queued task; periodic keeps its file so re-enabling picks up on the next tick,
			// while one-shot leaves an error marker. Plain text events remain unaffected.
			const historyPath = join(dir, "tasks-disabled-history.jsonl");
			const gateSpy = vi.fn(async () => ({ stdout: "", stderr: "", code: 0 }));
			const disabledSpawn = vi.fn(async () => ({ outcome: "spawned" as const, id: "should-not-spawn" }));
			const disabledBot = new FakeBot();
			const disabledWatcher = createWatcher(
				dir,
				disabledBot,
				createMockExecutor(gateSpy),
				undefined,
				historyPath,
				disabledSpawn,
				() => true,
				() => true,
				() => false,
			);
			const periodicPath = join(dir, "weekly-disabled.json");
			const oneShotPath = join(dir, "once-disabled.json");
			writeFileSync(periodicPath, "{}");
			writeFileSync(oneShotPath, "{}");
			await getEventsWatcherPrivateApi(disabledWatcher).execute(
				"weekly-disabled.json",
				{ ...templateEvent, preAction: { type: "bash", command: "check-feed" } },
				false,
			);
			await getEventsWatcherPrivateApi(disabledWatcher).execute(
				"once-disabled.json",
				{ type: "one-shot", channelId: "dingtalk:dm:1", at: "2026-02-01T10:00:00+08:00", task: template },
				true,
			);
			await getEventsWatcherPrivateApi(disabledWatcher).execute(
				"chat-still-works.json",
				{ type: "periodic", channelId: "dingtalk:dm:1", schedule: "0 9 * * *", text: "ping" },
				false,
			);
			await disabledWatcher.flush();
			expect(gateSpy).not.toHaveBeenCalled();
			expect(disabledSpawn).not.toHaveBeenCalled();
			expect(existsSync(periodicPath)).toBe(true);
			expect(existsSync(`${periodicPath}.error.txt`)).toBe(false);
			expect(readFileSync(`${oneShotPath}.error.txt`, "utf-8")).toContain("tools.tasks.enabled");
			expect(disabledBot.events).toHaveLength(1);
			expect(readHistory(historyPath).filter((entry) => entry.reason === "tasks_disabled")).toHaveLength(2);
		});
	});

	it("schedules future one-shot events and rejects delays beyond platform limits", async () => {
		const dir = createTempDir();
		const watcher = createWatcher(dir);
		const privateApi = getEventsWatcherPrivateApi(watcher);

		const futurePath = join(dir, "future.json");
		writeFileSync(futurePath, "{}");
		const bot = new FakeBot(true);
		const futureWatcher = createWatcher(dir, bot);
		const futureApi = getEventsWatcherPrivateApi(futureWatcher);
		const futureAt = new Date(Date.now() + 5_000).toISOString();

		futureApi.handleOneShot("future.json", {
			type: "one-shot",
			channelId: "dingtalk:dm:future",
			text: "hello later",
			at: futureAt,
		});
		await vi.advanceTimersByTimeAsync(5_000);

		expect(bot.events).toHaveLength(1);
		expect(bot.events[0].text).toContain(`[EVENT:future.json:one-shot:${futureAt}] hello later`);
		expect(existsSync(futurePath)).toBe(false);

		const overflowPath = join(dir, "overflow.json");
		writeFileSync(overflowPath, "{}");
		privateApi.handleOneShot("overflow.json", {
			type: "one-shot",
			channelId: "dingtalk:dm:1",
			text: "too far",
			at: new Date(Date.now() + 2_147_483_648).toISOString(),
		});
		expect(existsSync(overflowPath)).toBe(true);
		expect(existsSync(join(dir, "overflow.json.error.txt"))).toBe(true);
	});

	it("preserves invalid periodic events and parse failures after retries", async () => {
		const dir = createTempDir();
		const watcher = createWatcher(dir);
		const privateApi = getEventsWatcherPrivateApi(watcher);

		const invalidCronPath = join(dir, "invalid-cron.json");
		writeFileSync(invalidCronPath, "{}");
		privateApi.handlePeriodic("invalid-cron.json", {
			type: "periodic",
			channelId: "dingtalk:dm:1",
			text: "hello",
			schedule: "not a cron",
		});
		expect(existsSync(invalidCronPath)).toBe(true);
		expect(existsSync(join(dir, "invalid-cron.json.error.txt"))).toBe(true);

		const brokenPath = join(dir, "broken.json");
		writeFileSync(brokenPath, "{");
		vi.spyOn(privateApi, "sleep").mockResolvedValue(undefined);
		const pending = privateApi.handleFile("broken.json");
		await pending;
		expect(existsSync(brokenPath)).toBe(true);
		expect(existsSync(join(dir, "broken.json.error.txt"))).toBe(true);
	});

	it("schedules nothing from a load that finishes after stop and stops replaced crons across concurrent reloads", async () => {
		// Failure caught: (1) a desk going dormant while a periodic file is mid-load leaves an orphan cron;
		// (2) concurrent `scanExisting`/`handleFile` + `fs.watch` `handleFileChange` overwrote `this.crons`
		// without `.stop()`ing the earlier `Cron`, leaking an immortal duplicate schedule.
		const dir = createTempDir();
		writeFileSync(
			join(dir, "digest.json"),
			JSON.stringify({ type: "periodic", channelId: "dingtalk:dm:1", text: "digest", schedule: "0 9 * * *" }),
		);
		const liveWatcher = createWatcher(dir);
		const liveApi = getEventsWatcherPrivateApi(liveWatcher);
		await Promise.all([
			liveApi.handleFile("digest.json"),
			(liveWatcher as unknown as { handleFileChange(name: string): void }).handleFileChange("digest.json"),
		]);
		const firstCron = liveApi.crons.get("digest.json") as unknown as { isStopped(): boolean };
		expect(liveApi.crons.size).toBe(1);
		expect(firstCron.isStopped()).toBe(false);
		writeFileSync(
			join(dir, "digest.json"),
			JSON.stringify({ type: "periodic", channelId: "dingtalk:dm:1", text: "digest v2", schedule: "0 10 * * *" }),
		);
		await liveApi.handleFile("digest.json");
		expect(firstCron.isStopped()).toBe(true);
		expect(liveApi.crons.size).toBe(1);
		liveWatcher.stop();

		const watcher = createWatcher(dir);
		const privateApi = getEventsWatcherPrivateApi(watcher);
		const loading = privateApi.handleFile("digest.json"); // suspended in its readFile
		watcher.stop();
		await loading;
		expect(privateApi.crons.size).toBe(0);
	});

	it("enqueues synthetic events and deletes handled files", async () => {
		const dir = createTempDir();
		const historyPath = join(createTempDir(), "history.jsonl");
		const filename = "periodic.json";
		const filePath = join(dir, filename);
		writeFileSync(filePath, "{}");
		const bot = new FakeBot(true);
		const watcher = createWatcher(dir, bot, createMockExecutor(), undefined, historyPath);
		const privateApi = getEventsWatcherPrivateApi(watcher);

		await privateApi.execute(
			filename,
			{
				type: "periodic",
				channelId: "dingtalk:dm:42",
				text: "run maintenance",
				schedule: "0 3 * * 0",
			},
			true,
		);
		await watcher.flush();

		expect(bot.events).toHaveLength(1);
		expect(bot.events[0]).toMatchObject({
			channelId: "dingtalk:dm:42",
			desk: "news",
			source: "wake",
			producer: "EVENT",
			// Periodic wakes carry the [SILENT] contract in their trigger, not the system prompt (spec 026 §7.3).
			text: "[EVENT:periodic.json:periodic:0 3 * * 0] run maintenance This is a periodic runtime wake. If it produces no user-visible change or result, reply with exactly [SILENT].",
		});
		expect(existsSync(filePath)).toBe(false);

		const history = readHistory(historyPath);
		expect(history.some((entry) => entry.action === "enqueued" && entry.result === "ok")).toBe(true);
		expect(history.some((entry) => entry.action === "deleted" && entry.result === "ok")).toBe(true);
		expect(history[0]?.ts).toEqual(expect.stringMatching(/^\d{4}-\d{2}-\d{2}T.*[+-]\d{2}:\d{2}$/));
		expect(String(history[0]?.ts)).not.toContain("Z");
		expect(history[0]?.desk).toBe("news");

		// Spec 058, D8: once the delivery channel is no longer bound to this desk, the occurrence is
		// skipped — nothing dispatched to a channel that now belongs to another desk (or to none).
		const unboundBot = new FakeBot(true);
		const unbound = createWatcher(
			dir,
			unboundBot,
			createMockExecutor(),
			undefined,
			historyPath,
			undefined,
			() => false,
		);
		writeFileSync(filePath, "{}");
		await getEventsWatcherPrivateApi(unbound).execute(
			filename,
			{ type: "periodic", channelId: "dingtalk:dm:42", text: "run maintenance", schedule: "0 3 * * 0" },
			false,
		);
		await unbound.flush();
		expect(unboundBot.events).toHaveLength(0);
		expect(readHistory(historyPath).at(-1)).toMatchObject({ action: "skipped", reason: "channel_not_bound" });

		// Spec 061, INV-8: bound, but the channel's transport is switched off in this run. Skipped
		// the same way, with its own receipt, so the history says why nothing was delivered.
		const offBot = new FakeBot(true);
		const off = createWatcher(
			dir,
			offBot,
			createMockExecutor(),
			undefined,
			historyPath,
			undefined,
			() => true,
			() => false,
		);
		await getEventsWatcherPrivateApi(off).execute(
			filename,
			{ type: "periodic", channelId: "dingtalk:dm:42", text: "run maintenance", schedule: "0 3 * * 0" },
			false,
		);
		await off.flush();
		expect(offBot.events).toHaveLength(0);
		expect(readHistory(historyPath).at(-1)).toMatchObject({ action: "skipped", reason: "channel_unavailable" });
	});

	describe("admission gate (spec 031, D4)", () => {
		it("rejects a hand-written near-term one-shot that the tool would have refused", async () => {
			const dir = createTempDir();
			const filename = "self-trigger.json";
			const filePath = join(dir, filename);
			const bot = new FakeBot(true);
			const watcher = createWatcher(dir, bot, createMockExecutor());
			const privateApi = getEventsWatcherPrivateApi(watcher);
			writeFileSync(
				filePath,
				JSON.stringify({
					type: "one-shot",
					channelId: "dingtalk:dm:1",
					text: "wake me right now",
					at: new Date(Date.now() + 5_000).toISOString(),
				}),
			);
			// Written while this process was running → held to the lead time.
			const afterStart = new Date(Date.now() + 60_000);
			utimesSync(filePath, afterStart, afterStart);
			vi.spyOn(privateApi, "sleep").mockResolvedValue(undefined);

			await privateApi.handleFile(filename);

			expect(bot.events).toHaveLength(0);
			expect(readFileSync(`${filePath}.error.txt`, "utf-8")).toContain("at least 2 minutes in the future");
		});

		it("still recovers a past one-shot that predates this process", async () => {
			const dir = createTempDir();
			const filename = "missed.json";
			const filePath = join(dir, filename);
			const bot = new FakeBot(true);
			const watcher = createWatcher(dir, bot, createMockExecutor());
			const privateApi = getEventsWatcherPrivateApi(watcher);
			writeFileSync(
				filePath,
				JSON.stringify({
					type: "one-shot",
					channelId: "dingtalk:dm:1",
					text: "missed while down",
					at: new Date(Date.now() - 60_000).toISOString(),
				}),
			);
			// Predates startup → a legitimate recovery, not a self-trigger, so the lead time
			// must not apply or a restart would silently discard missed work.
			const beforeStart = new Date(Date.now() - 60_000);
			utimesSync(filePath, beforeStart, beforeStart);
			vi.spyOn(privateApi, "sleep").mockResolvedValue(undefined);

			await privateApi.handleFile(filename);

			expect(bot.events).toHaveLength(1);
			expect(existsSync(`${filePath}.error.txt`)).toBe(false);
		});

		it("rejects a hand-written high-frequency periodic", async () => {
			const dir = createTempDir();
			const filename = "hot.json";
			const filePath = join(dir, filename);
			const bot = new FakeBot(true);
			const watcher = createWatcher(dir, bot, createMockExecutor());
			const privateApi = getEventsWatcherPrivateApi(watcher);
			writeFileSync(
				filePath,
				JSON.stringify({
					type: "periodic",
					channelId: "dingtalk:dm:1",
					text: "burn tokens",
					schedule: "* * * * *",
				}),
			);
			vi.spyOn(privateApi, "sleep").mockResolvedValue(undefined);

			await privateApi.handleFile(filename);

			expect(bot.events).toHaveLength(0);
			expect(readFileSync(`${filePath}.error.txt`, "utf-8")).toContain("no more often than every 30 minutes");
		});
	});

	describe("stable dispatch ids (spec 031, D1)", () => {
		it("keys a one-shot on its own `at` and a periodic on the occurrence", async () => {
			const dir = createTempDir();
			const reminderBot = new FakeBot(true);
			const reminderApi = getEventsWatcherPrivateApi(createWatcher(dir, reminderBot, createMockExecutor()));
			const definition = {
				type: "one-shot" as const,
				channelId: "dingtalk:dm:9",
				text: "ping",
				at: "2026-07-20T09:00:00+08:00",
			};

			// Re-execution of a one-shot reuses the same identity.
			writeFileSync(join(dir, "reminder.json"), "{}");
			await reminderApi.execute("reminder.json", definition, false);
			await reminderApi.execute("reminder.json", definition, false);
			expect(reminderBot.events[0]?.dispatchId).toBe("event:news:reminder:2026-07-20T09:00:00+08:00");
			expect(reminderBot.events[1]?.dispatchId).toBe(reminderBot.events[0]?.dispatchId);

			// Periodics instead key on the occurrence, so occurrences stay distinct.
			const sweepBot = new FakeBot(true);
			const sweepApi = getEventsWatcherPrivateApi(createWatcher(dir, sweepBot, createMockExecutor()));
			const periodic = {
				type: "periodic" as const,
				channelId: "dingtalk:dm:9",
				text: "sweep",
				schedule: "0 * * * *",
			};
			writeFileSync(join(dir, "sweep.json"), "{}");
			await sweepApi.execute("sweep.json", periodic, false, new Date("2026-07-20T09:00:00Z"));
			await sweepApi.execute("sweep.json", periodic, false, new Date("2026-07-20T10:00:00Z"));
			expect(sweepBot.events[0]?.dispatchId).toBe("event:news:sweep:2026-07-20T09:00:00.000Z");
			expect(sweepBot.events[1]?.dispatchId).toBe("event:news:sweep:2026-07-20T10:00:00.000Z");
		});

		it("delivers one occurrence once across both the outbox retry and restart recovery paths", async () => {
			const dir = createTempDir();
			const stateDir = join(createTempDir(), "dispatch");
			const delivered: WakeEvent[] = [];
			let accept = false;
			const service = new DurableDispatchService({
				stateDir,
				bot: {
					enqueueEvent(next) {
						if (!accept) return false;
						delivered.push(next);
						return true;
					},
				},
			});
			const filename = "reminder.json";
			writeFileSync(join(dir, filename), "{}");
			const watcher = new EventsWatcher(dir, new FakeBot(), createMockExecutor(), undefined, {
				desk: "news",
				isBound: () => true,
				isReachable: () => true,
				dispatch: (event) => service.dispatch(event),
			});
			const privateApi = getEventsWatcherPrivateApi(watcher);
			const definition = {
				type: "one-shot" as const,
				channelId: "dingtalk:dm:1",
				text: "check",
				at: "2026-07-20T10:00:00+08:00",
			};

			// Channel queue full: the occurrence is persisted rather than delivered.
			await privateApi.execute(filename, definition, true);
			expect(delivered).toHaveLength(0);
			expect(readdirSync(stateDir)).toHaveLength(1);

			// A restart re-executes the surviving file; the same occurrence must not become a
			// second record, or the file-recovery and outbox paths would each deliver it.
			await privateApi.execute(filename, definition, true);
			expect(readdirSync(stateDir)).toHaveLength(1);

			accept = true;
			await service.drainOnce();
			expect(delivered).toHaveLength(1);
		});
	});

	it("logs a failed watch-triggered load instead of crashing the process", async () => {
		// Watch callbacks are the top of their own stack: a rejection from the reload path —
		// here a persisted dispatch that cannot write — reaches no caller, and Node exits the
		// daemon on it.
		const dir = createTempDir();
		const filename = "missed.json";
		const filePath = join(dir, filename);
		writeFileSync(
			filePath,
			JSON.stringify({
				type: "one-shot",
				channelId: "dingtalk:dm:1",
				text: "missed while down",
				at: new Date(Date.now() - 60_000).toISOString(),
			}),
		);
		const beforeStart = new Date(Date.now() - 60_000);
		utimesSync(filePath, beforeStart, beforeStart);
		const watcher = new EventsWatcher(dir, new FakeBot(), createMockExecutor(), undefined, {
			desk: "news",
			isBound: () => true,
			isReachable: () => true,
			dispatch: async () => {
				throw new Error("ENOSPC: no space left on device");
			},
		});
		const warnSpy = vi.spyOn(log, "logWarn").mockImplementation(() => undefined);
		const rejections: unknown[] = [];
		const onRejection = (reason: unknown): void => {
			rejections.push(reason);
		};
		process.on("unhandledRejection", onRejection);
		try {
			(watcher as unknown as { handleFileChange(name: string): void }).handleFileChange(filename);
			// The reload chain is driven by real file I/O, so wait for the guard to report
			// rather than guessing how many ticks it needs.
			await vi.waitFor(() => {
				expect(warnSpy).toHaveBeenCalledWith(
					"events.file.load_failed",
					expect.any(String),
					expect.objectContaining({ reason: expect.stringContaining("ENOSPC"), fields: { file: filename } }),
				);
			});
			expect(rejections).toEqual([]);
		} finally {
			process.off("unhandledRejection", onRejection);
			warnSpy.mockRestore();
		}
	});

	it("survives a transient full queue without losing either event kind", async () => {
		for (const variant of [
			{
				label: "one-shot",
				filename: "dropped.json",
				definition: {
					type: "one-shot" as const,
					channelId: "dingtalk:dm:1",
					text: "must not vanish",
					at: "2030-01-01T00:00:00.000Z",
				},
				deleteAfter: true,
				errorMarkerExpected: true,
			},
			{
				label: "periodic",
				filename: "recurring.json",
				definition: { type: "periodic" as const, channelId: "dingtalk:dm:1", text: "tick", schedule: "0 3 * * 0" },
				deleteAfter: false,
				errorMarkerExpected: false,
			},
		]) {
			const dir = createTempDir();
			const filePath = join(dir, variant.filename);
			writeFileSync(filePath, "{}");
			const bot = new FakeBot(false);
			const privateApi = getEventsWatcherPrivateApi(createWatcher(dir, bot));

			await privateApi.execute(variant.filename, variant.definition, variant.deleteAfter);

			// Files survive; a dropped one-shot records the loss rather than vanishing silently.
			expect(existsSync(filePath)).toBe(true);
			expect(existsSync(`${filePath}.error.txt`)).toBe(variant.errorMarkerExpected);
		}
	});

	describe("action gate", () => {
		it("enqueues the event when the action exits 0 or is not specified", async () => {
			for (const [preAction, text] of [
				[{ type: "bash" as const, command: "true" }, "should pass"],
				[undefined, "no action"],
			] as const) {
				const dir = createTempDir();
				const filename = "gated.json";
				writeFileSync(join(dir, filename), "{}");
				const bot = new FakeBot(true);
				const privateApi = getEventsWatcherPrivateApi(createWatcher(dir, bot));

				await privateApi.execute(
					filename,
					{ type: "one-shot", at: "2030-01-01T00:00:00.000Z", channelId: "dingtalk:dm:1", text, preAction },
					false,
				);

				expect(bot.events).toHaveLength(1);
				expect(bot.events[0].text).toContain(text);
			}
		});

		it("blocks event when action exits with non-zero code", async () => {
			const dir = createTempDir();
			const historyPath = join(createTempDir(), "history.jsonl");
			const filename = "blocked.json";
			writeFileSync(join(dir, filename), "{}");
			const bot = new FakeBot(true);
			const watcher = createWatcher(dir, bot, createMockExecutor(), undefined, historyPath);
			const privateApi = getEventsWatcherPrivateApi(watcher);

			await privateApi.execute(
				filename,
				{
					type: "one-shot",
					at: "2030-01-01T00:00:00.000Z",
					channelId: "dingtalk:dm:1",
					text: "should not pass",
					preAction: { type: "bash", command: "false" },
				},
				false,
			);
			await watcher.flush();

			expect(bot.events).toHaveLength(0);
			expect(readHistory(historyPath)).toEqual([
				expect.objectContaining({ action: "pre_action_started", result: "ok" }),
				expect.objectContaining({
					action: "pre_action_blocked",
					result: "skipped",
					reason: "exit 1",
					preAction: expect.objectContaining({ command: "false", exitCode: 1 }),
				}),
			]);
		});

		it("blocks the event when the action times out or the command does not exist", async () => {
			for (const preAction of [
				{ type: "bash" as const, command: "sleep 30", timeout: 100 },
				{ type: "bash" as const, command: "/nonexistent/binary/xyz" },
			]) {
				const dir = createTempDir();
				const filename = "blocked-action.json";
				writeFileSync(join(dir, filename), "{}");
				const bot = new FakeBot(true);
				const privateApi = getEventsWatcherPrivateApi(createWatcher(dir, bot));

				await privateApi.execute(
					filename,
					{
						type: "one-shot",
						at: "2030-01-01T00:00:00.000Z",
						channelId: "dingtalk:dm:1",
						text: "should not pass",
						preAction,
					},
					false,
				);

				expect(bot.events).toHaveLength(0);
			}
		});

		it("blocks event when guardCommand rejects the command", async () => {
			const dir = createTempDir();
			const filename = "guarded.json";
			writeFileSync(join(dir, filename), "{}");
			const bot = new FakeBot(true);
			const guardConfig = {
				enabled: true,
				additionalDenyPatterns: [] as string[],
				allowPatterns: [] as string[],
				blockObfuscation: true,
			};
			const watcher = createWatcher(dir, bot, createMockExecutor(), guardConfig);
			const privateApi = getEventsWatcherPrivateApi(watcher);

			await privateApi.execute(
				filename,
				{
					type: "one-shot",
					at: "2030-01-01T00:00:00.000Z",
					channelId: "dingtalk:dm:1",
					text: "dangerous",
					preAction: { type: "bash", command: "rm -rf /" },
				},
				false,
			);

			expect(bot.events).toHaveLength(0);
		});

		it("converts action timeout from milliseconds to executor seconds and forwards the desk cwd", async () => {
			const execSpy = vi.fn(
				async (_command: string, _options?: ExecOptions): Promise<ExecResult> => ({
					stdout: "",
					stderr: "",
					code: 0,
				}),
			);
			const watcher = new EventsWatcher(createTempDir(), new FakeBot(), createMockExecutor(execSpy), undefined, {
				desk: "news",
				cwd: "/desk/custom-cwd",
				isBound: () => true,
				isReachable: () => true,
			});
			const privateApi = getEventsWatcherPrivateApi(watcher);

			await privateApi.runPreAction({ type: "bash", command: "true", timeout: 100 }, "timeout-ms.json");

			expect(execSpy).toHaveBeenCalledWith("true", { timeout: 1, cwd: "/desk/custom-cwd" });
		});
	});
});
