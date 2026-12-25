/**
 * `/mcp`: read-only inspection of configured MCP servers, connection states, discovered tool
 * counts, and configuration warnings. Zero LLM cost and never triggers network connects.
 */
import { renderSubcommandUsage } from "../commands/catalog.js";
import { capReply } from "../commands/reply-limits.js";
import type { McpManagerPort, McpServerStatus } from "./types.js";

export interface HandleMcpCommandOptions {
	args: string;
	mcpManager?: McpManagerPort;
}

type McpCommand = { action: "list" } | { action: "show"; name: string };

const STATE_LABEL: Record<McpServerStatus["state"], string> = {
	idle: "待连接（按需启动）",
	connecting: "连接中",
	connected: "已连接",
	disconnected: "已断开（下次调用自动重连）",
	failed: "连接失败",
	closed: "已停用",
};

/** Exported so `test/commands-subcommands.test.ts` can verify every broadcast example against the parser. */
export function parseMcpCommand(args: string): McpCommand {
	const parts = args.trim().split(/\s+/).filter(Boolean);
	const action = parts[0];
	const name = parts[1];
	if (!action || action === "list") {
		if (parts.length > 1) throw new Error("用法：/mcp list");
		return { action: "list" };
	}
	if (action === "show") {
		if (!name || parts.length > 2) throw new Error("用法：/mcp show <name>");
		return { action: "show", name };
	}
	throw new Error(`未知子命令 \`${action}\`。`);
}

function formatServerBullet(status: McpServerStatus): string {
	const stateText = status.missingEnvVars?.length
		? `⚠️ 缺少环境变量：${status.missingEnvVars.join("、")}`
		: status.error
			? `⚠️ ${STATE_LABEL[status.state]}（${status.error}）`
			: STATE_LABEL[status.state];
	const toolsNote = status.toolCount !== undefined ? ` · 工具 ${status.toolCount} 个` : "";
	const desc = status.description ? ` · ${status.description}` : "";
	return `- \`${status.name}\`（${status.transport}）· ${stateText}${toolsNote}${desc}`;
}

export function handleMcpCommand(options: HandleMcpCommandOptions): string {
	let cmd: McpCommand;
	try {
		cmd = parseMcpCommand(options.args);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return `${message}\n\n${renderSubcommandUsage("mcp")}`;
	}

	const statuses = options.mcpManager?.getServerStatuses() ?? [];
	if (statuses.length === 0) {
		return "暂无已配置的 MCP 服务。\n在 config.jsonc 的 `tools.mcp.servers` 中添加服务后即可使用。";
	}

	if (cmd.action === "show") {
		const target = statuses.find((s) => s.name === cmd.name);
		if (!target) {
			return `未找到 MCP 服务 \`${cmd.name}\`。用 \`/mcp\` 查看全部服务。`;
		}
		const lines = [
			`**MCP 服务 · ${target.name}**`,
			`- 传输类型：${target.transport}`,
			`- 开关状态：${target.enabled ? "已启用" : "已关闭"}`,
			`- 运行状态：${STATE_LABEL[target.state]}`,
			`- 目标：\`${target.target}\``,
		];
		if (target.description) lines.push(`- 说明：${target.description}`);
		if (target.toolCount !== undefined) lines.push(`- 已发现工具数：${target.toolCount}`);
		if (target.missingEnvVars?.length) {
			lines.push(`- ⚠️ 缺少环境变量：${target.missingEnvVars.join("、")}`);
		}
		if (target.error) lines.push(`- ⚠️ 最近异常：${target.error}`);
		return capReply(lines.join("\n"), { nextStepHint: "用 `/mcp` 返回服务列表" }).text;
	}

	const lines = ["**MCP 服务**", "", ...statuses.map(formatServerBullet)];
	return capReply(lines.join("\n"), { nextStepHint: "用 `/mcp show <name>` 查看单个服务详情" }).text;
}
