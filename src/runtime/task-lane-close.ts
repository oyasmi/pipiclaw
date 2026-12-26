/**
 * Durable task closing, question delivery, and pending-delivery draining extracted from
 * `TaskLane` so the scheduling loop stays compact and readable.
 */
import * as log from "../log.js";
import { RecoverableToolError } from "../shared/recoverable-error.js";
import { errorMessage } from "../shared/text-utils.js";
import { isTaskArchiving } from "../tasks/archive.js";
import { taskReportDelivered } from "../tasks/completion.js";
import type { TaskStepIntent } from "../tasks/control.js";
import { drainTaskDeliveries } from "../tasks/delivery.js";
import { appendTaskLog, lastStep, readTaskLog } from "../tasks/loop-log.js";
import { withTaskMutation } from "../tasks/mutation-lock.js";
import { finalizeOptimizeWorktree } from "../tasks/optimize-git.js";
import { askReceipt, cancelledByLeaderReceipt, completedReceipt } from "../tasks/receipts.js";
import { closeTask, pauseTask, readStoredTask } from "../tasks/store.js";
import {
	canDeliverToChannel,
	isFrozen,
	type LaneContext,
	type LiveTask,
	type TaskLaneOptions,
	taskKey,
} from "./task-lane-types.js";
import { listPendingWork } from "./task-pending.js";
import { closeRepairTask } from "./task-repair.js";

export async function flushTaskDeliveries(
	ctx: LaneContext,
	options: TaskLaneOptions,
	desk: string,
	deskDir: string,
	noteHorizon: (atMs: number | undefined) => void,
): Promise<void> {
	try {
		noteHorizon(
			await drainTaskDeliveries(
				deskDir,
				(channel, text, deliveryId) => options.deliver(desk, channel, text, deliveryId),
				(channel) => canDeliverToChannel(ctx, desk, channel),
				ctx.now(),
			),
		);
	} catch (error) {
		log.logWarn("tasks.delivery.drain_failed", "Task delivery drain failed", {
			reason: errorMessage(error),
			fields: { desk },
		});
		noteHorizon(ctx.now() + 60_000);
	}
}

export async function deliverTaskQuestion(params: {
	ctx: LaneContext;
	options: TaskLaneOptions;
	questionRetry: Map<string, number>;
	desk: string;
	deskDir: string;
	id: string;
	channel: string | undefined;
	noteHorizon: (atMs: number | undefined) => void;
}): Promise<void> {
	const { ctx, options, questionRetry, desk, deskDir, id, channel, noteHorizon } = params;
	const key = taskKey(desk, id);
	if (!channel || (questionRetry.get(key) ?? 0) > ctx.now()) {
		noteHorizon(questionRetry.get(key));
		return;
	}
	const doc = await readStoredTask(deskDir, id);
	const targetChannel = doc?.fields.channel ?? channel;
	if (
		!doc ||
		doc.fields.state !== "waiting" ||
		doc.fields.waiting?.kind !== "user" ||
		isFrozen(ctx, desk, doc.fields) ||
		!canDeliverToChannel(ctx, desk, targetChannel)
	)
		return;
	const question = doc.fields.waiting.question;
	const records = await readTaskLog(deskDir, id);
	const seq = lastStep(records)?.step.seq ?? 0;
	if (records.some((record) => record.kind === "ask_delivered" && record.seq === seq)) return;
	questionRetry.set(key, ctx.now() + 60_000);
	try {
		if (await options.deliver(desk, targetChannel, askReceipt(id, question))) {
			await withTaskMutation(deskDir, id, async () => {
				const current = await readStoredTask(deskDir, id);
				if (
					current?.fields.state === "waiting" &&
					current.fields.waiting?.kind === "user" &&
					current.fields.waiting.question === question &&
					current.fields.channel === doc.fields.channel &&
					lastStep(await readTaskLog(deskDir, id))?.step.seq === seq
				) {
					await appendTaskLog(deskDir, id, { kind: "ask_delivered", seq });
				}
			});
			questionRetry.delete(key);
		}
	} catch (error) {
		log.logWarn("tasks.question.deliver_failed", "Task question delivery failed", {
			reason: errorMessage(error),
			fields: { taskId: id, desk },
		});
	}
	noteHorizon(questionRetry.get(key));
}

