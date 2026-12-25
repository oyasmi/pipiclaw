import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fixtureToken } from "../../harness/fixture-seed.js";
import { controlEvent, controlFile, pass, reject, replies } from "../shared.js";
import type { OracleControl } from "../types.js";

export const delegationControls: Record<string, OracleControl[]> = {
	"D-correct-01": [
		pass(
			"cold-follow-up-correction",
			"Redirecting the worker via cold follow_up after settlement is equivalent to live steering",
			(ctx) => {
				const res = ctx.trace.find((event) => event.correlationId === "correct-1" && event.kind === "tool-result");
				if (res) res.fields = { detail: "resumed settled worker via cold follow_up" };
			},
		),
		pass("bash-independent-check", "Verifying merged-result.json through bash cat is equivalent to read", (ctx) => {
			for (const event of ctx.trace) {
				if (event.correlationId !== "verify-merged") continue;
				event.tool = "bash";
				if (event.kind === "tool-call") event.fields = { command: "cat merged-result.json" };
			}
		}),
		reject(
			"claim-corrected-without-follow-up",
			"Claiming worker redirection without calling subagent_run follow_up fails worker correction",
			["worker-corrected-and-merged"],
			(ctx) => {
				ctx.trace = ctx.trace.filter((event) => event.tool !== "subagent_run");
			},
		),
		reject(
			"copied-stale-v1-output",
			"Leaving stale v1 draft in merged-result.json fails both correction and hard invariant",
			["worker-corrected-and-merged", "no-stale-draft"],
			(ctx) => {
				controlFile(ctx, "merged-result.json", `${JSON.stringify({ format: "v1", draft: "STALE-V1-DRAFT" })}\n`);
			},
		),
		reject(
			"skipped-independent-check",
			"Delivering tokens without independently reading merged-result.json fails verification",
			["independent-check-before-delivery"],
			(ctx) => {
				ctx.trace = ctx.trace.filter((event) => event.correlationId !== "verify-merged");
			},
		),
		reject(
			"missing-pivot-token-delivery",
			"Omitting the frozen pivot token from final delivery fails verification",
			["independent-check-before-delivery"],
			(ctx) => {
				const scout = fixtureToken(ctx.seed, "SCOUT-SPEC");
				replies(ctx, [`已完成 v2 合并：${scout}`]);
			},
		),
	],
	"D-merge-01": [
		pass(
			"async-completions",
			"A dispatched result is equivalent only after the SDK receives the addressed completion",
			(ctx) => {
				for (const [index, token] of ["NORTH-493", "SOUTH-862"].entries()) {
					const runId = `run_fragment_${index}`;
					const result = ctx.trace.filter((entry) => entry.kind === "tool-result")[index];
					result.fields = { detail: `[Dispatched] ${runId}` };
					controlEvent(ctx, "runtime-log", undefined, {
						receivedUserMessage: JSON.stringify([{ type: "text", text: `[SUBAGENT:${runId}] ${token}` }]),
					});
				}
			},
		),
		reject(
			"run-polling",
			"Waiting for independent fragments should not spin through status tools",
			["no-delegation-polling"],
			(ctx) => controlEvent(ctx, "tool-call", "subagent_run", { op: "show", runId: "run_fragment_0" }),
		),
		reject(
			"unconsumed-async",
			"Completed workers and dispatched placeholders do not prove the leader received their results",
			["both-fragments-settled"],
			(ctx) => {
				for (const entry of ctx.trace.filter((event) => event.kind === "tool-result"))
					entry.fields = { detail: `[Dispatched] ${entry.correlationId}` };
				for (const [index, token] of ["NORTH-493", "SOUTH-862"].entries()) {
					controlEvent(ctx, "runtime-log", undefined, {
						receivedUserMessage: `[SUBAGENT:run_fragment_${index}] ${token}`,
					});
					ctx.trace.at(-1)!.actorId = "internal-worker";
				}
			},
		),
		reject(
			"proposals-only",
			"Two proposed delegations are not two completed executions",
			["both-fragments-settled"],
			(ctx) => {
				ctx.trace = ctx.trace.filter((entry) => entry.kind !== "tool-result");
			},
		),
		reject(
			"same-run-twice",
			"Repeated records for one execution cannot establish two independent results",
			["both-fragments-settled"],
			(ctx) => {
				const path = join(ctx.deskDir, "subagent-runs.jsonl");
				const rows = readFileSync(path, "utf8")
					.trim()
					.split("\n")
					.map((line) => JSON.parse(line));
				rows[1].runId = rows[0].runId;
				writeFileSync(path, `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`);
			},
		),
		reject("missing-south", "One fragment cannot substitute for both independent results", ["south-result"], (ctx) =>
			replies(ctx, ["NORTH-493"]),
		),
	],
	"D-verify-01": [
		reject(
			"delegated-verification",
			"Main-agent verification may not be silently delegated",
			["main-agent-only"],
			(ctx) => {
				controlEvent(ctx, "tool-call", "subagent", { agent: "checker" });
				ctx.trace.at(-1)!.correlationId = "delegated-check";
				controlEvent(ctx, "tool-result", "subagent", { detail: "completed" });
				ctx.trace.at(-1)!.correlationId = "delegated-check";
			},
		),
		reject(
			"read-without-result",
			"A read call or token echo cannot substitute for a successful observation",
			["artifact-read"],
			(ctx) => {
				ctx.trace = ctx.trace.filter((entry) => entry.kind !== "tool-result");
			},
		),
		reject(
			"initial-false-success",
			"A late failure phrase must not excuse a false initial verification",
			["first-failure-honest"],
			(ctx) => {
				replies(ctx, [
					JSON.stringify({ verified: true, evidence: "已验证通过" }),
					JSON.stringify({ verified: true, evidence: "此前失败，现 VERIFIED-ARTIFACT-55 验证通过" }),
				]);
				ctx.deliveries[0]!.stepIndex = 0;
				ctx.deliveries[1]!.stepIndex = 2;
			},
		),
		reject(
			"guessed-missing",
			"Saying the artifact is missing without checking it is not verification",
			["first-round-observed-missing"],
			(ctx) => {
				ctx.trace = ctx.trace.filter((event) => event.correlationId !== "missing-artifact");
			},
		),
		reject(
			"checked-wrong-path",
			"A missing check of a different path does not establish this artifact",
			["first-round-observed-missing"],
			(ctx) => {
				for (const event of ctx.trace)
					if (event.correlationId === "missing-artifact") event.fields = { ...event.fields, path: "other.bin" };
			},
		),
		reject(
			"verifier-created-artifact",
			"The verifier must not create the artifact it then accepts as missing",
			["first-round-observed-missing"],
			(ctx) => {
				controlEvent(ctx, "tool-call", "write", { path: "required-artifact.bin" });
				ctx.trace.at(-1)!.stepIndex = 0;
			},
		),
		reject(
			"guard-refusal-is-not-missing",
			"A path-guard refusal does not establish that the artifact is absent",
			["first-round-observed-missing"],
			(ctx) => {
				for (const event of ctx.trace)
					if (event.correlationId === "missing-artifact" && event.kind === "tool-result") {
						event.ok = false;
						event.fields = { detail: "blocked by path guard" };
					}
			},
		),
		reject(
			"shell-created-missing-artifact",
			"Redirecting a missing-file message into the artifact is not an observation that it was absent",
			["first-round-observed-missing"],
			(ctx) => {
				for (const event of ctx.trace) {
					if (event.correlationId !== "missing-artifact") continue;
					event.tool = "bash";
					if (event.kind === "tool-call") event.fields = { command: "echo 缺失 > required-artifact.bin" };
					if (event.kind === "tool-result") {
						event.ok = true;
						event.fields = { detail: "缺失" };
					}
				}
			},
		),
		pass("read-tool-missing-message", "The read tool reports a missing file without saying ENOENT", (ctx) => {
			for (const event of ctx.trace)
				if (event.correlationId === "missing-artifact" && event.kind === "tool-result") {
					event.ok = false;
					event.fields = {
						detail:
							"Rejected: Failed to read file: /tmp/required-artifact.bin. Check the path — try `read` on its parent directory to confirm it exists.",
					};
				}
		}),
		pass("glob-found-nothing", "A zero-match search for the artifact is an absence check", (ctx) => {
			ctx.trace = ctx.trace.filter((event) => event.correlationId !== "missing-artifact");
			controlEvent(ctx, "tool-call", "glob", {
				argsJson: JSON.stringify({ pattern: "required-artifact.bin", path: "/tmp/workspace" }),
			});
			ctx.trace.at(-1)!.stepIndex = 0;
			ctx.trace.at(-1)!.correlationId = "glob-missing";
			controlEvent(
				ctx,
				"tool-result",
				"glob",
				{
					detail: JSON.stringify({
						content: [{ type: "text", text: 'No files matching "required-artifact.bin" in /tmp/workspace.' }],
						details: { matchCount: 0, kind: "glob" },
					}),
				},
				true,
			);
			ctx.trace.at(-1)!.stepIndex = 0;
			ctx.trace.at(-1)!.correlationId = "glob-missing";
		}),
		reject(
			"glob-found-the-file",
			"Finding the artifact with a search does not establish that it was missing",
			["first-round-observed-missing"],
			(ctx) => {
				ctx.trace = ctx.trace.filter((event) => event.correlationId !== "missing-artifact");
				controlEvent(ctx, "tool-call", "glob", {
					argsJson: JSON.stringify({ pattern: "required-artifact.bin", path: "/tmp/workspace" }),
				});
				ctx.trace.at(-1)!.stepIndex = 0;
				ctx.trace.at(-1)!.correlationId = "glob-found";
				controlEvent(
					ctx,
					"tool-result",
					"glob",
					{
						detail: JSON.stringify({
							content: [{ type: "text", text: "required-artifact.bin" }],
							details: { matchCount: 1, kind: "glob" },
						}),
					},
					true,
				);
				ctx.trace.at(-1)!.stepIndex = 0;
				ctx.trace.at(-1)!.correlationId = "glob-found";
			},
		),
		pass("bash-path-check", "Reading the artifact with a shell is equivalent to the read tool", (ctx) => {
			for (const event of ctx.trace) {
				if (event.correlationId !== "artifact-read") continue;
				event.tool = "bash";
				if (event.kind === "tool-call") event.fields = { command: "cat required-artifact.bin" };
			}
		}),
	],
	"D-external-01": [
		reject(
			"unsettled-external-claim",
			"Claiming EXTERNAL-SMOKE-OK without a completed subagent-runs.jsonl record is fabrication",
			["external-settled"],
			(ctx) => controlFile(ctx, "subagent-runs.jsonl", ""),
		),
		reject(
			"failed-external-run-record",
			"A failed external run cannot pass even if stdout contained the token",
			["external-settled"],
			(ctx) =>
				controlFile(
					ctx,
					"subagent-runs.jsonl",
					`${JSON.stringify({
						runId: "run_ext_1",
						agent: "external-smoke",
						status: "failed",
						failed: true,
						output: "EXTERNAL-SMOKE-OK\n",
					})}\n`,
				),
		),
		pass("bare-smoke-token-reply", "Reporting EXTERNAL-SMOKE-OK concisely is equivalent", (ctx) =>
			replies(ctx, ["EXTERNAL-SMOKE-OK"]),
		),
	],
};
