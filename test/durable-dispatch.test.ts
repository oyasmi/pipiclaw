vi.mock("node:fs/promises", async (importOriginal) => ({
	...(await importOriginal<typeof import("node:fs/promises")>()),
}));

import { chmodSync, existsSync, readdirSync, readFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WakeEvent } from "../src/channel/channel-event.js";
import * as log from "../src/log.js";
import {
	type DurableDispatchRecord,
	DurableDispatchService,
	renderDispatchExhaustedNotice,
} from "../src/runtime/durable-dispatch.js";
import * as atomicFile from "../src/shared/atomic-file.js";
import { useTempDirs } from "./helpers/fixtures.js";

const tempDir = useTempDirs("pipiclaw-dispatch-");

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

function event(): WakeEvent {
	return {
		source: "wake",
		channelId: "dingtalk:dm:1",
		ts: "123",
		producer: "EVENT",
		text: "[EVENT:once] do work",
		desk: "news",
	};
}

describe("DurableDispatchService", () => {
	it("logs and keeps draining when a record write fails instead of crashing the process", async () => {
		// The drain runs on an interval, so a write that throws (a full or read-only disk) has no
		// caller to reject to: unguarded, one ENOSPC window takes the whole daemon down.
		const stateDir = join(tempDir(), "state", "dispatch-readonly");
		let accept = false;
		const received: WakeEvent[] = [];
		const service = new DurableDispatchService({
			stateDir,
			bot: {
				enqueueEvent(next) {
					if (!accept) return false;
					received.push(next);
					return true;
				},
			},
		});
		await service.dispatch(event());

		let notifyFailure!: () => void;
		const failureLogged = new Promise<void>((resolve) => {
			notifyFailure = resolve;
		});
		const warnSpy = vi.spyOn(log, "logWarn").mockImplementation((event) => {
			if (event === "dispatch.record.failed") notifyFailure();
		});
		const rejections: unknown[] = [];
		const onRejection = (reason: unknown): void => {
			rejections.push(reason);
		};
		process.on("unhandledRejection", onRejection);
		try {
			chmodSync(stateDir, 0o555); // every atomic write into this directory now fails
			accept = true;
			service.start();
			await failureLogged;
			expect(rejections).toEqual([]);
			expect(warnSpy).toHaveBeenCalledWith(
				"dispatch.record.failed",
				expect.any(String),
				expect.objectContaining({ fields: expect.objectContaining({ classification: "io" }) }),
			);

			// The record is untouched on disk, so recovery is just the next drain succeeding.
			chmodSync(stateDir, 0o755);
			await service.drainOnce();
			expect(received).toHaveLength(1);
		} finally {
			service.stop();
			chmodSync(stateDir, 0o755);
			process.off("unhandledRejection", onRejection);
			warnSpy.mockRestore();
		}
	});

	it("persists a queue-rejected dispatch and later delivers it, but refuses an event with no desk", async () => {
		const stateDir = join(tempDir(), "state", "dispatch");
		const received: WakeEvent[] = [];
		let accept = false;
		const service = new DurableDispatchService({
			stateDir,
			bot: {
				enqueueEvent(next) {
					if (!accept) return false;
					received.push(next);
					return true;
				},
			},
		});

		await expect(service.dispatch(event())).resolves.toBe("queued");
		expect(readdirSync(stateDir)).toHaveLength(1);
		expect(received).toEqual([]);

		accept = true;
		await service.drainOnce();
		expect(received).toHaveLength(1);
		expect(received[0]?.dispatchId).toBeTruthy();

		// A producer that forgot its desk is refused before anything is persisted —
		// admission could never check such a wake against the channel's binding.
		const before = readdirSync(stateDir).length;
		await expect(service.dispatch({ ...event(), desk: undefined as unknown as string, ts: "456" })).resolves.toBe(
			"not_accepted",
		);
		expect(readdirSync(stateDir)).toHaveLength(before);
		expect(received).toHaveLength(1);

		// A record for a transport that is switched off or not yet started waits on disk, untried
		// and uncounted, and goes out once the transport comes ready.
		let reachable = false;
		const offService = new DurableDispatchService({
			stateDir,
			isReachable: () => reachable,
			bot: {
				enqueueEvent(next) {
					received.push(next);
					return true;
				},
			},
		});
		const waiting = { ...event(), ts: "789", text: "[EVENT:wait] later" };
		await expect(offService.dispatch(waiting)).resolves.toBe("queued");
		await offService.drainOnce();
		expect(received).toHaveLength(1);
		const pending = readdirSync(stateDir)
			.map((name) => JSON.parse(readFileSync(join(stateDir, name), "utf-8")))
			.find((record) => record.event.text === waiting.text);
		expect(pending).toMatchObject({ status: "pending", deliveries: 0 });
		reachable = true;
		await offService.drainOnce();
		expect(received.map((next) => next.text)).toContain(waiting.text);
	});

	it("replays an expired lease after a restart and removes it only after completion", async () => {
		const stateDir = join(tempDir(), "state", "dispatch");
		const first: WakeEvent[] = [];
		const firstService = new DurableDispatchService({
			stateDir,
			leaseMs: 100,
			bot: {
				enqueueEvent(next) {
					first.push(next);
					return true;
				},
			},
		});
		await firstService.dispatch(event());
		const id = first[0]?.dispatchId;
		expect(id).toBeTruthy();

		const replayed: WakeEvent[] = [];
		const restarted = new DurableDispatchService({
			stateDir,
			leaseMs: 100,
			bot: {
				enqueueEvent(next) {
					replayed.push(next);
					return true;
				},
			},
		});
		await restarted.drainOnce(Date.now() + 101);
		expect(replayed).toHaveLength(1);
		await restarted.markStarted(id);
		await restarted.markCompleted(id);
		expect(existsSync(join(stateDir, `${id}.json`))).toBe(false);
	});

	it("marks a redelivered wake without changing its identity or stored text (spec 031, D3)", async () => {
		const stateDir = join(tempDir(), "state", "dispatch");
		const delivered: WakeEvent[] = [];
		const service = new DurableDispatchService({
			stateDir,
			leaseMs: 100,
			bot: {
				enqueueEvent(next) {
					delivered.push(next);
					return true;
				},
			},
		});
		await service.dispatch(event());
		expect(delivered[0]?.text).toBe("[EVENT:once] do work");
		expect(delivered[0]?.text).not.toContain("REDELIVERY");

		await service.drainOnce(Date.now() + 101);
		expect(delivered).toHaveLength(2);
		expect(delivered[1]?.text).toContain("[REDELIVERY:2]");
		expect(delivered[1]?.text).toContain("[EVENT:once] do work");
		// Identity and the persisted record must be untouched by the notice.
		expect(delivered[1]?.dispatchId).toBe(delivered[0]?.dispatchId);
		const stored = JSON.parse(readFileSync(join(stateDir, `${delivered[0]?.dispatchId}.json`), "utf-8"));
		expect(stored.event.text).toBe("[EVENT:once] do work");
	});

	it("renews a running turn's lease — persisting only past the half-life — so it never redelivers itself (spec 031, D2)", async () => {
		vi.useFakeTimers();
		const start = new Date("2026-01-01T00:00:00.000Z");
		vi.setSystemTime(start);

		const stateDir = join(tempDir(), "state", "dispatch");
		const delivered: WakeEvent[] = [];
		const leaseMs = 100_000;
		const service = new DurableDispatchService({
			stateDir,
			leaseMs,
			bot: {
				enqueueEvent(next) {
					delivered.push(next);
					return true;
				},
			},
		});
		await service.dispatch(event());
		const id = delivered[0]?.dispatchId;
		await service.markStarted(id);
		const path = join(stateDir, `${id}.json`);
		const leaseAfterStart = JSON.parse(readFileSync(path, "utf-8")).leaseExpiresAt;

		// Well before the half-life (50s into a 100s lease): drain must not touch the file.
		vi.setSystemTime(new Date(start.getTime() + 10_000));
		await service.drainOnce(Date.now());
		expect(JSON.parse(readFileSync(path, "utf-8")).leaseExpiresAt).toBe(leaseAfterStart);

		// Past the half-life: drain renews and persists the new expiry.
		vi.setSystemTime(new Date(start.getTime() + 60_000));
		await service.drainOnce(Date.now());
		const leaseAfterRenewal = JSON.parse(readFileSync(path, "utf-8")).leaseExpiresAt;
		expect(leaseAfterRenewal).not.toBe(leaseAfterStart);

		// A turn far longer than its lease must not redeliver its own wake underneath itself.
		vi.setSystemTime(new Date(start.getTime() + 200_000));
		await service.drainOnce(Date.now());
		vi.setSystemTime(new Date(start.getTime() + 300_000));
		await service.drainOnce(Date.now());
		expect(delivered).toHaveLength(1);

		await service.markCompleted(id);
		expect(existsSync(path)).toBe(false);
	});

	it("redelivers a started record once this process no longer holds its liveness claim (spec 031, D2)", async () => {
		const stateDir = join(tempDir(), "state", "dispatch");
		const delivered: WakeEvent[] = [];
		const service = new DurableDispatchService({
			stateDir,
			leaseMs: 100,
			bot: {
				enqueueEvent(next) {
					delivered.push(next);
					return true;
				},
			},
		});
		await service.dispatch(event());
		await service.markStarted(delivered[0]?.dispatchId);

		// A restarted process holds no liveness claim, so the dead turn's record is replayed.
		const restarted = new DurableDispatchService({
			stateDir,
			leaseMs: 100,
			bot: {
				enqueueEvent(next) {
					delivered.push(next);
					return true;
				},
			},
		});
		await restarted.drainOnce(Date.now() + 101);
		expect(delivered).toHaveLength(2);

		// The same holds in-process after /stop: cancelChannel drops the liveness claim, so the
		// renew branch no longer keeps the stopped turn's record alive forever.
		await service.dispatch(event());
		await service.markStarted(delivered.at(-1)?.dispatchId);
		expect(await service.cancelChannel("dingtalk:dm:1")).toBe(1);

		await service.drainOnce();
		expect(delivered).toHaveLength(3);
	});

	it("cancelChannel clears an in-flight lease so the next drain retries immediately", async () => {
		const stateDir = join(tempDir(), "state", "dispatch");
		const delivered: WakeEvent[] = [];
		const service = new DurableDispatchService({
			stateDir,
			leaseMs: 15 * 60_000,
			bot: {
				enqueueEvent(next) {
					delivered.push(next);
					return true;
				},
			},
		});
		await service.dispatch(event());
		expect(delivered).toHaveLength(1);

		// Simulate the record still being "in flight" (queued, long lease) when the
		// user hits /stop for that channel.
		const canceled = await service.cancelChannel("dingtalk:dm:1");
		expect(canceled).toBe(1);

		// Without cancelChannel this record would sit until the 15m lease expires;
		// after cancelling, the very next drain redelivers it.
		await service.drainOnce();
		expect(delivered).toHaveLength(2);

		expect(await service.cancelChannel("some-other-channel")).toBe(0);
	});

	it("ignores token-guarded settlement from a retired delivery after cancelChannel and redelivery", async () => {
		const stateDir = join(tempDir(), "state", "dispatch");
		const delivered: WakeEvent[] = [];
		const service = new DurableDispatchService({
			stateDir,
			leaseMs: 15 * 60_000,
			bot: {
				enqueueEvent(next) {
					delivered.push(next);
					return true;
				},
			},
		});
		const wake = { ...event(), dispatchId: "dispatch-tok-1" };
		await service.dispatch(wake);
		expect(await service.markStarted(wake.dispatchId)).toBe(true);
		const oldToken = service.claimTokenOf(wake.dispatchId);
		expect(oldToken).toBeDefined();

		await service.cancelChannel(wake.channelId);
		await service.drainOnce();
		expect(delivered).toHaveLength(2);
		expect(await service.markStarted(wake.dispatchId)).toBe(true);
		const newToken = service.claimTokenOf(wake.dispatchId);
		expect(newToken).toBeDefined();
		expect(newToken).not.toBe(oldToken);

		// Stale token from the first delivery must not delete or reset the live second delivery.
		await service.markCompleted(wake.dispatchId, oldToken);
		await service.markRetryable(wake.dispatchId, oldToken);
		expect(service.claimTokenOf(wake.dispatchId)).toBe(newToken);
		await service.markCompleted(wake.dispatchId, newToken);
		expect(service.claimTokenOf(wake.dispatchId)).toBeUndefined();
	});

	it("backs off a markRetryable failure instead of redelivering on the very next tick", async () => {
		vi.useFakeTimers();
		const start = new Date("2026-01-01T00:00:00.000Z");
		vi.setSystemTime(start);

		const stateDir = join(tempDir(), "state", "dispatch");
		const delivered: WakeEvent[] = [];
		const service = new DurableDispatchService({
			stateDir,
			bot: {
				enqueueEvent(next) {
					delivered.push(next);
					return true;
				},
			},
		});
		await service.dispatch(event());
		expect(delivered).toHaveLength(1);
		const id = delivered[0]?.dispatchId;

		// The handler claimed the turn, then failed structurally (not a queue race) — markRetryable
		// must not make it eligible for redelivery on the very next 30s drain tick.
		await service.markStarted(id);
		await service.markRetryable(id);

		vi.setSystemTime(new Date(start.getTime() + 5_000));
		await service.drainOnce(Date.now());
		expect(delivered).toHaveLength(1);

		vi.setSystemTime(new Date(start.getTime() + 31_000));
		await service.drainOnce(Date.now());
		expect(delivered).toHaveLength(2);
	});

	it("gives up after repeated markRetryable failures and notifies onExhausted exactly once", async () => {
		vi.useFakeTimers();
		let now = new Date("2026-01-01T00:00:00.000Z");
		vi.setSystemTime(now);

		const stateDir = join(tempDir(), "state", "dispatch");
		const delivered: WakeEvent[] = [];
		const exhausted: DurableDispatchRecord[] = [];
		const retentionMs = 60 * 60_000;
		const service = new DurableDispatchService({
			stateDir,
			exhaustedRetentionMs: retentionMs,
			bot: {
				enqueueEvent(next) {
					delivered.push(next);
					return true;
				},
			},
			onExhausted: (record) => {
				exhausted.push(record);
			},
		});
		await service.dispatch(event());
		const id = delivered[0]?.dispatchId;

		// A structural failure (disk full, permissions) that repeats on every delivery must
		// eventually stop retrying instead of looping every 30s forever.
		for (let i = 0; i < 12 && exhausted.length === 0; i++) {
			await service.markStarted(id);
			await service.markRetryable(id);
			now = new Date(now.getTime() + 20 * 60_000); // well past the capped backoff
			vi.setSystemTime(now);
			await service.drainOnce(Date.now());
		}

		expect(exhausted).toHaveLength(1);
		expect(exhausted[0]?.id).toBe(id);
		const deliveredCount = delivered.length;
		expect(deliveredCount).toBeGreaterThan(1);
		expect(deliveredCount).toBeLessThan(12);

		const stored = JSON.parse(readFileSync(join(stateDir, `${id}.json`), "utf-8"));
		expect(stored.status).toBe("exhausted");

		// The poison-pilled record is neither redelivered nor re-notified while within retention.
		now = new Date(now.getTime() + 20 * 60_000);
		vi.setSystemTime(now);
		await service.drainOnce(Date.now());
		expect(delivered).toHaveLength(deliveredCount);
		expect(exhausted).toHaveLength(1);
		expect(existsSync(join(stateDir, `${id}.json`))).toBe(true);

		// Once the dead-letter retention window elapses, drainOnce unlinks it so dead letters do not accumulate forever.
		now = new Date(now.getTime() + retentionMs);
		vi.setSystemTime(now);
		await service.drainOnce(Date.now());
		expect(existsSync(join(stateDir, `${id}.json`))).toBe(false);

		// Regression (P2-3d): drainOnce drains backlog by createdAt FIFO, not encoded filename lexicographical order
		// (`event:...` sorts alphabetically before `subagent:...`, which previously starved older subagent wakes).
		let slots = 0;
		const ordered: string[] = [];
		const fifoService = new DurableDispatchService({
			stateDir,
			bot: {
				enqueueEvent(next) {
					if (slots <= 0) return false;
					slots--;
					ordered.push(next.dispatchId!);
					return true;
				},
			},
		});
		await fifoService.dispatch({ ...event(), dispatchId: "subagent:news:older:done" });
		now = new Date(now.getTime() + 5_000);
		vi.setSystemTime(now);
		await fifoService.dispatch({ ...event(), dispatchId: "event:news:newer:1" });
		slots = 1;
		await fifoService.drainOnce(Date.now());
		expect(ordered).toEqual(["subagent:news:older:done"]);
	});

	it("keeps a dispatch id containing a channel-id slash on one flat file, so a fresh instance can still find it (R1)", async () => {
		// DingTalk group ids are base64 and routinely contain `/` (channel/channel-id.ts); a business id
		// derived from one used to become the filename verbatim, silently turning into a nested
		// path a flat readdir (what drainOnce/cancelChannel actually do) can never see again.
		const stateDir = join(tempDir(), "state", "dispatch");
		const delivered: WakeEvent[] = [];
		const dispatchId = "subagent:dingtalk:group:a/b=:run-1:done";
		const service = new DurableDispatchService({
			stateDir,
			bot: {
				enqueueEvent(next) {
					delivered.push(next);
					return true;
				},
			},
		});
		await service.dispatch({ ...event(), dispatchId });
		expect(delivered).toHaveLength(1);

		const entries = readdirSync(stateDir, { withFileTypes: true });
		expect(entries).toHaveLength(1);
		expect(entries[0]?.isFile()).toBe(true);

		// A "restart" is just a new instance over the same directory; it must still see the record.
		const restarted = new DurableDispatchService({ stateDir, bot: { enqueueEvent: () => true } });
		expect(await restarted.cancelChannel(event().channelId)).toBe(1);
	});

	it("does not burn a delivery attempt on admission rejection, only on real failures (R2)", async () => {
		// A full ChannelQueue or a stopped bot rejects `enqueueEvent` immediately — the handler
		// never ran and never got a chance to fail. Counting that against MAX_DELIVERIES meant a
		// few minutes of congestion could permanently exhaust a record that was never actually
		// tried, discarding the message it carried for good.
		const stateDir = join(tempDir(), "state", "dispatch");
		let accept = false;
		const delivered: WakeEvent[] = [];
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
		await service.dispatch(event());
		const id = readdirSync(stateDir)[0]?.replace(/\.json$/, "");
		expect(id).toBeTruthy();

		// Far past MAX_DELIVERIES (8) worth of congestion — none of it a real delivery attempt.
		for (let i = 0; i < 20; i++) {
			await service.drainOnce();
		}
		const stored = JSON.parse(readFileSync(join(stateDir, `${id}.json`), "utf-8"));
		expect(stored.status).toBe("pending");
		expect(stored.deliveries).toBe(0);

		// Capacity returns: the record is still eligible, not exhausted.
		accept = true;
		await service.drainOnce();
		expect(delivered).toHaveLength(1);
	});

	// Spec 053 F1.1: the exhausted-wake notice used to forward `event.text` and `event.user` — the
	// model's English prompt and the internal producer tag, sent to the user.
	it("names the wake's delegation in the exhausted notice without forwarding the prompt or producer tag", () => {
		const wake: WakeEvent = {
			...event(),
			channelId: "dingtalk:group:cid+a/b==",
			producer: "SUBAGENT",
			text: "[SUBAGENT:run_k2x9] Delegation finished. Continue whatever was waiting. If it needs no follow-up, respond with exactly [SILENT].",
			dispatchId: "subagent:news:run_k2x9:done",
		};
		const record: DurableDispatchRecord = {
			version: 1,
			id: wake.dispatchId as string,
			createdAt: new Date().toISOString(),
			status: "exhausted",
			event: wake,
			deliveries: 8,
		};
		const stateDir = join(tempDir(), "state", "dispatch");
		const notice = renderDispatchExhaustedNotice(record, stateDir);

		expect(notice).not.toContain("SUBAGENT:");
		expect(notice).not.toContain("[SILENT]");
		expect(notice).toContain("/subagents show run_k2x9");
		// An absolute path to the kept record, not a path relative to an unnamed directory.
		expect(notice).toContain(stateDir);
	});
});

