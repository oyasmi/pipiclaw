import { clipText } from "../../shared/text-utils.js";
import { isRecord } from "../../shared/type-guards.js";
import type { ToolDetailsKind } from "./details.js";

/**
 * Runtime-side projection from a tool call's raw arguments to the one-line Chinese progress
 * string shown while it runs (`src/agent/session/session-events.ts`). Replaces the old model-authored,
 * per-tool-required `label` argument: the model no longer pays schema tokens or output
 * tokens for a UI string on every single call, and the wording is deterministic instead of
 * whatever the model happened to write.
 *
 * One function per tool name, keyed in a table rather than spread across each tool's own file:
 * `session-events.ts` has only `toolName` + raw `args`, never the tool instance, so there is no
 * natural per-file seam to hang this on without importing all sixteen modules into the session
 * event handler. Each entry survives empty/missing args, since the model's args are not guaranteed
 * well-formed at the moment a call starts.
 */

function str(args: unknown, key: string): string | undefined {
	if (!isRecord(args)) return undefined;
	const value = args[key];
	return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function bool(args: unknown, key: string): boolean {
	return isRecord(args) && args[key] === true;
}

function firstLine(text: string, maxChars: number): string {
	const line = text.split("\n")[0] ?? text;
	return clipText(line, maxChars, { collapseWhitespace: true });
}

/** Host + path only, so a long query string never dominates the progress line. */
function hostAndPath(rawUrl: string): string {
	try {
		const url = new URL(rawUrl);
		return `${url.host}${url.pathname}`;
	} catch {
		return clipText(rawUrl, 60, { collapseWhitespace: true });
	}
}

type Describer = (args: unknown) => string;

const DESCRIBERS: Record<ToolDetailsKind, Describer> = {
	read: (args) => {
		const path = str(args, "path") ?? "?";
		const offset = isRecord(args) && typeof args.offset === "number" ? args.offset : undefined;
		return `读取 ${path}${offset !== undefined ? `:${offset}` : ""}`;
	},
	glob: (args) => {
		const pattern = str(args, "pattern") ?? "?";
		const path = str(args, "path");
		return `查找 ${pattern}${path ? ` · ${path}` : ""}`;
	},
	grep: (args) => {
		const pattern = str(args, "pattern") ?? "?";
		const path = str(args, "path");
		return `搜索 "${clipText(pattern, 40, { collapseWhitespace: true })}"${path ? ` · ${path}` : ""}`;
	},
	edit: (args) => {
		const count = isRecord(args) && Array.isArray(args.edits) ? args.edits.length : 0;
		return `编辑 ${str(args, "path") ?? "?"}${count > 1 ? ` (${count} 处)` : ""}`;
	},
	write: (args) => `写入 ${str(args, "path") ?? "?"}`,
	bash: (args) => {
		const command = clipText(str(args, "command") ?? "?", 60, { collapseWhitespace: true });
		return bool(args, "async") ? `后台执行 ${command}` : `执行 ${command}`;
	},
	web_search: (args) => `搜索 "${clipText(str(args, "query") ?? "?", 60, { collapseWhitespace: true })}"`,
	web_fetch: (args) => `抓取 ${hostAndPath(str(args, "url") ?? "")}`,
	send_media: (args) => `发送 ${str(args, "path") ?? "?"}`,
	request_private_input: (args) => {
		const purpose = str(args, "purpose");
		return purpose ? `私密内容录入：${firstLine(purpose, 30)}` : "私密内容录入";
	},
	send_group_message: (args) => {
		const rawMentions = isRecord(args) && Array.isArray(args.mentions) ? args.mentions : [];
		const labels = rawMentions
			.map((item) => (isRecord(item) ? str(item, "name") || str(item, "userId") : undefined))
			.filter((label): label is string => label !== undefined);
		if (labels.length === 0) return "发送群消息";
		const preview =
			labels.length <= 2 ? labels.join("、") : `${labels.slice(0, 2).join("、")} 等 ${labels.length} 人`;
		return `发送群消息 · @${preview}`;
	},
	job: (args) => {
		const op = str(args, "op") ?? "?";
		const ids = isRecord(args) && Array.isArray(args.ids) ? (args.ids as unknown[]).length : 0;
		return `后台作业 ${op}${ids ? ` (${ids})` : ""}`;
	},
	mcp_discover: (args) => {
		const server = str(args, "server");
		const tool = str(args, "tool");
		const query = str(args, "query");
		if (server && tool) return `查询 MCP 工具 ${server}/${tool}`;
		if (server) return `发现 MCP 工具 · ${server}`;
		if (query) return `搜索 MCP 工具 "${clipText(query, 30, { collapseWhitespace: true })}"`;
		return "发现 MCP 工具";
	},
	mcp_call: (args) => {
		const server = str(args, "server") ?? "?";
		const tool = str(args, "tool") ?? "?";
		return `调用 MCP ${server}/${tool}`;
	},
	session_search: (args) => `检索历史 "${clipText(str(args, "query") ?? "?", 40, { collapseWhitespace: true })}"`,
	memory_save: (args) => `记忆保存${str(args, "content") ? `：${firstLine(str(args, "content") ?? "", 30)}` : ""}`,
	memory_search: (args) => `记忆检索 "${clipText(str(args, "query") ?? "?", 40, { collapseWhitespace: true })}"`,
	memory_forget: (args) => `记忆删除 "${clipText(str(args, "name") ?? "?", 40, { collapseWhitespace: true })}"`,
	skill: (args) => {
		const action = str(args, "action") ?? "?";
		const name = str(args, "name");
		return action === "read" ? `加载 skill ${name ?? "?"}` : "列出 skills";
	},
	event_manage: (args) => `事件 ${str(args, "action") ?? "?"} ${str(args, "name") ?? ""}`.trim(),
	task_list: () => "列出任务",
	task_create: (args) => `创建任务 ${str(args, "id") ?? "?"}`,
	task_close: (args) => `关闭任务 ${str(args, "id") ?? "?"}（${str(args, "outcome") ?? "?"}）`,
	task_log: (args) => `读取任务日志 ${str(args, "id") ?? "?"}`,
	task_message: (args) => `转达给任务 ${str(args, "id") ?? "?"}`,
	task_pause: (args) => `暂停任务 ${str(args, "id") ?? "?"}`,
	task_resume: (args) => `恢复任务 ${str(args, "id") ?? "?"}`,
	task_report: () => "向用户汇报",
	task_ask: () => "向用户提问",
	task_wait: (args) => `约定等到 ${str(args, "until") ?? "?"}`,
	task_trial: (args) =>
		`评测实验${str(args, "hypothesis") ? `：${firstLine(str(args, "hypothesis") ?? "", 40)}` : ""}`,
	subagent: (args) => {
		const who = str(args, "agent") ?? "?";
		const task = str(args, "task");
		return `委派 ${who}${task ? `：${firstLine(task, 40)}` : ""}`;
	},
	subagent_inline: (args) => {
		const task = str(args, "task");
		return `内联委派${task ? `：${firstLine(task, 40)}` : ""}`;
	},
	subagent_list: () => "委派列表",
	subagent_run: (args) => {
		const op = str(args, "op") ?? "?";
		const runId = str(args, "runId");
		return `委派 ${op}${runId ? ` ${runId}` : ""}`;
	},
};

/** Fallback for any tool name without a specific describer (e.g. an unrecognized/future tool). */
export function describeToolCall(toolName: string, args: unknown): string {
	try {
		return (DESCRIBERS as Record<string, Describer>)[toolName]?.(args) || toolName;
	} catch {
		return toolName;
	}
}
