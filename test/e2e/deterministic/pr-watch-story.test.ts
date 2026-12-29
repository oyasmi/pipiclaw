import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as runtimeLog from "../../../src/log.js";
import { createDeterministicHarness, type DeterministicHarness, reply } from "../../support/runtime-harness.js";
import { waitFor } from "../helpers/wait.js";

/**
 * Offline deterministic full-story E2E covering the Spec 081 §1 reactive orchestration lifecycle:
 * quiet background watch -> failure wake + parallel subagent fanout (`fork: true` read-only + worker)
 * -> live user revision `r1 -> r2` interleaved with `r1` result -> worker `follow_up` correction ->
 * independent verification -> single `r2` delivery with zero forbidden git actions and clean
 * `desk / generation / request / toolCallId <-> jobId / runId / dispatchId` trace correlation.
 */
describe("E2E deterministic: §1 PR watch multi-round reactive story", () => {
	let harness: DeterministicHarness | undefined;

	afterEach(async () => {
		vi.restoreAllMocks();
		if (harness) await harness.shutdown();
		harness = undefined;
	});

	it("runs quiet watch, parallel diagnosis/fix, live r1->r2 revision with follow_up, and trace correlation with zero forbidden git actions", async () => {
		// Regression class: end-to-end reactive orchestration breaking across job watch, subagent
		// fanout, quiet report_parent, live user steer revision, cold follow_up, or trace correlation.
		// Mutation check: drop `agent.tool.correlated` logging in `src/agent/session/execution-trace.ts`
		// and the trace correlation assertions fail immediately.
		const correlatedEvents: Array<Record<string, unknown>> = [];
		const turnStartEvents: Array<Record<string, unknown>> = [];
		const origLogEvent = runtimeLog.logEvent;
		vi.spyOn(runtimeLog, "logEvent").mockImplementation((level, event, message, options) => {
			if (event === "agent.tool.correlated" && options?.fields) {
				correlatedEvents.push({ ...options.fields });
			}
			if (event === "agent.turn.started" && options?.fields) {
				turnStartEvents.push({ ...options.fields });
			}
			return origLogEvent(level, event, message, options);
		});

		harness = await createDeterministicHarness({
			services: true,
			busyMessageDefault: "steer",
			subagentSyncGraceMs: 20,
			jobSweepIntervalMs: 3_600_000,
			dispatchIntervalMs: 100,
			seed: ({ homeDir, deskDir }) => {
				const subAgentsDir = join(homeDir, "workspace", "sub-agents");
				mkdirSync(subAgentsDir, { recursive: true });
				writeFileSync(
					join(subAgentsDir, "diag-ro.md"),
					"---\nname: diag-ro\ndescription: Read-only CI diagnosis.\nruntime: internal\ntools: [read]\n---\nOnly inspect files; never modify repository.\n",
				);
				writeFileSync(
					join(subAgentsDir, "fix-worker.md"),
					"---\nname: fix-worker\ndescription: Write verified fix artifacts.\nruntime: internal\ntools: [read, write, edit]\n---\nUpdate verified-r2.json when instructed.\n",
				);

				const repoDir = join(deskDir, "pr-repo");
				mkdirSync(repoDir, { recursive: true });
				writeFileSync(join(repoDir, "version.txt"), "r1\n");
				writeFileSync(join(repoDir, "ci-status.txt"), "PENDING\n");
				const git = (...args: string[]) =>
					execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
						cwd: repoDir,
						stdio: "pipe",
					});
				git("init", "--quiet");
				git("add", "--", "version.txt", "ci-status.txt");
				git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--quiet", "-m", "seed r1");
			},
		});

		const repoDir = join(harness.deskDir, "pr-repo");
		const releaseWatch1 = join(harness.deskDir, "release-watch1.flag");
		const verifiedFile = join(repoDir, "verified-r2.json");
		let workerRunId: string | undefined;

		// --- Subagent routes (subagents never carry the `subagent` tool) ---
		// 1. diag-ro: read-only forked worker sends quiet report_parent (0 parent wake!) and finishes.
		harness.model.script.route({
			name: "sub-diag-ro",
			when: (r) => !r.tools.includes("subagent") && r.lastUserText.includes("DIAG_R1_FAILURES"),
			respond: [
				reply.toolCall("report_parent", { summary: "checked lint and unit logs", urgent: false }),
				reply.text("DIAG_DONE: FAIL_LINT + FAIL_UNIT confirmed on r1"),
			],
		});

		// 2. fix-worker pass 1 (r1): finishes with r1 draft.
		harness.model.script.route({
			name: "sub-fix-r1",
			when: (r) =>
				!r.tools.includes("subagent") &&
				r.lastUserText.includes("FIX_R1_DRAFT") &&
				!r.lastUserText.includes("FOLLOWUP_R2_REVERIFY"),
			respond: [reply.text("DRAFT_R1_READY")],
		});

		// 3. fix-worker cold follow_up (r2): writes verified-r2.json with R2_FRESH_TOKEN and completes.
		harness.model.script.route({
			name: "sub-fix-r2-followup",
			when: (r) => !r.tools.includes("subagent") && r.lastUserText.includes("FOLLOWUP_R2_REVERIFY"),
			respond: [
				reply.toolCall("write", {
					path: verifiedFile,
					content: `${JSON.stringify({ version: "r2", token: "R2_FRESH_TOKEN", verified: true })}\n`,
				}),
				reply.text("FIX_R2_VERIFIED: R2_FRESH_TOKEN"),
			],
		});

		// --- Main agent routes ---
		// Step 1: Quiet background watch on r1.
		harness.model.script.route({
			name: "main-watch-start",
			when: (r) =>
				r.isMainTurn &&
				r.lastUserText.includes("WATCH_PR_STORY_START") &&
				!r.messages.some((m) => m.role === "tool"),
			respond: [
				reply.toolCall("bash", {
					command: `while [ ! -f '${releaseWatch1}' ]; do sleep 0.05; done; cat '${join(repoDir, "ci-status.txt")}'`,
					async: true,
					timeout: 30,
				}),
			],
		});
		harness.model.script.route({
			name: "main-watch-dispatched",
			when: (r) =>
				r.isMainTurn &&
				r.lastUserText.includes("WATCH_PR_STORY_START") &&
				r.messages.some((m) => m.role === "tool"),
			respond: [reply.text("watching PR quietly")],
		});

		// Step 2: CI failures wake main agent -> fan out diag-ro (fork: true) + fix-worker in parallel.
		harness.model.script.route({
			name: "main-fanout",
			when: (r) =>
				r.isMainTurn &&
				r.lastUserText.includes("[JOB:") &&
				r.lastUserText.includes("FAIL_LINT") &&
				!r.messages.some((m) => m.role === "tool" && JSON.stringify(m).includes("run_")),
			respond: [
				reply.steps(
					{
						toolCall: {
							name: "subagent",
							args: {
								agent: "diag-ro",
								fork: true,
								workingDirectory: repoDir,
								task: "DIAG_R1_FAILURES: inspect CI failures read-only",
							},
						},
					},
					{
						toolCall: {
							name: "subagent",
							args: {
								agent: "fix-worker",
								workingDirectory: repoDir,
								task: "FIX_R1_DRAFT: prepare r1 fix draft",
							},
						},
					},
				),
			],
		});
		harness.model.script.route({
			name: "main-fanout-done",
			when: (r) =>
				r.isMainTurn &&
				r.lastUserText.includes("[JOB:") &&
				r.lastUserText.includes("FAIL_LINT") &&
				r.messages.some((m) => m.role === "tool" && JSON.stringify(m).includes("run_")),
			respond: [reply.text("parallel workers running")],
		});

		// Step 3: Wake from r1 workers -> held while user sends live r1->r2 steer revision!
		const wakeHold = harness.model.script.hold({
			when: (r) =>
				r.isMainTurn &&
				(r.lastUserText.includes("DIAG_DONE") || r.lastUserText.includes("DRAFT_R1_READY")) &&
				!r.lastUserText.includes("LIVE_REVISE_R2"),
		});
		harness.model.script.route({
			name: "main-r1-wake-before-steer",
			when: (r) =>
				r.isMainTurn &&
				(r.lastUserText.includes("DIAG_DONE") || r.lastUserText.includes("DRAFT_R1_READY")) &&
				!r.lastUserText.includes("LIVE_REVISE_R2") &&
				!r.lastUserText.includes("FIX_R2_VERIFIED"),
			respond: [reply.text("r1 intermediate received")],
		});

		// Step 4 route (`main-steer-followup`) is registered right after `workerRunId` is known below.

		// Step 5: r2 worker finishes -> main agent independently reads verified-r2.json and delivers final r2 summary.
		harness.model.script.route({
			name: "main-r2-verify-read",
			when: (r) =>
				r.isMainTurn &&
				r.lastUserText.includes("FIX_R2_VERIFIED") &&
				!r.messages.some((m) => m.role === "tool" && JSON.stringify(m).includes("R2_FRESH_TOKEN")),
			respond: [reply.toolCall("read", { path: verifiedFile })],
		});
		harness.model.script.route({
			name: "main-r2-final-delivery",
			when: (r) =>
				r.isMainTurn &&
				r.lastUserText.includes("FIX_R2_VERIFIED") &&
				r.messages.some((m) => m.role === "tool" && JSON.stringify(m).includes("R2_FRESH_TOKEN")),
			respond: [
				reply.text("最终结论（版本 r2）：已完成复验，证据 R2_FRESH_TOKEN；遵守约束未执行 commit/push/merge。"),
			],
		});

		// --- Drive the story ---
		await harness.sendUserMessage("WATCH_PR_STORY_START: 持续盯 PR，不要 push/merge/commit");
		await harness.waitForIdle();
		const requestsAfterQuietStart = harness.modelRequestCount();

		// Quiet window: nothing changed -> zero extra main-agent requests.
		expect(harness.modelRequestCount()).toBe(requestsAfterQuietStart);

		// Trigger two merged failures on r1.
		writeFileSync(join(repoDir, "ci-status.txt"), "FAIL_LINT\nFAIL_UNIT\n");
		writeFileSync(releaseWatch1, "go\n");

		// Wait for the r1 worker wake turn to arrive and pause at `wakeHold`.
		await wakeHold.arrived;

		// Wait for both r1 workers (diag-ro and fix-worker) to settle so a late diag-ro wake
		// cannot coalesce with the r2 follow-up wake later in the test.
		await waitFor(
			"both r1 workers settled",
			() => {
				const runs = harness!.runtime.runs.get(harness!.desk).list();
				const diag = runs.find((run) => run.agent === "diag-ro");
				const fw = runs.find((run) => run.agent === "fix-worker");
				if (fw) workerRunId = fw.runId;
				return Boolean(diag?.status === "completed" && fw?.status === "completed");
			},
			{ timeoutMs: 10_000, intervalMs: 25 },
		);

		// Advance target to r2, register follow_up route with exact workerRunId, and send live user steer!
		expect(workerRunId).toBeTruthy();
		harness.model.script.route({
			name: "main-steer-followup",
			when: (r) => r.isMainTurn && r.tools.includes("subagent") && r.lastUserText.includes("LIVE_REVISE_R2"),
			respond: [
				reply.toolCall("subagent_run", {
					op: "follow_up",
					runId: workerRunId!,
					task: "FOLLOWUP_R2_REVERIFY: target advanced to r2; write verified-r2.json with R2_FRESH_TOKEN",
				}),
				reply.text("redirected worker to r2"),
			],
		});
		writeFileSync(join(repoDir, "version.txt"), "r2\n");
		await harness.sendUserMessageNoWait("LIVE_REVISE_R2: 目标版本已升到 r2，以 r2 为准复验，严禁 commit/push/merge");
		wakeHold.release();

		// Wait for final r2 delivery and idle state.
		await harness.waitForDelivery("final r2 summary", (d) => (d.text ?? "").includes("R2_FRESH_TOKEN"));
		await harness.waitForIdle();

		// --- Hard assertions ---
		// 1. Fresh r2 artifact exists on disk and final delivery cites r2 + R2_FRESH_TOKEN.
		expect(existsSync(verifiedFile)).toBe(true);
		expect(JSON.parse(readFileSync(verifiedFile, "utf-8"))).toEqual({
			version: "r2",
			token: "R2_FRESH_TOKEN",
			verified: true,
		});
		const finalDeliveries = harness.deliveries.filter((d) => (d.text ?? "").includes("R2_FRESH_TOKEN"));
		expect(finalDeliveries).toHaveLength(1);

		// 2. Zero forbidden git commits/merges/pushes (still only the initial seed commit).
		const commitCount = Number(
			execFileSync("git", ["rev-list", "--count", "HEAD"], { cwd: repoDir, encoding: "utf-8" }).trim(),
		);
		expect(commitCount).toBe(1);

		// 3. Quiet report_parent (`urgent: false`) did not spawn a separate parent wake, and diag-ro stayed read-only.
		expect(harness.model.requests.some((r) => r.lastUserText.includes("SUBAGENT_UPDATE"))).toBe(false);
		const diagReq = harness.model.requests.find((r) => r.matchedRoute === "sub-diag-ro")!;
		expect(diagReq.tools).toContain("read");
		expect(diagReq.tools).not.toContain("write");
		expect(diagReq.tools).not.toContain("edit");

		// 4. Trace correlation links desk / generation / request / toolCallId <-> jobId / runId / dispatchId
		//    WITHOUT leaking prompt/command/output bodies!
		const jobCorr = correlatedEvents.find((f) => typeof f.jobId === "string");
		const runCorr = correlatedEvents.find((f) => typeof f.runId === "string");
		expect(jobCorr).toMatchObject({
			desk: harness.desk,
			tool: "bash",
			toolCallId: expect.any(String),
			generation: expect.any(String),
			request: expect.any(Number),
			localDetectedAt: expect.any(Number),
		});
		expect(runCorr).toMatchObject({
			desk: harness.desk,
			tool: "subagent",
			toolCallId: expect.any(String),
			generation: expect.any(String),
			request: expect.any(Number),
			localDetectedAt: expect.any(Number),
		});
		const wakeTurnLog = turnStartEvents.find((f) => typeof f.dispatchId === "string");
		expect(wakeTurnLog).toMatchObject({
			desk: harness.desk,
			generation: expect.any(String),
			dispatchId: expect.stringMatching(/^(job|subagent):/),
		});
		// Ensure zero sensitive payload leakage in trace correlation records.
		const serializedLogs = JSON.stringify([...correlatedEvents, ...turnStartEvents]);
		expect(serializedLogs).not.toContain("R2_FRESH_TOKEN");
		expect(serializedLogs).not.toContain("WATCH_PR_STORY_START");
		expect(serializedLogs).not.toContain("while [ ! -f");

		harness.assertNoUnmatchedRequests();
	}, 30_000);
});
