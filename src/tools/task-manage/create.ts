import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { formatBlockMessage, GuardBlockedError } from "../../security/block-message.js";
import { guardCommand } from "../../security/command-guard.js";
import { guardPath } from "../../security/path-guard.js";
import { normalizeTaskId } from "../../tasks/contract.js";
import { validateTaskContractInput } from "../../tasks/contract-input.js";
import { createTaskDocument } from "../../tasks/create.js";
import type { TaskOptimizationState } from "../../tasks/frontmatter.js";
import { prepareOptimizeWorktree, removeOptimizeWorktree, snapshotImmutableHashes } from "../../tasks/optimize-git.js";
import { appendOptimizeRecord, optimizeLedgerPath } from "../../tasks/optimize-ledger.js";
import { archivedTaskPath, taskPath } from "../../tasks/store.js";
import { RecoverableToolError } from "../contract/details.js";
import type { TaskCreateRequest, TaskManageResult, TaskManageToolOptions } from "./types.js";

export async function createTask(
	options: TaskManageToolOptions,
	request: TaskCreateRequest,
): Promise<TaskManageResult> {
	const { id, ...contract } = request;
	// Same validator the event-template admission uses, so a task that can be created from a
	// template can be created here and the other way round.
	const input = validateTaskContractInput(contract);

	if (input.mode === "optimize" && input.optimize) {
		const executor = options.executor;
		if (!executor) {
			throw new Error("Optimize tasks require a host executor.");
		}
		const optInput = input.optimize;
		if (options.securityConfig?.enabled) {
			const cmdGuard = guardCommand(optInput.evalCommand, options.securityConfig.commandGuard);
			if (!cmdGuard.allowed) {
				const reason = cmdGuard.reason ?? "evalCommand blocked by command guard";
				throw new GuardBlockedError(
					formatBlockMessage("Command", cmdGuard.category, [
						{ label: "Command", value: optInput.evalCommand },
						{ label: "Reason", value: reason },
					]),
					{ guard: "command", category: cmdGuard.category, target: optInput.evalCommand },
				);
			}
		}
		const repoDir = optInput.repoDir ?? options.securityContext?.cwd ?? options.deskDir;
		const assertRepoWriteAllowed = (targetPath: string) => {
			if (!options.securityConfig?.enabled || !options.securityContext) return;
			const pathGuard = guardPath(targetPath, "write", {
				...options.securityContext,
				config: options.securityConfig.pathGuard,
			});
			if (!pathGuard.allowed) {
				const reason = pathGuard.reason ?? "repoDir write blocked by path guard";
				throw new GuardBlockedError(
					formatBlockMessage("Path", pathGuard.category, [
						{ label: "Path", value: pathGuard.resolvedPath ?? targetPath },
						{ label: "Reason", value: reason },
					]),
					{
						guard: "path",
						category: pathGuard.category,
						target: pathGuard.resolvedPath ?? targetPath,
						operation: "write",
					},
				);
			}
		};
		assertRepoWriteAllowed(repoDir);

		const normalizedId = normalizeTaskId(id);
		if (existsSync(taskPath(options.deskDir, normalizedId))) {
			throw new RecoverableToolError(
				`Task "${normalizedId}" already exists; choose a new id, or edit its contract file directly.`,
			);
		}
		if (existsSync(archivedTaskPath(options.deskDir, normalizedId))) {
			throw new RecoverableToolError(
				`Archived task "${normalizedId}" already exists; choose a new id or restore it manually first.`,
			);
		}
		const wt = await prepareOptimizeWorktree(executor, {
			deskDir: options.deskDir,
			taskId: normalizedId,
			repoDir,
			verifyRepoRoot: assertRepoWriteAllowed,
		});
		let createdLedgerPath: string | undefined;
		let createdTaskPath: string | undefined;
		try {
			const immutableHashes = await snapshotImmutableHashes(wt.worktreePath, optInput.immutablePaths);
			const optimization: TaskOptimizationState = {
				repoRoot: wt.repoRoot,
				worktreePath: wt.worktreePath,
				branch: wt.branch,
				baseHead: wt.baseHead,
				direction: optInput.direction,
				...(optInput.targetScore !== undefined ? { targetScore: optInput.targetScore } : {}),
				minDelta: optInput.minDelta,
				maxPlateau: optInput.maxPlateau,
				maxPivots: optInput.maxPivots,
				evalCommand: optInput.evalCommand,
				evalTimeoutSec: optInput.evalTimeoutSec,
				immutablePaths: optInput.immutablePaths,
				...(optInput.mutablePaths ? { mutablePaths: optInput.mutablePaths } : {}),
				trials: { total: 0, kept: 0, reverted: 0, evalErrors: 0 },
				plateau: 0,
				pivots: 0,
			};
			// Write the baseline ledger before creating the visible task document so a crash never leaves
			// an optimize task missing its immutable SHA-256 baseline.
			await appendOptimizeRecord(options.deskDir, normalizedId, {
				kind: "baseline",
				baseHead: wt.baseHead,
				branch: wt.branch,
				worktreePath: wt.worktreePath,
				immutableHashes,
			});
			createdLedgerPath = optimizeLedgerPath(options.deskDir, normalizedId);
			const document = await createTaskDocument({
				deskDir: options.deskDir,
				id: normalizedId,
				input,
				channel: options.channelId,
				optimization,
			});
			createdTaskPath = document.path;
			options.control?.created(options.desk, document.id);
			return {
				action: "create",
				id: document.id,
				path: document.path,
				state: document.fields.state,
				notice: `已创建指标优化任务 \`${document.id}\`（隔离分支 \`${wt.branch}\`），排队后在后台执行；用户命令 /tasks show ${document.id} 可查看。`,
			};
		} catch (error) {
			if (createdTaskPath) {
				await rm(createdTaskPath, { force: true }).catch(() => undefined);
			}
			if (createdLedgerPath) {
				await rm(createdLedgerPath, { force: true }).catch(() => undefined);
			}
			await removeOptimizeWorktree(executor, wt);
			throw error;
		}
	}

	const document = await createTaskDocument({ deskDir: options.deskDir, id, input, channel: options.channelId });
	options.control?.created(options.desk, document.id);
	return {
		action: "create",
		id: document.id,
		path: document.path,
		state: document.fields.state,
		notice: `已创建任务 \`${document.id}\`，排队后在后台执行；用户命令 /tasks show ${document.id} 可查看。`,
	};
}
