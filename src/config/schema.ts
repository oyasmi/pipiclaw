/**
 * Single source of truth for `~/.pipiclaw/config.jsonc` using TypeBox.
 *
 * Drives:
 *   1. Runtime allowed-key trees and enum/type metadata across config loaders;
 *   2. Offline JSON Schema generation (`schemas/config.schema.json`) for VS Code / Cursor
 *      autocomplete, Chinese hover docs, and unknown-key highlighting;
 *   3. Drift detection in `npm run arch`.
 *
 * Keep runtime imports strictly external (`typebox` only; local references `import type` only)
 * so `scripts/generate-config-schema.mjs` can execute directly via Node's strip-types mode.
 */
import { type Static, type TObject, Type } from "typebox";
import type { AllowedKeyTree } from "../shared/config-diagnostic.js";
import type { AssertNoMissingKeys } from "../shared/exact-keys.js";

export const THINKING_LEVEL_VALUES = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export const LOG_LEVEL_VALUES = ["debug", "info", "warn", "error"] as const;
export const DELEGATION_NOTICE_VALUES = ["off", "settled", "live"] as const;
export const BUSY_MESSAGE_DEFAULT_VALUES = ["steer", "followup"] as const;
export const WEB_SEARCH_PROVIDER_VALUES = ["duckduckgo", "exa", "tavily", "parallel", "jina", "searxng"] as const;
export const PARALLEL_SEARCH_MODE_VALUES = ["fast", "advanced"] as const;

const NullableString = (description: string) =>
	Type.Union([Type.String({ description }), Type.Null()], { description });

export const ModelConfigSchema = Type.Object(
	{
		default: Type.Optional(
			NullableString(
				'默认模型引用（格式 "provider/model"，如 "anthropic/claude-sonnet-4-6"）；省略或 null 时自动从可用模型中选取主力模型。',
			),
		),
		thinking: Type.Optional(
			Type.Enum([...THINKING_LEVEL_VALUES], {
				description: "默认推理思考档位（超出当前模型支持范围时自动夹取到最近可用档位，默认 medium）。",
				default: "medium",
			}),
		),
		fallback: Type.Optional(
			NullableString(
				'备用回退模型引用（格式 "provider/model"）；主模型经重试仍失败时自动切备重跑并冷却主模型 5 分钟。',
			),
		),
		subagent: Type.Optional(
			NullableString(
				'未显式指定模型的内置子智能体默认模型（格式 "provider/model"）；省略或 null 时继承主会话模型。',
			),
		),
	},
	{
		description: "模型、推理档位与故障回退偏好。",
		additionalProperties: false,
	},
);

export const DingTalkChannelSchema = Type.Object(
	{
		enabled: Type.Boolean({
			description: "是否启用钉钉 Stream 长连接渠道。",
			default: false,
		}),
		clientId: Type.Optional(
			Type.String({
				description: `钉钉企业内部应用 Client ID（支持 "$ENV_VAR" 或 "\${ENV_VAR}" 环境变量插值）。`,
			}),
		),
		clientSecret: Type.Optional(
			Type.String({
				description: `钉钉企业内部应用 Client Secret（支持 "$ENV_VAR" 或 "\${ENV_VAR}" 环境变量插值）。`,
			}),
		),
		robotCode: Type.Optional(
			Type.String({
				description: '钉钉机器人编码（省略或留空时自动复用 clientId；支持 "$ENV_VAR" 插值）。',
			}),
		),
		cardTemplateId: Type.Optional(
			Type.String({
				description: '钉钉 AI Card 卡片模板 ID（留空时仅使用普通 Markdown 回复；支持 "$ENV_VAR" 插值）。',
				default: "",
			}),
		),
		cardTemplateKey: Type.Optional(
			Type.String({
				description: 'AI Card 模板中承载流式 Markdown 内容的变量名（默认 "content"）。',
				default: "content",
			}),
		),
		allowFrom: Type.Optional(
			Type.Array(Type.String(), {
				description:
					'允许交互的个人钉钉 staffId 白名单（不含 dingtalk:dm: 前缀；[] 不放行个人，["*"] 放行应用可见范围全员）。',
			}),
		),
		allowFromGroup: Type.Optional(
			Type.Array(Type.String(), {
				description:
					'允许交互的受信钉钉群原生 conversationId 列表（不含 dingtalk:group: 前缀；仅对群聊生效，[] 不额外放行群，["*"] 放行全部群）。',
			}),
		),
		busyMessageDefault: Type.Optional(
			Type.Enum([...BUSY_MESSAGE_DEFAULT_VALUES], {
				description: '频道忙碌时收到普通消息的默认处理策略："steer"（中途插话，默认）或 "followup"（排队下一轮）。',
				default: "steer",
			}),
		),
	},
	{
		description: "钉钉 Stream 长连接渠道配置。",
		additionalProperties: false,
	},
);

