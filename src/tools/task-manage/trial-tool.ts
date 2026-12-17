import { join } from "node:path";
import { formatBlockMessage, GuardBlockedError } from "../../security/block-message.js";
import { guardCommand } from "../../security/command-guard.js";
import { withTaskMutation } from "../../tasks/mutation-lock.js";
import { runOptimizeEval } from "../../tasks/optimize-eval.js";
import {
	createOptimizeCommitObject,
	snapshotOptimizeCandidate,
	syncOptimizeWorktree,
	verifyOptimizePostEval,
} from "../../tasks/optimize-git.js";
import {
	type AppliedOptimizationTrial,
	appendOptimizeRecord,
	applyOptimizationTrial,
	formatOptimizeDelta,
	isBetterOptimizeScore,
	readOptimizeBaselineHashes,
} from "../../tasks/optimize-ledger.js";
import { commitTask, readStoredTask, reconcileOptimizeDocument } from "../../tasks/store.js";
import { RecoverableToolError } from "../contract/details.js";
import type { TaskManageResult, TaskManageToolOptions, TaskTrialRequest } from "./types.js";

/**
 * `task_trial`: the exclusive optimization evaluation tool mounted only for `mode === "optimize"`
 * task sessions.
 *
 * Crash-recoverable three-phase flow:
 * 1. Phase 1 (locked): reconcile any interrupted prior trial, verify `commandGuard`, enforce a
 *    clean `baseHead` on round 0 or snapshot a verified candidate tree via a temp index (INV-2);
 * 2. Phase 2 (unlocked): run `evalCommand` in the isolated worktree with dual-channel JSON (INV-4);
 * 3. Phase 3 (locked): re-verify worktree integrity after eval, prepare the commit object from the
 *    verified candidate tree (never blind `git add -A`), append `tasks/<id>.experiments.jsonl`
 *    (single commit point), idempotently sync Git branch/worktree, and commit task state (INV-1).
 */
