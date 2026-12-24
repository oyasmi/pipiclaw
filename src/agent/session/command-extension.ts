/**
 * The SDK extension that serves the session slash commands (`/model`, `/thinking`, `/session`,
 * `/compact`, `/memory`, `/new`) inside the agent session, backed by callbacks from the session host.
 */
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { Api, Model } from "@earendil-works/pi-ai";
import type {
	CompactionResult,
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionFactory,
	SessionStats,
} from "@earendil-works/pi-coding-agent";
import { basename } from "path";
import { formatNewSessionReply, sessionCommandDescription } from "../../commands/catalog.js";
import { capReply } from "../../commands/reply-limits.js";
import { findModelReferenceMatch, formatModelList, formatModelReference } from "../../models/reference.js";
import { estimateTokens } from "../../shared/format.js";
import { truncate } from "../../shared/text-utils.js";

export const COMMAND_RESULT_CUSTOM_TYPE = "pipiclaw.command_result";

export interface PipiclawCommandExtensionOptions {
	getCurrentModel: () => Model<Api> | undefined;
	getAvailableModels: () => Promise<Model<Api>[]>;
	getSessionStats: () => SessionStats;
	getThinkingLevel: () => ThinkingLevel;
	getAvailableThinkingLevels: () => ThinkingLevel[];
	setThinkingLevel: (level: ThinkingLevel) => void;
	setDefaultThinkingLevel?: (level: ThinkingLevel) => void;
	cycleThinkingLevel: () => ThinkingLevel | undefined;
	getLastResponseModel?: () => string | undefined;
	switchModel: (model: Model<Api>) => Promise<void>;
	setDefaultModel?: (model: Model<Api>) => void;
	refreshSessionResources: () => Promise<string[]>;
	runMemoryCommand: (args: string) => Promise<string>;
}

/** Extract an optional standalone `--default` flag from command arguments. */
function parseDefaultFlag(rawArgs: string): { target: string; saveAsDefault: boolean } {
	const tokens = rawArgs.trim().split(/\s+/).filter(Boolean);
	let saveAsDefault = false;
	const rest: string[] = [];
	for (const token of tokens) {
		if (token === "--default") {
			saveAsDefault = true;
		} else {
			rest.push(token);
		}
	}
	return { target: rest.join(" "), saveAsDefault };
}

function buildSessionText(
	stats: SessionStats,
	currentModel: Model<Api> | undefined,
	thinkingLevel: ThinkingLevel,
	lastResponseModel?: string,
): string {
	const configuredRef = currentModel ? formatModelReference(currentModel) : null;
	const modelText = configuredRef ? `\`${configuredRef}\`` : "（无）";
	const actualText =
		lastResponseModel && configuredRef && lastResponseModel !== configuredRef
			? `（实际响应：\`${lastResponseModel}\`）`
			: "";
	const sessionFile = stats.sessionFile ? `\`${basename(stats.sessionFile)}\`` : "（无）";
	const tokens = stats.tokens;
	return `**会话**

- 会话 ID：\`${stats.sessionId}\`
- 会话文件：${sessionFile}
- 模型：${modelText}${actualText}
- 思考档位（thinking）：\`${thinkingLevel}\`
- 消息：用户 \`${stats.userMessages}\` · 助手 \`${stats.assistantMessages}\` · 共 \`${stats.totalMessages}\`
- 工具调用：\`${stats.toolCalls}\` · 工具结果：\`${stats.toolResults}\`
- token 用量：共 \`${tokens.total}\`（输入 \`${tokens.input}\`，输出 \`${tokens.output}\`，缓存读 \`${tokens.cacheRead}\`，缓存写 \`${tokens.cacheWrite}\`）
- 花费：\`$${stats.cost.toFixed(4)}\``;
}

/**
 * The `/compact` confirmation: sizes and the summary's first line only — the summary itself is
 * the model's working notes and can run to pages.
 */
