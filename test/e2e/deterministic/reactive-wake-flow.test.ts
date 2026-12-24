import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDeterministicHarness, type DeterministicHarness, reply } from "../../support/runtime-harness.js";

describe("E2E deterministic: reactive mid-turn wake injection", () => {
	let harness: DeterministicHarness;
	afterEach(async () => {
		await harness.shutdown();
	});

	it("injects a background job completion mid-turn into the active chat turn so one consolidated reply is delivered", async () => {
		// Regression class: completion wakes arriving while a chat turn was busy waited in ChannelQueue
		// until the turn ended and triggered a separate second turn + second reply.
		// Mutation check: disable `tryInject` in DurableDispatchService and the job completion queues
		// behind BUSY_WORK instead of injecting before the 2nd LLM request inside BUSY_WORK.
		harness = await createDeterministicHarness({ services: true, jobSweepIntervalMs: 3_600_000 });
		const flagFile = join(harness.homeDir, "wake-now.flag");

		harness.model.script.route({
			name: "start-bg",
			when: (r) => r.isMainTurn && r.lastUserText.includes("START_MONITOR"),
			respond: [
				reply.toolCall("bash", {
					command: `while [ ! -f "${flagFile}" ]; do sleep 0.03; done; echo MID_TURN_JOB_RESULT_991`,
					async: true,
				}),
				reply.text("监控已启动。"),
			],
		});

		harness.model.script.route({
			name: "busy-turn",
			when: (r) => r.isMainTurn && r.lastUserText.includes("BUSY_WORK"),
			respond: [reply.toolCall("bash", { command: "echo STEP_ONE_DONE" })],
		});
		harness.model.script.route({
			name: "busy-turn-with-injected-wake",
			when: (r) => r.isMainTurn && r.lastUserText.includes("MID_TURN_JOB_RESULT_991"),
			respond: [reply.text("已综合第一步和后台监控结果 MID_TURN_JOB_RESULT_991，一次汇报完成。")],
		});

		await harness.sendUserMessage("START_MONITOR");
		await harness.waitForIdle();
		expect(harness.runtime.jobs.get(harness.desk).runningCount()).toBe(1);

		const beforePlainCount = harness.deliveries.filter((d) => d.method === "sendPlain").length;
		const dispatchDir = join(harness.homeDir, "state", "dispatch");

		const firstBusyGate = harness.model.script.hold({
			when: (r) => r.isMainTurn && r.lastUserText.includes("BUSY_WORK"),
		});

		const turnPromise = harness.sendUserMessage("BUSY_WORK 开始忙活");
		await firstBusyGate.arrived;

		// Trigger background job completion while the main turn is actively streaming, then wait
		// until WakeInjector claims the durable dispatch record (`status: "running"`) and injects it.
		writeFileSync(flagFile, "go\n");
		try {
			await vi.waitFor(
				() => {
					const files = readdirSync(dispatchDir).filter((f) => f.endsWith(".json"));
					const claimed = files.some((file) => {
						const raw = readFileSync(join(dispatchDir, file), "utf-8");
						return raw.includes("MID_TURN_JOB_RESULT_991") && raw.includes('"status":"running"');
					});
					expect(claimed).toBe(true);
				},
				{ timeout: 5_000 },
			);
		} finally {
			firstBusyGate.release();
		}
		await turnPromise;
		await harness.waitForIdle();

		// The 2nd LLM request inside the SAME turn carried the injected job output directly!
		const reqWithJob = harness.model.requests.find(
			(r) =>
				r.isMainTurn &&
				JSON.stringify(r.messages).includes("STEP_ONE_DONE") &&
				JSON.stringify(r.messages).includes("MID_TURN_JOB_RESULT_991"),
		);
		expect(
			reqWithJob,
			"injected job completion must arrive inside the active turn before its final answer",
		).toBeDefined();
		// Exactly ONE reply was delivered for the busy turn (not split into a second turn).
		const newReplies = harness.deliveries.filter((d) => d.method === "sendPlain").slice(beforePlainCount);
		expect(newReplies).toHaveLength(1);
		expect(newReplies[0].text).toContain("MID_TURN_JOB_RESULT_991");
		// Durable dispatch record was settled and deleted after the turn completed cleanly.
		expect(readdirSync(dispatchDir).filter((f) => f.endsWith(".json"))).toEqual([]);
	});

	it("fans out parallel internal sub-agents (including fork: true inheriting parent history) without stalling on grace, then wakes on completion", async () => {
		// Regression class: parallel internal sub-agent dispatches blocked the parent turn for the
		// full 10s sync grace window and could not inherit completed parent turns via `fork: true`.
		// Mutation check: disable `joinTurnDelegationBatch` or drop `captureParentForkSnapshot` and
		// the forked worker request lacks `PARENT_SECRET_CONTEXT_42`.
		harness = await createDeterministicHarness({ services: true });

		// Turn 1: establish a completed parent turn carrying context to be inherited by fork: true.
		harness.model.script.route({
			name: "seed-parent",
			when: (r) => r.isMainTurn && r.lastUserText.includes("PARENT_SECRET_CONTEXT_42"),
			respond: [reply.text("记住了 PARENT_SECRET_CONTEXT_42。")],
		});

		// Turn 2: parent fans out 2 concurrent built-in `scout` sub-agents (one with fork: true).
		harness.model.script.route({
			name: "fan-out",
			when: (r) => r.isMainTurn && r.lastUserText.includes("PARALLEL_FORK_GO"),
			respond: [
				reply.steps(
					{ toolCall: { name: "subagent", args: { agent: "scout", task: "FORKED_BRANCH_TASK", fork: true } } },
					{ toolCall: { name: "subagent", args: { agent: "scout", task: "FRESH_BRANCH_TASK" } } },
				),
				reply.text("已并行派出两个内置子代理。"),
			],
		});

		// Sub-agent workers (tool-enabled requests carrying each branch's task prompt):
		harness.model.script.route({
			name: "worker-forked",
			when: (r) => !r.lastUserText.includes("[SUBAGENT:") && r.lastUserText.includes("FORKED_BRANCH_TASK"),
			respond: [reply.text("FORKED_RESULT_OK")],
		});
		harness.model.script.route({
			name: "worker-fresh",
			when: (r) => !r.lastUserText.includes("[SUBAGENT:") && r.lastUserText.includes("FRESH_BRANCH_TASK"),
			respond: [reply.text("FRESH_RESULT_OK")],
		});

		// Completion wake(s) arriving back at main turn:
		harness.model.script.route({
			name: "parent-wake",
			when: (r) => r.lastUserText.includes("[SUBAGENT:"),
			respond: [reply.text("已收到全部子代理结果。")],
			repeat: true,
		});

		await harness.sendUserMessage("记住背景：PARENT_SECRET_CONTEXT_42");
		await harness.waitForIdle();

		// Hold both workers so we prove parallel dispatch detaches immediately (0ms) rather than
		// waiting 2s for CHAT_SYNC_GRACE_MS.
		const forkedGate = harness.model.script.hold({
			when: (r) => r.lastUserText.includes("FORKED_BRANCH_TASK"),
		});
		const freshGate = harness.model.script.hold({
			when: (r) => r.lastUserText.includes("FRESH_BRANCH_TASK"),
		});

		const fanOutStart = Date.now();
		const fanOutTurn = harness.sendUserMessage("PARALLEL_FORK_GO");
		try {
			await Promise.all([forkedGate.arrived, freshGate.arrived]);
			await fanOutTurn;
			// Parallel batch detached immediately (well under the 2000ms single-call grace window).
			expect(Date.now() - fanOutStart).toBeLessThan(1_500);
		} finally {
			forkedGate.release();
			freshGate.release();
		}

		await vi.waitFor(
			() => {
				const runs = harness.runtime.runs.get(harness.desk).list();
				expect(runs).toHaveLength(2);
				expect(runs.every((r) => r.status === "completed")).toBe(true);
			},
			{ timeout: 10_000 },
		);
		await harness.waitForIdle();

		// Forked worker inherited PARENT_SECRET_CONTEXT_42 from the completed parent turn; fresh worker did not.
		const forkedReq = harness.model.requests.find((r) => r.matchedRoute === "worker-forked");
		const freshReq = harness.model.requests.find((r) => r.matchedRoute === "worker-fresh");
		expect(forkedReq).toBeDefined();
		expect(freshReq).toBeDefined();
		expect(JSON.stringify(forkedReq!.messages)).toContain("PARENT_SECRET_CONTEXT_42");
		expect(JSON.stringify(freshReq!.messages)).not.toContain("PARENT_SECRET_CONTEXT_42");
	});
});
