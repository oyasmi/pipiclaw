import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { getSkillRoots } from "../../../src/skills/roots.js";
import type { RunRecord } from "../../../src/subagents/run-record.js";
import { renderStandardTaskBody, renderTaskDocument } from "../../../src/tasks/contract.js";
import {
	createDeterministicHarness,
	type DeterministicHarness,
	reply,
	writeWorkspaceSkill,
} from "../../support/runtime-harness.js";

/**
 * A1 / A2 / A3. The command plane resolves entirely in the
 * transport + runner layers; the mock provider is the zero-LLM oracle — a slash
 * command that reaches it is a bug.
 */
describe("E2E deterministic: command plane", () => {
	let harness: DeterministicHarness;

	beforeAll(async () => {
		harness = await createDeterministicHarness();
		writeWorkspaceSkill(harness, "echoskill", "WORKSPACE_COMMAND_063\nConfirm before running mkfs or fdisk.");
		const dir = join(getSkillRoots(harness.workspaceDir)[1].dir, "echoskill");
		mkdirSync(dir, { recursive: true });
		writeFileSync(
			join(dir, "SKILL.md"),
			"---\nname: echoskill\ndescription: shared duplicate\n---\n\nSHARED_COMMAND_063",
		);
	});
	afterEach(() => harness.assertNoUnmatchedRequests());
	afterAll(() => harness.shutdown());

	it("A1: /help as the very first message does not crash the unready session", async () => {
		// Mutation check: remove `await this.ensureSessionReady()` from
		// handleBuiltinCommand and this reply becomes "命令执行失败：Cannot read
		// properties of undefined (reading 'promptTemplates')".
		await harness.sendUserMessage("/help");
		const reply1 = [...harness.deliveries].reverse().find((d) => d.method === "sendPlain")?.text ?? "";
		expect(reply1.length).toBeGreaterThan(0);
		expect(reply1).toContain("/new");
		expect(reply1).toContain("/stop");
		expect(harness.modelRequestCount()).toBe(0);
	});

	it("A2: report commands reply and event deletion persists with zero model requests", async () => {
		// Catches a missing command route, including the events wiring formerly checked by a
		// separate runtime-context unit test. Mutation check (2026-10-13): replacing the router's
		// events handler with an empty reply leaves this file present and makes A2 fail.
		for (const command of ["/context", "/tasks", "/status", "/memory status", "/session"]) {
			const before = harness.deliveries.length;
			await harness.sendUserMessage(command);
			const replies = harness.deliveries.slice(before);
			expect(replies.length, `${command} should reply`).toBeGreaterThan(0);
		}
		mkdirSync(join(harness.deskDir, "events"), { recursive: true });
		const eventPath = join(harness.deskDir, "events", "command-plane-probe.json");
		writeFileSync(
			eventPath,
			JSON.stringify({
				type: "periodic",
				channelId: harness.channelId,
				text: "probe",
				schedule: "0 9 * * 1",
			}),
		);
		await harness.sendUserMessage("/events delete command-plane-probe");
		expect(existsSync(eventPath)).toBe(false);
		expect(harness.modelRequestCount()).toBe(0);
	});

	it("A3: an unknown /command is rejected zero-LLM; a known skill command enters a turn", async () => {
		// Mutation check: make isKnownSlashCommand return true unconditionally and the
		// first assertion flips — the typo becomes a full model turn. Spec 063 mutation check
		// (2026-10-27): reversing source precedence substitutes SHARED_COMMAND_063; this case fails.
		// Keyword-scan regression: a safety reminder must not switch /skill to the shared copy.
		// Mutation check (2026-10-28): retaining the old scanner selects SHARED_COMMAND_063; A3 fails.
		const beforeUnknown = harness.deliveries.length;
		await harness.sendUserMessage("/modle");
		// discardCard is the turn-close bookkeeping every turn now emits, not a reply.
		const rejection = harness.deliveries.slice(beforeUnknown).filter((d) => d.method !== "discardCard");
		expect(rejection).toHaveLength(1);
		expect(harness.modelRequestCount()).toBe(0);

		harness.model.script.route({
			name: "skill-turn",
			when: (req) => req.isMainTurn,
			respond: [reply.text("done via skill")],
		});
		await harness.sendUserMessage("/skill:echoskill");
		expect(harness.modelRequestCount()).toBeGreaterThan(0);
		expect(harness.model.requests.some((r) => r.matchedRoute === "skill-turn")).toBe(true);
		const input = JSON.stringify(harness.lastMainTurnRequest()!.messages);
		expect(input).toContain("WORKSPACE_COMMAND_063");
		expect(input).not.toContain("SHARED_COMMAND_063");
	});

	it("A4: /status shows read-only channel-isolated background activity without touching cursors, dispatches, or model", async () => {
		// Regression class: `/status` previously omitted active chat jobs/delegations or risked
		// leaking command prefixes / other channels' work / triggering side effects.
		// Mutation check: omit `jobManager: getJobs().get(desk)` in `src/runtime/ingress-commands.ts`
		// and `mineJob.id` disappears from `/status`.
		const peerChannel = "dingtalk:dm:peer_status_user";
		const statusHarness = await createDeterministicHarness({
			extraChannels: [{ channelId: peerChannel }],
		});
		try {
			const jobManager = statusHarness.runtime.jobs.get(statusHarness.desk);
			const runManager = statusHarness.runtime.runs.get(statusHarness.desk);
			const dispatchDir = join(statusHarness.homeDir, "state", "dispatch");

			// 1. Idle: zero background activity section, 0 model requests.
			const idleStatus = await statusHarness.runCommand("status");
			expect(idleStatus).not.toContain("当前后台活动");
			expect(statusHarness.modelRequestCount()).toBe(0);

			// 2. Seed an active task, a task-bound job, two chat jobs (channel A vs B), and a resumed chat run chain.
			const tasksDir = join(statusHarness.deskDir, "tasks");
			mkdirSync(tasksDir, { recursive: true });
			writeFileSync(
				join(tasksDir, "pr-watch.md"),
				renderTaskDocument(
					{
						state: "waiting",
						waiting: { kind: "user", question: "确认范围", since: new Date(Date.now() - 120_000).toISOString() },
						channel: statusHarness.channelId,
					},
					renderStandardTaskBody({ title: "PR Watch", goal: "Track PR", dod: "- [ ] verified" }),
				),
			);
			const mineJob = await jobManager.start("sleep 30", "SUPER_SECRET_COMMAND_PREFIX --token=abc", 60, {
				channelId: statusHarness.channelId,
				notify: true,
			});
			const peerJob = await jobManager.start("sleep 30", "PEER_COMMAND_PREFIX", 60, {
				channelId: peerChannel,
				notify: true,
			});
			const taskJob = await jobManager.start("sleep 30", "TASK_BOUND_PREFIX", 60, {
				channelId: statusHarness.channelId,
				notify: true,
				taskId: "pr-watch",
			});

			const seedRun = (record: Partial<RunRecord> & Pick<RunRecord, "runId" | "status" | "channelId">) => {
				(runManager as unknown as { runs: Map<string, RunRecord> }).runs.set(record.runId, {
					runtime: "internal",
					agent: "reviewer",
					label: "RAW_PROMPT_MUST_NOT_LEAK",
					source: "predefined",
					tools: ["read"],
					purpose: "work",
					workingDirectory: statusHarness.deskDir,
					artifactDir: join(statusHarness.deskDir, "subagent-artifacts", record.runId),
					startedAt: Date.now() - 90_000,
					...record,
				} as RunRecord);
			};
			seedRun({ runId: "run_prev_1", status: "completed", channelId: statusHarness.channelId });
			seedRun({
				runId: "run_curr_2",
				resumedFrom: "run_prev_1",
				status: "running",
				channelId: statusHarness.channelId,
			});
			seedRun({ runId: "run_peer_3", status: "running", channelId: peerChannel });
			seedRun({ runId: "run_task_4", status: "running", channelId: statusHarness.channelId, taskId: "pr-watch" });

			// Seed a pending durable dispatch to prove `/status` never drains or mutates outbox files.
			mkdirSync(dispatchDir, { recursive: true });
			const sentinelDispatch = join(dispatchDir, "sentinel.json");
			writeFileSync(sentinelDispatch, '{"sentinel":true}\n');
			const jobRecordPath = join(statusHarness.homeDir, "state", "jobs", statusHarness.desk, `${mineJob.id}.json`);
			const beforeCursor =
				(JSON.parse(readFileSync(jobRecordPath, "utf-8")) as { modelCursor?: number }).modelCursor ?? 0;

			// 3. Query `/status` while idle on channel A.
			const activeStatus = await statusHarness.runCommand("status");
			expect(activeStatus).toContain("**当前后台活动**");
			expect(activeStatus).toContain("`pr-watch`");
			expect(activeStatus).toContain(`\`${mineJob.id}\``);
			expect(activeStatus).toContain("`run_curr_2`");
			expect(activeStatus).toContain("续接");
			// Isolation & no double counting & no secret command/prompt leakage.
			expect(activeStatus).not.toContain("SUPER_SECRET_COMMAND_PREFIX");
			expect(activeStatus).not.toContain("RAW_PROMPT_MUST_NOT_LEAK");
			expect(activeStatus).not.toContain(peerJob.id);
			expect(activeStatus).not.toContain(taskJob.id);
			expect(activeStatus).not.toContain("run_prev_1");
			expect(activeStatus).not.toContain("run_peer_3");
			expect(activeStatus).not.toContain("run_task_4");
			expect(statusHarness.modelRequestCount()).toBe(0);

			// 4. Query `/status` mid-turn (busy channel A): immediate reply, zero extra model requests.
			statusHarness.model.script.route({
				name: "busy-hold",
				when: (r) => r.isMainTurn && r.lastUserText.includes("HOLD_STATUS_TURN"),
				respond: [reply.text("done-hold")],
			});
			const hold = statusHarness.model.script.hold({
				when: (r) => r.isMainTurn && r.lastUserText.includes("HOLD_STATUS_TURN"),
			});
			await statusHarness.sendUserMessageNoWait("HOLD_STATUS_TURN");
			await hold.arrived;
			const reqCountWhileHeld = statusHarness.modelRequestCount();

			const beforeDeliveries = statusHarness.deliveries.length;
			await statusHarness.sendUserMessageNoWait("/status");
			const busyReply = await statusHarness.waitForDelivery(
				"busy /status reply",
				(d) => statusHarness.deliveries.indexOf(d) >= beforeDeliveries && (d.text ?? "").includes("**状态**"),
			);
			expect(busyReply.text).toContain("运行中");
			expect(busyReply.text).toContain(`\`${mineJob.id}\``);
			expect(statusHarness.modelRequestCount()).toBe(reqCountWhileHeld);

			hold.release();
			await statusHarness.waitForIdle();

			// Verify zero side effects on job cursor or durable dispatch files.
			const afterCursor =
				(JSON.parse(readFileSync(jobRecordPath, "utf-8")) as { modelCursor?: number }).modelCursor ?? 0;
			expect(afterCursor).toBe(beforeCursor);
			expect(readdirSync(dispatchDir)).toEqual(["sentinel.json"]);

			await jobManager.cancel([mineJob.id, peerJob.id, taskJob.id]);
		} finally {
			await statusHarness.shutdown();
		}
	});
});