function buildCompactText(result: CompactionResult): string {
	const after = result.estimatedTokensAfter ?? estimateTokens(result.summary);
	const firstLine =
		result.summary
			.split("\n")
			.map((line) => line.replace(/^#+\s*/, "").trim())
			.find(Boolean) ?? "";
	const lines = [`已压缩当前会话上下文：压缩前 \`${result.tokensBefore}\` tokens，压缩后约 \`${after}\` tokens。`];
	if (firstLine) lines.push(`摘要开头：${truncate(firstLine, 120)}`);
	return lines.join("\n");
}

async function runCompact(
	ctx: ExtensionCommandContext,
	customInstructions: string | undefined,
): Promise<CompactionResult> {
	return await new Promise<CompactionResult>((resolve, reject) => {
		ctx.compact({
			customInstructions,
			onComplete: resolve,
			onError: reject,
		});
	});
}

type CommandMessageSender = {
	sendMessage: (
		message: Parameters<ExtensionAPI["sendMessage"]>[0],
		options?: Parameters<ExtensionAPI["sendMessage"]>[1],
	) => void | Promise<void>;
};

function sendCommandResult(sender: CommandMessageSender, text: string): void | Promise<void> {
	return sender.sendMessage({
		customType: COMMAND_RESULT_CUSTOM_TYPE,
		content: text,
		display: true,
	});
}

function buildThinkingText(current: ThinkingLevel, available: ThinkingLevel[]): string {
	return `**思考档位**

- 当前档位：\`${current}\`
- 可用档位：${available.map((level) => `\`${level}\``).join("、")}

用 \`/thinking <档位>\` 切换（加 \`--default\` 同步保存为全局默认），或 \`/thinking cycle\` 切到下一个可用档位。`;
}

