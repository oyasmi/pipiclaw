import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TurnPipeline } from "../../../src/agent/turn/turn-pipeline.js";
import type { WakeEvent } from "../../../src/channel/channel-event.js";
import { type DurableDispatchRecord, DurableDispatchService } from "../../../src/runtime/durable-dispatch.js";
import * as atomicFile from "../../../src/shared/atomic-file.js";
import { createDeterministicHarness, type DeterministicHarness, reply } from "../../support/runtime-harness.js";

function barrier() {
	let resolve!: () => void;
	const promise = new Promise<void>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

describe("E2E deterministic: completion-wake failure boundaries", () => {
	let harness: DeterministicHarness | undefined;
	afterEach(async () => {
		vi.restoreAllMocks();
		if (harness) {
			await harness.shutdown();
		}
		harness = undefined;
	});

	function seedWakes(current: DeterministicHarness): WakeEvent[] {
		const dir = join(current.homeDir, "state", "dispatch");
		mkdirSync(dir, { recursive: true });
		return ["run_a", "run_b", "run_c"].map((runId, index) => {
			const dispatchId = `subagent:${current.desk}:${runId}:done`;
			const event: WakeEvent = {
				source: "wake",
				channelId: current.channelId,
				ts: String(index),
				producer: "SUBAGENT",
				text: `[SUBAGENT:${runId}] finished`,
				dispatchId,
				desk: current.desk,
			};
			const record: DurableDispatchRecord = {
				version: 1,
				id: dispatchId,
				event,
				status: "queued",
				deliveries: 1,
				createdAt: new Date(index).toISOString(),
				leaseExpiresAt: new Date(Date.now() + 900_000).toISOString(),
			};
			writeFileSync(join(dir, `${encodeURIComponent(dispatchId)}.json`), JSON.stringify(record));
			return event;
		});
	}

	it("redelivers stopped merged notifications on the first drain even when /stop's reset fails", async () => {
		harness = await createDeterministicHarness();
		const current = harness;
		const wakes = seedWakes(current);
		const entered = barrier();
		current.model.script.route({
			name: "wake",
			when: (request) => request.isMainTurn,
			respond: [reply.text("[SILENT]")],
			repeat: true,
		});
		const gate = current.model.script.hold({
			when: (request) => {
				if (!request.isMainTurn) return false;
				entered.resolve();
				return true;
			},
		});
		let durable!: DurableDispatchService;
		const originalStart = DurableDispatchService.prototype.markStarted;
		vi.spyOn(DurableDispatchService.prototype, "markStarted").mockImplementation(function (
			this: DurableDispatchService,
			id,
		) {
			durable = this;
			return originalStart.call(this, id);
		});
		vi.spyOn(DurableDispatchService.prototype, "cancelChannel").mockRejectedValue(
			new Error("injected reset failure"),
		);
		for (const wake of wakes) expect(current.enqueueWake(wake.text, wake)).toBe(true);
		await entered.promise;
		await current.sendUserMessageNoWait("/stop");
		gate.release();
		await current.waitForIdle();
		const dir = join(current.homeDir, "state", "dispatch");
		const statuses = wakes.slice(1).map((wake) => {
			const raw = readFileSync(join(dir, `${encodeURIComponent(wake.dispatchId!)}.json`), "utf-8");
			return (JSON.parse(raw) as DurableDispatchRecord).status;
		});
		expect(statuses).toEqual(["pending", "pending"]);
		const before = current.mainTurnRequests().length;
		await durable.drainOnce(Date.now() + 31_000);
		await current.waitForIdle();
		const replayed = current.mainTurnRequests().slice(before);
		for (const id of ["run_b", "run_c"]) {
			expect(replayed.some((request) => request.lastUserText.includes(`[SUBAGENT:${id}]`))).toBe(true);
		}
		expect(readdirSync(dir).filter((name) => name.endsWith(".json"))).toEqual([]);
	});

	it("keeps merged notifications for redelivery when the agent run returns an error", async () => {
		harness = await createDeterministicHarness();
		const current = harness;
		const wakes = seedWakes(current);
		current.model.script.route({
			name: "wake",
			when: (request) => request.isMainTurn,
			respond: [reply.text("[SILENT]")],
			repeat: true,
		});
		let durable!: DurableDispatchService;
		const originalStart = DurableDispatchService.prototype.markStarted;
		vi.spyOn(DurableDispatchService.prototype, "markStarted").mockImplementation(function (
			this: DurableDispatchService,
			id,
		) {
			durable = this;
			return originalStart.call(this, id);
		});
		vi.spyOn(TurnPipeline.prototype, "prepareTurnImages").mockRejectedValueOnce(
			new Error("injected prepare failure"),
		);
		for (const wake of wakes) expect(current.enqueueWake(wake.text, wake)).toBe(true);
		await current.waitForIdle();
		expect(current.mainTurnRequests()).toHaveLength(0);
		const dir = join(current.homeDir, "state", "dispatch");
		const remaining = readdirSync(dir).map((name) => decodeURIComponent(name));
		for (const wake of wakes.slice(1)) expect(remaining).toContain(`${wake.dispatchId}.json`);
		await durable.drainOnce(Date.now() + 31_000);
		await current.waitForIdle();
		const text = current.mainTurnRequests().map((request) => request.lastUserText);
		for (const id of ["run_b", "run_c"]) {
			expect(text.filter((value) => value.includes(`[SUBAGENT:${id}]`))).toHaveLength(1);
		}
		expect(readdirSync(dir).filter((name) => name.endsWith(".json"))).toEqual([]);
	});

	it("settles earlier merged notifications when a later claim write fails, then runs the failed wake separately", async () => {
		harness = await createDeterministicHarness();
		const current = harness;
		const wakes = seedWakes(current);
		current.model.script.route({
			name: "wake",
			when: (request) => request.isMainTurn,
			respond: [reply.text("[SILENT]")],
			repeat: true,
		});
		const write = atomicFile.writeFileAtomically;
		let injected = 0;
		vi.spyOn(atomicFile, "writeFileAtomically").mockImplementation(async (path, content, options) => {
			if (
				injected === 0 &&
				path.endsWith(`${encodeURIComponent(wakes[2]!.dispatchId!)}.json`) &&
				JSON.parse(String(content)).status === "running"
			) {
				injected++;
				throw new Error("injected ENOSPC on third wake claim");
			}
			await write(path, content, options);
		});
		for (const wake of wakes) expect(current.enqueueWake(wake.text, wake)).toBe(true);
		await current.waitForIdle();
		expect(injected).toBe(1);
		const requests = current.mainTurnRequests();
		expect(requests).toHaveLength(2);
		expect(requests[0]?.lastUserText).toContain("[SUBAGENT:run_b]");
		expect(requests[1]?.lastUserText).toContain("[SUBAGENT:run_c]");
		expect(readdirSync(join(current.homeDir, "state", "dispatch")).filter((name) => name.endsWith(".json"))).toEqual(
			[],
		);
	});
});
