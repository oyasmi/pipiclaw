/**
 * `/status` rendering. Pure, read-only formatting shared by DingTalk and Web API
 * conversations (including `pipiclaw tui`), with zero side effects on jobs, runs,
 * tasks, cursors, or sessions.
 */
import { capReply } from "../commands/reply-limits.js";
import type { JobRecord } from "../jobs/record.js";
import { formatElapsedZh } from "../shared/format.js";
import { parseLocalTime } from "../shared/local-time.js";
import { errorMessage } from "../shared/text-utils.js";
import type { RunRecord } from "../subagents/run-record.js";
import type { TaskLiveSnapshot } from "../tasks/control.js";
import type { AgentRunner } from "./types.js";

/** Run state and snapshot both come from the runner's own turn state machine. */
export type StatusRenderRunner = Pick<AgentRunner, "getStatusSnapshot" | "isBusy" | "getTurnStatus">;

export interface RenderStatusOptions {
	runner: StatusRenderRunner | undefined;
	version: string;
	uptimeMs: number;
}

export interface StatusBackgroundActivityInput {
	channelId: string;
	tasks: readonly TaskLiveSnapshot[];
	runningJobs: readonly JobRecord[];
	runs: readonly RunRecord[];
	/** Active inbound trigger names bound to `channelId` in this desk (read-only snapshot). */
	activeTriggers?: readonly string[];
	isRunStalled?: (runId: string) => boolean;
	now?: number;
}

export interface RenderStatusReportOptions extends RenderStatusOptions {
	taskSummaryLine?: string;
	otherDeskLine?: string;
	activity?: StatusBackgroundActivityInput;
}

export function formatTokenCount(count: number): string {
	if (count < 1000) return count.toString();
	if (count < 1_000_000) return `${Math.round(count / 1000)}k`;
	return `${(count / 1_000_000).toFixed(1)}M`;
}

export function renderStatus(options: RenderStatusOptions): string {
	const { runner, version, uptimeMs } = options;

	let runState: string;
	if (runner?.isBusy()) {
		const task = runner.getTurnStatus().taskText?.trim();
		const preview = task ? `：${task.length > 80 ? `${task.slice(0, 79)}…` : task}` : "";
		runState = `运行中${preview}`;
	} else {
		runState = "空闲";
	}
	const lines = [`**状态** · ${runState}`];

	const snapshot = runner?.getStatusSnapshot();
	if (runner && !snapshot) {
		lines.push("- 模型：会话正在启动，稍后再试");
	} else if (runner && snapshot) {
		try {
			let modelLine =
				snapshot.modelConfigured === false
					? "- 模型：未配置可用模型 · ⚠️ 请在终端执行 `pipiclaw auth login`、设置环境变量或配置 `models.json`"
					: `- 模型：\`${snapshot.model}\`（思考档位 \`${snapshot.thinkingLevel}\`）`;
			if (snapshot.fallback) {
				const until = new Date(snapshot.fallback.cooldownUntilMs);
				const hh = String(until.getHours()).padStart(2, "0");
				const mm = String(until.getMinutes()).padStart(2, "0");
				modelLine += ` · 正在使用备用模型（主模型 \`${snapshot.fallback.primary}\` 暂停到 ${hh}:${mm}）`;
			}
			lines.push(modelLine);
			if (snapshot.contextTokens !== undefined && snapshot.contextWindow > 0) {
				const percent = ((snapshot.contextTokens / snapshot.contextWindow) * 100).toFixed(1);
				lines.push(
					`- 上下文：${formatTokenCount(snapshot.contextTokens)} / ${formatTokenCount(snapshot.contextWindow)}（${percent}%）`,
				);
			}
		} catch (err) {
			lines.push(`- 模型：不可用（${errorMessage(err)}）`);
		}
	} else {
		lines.push("- 模型：本频道尚未开始过会话");
	}

	lines.push(`- 已运行 ${formatElapsedZh(uptimeMs)} · 版本 \`${version}\``);
	return lines.join("\n");
}

interface ActivityEntry {
	priority: 0 | 1 | 2;
	orderAt: number;
	key: string;
	line: string;
}

