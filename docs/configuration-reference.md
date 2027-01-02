# 配置字段参考（Configuration Reference）

> **适合谁**：需要精确查阅某个配置文件字段名、类型、默认值、校验规则、环境变量优先级或磁盘目录布局的开发者与运维人员。
> **怎么用**：本页是按文件组织的**完整字段字典**，与 [src/config/schema.ts](../src/config/schema.ts)（生成 [schemas/config.schema.json](../schemas/config.schema.json)）严格单源对齐。按任务优先级组织的配置流程请看 [配置指南与速查](./configuration.md)。

---

## 目录

1. [目录结构与环境变量](#1-目录结构与环境变量)
2. [`config.jsonc`：统一主配置文件（含离线 `$schema`）](#2-configjsonc统一主配置文件含离线-schema)
   - [2.1 `model`：模型、思考档位与故障回退](#21-model模型思考档位与故障回退)
   - [2.2 `channels`：渠道接入（`web` / `dingtalk` / `webapi`）](#22-channels渠道接入web--dingtalk--webapi)
   - [2.3 `tools`：联网、后台任务与 MCP 开关](#23-tools联网后台任务与-mcp-开关)
   - [2.4 `security`：安全守卫策略](#24-security安全守卫策略)
   - [2.5 `delegation`、`memoryMaintenance` 与 `logging`](#25-delegationmemorymaintenance-与-logging)
3. [`auth.json`：模型供应商凭据](#3-authjson模型供应商凭据)
4. [`models.json`：自定义模型与网关定义](#4-modelsjson自定义模型与网关定义)
5. [`state/webapi/keys.json`：Web API 访问密钥](#5-statewebapikeysjsonweb-api-访问密钥)
6. [工作区与状态目录文件说明](#6-工作区与状态目录文件说明)

---

## 1. 目录结构与环境变量

默认应用根目录为 `~/.pipiclaw/`，可通过环境变量 `PIPICLAW_HOME` 覆盖。Pipiclaw 只读取应用根目录下的全局配置，**不使用**项目目录内的 `.pipiclaw/` 或 `.pi/settings.json` 覆盖。根目录下仅保留 3 个配置文件（`config.jsonc`、`auth.json`、`models.json`），外加 `state/webapi/keys.json`，创建及启动时均自动收紧权限为 `0600`。

### 环境变量全表

#### 目录、日志与调试

| 变量名 | 作用与优先级 |
|---|---|
| `PIPICLAW_HOME` | 覆盖默认的 `~/.pipiclaw/` 应用根目录（配置、`workspace/` 与 `state/` 均随之移动；自定义目录时终端不输出 OSC 7577 恢复令牌） |
| `PIPICLAW_LOG_LEVEL` | 覆盖日志级别（`debug` \| `info` \| `warn` \| `error`，不区分大小写），进程启动时读取，优先于 `config.jsonc → logging.level` |
| `PIPICLAW_LOG_FILE` | `0`/`false` 关闭文件日志，`1`/`true` 开启文件日志，进程启动时读取，优先于 `config.jsonc → logging.file.enabled` |
| `PIPICLAW_DEBUG` | 设为 `"1"` 时，在**聊天回合**（不含后台任务步骤）结束后向当前频道的会话区（`conversations/<kind>-<n>/last_prompt.json`，权限 `0600`）写出完整组装提示词与消息快照 |
| `NO_COLOR` | 非空时关闭 `pipiclaw tui` 的 ANSI 彩色输出 |

#### 网络代理

| 变量名 | 作用与优先级 |
|---|---|
| `PIPICLAW_PROXY` | 统一代理大模型 API、OAuth 刷新、模型目录请求（全局 `undici` dispatcher）与网页工具（`web_search` / `web_fetch`），**仅支持 `http://` / `https://`**（不支持 `socks5://`），优先于 `HTTP_PROXY`/`HTTPS_PROXY`，**不影响钉钉国内直连**。网页工具可通过 `tools.web.proxy` 单独覆盖或设为 `"direct"` 强制直连。例外：OpenAI Codex WebSocket 仅识别 `HTTPS_PROXY`/`HTTP_PROXY`；Amazon Bedrock 与 Google Vertex ADC 走各自 SDK 客户端 |
| `PIPICLAW_NO_PROXY` | `PIPICLAW_PROXY` 的直连白名单（逗号分隔域名、IP、`host:port` 或 CIDR），同时作用于大模型与网页工具；未设置时回落到标准 `NO_PROXY`/`no_proxy` |
| `HTTP_PROXY` / `HTTPS_PROXY` / `NO_PROXY` / `ALL_PROXY` | 标准网络代理变量（大小写均识别）。钉钉 HTTP 与网页工具识别全部四个变量（网页工具优先级：`tools.web.proxy` > `PIPICLAW_PROXY` > 标准代理）；大模型底层 `undici` 仅在未设 `PIPICLAW_PROXY` 时识别 `HTTP_PROXY`/`HTTPS_PROXY`（不识别 `ALL_PROXY`）；钉钉 Stream WebSocket 始终直连 |

#### 模型与工具凭据

| 变量名 | 作用与优先级 |
|---|---|
| `ANTHROPIC_API_KEY` / `OPENAI_API_KEY` / `GEMINI_API_KEY` / `DEEPSEEK_API_KEY` / `OPENROUTER_API_KEY` 等 | 对应内置模型供应商的环境变量凭据（低于 `auth.json` 与 `models.json` 中的显式配置；常用对照见 [§3](#3-authjson模型供应商凭据)） |
| `PIPICLAW_GOOGLE_AI_ULTRA_CLIENT_ID` / `PIPICLAW_GOOGLE_AI_ULTRA_CLIENT_SECRET` | 自定义 Google Desktop App OAuth 客户端凭据（可选）；两者同时非空时才在 `pipiclaw auth` 中启用并注册 `google-ai-ultra` 供应商 |
| `PARALLEL_API_KEY` / `EXA_API_KEY` / `TAVILY_API_KEY` / `JINA_API_KEY` | 对应网页搜索供应商的环境变量凭据（低于 `config.jsonc` 中的显式 `apiKey`；`TAVILY_API_KEY`/`EXA_API_KEY`/`PARALLEL_API_KEY`/`JINA_API_KEY` 亦会在开启 `tools.web.fetch.enableJinaFallback` 时用于远程网页提取降级）。当 `tools.web.search.provider` 省略时，按 `PARALLEL_API_KEY` > `EXA_API_KEY` > `TAVILY_API_KEY` > `JINA_API_KEY` > `duckduckgo` 优先级自动升级主搜索源并附带 `duckduckgo` 备源（除非显式设 `fallback: null`） |

> **外部委派子进程的环境变量过滤**：派发外部 Coding Agent 进程时，Pipiclaw 会自动从继承环境中移除已知模型供应商 API Key、Claude Code 路由覆盖变量以及 `DINGTALK_*` 前缀变量，并在确实移除了变量时输出提示；如某外部角色确实需要这些变量，请在 `workspace/sub-agents/<角色>.md` 的 `env:` 中显式配置。

---

## 2. `config.jsonc`：统一主配置文件（含离线 `$schema`）

- **JSONC 语法**：完整支持 `//` 行注释、`/* ... */` 块注释、尾随逗号与 UTF-8 BOM。通过 `pipiclaw auth login`、`/model --default`、`/thinking --default` 回写 `model.*` 字段时采用词法原位修改，**不会破坏你的任何注释与排版**。
- **离线 `$schema` 自动补全**：随包内置 `schemas/config.schema.json`（由 [src/config/schema.ts](../src/config/schema.ts) 单源生成并由 `npm run arch` 保证零漂移），初始化及启动时自动同步到 `~/.pipiclaw/state/config.schema.json`。初始 `config.jsonc` 顶层自带 `"$schema": "./state/config.schema.json"`，无需联网即可在 VS Code / Cursor 等编辑器获得中文字段说明与错误标红。
- **顶层允许的 8 个键**：`$schema`、`model`、`channels`、`tools`、`security`、`delegation`、`memoryMaintenance`、`logging`（自动上下文压缩与瞬态 429/5xx 退避重试为内置恒开常数，不在配置文件暴露）。
- **旧版 4 文件完整性保护**：若缺失 `config.jsonc` 但目录内存在旧版 `channel.json` / `settings.json` / `tools.json` / `security.json`，服务会拒绝启动并列出旧文件提示手工合并；若 `config.jsonc` 已就绪但仍有旧文件残留，启动与 `pipiclaw doctor` 会输出告警提示清理（`pathGuard` 仍持续拒绝模型访问新旧全部配置文件）。

### 2.1 `model`：模型、思考档位与故障回退

| 字段路径 | 类型 | 默认值 | 生效时机 | 说明 |
|---|---|---|---|---|
| `model.default` | `string \| null` | `null`（未设置） | 新会话初始化 | 默认模型引用（格式 `provider/model`，如 `"anthropic/claude-sonnet-4-6"` 或 `"openrouter/anthropic/claude-sonnet-4-6"`）。未设置时从可用模型中选 `rank` 最低者，无可用凭据时 `/status` 与 `/model` 如实显示未配置；聊天中 `/model <ref> --default` 可保注释原位写入 |
| `model.thinking` | `string` | `"medium"` | 新会话初始化 | 主智能体默认推理档位：`off` \| `minimal` \| `low` \| `medium` \| `high` \| `xhigh` \| `max`（超出模型能力时自动夹取；聊天中 `/thinking <档位> --default` 可保注释原位写入） |
| `model.fallback` | `string \| null` | `null` | `/reload`（空串等同 `null`） | 备用模型引用（格式 `provider/model`）。主模型回合经重试仍失败（不含 `/stop` 与上下文超限）时自动切备重跑并冷却主模型 5 分钟；内置子智能体重试耗尽后同样生效 |
| `model.subagent` | `string \| null` | `null` | `/reload`（空串等同 `null`） | 未显式指定 `model` 的**内置**子智能体默认模型（格式 `provider/model`）；未设置时继承主智能体当前模型 |

### 2.2 `channels`：渠道接入（`web` / `dingtalk` / `webapi`）

`channels` 段允许 `dingtalk`、`webapi` 与 `web` 三个子对象，未知键或已启用分段内的未知字段会在启动时直接报错拒绝。**`dingtalk` 与 `webapi` 至少需将一个的 `enabled` 设为 `true`**；开启 `web` 时必须同时开启 `webapi` 并配置 `webapi.tcp`。关闭的渠道不校验其余字段、不加载模块、不监听端口。除 `channels.web.autoTitle` 免重启即时生效外，修改其余 `channels` 开关与监听配置均需重启常驻服务生效。

#### `channels.web`

| 字段路径 | 类型 | 初始模板值 | 解析缺省值 | 说明 |
|---|---|---|---|---|
| `channels.web.enabled` | `boolean` | `true` | `false` | 是否启用内置 Web 工作台（Web Console），复用 `channels.webapi` 的 TCP/TLS 监听地址与密钥体系，托管静态产物 `dist/web-ui/`（源码态需先运行 `npm run build:web`）。新初始化模板默认写入 `true`；关闭时零静态路由注册、零 Cookie 密钥初始化、不改变 `send_media` 行为 |
| `channels.web.autoTitle` | `boolean` | 省略（`true`） | `true` | 首轮对话正常完成后是否异步调用无缓存 sidecar 模型（`thinkingLevel: "off"`、`cacheRetention: "none"`、8 秒超时）生成简短会话标题；不会覆盖用户手动重命名的标题（**免重启即时生效**） |

#### `channels.webapi`

| 字段路径 | 类型 | 初始模板值 | 解析缺省值 | 说明 |
|---|---|---|---|---|
| `channels.webapi.enabled` | `boolean` | `true` | `false`（段缺失时） | 是否启用底层 Web API（同时承载 Web 工作台与 OpenAI Responses / 入站触发器） |
| `channels.webapi.socket` | `boolean` | `true` | `true` | 是否监听本机 Unix Socket（`state/webapi/api.sock`，权限 `0600`，目录 `0700`），本机同系统账号免密直连 |
| `channels.webapi.tcp` | `string \| null` | `"127.0.0.1:8787"` | 不监听 | TCP 监听地址 `host:port`（如 `"127.0.0.1:8787"`，IPv6 写 `"[::1]:8787"`）；设为 `null` 或 `""` 关闭 TCP。新初始化默认监听本机回环 `127.0.0.1:8787`；本机直连回环地址（无反向代理转发头且非跨站）可免密以 `local` 身份放行；局域网/远程、经反向代理或显式携带鉴权头的请求必须通过 Bearer Key（[state/webapi/keys.json](#5-statewebapikeysjsonweb-api-访问密钥)）或同源签名会话 Cookie 鉴权 |
| `channels.webapi.tls` | `{ cert, key } \| null` | 省略 | 无（明文 HTTP） | 可选 HTTPS 证书与私钥**绝对路径**；设为 `null` 或 `{ "cert": "", "key": "" }` 关闭 TLS。非回环地址未配 TLS 时每次启动与 `pipiclaw doctor` 均会告警（且 Web 工作台浏览器 Cookie 无法设置 `Secure` 属性） |

`socket: false` 且未配置有效 `tcp` 时拒绝启动；若误在此处写入旧字段 `keys`，启动会直接报错并指引迁至 `state/webapi/keys.json`（使用 `pipiclaw webapi key`）。协议与工作台详情见 [Web 工作台与接口手册](./webapi.md)。

#### `channels.dingtalk`

| 字段路径 | 必填 | 默认值 / 缺省行为 | 说明 |
|---|---|---|---|
| `channels.dingtalk.enabled` | 是 | 初始模板为 `false` | 是否启用钉钉 Stream 长连接渠道 |
| `channels.dingtalk.clientId` | 启用时必填 | — | 钉钉企业内部应用 `Client ID`（支持 `"$ENV_VAR"` / `"${ENV_VAR}"` 插值；保留 `your-*` 占位值或未定义变量会拒绝启动） |
| `channels.dingtalk.clientSecret` | 启用时必填 | — | 钉钉应用 `Client Secret`（支持 `"$ENV_VAR"` 插值；保留 `your-*` 占位值会拒绝启动） |
| `channels.dingtalk.robotCode` | 否 | 省略或留空时自动复用 `clientId` | 钉钉机器人接口编码（支持 `"$ENV_VAR"` 插值） |
| `channels.dingtalk.cardTemplateId` | 否 | `""`（关闭单聊过程卡片） | 钉钉 AI Card 卡片模板 ID（支持 `"$ENV_VAR"` 插值）；配置后用于单聊按需滚动过程卡（默认 `autoLayout: true`），并作为 `send_group_message` 在 `sessionWebhook` 过期时的真实 `@` 兜底通道 |
| `channels.dingtalk.cardTemplateKey` | 否 | `"content"` | AI Card 模板中承载流式 Markdown 内容的变量名 |
| `channels.dingtalk.allowFrom` | 否（与 `allowFromGroup` 不能同时为空） | 初始模板为 `["your-dingtalk-staff-id"]`；`[]` 或省略表示不放行个人 | 允许交互的个人钉钉 `staffId` 数组（不含 `dingtalk:dm:` 前缀）。单聊**仅**校验 `allowFrom`；群聊命中 `allowFrom` 的个人可在任意群交互；`["*"]` 放行应用可见范围全员 |
| `channels.dingtalk.allowFromGroup` | 否（与 `allowFrom` 不能同时为空） | 省略（等同 `[]`） | 允许交互的受信钉钉群原生 `conversationId`（形如 `"cidXXXX=="`，不含 `dingtalk:group:` 前缀）数组。仅对群聊生效；`["*"]` 放行全部群聊 |
| `channels.dingtalk.busyMessageDefault` | 否 | `"steer"` | 聊天忙碌时收到普通消息的默认策略：`"steer"`（中途插话）或 `"followup"`（排队下一轮） |

#### 钉钉交互与过程展示行为

| 场景 | 收到消息确认 | 过程卡片（AI Card） | 最终答复 |
|---|---|---|---|
| **单聊 · 快速问答 / 极速工具** | 立即附 `🤔思考中` 表情（斜杠命令不贴） | 不弹出过程卡 | 普通 Markdown 消息，并自动撤回表情 |
| **单聊 · 多步工具 / 持续思考** | 同上 | 已配 `cardTemplateId` 时按需弹出：实质工作 > **1.2 秒**，或纯长思考 > **4.5 秒**；滚动展示最近 5 条活动 + 最新思考摘要，纯 `isFull: true`、每帧 ≤ 1000 字节、节流 ≥ 1 秒 | 最终结论另发普通 Markdown 消息，原过程卡收成一行摘要，并撤回表情 |
| **群聊** | 同上 | 始终不弹出过程卡 | 普通 Markdown 消息（自动 `@` 提问人），并撤回表情；`[SILENT]` 仅撤回表情，零消息零卡片残留 |
| **后台主动唤醒** | 无表情 | 周期事件与群聊不弹卡；单聊等待型唤醒（作业/委派完成）仅在出现工具调用或正文等实质活动后按需弹卡（纯思考结束于 `[SILENT]` 时零卡片零消息） | 仅在有结论或需你决策时推送普通 Markdown 消息 |

### 2.3 `tools`：联网、后台任务与 MCP 开关

- **恒开核心工具（无开关）**：`read`、`write`、`edit`、`grep`、`glob`、`bash`、`job`、`memory_save`、`memory_search`、`memory_forget`、`session_search`、`skill`、`event_manage`、`subagent`、`subagent_inline`、`subagent_list`、`subagent_run`。
- **随渠道自动注册工具**：启用支持群主动发言的渠道（如钉钉）时自动注册 `send_group_message`；当前频道支持附件或已启用可收附件的群渠道时自动注册 `send_media`。
- **生效时机**：修改 `tools` 后在会话中发 `/reload` 重建工具集即可生效；`tools.tasks.enabled` 同时被后台任务车道与定时任务触发器热检测生效。

| 字段路径 | 类型 / 约束 | 默认值 | 说明 |
|---|---|---|---|
| `tools.web.enabled` | `boolean` | `true` | 联网工具总开关（同时控制 `web_search`、`web_fetch` 及内置 `web-scout` 角色） |
| `tools.web.proxy` | `string \| null` | `null` | 网页工具专用代理 URL（支持 **`http://`、`https://`、`socks5://` / `socks4://`**）或 **`"direct"`**（强制绕过所有环境变量代理直连）；`null` 时依次回落 `PIPICLAW_PROXY`（遵循 `PIPICLAW_NO_PROXY` / `NO_PROXY`）、`HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY`、直连 |
| `tools.web.search.provider` | `"duckduckgo" \| "exa" \| "tavily" \| "parallel" \| "jina" \| "searxng"` | 按环境变量自动升级，否则 `"duckduckgo"` | 主搜索供应商（省略时按 `PARALLEL_API_KEY` > `EXA_API_KEY` > `TAVILY_API_KEY` > `JINA_API_KEY` > `duckduckgo` 自动升级；显式填写时关闭自动升级） |
| `tools.web.search.apiKey` | `string` | `""` | 主供应商 API Key，支持 `"$ENV_VAR"` / `"${ENV_VAR}"` 插值；留空回落对应环境变量 |
| `tools.web.search.baseUrl` | `string` | `""` | `searxng` 实例地址（`http://` 或 `https://`，禁止内嵌账密） |
| `tools.web.search.headers` | `Record<string, string>` | 省略 | 附加请求头（主要用于自建 SearXNG 反代鉴权；值支持 `"$ENV_VAR"` / `"${ENV_VAR}"` 插值） |
| `tools.web.search.mode` | `"fast" \| "advanced"` | `"fast"` | 搜索深度模式（适用于 `parallel`、`exa`、`tavily`） |
| `tools.web.search.fallback` | `Backend \| Backend[] \| null` | 自动升级时 `[duckduckgo]`，否则 `[]` | 主源遇临时故障时的后备搜索供应商（单个对象或最多 3 项的有序数组）；显式设 `null` 关闭自动回退 |
| `tools.web.fetch.enableJinaFallback` | `boolean` | `false` | 直连抓取失败或遇到挑战页/空壳 SPA 时，是否依次复用已配置的搜索提取接口（Tavily / Exa / Parallel）或 Jina Reader 降级重试（网络守卫拦截、二进制与 PDF 解析错误绝不降级） |
| `tools.tasks.enabled` | `boolean` | `true` | 后台长程任务总开关（同时控制 `task_*` 工具、任务车道、任务模板事件建实例与回合任务摘要） |
| `tools.mcp.enabled` | `boolean` | `true` | 外部 MCP 工具总开关；设为 `false` 或 `servers` 为空时零工具注册、零协议加载 |
| `tools.mcp.servers.<name>` | `object`（`name` 匹配 `^[a-z0-9][a-z0-9_-]{0,31}$`） | `{}` | 命名 MCP 服务配置，通用可选字段 `enabled`（默认 `true`）与 `description`（一句话用途说明，展示在系统提示词目录中） |
| `tools.mcp.servers.<name>.transport` | `"stdio" \| "http"` | 必填 | `stdio` 启动本机子进程（必填 `command`，可选 `args`、`cwd`、`env`）；`http` 连接 Streamable HTTP 端点（必填 `http://`/`https://` `url`，禁止 URL 内嵌账密，可选 `headers`）；`env` 与 `headers` 值支持 `"$ENV_VAR"` / `"${ENV_VAR}"` 插值，缺失变量仅隔离该服务并在 `/mcp` 与 `pipiclaw doctor` 告警 |

### 2.4 `security`：安全守卫策略

作用于主智能体与**内置**子智能体的工具调用（外部 Coding Agent 进程不经过此守卫）。符号链接解析、命令混淆拦截、最多 5 跳重定向上限与审计日志路径（`${PIPICLAW_HOME}/state/logs/security.jsonl`，`0600` 权限，10 MiB × 5 自动轮转）均为内置安全不变量。完整拦截清单与策略模板见 [安全指南](./security.md)。

| 字段路径 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `security.enabled` | `boolean` | `true` | 安全守卫总开关（关闭后同时停用命令、路径与网络守卫，仅限隔离容器环境） |
| `security.commandGuard.enabled` | `boolean` | `true` | 拦截 `bash` 与事件 `preAction` 中的破坏性操作、提权与混淆高危命令 |
| `security.commandGuard.additionalDenyPatterns` | `string[]` | `[]` | 追加拦截的不区分大小写正则表达式列表（加载与 `doctor` 时预编译校验） |
| `security.commandGuard.allowPatterns` | `string[]` | `[]` | 放行特定 `bash` 命令子串（不影响路径守卫） |
| `security.pathGuard.enabled` | `boolean` | `true` | 限制 `read`/`write`/`edit`/`send_media` 访问范围（校验前始终解析真实符号链接；硬性拒绝 `~/.ssh`、云凭据、浏览器目录、私钥、`~/.claude/.credentials.json`、`~/.codex/auth.json`，以及当前应用根目录下的 `config.jsonc`、`auth.json`、`models.json`、旧版 4 个配置文件名与 `state/`） |
| `security.pathGuard.readAllow` / `readDeny` | `string[]` | `[]` | 额外允许或拒绝读取的路径前缀（支持 `~/`；相对路径基于 `workspace/` 解析） |
| `security.pathGuard.writeAllow` / `writeDeny` | `string[]` | `[]` | 额外允许或拒绝写入的路径前缀（`workspace/sub-agents/` 恒受写保护） |
| `security.networkGuard.enabled` | `boolean` | `false` | 是否拦截网页工具访问 `localhost`、云元数据（`169.254.169.254`）与私网 IP（含重定向重检与直连 DNS 钉选）；经显式代理发请求时自动跳过本机 DNS（兼容代理 fake-IP）而继续拦截协议、敏感主机名与字面私网 IP |
| `security.networkGuard.allowedHosts` | `string[]` | `[]` | 网络守卫开启时精确放行的主机名列表 |
| `security.networkGuard.allowedCidrs` | `string[]` | `[]` | 网络守卫开启时放行的内网 CIDR 网段（如 `"10.0.0.0/8"`） |
| `security.audit.logBlocked` | `boolean` | `true` | 是否记录被拦截事件到 `state/logs/security.jsonl`（外部委派派发与 Web API 请求审计不受此开关影响，始终写入） |

### 2.5 `delegation`、`memoryMaintenance` 与 `logging`

| 字段路径 | 类型 | 默认值 | 生效时机 | 说明 |
|---|---|---|---|---|
| `delegation.notices` | `"off" \| "settled" \| "live"` | `"settled"` | `/reload` | 委派与后台作业旁路进度播报量：`off` 不播报；`settled` 仅播报完成回执与卡顿告警；`live` 额外播报运行中稀疏提示 |
| `memoryMaintenance.enabled` | `boolean` | `true` | 自动巡检 / `/reload` | 是否开启频道空闲时的定时记忆反思（不影响压缩、`/new`、关机边界反思及显式 `memory_save`） |
| `logging.level` | `"debug" \| "info" \| "warn" \| "error"` | `"info"` | **免重启即时生效** | 日志级别（低于 `PIPICLAW_LOG_LEVEL`；修改配置后立即生效；`pipiclaw start` 后台托管且文件日志开启时控制台收敛为 `warn` 及以上） |
| `logging.file.enabled` | `boolean` | `true` | **重启服务** | 是否落盘至 `state/logs/runtime.jsonl`（5MB × 3 轮转；低于 `PIPICLAW_LOG_FILE`） |

- **校验与未知/已迁移字段提醒**：非法模型引用、枚举值或未知键会在 `pipiclaw doctor`、`pipiclaw start` 与 `/reload` 中直接告警并回落默认值；原顶层 `defaultProvider` / `defaultModel` / `defaultThinkingLevel` / `fallbackModel` / `subagentModel` / `tui` 均给出明确迁移提示。

---

## 3. `auth.json`：模型供应商凭据

推荐使用 `pipiclaw auth login` / `pipiclaw auth logout` 管理，也可手动编辑；修改后发送 `/reload` 或重启服务生效。

### 凭据解析优先级

1. **`auth.json` 中已存储的凭据（`stored`）**：包括 OAuth 登录与 `api_key` 条目。若 `"$ENV_VAR"` 或 `"!command"` 无法解析，不会静默回落环境变量，`pipiclaw auth status` 与 `pipiclaw doctor` 均会告警。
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

- **以 `!` 开头**：Shell 命令输出（进程期缓存，超时 10 秒）。
- **环境变量插值**：`"$ENV_VAR"` 或 `"${ENV_VAR}"`（必须带 `$`；`$$` 表示字面 `$`，`$!` 表示字面 `!`）。

### 常见内置供应商对照

| 供应商名称 | Provider ID | OAuth | 内置环境变量 |
|---|---|---|---|
| Anthropic | `anthropic` | 是 | `ANTHROPIC_API_KEY`（亦支持 `ANTHROPIC_OAUTH_TOKEN` / `ANTHROPIC_AUTH_TOKEN`） |
| OpenAI | `openai` | 是 | `OPENAI_API_KEY` |
| OpenAI Codex | `openai-codex` | 是（仅 OAuth） | — |
| Google Gemini | `google` | 否 | `GEMINI_API_KEY` |
| Google AI Ultra | `google-ai-ultra` | 是（需自有客户端） | `PIPICLAW_GOOGLE_AI_ULTRA_CLIENT_ID` + `SECRET` |
| Google Vertex AI | `google-vertex` | 否 | `GOOGLE_CLOUD_API_KEY` 或 ADC |
| Amazon Bedrock | `amazon-bedrock` | 否 | `AWS_BEARER_TOKEN_BEDROCK` / `AWS_PROFILE` / AWS 凭据 |
| Azure OpenAI | `azure` | 否 | `AZURE_OPENAI_API_KEY` |
| GitHub Copilot | `github-copilot` | 是 | `COPILOT_GITHUB_TOKEN` |
| OpenRouter | `openrouter` | 是 | `OPENROUTER_API_KEY` |
| DeepSeek | `deepseek` | 否 | `DEEPSEEK_API_KEY` |
| Kimi For Coding | `kimi-coding` | 是 | `KIMI_API_KEY` |
| Moonshot AI / CN | `moonshotai` / `moonshotai-cn` | 否 | `MOONSHOT_API_KEY` |
| MiniMax / CN | `minimax` / `minimax-cn` | 否 | `MINIMAX_API_KEY` / `MINIMAX_CN_API_KEY` |
| Qwen Token Plan CN（Team / Individual） | `qwen-token-plan-cn` / `qwen-token-plan-individual-cn` | 否 | `QWEN_TOKEN_PLAN_TEAM_CN_API_KEY` / `QWEN_TOKEN_PLAN_INDIVIDUAL_CN_API_KEY`（均回落 `QWEN_TOKEN_PLAN_CN_API_KEY`） |
| Z.AI / Coding CN | `zai` / `zai-coding-cn` | 否 | `ZAI_API_KEY` / `ZAI_CODING_CN_API_KEY` |
| xAI | `xai` | 是 | `XAI_API_KEY` |
| Mistral / Groq | `mistral` / `groq` | 否 | `MISTRAL_API_KEY` / `GROQ_API_KEY` |

---

## 4. `models.json`：自定义模型与网关定义

继承自上游 [`@earendil-works/pi`](https://github.com/earendil-works/pi)，支持 JSONC 注释（`//`、`/* */`），顶层包含 `providers` 对象。修改后发 `/reload` 或重启生效。

### Provider 对象字段（`providers.<id>`）

| 字段 | 必填 | 默认值 | 说明 |
|---|---|---|---|
| `name` | 否 | 同 `<id>` | 供应商展示名称 |
| `baseUrl` | 自定义 provider 通常必填 | — | 接口基础地址；用于内置 provider 时可覆写其请求地址 |
| `api` | 定义新模型时必填 | — | `"openai-completions"`、`"openai-responses"`、`"anthropic-messages"`、`"google-generative-ai"` 等 |
| `apiKey` | 定义新模型时必填（除非 `auth.json` 已有同名键） | — | 字面量、`"$ENV_VAR"` / `"${ENV_VAR}"` 或 `"!command"` |
| `headers` | 否 | — | 附加 HTTP 请求头（支持 `"$ENV_VAR"` / `"!command"`） |
| `authHeader` | 否 | `false` | 是否自动附带 `Authorization: Bearer <apiKey>` |
| `compat` | 否 | 按协议推断 | 协议兼容适配项（如 `supportsDeveloperRole`、`supportsReasoningEffort`、`requiresToolsWithToolHistory`、`supportsMessageThreads`） |
| `oauth` | 否 | — | 仅支持 `"radius"` |
| `models` | 否 | — | 自定义模型定义数组 |
| `modelOverrides` | 否 | — | 按模型 ID 局部覆盖内置模型元数据 |

### Model 对象字段（`providers.<id>.models[]`）

| 字段 | 必填 | 默认值 | 说明 |
|---|---|---|---|
| `id` | 是 | — | 传给服务端的模型 ID |
| `name` | 否 | 同 `id` | 展示名称 |
| `api` / `baseUrl` | 否 | 继承 provider | 单模型覆盖协议或地址 |
| `reasoning` | 否 | `false` | 是否支持推理思考档位 |
| `input` | 否 | `["text"]` | 支持的输入模态；支持看图请显式写 `["text", "image"]` |
| `contextWindow` / `maxTokens` | 否 | `128000` / `16384` | 上下文窗口与单次最大输出（须 > 0） |
| `cost` | 否 | 全 `0` | 单价元数据，用于 `/usage` 估算 |
| `headers` / `compat` / `thinkingLevelMap` / `inputLimits` / `promptCache` / `samplingParams` | 否 | — | 单模型级高级适配项 |

---

## 5. `state/webapi/keys.json`：Web API 访问密钥

由 `pipiclaw webapi key add|list|remove` 管理（文件权限 `0600`，目录 `0700`），与 `config.jsonc` 彻底分离，**在线热生效无需重启服务**：

```json
{
  "version": 1,
  "keys": [
    {
      "name": "dev",
      "sha256": "<64 位小写十六进制 SHA-256>",
      "desks": ["default"]
    }
  ]
}
```

- `name`：匹配 `^[a-z0-9][a-z0-9-]{0,31}$`，不可为保留名 `local` 且不可重复；
- `sha256`：密钥明文（`pk_...`）仅在创建时打印一次，磁盘只存哈希；
- `desks`：至少包含一个合法工位名（第 1 项为该密钥新建会话的默认工位），或设为 `["*"]`（由 `pipiclaw webapi key add <名> --all-desks` 生成）表示授权全部工位并允许在 Web 工作台创建与切换任意工位。

---

## 6. 工作区与状态目录文件说明

### 6.1 应用根目录与共享工作区（`${PIPICLAW_HOME}/` 与 `workspace/`）

| 路径 | 谁维护 | 说明 |
|---|---|---|
| `config.jsonc`、`auth.json`、`models.json` | 用户 / CLI | 三个根级配置文件（自动收紧为 `0600`） |
| `models-store.json` | SDK 运行时 | 上游 Pi SDK 缓存的远程模型目录元数据（可安全删除重建） |
| `workspace/SOUL.md` / `AGENTS.md` / `MEMORY.md` | 用户 | 助手人格、跨项目守则与共享背景（未修改中文模板时自动跳过注入与索引） |
| `workspace/ENVIRONMENT.md` | 用户 / 获准工具 | 宿主机已装工具与环境事实记录，按需读取 |
| `workspace/skills/`（及 `~/.agents/skills/`） | 用户 / 助手 | 可复用 SOP 技能目录，工作区同名有效技能优先；详见 [Skills 指南](./skills.md) |
| `workspace/sub-agents/*.md` | 用户 | 平铺存放自定义/外部智能体角色（另有内置 `scout`/`web-scout`）；详见 [智能体委派](./sub-agents.md) |
| `workspace/desk-bindings.json` / `CHANNELS.md` | 运行时 | 频道 ID → 工位绑定唯一真源与可读索引表 |

### 6.2 工位层（`workspace/desk-<name>/`）

| 路径 | 说明 |
|---|---|
| `desk.json` | 工位元数据、频道会话区映射、可选自定义 `cwd` 与 `archivedAt` |
| `conversations/<kind>-<n>/` | 频道独立对话历史（`active-session.json`、session JSONL、`context.jsonl`、`log.jsonl`，`PIPICLAW_DEBUG=1` 时含 `last_prompt.json`） |
| `memory/*.md` + `MEMORY.md` + `journal/YYYY-MM-DD.md` | 一文件一长期记忆、只读索引、`.tombstones.jsonl` 与按天工作日记 |
| `tasks/` · `work/<taskId>/` · `events/*.json` | 后台长程任务、隔离 worktree 与定时/传感器事件 |
| `subagent-artifacts/` · `inbox/` · `logs/` · `web-cache/` · `.memory-work/` · `.locks/` | 委派产物、入站附件、命令日志、网页分页缓存与内部队列/短锁 |

### 6.3 运行状态层（`state/`）

| 路径 | 说明 |
|---|---|
| `state/config.schema.json` | 自动从安装包同步的离线 JSON Schema（供 `config.jsonc` `$schema` 引用） |
| `state/daemon.lock` | 单实例进程排他锁 |
| `state/auth/identity.json` | OpenAI ChatGPT OAuth 安装身份（`0700` 目录 / `0600` 文件） |
| `state/webapi/` | `api.sock`（本机 Unix Socket，`0600`）、`keys.json`（热加载 Bearer 密钥哈希，`0600`）、`web-session.secret`（Web 工作台 Cookie 签名密钥，`0600`）、`read-state.json`（对话未读状态）、`media/`（Web `send_media` 持久化附件）与会话/响应记录 |
| `state/logs/runtime.jsonl` · `security.jsonl` · `daemon.log` | 运行日志（5MB × 3）、安全审计日志（10 MiB × 5）与后台标准日志（10 MiB 轮转） |
| `state/usage/usage-YYYY-MM.jsonl` · `state/search-index/` | 月度用量账本与派生 SQLite FTS5 全文索引 |
| `state/events/` · `state/memory/` · `state/tui/` · `state/dingtalk/` · `state/jobs/` · `state/subagent-runs/` · `state/dispatch/` | 各子系统运行与崩溃恢复状态（含 `state/events/history.jsonl` 与入站触发器去重表 `state/events/trigger-dedupe/`） |
