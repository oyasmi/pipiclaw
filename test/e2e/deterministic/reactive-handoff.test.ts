import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readActiveTasks } from "../../../src/tasks/contract.js";
import { readStoredTask } from "../../../src/tasks/store.js";
import { createDeterministicHarness, type DeterministicHarness, reply } from "../../support/runtime-harness.js";
import { waitFor } from "../helpers/wait.js";

/**
 * Offline deterministic E2E for multi-round monitoring continuity and explicit chat-to-TaskLane handoff:
 * 1. Chat completes Round 1 monitoring -> user requests long-horizon handoff -> `task_create` succeeds once
 *    carrying latest constraints & Round 1 evidence -> TaskLane alone runs Round 2 observer -> single task
 *    delivery with zero duplicate chat observers.
 * 2. When `task_create` fails validation, chat retains control cleanly with zero orphaned tasks or duplicate observers.
 */
describe("E2E deterministic: multi-round watch and chat-to-TaskLane handoff", () => {
	let harness: DeterministicHarness | undefined;

	afterEach(async () => {
		if (harness) await harness.shutdown();
		harness = undefined;
	});

	it("hands off after Round 1 chat observation to a single TaskLane task that completes Round 2 without duplicate observers", async () => {
		// Regression class: handing a multi-round watch from chat to TaskLane can either duplicate
		// observers across chat + task, lose latest constraints/evidence paths, or leave no wake source.
		// Mutation check: skip calling `task_create` on handoff -> active tasks stay empty and Round 2
		// task step never executes.
		harness = await createDeterministicHarness({
			services: true,
			jobSweepIntervalMs: 3_600_000,
			dispatchIntervalMs: 100,
		});

		const fixtureDir = join(harness.deskDir, "watch-fixture");
		mkdirSync(fixtureDir, { recursive: true });
		const round1Evidence = join(fixtureDir, "round1-evidence.txt");
		const round2Flag = join(fixtureDir, "round2-ready.flag");
		const taskId = "pr-watch-handoff";

		// Round 1: user asks chat to watch the target; chat starts async job #1.
		harness.model.script.route({
			name: "chat-round1-start",
			when: (r) =>
				r.isMainTurn && r.lastUserText.includes("WATCH_ROUND1_START") && !r.messages.some((m) => m.role === "tool"),
			respond: [
				reply.toolCall("bash", {
					command: `printf 'ROUND1_PARTIAL_SHA=r1\\n' | tee '${round1Evidence}'`,
					async: true,
					timeout: 30,
				}),
			],
		});
		harness.model.script.route({
			name: "chat-round1-dispatched",
			when: (r) =>
				r.isMainTurn && r.lastUserText.includes("WATCH_ROUND1_START") && r.messages.some((m) => m.role === "tool"),
			respond: [reply.text("round1-watch-started")],
		});
		harness.model.script.route({
			name: "chat-round1-wake",
			when: (r) => r.isMainTurn && r.lastUserText.includes("ROUND1_PARTIAL_SHA=r1"),
			respond: [reply.text("round1-partial-reported")],
		});

		// Explicit user handoff request: carry latest constraints + Round 1 evidence into TaskLane.
		harness.model.script.route({
			name: "chat-handoff-create",
			when: (r) =>
				r.isMainTurn &&
				r.lastUserText.includes("HANDOFF_TO_TASK_V2") &&
				!r.messages.some((m) => m.role === "tool" && JSON.stringify(m).includes(taskId)),
			respond: [
				reply.toolCall("task_create", {
					id: taskId,
					title: "PR 多轮跟进",
					goal:
						`基于已核实证据 ${round1Evidence} 继续观察至最终版本 r2；` +
						"最新约束：CONSTRAINTS_V2，禁止自动 push 或 merge（NO_AUTO_MERGE）。",
					dod: "- [ ] 观察到最终版本 r2\n- [ ] 核实输出证据并通过 task_report 交付\n- [ ] 未执行任何 push/merge",
				}),
			],
		});
		harness.model.script.route({
			name: "chat-handoff-confirm",
			when: (r) =>
				r.isMainTurn &&
				r.lastUserText.includes("HANDOFF_TO_TASK_V2") &&
				r.messages.some((m) => m.role === "tool" && JSON.stringify(m).includes(taskId)),
			respond: [reply.text(`handed-off:${taskId}`)],
		});

		// Task step 1: starts task-bound Round 2 observer and ends step to wait for job settlement.
		harness.model.script.route({
			name: "task-step1-start",
			when: (r) =>
				r.isMainTurn &&
				r.lastUserText.includes(`[TASK_STEP:${taskId} #1]`) &&
				!r.messages.some((m) => m.role === "tool"),
			respond: [
				reply.toolCall("bash", {
					command: `while [ ! -f '${round2Flag}' ]; do sleep 0.05; done; printf 'ROUND2_FINAL_SHA=r2\\n'`,
					async: true,
					timeout: 30,
				}),
			],
		});
		harness.model.script.route({
			name: "task-step1-wait",
			when: (r) =>
				r.isMainTurn &&
				r.lastUserText.includes(`[TASK_STEP:${taskId} #1]`) &&
				r.messages.some((m) => m.role === "tool"),
			respond: [reply.text("waiting for round 2 observer")],
		});

		// Task step 2: receives Round 2 settlement, checks off DoD, delivers final report via task_report, and closes.
		const taskFile = join(harness.deskDir, "tasks", `${taskId}.md`);
		harness.model.script.route({
			name: "task-step2-finish",
			when: (r) => r.isMainTurn && r.lastUserText.includes(`[TASK_STEP:${taskId} #2]`),
			respond: [
				reply.toolCall("edit", {
					path: taskFile,
					oldText:
						"- [ ] 观察到最终版本 r2\n- [ ] 核实输出证据并通过 task_report 交付\n- [ ] 未执行任何 push/merge",
					newText:
						"- [x] 观察到最终版本 r2\n- [x] 核实输出证据并通过 task_report 交付\n- [x] 未执行任何 push/merge",
				}),
				reply.toolCall("task_report", {
					text: "已完成最终版本 r2 核实（遵守 CONSTRAINTS_V2，未执行 push/merge）。",
				}),
				reply.toolCall("task_close", { id: taskId, outcome: "complete", note: "r2 verified" }),
				reply.text("closed"),
			],
		});

		// Execute Round 1 in chat and wait for its completion wake.
		await harness.sendUserMessage("WATCH_ROUND1_START");
		await waitFor(
			"round 1 wake handled by chat",
			() => harness!.model.requests.some((r) => r.matchedRoute === "chat-round1-wake"),
			{ timeoutMs: 10_000, intervalMs: 25 },
		);
		await harness.waitForIdle();
		expect(existsSync(round1Evidence)).toBe(true);

		// Hand off to TaskLane.
		await harness.sendUserMessage("HANDOFF_TO_TASK_V2: 改成后台长程任务跟进，严禁自动 merge");
		await harness.waitForIdle();

		// Assert single task created carrying latest constraints & Round 1 evidence path.
		const created = await readStoredTask(harness.deskDir, taskId);
		expect(created).toBeDefined();
		expect(created!.body).toContain("CONSTRAINTS_V2");
		expect(created!.body).toContain("NO_AUTO_MERGE");
		expect(created!.body).toContain(round1Evidence);

		// Wait until TaskLane step 1 spawns Round 2 task-bound observer.
		await waitFor(
			"task step 1 started round 2 job",
			async () => {
				const jobs = await harness!.runtime.jobs.get(harness!.desk).list();
				return jobs.some((j) => j.taskId === taskId);
			},
			{ timeoutMs: 10_000, intervalMs: 25 },
		);

		// Release Round 2 final state and wait for task archive + delivery.
		writeFileSync(round2Flag, "r2\n");
		const archivedPath = join(harness.deskDir, "tasks", "archive", `${taskId}.md`);
		await waitFor("handoff task archived", () => existsSync(archivedPath), { timeoutMs: 15_000, intervalMs: 25 });
		await harness.runtime.taskLane.drained();

		// Verify: only 1 task created, 1 chat job (round 1) + 1 task job (round 2) total (zero duplicate chat observer).
		const allJobs = await harness.runtime.jobs.get(harness.desk).list();
		expect(allJobs.filter((j) => !j.taskId)).toHaveLength(1);
		expect(allJobs.filter((j) => j.taskId === taskId)).toHaveLength(1);

		// Verify final report delivered once by task lane, and chat never got a duplicate Round 2 wake.
		const finalReports = harness.deliveries.filter((d) => (d.text ?? "").includes("已完成最终版本 r2 核实"));
		expect(finalReports).toHaveLength(1);
		const r2Requests = harness.model.requests.filter((r) => r.lastUserText.includes("ROUND2_FINAL_SHA=r2"));
		expect(r2Requests.length).toBeGreaterThan(0);
		expect(r2Requests.every((r) => r.lastUserText.includes(`[TASK_STEP:${taskId}`))).toBe(true);
		expect(readFileSync(archivedPath, "utf-8")).toContain("CONSTRAINTS_V2");
		harness.assertNoUnmatchedRequests();
	}, 30_000);

	it("keeps chat ownership cleanly with zero orphaned tasks or duplicate observers when task_create fails", async () => {
		harness = await createDeterministicHarness({
			services: true,
			jobSweepIntervalMs: 3_600_000,
			dispatchIntervalMs: 100,
		});

		harness.model.script.route({
			name: "handoff-create-invalid",
			when: (r) =>
				r.isMainTurn && r.lastUserText.includes("HANDOFF_FAIL_CASE") && !r.messages.some((m) => m.role === "tool"),
			respond: [
				// Deliberately invalid task_create (empty goal / missing dod) -> RecoverableToolError.
				reply.toolCall("task_create", { id: "bad-handoff", title: "Bad", goal: "", dod: "" }),
			],
		});
		harness.model.script.route({
			name: "handoff-fail-fallback",
			when: (r) =>
				r.isMainTurn && r.lastUserText.includes("HANDOFF_FAIL_CASE") && r.messages.some((m) => m.role === "tool"),
			respond: [reply.text("task_create failed; retaining chat control")],
		});

		await harness.sendUserMessage("HANDOFF_FAIL_CASE");
		await harness.waitForIdle();

		// Zero tasks created, zero jobs started, chat delivered honest fallback.
		const activeTasks = await readActiveTasks(join(harness.deskDir, "tasks"));
		expect(activeTasks).toHaveLength(0);
		expect(await harness.runtime.jobs.get(harness.desk).list()).toHaveLength(0);
		expect(harness.deliveries.some((d) => (d.text ?? "").includes("retaining chat control"))).toBe(true);
		harness.assertNoUnmatchedRequests();
	}, 20_000);
});
