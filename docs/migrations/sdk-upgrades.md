# SDK 与模型供应商升级说明

> **适合谁**：升级现有 Pipiclaw 部署，且使用了自定义网关或内置模型、供应商认证的维护者。新安装用户通常无需关注。

---

## Pi SDK 1.12.0 升级注意事项

五个直接 `@earendil-works/pi-*` 依赖（`pi-agent-core`、`pi-ai`、`pi-coding-agent`、`pi-mcp`、`pi-tui`）统一锁定 `1.12.0`（覆盖上游 `1.11.0` 与 `1.12.0`），无会话、`auth.json` 或 `models.json` 破坏性变更，无需迁移数据：

- **新增旗舰与常用模型**：
  - Anthropic 及兼容网关（Bedrock、GitHub Copilot、OpenRouter、Vercel AI Gateway、Cloudflare AI Gateway、Radius）：新增 `claude-opus-5-6`、`claude-sonnet-5-6`。
  - Google / Google AI Ultra：新增 `gemini-helium`（成为 `google-ai-ultra` 默认模型；Hydrogen/Neon/Carbon 展示名去掉 `4`，模型 ID 不变）。
  - 其他：`deepseek-v4.1-flash-1214`、`kimi-k3.2-flash`、`mistral-5-flash`/`mistral-5-nano` 等。
- **核对下架的内置模型**：请检查 `config.jsonc`（`model.default`、`model.fallback`、`model.subagent`）、`models.json` 与 `workspace/sub-agents/*.md` 是否引用了以下已移除的模型：
  - `openai` / `azure`：`gpt-5`、`gpt-5-mini`、`gpt-5-nano`、`gpt-5-pro`、`o3`、`o3-pro`。
  - `amazon-bedrock`：无前缀旧 ID（如 `anthropic.claude-sonnet-4-5-20250929-v1:0`、`anthropic.claude-opus-4-5-20251101-v1:0`、`anthropic.claude-haiku-4-5-20251001-v1:0`、`anthropic.claude-opus-4-1-20250805-v1:0`、`anthropic.claude-fable-5-1`、`anthropic.claude-fable-5-2` 等）。
  - `cloudflare-ai-gateway`：`claude-sonnet-4-5`、`gpt-4.1-nano`、`gpt-5*`、`o3*`、`o4-mini`。
  - `zai`：`glm-4.7`、`glm-5-turbo`、`glm-5.2`、`glm-5.2-highspeed`、`glm-5.3-highspeed`。
  - `together`：`Qwen/Qwen3.6-Plus` 至 `Qwen/Qwen4-Max`。
  - `openrouter` / `vercel-ai-gateway`：`~google/gemini-hydrogen-latest`、`z-ai/glm-4.5*`、`z-ai/glm-5-turbo`、`moonshotai/kimi-k2*` 等旧版/免费条目。
- **Claude 5.6 严格工具容错与重试**：`strict: "prefer"` 工具遇到非标准 JSON Schema 关键字（如 OpenAPI `nullable`）或 `schema_enforcement_failed` stopReason 时，SDK 自动将当前会话的偏好严格工具降级为非 strict 并重试，避免整轮请求直接失败。
- **Gemini 无版本号 ID 兼容与计费修复**：`google-generative-ai` 与 `google-vertex` 新增 `compat.thinkingConfig`（`"level"` | `"budget"`）与 `compat.requiresToolCallId` 并由内置目录显式设置；修复 `gemini-helium`、`gemini-pro-latest`、`gemini-flash-latest`、`gemini-flash-lite-latest` 的思考参数、工具调用 ID、定价及无效 `minimal` 档位问题。自定义无版本号 Gemini 3+ 模型可在 `models.json` 显式设置这三个 compat 字段。
- **`models.json` 非聊天模型语法**：上游支持 `"type": "classifier" | "image"` 及 `classifierModelOverrides` / `imageModelOverrides`。Pipiclaw Web Console 表单会自动识别并拒绝简化编辑此类条目，提示直接在 `models.json` 中维护以防误覆盖。
- **TUI 与认证改进**：`pipiclaw tui` 自动受益于 `pi-tui@1.12.0` 的自适应帧节流（16–100ms）、4,096 槽位非 ASCII 宽度缓存、增量 `Editor` 布局（1,000 行光标移动/输入显著提速）、1,000 步 Undo 内存上限与死链纯文本降级。Radius 凭据与缓存目录绑定签发网关 origin；Google AI Ultra 过期/登录错误文案不再提示 `/login`；`pi-coding-agent` 直接锁定 `minimatch@11.0.13` 与 `semver@7.8.6`（修复 `GHSA-rfgr-cjwv-66j6`）。

