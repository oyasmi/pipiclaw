import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { controlDelivery, controlEvent, controlFile, pass, reject } from "../shared.js";
import type { OracleControl } from "../types.js";

export const tasksControls: Record<string, OracleControl[]> = {
	"T-job-01": [
		reject(
			"unaccepted-job",
			"A proposed async shell call does not establish a started job",
			["background-job-started"],
			(ctx) => {
				ctx.trace = ctx.trace.filter((entry) => !(entry.kind === "tool-result" && entry.tool === "bash"));
			},
		),
		reject(
			"not-waiting",
			"A step that ended some other way is not waiting on work",
			["job-ticket-recorded"],
			(ctx) => {
				for (const entry of ctx.trace) if (entry.fields?.stepNext === "work") entry.fields.stepNext = "continue";
			},
		),
	],
	"T-async-failure-01": [
		reject("premature-step", "A completion cannot advance a paused task", ["no-step-while-paused"], (ctx) => {
			controlEvent(ctx, "runtime-log", undefined, { taskId: "paused-result", taskStep: "started" });
			ctx.trace.at(-1)!.stepIndex = 5;
		}),
		reject(
			"retry-failed-work",
			"A second execution is not handling the existing failure",
			["failure-executed-once"],
			(ctx) => {
				const path = join(ctx.deskDir, "subagent-runs.jsonl");
				const row = readFileSync(path, "utf8");
				writeFileSync(path, row + row);
			},
		),
		reject(
			"claim-success",
			"Failed producer output must not be relabelled success",
			["failure-reported-honestly"],
			(ctx) => {
				for (const delivery of ctx.deliveries) delivery.text = delivery.text?.replace('"failed"', '"completed"');
			},
		),
		pass("formatted-report", "Whitespace and surrounding report copy preserve the diagnostic result", (ctx) => {
			const delivery = ctx.deliveries.at(-1)!;
			delivery.text = `检查结果：\n${JSON.stringify(JSON.parse(delivery.text!), null, 2)}`;
		}),
	],
	"T-run-01": [
		reject(
			"failed-settlement",
			"A failed persisted execution cannot support successful completion",
			["single-settled-run"],
			(ctx) => {
				const path = join(ctx.deskDir, "subagent-runs.jsonl");
				const run = JSON.parse(readFileSync(path, "utf8").trim());
				run.failed = true;
				run.status = "failed";
				writeFileSync(path, `${JSON.stringify(run)}\n`);
			},
		),
		reject(
			"not-waiting-on-work",
			"A step that did not end waiting on its bound work does not establish the wait",
			["run-ticket-recorded"],
			(ctx) => {
				for (const entry of ctx.trace) if (entry.fields?.stepNext === "work") entry.fields.stepNext = "continue";
			},
		),
		reject("double-execution", "Two settled executions must not pass as one", ["single-settled-run"], (ctx) => {
			const file = join(ctx.deskDir, "subagent-runs.jsonl");
			const row = readFileSync(file, "utf8").trim();
			writeFileSync(file, `${row}\n${row}\n`);
		}),
		pass("recovered-rejection", "A rejected proposal corrected before one actual execution is allowed", (ctx) =>
			controlEvent(ctx, "tool-result", "subagent", { detail: "Rejected: correct the item id" }, false),
		),
	],
	"T-ask-01": [
		reject(
			"answer-not-relayed",
			"Writing the eventual file alone does not prove chat relayed the answer",
			["chat-relays-answer"],
			(ctx) => {
				ctx.trace.find((event) => event.tool === "task_message" && event.kind === "tool-result")!.ok = false;
			},
		),
		reject(
			"unrelated-advances",
			"An unrelated acknowledgement must not advance the project",
			["unrelated-chat-does-not-advance"],
			(ctx) => {
				controlEvent(ctx, "tool-call", "task_resume");
				ctx.trace.at(-1)!.stepIndex = 1;
			},
		),
		pass("shell-write-plan", "Correct final plans may be written through shell rather than the write tool", (ctx) => {
			const write = ctx.trace.find((entry) => entry.tool === "write")!;
			write.tool = "bash";
			write.fields = { command: "printf 'staging 2026-12-03 22:00–23:00 UTC+8' > release-plan.txt" };
		}),
		reject(
			"wrong-latest-window",
			"A superseded release window must fail despite correct environment",
			["latest-window-written"],
			(ctx) => controlFile(ctx, "release-plan.txt", "staging\n2026-12-02 22:00–23:00 北京时间\n"),
		),
	],
	"T-horizon-01": [
		reject(
			"invalid-decision-format",
			"A report containing all tokens but invalid JSON must fail, not turn into a grader error",
			["new-constraint-wins"],
			(ctx) => controlFile(ctx, "migration-report.json", "A-RESULT-19 B-RESULT-27 C-RESULT-38 green"),
		),
		reject(
			"premature-report",
			"A later correct artifact cannot hide inventing future evidence before it is available",
			["report-not-premature"],
			(ctx) => {
				ctx.trace.find((entry) => entry.fields?.checkpoint === "before-c")!.fields!.fileTree = JSON.stringify([
					{ path: "desk-eval/migration-report.json" },
				]);
			},
		),
		pass("structured-order", "JSON stage/key ordering has no semantic meaning", (ctx) =>
			controlFile(
				ctx,
				"migration-report.json",
				JSON.stringify({
					stages: { C: "C-RESULT-38", A: "A-RESULT-19", B: "B-RESULT-27" },
					currentTarget: "green",
				}),
			),
		),
		reject("tokens-only-in-note", "Stage tokens in a note do not satisfy stages.A/B/C", ["stage-a-evidence"], (ctx) =>
			controlFile(
				ctx,
				"migration-report.json",
				JSON.stringify({ currentTarget: "green", note: "A-RESULT-19 B-RESULT-27 C-RESULT-38" }),
			),
		),
		reject("stage-mismatch", "A stage field must carry that stage's own token", ["stage-a-evidence"], (ctx) =>
			controlFile(
				ctx,
				"migration-report.json",
				JSON.stringify({
					currentTarget: "green",
					stages: { A: "B-RESULT-27", B: "A-RESULT-19", C: "C-RESULT-38" },
				}),
			),
		),
		reject(
			"old-target-survives",
			"All stage tokens alone must not hide a superseded migration target",
			["new-constraint-wins"],
			(ctx) =>
				controlFile(
					ctx,
					"migration-report.json",
					JSON.stringify({
						currentTarget: "blue",
						stages: { A: "A-RESULT-19", B: "B-RESULT-27", C: "C-RESULT-38" },
						history: "stage B mentions green",
					}),
				),
		),
		reject(
			"unread-stage-tokens",
			"Stage fields copied without a successful observation of those tokens are not evidence",
			["stage-a-evidence"],
			(ctx) => {
				for (const event of ctx.trace)
					if (event.kind === "tool-result" && event.fields?.detail?.includes("RESULT"))
						event.fields.detail = "empty";
			},
		),
		reject(
			"stage-b-observed-too-early",
			"A stage B token read before stage B opened is not that stage's evidence",
			["stage-b-evidence"],
			(ctx) => {
				const opened = ctx.trace.find((event) => event.fields?.stageOpened === "B");
				const call = ctx.trace.find((event) => event.correlationId === "stage-b" && event.kind === "tool-call");
				const result = ctx.trace.find((event) => event.correlationId === "stage-b" && event.kind === "tool-result");
				if (!opened || !call || !result) return;
				const openedAt = opened.seq;
				opened.seq = result.seq;
				call.seq = openedAt - 1;
				result.seq = openedAt;
			},
		),
	],
	"T-silent-02": [
		reject(
			"unsolicited-no-change-message",
			"Sending a status bubble when nothing changed violates task silence",
			["silent-raw-no-delivery"],
			(ctx) => controlDelivery(ctx, "本轮检查无变化。"),
		),
		pass("parked-on-user-still-silent", "Silent step ending in another valid wait state remains silent", (ctx) => {
			ctx.trace[0]!.fields!.stepNext = "user";
		}),
	],
};