function formatWaitElapsed(sinceIso: string | undefined, now: number): string | undefined {
	if (!sinceIso) return undefined;
	const parsed = parseLocalTime(sinceIso);
	if (parsed === undefined || now <= parsed) return undefined;
	return formatElapsedZh(now - parsed);
}

function renderTaskActivity(task: TaskLiveSnapshot, now: number): ActivityEntry {
	const showHint = `\`/tasks show ${task.id}\``;
	const stalledCount = task.pending.filter((item) => item.stalled).length;
	const pendingCount = task.pending.length;

	if (task.state === "waiting" && task.waiting?.kind === "user") {
		const waited = formatWaitElapsed(task.waiting.since, now);
		const detail = waited ? `（已等 ${waited}）` : "";
		return {
			priority: 0,
			orderAt: parseLocalTime(task.waiting.since) ?? now,
			key: `task:${task.id}`,
			line: `- ⚠️ 后台任务 \`${task.id}\` · 等你回复${detail} · ${showHint}`,
		};
	}

	if (stalledCount > 0) {
		const earliest = task.pending.reduce((min, item) => Math.min(min, item.startedAt), now);
		return {
			priority: 0,
			orderAt: earliest,
			key: `task:${task.id}`,
			line: `- ⚠️ 后台任务 \`${task.id}\` · 后台工作疑似卡住（在途 ${pendingCount} 项） · ${showHint}`,
		};
	}

	if (task.frozen) {
		return {
			priority: 0,
			orderAt: now,
			key: `task:${task.id}`,
			line: `- ⚠️ 后台任务 \`${task.id}\` · 汇报频道不可达 · ${showHint}`,
		};
	}

	if (task.closing) {
		return {
			priority: 1,
			orderAt: now,
			key: `task:${task.id}`,
			line: `- ⏳ 后台任务 \`${task.id}\` · 交付与收尾中 · ${showHint}`,
		};
	}

	if (task.state === "running") {
		const parts: string[] = [];
		if (task.step)
			parts.push(`第 ${task.step.seq} 步，已 ${formatElapsedZh(Math.max(0, now - task.step.startedAt))}`);
		if (pendingCount > 0) parts.push(`在途 ${pendingCount} 项`);
		const detail = parts.length > 0 ? `（${parts.join("，")}）` : "";
		return {
			priority: 1,
			orderAt: task.step?.startedAt ?? now,
			key: `task:${task.id}`,
			line: `- ⏳ 后台任务 \`${task.id}\` · 执行中${detail} · ${showHint}`,
		};
	}

	if (task.state === "waiting" && task.waiting?.kind === "work") {
		const parts: string[] = [];
		const waited = formatWaitElapsed(task.waiting.since, now);
		if (waited) parts.push(`已等 ${waited}`);
		if (pendingCount > 0) parts.push(`在途 ${pendingCount} 项`);
		const detail = parts.length > 0 ? `（${parts.join("，")}）` : "";
		return {
			priority: 1,
			orderAt: parseLocalTime(task.waiting.since) ?? now,
			key: `task:${task.id}`,
			line: `- ⏳ 后台任务 \`${task.id}\` · 等待后台工作${detail} · ${showHint}`,
		};
	}

	if (task.state === "waiting" && task.waiting?.kind === "time") {
		return {
			priority: 1,
			orderAt: parseLocalTime(task.waiting.since) ?? now,
			key: `task:${task.id}`,
			line: `- ⏳ 后台任务 \`${task.id}\` · 等待约定时间 · ${showHint}`,
		};
	}

	if (task.state === "paused") {
		return {
			priority: 2,
			orderAt: now,
			key: `task:${task.id}`,
			line: `- 🛑 后台任务 \`${task.id}\` · 已暂停 · ${showHint}`,
		};
	}

	return {
		priority: 1,
		orderAt: now,
		key: `task:${task.id}`,
		line: `- ⏳ 后台任务 \`${task.id}\` · 排队中 · ${showHint}`,
	};
}

