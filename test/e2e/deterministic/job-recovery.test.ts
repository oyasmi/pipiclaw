import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDeskRecord } from "../../../src/desk/registry.js";
import { crash, startDaemon } from "../../support/daemon-process.js";
import { reply } from "../../support/mock-provider/script.js";
import { startMockProvider } from "../../support/mock-provider/server.js";
import { cleanupE2ETestHome, createDeterministicHome } from "../../support/setup.js";

const CHANNEL = "dingtalk:dm:b1-crash";
const DESK = "e2e";

describe("E2E deterministic: B1 separate-daemon crash recovery without clock advance", () => {
	let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined;
	let model: Awaited<ReturnType<typeof startMockProvider>> | undefined;
	let homeDir: string | undefined;

	afterEach(async () => {
		if (daemon) await crash(daemon.child);
		daemon = undefined;
		await model?.close();
		model = undefined;
		if (homeDir) cleanupE2ETestHome(homeDir);
		homeDir = undefined;
	});

	it("recovers live background job, stale injected wake, and stale unconfirmed tool-pickup dispatch across real SIGKILL restarts with zero clock advance", async () => {
		// Regression class: after SIGKILL, in-flight orchestration dispatches (`status: "running"` or
		// `"queued"`) retained a 15-minute live lease from the dead process, stalling recovery until
		// lease expiry even though the new daemon holds the exclusive daemon lock.
		// Mutation check: comment out `await durableDispatch.recoverStaleOrchestrationDispatches()` in
		// `src/runtime/bootstrap.ts`; Cases 2 (unconsumed injected wake) and 3 (unconfirmed tool
		// pickup) time out because neither stale 15m-leased record drains after restart.
		model = await startMockProvider();
		const home = createDeterministicHome({ mockBaseUrl: model.baseUrl });
		homeDir = home.homeDir;
		createDeskRecord(home.workspaceDir, DESK, new Date());
		writeFileSync(
			join(home.workspaceDir, "desk-bindings.json"),
			JSON.stringify({ version: 1, bindings: { [CHANNEL]: { desk: DESK, boundAt: new Date().toISOString() } } }),
		);

		const dispatchDir = join(homeDir, "state", "dispatch");
		const releaseFlag = join(homeDir, "release-live-job.flag");
		const startedFlag = join(homeDir, "live-job-started.flag");

		// --- Case 1: Live background job survives SIGKILL and delivers pre+post crash output on restart ---
		model.script.route({
			name: "live-job-wake",
			when: (r) => r.isMainTurn && r.lastUserText.includes("B1_LIVE_POST_CRASH"),
			respond: [reply.text("live-job-recovered")],
		});

		daemon = await startDaemon(homeDir, "./daemon-worker.mjs", ["b1-recovery"]);
		const startedJob = (await daemon.call("job-start", {
			desk: DESK,
			channelId: CHANNEL,
			text: `printf 'B1_LIVE_PRE_CRASH\\n'; touch '${startedFlag}'; while [ ! -f '${releaseFlag}' ]; do sleep 0.05; done; printf 'B1_LIVE_POST_CRASH\\n'`,
		})) as { id: string; pid: number };
		expect(startedJob.id).toBeTruthy();
		await vi.waitFor(() => expect(existsSync(startedFlag)).toBe(true), { timeout: 5_000 });

		// SIGKILL the daemon while the detached background job is still running!
		await crash(daemon.child);
		daemon = undefined;

		// Restart a fresh daemon process (zero clock advance) and release the job so it exits after adoption.
		daemon = await startDaemon(homeDir, "./daemon-worker.mjs", ["b1-recovery"]);
		const adopted = (await daemon.call("job-list", { desk: DESK })) as Array<{ id: string; status: string }>;
		expect(adopted.find((j) => j.id === startedJob.id)?.status).toBe("running");

		writeFileSync(releaseFlag, "go\n");
		await vi.waitFor(() => expect(model!.requests.some((r) => r.matchedRoute === "live-job-wake")).toBe(true), {
			timeout: 10_000,
		});
		const liveReq = model.requests.find((r) => r.matchedRoute === "live-job-wake")!;
		expect(liveReq.lastUserText).toContain("B1_LIVE_PRE_CRASH");
		expect(liveReq.lastUserText).toContain("B1_LIVE_POST_CRASH");
		await vi.waitFor(() => {
			const files = existsSync(dispatchDir) ? readdirSync(dispatchDir).filter((f) => f.endsWith(".json")) : [];
			expect(files).toEqual([]);
		});

		// --- Case 2: SIGKILL after mid-turn wake injection accepted (`running` + 15m lease), before SDK consumed ---
		model.script.route({
			name: "c2-held-turn",
			when: (r) => r.isMainTurn && r.lastUserText.includes("B1_HOLD_FOR_INJECT"),
			respond: [reply.text("never-finishes")],
			repeat: true,
		});
		model.script.route({
			name: "c2-recovered-inject",
			when: (r) => r.isMainTurn && r.lastUserText.includes("B1_STALE_INJECT_MARKER"),
			respond: [reply.text("recovered-inject-ok")],
		});
		const c2Hold = model.script.hold({
			when: (r) => r.isMainTurn && r.lastUserText.includes("B1_HOLD_FOR_INJECT"),
		});
		void daemon.call("send", { channelId: CHANNEL, text: "B1_HOLD_FOR_INJECT" }).catch(() => undefined);
		await c2Hold.arrived;

		// Start a fast background job whose completion wake is injected into the held turn (`status: "running"`, 15m lease).
		const injJob = (await daemon.call("job-start", {
			desk: DESK,
			channelId: CHANNEL,
			text: "printf 'B1_STALE_INJECT_MARKER\\n'",
		})) as { id: string };
		const injFile = join(dispatchDir, `${encodeURIComponent(`job:${DESK}:${injJob.id}:done`)}.json`);
		await vi.waitFor(
			() => {
				expect(existsSync(injFile)).toBe(true);
				const rec = JSON.parse(readFileSync(injFile, "utf-8")) as { status: string; deliveries: number };
				expect(rec.status).toBe("running");
				expect(rec.deliveries).toBe(1);
			},
			{ timeout: 10_000 },
		);

		// SIGKILL the daemon BEFORE the held provider call returns or SDK consumes the injected wake!
		await crash(daemon.child);
		daemon = undefined;
		c2Hold.release();

		// Restart fresh daemon WITHOUT advancing clock -> immediate recovery + [REDELIVERY:2] + cleanup!
		daemon = await startDaemon(homeDir, "./daemon-worker.mjs", ["b1-recovery"]);
		await vi.waitFor(() => expect(model!.requests.some((r) => r.matchedRoute === "c2-recovered-inject")).toBe(true), {
			timeout: 15_000,
		});
		const c2Req = model.requests.find((r) => r.matchedRoute === "c2-recovered-inject")!;
		expect(c2Req.lastUserText).toContain("[REDELIVERY:2]");
		expect(c2Req.lastUserText).toContain("B1_STALE_INJECT_MARKER");
		await vi.waitFor(() => expect(existsSync(injFile)).toBe(false), { timeout: 10_000 });

		// --- Case 3: SIGKILL after `job op=output` claimed dispatch (`running` + 15m lease), before turn confirmation ---
		const c3GateFlag = join(homeDir, "release-c3-job.flag");
		const c3GatedJob = (await daemon.call("job-start", {
			desk: DESK,
			channelId: CHANNEL,
			text: `while [ ! -f '${c3GateFlag}' ]; do sleep 0.05; done; printf 'B1_STALE_PICKUP_GATED\\n'`,
		})) as { id: string };
		const c3GatedFile = join(dispatchDir, `${encodeURIComponent(`job:${DESK}:${c3GatedJob.id}:done`)}.json`);
		model.script.route({
			name: "c3-gated-step1",
			when: (r) =>
				r.isMainTurn &&
				r.lastUserText.includes("B1_GATED_PICKUP_CRASH") &&
				!r.messages.some((m) => m.role === "tool"),
			respond: [reply.toolCall("job", { op: "output", ids: [c3GatedJob.id], wait: true, timeout: 10 })],
		});
		model.script.route({
			name: "c3-gated-step2",
			when: (r) =>
				r.isMainTurn &&
				r.lastUserText.includes("B1_GATED_PICKUP_CRASH") &&
				r.messages.some((m) => m.role === "tool"),
			respond: [reply.text("never-confirmed")],
			repeat: true,
		});
		model.script.route({
			name: "c3-gated-recovered",
			when: (r) => r.isMainTurn && r.lastUserText.includes("B1_STALE_PICKUP_GATED"),
			respond: [reply.text("recovered-gated-pickup-ok")],
		});
		const c3GatedHold = model.script.hold({
			when: (r) =>
				r.isMainTurn &&
				r.lastUserText.includes("B1_GATED_PICKUP_CRASH") &&
				r.messages.some((m) => m.role === "tool"),
		});

		void daemon.call("send", { channelId: CHANNEL, text: "B1_GATED_PICKUP_CRASH" }).catch(() => undefined);
		// Release the gated job once step 1 begins waiting in `job op=output`.
		await vi.waitFor(() => expect(model!.requests.some((r) => r.matchedRoute === "c3-gated-step1")).toBe(true), {
			timeout: 10_000,
		});
		writeFileSync(c3GateFlag, "go\n");
		await c3GatedHold.arrived;

		// At step 2, `job op=output` has claimed the dispatch (`status: "running"`, 15m lease) and turn has NOT settled!
		expect(existsSync(c3GatedFile)).toBe(true);
		expect(JSON.parse(readFileSync(c3GatedFile, "utf-8"))).toMatchObject({ status: "running", deliveries: 1 });

		// SIGKILL the daemon BEFORE step 2 finishes or commits the cursor / deletes the dispatch!
		await crash(daemon.child);
		daemon = undefined;
		c3GatedHold.release();

		// Restart fresh daemon WITHOUT advancing clock -> immediate recovery + [REDELIVERY:2] + cleanup!
		daemon = await startDaemon(homeDir, "./daemon-worker.mjs", ["b1-recovery"]);
		await vi.waitFor(() => expect(model!.requests.some((r) => r.matchedRoute === "c3-gated-recovered")).toBe(true), {
			timeout: 15_000,
		});
		const c3Req = model.requests.find((r) => r.matchedRoute === "c3-gated-recovered")!;
		expect(c3Req.lastUserText).toContain("[REDELIVERY:2]");
		expect(c3Req.lastUserText).toContain("B1_STALE_PICKUP_GATED");
		await vi.waitFor(() => expect(existsSync(c3GatedFile)).toBe(false), { timeout: 10_000 });
	}, 45_000);
});