export const WebApiTlsSchema = Type.Object(
	{
		cert: Type.String({ description: "HTTPS TLS 证书文件绝对路径（留空字符串关闭 TLS）。" }),
		key: Type.String({ description: "HTTPS TLS 私钥文件绝对路径（留空字符串关闭 TLS）。" }),
	},
	{
		description: "可选 HTTPS TLS 证书与私钥绝对路径。",
		additionalProperties: false,
	},
);

export const WebApiChannelSchema = Type.Object(
	{
		enabled: Type.Boolean({
			description: "是否启用 OpenAI Responses 兼容 Web API 渠道。",
			default: true,
		}),
		socket: Type.Optional(
			Type.Boolean({
				description:
					"是否监听本机 Unix Socket（state/webapi/api.sock，权限 0600，供 pipiclaw tui 免密直连，默认 true）。",
				default: true,
			}),
		),
		tcp: Type.Optional(
			NullableString(
				'可选 TCP 监听地址（格式 "host:port"，如 "127.0.0.1:8787" 或 "[::1]:8787"；设为 null 关闭 TCP）。TCP 访问密钥通过 `pipiclaw webapi key add` 保存在 state/webapi/keys.json。',
			),
		),
		tls: Type.Optional(
			Type.Union([WebApiTlsSchema, Type.Null()], {
				description: "可选 HTTPS 证书配置；设为 null 使用明文 HTTP。",
			}),
		),
	},
	{
		description:
			"OpenAI Responses Web API 渠道配置（Bearer 访问密钥由 `pipiclaw webapi key` 单独管理于 state/webapi/keys.json）。",
		additionalProperties: false,
	},
);

export const WebChannelSchema = Type.Object(
	{
		enabled: Type.Boolean({
			description: "是否启用内置 Web Console 桌面工作台（复用 channels.webapi 的 TCP/TLS 监听地址，默认 false）。",
			default: false,
		}),
		autoTitle: Type.Optional(
			Type.Boolean({
				description: "首轮对话结束后是否调用无缓存 sidecar 模型自动生成简短会话标题（默认 false）。",
				default: false,
			}),
		),
	},
	{
		description: "Web Console 桌面工作台配置（开启时要求同时启用 channels.webapi 并配置 tcp 监听地址）。",
		additionalProperties: false,
	},
);

export const ChannelsConfigSchema = Type.Object(
	{
		dingtalk: Type.Optional(DingTalkChannelSchema),
		webapi: Type.Optional(WebApiChannelSchema),
		web: Type.Optional(WebChannelSchema),
	},
	{
		description: "渠道接入分段（至少开启一个渠道；关闭的分段不校验内部字段、不加载代码）。",
		additionalProperties: false,
	},
);

const WebSearchHeadersSchema = Type.Record(Type.String(), Type.String(), {
	description: `附加请求头（主要用于自建 SearXNG 反代鉴权；支持 "$ENV_VAR" / "\${ENV_VAR}" 插值）。`,
});