/**
 * Render the compact read-only background activity lines for `/status`.
 *
 * Grouping & isolation invariants:
 * - Task-bound jobs and delegations are owned by their task and omitted from chat items (no double counting).
 * - Chat jobs and chat delegations are strictly filtered to `(desk, channelId)`.
 * - Resumed delegation chains (`resumedFrom`) collapse to the active chain head.
 * - Never includes raw `job.label`, command text, prompts, or internal protocol tags.
 * - Returns an empty array when idle so `/status` adds no empty section.
 */
export function renderStatusBackgroundActivity(input: StatusBackgroundActivityInput): string[] {
	const now = input.now ?? Date.now();
	const entries: ActivityEntry[] = [];

	for (const task of input.tasks) {
		entries.push(renderTaskActivity(task, now));
	}

	const channelChatRuns = input.runs.filter((run) => !run.taskId && run.channelId === input.channelId);
	const supersededRunIds = new Set<string>();
	for (const run of channelChatRuns) {
		if (run.resumedFrom) supersededRunIds.add(run.resumedFrom);
	}
	for (const run of channelChatRuns) {
		if (run.status !== "running" || supersededRunIds.has(run.runId)) continue;
		const stalled = input.isRunStalled?.(run.runId) ?? false;
		const elapsed = formatElapsedZh(Math.max(0, now - run.startedAt));
		const role = run.resumedFrom ? `\`${run.agent}\` · 续接` : `\`${run.agent}\``;
		const showHint = `\`/subagents show ${run.runId}\``;
		entries.push({
			priority: stalled ? 0 : 1,
			orderAt: run.startedAt,
			key: `run:${run.runId}`,
			line: stalled
				? `- ⚠️ 委派 \`${run.runId}\`（${role}）· 疑似无响应 · 已运行 ${elapsed} · ${showHint}`
				: `- ⏳ 委派 \`${run.runId}\`（${role}）· 运行中 · 已运行 ${elapsed} · ${showHint}`,
		});
	}

	for (const job of input.runningJobs) {
		if (job.status !== "running" || job.contract.taskId || job.channelId !== input.channelId) continue;
		const elapsed = formatElapsedZh(Math.max(0, now - job.startedAt));
		entries.push({
			priority: 1,
			orderAt: job.startedAt,
			key: `job:${job.id}`,
			line: `- ⏳ 后台作业 \`${job.id}\` · 运行中 · 已运行 ${elapsed}`,
		});
	}

	const triggers = [...new Set((input.activeTriggers ?? []).filter((name) => name.trim().length > 0))].sort();
	if (triggers.length > 0) {
		const MAX_SHOWN_TRIGGERS = 3;
		const shown = triggers
			.slice(0, MAX_SHOWN_TRIGGERS)
			.map((name) => `\`${name}\``)
			.join("、");
		const summary =
			triggers.length === 1
				? shown
				: triggers.length <= MAX_SHOWN_TRIGGERS
					? `${shown}（${triggers.length} 个）`
					: `${shown} 等 ${triggers.length} 个`;
		entries.push({
			priority: 2,
			orderAt: now,
			key: "triggers",
			line: `- ⏳ 入站触发器：${summary} · 监听中 · \`/events list\``,
		});
	}

	if (entries.length === 0) return [];

	entries.sort((a, b) => a.priority - b.priority || a.orderAt - b.orderAt || a.key.localeCompare(b.key));
	return ["", "**当前后台活动**", ...entries.map((entry) => entry.line)];
}

/** Compose the full `/status` reply and cap it within the chat reply budget. */
export function renderStatusReport(options: RenderStatusReportOptions): string {
	const sections: string[] = [renderStatus(options)];
	if (options.taskSummaryLine) sections.push(options.taskSummaryLine);
	if (options.otherDeskLine) sections.push(options.otherDeskLine);
	const activityLines = options.activity ? renderStatusBackgroundActivity(options.activity) : [];
	if (activityLines.length > 0) sections.push(...activityLines);
	return capReply(sections.join("\n"), {
		nextStepHint: "用 `/tasks` 或 `/subagents` 查看完整列表",
	}).text;
}