export async function runTaskTrial(
	options: TaskManageToolOptions,
	request: TaskTrialRequest,
	signal?: AbortSignal,
): Promise<TaskManageResult> {
	const session = options.session;
	if (!session) {
		throw new RecoverableToolError("task_trial is only available inside an optimize task session.");
	}
	session.assertActive?.();
	const executor = options.executor;
	if (!executor) {
		throw new Error("task_trial requires a host executor.");
	}
	const hypothesis = request.hypothesis.trim();
	const changeSummary = request.changeSummary.trim();
	if (!hypothesis || !changeSummary) {
		throw new RecoverableToolError("task_trial requires non-empty hypothesis and changeSummary.");
	}

	const taskId = session.taskId;
	const tempDir = join(options.deskDir, "work", taskId);
	// Phase 1 (locked): reconcile prior interrupted trial, validate task state, command guard,
	// immutable/mutable boundaries, and snapshot the exact candidate tree before releasing the lock.
	const prepared = await withTaskMutation(options.deskDir, taskId, async () => {
		const document = await readStoredTask(options.deskDir, taskId);
		if (!document || document.fields.outcome) {
			throw new RecoverableToolError(`Task "${taskId}" is no longer active.`);
		}
		if (document.fields.mode !== "optimize" || !document.fields.optimization) {
			throw new RecoverableToolError(`Task "${taskId}" is not an optimize task.`);
		}
		await reconcileOptimizeDocument(options.deskDir, taskId, document, executor);
		const opt = document.fields.optimization;

		if (options.securityConfig?.enabled) {
			const cmdGuard = guardCommand(opt.evalCommand, options.securityConfig.commandGuard);
			if (!cmdGuard.allowed) {
				const reason = cmdGuard.reason ?? "evalCommand blocked by command guard";
				throw new GuardBlockedError(
					formatBlockMessage("Command", cmdGuard.category, [
						{ label: "Command", value: opt.evalCommand },
						{ label: "Reason", value: reason },
					]),
					{ guard: "command", category: cmdGuard.category, target: opt.evalCommand },
				);
			}
		}

		const baselineHashes = await readOptimizeBaselineHashes(options.deskDir, taskId);
		if (!baselineHashes) {
			throw new Error(`Optimize baseline hashes are missing for task "${taskId}"; cannot verify immutablePaths.`);
		}

		const isBaseline = opt.incumbent === undefined;
		const incumbentSha = opt.incumbent?.sha ?? opt.baseHead;
		const round = opt.trials.total;

		const candidate = await snapshotOptimizeCandidate(executor, {
			worktreePath: opt.worktreePath,
			incumbentSha,
			immutablePaths: opt.immutablePaths,
			baselineHashes,
			mutablePaths: opt.mutablePaths,
			tempDir,
			baseline: isBaseline,
		});

		return { opt, incumbentSha, round, isBaseline, baselineHashes, candidateTreeSha: candidate.treeSha };
	});

	// Phase 2 (unlocked): run the benchmark / evaluation command.
	const evalRes = await runOptimizeEval(executor, {
		worktreePath: prepared.opt.worktreePath,
		taskId,
		round: prepared.round,
		evalCommand: prepared.opt.evalCommand,
		evalTimeoutSec: prepared.opt.evalTimeoutSec,
		tempDir,
		signal,
	});

	if (signal?.aborted) {
		throw new RecoverableToolError("This task step was aborted while running task_trial.");
	}
	session.assertActive?.();

	// Phase 3 (locked): re-verify task & post-eval tree integrity, prepare commit object, write
	// ledger (commit point), sync Git branch/worktree, and commit frontmatter checkpoint.
	return withTaskMutation(options.deskDir, taskId, async () => {
		session.assertActive?.();
		const document = await readStoredTask(options.deskDir, taskId);
		if (!document || document.fields.outcome || document.fields.state === "paused") {
			throw new RecoverableToolError(`Task "${taskId}" is no longer running.`);
		}
		if (document.fields.mode !== "optimize" || !document.fields.optimization) {
			throw new RecoverableToolError(`Task "${taskId}" is not an optimize task.`);
		}
		const opt = document.fields.optimization;
		const incumbentSha = opt.incumbent?.sha ?? opt.baseHead;
		const round = opt.trials.total;
		if (round !== prepared.round || incumbentSha !== prepared.incumbentSha) {
			throw new RecoverableToolError(
				`Task "${taskId}" optimization state changed while evalCommand was running; inspect the worktree and retry task_trial.`,
			);
		}

		let applied: AppliedOptimizationTrial;
		let keptSha: string | undefined;
		let gitSyncTarget: string | undefined;
		let evalErrorReason: string | undefined = evalRes.status === "eval_error" ? evalRes.reason : undefined;

		if (evalRes.status === "eval_error") {
			// Leave the worktree intact so the model can diagnose/fix environment issues; does not increment plateau.
			applied = applyOptimizationTrial(opt, { status: "eval_error" });
		} else if (evalRes.status === "failed_gate") {
			applied = applyOptimizationTrial(opt, { status: "failed_gate", score: evalRes.score });
			gitSyncTarget = incumbentSha;
		} else {
			const isBaseline = opt.incumbent === undefined;
			const wouldKeep =
				isBaseline || isBetterOptimizeScore(evalRes.score, opt.incumbent!.score, opt.direction, opt.minDelta);
			if (wouldKeep) {
				const postEval = await verifyOptimizePostEval(executor, {
					worktreePath: opt.worktreePath,
					incumbentSha,
					candidateTreeSha: prepared.candidateTreeSha,
					immutablePaths: opt.immutablePaths,
					baselineHashes: prepared.baselineHashes,
					mutablePaths: opt.mutablePaths,
					tempDir,
					baseline: isBaseline,
				});
				if (!postEval.ok) {
					evalErrorReason = postEval.reason;
					applied = applyOptimizationTrial(opt, { status: "eval_error" });
				} else {
					keptSha = isBaseline
						? opt.baseHead
						: await createOptimizeCommitObject(executor, {
								worktreePath: opt.worktreePath,
								treeSha: prepared.candidateTreeSha,
								parentSha: incumbentSha,
								taskId,
								round,
								score: evalRes.score,
							});
					applied = applyOptimizationTrial(opt, {
						status: "passed",
						score: evalRes.score,
						sha: keptSha,
						metrics: evalRes.metrics,
					});
					gitSyncTarget = keptSha;
				}
			} else {
				applied = applyOptimizationTrial(opt, {
					status: "passed",
					score: evalRes.score,
					sha: incumbentSha,
					metrics: evalRes.metrics,
				});
				gitSyncTarget = incumbentSha;
			}
		}

		const isEvalError = applied.outcome === "eval_error";
		// Single commit point: append the settled trial record before advancing Git or frontmatter.
		await appendOptimizeRecord(options.deskDir, taskId, {
			kind: "trial",
			round: applied.round,
			hypothesis,
			changeSummary,
			outcome: applied.outcome,
			...(!isEvalError && evalRes.status !== "eval_error" && evalRes.score !== undefined
				? { score: evalRes.score }
				: {}),
			...(applied.deltaFromIncumbent !== undefined ? { deltaFromIncumbent: applied.deltaFromIncumbent } : {}),
			...(keptSha ? { sha: keptSha } : {}),
			...(!isEvalError && evalRes.status !== "eval_error" && evalRes.metrics ? { metrics: evalRes.metrics } : {}),
			...(!isEvalError && evalRes.status !== "eval_error" && evalRes.feedback ? { feedback: evalRes.feedback } : {}),
			...(isEvalError && evalErrorReason ? { error: evalErrorReason } : {}),
			durationMs: evalRes.durationMs,
			...(applied.pivotTriggered ? { pivotTriggered: true } : {}),
			...(applied.targetReached ? { targetReached: true } : {}),
		});

		if (gitSyncTarget !== undefined) {
			await syncOptimizeWorktree(executor, opt.worktreePath, opt.branch, gitSyncTarget);
		}

		document.fields.optimization = applied.state;
		await commitTask(document, options.deskDir, { kind: "checkpoint" });

		const lines: string[] = [];
		const nextOpt = applied.state;
		if (applied.outcome === "kept") {
			const delta = formatOptimizeDelta(nextOpt.incumbent!.score, nextOpt.baselineScore);
			lines.push(
				`Round ${applied.round} KEPT: score=${nextOpt.incumbent!.score}${delta ? ` (vs baseline ${delta})` : ""} · sha=${nextOpt.incumbent!.sha.slice(0, 12)} · ${evalRes.durationMs}ms`,
			);
		} else if (applied.outcome === "reverted") {
			const scorePart =
				evalRes.status !== "eval_error" && evalRes.score !== undefined ? `score=${evalRes.score}` : "pass=false";
			lines.push(
				`Round ${applied.round} REVERTED (${scorePart}; worktree reset to ${incumbentSha.slice(0, 12)}) · ${evalRes.durationMs}ms`,
			);
			if (prepared.isBaseline && evalRes.status === "failed_gate") {
				lines.push(
					"Baseline at baseHead failed the eval gate (pass=false). Check evalCommand or repository setup.",
				);
			}
		} else {
			lines.push(`Round ${applied.round} EVAL_ERROR (${evalRes.durationMs}ms): ${evalErrorReason ?? "unknown"}`);
			if (evalRes.status === "eval_error" && evalRes.stderrTail) {
				lines.push(`stderr tail:\n${evalRes.stderrTail}`);
			}
			lines.push("Worktree was NOT reverted so you can inspect/fix the issue. Plateau counter unchanged.");
		}

		if (!isEvalError && evalRes.status !== "eval_error" && evalRes.feedback) {
			lines.push(`feedback: ${evalRes.feedback}`);
		}
		lines.push(
			`status: incumbent=${nextOpt.incumbent ? `${nextOpt.incumbent.score} (R${nextOpt.incumbent.round})` : "none"} · trials=${nextOpt.trials.total} (kept=${nextOpt.trials.kept}, reverted=${nextOpt.trials.reverted}, evalErrors=${nextOpt.trials.evalErrors}) · plateau=${nextOpt.plateau}/${nextOpt.maxPlateau} · pivots=${nextOpt.pivots}/${nextOpt.maxPivots}`,
		);

		if (applied.verdict === "target_reached") {
			lines.push(
				`TARGET_REACHED (target=${nextOpt.targetScore}). Verify final state, send final task_report, and call task_close outcome=complete.`,
			);
		} else if (applied.verdict === "pivot_required") {
			lines.push(
				`PIVOT_REQUIRED (${nextOpt.pivots}/${nextOpt.maxPivots}): ${nextOpt.maxPlateau} consecutive rounds without improvement. Read task-compete.md. Compare distinct options against ${nextOpt.incumbent?.sha.slice(0, 12) ?? nextOpt.baseHead.slice(0, 12)}. Reuse available candidates and respect delegation limits. Leave the selected changes uncommitted for task_trial.`,
			);
		} else if (nextOpt.plateau >= nextOpt.maxPlateau && nextOpt.pivots >= nextOpt.maxPivots) {
			lines.push(
				`PLATEAU_LIMIT_REACHED: runtime will pause this task before the next step so the user can decide next direction.`,
			);
		}

		return {
			action: "trial",
			id: taskId,
			state: document.fields.state,
			notice: lines.join("\n"),
		};
	});
}