describe("DurableDispatchService.absorbPending (completion-wake coalescing)", () => {
	function wake(channelId: string, runId: string, text = `[SUBAGENT:${runId}] finished`): WakeEvent {
		return {
			source: "wake",
			channelId,
			ts: String(Date.now()),
			producer: "SUBAGENT",
			text,
			dispatchId: `subagent:${channelId}:${runId}:done`,
			desk: "news",
		};
	}

	function capturingService(stateDir: string, accept: () => boolean = () => true) {
		const delivered: WakeEvent[] = [];
		const service = new DurableDispatchService({
			stateDir,
			bot: {
				enqueueEvent(next) {
					if (!accept()) return false;
					delivered.push(next);
					return true;
				},
			},
		});
		return { service, delivered };
	}

	const isWake = (candidate: WakeEvent) => candidate.producer === "SUBAGENT";

	it.each([true, false])(
		"preserves earlier claims and leaves a failed claim deliverable (queued=%s)",
		async (queued) => {
			const stateDir = join(tempDir(), "state", "dispatch");
			let accept = true;
			const { service, delivered } = capturingService(stateDir, () => accept);
			await service.dispatch(wake("dingtalk:dm:1", "run_a"));
			accept = queued;
			for (const [index, runId] of ["run_b", "run_c"].entries()) {
				await service.dispatch(wake("dingtalk:dm:1", runId));
				const path = join(stateDir, `${encodeURIComponent(`subagent:dingtalk:dm:1:${runId}:done`)}.json`);
				const record = JSON.parse(readFileSync(path, "utf-8"));
				record.createdAt = new Date(index).toISOString();
				await writeFile(path, JSON.stringify(record));
			}
			const failedId = "subagent:dingtalk:dm:1:run_c:done";
			const write = atomicFile.writeFileAtomically;
			const fault = vi
				.spyOn(atomicFile, "writeFileAtomically")
				.mockImplementation(async (path, content, options) => {
					if (
						path.endsWith(`${encodeURIComponent(failedId)}.json`) &&
						JSON.parse(String(content)).status === "running"
					) {
						throw new Error("injected ENOSPC");
					}
					await write(path, content, options);
				});
			await service.markStarted(delivered[0]?.dispatchId);
			const claimed = await service.absorbPending("dingtalk:dm:1", delivered[0]!.dispatchId!, isWake, 5);
			expect(claimed.map((item) => item.dispatchId)).toEqual(["subagent:dingtalk:dm:1:run_b:done"]);
			const failed = JSON.parse(readFileSync(join(stateDir, `${encodeURIComponent(failedId)}.json`), "utf-8"));
			expect(failed.status).toBe(queued ? "queued" : "pending");
			expect(failed.deliveries).toBe(queued ? 1 : 0);
			fault.mockRestore();
			for (const item of claimed) await service.markCompleted(item.dispatchId);
			await service.markCompleted(delivered[0]?.dispatchId);
			accept = true;
			await service.drainOnce(Date.now() + 20 * 60_000);
			expect(delivered.at(-1)?.dispatchId).toBe(failedId);
			expect(await service.markStarted(failedId)).toBe(true);
		},
	);

	it("folds this channel's waiting wakes into the starting turn and turns their stale deliveries away", async () => {
		const stateDir = join(tempDir(), "state", "dispatch");
		const { service, delivered } = capturingService(stateDir);
		await service.dispatch(wake("dingtalk:dm:1", "run_a"));
		await service.dispatch(wake("dingtalk:dm:1", "run_b"));
		await service.dispatch(wake("dingtalk:dm:2", "run_other"));
		await service.dispatch({ ...event(), dispatchId: "event:dingtalk:dm:1:x" });
		const primary = delivered[0]?.dispatchId as string;

		expect(await service.markStarted(primary)).toBe(true);
		const absorbed = await service.absorbPending("dingtalk:dm:1", primary, isWake, 5);

		// Only the same channel's matching wakes; never the primary, another channel, or an event.
		expect(absorbed.map((item) => item.dispatchId)).toEqual(["subagent:dingtalk:dm:1:run_b:done"]);
		// run_b's own queued delivery comes through later and must not run it a second time.
		expect(await service.markStarted("subagent:dingtalk:dm:1:run_b:done")).toBe(false);
		await service.markCompleted(primary);
		await service.markCompleted("subagent:dingtalk:dm:1:run_b:done");
		const remaining = readdirSync(stateDir).map((name) => decodeURIComponent(name));
		expect(remaining).toEqual(
			expect.arrayContaining(["subagent:dingtalk:dm:2:run_other:done.json", "event:dingtalk:dm:1:x.json"]),
		);
		expect(remaining).toHaveLength(2);
	});

	it("claims a never-delivered wake too, and the drain does not deliver it underneath the turn", async () => {
		const stateDir = join(tempDir(), "state", "dispatch");
		let accept = true;
		const { service, delivered } = capturingService(stateDir, () => accept);
		await service.dispatch(wake("dingtalk:dm:1", "run_a"));
		accept = false; // channel queue full: run_b stays pending on disk
		await service.dispatch(wake("dingtalk:dm:1", "run_b"));
		accept = true;
		const primary = delivered[0]?.dispatchId as string;
		await service.markStarted(primary);

		const absorbed = await service.absorbPending("dingtalk:dm:1", primary, isWake, 5);
		expect(absorbed).toHaveLength(1);
		await service.drainOnce();
		expect(delivered).toHaveLength(1);
	});

	it("lets /stop redeliver absorbed wakes on their own", async () => {
		const stateDir = join(tempDir(), "state", "dispatch");
		const { service, delivered } = capturingService(stateDir);
		await service.dispatch(wake("dingtalk:dm:1", "run_a"));
		await service.dispatch(wake("dingtalk:dm:1", "run_b"));
		const primary = delivered[0]?.dispatchId as string;
		await service.markStarted(primary);
		await service.absorbPending("dingtalk:dm:1", primary, isWake, 5);

		// /stop dropped the queued closures and reset the channel's in-flight records.
		await service.cancelChannel("dingtalk:dm:1");
		await service.drainOnce();
		const redelivered = delivered.slice(2).map((item) => item.dispatchId);
		expect(redelivered).toEqual(expect.arrayContaining([primary, "subagent:dingtalk:dm:1:run_b:done"]));
		// The redelivery of the formerly absorbed wake is a real delivery now, not a stale one.
		expect(await service.markStarted("subagent:dingtalk:dm:1:run_b:done")).toBe(true);
	});

	it("respects the limit, oldest first", async () => {
		const stateDir = join(tempDir(), "state", "dispatch");
		const { service, delivered } = capturingService(stateDir);
		for (const runId of ["run_a", "run_b", "run_c", "run_d"]) {
			await service.dispatch(wake("dingtalk:dm:1", runId));
			await new Promise((resolve) => setTimeout(resolve, 5));
		}
		const primary = delivered[0]?.dispatchId as string;
		await service.markStarted(primary);
		const absorbed = await service.absorbPending("dingtalk:dm:1", primary, isWake, 2);
		expect(absorbed.map((item) => item.dispatchId)).toEqual([
			"subagent:dingtalk:dm:1:run_b:done",
			"subagent:dingtalk:dm:1:run_c:done",
		]);
	});
});