export function createCommandExtension(options: PipiclawCommandExtensionOptions): ExtensionFactory {
	return (pi) => {
		pi.registerCommand("memory", {
			description: sessionCommandDescription("memory"),
			handler: async (args) => {
				sendCommandResult(pi, await options.runMemoryCommand(args));
			},
		});

		pi.registerCommand("session", {
			description: sessionCommandDescription("session"),
			handler: async () => {
				sendCommandResult(
					pi,
					buildSessionText(
						options.getSessionStats(),
						options.getCurrentModel(),
						options.getThinkingLevel(),
						options.getLastResponseModel?.(),
					),
				);
			},
		});

		pi.registerCommand("thinking", {
			description: sessionCommandDescription("thinking"),
			handler: async (args) => {
				const available = options.getAvailableThinkingLevels();
				const { target, saveAsDefault } = parseDefaultFlag(args);
				const normalized = target.toLowerCase();

				if (!normalized && !saveAsDefault) {
					sendCommandResult(pi, buildThinkingText(options.getThinkingLevel(), available));
					return;
				}

				if (!normalized && saveAsDefault) {
					const current = options.getThinkingLevel();
					options.setDefaultThinkingLevel?.(current);
					sendCommandResult(pi, `已将当前思考档位 \`${current}\` 设为全局默认（已写入 settings.json）。`);
					return;
				}

				if (normalized === "cycle") {
					const next = options.cycleThinkingLevel();
					if (!next) {
						sendCommandResult(pi, "当前模型不支持思考档位。用 `/model` 换一个支持推理的模型。");
						return;
					}
					if (saveAsDefault) {
						options.setDefaultThinkingLevel?.(next);
						sendCommandResult(pi, `思考档位已切换为 \`${next}\`，并设为全局默认（已写入 settings.json）。`);
					} else {
						sendCommandResult(
							pi,
							`思考档位已切换为 \`${next}\`（仅当前会话生效；加 \`--default\` 可设为全局默认）。`,
						);
					}
					return;
				}

				if (!available.includes(normalized as ThinkingLevel)) {
					sendCommandResult(
						pi,
						`当前模型不支持思考档位 \`${target}\`。可用档位：${available
							.map((level) => `\`${level}\``)
							.join("、")}。`,
					);
					return;
				}

				const level = normalized as ThinkingLevel;
				options.setThinkingLevel(level);
				if (saveAsDefault) {
					options.setDefaultThinkingLevel?.(level);
					sendCommandResult(pi, `思考档位已设置为 \`${level}\`，并设为全局默认（已写入 settings.json）。`);
				} else {
					sendCommandResult(
						pi,
						`思考档位已设置为 \`${level}\`（仅当前会话生效；加 \`--default\` 可设为全局默认）。`,
					);
				}
			},
		});

		pi.registerCommand("model", {
			description: sessionCommandDescription("model"),
			handler: async (args) => {
				const availableModels = await options.getAvailableModels();
				const currentModel = options.getCurrentModel();
				const currentIsAvailable = Boolean(
					currentModel &&
						availableModels.some((m) => m.provider === currentModel.provider && m.id === currentModel.id),
				);
				const { target, saveAsDefault } = parseDefaultFlag(args);

				if (!target && !saveAsDefault) {
					const current =
						currentModel && currentIsAvailable ? `\`${formatModelReference(currentModel)}\`` : "未配置";
					const available =
						availableModels.length > 0
							? formatModelList(availableModels, currentIsAvailable ? currentModel : undefined)
							: "- 暂无可用模型（尚未检测到模型凭据；请在终端执行 `pipiclaw auth login`、设置供应商环境变量，或配置 `models.json` 后发送 `/reload`）";
					const report = `**模型**

当前模型：${current}

用 \`/model <provider/modelId>\`、\`/model <modelId>\` 或唯一片段切换；加 \`--default\` 可同步保存为新会话默认模型。

可用模型：
${available}`;
					sendCommandResult(pi, capReply(report, { nextStepHint: "用 `/model <片段>` 按名称直接切换" }).text);
					return;
				}

				if (!target && saveAsDefault) {
					if (!currentModel || !currentIsAvailable) {
						sendCommandResult(
							pi,
							"当前尚未配置可用模型，无法保存默认设置。请先在终端执行 `pipiclaw auth login` 或配置 `models.json`。",
						);
						return;
					}
					options.setDefaultModel?.(currentModel);
					sendCommandResult(
						pi,
						`已将当前模型 \`${formatModelReference(currentModel)}\` 设为新会话默认模型（已写入 settings.json）。`,
					);
					return;
				}

				const match = findModelReferenceMatch(target, availableModels);
				const available =
					availableModels.length > 0
						? formatModelList(availableModels, currentIsAvailable ? currentModel : undefined, 10)
						: "- （无可用模型）";

				if (match.match) {
					await options.switchModel(match.match);
					const ref = formatModelReference(match.match);
					if (saveAsDefault) {
						options.setDefaultModel?.(match.match);
						sendCommandResult(pi, `已切换模型到 \`${ref}\`，并设为新会话默认模型（已写入 settings.json）。`);
					} else {
						sendCommandResult(pi, `已切换模型到 \`${ref}\`（仅当前会话生效；加 \`--default\` 可设为全局默认）。`);
					}
					return;
				}

				if (match.ambiguous) {
					sendCommandResult(
						pi,
						`未切换模型：\`${target}\` 匹配到多个模型。请提供更精确的 \`provider/modelId\`、\`modelId\` 或更长的片段。

可用模型：
${available}`,
					);
					return;
				}

				sendCommandResult(
					pi,
					`未找到模型 \`${target}\`。请使用精确的 \`provider/modelId\`、唯一的 \`modelId\`，或能唯一命中的片段字符串。

可用模型：
${available}`,
				);
			},
		});

		pi.registerCommand("new", {
			description: sessionCommandDescription("new"),
			handler: async (_args, ctx) => {
				let sentFromReplacement = false;
				const result = await ctx.newSession({
					withSession: async (nextCtx) => {
						sentFromReplacement = true;
						await options.refreshSessionResources();
						await sendCommandResult(nextCtx, formatNewSessionReply(nextCtx.sessionManager.getSessionId()));
					},
				});
				if (result.cancelled) {
					sendCommandResult(pi, "新会话已取消。");
				} else if (!sentFromReplacement) {
					await options.refreshSessionResources();
					sendCommandResult(pi, formatNewSessionReply(ctx.sessionManager.getSessionId()));
				}
			},
		});

		pi.registerCommand("reload", {
			description: sessionCommandDescription("reload"),
			handler: async (args) => {
				if (args.trim()) {
					sendCommandResult(pi, "参数无效。请发送 `/reload`，无需附加参数。");
					return;
				}
				const warnings = (await options.refreshSessionResources()) ?? [];
				if (warnings.length === 0) {
					sendCommandResult(pi, "已重新加载会话资源，下一条消息起生效。");
					return;
				}
				const report = [
					`**已重新加载会话资源（发现 ${warnings.length} 项配置告警）**`,
					"",
					...warnings.map((warning) => `- ⚠️ ${warning}`),
					"",
					"请按以上提示检查对应配置或文件后再次发送 `/reload`。",
				].join("\n");
				sendCommandResult(pi, capReply(report, { nextStepHint: "完整告警详情见 state/logs/runtime.jsonl" }).text);
			},
		});

		pi.registerCommand("compact", {
			description: sessionCommandDescription("compact"),
			handler: async (args, ctx) => {
				const customInstructions = args.trim() || undefined;
				const result = await runCompact(ctx, customInstructions);
				sendCommandResult(pi, buildCompactText(result));
			},
		});
	};
}
