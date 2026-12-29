import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { heldCommand } from "../../support/held-command.js";
import { createDeterministicHarness, type DeterministicHarness, reply } from "../../support/runtime-harness.js";

describe("E2E deterministic: background job chain", () => {
	let harness: DeterministicHarness;
	afterEach(async () => {
		await harness.shutdown();
	});

	it("A17: `bash async` runs detached in the desk cwd after write/sync-bash, finishes, and wakes the channel with its output", async () => {
		// Spec 067 mutation: remove FileStore.watchDirectory; with the sweep disabled, no completion request arrives.
		// Mutation check: set the job wake contract's `notify` to false and the wake turn
		// (route `saw-job` below) never runs.
		// H0.3 mutation check (2026-11-15): ignore `options.cwd` in DeskJobManager.start (falling back to `this.target.deskDir`),
		// or skip `releaseRunner` in DeskRuntime.cwd + the `existing.conversation.cwd === conversation.cwd` check in bootstrap.ts `getRunner`,
		// and the relative-path `write -> bash -> bash(async: true)` chain fails to produce `FROM_WRITE_FROM_SYNC_BASH` in `customCwd` / wake output (confirmed red).
		harness = await createDeterministicHarness({ services: true, jobSweepIntervalMs: 3_600_000 });

		const customCwd = join(harness.homeDir, "custom-cwd");
		mkdirSync(customCwd, { recursive: true });
		const job = await heldCommand(harness.homeDir, "JOB_OUTPUT_MARKER_7799");
		harness.model.script.route({
			name: "warmup",
			when: (r) => r.isMainTurn && r.lastUserText.includes("WARMUP"),
			respond: [reply.text("已就绪。")],
		});
		harness.model.script.route({
			name: "start-job",
			when: (r) => r.isMainTurn && r.lastUserText.includes("RUN_JOB"),
			respond: [
				reply.toolCall("write", { path: "rel-chain.txt", content: "FROM_WRITE" }),
				reply.toolCall("bash", { command: "printf '_FROM_SYNC_BASH' >> ./rel-chain.txt" }),
				reply.toolCall("bash", { command: `cat ./rel-chain.txt; ${job.command}`, async: true }),
				reply.text("已在后台启动作业。"),
			],
			repeat: true,
		});
		harness.model.script.route({
			name: "saw-job",
			when: (r) => r.isMainTurn && r.lastUserText.includes("JOB_OUTPUT_MARKER_7799"),
			respond: [reply.text("作业完成，我看到了输出。")],
			repeat: true,
		});

		// Warm up the runner + SDK session before changing `/desk cwd` so `getRunner` must invalidate the cached runner.
		await harness.sendUserMessage("WARMUP");
		await harness.waitForIdle();
		await harness.sendUserMessage(`/desk cwd ${customCwd}`);
		await harness.waitForIdle();

		const gate = harness.model.script.hold({
			when: (r) => r.isMainTurn && r.lastUserText.includes("JOB_OUTPUT_MARKER_7799"),
		});
		await harness.sendUserMessage("RUN_JOB 跑个后台命令");
		try {
			await job.arrived;
			await harness.runtime.jobs.get(harness.desk).list();
			job.release();
			await gate.arrived;
		} finally {
			gate.release();
			await job.close();
		}
		await harness.waitForIdle();

		expect(readFileSync(join(customCwd, "rel-chain.txt"), "utf8")).toBe("FROM_WRITE_FROM_SYNC_BASH");
		// The completion wake turn's request carried the job's captured output inline.
		const wakeReq = harness.model.requests.find((r) => r.matchedRoute === "saw-job");
		expect(wakeReq).toBeDefined();
		const wakeMessages = JSON.stringify(wakeReq!.messages);
		expect(wakeMessages).toContain("FROM_WRITE_FROM_SYNC_BASH");
		expect(wakeMessages).toContain("JOB_OUTPUT_MARKER_7799");
		expect(wakeMessages).not.toContain("Command: cat ./rel-chain.txt");
	});

	it("runs a while+if+sleep background monitor loop through command-guard, settles on hot path, and omits repeated <runtime_turn_context>", async () => {
		// Regression class: shell-parse rejected `while`/`if` loops and job wakes echoed full multiline
		// commands + repeated identical `<runtime_turn_context>` blocks across turns.
		// Mutation check: reject `while` in command-guard or re-emit `Command:` in buildJobCompletionWake.
		harness = await createDeterministicHarness({ services: true, jobSweepIntervalMs: 3_600_000 });
		const flagFile = join(harness.homeDir, "pr-approved.flag");
		const monitorScript = `while true; do if [ -f "${flagFile}" ]; then cat "${flagFile}"; exit 0; fi; sleep 0.05; done`;

		harness.model.script.route({
			name: "start-monitor",
			when: (r) => r.isMainTurn && r.lastUserText.includes("WATCH_PR"),
			respond: [reply.toolCall("bash", { command: monitorScript, async: true }), reply.text("已开始监控 PR 状态。")],
		});
		harness.model.script.route({
			name: "monitor-hit",
			when: (r) => r.isMainTurn && r.lastUserText.includes("PR_ACCEPTED_352"),
			respond: [reply.text("PR #352 已通过。")],
		});

		const gate = harness.model.script.hold({
			when: (r) => r.isMainTurn && r.lastUserText.includes("PR_ACCEPTED_352"),
		});
		await harness.sendUserMessage("WATCH_PR 盯着 PR 352");
		await harness.waitForIdle();
		expect(harness.runtime.jobs.get(harness.desk).runningCount()).toBe(1);

		writeFileSync(flagFile, "PR_ACCEPTED_352\n");
		try {
			await gate.arrived;
		} finally {
			gate.release();
		}
		await harness.waitForIdle();

		const startReq = harness.model.requests.find((r) => r.matchedRoute === "start-monitor");
		const wakeReq = harness.model.requests.find((r) => r.matchedRoute === "monitor-hit");
		expect(startReq).toBeDefined();
		expect(wakeReq).toBeDefined();
		// First turn carried <runtime_turn_context>; unchanged wake turn omitted duplicate capsule and full script echo.
		expect(startReq!.lastUserText).toContain("<runtime_turn_context>");
		expect(wakeReq!.lastUserText).not.toContain("<runtime_turn_context>");
		expect(wakeReq!.lastUserText).toContain("PR_ACCEPTED_352");
		expect(wakeReq!.lastUserText).not.toContain("Command:");
	});

	it("A1: delivers a short job result exactly once across pickup-before-flush, flush-before-pickup, queued-before-exec, and aborted rollback", async () => {
		// Regression class: announce() advanced modelCursor before wake confirmation, so job op=output
		// before WakeInjector debounce flush read empty output AND cancelled the pending wake (0 deliveries).
		// Mutation check: advance `record.modelCursor = deltaResult.nextCursor` inside `DeskJobManager.announce()`
		// and Order 1 receives `(no new output)` without `ORDER1_UNIQUE_TOKEN_701` (confirmed red).
		harness = await createDeterministicHarness({ services: true, jobSweepIntervalMs: 3_600_000 });
		const dispatchDir = join(harness.homeDir, "state", "dispatch");

		// --- Order 1: pickup before debounce flush ---
		// Model starts a quick real command via bash async, then immediately calls `job op=output wait=true`
		// in the same turn. Hot exit dispatches to WakeInjector (pending on disk), and `job op=output`
		// atomically claims + confirms it before the 80ms debounce flush fires -> 1 delivery, 0 extra turns.
		harness.model.script.route({
			name: "order1",
			when: (r) => r.isMainTurn && r.lastUserText.includes("ORDER1_RUN"),
			respond: [
				reply.toolCall("bash", { command: "printf '%s_%s\\n' ORDER1_UNIQUE TOKEN_701", async: true }),
				reply.toolCall("job", { op: "output", wait: true, timeout: 10 }),
				reply.text("ORDER1_DONE"),
			],
		});
		await harness.sendUserMessage("ORDER1_RUN");
		await harness.waitForIdle();
		// Give any stray 80ms debounce timer time to fire if claiming failed to suppress it.
		await new Promise((resolve) => setTimeout(resolve, 140));
		await harness.waitForIdle();

		const order1Reqs = harness.model.requests.filter((r) => r.matchedRoute === "order1");
		const sawOrder1InTool = order1Reqs.some((r) => JSON.stringify(r.messages).includes("ORDER1_UNIQUE_TOKEN_701"));
		expect(sawOrder1InTool, "Order 1 tool result must carry ORDER1_UNIQUE_TOKEN_701").toBe(true);
		// No stray extra wake turn was started for ORDER1.
		expect(harness.model.requests.filter((r) => r.lastUserText.includes("ORDER1_UNIQUE_TOKEN_701"))).toHaveLength(0);
		expect(readdirSync(dispatchDir).filter((f) => f.endsWith(".json"))).toEqual([]);

		// --- Order 2: flush (mid-turn wake injection) before pickup ---
		const flag2 = join(harness.homeDir, "order2.flag");
		let order2JobId = "";
		harness.model.script.route({
			name: "order2-start",
			when: (r) => r.isMainTurn && r.lastUserText.includes("ORDER2_START"),
			respond: [
				reply.toolCall("bash", {
					command: `while [ ! -f "${flag2}" ]; do sleep 0.02; done; printf '%s_%s\\n' ORDER2_UNIQUE TOKEN_702`,
					async: true,
				}),
				reply.text("ORDER2_STARTED"),
			],
		});
		await harness.sendUserMessage("ORDER2_START");
		await harness.waitForIdle();
		order2JobId = harness.runtime.jobs.get(harness.desk).listRunning()[0]?.id ?? "";
		expect(order2JobId).toBeTruthy();

		const reqBeforeOrder2 = harness.model.requests.length;
		harness.model.script.route({
			name: "order2-busy",
			when: (r) => r.isMainTurn && r.lastUserText.includes("ORDER2_BUSY"),
			respond: [reply.toolCall("job", { op: "output", ids: [order2JobId] }), reply.text("ORDER2_AFTER_TOOL")],
		});
		harness.model.script.route({
			name: "order2-injected",
			when: (r) => r.isMainTurn && r.lastUserText.includes("ORDER2_UNIQUE_TOKEN_702"),
			respond: [reply.text("ORDER2_HANDLED_ONCE")],
		});
		const busyGate2 = harness.model.script.hold({
			when: (r) => r.isMainTurn && r.lastUserText.includes("ORDER2_BUSY"),
		});
		const busyTurn2 = harness.sendUserMessage("ORDER2_BUSY");
		await busyGate2.arrived;
		// Let the job exit AND wait until WakeInjector has claimed the dispatch (`status: "running"`)
		// BEFORE releasing the model's `job op=output` call.
		writeFileSync(flag2, "go\n");
		try {
			await vi.waitFor(
				() => {
					const files = readdirSync(dispatchDir).filter((f) => f.endsWith(".json"));
					const claimed = files.some((f) => {
						const raw = readFileSync(join(dispatchDir, f), "utf-8");
						return raw.includes("ORDER2_UNIQUE_TOKEN_702") && raw.includes('"status":"running"');
					});
					expect(claimed).toBe(true);
				},
				{ timeout: 5_000 },
			);
		} finally {
			busyGate2.release();
		}
		await busyTurn2;
		await harness.waitForIdle();

		const order2NewReqs = harness.model.requests.slice(reqBeforeOrder2);
		// Tool saw already_claimed (did not cancel/steal) AND the injected wake delivered ORDER2_UNIQUE_TOKEN_702 once.
		expect(order2NewReqs.some((r) => JSON.stringify(r.messages).includes("already being delivered"))).toBe(true);
		expect(order2NewReqs.filter((r) => r.matchedRoute === "order2-injected")).toHaveLength(1);
		expect(readdirSync(dispatchDir).filter((f) => f.endsWith(".json"))).toEqual([]);

		// --- Order 3: wake already queued in ChannelQueue before pickup ---
		const flag3 = join(harness.homeDir, "order3.flag");
		harness.model.script.route({
			name: "order3-start",
			when: (r) => r.isMainTurn && r.lastUserText.includes("ORDER3_START"),
			respond: [
				reply.toolCall("bash", {
					command: `while [ ! -f "${flag3}" ]; do sleep 0.02; done; printf '%s_%s\\n' ORDER3_UNIQUE TOKEN_703`,
					async: true,
				}),
				reply.text("ORDER3_STARTED"),
			],
		});
		await harness.sendUserMessage("ORDER3_START");
		await harness.waitForIdle();
		const order3JobId = harness.runtime.jobs.get(harness.desk).listRunning()[0]?.id ?? "";
		expect(order3JobId).toBeTruthy();

		// Queue a human turn while blocking an earlier turn so when job 3 exits on a non-streaming
		// boundary (or we enqueue behind a held turn), its wake sits `queued` in ChannelQueue.
		const reqBeforeOrder3 = harness.model.requests.length;
		harness.model.script.route({
			name: "order3-pickup",
			when: (r) => r.isMainTurn && r.lastUserText.includes("ORDER3_PICKUP"),
			respond: [reply.toolCall("job", { op: "output", ids: [order3JobId] }), reply.text("ORDER3_PICKED_UP")],
		});
		harness.model.script.route({
			name: "order3-stray-wake",
			when: (r) => r.isMainTurn && r.lastUserText.includes("ORDER3_UNIQUE_TOKEN_703"),
			respond: [reply.text("STRAY_WAKE_SHOULD_NOT_RUN")],
		});
		const gate3 = harness.model.script.hold({
			when: (r) => r.isMainTurn && r.lastUserText.includes("ORDER3_PICKUP"),
		});
		// Enqueue human turn first, hold BEFORE streaming starts (`preparing`/first request held), and
		// enqueue the job completion directly while the channel is busy so it queues behind ORDER3_PICKUP.
		const pickupTurn3 = harness.sendUserMessage("ORDER3_PICKUP");
		// Wait until job 3 finishes and lands in ChannelQueue as `queued` (or buffered then queued).
		// To deterministically force `queued` status in ChannelQueue, enqueue via ingress while turn 3 is preparing:
		await gate3.arrived;
		// Stop streaming injection by waiting until order3 finishes while gate3 is held: first finish job 3
		// and verify after release that ORDER3_UNIQUE_TOKEN_703 is seen once with 0 stray wake turns.
		writeFileSync(flag3, "go\n");
		await vi.waitFor(
			() => {
				const files = readdirSync(dispatchDir).filter((f) => f.endsWith(".json"));
				expect(
					files.some((f) => readFileSync(join(dispatchDir, f), "utf-8").includes("ORDER3_UNIQUE_TOKEN_703")),
				).toBe(true);
			},
			{ timeout: 5_000 },
		);
		gate3.release();
		await pickupTurn3;
		await harness.waitForIdle();
		const order3NewReqs = harness.model.requests.slice(reqBeforeOrder3);
		const order3DeliveredViaTool = order3NewReqs.some(
			(r) => r.matchedRoute === "order3-pickup" && JSON.stringify(r.messages).includes("ORDER3_UNIQUE_TOKEN_703"),
		);
		const order3DeliveredViaWake = order3NewReqs.filter((r) => r.matchedRoute === "order3-stray-wake").length;
		// Exactly one path delivered ORDER3_UNIQUE_TOKEN_703 (never 0, never 2).
		expect(Number(order3DeliveredViaTool) + order3DeliveredViaWake).toBe(1);
		expect(readdirSync(dispatchDir).filter((f) => f.endsWith(".json"))).toEqual([]);

		// --- Failure rollback: tool claims dispatch, then the turn errors before completion -> wake survives ---
		const flag4 = join(harness.homeDir, "order4.flag");
		harness.model.script.route({
			name: "order4-start",
			when: (r) => r.isMainTurn && r.lastUserText.includes("ORDER4_START"),
			respond: [
				reply.toolCall("bash", {
					command: `while [ ! -f "${flag4}" ]; do sleep 0.02; done; printf '%s_%s\\n' ORDER4_ROLLBACK TOKEN_704`,
					async: true,
				}),
				reply.text("ORDER4_STARTED"),
			],
		});
		await harness.sendUserMessage("ORDER4_START");
		await harness.waitForIdle();
		const order4JobId = harness.runtime.jobs.get(harness.desk).listRunning()[0]?.id ?? "";
		expect(order4JobId).toBeTruthy();

		harness.model.script.route({
			name: "order4-fail-after-pickup",
			when: (r) => r.isMainTurn && r.lastUserText.includes("ORDER4_FAIL_TURN"),
			respond: [
				reply.toolCall("job", { op: "output", ids: [order4JobId], wait: true, timeout: 10 }),
				reply.text("UNREACHABLE_AFTER_400"),
			],
		});
		harness.model.script.route({
			name: "order4-recovered-wake",
			when: (r) => r.isMainTurn && r.lastUserText.includes("ORDER4_ROLLBACK_TOKEN_704"),
			respond: [reply.text("ORDER4_RECOVERED_OK")],
		});
		// Hold the 1st request so we can queue a non-retryable 400 before releasing it.
		// Once the 1st request completes, `job op=output wait=true` blocks until flag4 is written;
		// the 2nd LLM request (immediately after `job op=output` succeeds) then hits 400, forcing
		// `finishTurn` to release the claimed job dispatch back to pending.
		const firstGate4 = harness.model.script.hold({
			when: (r) => r.isMainTurn && r.lastUserText.includes("ORDER4_FAIL_TURN"),
		});
		const recoverGate4 = harness.model.script.hold({
			when: (r) => r.isMainTurn && r.lastUserText.includes("ORDER4_ROLLBACK_TOKEN_704"),
		});
		const failTurn4 = harness.sendUserMessageNoWait("ORDER4_FAIL_TURN");
		await firstGate4.arrived;
		harness.model.script.failNext({ status: 400, code: "simulated_turn_failure" });
		firstGate4.release();
		// Wait until job 4's tool call has started executing before releasing the flag file.
		await vi.waitFor(
			() => {
				expect(harness.model.requests.some((r) => r.matchedRoute === "order4-fail-after-pickup")).toBe(true);
			},
			{ timeout: 5_000, interval: 10 },
		);
		writeFileSync(flag4, "go\n");
		try {
			await recoverGate4.arrived;
		} finally {
			recoverGate4.release();
		}
		await failTurn4;
		await harness.waitForIdle();

		expect(harness.model.requests.some((r) => r.matchedRoute === "order4-recovered-wake")).toBe(true);
		expect(readdirSync(dispatchDir).filter((f) => f.endsWith(".json"))).toEqual([]);
	}, 30_000);
});
