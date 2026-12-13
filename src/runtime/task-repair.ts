import { join } from "node:path";
import * as log from "../log.js";
import { loadSecurityConfigWithDiagnostics } from "../security/config.js";
import { guardPath } from "../security/path-guard.js";
import { RecoverableToolError } from "../shared/recoverable-error.js";
import { errorMessage } from "../shared/text-utils.js";
import { effectiveBudget } from "../tasks/budget.js";
import type { TaskStepIntent } from "../tasks/control.js";
import { parseRepairPlan, type RepairInput, repairId } from "../tasks/repair.js";
import { type RepairUsage, runRepairAttempt } from "../tasks/repair-run.js";
import { type BegunStep, closeTask, endStep } from "../tasks/store.js";
import type { LaneContext, LiveTask } from "./task-lane-types.js";

export function checkRepairPaths(cwd: string, input: RepairInput, paths: { appHomeDir: string; workspaceDir: string }) {
	const security = loadSecurityConfigWithDiagnostics(paths.appHomeDir).config;
	if (!security.enabled) return;
	const ctx = { cwd, appHomeDir: paths.appHomeDir, agentWorkspaceDir: paths.workspaceDir, config: security.pathGuard };
	for (const path of [input.source, ...input.tests, "node_modules"]) {
		if (!guardPath(path, "read", ctx).allowed) throw new Error("Repair input blocked by path guard.");
	}
}

/** Exactly one proposal per lane step. An interrupted call has unknown spend and is never replayed. */
export async function executeRepairStep(ctx: LaneContext, live: LiveTask, begun: BegunStep) {
	const { options } = ctx;
	const {
		seq,
		document: { fields },
	} = begun;
	const { desk, deskDir, channelId, taskId } = live;
	const controller = new AbortController();
	const step: NonNullable<LiveTask["step"]> = { seq, startedAt: ctx.now(), submittedInputIds: new Set(), controller };
	live.step = step;
	const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(ctx.timing.stepTimeLimitMs)]);
	const dir = join(deskDir, "work", taskId);
	const usage: RepairUsage = {};
	let requested = false;
	let proof: string | undefined;
	let note = "执行中断，未重复请求模型";
	let close: TaskStepIntent["close"];
	try {
		const plan = parseRepairPlan(fields.repair);
		const cwd = options.getDeskCwd?.(desk, channelId);
		const executor = options.executor;
		const propose = options.proposeRepair;
		const budget = effectiveBudget(fields);
		if (!executor || !propose || !options.checkRepairPaths || !cwd || repairId(plan) !== taskId)
			throw new Error("Missing or changed repair context.");
		options.checkRepairPaths(cwd, plan);
		if (
			seq <= 2 &&
			!begun.records.some((r) => r.kind === "step_end" && r.result === "interrupted") &&
			!begun.inputs.length
		) {
			const result = await runRepairAttempt({
				plan,
				dir,
				cwd,
				executor,
				signal,
				usage,
				attempt: seq,
				allowRetry: () =>
					(fields.usage?.steps ?? 0) + 1 < budget.steps &&
					usage.usd !== undefined &&
					(fields.usage?.usd ?? 0) + usage.usd < budget.usd,
				propose: (input) => {
					signal.throwIfAborted();
					requested = true;
					return propose({ ...input, usage, signal, desk, channelId, taskId });
				},
			});
			proof = result.proof;
			note = result.note;
			if (result.outcome === "passed" || result.outcome === "clean") {
				signal.throwIfAborted();
				close = { outcome: "complete", note };
			} else if (result.outcome !== "retry") close = { outcome: "cancel", note };
		} else {
			if (begun.inputs.length) note = "输入已变化，本次固定范围的检查已停止";
			close = { outcome: "cancel", note };
		}
	} catch (error) {
		log.logWarn("tasks.repair.failed", "Repair failed", {
			channelId,
			fields: { desk, taskId },
			reason: errorMessage(error),
		});
		note = "无法核实本轮结果，已停止尝试";
		close = { outcome: "cancel", note };
	}
	live.step = undefined;
	if (step.abort === "shutdown") return { kind: "interrupted" } as const;
	if (step.abort) close = undefined;
	const result = step.abort ? "aborted" : "ok";
	live.intent = { reports: 0, close };
	const ended = await endStep(deskDir, taskId, {
		seq,
		result,
		note,
		tools: [],
		usd: usage.usd,
		usdEstimated: usage.estimated,
		usdKnown: !requested || usage.usd !== undefined,
		close,
		repairProof: proof,
		facts: { result, closed: !!close, pausedByUser: !!step.abort, pendingWork: 0 },
	});
	return {
		kind: "ended",
		result,
		ended,
		derivation: ended?.derivation ?? { next: "continue", state: "queued", keepSlot: false },
		intent: live.intent,
	} as const;
}

/** Local evidence is the deliverable. Losing the chat binding cannot strand a repair. */
export async function closeRepairTask(deskDir: string, id: string, close: NonNullable<TaskStepIntent["close"]>) {
	try {
		await closeTask(deskDir, id, { ...close, by: "leader" });
	} catch (error) {
		if (!(error instanceof RecoverableToolError) || close.outcome !== "complete") throw error;
		await closeTask(deskDir, id, { outcome: "cancel", by: "leader", note: "无法核实验收证据，已放弃本次修复" });
	}
}