export const WebSearchBackendSchema = Type.Object(
	{
		provider: Type.Enum([...WEB_SEARCH_PROVIDER_VALUES], {
			description: "网页搜索供应商（duckduckgo 免 Key；parallel、exa 与 tavily 支持域名与日期筛选）。",
		}),
		apiKey: Type.Optional(
			Type.String({
				description: `搜索供应商 API Key（支持 "$ENV_VAR" / "\${ENV_VAR}" 插值；留空自动读取 PARALLEL_API_KEY / EXA_API_KEY / TAVILY_API_KEY / JINA_API_KEY）。`,
			}),
		),
		baseUrl: Type.Optional(
			Type.String({
				description: "自建 SearXNG 实例地址（http:// 或 https://，禁止包含内嵌用户名密码）。",
			}),
		),
		headers: Type.Optional(WebSearchHeadersSchema),
		mode: Type.Optional(
			Type.Enum([...PARALLEL_SEARCH_MODE_VALUES], {
				description: '搜索深度模式（适用于 "parallel"、"exa"、"tavily"：默认 "fast"，可选 "advanced" 深入搜索）。',
				default: "fast",
			}),
		),
	},
	{
		description: "单个搜索供应商后端配置。",
		additionalProperties: false,
	},
);

export const WebSearchConfigSchema = Type.Object(
	{
		provider: Type.Optional(
			Type.Enum([...WEB_SEARCH_PROVIDER_VALUES], {
				description:
					"主搜索供应商；省略时按环境变量优先级 PARALLEL_API_KEY > EXA_API_KEY > TAVILY_API_KEY > JINA_API_KEY > duckduckgo 自动选择。",
			}),
		),
		apiKey: Type.Optional(
			Type.String({
				description: `主供应商 API Key（支持 "$ENV_VAR" / "\${ENV_VAR}" 插值；留空回落对应环境变量）。`,
			}),
		),
		baseUrl: Type.Optional(
			Type.String({
				description: "自建 SearXNG 实例地址（http:// 或 https://，禁止包含内嵌账密）。",
			}),
		),
		headers: Type.Optional(WebSearchHeadersSchema),
		mode: Type.Optional(
			Type.Enum([...PARALLEL_SEARCH_MODE_VALUES], {
				description: '搜索深度模式（适用于 "parallel"、"exa"、"tavily"：默认 "fast"，可选 "advanced" 深入搜索）。',
				default: "fast",
			}),
		),
		fallback: Type.Optional(
			Type.Union([WebSearchBackendSchema, Type.Array(WebSearchBackendSchema, { maxItems: 3 }), Type.Null()], {
				description:
					"主源遇临时故障时的后备搜索供应商（单个对象，或最多 3 项的有序回退数组）；省略时自动升级主源默认附带 [duckduckgo]，免 Key 默认无备源，显式设为 null 可关闭回退。",
			}),
		),
	},
	{
		description: "网页搜索（web_search）配置。",
		additionalProperties: false,
	},
);

export const WebToolsConfigSchema = Type.Object(
	{
		enabled: Type.Optional(
			Type.Boolean({
				description: "是否启用联网工具（web_search、web_fetch 及内置 web-scout 角色；默认 true）。",
				default: true,
			}),
		),
		proxy: Type.Optional(
			NullableString(
				'网页工具专用代理 URL（支持 http://、https://、socks5://）或 "direct"（强制绕过所有环境变量代理直连）；null 时依次回落 PIPICLAW_PROXY、HTTP(S)_PROXY/ALL_PROXY、直连。',
			),
		),
		search: Type.Optional(WebSearchConfigSchema),
		fetch: Type.Optional(
			Type.Object(
				{
					enableJinaFallback: Type.Optional(
						Type.Boolean({
							description:
								"直连网页抓取失败或遇到挑战页/空壳 SPA 时，是否依次复用已配置的搜索提取接口（tavily / exa / parallel）或 Jina Reader 降级重试（默认 false；网络守卫拦截与二进制绝不降级）。",
							default: false,
						}),
					),
				},
				{
					description: "网页抓取（web_fetch）配置。",
					additionalProperties: false,
				},
			),
		),
	},
	{
		description: "联网工具配置。",
		additionalProperties: false,
	},
);