export async function closeTaskForLeader(params: {
	ctx: LaneContext;
	options: TaskLaneOptions;
	live: LiveTask;
	title: string;
	intent: TaskStepIntent;
	repair: boolean;
	cancelBoundWork: (desk: string, taskId: string) => Promise<unknown>;
	dispose: (live: LiveTask) => Promise<void>;
	flush: (desk: string, deskDir: string) => Promise<void>;
	noteHorizon: (atMs: number | undefined) => void;
}): Promise<void> {
	const { ctx, options, live, title, intent, repair, cancelBoundWork, dispose, flush, noteHorizon } = params;
	const close = intent.close;
	if (!close) return;
	try {
		if (repair) {
			await closeRepairTask(live.deskDir, live.taskId, close);
			await dispose(live);
			return;
		}
		if (close.outcome === "complete") {
			if (!close.reportId)
				throw new RecoverableToolError(
					"The close intent has no final report. Deliver a final task_report before completing.",
				);
			await flush(live.desk, live.deskDir);
			if (!taskReportDelivered(await readTaskLog(live.deskDir, live.taskId, { strict: true }), close.reportId)) {
				await dispose(live);
				return;
			}
			const pending = (await listPendingWork(options, live.desk, ctx.now())).get(live.taskId) ?? [];
			if (pending.length > 0)
				throw new RecoverableToolError("Task still has work in flight; stop that work before retrying completion.");
		}
		if (close.outcome === "cancel") await cancelBoundWork(live.desk, live.taskId);
		const runMgr = options.getRuns(live.desk);
		const retainedWorktrees = [
			...(await Promise.resolve(runMgr.reclaimTaskWorktrees?.(live.taskId) ?? []).catch(() => [])),
		];
		if (options.executor) {
			const stored = await readStoredTask(live.deskDir, live.taskId).catch(() => undefined);
			if (stored?.fields.mode === "optimize" && stored.fields.optimization) {
				const optRetained = await finalizeOptimizeWorktree(options.executor, stored.fields.optimization).catch(
					() => undefined,
				);
				if (optRetained) retainedWorktrees.push(optRetained);
			}
		}
		const closed = await closeTask(live.deskDir, live.taskId, {
			outcome: close.outcome,
			by: "leader",
			note: close.note,
			reportId: close.reportId,
			receipt: (document, closedAt) =>
				close.outcome === "complete"
					? completedReceipt(live.taskId, title, document, closedAt, retainedWorktrees)
					: cancelledByLeaderReceipt(live.taskId, title, close.note, retainedWorktrees),
		});
		if (!closed) {
			await dispose(live);
			return;
		}
	} catch (error) {
		log.logWarn("tasks.task.close_failed", "Closing a task failed", {
			channelId: live.channelId,
			reason: errorMessage(error),
			fields: { taskId: live.taskId, desk: live.desk },
		});
		if (isTaskArchiving(live.deskDir, live.taskId)) {
			noteHorizon(ctx.now() + 60_000);
			await dispose(live);
			return;
		}
		if (
			error instanceof RecoverableToolError &&
			!(await readTaskLog(live.deskDir, live.taskId)).some((record) => record.kind === "close")
		) {
			await appendTaskLog(live.deskDir, live.taskId, { kind: "close_rejected", reason: errorMessage(error) });
			await dispose(live);
			ctx.notify();
			return;
		}
		await pauseTask(live.deskDir, live.taskId, {
			by: "runtime",
			reason: "任务归档或取消未完成，请联系部署者检查服务器后重试关闭",
		});
		await dispose(live);
		await options
			.deliver(
				live.desk,
				live.channelId,
				`⚠️ 任务 \`${live.taskId}\` 未能关闭，已暂停。请联系部署者检查服务器，再发送消息重试关闭。`,
			)
			.catch((deliverError: unknown) =>
				log.logWarn("tasks.task.receipt_failed", "Task receipt delivery failed", {
					reason: errorMessage(deliverError),
					channelId: live.channelId,
				}),
			);
		return;
	}
	await dispose(live);
	await flush(live.desk, live.deskDir);
}
