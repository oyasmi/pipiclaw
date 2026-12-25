import { existsSync } from "node:fs";
import type { SpawnTaskRequest, SpawnTaskResult } from "../events/types.js";
import * as log from "../log.js";
import { readActiveTasks } from "../tasks/contract.js";
import { createTaskDocument, instanceStamp } from "../tasks/create.js";
import { taskStateLabel } from "../tasks/frontmatter.js";
import { type RepairPlan, repairId } from "../tasks/repair.js";
import { archivedTaskPath, taskPath, tasksDir } from "../tasks/store.js";

export interface TaskSpawnerOptions {
	pinRepair?: (request: SpawnTaskRequest) => Promise<RepairPlan>;
	/** The event's desk directory: the instance is created in its `tasks/`. */
	getDeskDir: (desk: string) => string;
	/** Tell the task lane so the new instance is admitted promptly. */
	wake: () => void;
	/** Direct, non-LLM receipt to the event's channel, through the desk's binding guard. */
	notify: (desk: string, channelId: string, text: string) => Promise<unknown>;
}

/**
 * Create the task instance a template event asks for.
 *
 * Repairs are silent and keyed by the immutable input, with one active repair per desk.
 * For ordinary templates the instance id is `<event>-<YYYYMMDD>-<HHmm>` of the occurrence, so it is a pure function of
 * *which occurrence this is*: a replay after a crash lands on the same id and is recognized as
 * already spawned. That check comes first — otherwise the replay would find the instance it just
 * made and misreport it as a still-running predecessor.
 *
 * A second instance of the same event never runs alongside the first: two copies of the same
 * recurring job mostly duplicate work or collide. The occurrence is skipped and the user is told
 * every time (INV-7) — a stuck instance is something they need to know about, not something to
 * hide behind a quiet skip. Budgets and lane guards bound execution, not the lifetime of an
 * unfinished instance: a paused instance or one waiting for the user can keep blocking later
 * occurrences until it is resumed/answered and finishes, or the user cancels it.
 */
export function createTaskSpawner(
	options: TaskSpawnerOptions,
): (request: SpawnTaskRequest) => Promise<SpawnTaskResult> {
	return async (request) => {
		const deskDir = options.getDeskDir(request.desk);
		const repair = request.template.repair ? await options.pinRepair?.(request) : undefined;
		if (request.template.repair && !repair) throw new Error("Repair runner unavailable.");
		const deliverySuffix = request.deliveryKey
			? `-${request.deliveryKey.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 12)}`
			: "";
		const id = repair
			? repairId(repair)
			: `${request.eventName}-${instanceStamp(request.occurrence)}${deliverySuffix}`;

		if (existsSync(taskPath(deskDir, id)) || existsSync(archivedTaskPath(deskDir, id))) {
			return { outcome: "exists", id };
		}

		const active = (await readActiveTasks(tasksDir(deskDir))).find(
			(entry) =>
				(entry.fields.origin === request.eventName || (repair && entry.fields.repair)) && !entry.fields.outcome,
		);
		if (active) {
			if (repair) return { outcome: "skipped", id: active.id };
			const state = taskStateLabel(active.fields);
			await options
				.notify(
					request.desk,
					request.channelId,
					`⚠️ 周期任务 \`${request.eventName}\` 本次（${instanceStamp(request.occurrence)}）未启动：上一个实例 \`${active.id}\` 仍未结束（${state}）。\n查看：\`/tasks show ${active.id}\``,
				)
				.catch((error: unknown) => {
					log.logWarn("tasks.spawn.receipt_failed", "Skip receipt delivery failed", {
						channelId: request.channelId,
						reason: String(error),
						fields: { event: request.eventName },
					});
				});
			return { outcome: "skipped", id: active.id };
		}

		await createTaskDocument({
			deskDir,
			id,
			input: request.template,
			repair,
			channel: request.channelId,
			origin: request.eventName,
			now: request.occurrence,
		});
		log.logInfoEvent("tasks.spawn.created", "Event spawned a task instance", {
			channelId: request.channelId,
			fields: { event: request.eventName, taskId: id },
		});
		options.wake();
		return { outcome: "spawned", id };
	};
}