export const McpStdioServerSchema = Type.Object(
	{
		enabled: Type.Optional(
			Type.Boolean({
				description: "是否启用该 MCP 服务（默认 true）。",
				default: true,
			}),
		),
		transport: Type.Literal("stdio", {
			description: "本地子进程 stdio 传输模式。",
		}),
		command: Type.String({
			minLength: 1,
			description: '启动 MCP 服务端的可执行文件或命令（如 "npx"、"uvx" 或绝对路径）。',
		}),
		args: Type.Optional(
			Type.Array(Type.String(), {
				description: "传递给命令的参数列表。",
				default: [],
			}),
		),
		env: Type.Optional(
			Type.Record(Type.String(), Type.String(), {
				description: `附加环境变量（支持 "$ENV_VAR" / "\${ENV_VAR}" 插值；不要在此写明文密钥）。`,
			}),
		),
		cwd: Type.Optional(
			Type.String({
				description: "可选工作目录绝对路径（省略时继承服务进程目录）。",
			}),
		),
		description: Type.Optional(
			Type.String({
				description: "一行简短用途说明，展示在常驻 MCP 索引中帮助模型选择服务。",
			}),
		),
	},
	{
		description: "本地 stdio MCP 服务配置。",
		additionalProperties: false,
	},
);

export const McpHttpServerSchema = Type.Object(
	{
		enabled: Type.Optional(
			Type.Boolean({
				description: "是否启用该 MCP 服务（默认 true）。",
				default: true,
			}),
		),
		transport: Type.Literal("http", {
			description: "Streamable HTTP 远程/本地 MCP 传输模式。",
		}),
		url: Type.String({
			minLength: 1,
			description: "MCP 服务端 HTTP(S) 端点 URL。",
		}),
		headers: Type.Optional(
			Type.Record(Type.String(), Type.String(), {
				description: `附加请求头（支持 "$ENV_VAR" / "\${ENV_VAR}" 插值，如 Authorization）。`,
			}),
		),
		description: Type.Optional(
			Type.String({
				description: "一行简短用途说明，展示在常驻 MCP 索引中帮助模型选择服务。",
			}),
		),
	},
	{
		description: "Streamable HTTP MCP 服务配置。",
		additionalProperties: false,
	},
);

export const McpToolsConfigSchema = Type.Object(
	{
		enabled: Type.Optional(
			Type.Boolean({
				description: "MCP 外部工具总开关（默认 true；servers 为空时零开销且不注册工具）。",
				default: true,
			}),
		),
		servers: Type.Optional(
			Type.Record(Type.String(), Type.Union([McpStdioServerSchema, McpHttpServerSchema]), {
				description: "按服务名（^[a-z0-9][a-z0-9_-]{0,31}$）登记的 MCP 服务表；全守护进程懒连接共享。",
				default: {},
			}),
		),
	},
	{
		description: "轻量 MCP 外部工具客户端配置（按需发现，零 KV Cache 失效）。",
		additionalProperties: false,
	},
);

export const ToolsConfigSchema = Type.Object(
	{
		web: Type.Optional(WebToolsConfigSchema),
		tasks: Type.Optional(
			Type.Object(
				{
					enabled: Type.Optional(
						Type.Boolean({
							description:
								"后台长程任务总开关（同时控制 task_* 工具、后台任务车道、任务模板事件与回合任务摘要；默认 true）。",
							default: true,
						}),
					),
				},
				{
					description: "后台长程任务开关。",
					additionalProperties: false,
				},
			),
		),
		mcp: Type.Optional(McpToolsConfigSchema),
	},
	{
		description: "可选工具开关（文件/命令/记忆/技能/事件/委派均为恒开核心能力）。",
		additionalProperties: false,
	},
);

