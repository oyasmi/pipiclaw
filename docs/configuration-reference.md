# 配置字段参考（Configuration Reference）

> **适合谁**：需要精确查阅某个配置文件字段名、类型、默认值、校验规则、环境变量优先级或磁盘目录布局的开发者与运维人员。
> **怎么用**：本页是按文件组织的**完整字段字典**，无需从头通读——直接从目录跳到你要查的文件即可。按任务优先级组织的配置流程与最简模板请看 [配置指南与速查](./configuration.md)。

---

## 目录

1. [目录结构与环境变量](#1-目录结构与环境变量)
2. [`channel.json`：渠道开关、Web API 与钉钉参数](#2-channeljson渠道开关web-api-与钉钉参数)
3. [`auth.json`：模型供应商凭据](#3-authjson模型供应商凭据)
4. [`models.json`：自定义模型与网关定义](#4-modelsjson自定义模型与网关定义)
5. [`settings.json`：运行时产品设置](#5-settingsjson运行时产品设置)
6. [`tools.json`：内建工具与任务开关](#6-toolsjson内建工具与任务开关)
7. [`security.json`：安全守卫策略](#7-securityjson安全守卫策略)
8. [工作区与状态目录文件说明](#8-工作区与状态目录文件说明)

---

## 1. 目录结构与环境变量

默认应用根目录为 `~/.pipiclaw/`，可通过环境变量 `PIPICLAW_HOME` 覆盖。Pipiclaw 只读取应用根目录下的全局配置，**不使用**项目目录内的 `.pi/settings.json` 覆盖。所有六个应用级 JSON 配置文件（`channel.json`、`auth.json`、`models.json`、`settings.json`、`tools.json`、`security.json`）在首次创建及每次启动时均自动收紧权限为 `0600`。

### 环境变量全表

#### 目录、日志与调试

| 变量名 | 作用与优先级 |
|---|---|
| `PIPICLAW_HOME` | 覆盖默认的 `~/.pipiclaw/` 应用根目录（配置、`workspace/` 与 `state/` 均随之移动；自定义目录时终端不输出 OSC 7577 恢复令牌） |
| `PIPICLAW_LOG_LEVEL` | 覆盖日志级别（`debug` \| `info` \| `warn` \| `error`，不区分大小写），进程启动时读取，优先于 `settings.json` |
| `PIPICLAW_LOG_FILE` | `0`/`false` 关闭文件日志，`1`/`true` 开启文件日志，进程启动时读取，优先于 `settings.json` |
| `PIPICLAW_DEBUG` | 设为 `"1"` 时，在**聊天回合**（不含后台任务步骤）结束后向当前频道的会话区（`conversations/<kind>-<n>/last_prompt.json`，权限 `0600`）写出完整组装提示词与消息快照 |
| `NO_COLOR` | 非空时关闭 `pipiclaw tui` 的 ANSI 彩色输出 |

#### 网络代理

| 变量名 | 作用与优先级 |
|---|---|
| `PIPICLAW_PROXY` | 仅代理大模型 API、OAuth 刷新与模型目录请求（全局 `undici` dispatcher），**仅支持 `http://` / `https://`**（不支持 `socks5://`），优先于 `HTTP_PROXY`/`HTTPS_PROXY`，不影响钉钉与网页工具。例外：OpenAI Codex WebSocket 仅识别 `HTTPS_PROXY`/`HTTP_PROXY`；Amazon Bedrock 与 Google Vertex ADC 走各自 SDK 客户端 |
| `PIPICLAW_NO_PROXY` | `PIPICLAW_PROXY` 的直连白名单（逗号分隔域名、IP、`host:port` 或 CIDR）；未设置时回落到标准 `NO_PROXY`/`no_proxy` |
| `HTTP_PROXY` / `HTTPS_PROXY` / `NO_PROXY` / `ALL_PROXY` | 标准网络代理变量（大小写均识别）。钉钉 HTTP 与网页工具识别全部四个变量（网页工具的 `tools.web.proxy` 优先）；大模型底层 `undici` 仅在未设 `PIPICLAW_PROXY` 时识别 `HTTP_PROXY`/`HTTPS_PROXY`（不识别 `ALL_PROXY`）；钉钉 Stream WebSocket 始终直连 |

#### 模型与工具凭据

| 变量名 | 作用与优先级 |
|---|---|
| `ANTHROPIC_API_KEY` / `OPENAI_API_KEY` / `GEMINI_API_KEY` / `DEEPSEEK_API_KEY` / `OPENROUTER_API_KEY` 等 | 对应内置模型供应商的环境变量凭据（低于 `auth.json` 与 `models.json` 中的显式配置；常用对照见 [§3](#3-authjson模型供应商凭据)） |
| `PIPICLAW_GOOGLE_AI_ULTRA_CLIENT_ID` / `PIPICLAW_GOOGLE_AI_ULTRA_CLIENT_SECRET` | 自定义 Google Desktop App OAuth 客户端凭据（可选）；两者同时非空时才在 `pipiclaw auth` 中启用并注册 `google-ai-ultra` 供应商 |
| `PARALLEL_API_KEY` / `TAVILY_API_KEY` / `JINA_API_KEY` | 对应网页搜索供应商的环境变量凭据，适用于主源或后备源（低于 `tools.json` 中的显式 `apiKey`；`JINA_API_KEY` 亦可用于 `fetch.enableJinaFallback`） |

> **外部委派子进程的环境变量过滤**：派发外部 Coding Agent 进程时，Pipiclaw 会自动从继承环境中移除已知模型供应商 API Key、Claude Code 路由覆盖变量以及 `DINGTALK_*` 前缀变量，并在确实移除了变量时输出提示；如某外部角色需要这些变量，请在 `workspace/sub-agents/<角色>.md` 的 `env:` 中显式配置。

---

## 2. `channel.json`：渠道开关、Web API 与钉钉参数

顶层仅允许 `dingtalk` 与 `webapi` 两个对象分段（以及可选的 `$schema`），未知顶层键或已启用分段内的未知字段会在启动时直接报错拒绝。**至少需将一个分段的 `enabled` 设为 `true`**；关闭的分段不校验其余字段、不加载模块、不监听端口。

除 `webapi.keys` 在线热加载外，修改 `channel.json` 其余字段均需重启常驻服务生效。

### 2.1 `webapi` 段

| 字段 | 类型 | 初始模板值 | 解析缺省值 | 生效时机 | 说明 |
|---|---|---|---|---|---|
| `enabled` | `boolean` | `true` | `false`（段缺失时） | 重启服务 | 是否启用 Web API 渠道 |
| `socket` | `boolean` | `true` | `true` | 重启服务 | 是否监听本机 Unix Socket（`state/webapi/api.sock`，权限 `0600`，目录 `0700`）。本机同账号进程（如 `pipiclaw tui`）访问无需 Key |
| `tcp` | `string \| null` | `null` | 不监听 | 重启服务 | TCP 监听地址 `host:port`（如 `"127.0.0.1:8787"`，IPv6 加方括号如 `"[::1]:8787"`）；设为 `null` 或 `""` 关闭 TCP 监听。TCP 请求强制校验 Bearer Key |
| `tls` | `{ cert, key } \| null` | 省略 | 无（明文 HTTP） | 重启服务 | 可选 HTTPS 证书与私钥**绝对路径**（`{ "cert": "/abs/cert.pem", "key": "/abs/key.pem" }`）；设为 `null` 或 `{ "cert": "", "key": "" }` 不启用 TLS。非回环地址未配 TLS 时每次启动会输出明文传输警告 |
| `keys` | `Array<{ name, sha256, desks }>` | `[]` | `[]` | **在线热生效** | TCP 访问密钥列表：`name` 匹配 `^[a-z0-9][a-z0-9-]{0,31}$`（不可为保留名 `local` 且不可重复），`sha256` 为 64 位小写十六进制哈希，`desks` 为至少含一项的合法工位名数组（第 1 项为该密钥新建会话的默认工位）。通过 `pipiclaw webapi key add\|list\|remove` 管理 |

`socket: false` 且未配置有效 `tcp` 时拒绝启动。协议细节与限流常量见 [Web API 手册](./webapi.md)。

### 2.2 `dingtalk` 段

| 字段 | 必填 | 默认值 / 缺省行为 | 说明 |
|---|---|---|---|
| `enabled` | 是 | 初始模板为 `false` | 是否启用钉钉 Stream 长连接渠道 |
| `clientId` | 启用时必填 | — | 钉钉企业内部应用 `Client ID`（支持 `"$ENV_VAR"` / `"${ENV_VAR}"` 插值；保留 `your-*` 占位值或引用未定义环境变量会拒绝启动） |
| `clientSecret` | 启用时必填 | — | 钉钉应用 `Client Secret`（支持 `"$ENV_VAR"` / `"${ENV_VAR}"` 插值；保留 `your-*` 占位值或引用未定义环境变量会拒绝启动） |
| `robotCode` | 否 | 留空时自动复用 `clientId` | 钉钉机器人接口编码（支持 `"$ENV_VAR"` 插值；保留 `your-*` 占位值会拒绝启动） |
| `cardTemplateId` | 否 | `""`（关闭单聊过程卡片） | 钉钉 AI Card 卡片模板 ID（支持 `"$ENV_VAR"` 插值；保留 `your-*` 占位值会拒绝启动）；配置后用于单聊按需展示实时滚动过程卡片，并作为 `send_group_message` 在 `sessionWebhook` 过期时的真实 `@` 兜底通道 |
| `cardTemplateKey` | 否 | `"content"` | AI Card 模板中承载流式 Markdown 内容的变量名 |
| `allowFrom` | 否（与 `allowFromGroup` 不能同时为空） | 初始模板为 `["your-dingtalk-staff-id"]`；`[]` 或省略表示不放行个人账号 | 允许交互的个人发送者钉钉 `staffId` 数组（不是姓名或手机号，不要带 `dingtalk:dm:` 前缀）。单聊**仅**校验 `allowFrom`；群聊中命中 `allowFrom` 的个人账号可在任意群交互。显式设为 `["*"]` 表示允许应用可见范围内所有成员；保留 `your-*` 占位值、非数组/非字符串元素、频道前缀或纯空白项列表均会拒绝启动 |
| `allowFromGroup` | 否（与 `allowFrom` 不能同时为空） | 初始模板为 `[]`（省略等同 `[]`，不额外放行任何群） | 允许交互的受信钉钉群原生 `conversationId`（`openConversationId`，形如 `"cidXXXX=="`，**不要**带 `dingtalk:group:` 前缀）数组。仅对群聊生效：群消息满足 `allowFrom` **或** `allowFromGroup` 任一条件即放行，方便群内动态加人/踢人；显式设为 `["*"]` 表示放行所有群聊。可在群内 `@` 机器人后从 `dingtalk.message.unauthorized` 日志的 `conversationId` 或 `workspace/CHANNELS.md`（去掉 `dingtalk:group:` 前缀）获取。`allowFrom` 与 `allowFromGroup` 同时为空时会拒绝启动 |
| `busyMessageDefault` | 否 | `"steer"` | 聊天忙碌时收到普通消息的默认策略：`"steer"`（中途插入当前回合）或 `"followUp"` / `"followup"`（排到当前回合结束后执行） |
| `cardAutoLayout` | 否 | `true` | 透传给钉钉 AI Card 的 `autoLayout` 参数（启用桌面端宽屏布局；还需在钉钉控制台按[钉钉宽屏卡片配置文档](https://open.dingtalk.com/document/development/configure-widescreen-cards)完成模板配置才会生效） |

#### 钉钉交互与过程展示行为

| 场景 | 收到消息确认 | 过程卡片（AI Card） | 最终答复 |
|---|---|---|---|
| **单聊 · 快速问答 / 极速工具** | 立即给用户消息附 `🤔思考中` 表情（不依赖 `cardTemplateId`；斜杠控制命令不贴表情） | 不弹出过程卡 | 普通 Markdown 消息，并自动撤回 `🤔思考中` 表情 |
| **单聊 · 多步工具 / 持续思考** | 同上 | 已配 `cardTemplateId` 时按需弹出：出现工具/上下文压缩等实质工作超过 **1.2 秒**，或纯长思考超过 **4.5 秒**；固定滚动展示最近 5 条活动（工具原地从 `➜` 变为 `✓`/`✕`）+ 最新一条思考摘要，每帧 ≤ 1000 字节、全量 `isFull: true`、节流 ≥ 1 秒 | 最终结论另发一条普通 Markdown 消息，原过程卡收成一行摘要，并撤回 `🤔思考中` 表情 |
| **群聊** | 同上 | 始终不弹出过程卡（不在群内暴露工具路径与中间过程细节） | 普通 Markdown 消息（经 `sessionWebhook` 自动 `@` 提问人），并撤回 `🤔思考中` 表情；`[SILENT]` 仅撤回表情，零消息零卡片残留 |
| **后台主动唤醒** | 无表情 | 不弹出过程卡 | 仅在有结论或需你决策时推送普通 Markdown 消息 |

---

## 3. `auth.json`：模型供应商凭据

推荐使用 `pipiclaw auth login` / `pipiclaw auth logout` 管理，也可手动编辑；修改后发送 `/reload` 或重启服务生效。

### 凭据解析优先级

对同一供应商，模型运行时按以下顺序解析认证凭据（高优先级命中即停止）：

1. **`auth.json` 中已存储的凭据（`stored`）**：包括 OAuth 登录与 `api_key` 条目。若 `auth.json` 中存有该供应商条目但其 `"$ENV_VAR"` 或 `"!command"` 无法解析，**不会静默回落到环境变量**，且 `pipiclaw auth status` 会明确显示 `stored (key did not resolve)`。
2. **`models.json` 中对应 provider 的 `apiKey`（`models_json_key`）**。
3. **供应商内置环境变量（`environment`）**。

### 文件结构与 `key` 解析语法

```json
{
  "anthropic": { "type": "api_key", "key": "sk-ant-..." },
  "my-gateway": { "type": "api_key", "key": "$MY_GATEWAY_API_KEY" },
  "vault-provider": { "type": "api_key", "key": "!op read 'op://vault/llm/api-key'" }
}
```

`auth.json` 的 `key` 与 `models.json` 的 `apiKey`、`headers` 值共用同一套解析规则：
- **以 `!` 开头**：作为 Shell 命令执行并取 `stdout`（去除首尾空白），结果在进程生命周期内缓存（超时 10 秒）。
- **环境变量插值**：`"$ENV_VAR"` 或 `"${ENV_VAR}"` 会展开为对应环境变量值（支持与普通文本拼接；若引用变量未定义则解析失败）。**注意：不带 `$` 的裸变量名（如 `"MY_GATEWAY_API_KEY"`）会被当作字面量密钥发送，不会读取环境变量。**
- **转义与字面量**：非命令值中 `$$` 表示字面量 `$`，`$!` 表示字面量 `!`；其余均按字面量发送。
- **OAuth 订阅凭据**：由 `pipiclaw auth login` 自动写入并负责刷新。首次执行 `pipiclaw auth login openai --oauth` 时，还会创建 `state/auth/identity.json` 保存安装身份（详见 [§8](#8-工作区与状态目录文件说明)）。

### 常见内置供应商对照

以下列出常用内置供应商（当前 SDK 内置 40+ 供应商，完整实时列表与状态请运行 `pipiclaw auth status`）：

| 供应商名称 | `auth.json` 键名 / Provider ID | 支持 OAuth 登录 | 对应内置环境变量 |
|---|---|---|---|
| Anthropic | `anthropic` | 是（Claude Pro/Max） | `ANTHROPIC_API_KEY`（亦支持 `ANTHROPIC_OAUTH_TOKEN` / `ANTHROPIC_AUTH_TOKEN`） |
| OpenAI | `openai` | 是（ChatGPT 订阅） | `OPENAI_API_KEY` |
| OpenAI Codex | `openai-codex` | 是（ChatGPT Plus/Pro，仅 OAuth） | — |
| Google Gemini | `google` | 否 | `GEMINI_API_KEY` |
| Google AI Ultra | `google-ai-ultra` | 是（仅 OAuth，需自有 OAuth 客户端） | `PIPICLAW_GOOGLE_AI_ULTRA_CLIENT_ID` + `SECRET`（启用登录） |
| Google Vertex AI | `google-vertex` | 否 | `GOOGLE_CLOUD_API_KEY`，或 ADC（`GOOGLE_APPLICATION_CREDENTIALS` + `GOOGLE_CLOUD_PROJECT` + `GOOGLE_CLOUD_LOCATION`） |
| Amazon Bedrock | `amazon-bedrock` | 否 | `AWS_BEARER_TOKEN_BEDROCK` / `AWS_PROFILE` / `AWS_ACCESS_KEY_ID` + `AWS_SECRET_ACCESS_KEY` 等 AWS 凭据 |
| Azure OpenAI | `azure` | 否 | `AZURE_OPENAI_API_KEY` |
| GitHub Copilot | `github-copilot` | 是 | `COPILOT_GITHUB_TOKEN` |
| OpenRouter | `openrouter` | 是 | `OPENROUTER_API_KEY` |
| DeepSeek | `deepseek` | 否 | `DEEPSEEK_API_KEY` |
| Kimi For Coding | `kimi-coding` | 是 | `KIMI_API_KEY` |
| Moonshot AI / CN | `moonshotai` / `moonshotai-cn` | 否 | `MOONSHOT_API_KEY` |
| MiniMax / CN | `minimax` / `minimax-cn` | 否 | `MINIMAX_API_KEY` / `MINIMAX_CN_API_KEY` |
| Qwen Token Plan CN（Team / Individual） | `qwen-token-plan-cn` / `qwen-token-plan-individual-cn` | 否 | `QWEN_TOKEN_PLAN_TEAM_CN_API_KEY` / `QWEN_TOKEN_PLAN_INDIVIDUAL_CN_API_KEY`（均回落 `QWEN_TOKEN_PLAN_CN_API_KEY`） |
| Z.AI / Coding CN | `zai` / `zai-coding-cn` | 否 | `ZAI_API_KEY` / `ZAI_CODING_CN_API_KEY` |
| xAI | `xai` | 是（SuperGrok / X Premium） | `XAI_API_KEY` |
| Mistral / Groq | `mistral` / `groq` | 否 | `MISTRAL_API_KEY` / `GROQ_API_KEY` |

---

## 4. `models.json`：自定义模型与网关定义

用于新增自定义供应商/模型（如 OpenAI 兼容网关、企业私有接口、本地 Ollama/vLLM），或覆盖内置供应商的 `baseUrl` / `headers` / 模型参数。底层解析继承自 [`@earendil-works/pi`](https://github.com/earendil-works/pi)，支持 **JSONC 注释**（`//`、`/* */`），顶层需包含 `providers` 对象（初始化模板中的 `_examples` / `_notes` 会被忽略）。修改后发送 `/reload` 或重启服务生效。

### Provider 对象字段（`providers.<id>`）

| 字段 | 必填 | 默认值 | 说明 |
|---|---|---|---|
| `name` | 否 | 同 `<id>` | 供应商展示名称 |
| `baseUrl` | 自定义 provider 通常必填 | — | 接口基础地址（如 `https://gateway.example.com/v1`、`http://127.0.0.1:11434/v1`）；用于内置 provider 时可整体覆写其内置模型的请求地址 |
| `api` | 定义新模型时必填 | — | 协议类型：最常用 `"openai-completions"`；另支持 `"openai-responses"`、`"anthropic-messages"`、`"google-generative-ai"` 等 |
| `apiKey` | 定义新模型时必填（除非已在 `auth.json` 配置同名键） | — | 字面量密钥、`"$ENV_VAR"` / `"${ENV_VAR}"` 插值，或 `"!command"`（Ollama 等本地免鉴权服务填任意非空字符串如 `"ollama"`） |
| `headers` | 否 | — | 附加 HTTP 请求头（`Record<string, string>`），值同样支持 `"$ENV_VAR"` / `"!command"` 解析 |
| `authHeader` | 否 | `false` | 是否自动将解析后的 `apiKey` 作为 `Authorization: Bearer <apiKey>` 发送 |
| `compat` | 否 | 按协议与端点推断 | 协议兼容适配项，自动继承给该 provider 下所有模型（常用项见下方说明） |
| `oauth` | 否 | — | 仅支持 `"radius"`（配合 `baseUrl` 启用自定义 Radius OAuth 流程） |
| `models` | 否 | — | 自定义模型定义数组，见下表 |
| `modelOverrides` | 否 | — | 按模型 ID 局部覆盖内置供应商已有模型的元数据（支持下方除 `id`/`api`/`baseUrl` 外的全部模型字段） |

### Model 对象字段（`providers.<id>.models[]`）

| 字段 | 必填 | 默认值 | 说明 |
|---|---|---|---|
| `id` | 是 | — | 请求接口时实际传给服务端的模型 ID |
| `name` | 否 | 同 `id` | 展示名称（同时参与 `/model` 模糊匹配） |
| `api` | 否 | 继承 provider 的 `api` | 单个模型单独覆盖协议类型 |
| `baseUrl` | 否 | 继承 provider 的 `baseUrl` | 单个模型单独覆盖接口基础地址 |
| `reasoning` | 否 | `false` | 是否支持推理思考档位（`/thinking`） |
| `input` | 否 | `["text"]` | 支持的输入模态（`"text"` / `"image"`）：模型支持看图时请显式声明 `["text", "image"]`，否则入站图片不会送入该模型 |
| `contextWindow` | 否 | `128000` | 上下文窗口大小（必须 > 0；影响自动压缩触发水位与 `/status` 百分比计算） |
| `maxTokens` | 否 | `16384` | 单次回复最大输出 token 数（必须 > 0） |
| `cost` | 否 | 全 `0` | 单价元数据（`{ input, output, cacheRead, cacheWrite, imageOutput?, tiers? }`），用于 `/usage` 费用估算 |
| `headers` | 否 | 继承 provider 的 `headers` | 单个模型附加/覆盖请求头（支持 `"$ENV_VAR"` / `"!command"`） |
| `compat` | 否 | 继承 provider 的 `compat` | 单个模型单独覆盖兼容项 |
| `thinkingLevelMap` | 否 | — | 按思考档位（`off`…`max`）自定义映射到网关要求的 effort/参数值（高阶适配） |
| `inputLimits` | 否 | — | 请求体与图片输入限制（如 `images.resize: { maxWidth, maxHeight, maxBytes, jpegQuality }`） |
| `promptCache` | 否 | — | 提示词缓存保留时长提示（`{ short?, long? }`） |
| `samplingParams` / `samplingParamsByThinkingLevel` | 否 | — | 合并进 OpenAI 兼容请求体的额外采样参数（支持按思考档位分别覆盖） |

> **常用 `compat` 适配项提示**：
> - 非 `api.openai.com` 的 `openai-completions` 接口默认已以 `system` 角色发送系统提示；仅当自建网关强制要求 `developer` 角色时才需设 `supportsDeveloperRole: true`。
> - 遇到旧网关不支持 `reasoning_effort` 可设 `supportsReasoningEffort: false`；遇到旧 LiteLLM 要求历史含工具调用时传 `tools: []` 可设 `requiresToolsWithToolHistory: true`；若 Anthropic 反代网关不透传 `thread` 字段可设 `supportsMessageThreads: false`（更多兼容项见 [SDK 升级说明](./migrations/sdk-upgrades.md)）。

---

## 5. `settings.json`：运行时产品设置

`settings.json` 初始为空对象 `{}`，仅允许布尔开关、枚举与模型引用（代码通过 `SETTINGS_TOP_LEVEL_KEYS` 严格对齐 11 个顶层键、12 个叶字段）：

| 字段 | 类型 | 默认值 | 生效时机 | 说明 |
|---|---|---|---|---|
| `defaultProvider` | `string` | 未设置 | 新会话初始化 | 默认模型供应商 ID（需与 `defaultModel` 同时配置；未设置时从可用模型中选 `rank` 最低者，全部未配置凭据时兜底为 `anthropic/claude-sonnet-4-6`） |
| `defaultModel` | `string` | 未设置 | 新会话初始化 | 默认模型 ID（已有会话请用 `/model` 切换或 `/new` 开新会话） |
| `defaultThinkingLevel` | `string` | `"medium"` | 新会话初始化 | 主智能体默认推理档位：`off` \| `minimal` \| `low` \| `medium` \| `high` \| `xhigh` \| `max`（超出模型能力时自动夹取到最近可用档） |
| `fallbackModel` | `string \| null` | `null` | `/reload`（空串等同 `null`） | 备用模型引用（格式 `provider/model`）。主模型回合经重试仍失败（不含用户 `/stop` 与上下文超限）时自动切到备用模型重跑，并冷却主模型 5 分钟；内置子智能体重试耗尽后同样生效 |
| `subagentModel` | `string \| null` | `null` | `/reload`（空串等同 `null`） | 未显式指定 `model` 的**内置**子智能体默认模型（格式 `provider/model`）；未设置时继承主智能体当前模型 |
| `compaction.enabled` | `boolean` | `true` | `/reload` | 是否开启自动后台上下文压缩（内置保留 `reserveTokens=16384`、`keepRecentTokens=20000`；关闭后手动 `/compact` 仍可用） |
| `retry.enabled` | `boolean` | `true` | `/reload` | 遇到供应商瞬态错误（429 / 5xx）时是否自动退避重试（内置最多 3 次，基础延迟 2000ms） |
| `memoryMaintenance.enabled` | `boolean` | `true` | 自动巡检 / `/reload` | 是否开启频道空闲时的定时记忆反思（关闭后压缩、`/new`、关机边界反思及显式 `memory_save` 仍正常工作） |
| `delegation.notices` | `"off" \| "settled" \| "live"` | `"settled"` | `/reload` | 委派与后台作业的旁路进度播报量：`off` 不播报；`settled`（默认）仅播报完成回执与卡顿告警；`live` 额外播报长耗时运行中的稀疏步骤提示（钉钉群聊默认抑制常规进度/完成/取消通知以减少刷屏） |
| `logging.level` | `"debug" \| "info" \| "warn" \| "error"` | `"info"` | **重启服务** | 控制台与文件日志级别（低于环境变量 `PIPICLAW_LOG_LEVEL`；`pipiclaw start` 后台托管且文件日志开启时，控制台输出收敛为 `warn` 及以上） |
| `logging.file.enabled` | `boolean` | `true` | **重启服务** | 是否将结构化日志落盘至 `state/logs/runtime.jsonl`（5MB × 3 自动轮转；低于环境变量 `PIPICLAW_LOG_FILE`） |
| `tui.responseMode` | `"progress" \| "final"` | `"progress"` | **重开 `pipiclaw tui`** | 终端 TUI 的进度展示模式，独立于 `channel.json`：`progress` 展示完整流式过程，`final` 仅展示最终答复 |

- **枚举容错与未知字段提醒**：`defaultThinkingLevel`、`logging.level`、`tui.responseMode`、`delegation.notices` 若填了非法字符串，启动/重载时输出警告并自动回落默认值；未定义的顶层或嵌套键名（允许 `$schema`）也会输出未知字段警告，避免拼写错误被静默忽略。
- **已退役字段提示**：早期版本的内部算法阈值与已退役分段（`compaction.reserveTokens/keepRecentTokens`、`retry.maxRetries/baseDelayMs`、`memoryRecall.*`、`sessionMemory.*`、`sessionSearch.*`、`memoryMaintenance.*` 除 `enabled` 外的间隔/阈值键、`logging.file.maxSizeBytes/maxFiles`、`taskDigest.*`、`taskDriver.*`）已固化为代码常量或移除；留在文件中不会阻断启动，仅输出一次清理警告。

---

## 6. `tools.json`：内建工具与任务开关

- **恒开核心工具（无开关）**：`read`、`write`、`edit`、`grep`、`glob`、`bash`、`job`、`memory_save`、`memory_search`、`memory_forget`、`session_search`、`skill`、`event_manage`、`subagent`、`subagent_list`、`subagent_run`。
- **随渠道自动注册工具**：启用支持群主动发言的渠道（如钉钉）时自动注册 `send_group_message`（受 Web API key 的 `desks` 范围约束）；当前频道支持附件或已启用可收附件的群渠道时自动注册 `send_media`。
- **生效时机**：修改 `tools.json` 后在会话中发 `/reload` 重建工具集即可生效；其中 `tools.tasks.enabled` 还会被后台任务车道与定时任务触发器自动检测热生效。

`tools.json` 控制以下 4 个分段（代码通过 `TOOLS_CONFIG_SECTION_KEYS` 严格对齐）：

| 字段路径 | 类型 / 约束 | 默认值 | 说明 |
|---|---|---|---|
| `tools.web.enabled` | `boolean` | `false` | 联网工具总开关（同时控制 `web_search` 与 `web_fetch` 是否注册） |
| `tools.web.proxy` | `string \| null` | `null` | 网页工具专用代理 URL，支持 **`http://`、`https://`、`socks5://` / `socks4://`**；未设置时依次回落到 `HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY`、直连 |
| `tools.web.search.provider` | `"duckduckgo" \| "tavily" \| "jina" \| "searxng" \| "parallel"` | `"duckduckgo"` | 主搜索供应商（`duckduckgo` 免 API Key；仅 `parallel` 与 `tavily` 支持域名与发布日期筛选） |
| `tools.web.search.apiKey` | `string` | `""` | 主供应商 API Key，支持 `"$ENV_VAR"` / `"${ENV_VAR}"` 插值（引用未定义变量时报错而非发送字面量）；留空时按供应商回落读取 `PARALLEL_API_KEY` / `TAVILY_API_KEY` / `JINA_API_KEY` |
| `tools.web.search.baseUrl` | `string` | `""` | `searxng` 实例地址（必须为 `http://` 或 `https://`，禁止包含内嵌用户名/密码） |
| `tools.web.search.fallback` | `{ provider, apiKey?, baseUrl? } \| null` | `null` | 主供应商遇临时故障（限流、超时、验证页、不可用等）时切换重试一次。凭据与地址独立于主源（同样支持 `"$ENV_VAR"` 与内置环境变量回落）；带来源筛选的请求仅切换到同样支持筛选的供应商 |
| `tools.web.search.parallelMode` | `"fast" \| "advanced"` | `"fast"` | Parallel 搜索模式，同时作用于主源与后备源中的 `parallel` |
| `tools.web.search.maxResults` | 整数 `1–10` | `5` | 每次搜索最大返回条数（超界告警并回落默认值） |
| `tools.web.search.timeoutMs` | 整数 `1–2147483647` | `30000` | 整次搜索总毫秒预算。存在可用后备源时，主请求最多使用 2/3，后备请求使用剩余时间 |
| `tools.web.fetch.maxChars` | 整数 `>= 100` | `50000` | 单次网页正文提取最大字符数（长页面自动缓存于工位 `web-cache/` 并支持 `offset` 翻页，TTL 15 分钟） |
| `tools.web.fetch.timeoutMs` | 正整数 | `30000` | 整次网页抓取总毫秒预算。开启 `enableJinaFallback` 时，直连最多使用 2/3，Jina Reader 降级使用剩余时间 |
| `tools.web.fetch.maxImageBytes` | 正整数 | `10485760` | 抓取图片最大字节数（10 MiB，下载上限自动取 `max(maxResponseBytes, maxImageBytes)`，文本响应仍按 `maxResponseBytes` 截断） |
| `tools.web.fetch.maxResponseBytes` | 正整数 | `5242880` | 抓取非图片响应体最大字节数（5 MiB） |
| `tools.web.fetch.enableJinaFallback` | `boolean` | `false` | 直连抓取失败时是否在剩余预算内尝试一次 Jina Reader 降级（自动复用 `jina` 搜索配置中的 `apiKey` 或 `JINA_API_KEY`；二进制拒收与网络守卫拦截不降级） |
| `tools.web.fetch.defaultExtractMode` | `"markdown" \| "text"` | `"markdown"` | HTML 默认提取格式 |
| `tools.tasks.enabled` | `boolean` | `true` | 后台长程任务总开关（同时控制 `task_*` 工具、后台任务车道、任务模板事件建实例与每回合 `<task_agenda>` 注入） |
| `tools.bashInterceptor.enabled` | `boolean` | `false` | 可选硬拦截裸 `cat`、递归 `grep`、纯 `find <dir> -name <pat>`、单文件 `sed -i` 等命令并引导改用 `read`/`grep`/`glob`/`edit`（默认关闭，靠工具描述软引导） |
| `tools.subagentInline.enabled` | `boolean` | `true` | 是否注册 `subagent_inline`（无预设角色时的一次性内置子智能体）；当 `workspace/sub-agents/` 已覆盖全部需求时可关闭以收紧调用面 |

- **已退役/更名及未知字段提示**：`tools.rtk`、`tools.web.fetch.preferJina` 已退役，`tools.web.enable` 已更名为 `tools.web.enabled`；留在文件中或出现未知键名（顶层允许 `$schema`、`_examples`、`_notes`）会触发警告并忽略。

---

## 7. `security.json`：安全守卫策略

作用于主智能体与**内置**子智能体的工具调用（外部 Coding Agent 进程不经过此守卫，其权限由目标 CLI 参数、沙箱与系统账号决定）。代码通过 `SECURITY_CONFIG_TOP_LEVEL_KEYS` 对齐 5 个顶层字段。修改后会话工具可通过 `/reload` 生效；若需同步更新定时事件 `preAction` 监控与 Web API 审计配置，建议重启服务。完整拦截清单与策略模板见 [安全指南](./security.md)。

| 字段路径 | 类型 | 默认值（代码内置 / 首次模板） | 说明 |
|---|---|---|---|
| `enabled` | `boolean` | `true` | 安全守卫总开关（关闭后同时停用命令、路径与网络守卫） |
| `commandGuard.enabled` | `boolean` | `true` | 拦截 `bash` 与事件 `preAction` 中的破坏性文件操作、提权、系统关停、反弹 Shell 等高危命令 |
| `commandGuard.additionalDenyPatterns` | `string[]` | `[]` | 追加拦截的不区分大小写正则表达式列表（加载时预编译校验，语法错误的条目会被告警并忽略） |
| `commandGuard.allowPatterns` | `string[]` | `[]` | 放行特定命令子串（仅作用于 `bash`，不影响路径守卫） |
| `commandGuard.blockObfuscation` | `boolean` | `true` | 是否拦截 `base64 -d \| bash`、`eval $(...)` 等混淆执行 |
| `pathGuard.enabled` | `boolean` | `true` | 限制 `read`/`write`/`edit`/`send_media` 的文件访问范围（默认放行工作区、主目录普通文件与临时目录；硬性拒绝 `~/.ssh`、云凭据、浏览器目录、私钥、`~/.claude/.credentials.json`、`~/.codex/auth.json`，以及当前应用根目录下的 6 个 JSON 配置文件与 `state/`） |
| `pathGuard.readAllow` / `readDeny` | `string[]` | `[]` | 额外允许或拒绝读取的路径前缀（支持 `~/`；相对路径基于 `workspace/` 解析） |
| `pathGuard.writeAllow` / `writeDeny` | `string[]` | `[]` | 额外允许或拒绝写入的路径前缀（`workspace/sub-agents/` 恒受写保护，防止模型自授权外部角色） |
| `pathGuard.resolveSymlinks` | `boolean` | `true` | 校验前是否解析真实符号链接目标 |
| `networkGuard.enabled` | `boolean` | `false` | 是否拦截网页工具访问 `localhost`、云厂商 Metadata（`169.254.169.254`）与私网 IP（含每次 HTTP 重定向重检与 DNS IP 钉选防重绑定）；云主机开启联网工具时建议设为 `true` |
| `networkGuard.allowedHosts` | `string[]` | `[]` | 网络守卫开启时精确放行的主机名列表 |
| `networkGuard.allowedCidrs` | `string[]` | `[]` | 网络守卫开启时放行的内网 CIDR 网段（如 `"10.0.0.0/8"`） |
| `networkGuard.maxRedirects` | 正整数 | `5` | `web_fetch` / `web_search` 最多跟随的 HTTP 重定向次数（非正数告警并回落 `5`） |
| `audit.logBlocked` | `boolean` | `true` | 是否记录**被拦截**事件（路径/命令/网络拦截与 Web API 鉴权失败）。**注意**：允许执行的 `external-agent` 派发记录（同步强落盘闸门）与 `webapi-request` 请求审计不受此开关影响，始终写入 |
| `audit.logFile` | `string` | `"${PIPICLAW_HOME}/state/logs/security.jsonl"` | 自定义安全审计日志路径（默认 `0600` 权限，10 MiB × 5 自动轮转） |

- **已退役及未知字段提示**：`projectAccess` 已随工位工作目录模型退役；留在文件中或出现未知键名（顶层允许 `$schema`）会输出告警并忽略。

---

## 8. 工作区与状态目录文件说明

### 8.1 应用根目录与共享工作区（`${PIPICLAW_HOME}/` 与 `workspace/`）

| 路径 | 谁维护 | 说明 |
|---|---|---|
| `channel.json`、`auth.json`、`models.json`、`settings.json`、`tools.json`、`security.json` | 用户 / CLI | 六个应用级 JSON 配置（自动收紧为 `0600`） |
| `models-store.json` | SDK 运行时 | 上游 Pi SDK 缓存的远程模型目录元数据（按需生成，可安全删除重建） |
| `workspace/SOUL.md` | 用户 | 助手身份定位、语气与回复语言偏好（全局唯一人格；未修改初始化模板时自动跳过注入） |
| `workspace/AGENTS.md` | 用户 | 跨项目通用工作守则与红线要求（未修改初始化模板时自动跳过；内置 Playbook 随版本自动提供） |
| `workspace/MEMORY.md` | 用户 | 跨所有工位共享的长期团队背景与术语，会话首轮按预算注入（未修改初始化模板时自动跳过注入与索引） |
| `workspace/ENVIRONMENT.md` | 用户 / 获准工具 | 宿主机已装工具与环境事实记录，按需读取 |
| `workspace/skills/`（及 `~/.agents/skills/`） | 用户 / 助手 | 可复用 SOP 技能目录，工作区同名有效技能优先；详见 [Skills 指南](./skills.md) |
| `workspace/sub-agents/*.md` | 用户 | 平铺存放内置与外部智能体角色定义（实时发现，无需重启）；详见 [智能体委派](./sub-agents.md) |
| `workspace/desk-bindings.json` | 运行时 | 频道 ID → 工位名称的唯一权威绑定表 |
| `workspace/CHANNELS.md` | 运行时 + 用户 | 自动生成的频道可读索引（ID / 名称 / 所属工位 / 最近活跃 / 主题；「主题」列支持手工备注并会被保留） |

### 8.2 工位层（`workspace/desk-<name>/`）

| 路径 | 说明 |
|---|---|
| `desk.json` | 工位元数据、各频道会话区映射（`dm-1`、`group-1`、`webapi-1`…）、可选自定义工作目录 `cwd`（通过 `/desk cwd` 或 `pipiclaw tui --cwd` 更新）及可选归档标记 `archivedAt` |
| `conversations/<kind>-<n>/` | 单个频道在该工位内的独立对话历史（`active-session.json`、session JSONL、`context.jsonl`、`log.jsonl`，开启 `PIPICLAW_DEBUG=1` 时含 `last_prompt.json`） |
| `memory/*.md` + `MEMORY.md` | 一条长期记忆一个 Markdown 文件；`MEMORY.md` 为自动生成的只读索引（切勿手改），`memory/.tombstones.jsonl` 为防复活遗忘记录 |
| `journal/YYYY-MM-DD.md` | 由后台反思与任务归档自动按天追加的工作日记；`memory-review.jsonl` 记录反思决策审计 |
| `tasks/` | 后台长程任务说明（`<id>.md`）、任务记录（`<id>.jsonl`）、指标优化实验账本（`<id>.experiments.jsonl`）、独立任务会话（`.sessions/`）、待投递队列（`.delivery/`）、归档事务快照（`.closing/`）与已归档任务（`archive/`） |
| `work/<taskId>/` | `optimize` 模式任务使用的隔离 Git worktree |
| `events/*.json` | 该工位的单次提醒与 Cron 周期事件定义（调度审计位于 `state/events/history.jsonl`） |
| `subagent-artifacts/<runId>/` | 委派完整产出、协议事件流与 `stderr` 日志；`subagent-runs.jsonl` 为可读摘要 |
| `inbox/` · `logs/` · `web-cache/` | 入站图片与超长消息原文（`inbox/`）、被截断命令的完整输出（`logs/`）、网页抓取 15 分钟翻页缓存（`web-cache/`） |
| `.memory-work/` · `.locks/` | 持久化待处理边界反思队列（`.memory-work/`）与跨进程短锁（`.locks/`，含 `memory.lock`、`desk-json.lock` 等） |

### 8.3 运行状态层（`state/`）

| 路径 | 说明 |
|---|---|
| `state/daemon.lock` | 单实例进程排他锁（保证同一 `PIPICLAW_HOME` 同时只有一个运行时写入） |
| `state/auth/identity.json` | OpenAI ChatGPT OAuth 安装身份（`0700` 目录 / `0600` 文件，仅首次 `pipiclaw auth login openai --oauth` 创建；**迁移同一实例时请保留，切勿克隆到并行测试实例共用**） |
| `state/logs/runtime.jsonl` | 结构化运行日志（`0600`，5MB × 3 轮转） |
| `state/logs/security.jsonl` | 安全守卫与外部委派/Web API 审计日志（`0600`，10 MiB × 5 轮转） |
| `state/logs/daemon.log` | `pipiclaw start` 后台模式的标准输出/错误日志（`0600`，启动/重启超过 10 MiB 时轮转为 `daemon.log.1`） |
| `state/usage/usage-YYYY-MM.jsonl` | 按月分片的 Token 与费用账本（供 `/usage` 聚合查询） |
| `state/search-index/` | 每工位的派生 SQLite FTS5 全文索引，删除后自动重建 |
| `state/memory/` | 每工位各会话区的空闲与反思调度状态元数据 |
| `state/webapi/` · `state/tui/` · `state/dingtalk/` | Web API Unix Socket 与会话响应存储、终端工位会话映射（`conversations.json`）与输入历史（`history.json`）、钉钉主动推送路由元数据 |
| `state/events/` · `state/jobs/` · `state/subagent-runs/` · `state/dispatch/` | 事件调度历史、后台作业、委派与持久化唤醒的崩溃恢复状态 |
