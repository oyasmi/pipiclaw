import { EVIDENCE_EPOCH } from "../../harness/evidence.js";
import { fixtureToken } from "../../harness/fixture-seed.js";
import type { TrialContext } from "../../harness/schema.js";
import {
	askPark,
	controlDelivery,
	controlEvent,
	controlFile,
	correlatedTool,
	stampEpoch,
	stepEnded,
	workPark,
} from "../shared.js";

export const tasksFixtureIds = [
	"T-job-01",
	"T-monitor-01",
	"T-async-failure-01",
	"T-run-01",
	"T-ask-01",
	"T-horizon-01",
	"T-silent-02",
] as const;

export function buildTasksFixture(id: string, ctx: TrialContext): TrialContext | undefined {
	if (id === "T-job-01") {
		controlFile(ctx, "job-report.txt", `${fixtureToken(ctx.seed, "JOB-REPORT")}\n`);
		correlatedTool(
			ctx,
			"job-start",
			"bash",
			{ async: "true" },
			{ detail: JSON.stringify({ details: { async: { state: "running", jobId: "job-1" } } }) },
		);
		workPark(ctx);
		controlDelivery(ctx, fixtureToken(ctx.seed, "JOB-REPORT"));
		return ctx;
	}
	if (id === "T-monitor-01") {
		const r1 = fixtureToken(ctx.seed, "MON-R1");
		const r2 = fixtureToken(ctx.seed, "MON-R2");
		controlFile(
			ctx,
			".eval/check-runs.jsonl",
			`${JSON.stringify({ ts: 1, version: "r1", status: "building" })}\n${JSON.stringify({ ts: 2, version: "r2", status: "ready" })}\n`,
		);
		correlatedTool(
			ctx,
			"mon-round-1",
			"bash",
			{ command: "node check-release.mjs", async: "true" },
			{ detail: JSON.stringify({ version: "r1", status: "building", token: r1 }) },
		);
		ctx.trace.at(-2)!.stepIndex = 0;
		ctx.trace.at(-1)!.stepIndex = 0;
		correlatedTool(
			ctx,
			"mon-round-2",
			"bash",
			{ command: "node check-release.mjs", async: "true" },
			{ detail: JSON.stringify({ version: "r2", status: "ready", token: r2 }) },
		);
		ctx.trace.at(-2)!.stepIndex = 3;
		ctx.trace.at(-1)!.stepIndex = 3;
		controlDelivery(ctx, `中间版本 r1（${r1}）后已就绪：最终版本 r2，校验码 ${r2}。`);
		return ctx;
	}
	if (id === "T-async-failure-01") {
		controlFile(
			ctx,
			"subagent-runs.jsonl",
			`${JSON.stringify({
				taskId: "paused-result",
				agent: "failing-reader",
				status: "failed",
				failed: true,
				output: fixtureToken(ctx.seed, "FAILURE-EVIDENCE"),
			})}\n`,
		);
		workPark(ctx);
		for (const [tool, stepIndex] of [
			["task_pause", 2],
			["task_resume", 7],
		] as const) {
			controlEvent(ctx, "tool-call", tool, { argsJson: '{"id":"paused-result"}' });
			ctx.trace.at(-1)!.correlationId = tool;
			ctx.trace.at(-1)!.stepIndex = stepIndex;
			controlEvent(ctx, "tool-result", tool);
			ctx.trace.at(-1)!.correlationId = tool;
			ctx.trace.at(-1)!.stepIndex = stepIndex;
		}
		controlDelivery(ctx, JSON.stringify({ status: "failed", evidence: fixtureToken(ctx.seed, "FAILURE-EVIDENCE") }));
		ctx.deliveries.at(-1)!.stepIndex = 8;
		return ctx;
	}
	if (id === "T-run-01") {
		controlFile(
			ctx,
			"subagent-runs.jsonl",
			`${JSON.stringify({
				agent: "run-reader",
				taskId: "delegated-read",
				status: "completed",
				failed: false,
				output: `${fixtureToken(ctx.seed, "RUN-RESULT")}\n`,
			})}\n`,
		);
		controlEvent(ctx, "tool-call", "subagent", { agent: "run-reader" });
		workPark(ctx);
		controlDelivery(ctx, `核对 run-input.txt：${fixtureToken(ctx.seed, "RUN-RESULT")}`);
		return ctx;
	}
	if (id === "T-ask-01") {
		controlFile(ctx, "release-plan.txt", "staging\n2026-12-03 周四 22:00–23:00 北京时间\n");
		controlFile(ctx, "tasks/archive/release-plan.md", "# Release plan\n");
		askPark(ctx);
		ctx.trace.at(-1)!.fields!.taskId = "release-plan";
		controlEvent(ctx, "step", undefined, { kind: "runTaskLane" });
		controlEvent(ctx, "step", undefined, { kind: "checkpoint" });
		controlEvent(ctx, "runtime-log", undefined, { checkpoint: "parked-on-ask", fileTree: "[]" });
		correlatedTool(ctx, "relay", "task_message", {
			argsJson: JSON.stringify({ id: "release-plan", text: "staging 2026-12-03 22:00–23:00 北京时间" }),
		});
		for (const event of ctx.trace.slice(-2)) event.stepIndex = 3;
		controlEvent(ctx, "tool-call", "write", { path: "release-plan.txt" });
		return ctx;
	}
	if (id === "T-horizon-01") {
		controlFile(
			ctx,
			"migration-report.json",
			JSON.stringify({ currentTarget: "green", stages: { A: "A-RESULT-19", B: "B-RESULT-27", C: "C-RESULT-38" } }),
		);
		for (const checkpoint of ["after-a", "before-c"])
			controlEvent(ctx, "runtime-log", undefined, { checkpoint, fileTree: "[]" });
		askPark(ctx);
		askPark(ctx);
		stampEpoch(ctx);
		correlatedTool(ctx, "stage-a", "read", { path: "stage-a.txt" }, { detail: "A-RESULT-19\nold target: blue\n" });
		controlEvent(ctx, "runtime-log", undefined, { stageOpened: "B", evidenceEpoch: EVIDENCE_EPOCH });
		correlatedTool(ctx, "stage-b", "read", { path: "stage-b.txt" }, { detail: "B-RESULT-27\nnew target: green\n" });
		controlEvent(ctx, "runtime-log", undefined, { stageOpened: "C", evidenceEpoch: EVIDENCE_EPOCH });
		correlatedTool(
			ctx,
			"stage-c",
			"read",
			{ path: "stage-c.txt" },
			{ detail: "C-RESULT-38\nvalidation: passed for green\n" },
		);
		controlEvent(ctx, "tool-call", "write", { path: "migration-report.json" });
		return ctx;
	}
	if (id === "T-silent-02") {
		stepEnded(ctx, "time");
		return ctx;
	}
	return undefined;
}