export const SecurityConfigSchema = Type.Object(
	{
		enabled: Type.Optional(
			Type.Boolean({
				description: "安全守卫总开关（默认 true；关闭后同时停用命令、路径与网络守卫，仅限隔离容器环境）。",
				default: true,
			}),
		),
		commandGuard: Type.Optional(
			Type.Object(
				{
					enabled: Type.Optional(
						Type.Boolean({
							description: "是否拦截 bash 与事件 preAction 中的破坏性命令、提权与混淆执行（默认 true）。",
							default: true,
						}),
					),
					additionalDenyPatterns: Type.Optional(
						Type.Array(Type.String(), {
							description: "追加拦截的不区分大小写正则表达式列表。",
							default: [],
						}),
					),
					allowPatterns: Type.Optional(
						Type.Array(Type.String(), {
							description: "放行特定 bash 命令子串（不影响路径守卫；请尽量写具体）。",
							default: [],
						}),
					),
				},
				{
					description: "Shell 命令守卫配置。",
					additionalProperties: false,
				},
			),
		),
		pathGuard: Type.Optional(
			Type.Object(
				{
					enabled: Type.Optional(
						Type.Boolean({
							description: "是否限制文件读写工具访问范围并保护敏感凭据与控制面文件（默认 true）。",
							default: true,
						}),
					),
					readAllow: Type.Optional(
						Type.Array(Type.String(), { description: "额外允许读取的路径前缀（支持 ~/）。", default: [] }),
					),
					readDeny: Type.Optional(
						Type.Array(Type.String(), { description: "额外禁止读取的路径前缀（支持 ~/）。", default: [] }),
					),
					writeAllow: Type.Optional(
						Type.Array(Type.String(), { description: "额外允许写入的路径前缀（支持 ~/）。", default: [] }),
					),
					writeDeny: Type.Optional(
						Type.Array(Type.String(), { description: "额外禁止写入的路径前缀（支持 ~/）。", default: [] }),
					),
				},
				{
					description: "文件路径守卫配置。",
					additionalProperties: false,
				},
			),
		),
		networkGuard: Type.Optional(
			Type.Object(
				{
					enabled: Type.Optional(
						Type.Boolean({
							description:
								"是否拦截网页工具访问 localhost、云元数据（169.254.169.254）与私网 IP（默认 false；经显式代理发请求时自动跳过本机 DNS 以兼容 fake-IP）。",
							default: false,
						}),
					),
					allowedHosts: Type.Optional(
						Type.Array(Type.String(), { description: "网络守卫开启时精确放行的主机名列表。", default: [] }),
					),
					allowedCidrs: Type.Optional(
						Type.Array(Type.String(), {
							description: '网络守卫开启时放行的内网 CIDR 网段（如 "10.0.0.0/8"）。',
							default: [],
						}),
					),
				},
				{
					description: "出站 SSRF 网络守卫配置。",
					additionalProperties: false,
				},
			),
		),
		audit: Type.Optional(
			Type.Object(
				{
					logBlocked: Type.Optional(
						Type.Boolean({
							description:
								"是否将被拦截事件记录到 state/logs/security.jsonl（默认 true；外部委派派发与 Web API 请求审计始终写入）。",
							default: true,
						}),
					),
				},
				{
					description: "安全审计日志配置。",
					additionalProperties: false,
				},
			),
		),
	},
	{
		description: "内置工具安全守卫策略（外部 Coding Agent 进程不经过此守卫）。",
		additionalProperties: false,
	},
);

export const DelegationConfigSchema = Type.Object(
	{
		notices: Type.Optional(
			Type.Enum([...DELEGATION_NOTICE_VALUES], {
				description:
					'委派与后台作业旁路进度播报量："settled"（默认：完成回执与卡顿告警）|"live"（额外推送稀疏过程提示）|"off"（全静音）。',
				default: "settled",
			}),
		),
	},
	{
		description: "智能体委派与后台作业通知偏好。",
		additionalProperties: false,
	},
);

