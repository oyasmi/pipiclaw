import { describe, expect, it, vi } from "vitest";
import { forceEndStuckTurnAfterStop } from "../src/agent/stop-watchdog.js";
import { createRunQueue } from "../src/agent/turn/run-queue.js";
import * as log from "../src/log.js";
import { createFakeTurnState } from "./helpers/fake-turn-state.js";

function createDeferred(): { promise: Promise<void>; resolve: () => void } {
	let resolve!: () => void;
	const promise = new Promise<void>((res) => {
		resolve = res;
	});
	return { promise, resolve };
}

describe("run queue drain deadline", () => {
	it("waits for work that finishes in time and releases the caller when a job stalls past the deadline", async () => {
		const { queue, drain } = createRunQueue();
		let done = false;
		queue.enqueue(async () => {
			await new Promise((resolve) => setTimeout(resolve, 5));
			done = true;
		}, "quick delivery");

		await drain(5_000);
		expect(done).toBe(true);

		const warnSpy = vi.spyOn(log, "logWarn").mockImplementation(() => undefined);
		const stalledQueue = createRunQueue();
		const stalled = createDeferred();
		stalledQueue.queue.enqueue(() => stalled.promise, "stalled delivery");

		await stalledQueue.drain(20);

		expect(warnSpy).toHaveBeenCalledWith(
			"delivery.queue.drain_timeout",
			expect.any(String),
			expect.objectContaining({ reason: expect.stringContaining("timed out") }),
		);
		stalled.resolve();
		warnSpy.mockRestore();
	});
});

describe("forceEndStuckTurnAfterStop", () => {
	it("force-releases a turn that never ends, but does nothing when it ends within the grace window", async () => {
		const warnSpy = vi.spyOn(log, "logWarn").mockImplementation(() => undefined);

		// Ends in time: no force, no notification.
		const timely = createFakeTurnState();
		timely.beginTurn("normal work");
		timely.requestStop();
		setTimeout(() => timely.endTurn(), 10);
		const silentNotify = vi.fn(async () => {});

		expect(
			await forceEndStuckTurnAfterStop({
				channelId: "dingtalk:dm:tester",
				runner: timely as never,
				graceMs: 500,
				pollMs: 5,
				notify: silentNotify,
			}),
		).toBe(false);
		expect(silentNotify).not.toHaveBeenCalled();

		// Stuck past the grace window: force-released and the channel notified.
		const stuck = createFakeTurnState();
		stuck.beginTurn("stuck work");
		stuck.requestStop();
		const notify = vi.fn(async () => {});

		expect(
			await forceEndStuckTurnAfterStop({
				channelId: "dingtalk:dm:tester",
				runner: stuck as never,
				graceMs: 30,
				pollMs: 5,
				notify,
			}),
		).toBe(true);
		expect(stuck.isBusy()).toBe(false);
		expect(notify).toHaveBeenCalledTimes(1);

		warnSpy.mockRestore();
	});
});
