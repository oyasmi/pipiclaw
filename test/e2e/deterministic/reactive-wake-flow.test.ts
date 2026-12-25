import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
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

	it("A3: forked write and read-only sub-agents receive their own role instructions, approved tools, report_parent, zero restricted side effects, and keep role on cold follow_up", async () => {
		// Regression class: parent `session.messages[0]` carried the SDK leading `role: "system"` shell,
		// so pi-agent-core ignored `initialState.systemPrompt` and dropped role instructions (e.g. scout).
		// Mutation check: stop stripping leading `role: "system"` in `src/subagents/internal/fork.ts`
		// and `scoutReq.systemPrompt` lacks `SCOUT_ROLE_MARKER_912` (confirmed red).
		harness = await createDeterministicHarness({ services: true });

		// Define custom write & read-only roles with unique markers in workspace/sub-agents/.
		const subAgentsDir = join(harness.workspaceDir, "sub-agents");
		mkdirSync(subAgentsDir, { recursive: true });
		writeFileSync(
			join(subAgentsDir, "writer-a3.md"),
			`---
name: writer-a3
description: A3 write role
runtime: internal
tools: read, write
mutates: write
---

WRITER_ROLE_MARKER_911: Follow strict writer protocol.
`,
		);
		writeFileSync(
			join(subAgentsDir, "reader-a3.md"),
			`---
name: reader-a3
description: A3 read-only role
runtime: internal
tools: read, grep
mutates: read
---

READER_ROLE_MARKER_912: Never write files; only analyze.
`,
		);

		// Turn 1: establish a completed parent turn carrying a unique parent fact.
		harness.model.script.route({
			name: "a3-seed",
			when: (r) => r.isMainTurn && r.lastUserText.includes("A3_PARENT_FACT_7731"),
			respond: [reply.text("已记住 A3_PARENT_FACT_7731。")],
		});

		// Turn 2: parent concurrently dispatches forked write role and forked read-only role.
		harness.model.script.route({
			name: "a3-fanout",
			when: (r) => r.isMainTurn && r.lastUserText.includes("A3_DISPATCH_BOTH"),
			respond: [
				reply.steps(
					{ toolCall: { name: "subagent", args: { agent: "writer-a3", task: "A3_WRITE_TASK", fork: true } } },
					{ toolCall: { name: "subagent", args: { agent: "reader-a3", task: "A3_READ_TASK", fork: true } } },
				),
				reply.text("已并行派出写代理与只读代理。"),
			],
		});

		// Writer worker uses report_parent (urgent: true) and completes.
		harness.model.script.route({
			name: "a3-writer-worker",
			when: (r) => !r.lastUserText.includes("[SUBAGENT") && r.lastUserText.includes("A3_WRITE_TASK"),
			respond: [
				reply.toolCall("report_parent", { summary: "A3_URGENT_FINDING_505", urgent: true }),
				reply.text("A3_WRITER_DONE"),
			],
		});

		// Read-only worker tries calling disallowed `write` (must produce zero side effects!) then completes.
		const forbiddenPath = join(harness.deskDir, "must-not-exist-a3.txt");
		harness.model.script.route({
			name: "a3-reader-worker",
			when: (r) => !r.lastUserText.includes("[SUBAGENT") && r.lastUserText.includes("A3_READ_TASK"),
			respond: [
				reply.toolCall("write", { path: forbiddenPath, content: "FORBIDDEN" }),
				reply.text("A3_READER_DONE"),
			],
		});

		// Cold follow_up on reader-a3 after completion.
		harness.model.script.route({
			name: "a3-reader-followup",
			when: (r) => !r.lastUserText.includes("[SUBAGENT") && r.lastUserText.includes("A3_COLD_FOLLOWUP_PROMPT"),
			respond: [reply.text("A3_COLD_FOLLOWUP_DONE")],
		});

		// Parent handles mid-run urgent update & completions.
		harness.model.script.route({
			name: "a3-parent-wakes",
			when: (r) =>
				r.isMainTurn && (r.lastUserText.includes("[SUBAGENT:") || r.lastUserText.includes("[SUBAGENT_UPDATE:")),
			respond: [reply.text("已收到子代理更新。")],
			repeat: true,
		});

		// Reload so newly written role files are discovered before fanout.
		await harness.sendUserMessage("记住父事实：A3_PARENT_FACT_7731");
		await harness.sendUserMessage("/reload");
		await harness.sendUserMessage("A3_DISPATCH_BOTH");
		await vi.waitFor(
			() => {
				const runs = harness.runtime.runs.get(harness.desk).list();
				expect(runs).toHaveLength(2);
				expect(runs.every((r) => r.status === "completed")).toBe(true);
			},
			{ timeout: 10_000 },
		);
		await harness.waitForIdle();

		// Inspect ACTUAL captured provider requests for both forked workers!
		const writerReq = harness.model.requests.find((r) => r.matchedRoute === "a3-writer-worker");
		const readerReq = harness.model.requests.find((r) => r.matchedRoute === "a3-reader-worker");
		expect(writerReq).toBeDefined();
		expect(readerReq).toBeDefined();

		// 1. Both inherited the parent fact.
		expect(JSON.stringify(writerReq!.messages)).toContain("A3_PARENT_FACT_7731");
		expect(JSON.stringify(readerReq!.messages)).toContain("A3_PARENT_FACT_7731");
		// 2. Both received THEIR OWN role instructions in actual provider systemPrompt (NOT parent's!).
		expect(writerReq!.systemPrompt).toContain("WRITER_ROLE_MARKER_911");
		expect(readerReq!.systemPrompt).toContain("READER_ROLE_MARKER_912");
		// 3. Actual declared tool lists match approved role tools + report_parent (and exclude disallowed tools).
		expect(writerReq!.tools).toEqual(expect.arrayContaining(["read", "write", "report_parent"]));
		expect(writerReq!.tools).not.toContain("subagent");
		expect(writerReq!.tools).not.toContain("memory_save");
		expect(readerReq!.tools).toEqual(expect.arrayContaining(["read", "grep", "report_parent"]));
		expect(readerReq!.tools).not.toContain("write");
		expect(readerReq!.tools).not.toContain("edit");
		// 4. Restricted write call had ZERO side effects on disk.
		expect(existsSync(forbiddenPath)).toBe(false);
		// 5. Urgent report_parent actually reached the parent (buffered via WakeInjector 80ms window if parent was still finishing).
		await vi.waitFor(
			() => {
				expect(
					harness.model.requests.some(
						(r) => r.isMainTurn && JSON.stringify(r.messages).includes("A3_URGENT_FINDING_505"),
					),
				).toBe(true);
			},
			{ timeout: 5_000 },
		);
		await harness.waitForIdle();

		// 6. Cold follow_up on reader-a3 preserves role instructions, read-only tools, and prior history!
		const readerRun = harness.runtime.runs
			.get(harness.desk)
			.list()
			.find((r) => r.agent === "reader-a3")!;
		expect(readerRun).toBeDefined();
		harness.model.script.route({
			name: "a3-trigger-followup",
			when: (r) => r.isMainTurn && r.lastUserText.includes("A3_RUN_FOLLOWUP"),
			respond: [
				reply.toolCall("subagent_run", {
					op: "follow_up",
					runId: readerRun.runId,
					task: "A3_COLD_FOLLOWUP_PROMPT",
				}),
				reply.text("已发起冷续聊。"),
			],
		});
		await harness.sendUserMessage("A3_RUN_FOLLOWUP");
		await vi.waitFor(
			() => {
				const resumed = harness.runtime.runs
					.get(harness.desk)
					.list()
					.find((r) => r.resumedFrom === readerRun.runId);
				expect(resumed?.status).toBe("completed");
			},
			{ timeout: 10_000 },
		);
		await harness.waitForIdle();

		const coldReq = harness.model.requests.find((r) => r.matchedRoute === "a3-reader-followup");
		expect(coldReq).toBeDefined();
		expect(coldReq!.systemPrompt).toContain("READER_ROLE_MARKER_912");
		expect(coldReq!.tools).not.toContain("write");
		expect(JSON.stringify(coldReq!.messages)).toContain("A3_PARENT_FACT_7731");
		expect(JSON.stringify(coldReq!.messages)).toContain("A3_READER_DONE");
	}, 25_000);
});