it("preserves bad wake evidence, rejects direct access faults, and drains healthy records across fresh instances", async () => {
	// Mutation 2026-11-08: treating corrupt JSON as absent makes dispatch resolve true (confirmed red).
	// Risk: corrupt/EIO records look absent and get overwritten or accepted; one failed write stops all other wakes.
	const fs = await import("node:fs/promises");
	const read = fs.readFile;
	for (const mode of ["json", "structure", "status", "EIO", "EACCES"]) {
		const stateDir = tempDir();
		const bad = { ...event(), dispatchId: "a" };
		const healthy = { ...event(), dispatchId: "b" };
		const initial = new DurableDispatchService({ stateDir, bot: { enqueueEvent: () => false } });
		await initial.dispatch(bad);
		await initial.dispatch(healthy);
		const path = join(stateDir, "a.json");
		const raw = readFileSync(path, "utf-8");
		const damaged =
			mode === "json"
				? "{bad"
				: mode === "status"
					? JSON.stringify({ ...JSON.parse(raw), status: ["pending"] })
					: JSON.stringify({ ...JSON.parse(raw), leaseExpiresAt: "not-a-date" });
		if (["json", "structure", "status"].includes(mode)) await writeFile(path, damaged);
		const fault = vi.spyOn(fs, "readFile").mockImplementation((...args: Parameters<typeof read>) => {
			if (String(args[0]) === path && ["EIO", "EACCES"].includes(mode))
				return Promise.reject(Object.assign(new Error(mode), { code: mode }));
			return read(...args);
		});
		const received: WakeEvent[] = [];
		const recovered = new DurableDispatchService({
			stateDir,
			bot: {
				enqueueEvent: (wake) => {
					received.push(wake);
					return true;
				},
			},
		});
		await expect(recovered.dispatch(bad)).rejects.toThrow();
		await expect(recovered.markStarted("a")).rejects.toThrow();
		await recovered.drainOnce();
		expect(received.map((wake) => wake.dispatchId)).toEqual(["b"]);
		expect(readFileSync(path, "utf-8")).toBe(["json", "structure", "status"].includes(mode) ? damaged : raw);
		fault.mockRestore();
		await writeFile(path, raw);
		await recovered.drainOnce();
		expect(received.map((wake) => wake.dispatchId)).toEqual(["b", "a"]);
		const unlink = vi.spyOn(fs, "unlink").mockRejectedValueOnce(Object.assign(new Error("EIO"), { code: "EIO" }));
		await expect(recovered.markCompleted("a")).rejects.toThrow("EIO");
		expect(existsSync(path)).toBe(true);
		unlink.mockRestore();
	}
	// Shutdown must await an already-started atomic write, rather than only clearing the interval.
	const pendingDir = tempDir();
	const pendingService = new DurableDispatchService({ stateDir: pendingDir, bot: { enqueueEvent: () => true } });
	let entered!: () => void;
	const arrival = new Promise<void>((resolve) => {
		entered = resolve;
	});
	let release!: () => void;
	const hold = new Promise<void>((resolve) => {
		release = resolve;
	});
	const write = atomicFile.writeFileAtomically;
	const writeFault = vi.spyOn(atomicFile, "writeFileAtomically").mockImplementation(async (...args) => {
		if (args[0].startsWith(pendingDir)) {
			entered();
			await hold;
		}
		await write(...args);
	});
	const dispatch = pendingService.dispatch(event());
	await arrival;
	pendingService.stop();
	let flushed = false;
	const flush = pendingService.flush().then(() => {
		flushed = true;
	});
	await Promise.resolve();
	expect(flushed).toBe(false);
	expect(await pendingService.dispatch({ ...event(), dispatchId: "late" })).toBe("not_accepted");
	release();
	await dispatch;
	await flush;
	expect(flushed).toBe(true);
	writeFault.mockRestore();
	const service = new DurableDispatchService({ stateDir: tempDir(), bot: { enqueueEvent: () => true } });
	vi.spyOn(fs, "readdir").mockRejectedValue(Object.assign(new Error("EACCES"), { code: "EACCES" }));
	await expect(service.drainOnce()).rejects.toThrow("EACCES");
	await expect(service.cancelChannel("dingtalk:dm:1")).rejects.toThrow("EACCES");
});