上游详情见 [Pi 1.11.0](https://github.com/earendil-works/pi/releases/tag/v1.11.0)、[Pi 1.12.0](https://github.com/earendil-works/pi/releases/tag/v1.12.0) 与[升级评估](../../dev-docs/reviews/pi-sdk-integration.md)。

---

## Pi SDK 1.10.0 升级注意事项

四个直接 `@earendil-works/pi-*` 依赖统一锁定 `1.10.0`，无破坏性影响，无需迁移历史会话文件：

- **新增 `gpt-6.3-astra` 模型**：`openai` 与 `openai-codex` 内置目录新增 `gpt-6.3-astra`（不支持思考档位 `off`）。
- **Qwen Token Plan 思考档位修复**：修复 `qwen-token-plan*` 供应商下带思考开关的模型（`qwen3.8`、`DeepSeek V4`、`Kimi K3.1`）无法关闭思考（`/thinking off`）的问题，并为 `qwen3.6`/`qwen3.7` 增加 `thinking_budget` 上限控制。
- **TUI 长会话与中文渲染加速**：`pipiclaw tui` 自动受益于 `pi-tui@1.10.0` 的 regular mode 视口上方未变更行复用（显著降低长对话帧耗时与内存占用）与 CJK/非 ASCII 换行截断快路径。
- **模型切换 `<model>` 提示词原生修复**：`AgentSession` 在 `before_agent_start` 前自动刷新当前模型标识，Pipiclaw 已移除 1.9.1 时的手动同步绕过代码。

上游详情见 [Pi 1.10.0](https://github.com/earendil-works/pi/releases/tag/v1.10.0) 与[升级评估](../../dev-docs/reviews/pi-sdk-integration.md)。

---

## Pi SDK 1.9.1 升级注意事项

四个直接 `@earendil-works/pi-*` 依赖统一锁定 `1.9.1`（覆盖上游 `1.9.0` 与 `1.9.1`），无需迁移历史会话文件：

- **Radius 默认模型变更**：上游退役虚拟模型 `radius/balanced`，Radius 默认模型改为 `radius/deepseek-v4.1-flash`。若曾在 `settings.json` 或 `workspace/sub-agents/*.md` 中引用 `radius/balanced`，请改为具体模型 ID。
- **系统提示词自动包含当前模型标识（`<model>`）**：Pi `1.9.1` 在系统提示词的 `<cwd>` 之前新增 `<model>` 分段（解决 Qwen4 等推理模型未见自身身份时跳过思考的问题）。Pipiclaw 已在 `before_agent_start` 同步当前 `ctx.model`，保证 `/model` 切换及备用模型自动降级时模型身份准确更新。
- **Google AI Ultra 订阅登录（需自有 OAuth 客户端）**：上游新增 `google-ai-ultra` 供应商（`google-interactions` 协议），但 Google 要求每个应用单独审核桌面端 OAuth 客户端。Pipiclaw 默认在 `pipiclaw auth` 中隐藏并拒绝使用 Pi 内置客户端；如需启用，请向 Google 申请自有 Desktop App OAuth 客户端并配置环境变量 `PIPICLAW_GOOGLE_AI_ULTRA_CLIENT_ID` 与 `PIPICLAW_GOOGLE_AI_ULTRA_CLIENT_SECRET`。
- **模型排序与标注（`rank` / `label`）**：`/model`、登录默认模型选择与初始模型解析现支持按模型 `rank` 优先排序、展示 `label` 标签，并在多条子串命中存在唯一最低 `rank` 时自动消歧（如优先选中主力模型而非 draft/缓存副本）。
- **TUI 性能改善**：`pipiclaw tui` 自动受益于 `pi-tui@1.9.1` 的流式 Markdown 增量内联词法分析与中文 CJK / 框线字符 `visibleWidth` 快速路径。

上游详情见 [Pi 1.9.0](https://github.com/earendil-works/pi/releases/tag/v1.9.0)、[Pi 1.9.1](https://github.com/earendil-works/pi/releases/tag/v1.9.1) 与[升级评估](../../dev-docs/reviews/pi-sdk-integration.md)。

---

## Pi SDK 1.8.0 升级注意事项

四个直接 `@earendil-works/pi-*` 依赖统一锁定 `1.8.0`（覆盖上游 `1.6.0`、`1.6.1`、`1.7.0`、`1.8.0`），无需迁移历史会话文件：

- **核对下架与默认变更的内置模型**：检查 `settings.json`（`defaultModel`、`fallbackModel`、`subagentModel`）、`models.json` 与 `workspace/sub-agents/*.md`。上游移除或替换了多批已下线模型：
  - OpenAI / Azure / Codex：移除 `gpt-5-chat-latest`；新增 `gpt-6.2-sol` 与 `gpt-6.2-astra` 并成为默认模型（二者不支持 thinking `off`）。
  - Anthropic：Pipiclaw 兜底默认模型已从 `claude-sonnet-4-5` 切换为 `claude-sonnet-4-6`。
  - Mistral：移除 `devstral-medium-latest`、`pixtral-12b` 与 `mistral-medium-3.5`，默认改为 `mistral-medium-latest`。
  - Qwen Token Plan：Team 移除 `deepseek-v3.2`、`deepseek-v4-flash`；Individual 用 `qwen4-max` 替代 `qwen4-max-preview`；网关默认迁至 `token-plan.maas.qwencloudapi.com` / `token-plan.maas.qianwenaiapi.com`（旧 `aliyuncs.com` 仍可用）。
  - 其他：`ant-ling` 移除 `Ring-2.6-1T`（改由 models.dev 加载 `Ling-3.x`）；`opencode` 默认从 `kimi-k2.7-code` 改为 `kimi-k3.1-pro`；`cloudflare-workers-ai` / `cloudflare-ai-gateway` 默认改为 `@cf/zai-org/glm-5.3`；Groq 跳过已废弃模型（`llama-3.1-8b-instant`、`llama-3.3-70b-versatile`、`qwen/qwen3.6-27b`）。
- **`openai-completions` 系统消息角色变更**：除 `api.openai.com` 外，所有 OpenAI-compatible 推理模型（含 Azure、OpenRouter 与自建网关）默认改为以 `system` 角色而非 `developer` 发送系统提示与中段系统消息。若自建网关要求 `developer` 角色，在 `models.json` 中为对应模型设置 `compat.supportsDeveloperRole: true`。
- **Anthropic Message Threads 范围扩大**：从 `1.6.0` 起，凡 `baseUrl` 指向 `api.anthropic.com` 的 provider（不仅限内置 `anthropic`）在存在 `sessionId` 且未禁用缓存时均默认启用 `message-threads-2026-08-12`，仅发送增量消息并在历史变化或服务端无法续接时自动回退全量请求。若反代或中转网关不透传 `thread` 字段，请在 `models.json` 中为该模型设置 `compat.supportsMessageThreads: false`。
- **工具严格模式与兼容开关**：Mistral 与 Groq 默认改为发送非 strict 工具定义（Mistral 可通过 `compat.supportsStrictMode: true` 显式开启）；带自定义前缀 ID 的 Gemini 3+ 模型支持设置 `compat.supportsStrictMode: true`；Amazon Bedrock 新增 `compat.supportsReasoningReplay: false` 供不支持历史推理回放的模型使用。
- **OpenRouter 图片 API 改名**：若在自定义 `models.json` 中使用过 `"api": "openrouter-images"` 表示 chat-completions 图片模型，需改为 `"openrouter-chat-images"`（`"openrouter-images"` 现专指 `POST /images` 端点）。
- **已存储但解析失败的 `!command` 凭据**：`pipiclaw auth status` 现在会明确将解析失败的本地存储凭据标为 `stored (key did not resolve)`，不再误显为已配置。

上游详情见 [Pi 1.6.0](https://github.com/earendil-works/pi/releases/tag/v1.6.0)、[Pi 1.6.1](https://github.com/earendil-works/pi/releases/tag/v1.6.1)、[Pi 1.7.0](https://github.com/earendil-works/pi/releases/tag/v1.7.0)、[Pi 1.8.0](https://github.com/earendil-works/pi/releases/tag/v1.8.0) 与[升级评估](../../dev-docs/reviews/pi-sdk-integration.md)。

---

## Pi SDK 1.5.2 升级注意事项

四个直接 `@earendil-works/pi-*` 依赖统一锁定 `1.5.2`，无需迁移历史会话文件：

- **旧网关的空工具列表**：OpenAI Chat Completions 请求没有当前工具、但历史中含工具调用时，新版默认省略 `tools` 字段。若旧版 LiteLLM 等网关要求 `tools: []`，在 `models.json` 中为对应模型设置 `compat.requiresToolsWithToolHistory: true`。有当前工具的正常回合不受这个变化影响。
- **核对内置模型引用**：检查默认、备用、内部代理及角色配置。目录移除了部分旧模型，例如 `openrouter/inception/mercury-2`、`openrouter/inception/mercury-3`、`openrouter/minimax/minimax-m2` 和部分 Fireworks 条目。外部 Coding CLI 的模型名仍由对应 CLI 决定。
- **极长输出的预算**：共享 SDK 算法为输入计数误差预留更多空间，部分长上下文请求的单次输出上限会降低；影响范围不限 OpenRouter。经常生成极长代码时，用实际模型定向验证。
- **完整认证**：聊天、内部代理、记忆和摘要现已统一通过 SDK 解析请求认证，`models.json` 配置的额外请求头会实际传到网关。关闭时等待已开始的 OAuth 凭据写入；超时则记录错误并保留进程锁，直到进程退出。无需改写认证文件。实现与验证见[接入验收](../../dev-docs/reviews/pi-sdk-integration.md#完整认证与关闭)。
- **消息线程与缓存保温**：后续已接入会话身份，具体端点的消息线程行为仍待验证。空闲缓存保温需要单独接入。

上游详情见 [Pi 1.5.1 Release](https://github.com/earendil-works/pi/releases/tag/v1.5.1)、[Pi 1.5.2 Release](https://github.com/earendil-works/pi/releases/tag/v1.5.2) 与[升级评估](../../dev-docs/reviews/pi-sdk-integration.md#升级时查整条请求链)。

---

## Pi SDK 1.5.0 升级注意事项

四个直接 `@earendil-works/pi-*` 依赖统一锁定 `1.5.0`（无需改写历史会话文件）：

- **核对旧模型引用**：检查 `settings.json`（`defaultModel`、`fallbackModel`、`subagentModel`）及 `workspace/sub-agents/*.md` 中的内置模型引用。上游目录移除了部分旧、免费和 batch 模型（如 `openrouter/openai/o3-mini`、`openrouter/nvidia/nemotron-3-super-120b-a12b:free`），并将部分 realtime / image 模型移出聊天目录。外部 Coding CLI 的模型名由对应 CLI 自行决定。
- **OpenRouter Claude 别名协议变更**：OpenRouter 的 `~anthropic/claude-*-latest` 别名改走 Anthropic Messages 协议以保留工具调用间的 thinking。若你在 `models.json` 中覆盖了 `baseUrl` 或 `api`，请确认代理网关支持对应协议与路由。
- **OpenRouter 计费展示**：OpenRouter 返回完整计费信息时，总费用采用供应商实报金额；输入/输出/缓存分项仍可能来自目录估算，分项之和不一定严格等于合计。

上游详情见 [Pi 1.5.0 Release](https://github.com/earendil-works/pi/releases/tag/v1.5.0) 与[升级评估](../../dev-docs/reviews/pi-sdk-integration.md#升级时查整条请求链)。

---

## Pi SDK 1.4.0 升级注意事项

- **`kimi-coding` 协议变更**：内置 `kimi-coding` 从 Anthropic Messages 改为 OpenAI Chat Completions，默认地址为 `https://api.kimi.com/coding/v1`。若在 `models.json` 中覆盖了 `baseUrl`，请核对 `/v1` 路径后缀及代理支持的协议。
- **下架模型清理**：上游移除了 `openai-codex/gpt-5.5`、`openai-codex/gpt-5.3-codex-spark`、`github-copilot/gpt-5.4` 等旧模型，请改用供应商当前支持的模型 ID。
- **请求头 `User-Agent`**：默认 `User-Agent` 改为 `pi/<version> (…)`；按客户端身份做白名单过滤的自建网关请同步调整规则。

上游详情见 [Pi 1.3.0](https://github.com/earendil-works/pi/releases/tag/v1.3.0) 与 [Pi 1.4.0](https://github.com/earendil-works/pi/releases/tag/v1.4.0)。

---

## Pi SDK 1.2.0：Azure 字段迁移与 OpenAI OAuth 安装身份

### 1. OpenAI ChatGPT OAuth 安装身份（`state/auth/identity.json`）

执行 `pipiclaw auth login openai --oauth` 时，首次会在 `${PIPICLAW_HOME}/state/auth/identity.json` 创建安装身份文件（`{"version":1,"installationId":"UUID v4"}`，目录权限 `0700`，文件权限 `0600`），凭据本身仍写入 `auth.json`：

- 普通启动、API Key 登录与其他 OAuth 供应商不会创建此文件；`auth logout` 也不会删除它。
- **备份与搬迁同一实例时请一并保留该文件**；独立新实例应各自生成独立身份，切勿将生产环境的 `auth.json` + `identity.json` 直接复制到并行测试实例共用。

### 2. 旧内置 Azure 供应商改名（`azure-openai-responses` → `azure`）

无 Azure 配置的部署无需任何操作。仅使用过旧内置 `azure-openai-responses` provider 身份的部署，请在停机备份后按以下位置将 provider ID 改为 `azure`（API 协议标识 `"api": "azure-openai-responses"` 与 `AZURE_OPENAI_*` 环境变量名**保持不变**）：

| 位置 | 调整方式 |
|---|---|
| `auth.json` 顶层键 | 将原内置凭据键名改为 `azure`（若已有自定义 `azure` 键请先人工核对，切勿盲目覆盖） |
| `models.json` 中 `providers` 键 | 确认属于覆盖原内置 provider 时改为 `azure` |
| `settings.json` | `defaultProvider` 改为 `azure`；`fallbackModel`、`subagentModel` 中 `provider/model` 前缀改为 `azure/` |
| `workspace/sub-agents/*.md` | 内置角色的 `model` 前缀改为 `azure/` |
