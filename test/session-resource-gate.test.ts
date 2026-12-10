import { describe, expect, it, vi } from "vitest";
import { SessionResourceGate } from "../src/agent/session/session-resource-gate.js";

function createDeferred(): {
	promise: Promise<void>;
	resolve: () => void;
} {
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

	it("defers refresh while external busy state (e.g. compaction) is active and flushes once idle", async () => {
		let busy = true;
		const reloadSessionResources = vi.fn(async () => {});
		const gate = new SessionResourceGate(reloadSessionResources, () => busy);

		await gate.requestRefresh();
		expect(reloadSessionResources).not.toHaveBeenCalled();

		// Still busy: flushIfIdle stays deferred.
		await gate.flushIfIdle();
		expect(reloadSessionResources).not.toHaveBeenCalled();

		// Once idle, flushIfIdle drains the deferred refresh.
		busy = false;
		await gate.flushIfIdle();
		expect(reloadSessionResources).toHaveBeenCalledTimes(1);

		// A refresh deferred while busy also flushes before the next prompt starts.
		busy = true;
		await gate.requestRefresh();
		expect(reloadSessionResources).toHaveBeenCalledTimes(1);
		busy = false;
		const order: string[] = [];
		reloadSessionResources.mockImplementationOnce(async () => {
			order.push("reload");
		});
		await gate.runPrompt(async () => {
			order.push("prompt");
		});
		expect(order).toEqual(["reload", "prompt"]);

		// A refresh re-deferred mid-reloadChain must also drain before a waiting runPrompt enters.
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
	});
});