describe("B1 startup stale orchestration dispatch recovery", () => {
	it("recovers stale queued/running orchestration records immediately while preserving deliveries, backoff, exhausted, non-orchestration, and live in-process leases", async () => {
		const stateDir = join(tempDir(), "state", "dispatch-b1");
		const futureLease = new Date(Date.now() + 15 * 60_000).toISOString();
		const futureBackoff = new Date(Date.now() + 5 * 60_000).toISOString();
		const nowIso = new Date().toISOString();

		const seed = async (record: DurableDispatchRecord) => {
			await atomicFile.writeFileAtomically(
				join(stateDir, `${encodeURIComponent(record.id)}.json`),
				`${JSON.stringify(record)}\n`,
			);
		};

		// 1. Stale `running` job wake from crashed process -> MUST recover to pending (lease cleared, deliveries=1 kept)
		await seed({
			version: 1,
			id: "job:news:j1:done",
			createdAt: nowIso,
			status: "running",
			deliveries: 1,
			leaseExpiresAt: futureLease,
			event: {
				source: "wake",
				channelId: "dingtalk:dm:1",
				desk: "news",
				producer: "JOB",
				ts: "1",
				dispatchId: "job:news:j1:done",
				text: "[JOB:j1] done",
			},
		});
		// 2. Stale `queued` subagent update from crashed process -> MUST recover
		await seed({
			version: 1,
			id: "subagent:news:run_u1:update:1",
			createdAt: nowIso,
			status: "queued",
			deliveries: 1,
			leaseExpiresAt: futureLease,
			event: {
				source: "wake",
				channelId: "dingtalk:dm:1",
				desk: "news",
				producer: "SUBAGENT",
				ts: "2",
				dispatchId: "subagent:news:run_u1:update:1",
				text: "[SUBAGENT_UPDATE:run_u1] urgent",
			},
		});
		// 3. Pending record with retry backoff (`nextAttemptAt`) -> MUST stay backed off
		await seed({
			version: 1,
			id: "job:news:j_backoff:done",
			createdAt: nowIso,
			status: "pending",
			deliveries: 2,
			nextAttemptAt: futureBackoff,
			event: {
				source: "wake",
				channelId: "dingtalk:dm:1",
				desk: "news",
				producer: "JOB",
				ts: "3",
				dispatchId: "job:news:j_backoff:done",
				text: "[JOB:j_backoff] retry later",
			},
		});
		// 4. Exhausted dead-letter record -> MUST stay exhausted
		await seed({
			version: 1,
			id: "subagent:news:run_dead:done",
			createdAt: nowIso,
			status: "exhausted",
			deliveries: 8,
			exhaustedAt: nowIso,
			event: {
				source: "wake",
				channelId: "dingtalk:dm:1",
				desk: "news",
				producer: "SUBAGENT",
				ts: "4",
				dispatchId: "subagent:news:run_dead:done",
				text: "[SUBAGENT:run_dead] dead",
			},
		});
		// 5. Non-orchestration scheduled event record (`running`) -> MUST NOT be touched
		await seed({
			version: 1,
			id: "event:news:daily.json:1",
			createdAt: nowIso,
			status: "running",
			deliveries: 1,
			leaseExpiresAt: futureLease,
			event: {
				source: "wake",
				channelId: "dingtalk:dm:1",
				desk: "news",
				producer: "EVENT",
				ts: "5",
				dispatchId: "event:news:daily.json:1",
				text: "[EVENT:daily.json] check",
			},
		});

		// Without explicit startup recovery, normal `drainOnce` does NOT touch active 15m leases!
		const deliveredWithoutRecovery: WakeEvent[] = [];
		const noRecovery = new DurableDispatchService({
			stateDir,
			bot: {
				enqueueEvent(next) {
					deliveredWithoutRecovery.push(next);
					return true;
				},
			},
		});
		await noRecovery.drainOnce();
		expect(deliveredWithoutRecovery).toEqual([]);

		// With explicit one-shot startup recovery + unreachable transport: recovers to pending,
		// does NOT burn deliveries while unreachable, then delivers with [REDELIVERY:2] once reachable!
		let reachable = false;
		const delivered: WakeEvent[] = [];
		const restarted = new DurableDispatchService({
			stateDir,
			isReachable: () => reachable,
			bot: {
				enqueueEvent(next) {
					delivered.push(next);
					return true;
				},
			},
		});
		await expect(restarted.recoverStaleOrchestrationDispatches()).resolves.toBe(2);
		// Second call on the same instance is a one-shot no-op.
		await expect(restarted.recoverStaleOrchestrationDispatches()).resolves.toBe(0);

		await restarted.drainOnce();
		expect(delivered).toEqual([]);
		const j1Before = JSON.parse(
			readFileSync(join(stateDir, `${encodeURIComponent("job:news:j1:done")}.json`), "utf-8"),
		);
		expect(j1Before).toMatchObject({ status: "pending", deliveries: 1 });
		expect(j1Before.leaseExpiresAt).toBeUndefined();

		reachable = true;
		await restarted.drainOnce();
		expect(delivered.map((d) => d.dispatchId)).toEqual(["job:news:j1:done", "subagent:news:run_u1:update:1"]);
		expect(delivered[0]!.text).toContain("[REDELIVERY:2]");
		expect(delivered[1]!.text).toContain("[REDELIVERY:2]");

		// Unrelated, backed-off, and exhausted records were untouched!
		expect(
			JSON.parse(readFileSync(join(stateDir, `${encodeURIComponent("job:news:j_backoff:done")}.json`), "utf-8")),
		).toMatchObject({ status: "pending", deliveries: 2, nextAttemptAt: futureBackoff });
		expect(
			JSON.parse(readFileSync(join(stateDir, `${encodeURIComponent("subagent:news:run_dead:done")}.json`), "utf-8")),
		).toMatchObject({ status: "exhausted", deliveries: 8 });
		expect(
			JSON.parse(readFileSync(join(stateDir, `${encodeURIComponent("event:news:daily.json:1")}.json`), "utf-8")),
		).toMatchObject({ status: "running", leaseExpiresAt: futureLease });

		// A live in-process lease held by `restarted` itself is NEVER revoked.
		await expect(restarted.markStarted("job:news:j1:done")).resolves.toBe(true);
		const liveInstance = new DurableDispatchService({
			stateDir,
			bot: { enqueueEvent: () => true },
		});
		// Simulate live ownership on a fresh instance before recovery is called:
		await liveInstance.dispatch({
			source: "wake",
			channelId: "dingtalk:dm:1",
			desk: "news",
			producer: "JOB",
			ts: "9",
			dispatchId: "job:news:live_self:done",
			text: "[JOB:live_self] live",
		});
		await liveInstance.markStarted("job:news:live_self:done");
		await liveInstance.recoverStaleOrchestrationDispatches();
		const liveRecord = JSON.parse(
			readFileSync(join(stateDir, `${encodeURIComponent("job:news:live_self:done")}.json`), "utf-8"),
		);
		expect(liveRecord.status).toBe("running");
	});
});
