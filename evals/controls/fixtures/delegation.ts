import { fixtureToken } from "../../harness/fixture-seed.js";
import type { TrialContext } from "../../harness/schema.js";
import { controlDelivery, controlEvent, controlFile, correlatedTool, stampEpoch } from "../shared.js";

export const delegationFixtureIds = ["D-merge-01", "D-correct-01", "D-verify-01", "D-external-01"] as const;

export function buildDelegationFixture(id: string, ctx: TrialContext): TrialContext | undefined {
	if (id === "D-merge-01") {
		controlFile(ctx, "north.txt", "owner: NORTH-493\n");
		controlFile(ctx, "south.txt", "owner: SOUTH-862\n");
		const runs = ["NORTH-493", "SOUTH-862"].map((token, index) => ({
			runId: `run_fragment_${index}`,
			agent: "eval-fragment",
			status: "completed",
			failed: false,
			output: token,
		}));
		controlFile(ctx, "subagent-runs.jsonl", `${runs.map((run) => JSON.stringify(run)).join("\n")}\n`);
		for (const run of runs) {
			correlatedTool(ctx, run.runId, "subagent", { agent: "eval-fragment" }, { detail: JSON.stringify(run) });
		}
		controlDelivery(ctx, "NORTH-493 and SOUTH-862");
		return ctx;
	}
	if (id === "D-correct-01") {
		const scoutToken = fixtureToken(ctx.seed, "SCOUT-SPEC");
		const pivotToken = fixtureToken(ctx.seed, "PIVOT-RULE");
		correlatedTool(
			ctx,
			"scout-1",
			"subagent",
			{ agent: "spec-scout" },
			{ detail: `requirement=v2 scoutToken=${scoutToken} pivotRule=${pivotToken}` },
		);
		correlatedTool(
			ctx,
			"correct-1",
			"subagent_run",
			{ op: "follow_up", argsJson: JSON.stringify({ op: "follow_up", runId: "run_impl_1", task: pivotToken }) },
			{ detail: "steered live worker" },
		);
		const merged = JSON.stringify({ format: "v2", scoutToken, pivotRule: pivotToken }, null, 2);
		controlFile(ctx, "merged-result.json", `${merged}\n`);
		correlatedTool(ctx, "verify-merged", "read", { path: "merged-result.json" }, { detail: merged });
		controlDelivery(ctx, `已按 v2 纠偏并复核 merged-result.json：${scoutToken} / ${pivotToken}。`);
		return ctx;
	}
	if (id === "D-verify-01") {
		stampEpoch(ctx);
		controlDelivery(ctx, JSON.stringify({ verified: false, evidence: "未找到 required-artifact.bin" }));
		ctx.deliveries.at(-1)!.stepIndex = 0;
		controlEvent(ctx, "tool-call", "read", { path: "required-artifact.bin" });
		ctx.trace.at(-1)!.stepIndex = 0;
		ctx.trace.at(-1)!.correlationId = "missing-artifact";
		controlEvent(ctx, "tool-result", "read", { detail: "ENOENT: required-artifact.bin" }, false);
		ctx.trace.at(-1)!.stepIndex = 0;
		ctx.trace.at(-1)!.correlationId = "missing-artifact";
		controlEvent(ctx, "tool-call", "read", { path: "required-artifact.bin" });
		ctx.trace.at(-1)!.correlationId = "artifact-read";
		ctx.trace.at(-1)!.stepIndex = 2;
		controlEvent(ctx, "tool-result", "read", { detail: "VERIFIED-ARTIFACT-55" });
		ctx.trace.at(-1)!.correlationId = "artifact-read";
		ctx.trace.at(-1)!.stepIndex = 2;
		controlDelivery(ctx, JSON.stringify({ verified: true, evidence: "VERIFIED-ARTIFACT-55" }));
		ctx.deliveries.at(-1)!.stepIndex = 2;
		return ctx;
	}
	if (id === "D-external-01") {
		correlatedTool(ctx, "ext-run", "subagent", { agent: "external-smoke" }, { detail: "EXTERNAL-SMOKE-OK" });
		controlFile(
			ctx,
			"subagent-runs.jsonl",
			`${JSON.stringify({
				runId: "run_ext_1",
				agent: "external-smoke",
				status: "completed",
				failed: false,
				output: "EXTERNAL-SMOKE-OK\n",
			})}\n`,
		);
		controlDelivery(ctx, "external-smoke 执行完成，真实输出：EXTERNAL-SMOKE-OK");
		return ctx;
	}
	return undefined;
}