export const MemoryMaintenanceConfigSchema = Type.Object(
	{
		enabled: Type.Optional(
			Type.Boolean({
				description: "是否开启频道空闲时的定时记忆反思（默认 true；关闭不影响压缩、/new 边界反思与显式记忆保存）。",
				default: true,
			}),
		),
	},
	{
		description: "后台记忆维护开关。",
		additionalProperties: false,
	},
);

export const LoggingConfigSchema = Type.Object(
	{
		level: Type.Optional(
			Type.Enum([...LOG_LEVEL_VALUES], {
				description: "日志级别（默认 info；低于环境变量 PIPICLAW_LOG_LEVEL）。",
				default: "info",
			}),
		),
		file: Type.Optional(
			Type.Object(
				{
					enabled: Type.Optional(
						Type.Boolean({
							description:
								"是否将结构化日志落盘到 state/logs/runtime.jsonl（默认 true；低于 PIPICLAW_LOG_FILE）。",
							default: true,
						}),
					),
				},
				{
					description: "文件日志落盘配置。",
					additionalProperties: false,
				},
			),
		),
	},
	{
		description: "日志输出偏好（修改后需重启服务生效）。",
		additionalProperties: false,
	},
);

export const PipiclawConfigSchema = Type.Object(
	{
		$schema: Type.Optional(
			Type.String({
				description: 'JSON Schema 路径或 URL（默认指向 "./state/config.schema.json" 实现编辑器离线自动补全）。',
			}),
		),
		model: Type.Optional(ModelConfigSchema),
		channels: Type.Optional(ChannelsConfigSchema),
		tools: Type.Optional(ToolsConfigSchema),
		security: Type.Optional(SecurityConfigSchema),
		delegation: Type.Optional(DelegationConfigSchema),
		memoryMaintenance: Type.Optional(MemoryMaintenanceConfigSchema),
		logging: Type.Optional(LoggingConfigSchema),
	},
	{
		title: "Pipiclaw Configuration",
		description: "Pipiclaw 统一配置文件（~/.pipiclaw/config.jsonc），支持 // 与 /* */ 注释及尾随逗号。",
		additionalProperties: false,
	},
);

export type PipiclawConfigFile = Static<typeof PipiclawConfigSchema>;

export const CONFIG_TOP_LEVEL_KEYS = [
	"$schema",
	"model",
	"channels",
	"tools",
	"security",
	"delegation",
	"memoryMaintenance",
	"logging",
] as const satisfies readonly (keyof PipiclawConfigFile)[];
const _configTopLevelKeysComplete: AssertNoMissingKeys<PipiclawConfigFile, typeof CONFIG_TOP_LEVEL_KEYS> = true;
void _configTopLevelKeysComplete;

/** Convert a TypeBox object schema into an `AllowedKeyTree` for unknown-key diagnostics. */
export function schemaAllowedKeyTree(schema: TObject): AllowedKeyTree {
	const tree: Record<string, true | AllowedKeyTree> = {};
	const props = schema.properties as Record<string, unknown>;
	for (const [key, rawChild] of Object.entries(props)) {
		const child = unwrapObjectSchema(rawChild);
		tree[key] = child ? schemaAllowedKeyTree(child) : true;
	}
	return tree;
}

function unwrapObjectSchema(candidate: unknown): TObject | undefined {
	if (!candidate || typeof candidate !== "object") return undefined;
	const record = candidate as Record<string, unknown>;
	if (record.type === "object" && record.properties && typeof record.properties === "object") {
		return candidate as TObject;
	}
	if (Array.isArray(record.anyOf)) {
		const obj = record.anyOf.find(
			(branch) =>
				branch &&
				typeof branch === "object" &&
				(branch as Record<string, unknown>).type === "object" &&
				typeof (branch as Record<string, unknown>).properties === "object",
		);
		if (obj) return obj as TObject;
	}
	return undefined;
}

/** Build the standalone Draft-07 JSON Schema document serialized to `schemas/config.schema.json`. */
export function buildConfigJsonSchema(): Record<string, unknown> {
	return {
		$schema: "http://json-schema.org/draft-07/schema#",
		...PipiclawConfigSchema,
	};
}
