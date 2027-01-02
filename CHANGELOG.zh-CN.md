# 更新日志

说明：请与 `CHANGELOG.md` 保持同步更新。

## [Unreleased]

## [0.9.9-beta.3] - 2027-01-02

汇总 `0.9.8` 之后 `0.9.9` beta 系列的全部演进，以及面向 `1.0` GA 准入的开箱体验升级、多端交互缺陷清零、核心性能提速、可观测性闭环与公共契约净化。

### 不兼容变更与升级说明

- **最低 Node.js 版本要求提升至 `>= 24.16.0`。** 运行时与构建链路已全面现代化并依赖 Node.js `>= 24.16.0` 原生能力（如 `node:sqlite`、编译缓存等），升级前请确认宿主机 Node 版本满足要求。
- **净化 `src/index.ts` 公共嵌入导出面并移除实验性 `repair` 旁路。** 移除早期单渠道遗留的 `DingTalkEvent`、`DingTalkHandler`、`DingTalkBot` 与 `DingTalkConfig` 公共导出，补齐传输中立的 `Transport`、`ChannelEvent` 与 `Ingress` 类型契约；从核心任务车道与事件定义中剥离仅限 Linux `bwrap` + 单文件的实验性 `repair` 旁路。

### 新增

- **开箱默认开启本机 Web 工作台、自动标题与 `pipiclaw start` 交互引导。** 新初始化 `~/.pipiclaw/config.jsonc` 默认启用本机回环 Web 工作台（`channels.webapi.tcp: "127.0.0.1:8787"`、`channels.web.enabled: true`）并将 `channels.web.autoTitle` 默认设为 `true`（免重启即时生效）；首次在交互式终端运行 `pipiclaw start` 时自动输出初始化摘要、引导配置模型凭据并展示 Web 工作台访问地址。
- **Web 工作台编码审阅、PWA、全文对话检索与轻编辑闭环。** 新增聊天内联 `edit` Diff 展示、工位只读文件树与实时 Git 变更面板、`@file` 引用补全 Chips、会话分支（Fork）与原位回退（Rewind）、`⌘/Ctrl+K` 全局命令面板、按需加载 Mermaid 图表、内联私密录入（`request_private_input`，不经聊天与模型直写 `0600` 目标文件）、深链接路由与可安装 PWA。补齐基于 SQLite FTS5 的工位历史对话与归档任务全文检索、会话列表分页、长期记忆新建/编辑/观察期转正与失败整理重试、定时事件一键测试触发、`compete` 候选方案分流与一键拍板、`evolve` 持续演进活资产页签，以及子代理角色与外部 CLI 健康目录。
- **可观测仪表盘、Web 一键体检与联网搜索增强。** 在右侧「上下文」面板补齐会话上下文窗口占用水位条、按类型/模型的费用拆解及外部无报价执行器的“未知成本”诚实提示，在工具条目与回复底栏展示单工具耗时与单轮用量，在顶栏与聊天区实时展示备用模型回退（`fallback`）与上下文自动压缩状态；在设置中心新增一键系统体检（`Doctor`）与全实例活跃会话热重载，并支持 `logging.level` 免重启热切换与回合 `info` 级耗时分解摘要。联网搜索与抓取新增 Exa 搜索源、多源提取降级与 PDF 正文解析。

### 变更

- **工作区检索、Git Diff 与核心运行时提速。** 将 Web 工作台 `@file` 索引与目录树改为异步分片并免除非软链逐文件 `realpath`，为单文件 Git Diff 增加直取快路径并前置截断未跟踪文件探测；进程级缓存内置只读 Playbooks、按文件指纹缓存 `SOUL.md`/`AGENTS.md`、消除 Skills 二次同步读盘、为每轮 `<task_agenda>` 增加指纹去重、优化空闲 FTS5 扫描与超长单行文本前置截断，并隔离前端相对时间刷新以保持长对话历史 `React.memo` 稳定命中。
- **多级自动上下文压缩、防毒化边界反思与轨迹回收调优。** 加固多级紧急上下文恢复（候选采用 → 扩大缓冲的旧大工具输出清理 → 自适应前台摘要 → 终极零保留保底裁剪），在后台记忆反思提示词中对齐对话主语言（中文对话默认产出简体中文日记与记忆）；将已结算委派大体积 `events.jsonl` 的 24 小时回收阈值由 50 MiB 下调至 5 MiB，并精简 `runtime-cleanup.md` 手册体积。
- **文档校准、逾期 Spec 归档与全平台 CI 门禁升级。** 按 7 天窗口归档 `080`–`085` 设计记录并同步校准架构与用户文档，补充 macOS `launchd` 常驻模板与 `systemd` `PATH` 指引；修复跨平台 Playwright Chromium 自动发现，并在日常 CI 中补齐 `playbooks:measure`、离线全栈 `test:e2e`、浏览器 `test:e2e:browser` 与 `macos-latest` 冒烟验证。

### 修复

- **Web 工作台流式滚底、忙时命令、唤醒控制与离线路由缺陷。** 修复长回复流式生成期间 `ResizeObserver` 未观察内层内容容器导致自动贴底滚动失效的问题；修复忙时在 Web 输入框发送 `/status`、`/tasks`、`/new` 等随时可用斜杠命令被误当作 `steer` 发给大模型打断推理的问题；修复后台合成唤醒回合在 Web 端无法停止/插话、`private_input` 提交唤醒无流式过程及插话失败丢失草稿的问题；修复含点号任务 ID（如 `/tasks/release-1.0`）刷新报 404 及 PWA Service Worker 在深链接离线回退时的静态资源路径白屏问题。
- **跨端身份隔离、macOS 进程锁、孤儿 Worktree 与钉钉长连接可靠性。** 区分 Web 工作台与终端 TUI 会话来源，消除 TUI 连接常驻服务时被注入无 UI 的 `request_private_input` 导致挂死及本机 Web 会话被误标为“终端”的问题，并准确标识连接共享内嵌运行时的 TUI 状态栏；修复 macOS 休眠唤醒后 `ps lstart` 墙钟偏移 >5s 导致活守护进程被误判为 `pid_reused` 强拆锁双开的隐患；收紧受限工位密钥修改宿主机 `cwd` 的权限校验；修复 30 天委派 GC 清理未合并托管 Worktree 时误删 `RunRecord` 制造无主孤儿的问题；移除钉钉长回合期间阻塞 90 秒半死连接重连看门狗的锁死条件，并为超过单条上限的钉钉最终长回复增加保持代码围栏闭合的自动分片投递；修复 `pipiclaw webapi --help` 退出码与参数校验。

## [0.9.8] - 2026-12-26

0.9.8 beta 系列的正式版。以下按相对 0.9.7 的最终行为汇总（含统一 `config.jsonc`、反应式后台编排、入站触发器、守护进程级 MCP、Web 工作台与设置中心、Pi SDK 1.12.0 及 GA 安全/依赖收口），详细历史保留在各 beta 条目中。

### 不兼容变更与升级说明

- **统一配置文件 `config.jsonc` 与独立的 `state/webapi/keys.json`。** 将原 `channel.json`、`settings.json`、`tools.json`、`security.json` 合并为单一 `~/.pipiclaw/config.jsonc`（7 个扁平分段：`model`、`channels`（`dingtalk`、`webapi`、`web`）、`tools`、`security`、`delegation`、`memoryMaintenance`、`logging`，原生支持 JSONC 注释与尾随逗号），并将 Web API 访问密钥哈希迁至 `state/webapi/keys.json`（权限 `0600`，热重载不触碰 `config.jsonc`）。升级已有实例时若仅存在旧文件而缺失 `config.jsonc`，启动会安全拒绝；请按 **[AI Agent 配置迁移指南](docs/migrations/config-jsonc-agent-guide.md)** 完成备份、字段映射与 `pipiclaw doctor` 验收。
- **配置瘦身、严格 fail-closed 钉钉白名单与默认行为调整。** 移除退役及低价值调优键（`compaction`/`retry` 恒开；`tui.responseMode` 移至 `pipiclaw tui --final` 与 `Ctrl-O`；移除 `dingtalk.responseMode`、`dingtalk.groupResponseMode`、`dingtalk.stateDir`、`dingtalk.cardAutoLayout`、`tools.bashInterceptor`、`subagentInline`、`rtk`、网页超时/大小/条数阈值，以及安全项 `resolveSymlinks`/`blockObfuscation`/`maxRedirects`/`audit.logFile`），`channels.dingtalk.busyMessageDefault` 统一为 `"steer" | "followup"`。`channels.dingtalk.allowFrom` 与 `allowFromGroup` 均改为严格 fail-closed（`[]` 不放行，放行全员/全群须显式写 `["*"]`；两项同为空/省略、残留 `your-*` 占位值、空白列表或含 `dingtalk:` 前缀时启动直接拒绝）。联网工具默认开启（`tools.web.enabled: true`）并自动继承 `PIPICLAW_PROXY`（需显式绕过时设 `tools.web.proxy: "direct"`）；未显式声明 `tools:` 的内置子智能体默认工具收紧为无 shell 的 `["read", "grep", "glob"]`；安全审计日志固定迁至 `state/logs/security.jsonl`（10 MiB × 5 轮转，`0600`）；`command-guard` 改为默认放行 + 极简高危黑名单（拦截毁灭性删库/擦盘、关机/杀 PID 1、篡改系统账号/setuid、反弹 shell、混淆解码管道执行与特权容器逃逸，同时放行正常脚本控制流与个人运维命令）。
- **升级请检查 `--all-desks` 全工位密钥与本机回环免密认证。** 新旧 `--all-desks`（`*`）密钥均可通过 Web 工作台管理全局配置与凭据，包括配置以宿主机账号运行的 `stdio` MCP 命令；脚本与共享访问请改用[限定工位密钥](docs/webapi.md)。来自本机的直连回环 TCP 请求（`127.0.0.1`、`localhost`、`[::1]`，校验回环 `Host`、零反向代理转发头与同源策略）现自动按本机主体免密认证，开箱即可直接打开 Web 工作台（显式 `Authorization` 头与会话 Cookie 仍优先校验且失败即拒）。
- **Pi SDK 从 `1.8.0` 升至 `1.12.0` 及模型目录清理。** 同步升级全部直接 `@earendil-works/pi-*` 依赖至 `1.12.0`（新增 `@earendil-works/pi-mcp@1.12.0`）。升级前请核对 `config.jsonc`、`models.json` 与 `workspace/sub-agents/*.md` 中是否引用了上游已下架的内置模型（如 `radius/balanced`、`openai`/`azure` 的 `gpt-5*`/`o3`/`o3-pro`、旧无前缀 `amazon-bedrock` ID、`cloudflare-ai-gateway` 的 `claude-sonnet-4-5`/`gpt-5*` 及旧 `zai`/`together`/`openrouter` 条目），并确保 `models.json`/`auth.json` 中的环境变量插值使用 `$ENV_VAR` 或 `${ENV_VAR}` 语法。详见 [SDK 升级说明](docs/migrations/sdk-upgrades.md)。

### 新增

- **内置 Web 工作台（`channels.web`）——双主渠道桌面控制塔与设置中心。** 新增 `channels.web`（复用 `channels.webapi` 的 TCP/TLS 监听）提供基于 React 19 + Vite + Tailwind CSS + shadcn/ui 的轻量工作台 SPA（`dist/web-ui/`），具备 macOS 风格明暗双色体系、移动端响应式布局、按权限签发并支持即时吊销的 `HttpOnly` 会话 Cookie、`--all-desks` 全工位密钥、打通 `WebApiTransport.sendMedia` 及受 `pathGuard` 保护的 `/raw/` 文件/Markdown 预览。提供零 LLM 消耗、250ms 防抖全局 SSE 刷新的 6 视图控制塔：多线程对话（上拉分页、合并思考与工具分组、图片上传、输入框模型与思考档位切换）；**任务** 30 秒决策区（回复 `task_ask`、预算恢复、接管）、只读托管 Worktree Git Diff 审阅（单栏/双栏对照、`--no-optional-locks`、未跟踪文件 `pathGuard`、已清理工作树降级展示）、纯 SVG `optimize` 实验曲线与 `compete` 候选对比；**子代理与后台作业**实时日志流（渲染/原文切换、纠偏与取消，读取零 `modelCursor` 副作用）；**工位资产中心**（记忆墓碑化/浏览、工作日记、事件与脱敏触发器、技能与零网络 MCP 状态）；右侧多标签 **Inspector** 停靠栏；以及 **[Web 设置中心](docs/configuration.md)**（实例状态总览、模型偏好、官方与自定义供应商、联网搜索、HTTP 与 stdio MCP 服务器、钉钉与通用运行设置，带版本防冲突校验、保注释写入与密钥脱敏）。
- **反应式后台编排、步间唤醒注入与可对话/可 Fork 活体子代理。** 新增 `HostExecutor.spawnManaged`（脱离进程 + 直写 `spillFile` fd 避免 `SIGPIPE`）与 `LiveProcessRegistry`，实现毫秒级退出结算、前台超时无损转后台（`bash` 默认前台 120s 配 `promoteOnTimeout`，异步 3,600s，共享 `MAX_RUNNING_JOBS = 10` 并发槽）、`modelCursor` 增量读取（`job op=output` 支持非阻塞增量、可选 `wait`/`timeout`、用户插话提前退出等待而不杀作业、撤销冗余待发唤醒）、单一确认方游标提交与跨重启接管。新增 `WakeInjector`（80ms 频道防抖合并、原子领取/无退避重排、SDK `message_start` 消费确认、严格隔离人工 steer 与内部唤醒、`turn_end` 队列感知），Web API 新增 `ConversationStreamHub`、`GET /v1/conversations/:id/events` SSE（支持 `after` 回放）与 WebSocket `conversation.subscribe`/`unsubscribe`，打通钉钉单聊与 Web API 等待态流式唤醒。持久化内置子代理会话（`<artifactDir>/session.jsonl`），在单 run 串行锁下统一 `subagent_run op=follow_up`（运行中直接原地 steer，终态以新 `runId` 冷续接），新增按完成回合边界裁剪的角色隔离 `fork: true`，将同步宽限降至 2s（并行 ≥ 2 批 0ms 立即脱离），新增默认静默附带完成的内部 `report_parent` 工具，并在 `/status` 展示按频道隔离的只读后台活动视图。
- **入站事件触发器（`type: "trigger"`）与守护进程级轻量 MCP 客户端（`src/mcp/`）。** 新增 `type: "trigger"` 入站触发器及 `TriggerService`，支持工位级持久化去重/冷却（`state/events/trigger-dedupe/`）、`<trigger_payload untrusted="true">` 载荷落盘、零 LLM `preAction` 过滤、零延迟 `resolveTrigger()` 文件指纹校验、等待态实时进度唤醒，以及 `POST /v1/triggers/:desk/:name` 路由（256 KiB 原始 Buffer 解析、本机 Unix Socket 免签、TCP Bearer/`allowedDesks` 与原始包体 `timingSafeEqual` HMAC-SHA256 验签），在 `/status` 汇总活跃触发器并在 `event_manage` 回显可达端点（见[事件与任务指南](docs/events-and-tasks.md)）。新增基于 `@earendil-works/pi-mcp` 的 L5 `src/mcp/` 懒连接单例池、`tools.mcp` 配置单一事实源（支持 `$ENV_VAR` 插值）、`/reload` 增量热重载、关机限时 `closeAll(3000)`、固定双代理工具（`mcp_discover` + `mcp_call`，本地 Schema 预校验、大输出/图片落盘至 `inbox/mcp/`、仅目录注入保 KV 缓存稳定）与只读 `/mcp` 命令（见[工具指南](docs/tools.md)）。
- **TypeBox 配置 Schema SSOT、保注释 JSONC 写入与 `pipiclaw doctor`。** 新增 `src/config/schema.ts` 作为配置单一事实源并生成 `schemas/config.schema.json`（随 npm 包发布、启动时自动同步至 `state/config.schema.json`、由 `npm run arch` 防漂移守护）；`pipiclaw auth login`、`/model --default`、`/thinking --default` 与 Web 设置通过 `jsonc-parser` 原位更新 `config.jsonc` 且完整保留注释。新增只读离线体检命令 `pipiclaw doctor [--json]`（一站式检查 Node.js、配置与权限、凭据、代理与联网、渠道与 Web 工作台、MCP 服务器、安全边界、外部 CLI 与守护锁/日志），并在 `pipiclaw start` 与 `/reload` 主动提示配置告警。
- **内置只读侦察角色（`scout` / `web-scout`）、`pi-cli` 外部委派适配器与外部 CLI 引导命令。** 开箱内置无 shell 只读角色 `scout` 与 `web-scout`（支持在 `workspace/sub-agents/<name>.md` 覆写或 `enabled: false` 关闭；`tools.web.enabled: false` 时自动隐藏 `web-scout`；移除冗余 `pi-scout` 示例模板）；新增 `pipiclaw subagents list|init [names...] [--all-detected] [--force]` 及 `pipiclaw auth login` 登录第二个供应商时一键引导设置 `model.fallback`。新增面向 `@earendil-works/pi-coding-agent --mode json` 的 `pi-cli` 外部委派适配器（配套 `pi-main`/`pi-review` 模板、`--append-system-prompt`、`--session` 续接校验、`agent_settled` + `stopReason` 完工判定、中断流式抢救与五维用量成本核算），并跨 `claude-code`、`cursor-cli`、`antigravity-cli` 与 `pi-cli` 自动回填真实解析模型 ID（见[子智能体指南](docs/sub-agents.md)）。
- **钉钉受信群白名单（`allowFromGroup`）、入站表情回应与无人值守单文件回归修复。** 新增 `channels.dingtalk.allowFromGroup` 配置受信群原生 `conversationId`（`cid...`），实现单聊仅校个人、群聊双层放行并丰富 `dingtalk.message.unauthorized` 日志（`messageType`、`conversationId`、`conversationTitle`）；新增 `ReactionController`（`src/dingtalk/reactions.ts`），收到授权消息后自动贴上 `🤔思考中` 表情并在完成、`[SILENT]`、取消、丢弃、steer 结算或优雅停机时撤回（按 `msgId` 串行与按会话类型 `403` 熔断）；新增无人值守单文件回归修复能力（`examples/repair/report.mjs`、`tasks/repair*.ts`、`runtime/task-repair.ts`），基于固定 Git 提交在隔离只读目录内验证补丁、执行留出用例与归档摘要核验并支持崩溃安全的预算止损。
- **架构、文档链接、手册命令与代码注释自动化门禁。** 扩展 `scripts/check-architecture.mjs` 校验活文档中的 `.ts`/`.mjs` 引用与相对 Markdown 链接（R5）、强制 `AGENTS.md` ≤ 20 KiB 预算（R6）、禁止 `src/` 注释残留历史 spec/review 标签（R7）以及校验 `schemas/config.schema.json` 新鲜度（R8）；扩展 `test/playbooks.test.ts` 校验 `task-modes` 列与 `src/playbooks/*.md` 中引用的斜杠命令合法性。

### 变更

- **钉钉过程反馈改版与自研 Stream 客户端。** 移除单聊开局等待卡与旧增量/折叠卡片流；群聊不再创建过程卡，单聊仅在工具/工作持续 1.2s 或持续思考（`reasoning.delta`）4.5s 后按需创建定高滚动过程卡（标题 + 最近 5 条活动 + 最新思考行，≤ 1 KiB），严格通过 `isFull: true` 全量帧推送，所有最终答复与错误以普通 Markdown 消息投递（群聊自动 `@` 提问人）。移除第三方 `dingtalk-stream` 依赖，基于共享 `axios` 与 `ws` 自研 Stream 协议接入（仅订阅 CALLBACK ROBOT、带 `AbortSignal` 超时的网关握手、单遍帧分发、过期连接隔离与统一 HTTP 错误描述）。
- **全面接入 Pi SDK `1.12.0` 能力、运行时释放、终端文件链接与可行动工具提示。** 吸收 Pi `1.9.x`–`1.12.0` 能力：新增 `claude-opus-5-6`、`claude-sonnet-5-6`、`gemini-helium`、`gpt-6.3-astra` 等模型、Claude 5.6 严格工具自动降级重试、无版本号 Gemini 兼容修复、Qwen Token Plan 思考开关修复、Google AI Ultra OAuth 环境变量凭据（`PIPICLAW_GOOGLE_AI_ULTRA_CLIENT_ID`/`SECRET`），以及 `pi-tui` 自适应帧节流与 CJK 渲染快路径。全链路接入 `retireModelRuntime()`（`ModelRuntime.dispose()`）并保持关机凭据排空阶段与 `/new` 边界反思不被打断；模型解析与登录默认对齐 `Provider.getDefaultModelId()` 与最低 `rank` 优先；更新 `ReadlineLoginUi` 展示 `verificationUriComplete` 并尊重 `Prompt.default`；`pipiclaw tui` 启用可点击本机文件链接（`MarkdownTheme.resolveLink`，随 `/desk` 自动刷新根目录）；对误直调 MCP 工具名及在核验模式内置子代理中误调 `write`/`edit` 返回带行动指引的 `missingToolError`；`read` 图片结果说明附带文件路径。
- **批量工具并发执行与工具 Schema 瘦身。** 移除 `bash`/`edit`/`write` 的 `executionMode: "sequential"` 串行阻塞并引入单工具集 FIFO 访问门（`tools/access-gate.ts`），使独立只读、搜索与 `bash` 调用并发执行，同时保持 `edit`/`write` 对周边文件操作的排他与顺序语义。精简高频工具 Schema 描述（全量聊天工具集净减 469u）为 MCP 双代理留足 `TOOL_SCHEMA_TARGET_UNITS = 3,000` 空间，省略未变化的重复 `<runtime_turn_context>` 并缓存空 `tasks/` mtime。
- **开箱体验优化、代理共存与依赖瘦身。** 重写初始中文工作区模板（`SOUL.md`/`AGENTS.md`/`MEMORY.md`/`ENVIRONMENT.md`，未改动自动跳过）；联网搜索省略 `provider` 时按 `PARALLEL_API_KEY` > `TAVILY_API_KEY` > `JINA_API_KEY` > `duckduckgo` 自动升级并默认附带 `duckduckgo` 备源；`networkGuard` 新增显式代理/fake-IP 共存模式；钉钉凭据与网页搜索 `apiKey` 统一支持 `"$ENV_VAR"` / `"${ENV_VAR}"` 插值；移除 `ANTHROPIC_API_KEY` 历史特判并增加按用户语言回复指引。以 `linkedom` 替代重型 `jsdom`（补齐片段包裹、`baseURI`/`documentURI` 注入与标题回退），与 `@earendil-works/pi-ai` 去重 `openai`（`7.59.0`）和 `http(s)-proxy-agent`（`9.1.0`），移除 `proxy-from-env` 及冗余前端依赖，保持 `npm audit` 0 漏洞。
- **双主渠道文档重构、Spec 7 天退场机制与行为评测扩充。** 围绕 **Web 工作台 + 钉钉**双主渠道重写 `README.md`、`README.en.md` 与 `docs/`，按实操优先级重组配置文档并补充重载/重启生效矩阵，将 `AGENTS.md` 精简至 20 KiB 预算内，确立 `dev-docs/specs/` 落地 7 天退场窗口，清理过期与考古式源码注释，并扩充带离线 Oracle 对照的行为评测用例（`T-monitor-01`、`D-correct-01`、`I-revise-01`、`E-trigger-01`、`M-mcp-01`）。

### 修复

- **Web 工作台与控制台安全加固、SSE 隔离及多轮实机 QA 缺陷修复。** 在 `/raw/` 文件预览与未跟踪 Worktree Diff 中拦截工位/会话内部路径与 `.env*` 密钥；将通配符 CORS 收窄至 OpenAI API 路由；补齐登出 CSRF 校验、回环 `Host` 端口校验、`onBadUrl` 错误信封及 JSON/SSE 安全响应头；统一校验 `:desk` 路径参数与 TCP 触发器 `401` 响应防止枚举触发器或鉴权模式；按归属隔离 `conversation.updated` SSE 推送；在 Web 供应商表单中保护含非聊天模型及 `*ModelOverrides` 的 `models.json` 条目；基于结构化元数据安全格式化 MCP 错误避免泄露响应体或凭据。将 Vite 构建输出迁至 `dist/web-ui/`（避免覆盖编译产物 `dist/web/config.js`），修复 React Hook 顺序启动崩溃并添加中文 `ErrorBoundary`，修复新会话 `ensureSessionReady()` 异常与删会话后残留 `/runtime` 404，持久化 Web API `input_image` 附件并提供可重载 URL，修复多仓库已清理工作树 Diff 定位与 `core.quotepath=false` 中文路径转义，隔离双栏 Diff 面板溢出，切换空工位时清空陈旧 Inspector 状态，以无衬线 Radix 组件替换浏览器原生下拉/确认框，提升暗色模式 WCAG AA 对比度，修复中文粗体 Markdown 与 GFM 任务列表渲染，并打磨移动端抽屉、触控热区与统一中文界面用语。
- **运行时启停持久化、重载竞态与反应式编排一致性。** 严格串行化传输就绪与持久调度消费，停机前排空 `TaskLane` 扫描，获取 `daemon.lock` 后在恢复生产者与传输前即时回收残留编排租约；Web API 主动推送先原子落盘再返回成功（支持逐行流式恢复并释放不可回放事件缓冲）；修复 `ConversationStreamHub` 扇出时过早消耗 `LiveResponse` 初始事件，仅在首次持久提交时广播 `push()` 快照。修复 `session.reload()` 重建 SDK 工具注册表后需二次重载才激活新工具的问题；先释放 runner 回合所有权并落账用量再通知传输结束以消除回复后假忙竞态；统一流式与回放终态事件；修复 `DeskJobManager` 待完成集合忙等自旋；在申请工作区租约前先校验外部委派参数并闭合停止到结算间的 `follow_up` 竞态。
- **配置边界、安全守卫、图片魔数校验与日志脱敏。** 修复 `web_fetch` 图片大小上限被文本 `maxResponseBytes` 误截断、为 `web_fetch` 工位缓存命中补齐 `url`/`finalUrl` 的 `networkGuard` 校验、修复顶层 `security.enabled: false` 未同步停用 `networkGuard`、跳过未改动的 `workspace/MEMORY.md` 模板、在 Web API 入站与 `read` 工具校验图片魔数防止非图片载荷污染会话、对多步交互供应商与未配置凭据删除返回清晰 `400`/`404`、对 `pathGuard` 通配符发出告警并从 `glob` 输出移除精确拒绝计数、修复裸 `/memory` 默认展示状态与空闲无状态内置命令免拉起 runner。收紧 `last_prompt.json` 需 `PIPICLAW_DEBUG=1`（`0600` 原子写入），从运行日志剥离原始工具入参/结果、思考过程、答复正文与告警预览，扩展带前缀环境变量键与 URL 查询参数脱敏，并修正 `agent.turn.attempt_failed` 与终态 `agent.turn.failed` 归因。
- **外部委派流式解析、用量去重与任务扫描隔离。** 外部委派 `events.jsonl`/`stderr.log` 解析改为 O(1) 流式分块读取，持久化 `resumable=false` 拦截无效 `follow_up`，统一全部五类结构化可续接 harness 的 `verifyResumedSession()` 校验，优先使用 Linux 单调 `/proc/<pid>/stat` 启动 ticks，将网络错误（`EHOSTUNREACH`、`ENETUNREACH`、`ETIMEDOUT`、`EAI_AGAIN`）归类为 `transient_upstream`，角色发现校验可执行位 `X_OK`，用契约测试锁定 `SENSITIVE_ENV_VAR_NAMES` 覆盖 `@earendil-works/pi-ai` 内置凭据变量，并在每日 GC 清理超过 50 MiB 且满 24 小时的已结算 `events.jsonl`。新增跨月去重的 `UsageLedger.recordStrict`，对 `TaskLane` 单工位读失败做退避隔离，消除 `reconcileTaskState` / `TaskLane.maintain` 冗余读盘并清理死代码。

## [0.9.8-beta.2] - 2026-12-24

### 不兼容变更与升级说明

- **统一配置文件 `config.jsonc` 与独立的 `state/webapi/keys.json`。** 将原 `channel.json`、`settings.json`、`tools.json`、`security.json` 合并为单一 `~/.pipiclaw/config.jsonc`（7 个扁平分段：`model`、`channels`、`tools`、`security`、`delegation`、`memoryMaintenance`、`logging`，原生支持 JSONC 注释与尾随逗号），并将 Web API 访问密钥哈希迁至 `state/webapi/keys.json`（权限 `0600`，热重载不触碰 `config.jsonc`）。升级已有实例时若仅存在旧文件而缺失 `config.jsonc`，启动会安全拒绝；请按 **[AI Agent 配置迁移指南](docs/migrations/config-jsonc-agent-guide.md)**（可直接交给你的 AI Agent 执行）完成备份、映射与 `pipiclaw doctor` 验收。
- **配置瘦身与默认行为调整。** 移除低价值与历史调优键（`compaction`/`retry` 恒开、`tui.responseMode` 移至 `pipiclaw tui --final` 与 `Ctrl-O`、`tools.bashInterceptor`/`subagentInline`/`rtk`、`tools.web` 数值阈值、`security` 的 `resolveSymlinks`/`blockObfuscation`/`maxRedirects`/`audit.logFile`、`dingtalk` 的 `stateDir`/`cardAutoLayout` 等），`dingtalk.busyMessageDefault` 统一为 `"steer" | "followup"`；联网工具默认开启（`tools.web.enabled: true`），`PIPICLAW_PROXY` 统一覆盖大模型与网页工具（需要网页工具显式绕过代理时设 `tools.web.proxy: "direct"`）；未显式声明 `tools:` 的内置子智能体默认工具收紧为无 shell 的 `["read", "grep", "glob"]`；安全审计日志固定迁至 `state/logs/security.jsonl`（10 MiB × 5 轮转，`0600`）。

### 新增

- **TypeBox 配置 Schema SSOT、离线编辑器补全、保注释 JSONC 写入与 `pipiclaw doctor`。** 新增 `src/config/schema.ts` 作为配置单一事实源并生成 `schemas/config.schema.json`（启动时自动同步至 `state/config.schema.json`，由 `npm run arch` 守护防漂移）；`pipiclaw auth login`、`/model --default`、`/thinking --default` 通过 `jsonc-parser` 原位更新 `config.jsonc` 且保留注释；新增只读离线体检命令 `pipiclaw doctor [--json]`（一站式检查 Node、配置、权限、模型凭据、代理、联网、渠道、安全边界、外部 CLI 与守护锁）。
- **开箱即用内置只读侦察角色（`scout` / `web-scout`）与外部 CLI 模板引导。** 默认内置无 shell 只读角色 `scout`（代码库侦察）与 `web-scout`（联网资料侦察，随 `tools.web.enabled` 显隐），支持在 `workspace/sub-agents/<name>.md` 覆写或 `enabled: false` 关闭；新增 `pipiclaw subagents list|init [names...] [--all-detected] [--force]`、`pipiclaw auth login` 登录第二个供应商时一键引导设置 `model.fallback`，并在 `pipiclaw start` 与 `/reload` 中主动展示配置告警。
- **`pi-cli` 外部委派适配器与长程任务单文件回归自动修复。** 新增基于 `@earendil-works/pi-coding-agent` JSON 模式的 `pi-cli` 外部委派适配器与 `pi-main`/`pi-review` 角色模板；外部委派自动回填真实解析模型 ID 供用量账本与 `/subagents show` 归因；长程任务支持无人值守的单文件回归自动修复。

### 变更

- **开箱即进入良好运行状态的默认配置优化。** 重写初始中文工作区模板（`SOUL.md`/`AGENTS.md`/`MEMORY.md`/`ENVIRONMENT.md`，未改动模板自动跳过注入与索引）；联网搜索省略 `provider` 时按 `PARALLEL_API_KEY` > `TAVILY_API_KEY` > `JINA_API_KEY` > `duckduckgo` 自动升级并自动附带 `duckduckgo` 备源；`networkGuard` 新增代理共存模式（经显式代理时跳过本机 DNS 以兼容 Clash/Surge fake-IP，同时继续拦截非法协议、`localhost`、云元数据与字面私网 IP）；钉钉凭据与网页搜索 `apiKey` 统一支持 `"$ENV_VAR"` / `"${ENV_VAR}"` 环境变量插值；移除 `ANTHROPIC_API_KEY` 的历史硬编码特判，并新增按用户语言回复规则。
- **升级 Pi SDK 至 `1.10.0`、批量工具并发执行与配置文档重组。** 同步升级四个 `@earendil-works/pi-*` 依赖至 `1.10.0` 并移除 1.9.1 临时绕过代码；取消 `bash`/`edit`/`write` 串行阻塞并引入 FIFO 访问门（`tools/access-gate.ts`），使独立只读与 `bash` 工具并发执行而仅对 `edit`/`write` 保持排他顺序；按实操优先级重组配置文档并新增 AI Agent 配置迁移手册。

### 修复

- **修复配置自相矛盾与边界缺陷。** 修复 `web_fetch` 图片下载上限被文本 `maxResponseBytes` 误卡、顶层 `security.enabled: false` 未同步停用 `networkGuard`、`workspace/MEMORY.md` 初始模板未跳过注入，以及 `tools.web.enable` 拼写告警与未知字段诊断。
- **加固运行时可靠性、日志脱敏、外部委派解析与用量核算。** 严格串行化启动传输就绪与持久调度消费、停机排空 `TaskLane`、Web API 主动推送原子落盘与逐行流式恢复；收紧调试落盘（`PIPICLAW_DEBUG=1`）与日志敏感字段脱敏；`UsageLedger.recordStrict` 跨月去重并隔离单工位任务扫描失败；外部委派改用 O(1) 流式日志解析、Linux 单调 `/proc/<pid>/stat` 启动 ticks 与统一 `follow_up` 会话核验。

## [0.9.8-beta.1] - 2026-12-13

### 新增

- **钉钉受信群白名单（`allowFromGroup`）与未授权群日志定位信息。** 在 `channel.json` 的 `dingtalk` 段新增可选 `allowFromGroup`（模板默认 `[]`）以配置受信群原生 `conversationId`（`cid...`）。单聊仅校验 `allowFrom`，群聊满足 `allowFrom`（受信个人）或 `allowFromGroup`（受信群）任一即放行；`dingtalk.message.unauthorized` 日志新增 `messageType`（`dm`/`group`），群聊额外输出 `conversationId` 与 `conversationTitle` 方便快速配置。
- **钉钉入站表情回应状态指示（`ReactionController`）。** 收到已授权入站消息后通过 `/v1.0/robot/emotion/reply` 自动贴上 `🤔思考中` 表情，并在回合完成、`[SILENT]`、中断、丢弃、并入（steer）结算或优雅停机时自动撤回；按 `msgId` 串行化并支持按会话类型区分的 `403` 熔断。
- **文档链接、`AGENTS.md` 体积、手册命令与代码注释守卫。** 扩展 `scripts/check-architecture.mjs` 校验现存文档中的 `.ts`/`.mjs` 引用与相对 Markdown 链接、强制 `AGENTS.md` ≤ 20 KiB，并禁止在 `src/` 注释中残留历史 spec/review 标签；扩展 `test/playbooks.test.ts` 校验 `task-modes` 列与 `src/playbooks/*.md` 中出现的斜杠命令合法性。

### 变更

- **严格 fail-closed 的钉钉白名单校验。** `allowFrom` 与 `allowFromGroup` 统一采用 `[]` = 不放行、`["*"]` = 全部放行（缺失发送者或群 ID 的畸形帧永不匹配 `"*"`）。若两项同时为空或省略、保留 `your-*` 占位值、填写纯空白项列表或误贴 `dingtalk:dm:` / `dingtalk:group:` 频道前缀，启动时直接拒绝并给出提示。
- **钉钉过程反馈改版：表情回应 + 按需滚动全量过程卡。** 移除单聊开局等待卡、`dingtalk.responseMode` 与 `dingtalk.groupResponseMode`（`src/dingtalk/response-mode.ts`）。群聊不再创建 AI 过程卡；单聊仅在工具/工作持续 1.2s 或持续思考（`reasoning.delta`）4.5s 后按需创建过程卡，以严格 `isFull: true` 全量帧推送定高滚动快照（标题 + 最近 5 条活动 + 最新思考行，≤ 1 KiB），所有最终答复与错误均以普通 Markdown 消息投递。
- **升级 Pi SDK 至 1.9.1 并对齐默认模型排序。** 同步升级四个 `@earendil-works/pi-*` 直接依赖至 `1.9.1`，适配提示词 `<model>` 段与 Google AI Ultra OAuth 环境变量凭据（`PIPICLAW_GOOGLE_AI_ULTRA_CLIENT_ID` / `PIPICLAW_GOOGLE_AI_ULTRA_CLIENT_SECRET`），默认模型选取与 `/model` 多候选消歧按最低 `rank` 优先。详见[升级说明](docs/migrations/sdk-upgrades.md)。
- **文档事实校准与源码注释清理。** 精简 `AGENTS.md` 至预算内，校准 `docs/`、`src/playbooks/` 与 `dev-docs/architecture.md` 的事实漂移，确立 `dev-docs/specs/` 落地后 7 天归档窗口，并清理过期或考古式源码注释。

## [0.9.7] - 2026-12-11

0.9.7 beta 系列的正式版。以下按相对 0.9.6 的最终行为汇总（含 beta.2 之后的终端打磨与 GA 安全/稳定性收口），详细历史保留在各 beta 条目中。

### 新增

- **内置后台守护进程管理命令（`start`、`stop`、`restart`、`status`）。** `pipiclaw start` 以脱离终端方式启动后台守护进程，标准输出与错误日志写入 `state/logs/daemon.log`（权限 `0600`，`start`/`restart` 启动前超过 10 MiB 自动轮转为 `daemon.log.1`），并通过一次性 IPC 就绪握手即时暴露配置/端口故障与模型凭据缺失告警；`pipiclaw stop`（支持 `--force`）、`restart` 与 `status` 基于 `state/daemon.lock`（记录运行模式、CLI 版本、系统 `lstart` 与 Linux 单调 `/proc/<pid>/stat` 启动 ticks）安全管理进程，拒绝误杀交互式 TUI、容器 PID 1、远端主机锁或复用的 PID。前台 `pipiclaw [run]` 保持不变供 systemd/pm2/supervisor 托管，`--help` / `--version` 及守护子命令不加载重型运行时模块即可秒返。
- **钉钉群主动发言与真实 `@` 成员、跨群 `send_media` 与群聊独立 `dingtalk.groupResponseMode`（Spec 077）。** 新增传输中立的 `GroupMessenger` 端口与 `send_group_message` 工具（绝不暴露 `@所有人`），启用钉钉后覆盖单聊、群聊、连接 daemon 的 TUI、定时事件与长程任务（TaskLane），并对带 `allowedDesks` 工位限制的 Web API Key 按允许工位严格隔离。钉钉入站持久化 `sessionWebhook` 元数据（`conversations.json` 权限 `0600`，带过期上限与乱序防覆盖），带 `@` 成员时按 `sessionWebhook → 独立一次性 AI 卡片（imGroupOpenDeliverModel.atUserIds）→ 普通群消息降级` 三层路由并如实回报 `mentionsDelivered`，同步归档目标群 `log.jsonl`。`send_media` 支持传入已知群 `channelId` 跨群发送工作区附件；`dingtalk.groupResponseMode` 支持为工作群单独配置展示模式。
- **单通道图片自动缩放、轻量终端控制台体验打磨与 Pi SDK 1.8 诊断。** 全面接入 Pi SDK 1.8 能力：在 `read`、`web_fetch` 与入站附件统一走单次 Worker 隔离缩放（`prepareImageForModel`，关闭 SDK 重复 `autoResize`），附魔数 MIME 识别与缩放尺寸说明；交互式 TUI 支持 `Ctrl+Z` / `SIGTSTP` 挂起恢复、OSC 7501/7577 协议、内置/会话控制命令隔离 `control` 流、持久化输入历史、续接近期对话回显、动态状态栏与耗时旋转提示、轻量代码高亮、`/clear`（`Ctrl-L`）、后台服务重连恢复，以及流式 `pipiclaw tui --print`（支持 `SIGINT` 退出码 `130` 中断）；接入 `Usage.cost.totalFromProvider` 费用校准、`onResponse` 4xx/5xx 供应商响应诊断与隐匿推理日志。

### 变更

- **群聊延迟建卡、语义 `[SILENT]` 先验与自动 `@` 提问人（Spec 078）。** 仅单聊保留开局快速等待卡；钉钉群聊延迟至实质工具进度出现 1.2s 后建卡（跳过纯 `reasoning`、`send_group_message` 与 `send_media` 建卡），无进度直接回复走普通消息并自动 `@` 提问人，模型判定无需回复输出 `[SILENT]` 时零卡片零消息残留。群聊入站提取引用机器人与同消息其他 `@` 成员信号注入 `<runtime_turn_context>` 四象限先验，引用截断上限放宽至 1,000 字符并附原发送者信息，抑制群内常规委派过程通知与隐式忙时并入回执。
- **重组内置运行时手册、明确双主力渠道定位并增强 `/status`。** 合并 `runtime-orientation.md` 与 `event-scheduling.md`，新增 `runtime-cleanup.md` 与 `outbound-group.md`，深化各手册内容同时将所有真实会话常驻提示词预算收口至 700u 以内（全量聊天工具 Schema ≤ 2,900u）；明确钉钉与 OpenAI Responses Web API 为两大主力渠道、`pipiclaw tui` 为小而精伴生终端控制台；`/status` 新增其他工位活跃后台任务提示，同步对齐 `README.md`、`README.en.md` 与 `docs/` 文档（含钉钉宽屏 AI 卡片配置说明）。

### 修复

- **安全守卫、权限边界与多媒体防护。** 修复 `command-guard` 的 `hasRecursiveFlag()` 漏判组合大写参数 `rm -Rf` / `rm -fR` 的绕过缺陷；对受 `allowedDesks` 约束的 Web API Key 限制 `GroupMessenger`（`listGroups`/`send`/`sendMedia`）访问范围；封堵 `send_group_message` 与 `sendGroupCard` 的 `@ALL` / `all` 及加密 ID（`$:...`）绕过；修正跨群 `send_media` 路径守卫审计日志的来源频道归属；加固 `web_fetch` 与 `read` 对 SVG/伪装 MIME（如 HTML 冒充 PNG）及超限 base64 回退的拒收校验；在 `tsconfig.evals.json` 中排除 `evals/results`。
- **守护进程锁、优雅停机与进程身份可靠性。** 在 Linux 引入单调 `/proc/<pid>/stat` `starttime` ticks 并对 `lstart` 容忍 ±5s 时钟漂移，避免 NTP / WSL2 校时误判活进程（含外部委派续接）为 PID 复用；将 `pipiclaw stop` 优雅等待提升至 95s（高于 `SHUTDOWN_TOTAL_MS` 90s）；避免容器 PID 1 被误判死锁；收紧 `state/logs/`（`0700`）与 `daemon.log`（`0600`）权限、明确提示残留 `.reclaim` 保护文件、保护 IPC 断连异常与 UTF-8 尾部日志截断。
- **钉钉群格式、延迟建卡边界、终端流式与 Pi 1.8 重载。** 重写 `@mention` 格式化器为单遍最长优先且避开代码块/邮箱/包名与单行块级 Markdown 破坏；杜绝外部成员无 `senderStaffId` 时泄露 `$:LWCP_v1:$...` 或 `@Unknown`；为 `finalizeCard` 群重试补齐 `cardCreationAttempted` 防重发；修复空答复定时漏卡、`[SILENT]` 误判/漏判、任务会话误提示 `[SILENT]`、`send_group_message` 丢失 `title` 及失效 `sessionWebhook` 及时清理；修复 TUI `--print` `SIGINT` 退出码 `130`、WS 协议错重复提示、`/skill:*` 误走控制流、`--quiet` 关机杂音，以及 `SessionHost` 在 `agent_settled` 刷出延后重载与 `SessionResourceGate` 排空竞态。
- **资源重载、凭据诊断与架构基线清零。** 流式输出/压缩期间延后 `SessionResourceGate` 重载，在 `pipiclaw auth status` 与登录列表中清晰标示未解析的存储 `!command` 凭据，自动推导可读钉钉 Markdown 预览标题并消除群聊不支持媒体公开刷屏；拆分 `src/subagents/run-restore.ts` 与 `src/runtime/daemon-lock.ts`，将架构检查基线清零至 `0 R1 / 0 R2 / 0 R3`。

## [0.9.7-beta.2] - 2026-12-10

### 新增

- **钉钉群主动发言与真实 `@` 成员（Spec 077）。** 新增传输中立的 `GroupMessenger` 端口与单一工具 `send_group_message`（不暴露 `@所有人`），启用钉钉后自动覆盖单聊、群聊、连接 daemon 的终端 TUI、定时事件与长程任务（TaskLane）。钉钉入站自动持久化 `sessionWebhook` 元数据（`conversations.json` 权限 `0600`），带 `@` 成员时按 `sessionWebhook → 独立一次性 AI 卡片（imGroupOpenDeliverModel.atUserIds，与回合进度卡隔离）→ 普通群消息降级` 三层自动路由并如实回报 `mentionsDelivered`，同步归档至目标群 `log.jsonl`，配套按需加载的 `outbound-group.md` 手册。
- **跨群附件投递（`send_media`）与群聊独立 `dingtalk.groupResponseMode`。** `send_media` 新增可选的已知群 `channelId` 参数，支持在单聊、TUI 与任务中将受 path-guard 约束的本地文件/图片直接发往已知钉钉群；`channel.json` 的 `dingtalk` 段新增可选 `groupResponseMode`（缺省继承 `responseMode`），允许工作群单独设为 `final_card_only` 而单聊保留完整流式进度。

### 变更

- **群聊延迟建卡、语义 `[SILENT]` 先验与自动 `@` 提问人（Spec 078）。** 仅单聊保留开局快速等待卡；群聊改为延迟建卡（首次建卡 1.2s 宽限且跳过 `send_group_message` 建卡）、对无工具静默回合抑制 `reasoning` 事件外发、无进度直接答复走普通消息，实现 `[SILENT]` 时零卡片零消息残留。群聊入站提取引用机器人消息（含无正文卡片占位）与同消息其他 `@` 成员信号，在 `<runtime_turn_context>` 按四象限注入先验提示；群聊发言人前缀补充 `userId`，引用消息截断上限由 300 放宽至 1,000 字符并附带原发送者 `senderNick`/`senderStaffId`；群聊正式回复自动 `@` 提问人，同时抑制群内常规委派进度/完成过程通知与隐式忙时并入回执。

### 修复

- **自动推导钉钉 Markdown 预览标题并消除群聊不支持媒体公开刷屏。** `sendPlain` 与 `sendViaSessionWebhook` 未显式传 `title` 时自动取正文首条非空语义行（剥离 Markdown 标记与代码围栏）替代通用 `"Bot"`；群聊收到无法解析的媒体帧（表情、卡片回调、合并转发等）仅记告警日志不再公开报错刷屏（单聊保留提示）。

## [0.9.7-beta.1] - 2026-12-06

### 新增

- **内置后台守护进程管理命令（`start`、`stop`、`restart`、`status`）。** `pipiclaw start` 以脱离终端方式启动后台守护进程，将标准输出与错误日志写入 `state/logs/daemon.log`（超过 10 MiB 自动轮转为 `daemon.log.1`），并通过一次性 IPC 就绪握手即时暴露配置或端口绑定错误；`pipiclaw stop`（支持 `--force`）、`restart` 与 `status` 替代手工 `nohup` / `kill`，同时保留前台 `pipiclaw [run]` 供 systemd/pm2/supervisor 托管。`state/daemon.lock` 记录运行模式（`daemon` / `embedded`）、CLI 版本与系统进程启动时间（`lstart`），防止 `stop`/`restart` 误杀交互式 TUI、远端宿主机锁或复用的 PID；入口按需延迟加载运行时模块，使 `status` 与 `stop` 毫秒级返回。
- **独立 Worker 图片缩放、TUI 挂起/恢复协议与供应商响应诊断。** 接入 Pi SDK 1.8 多项能力：在 `read`、`web_fetch` 与入站图片附件中统一启用 Worker 隔离的自动缩放（`resizeImage`）、魔数 MIME 识别与缩放尺寸说明；交互式 TUI 支持 `Ctrl+Z` / `SIGTSTP` 挂起与恢复、OSC 7501 程序状态及 OSC 7577 程序恢复（含启动早期读取 `OSC7577_TOKEN`）；按 `Usage.cost.totalFromProvider` 校准费用已知性，通过 `onResponse` 记录供应商 HTTP 4xx/5xx 响应（含 `retry-after` 与 `request-id`），并记录 OpenAI/Anthropic 隐匿推理诊断日志。

### 变更

- **重组并深化内置运行时手册与配置文档。** 将 `runtime-operations.md` 并入 `runtime-orientation.md`，将 `event-task-template.md` 与 `event-sensors.md` 合并为 `event-scheduling.md`；新增 `runtime-cleanup.md`（明确运行中后台作业控制文件 `logs/pipiclaw-job-<id>.log*` 清理红线与轻/标准/深度三档清理流程）；扩充 `runtime-files.md`、`memory-operations.md`、`learning-and-skills.md`、`task-manage.md`（四模式决策矩阵与契约反模式）、`agent-delegation.md`（12,000 字符任务简报上限与 worktree 合入步骤）、`delegation-inline.md`、`task-verify.md`、`task-recovery.md`、`background-jobs.md` 与 `outbound-media.md`，同时保持常驻目录触发器精简。在 `README.md`、`docs/quickstart.md` 与 `docs/configuration-reference.md` 补充钉钉宽屏 AI 卡片模板配置说明，并在 `docs/migrations/sdk-upgrades.md` 完善 Pi 1.6.0–1.8.0 升级说明。

### 修复

- **流式输出/压缩期间延后会话重载并清晰提示未解析的 `!command` 凭据。** 当 `AgentSession` 正在流式输出或压缩时，`SessionResourceGate` 延后执行重载并在空闲或下次提问前刷出，避免触发 Pi 1.5.1+ 对并发 `AgentSession.reload()` 的拒绝；在 `pipiclaw auth status` 与交互式登录选择器中清晰标示未解析的存储 `!command` 凭据（`configured: false, source: "stored"`）。

## [0.9.6] - 2026-12-04

0.9.6 beta 系列的正式版。以下按相对 0.9.5 的最终行为汇总（含 beta.5 之后的 GA 收口变更），详细历史保留在各 beta 条目中。

### 不兼容变更与升级说明

- **Pi SDK 1.8.0 与模型目录、默认模型更新。** 四个直接 `@earendil-works/pi-*` 依赖从 1.4.0 同步升级到 1.8.0，内置默认 Anthropic 模型从已退役的 `claude-sonnet-4-5` 切换为 `claude-sonnet-4-6`。上游移除了部分旧模型、免费模型与 batch 条目，OpenRouter 的 `~anthropic/claude-*-latest` 别名改走 Anthropic Messages，OpenAI Chat Completions 在无当前工具时默认省略 `tools` 字段（旧版网关需设置 `compat.requiresToolsWithToolHistory: true`）。升级前请核对模型引用与自建网关路由，见[升级说明](docs/migrations/sdk-upgrades.md)。
- **汇报频道离开工位后，后台工作继续推进。** 未暂停的任务以及会派生任务的定时事件，在无频道绑定的工位上仍会继续执行，不再冻结至重新绑定。汇报、提问与结项回执会留在 `tasks/.delivery/` 中，待原频道重新绑定或在目标频道执行 `/tasks adopt <id>` 后按序送达；当对应渠道关闭、汇报频道缺失或工位已归档时仍会停止执行。
- **`settings.json` 中 `tui.responseMode` 需显式替换旧枚举值。** `tui.responseMode` 现仅接受 `"progress" | "final"`。升级已有实例时，请将旧配置中的 `"final_card_only"` 显式替换为 `"final"`（保留旧值会触发启动告警并回落到 `"progress"`，导致行为反转）；将 `"full_progress_then_plain_final"` 或 `"rolling_progress_then_plain_final"` 替换为 `"progress"` 或直接删掉该键。交互式 TUI 启动时现也会在顶部提示中展示 `settings.json` 配置告警。
- **退役旧配置项并收紧钉钉 `allowFrom` 校验。** 退役 `tools.web.fetch.preferJina`、`tools.rtk` 与 `sessionSearch.summarizeWithModel`（残留配置会在启动时发出告警并忽略）。`web_fetch` 改为始终直连优先，开启 `tools.web.fetch.enableJinaFallback` 时在同一 `tools.web.fetch.timeoutMs` 预算内（直连最多 2/3，剩余给降级）尝试一次 Jina Reader 降级，降级失败时保留直连原始错误。钉钉 `allowFrom` 现会拒绝非数组、非字符串或仅含空白项的列表，不再静默放行全员（仅在确需向应用可见范围全员开放时显式设为 `[]`）。

### 新增

- **高杠杆任务模式与指标优化运行时（`standard`、`optimize`、`compete`、`evolve`）。** 任务支持扁平四模式，配套按需加载的运行手册（`task-optimize.md`、`task-compete.md`、`task-evolve.md`）、模式化步骤简报与 `/tasks show` 进度摘要。`optimize` 任务在独立 Git 工作树（`pipiclaw/opt/<id>`）内试错，每次评测前校验 `immutablePaths` SHA-256 与可选 `mutablePaths`，通过隔离临时索引与 `git commit-tree` 提交候选树（确保未跟踪评测产物不会污染获胜提交），以 `tasks/<id>.experiments.jsonl` 作为单次试错的唯一提交点并支持启动与试错前崩溃对账及 `/tasks doctor` 漂移检测，首次触达平台期自动触发一次换方向探索（`PIVOT_REQUIRED`），二次平台期或连续评测异常则硬暂停交用户裁决。周期事件任务模板支持 `standard`、`compete`、`evolve`（拒绝 `optimize`）。
- **历史对话与记忆全文检索（SQLite FTS5）。** 每个工位维护独立的 SQLite FTS5 增量索引（`state/search-index/<desk>.sqlite`，删除或结构升级后自动重建），覆盖会话文件、轮转日志、归档任务、长期记忆、工作日记与工作区背景。`session_search` 与 `memory_search` 支持英文词项与汉字/假名二元组 BM25 排序、出处标注、过期过滤，以及保留同会话与发言人出处的镜像文件去重。`task_list` 同步支持 `includeArchived` 与 `query`。
- **托管 Git worktree、检出读写租约与 `antigravity-cli` 外部委派。** 委派可设 `worktree: true`，在托管分支 `pipiclaw/<runId>` 上工作并跨 `follow_up` 沿用，自动清理无改动或已合并的工作树；`purpose: "verify"` 持有共享读租约，写委派持有独占写租约，主会话 `write`/`edit` 遵守租约边界。外部角色支持声明 `harness: antigravity-cli`（`agy`），外部运行提供结构化执行摘要、活动轨迹、头尾截断摘要、失败时的部分输出与改动汇总，以及结构化失败分级（`auth_required`、`quota_exceeded`、`invalid_model`、`resume_rejected`、`transient_upstream`、`schema_drift`、`timeout`、`runtime_error`）。
- **多仓库工位体验与本机优先的 Web API / TUI。** 新增 `pipiclaw tui --here`、`--cwd <目录>`、`/desk new <名字> [cwd]`、`/desk cwd [path|--reset]` 与 `/desk archive` / `/desk unarchive`。新建 app home 默认启用本机 Unix socket Web API（TCP 需通过 `pipiclaw webapi key` 按需开启，钉钉默认关闭），在 TTY 首次运行且缺少模型凭据时引导登录。Web API 与终端支持正文与推理增量流式输出以及 WebSocket `response.cancel`。
- **Parallel 网页搜索、原子批量编辑与更丰富的钉钉媒体支持。** `web_search` 新增 Parallel 原生搜索与原时限内的一次供应商后备尝试。`edit` 支持单快照原子多处替换、歧义行号提示与非阻塞未读/外部变更提示。钉钉支持语音转写（`[语音转写]` 及音频落盘兜底）、20 MB 文件收发（`inbox/` 与 `send_media`）、引用回复与不支持的富媒体提示。

### 变更

- **收紧默认配置并精简初始模板。** 精简首次生成的 `channel.json`、`settings.json` 与 `tools.json` 模板以由代码统一持有默认值：`delegation.notices` 默认调整为 `"settled"`，`tools.bashInterceptor.enabled` 默认关闭（并将 `find` 规则收窄为纯 `find <dir> -name <pattern>`），`security.json` 的 `networkGuard.enabled` 统一默认为 `false`，`tools.tasks.enabled` 关闭时 `EventsWatcher` 同步拦截任务模板事件；停止写入未读取的顶层 `state/webapi/responses.jsonl` 索引。
- **收紧提示词预算、会话缓存与工具边界。** 拆分固定运行时提示词与按需运行手册目录预算并按任务模式过滤手册加载；新增轻量只读角色 `pi-scout`；提升聊天与内置子代理的会话缓存复用（`/context` 展示缓存用量）并优化同事式外部委派交接；`grep` 优先使用 ripgrep、`glob` 支持分页、`bash` 最多内联末尾 30 KiB / 1,000 行，子代理示例直接置于 `examples/sub-agents/` 下。
- **记忆长期性与文档体系升级。** 记忆反思将临时状态沉淀至工作日记，按来源锚点校验长期记忆中的标识符（`memory/anchors.ts`），自动消化新归档任务并在首轮补入近期日记。围绕[快速开始](docs/quickstart.md)、`docs/migrations/`、[高杠杆实战系列](docs/leverage/README.md)（001–008）与贡献者资料 [dev-docs/](dev-docs/README.md) 重整文档体系。
- **安全与依赖更新。** 升级 `ws`（8.23.1）、`@fastify/websocket`（11.3.8）、`fastify`、`follow-redirects`、`vitest` 及 Pi SDK 传递依赖，清零 `npm audit` 安全漏洞。

### 修复

- **认证、控制面与安全守卫边界。** 统一聊天、任务、内部子代理、记忆与压缩的请求时 API key、请求头、端点覆盖与供应商环境解析；关机在总时限内等待进行中的 OAuth 刷新落盘再释放 `daemon.lock`。禁止模型读写 app home 下的控制面配置、`state/` 及外部 CLI 凭据文件；阻止 Jina Reader 绕过网络守卫；通过词法解析校验 shell 实际执行位置，并将静态解析拒绝作为可恢复工具错误返回。
- **任务车道、`optimize` 崩溃恢复与工位一致性。** 执行耗时 `evalCommand` 前释放 `withTaskMutation` 锁，聊天侧结项时自动收尾优化工作树，隔离优化工作树的读写租约边界，在启动与试错前对账 Git/账本/任务状态漂移，将守卫暂停回执经 `tasks/.delivery/` 持久化投递，并确保 `bash`、后台作业与事件 `preAction` 一致运行在工位 `cwd`。
- **外部委派、事件、历史检索与 CLI 体验。** 续接外部运行时校验实际返回的会话 ID（`expectedSessionId`），加固后台进程组（`pgid`/`lstart`）与僵尸进程清理，Git 检查失败时保护工作树，修复 `cursor-cli`/`exec` 检查委派的 thinking 参数与带 Markdown 修饰的 `VERDICT` 解析，串行化事件重载消除定时器泄漏，推迟 FTS5 索引文件 EOF 状态提交，修复 `session_search` 跨会话与发言人出处去重（索引结构 v3），并在启动前直接拒绝空输入的 `pipiclaw tui --print` 同时保持 `--print` 标准输出无引导杂音。

## [0.9.6-beta.5] - 2026-12-02

### 新增

- **高杠杆任务模式与指标优化运行时（`standard`、`optimize`、`compete`、`evolve`）。** 任务现支持扁平四模式，配套按需加载的运行手册（`task-optimize.md`、`task-compete.md`、`task-evolve.md`）、带模式引导的步骤简报与 `/tasks show` 中文进度摘要。`optimize`（指标优化）任务在独立 Git 工作树（`pipiclaw/opt/<id>`）内试错，每次 `task_trial` 评测前校验 `immutablePaths` SHA-256 与可选 `mutablePaths` 白名单，按双通道标准 JSON 协议（`PIPICLAW_EVAL_OUTPUT` 优先或 stdout 末行）解析结果，原子 Keep 提交或 Revert 回滚并原子归档 `tasks/<id>.experiments.jsonl`，首次触达平台期自动触发一次换方向探索（`PIVOT_REQUIRED`），二次触达平台期或连续评测异常则硬暂停交用户裁决。
- **复利工作法指南与 `agy-high` 示例角色。** 新增[从线性复制到复利进化](docs/leverage/006-from-linear-to-compounding.md)实战文章及 `agy-high` 外部子代理示例模板。

### 变更

- **周期事件任务模板支持 `mode`。** `event_manage` 支持为任务模板配置 `task.mode`（`standard`、`compete`、`evolve`），并在解析与准入层拒绝定时模板使用 `optimize`，确保指标优化任务始终通过聊天 `task_create` 完成基线预检。
- **更新子代理示例模板预设。** 更新 `agy-high`、`agy-main`、`codex-review` 及示例文档中的默认模型预设。

## [0.9.6-beta.4] - 2026-12-01

### 新增

- **外部子代理执行摘要与高保真诊断。** 完成唤醒、任务结算、`subagent_run op=show` 与 `/subagents show` 现附带运行时观测的执行摘要、近期活动轨迹、头尾智能截断摘要，并在写运行失败或超时时同样保留部分输出与工作区变更摘要。
- **外部委派结构化失败分级。** 外部运行按 `auth_required`、`quota_exceeded`、`invalid_model`、`resume_rejected`、`transient_upstream`、`schema_drift`、`timeout`、`runtime_error` 分类，区分启动前无副作用失败，并自动拦截无效的 `follow_up` 续接。

### 变更

- **同事式外部委派与精简信封。** 非 Claude 外部 harness 将任务置顶于角色说明之前，运行时附注随任务语种自适应，`follow_up` 省略重复模板并保持 `purpose=verify` 推理档，子代理目录展示结构化能力标签。
- **对齐并精简内置运行时指南（Playbooks）。** 修正附件大小与钉钉格式限制说明、修复跨手册悬空/错指引用，补齐外部失败分级与托管 worktree 检视合入流程，在目录头补充相对链接读取指引，并精简 `agent-delegation.md` 与 `task-lead.md`。

### 修复

- **加固子代理、后台作业、记忆、工具与评测边界。** 加固后台进程组跟踪（`pgid`/`lstart`）与僵尸进程清理，放宽 `VERDICT` 行对常见 Markdown 修饰的解析，修复全文检索 FTS5 生命周期与任务归档摘要、`web_search` 后备策略、`grep`/`edit` 边界安全检查，以及按领域隔离的评测对照检查。

## [0.9.6-beta.3] - 2026-11-26

### 新增

- **历史对话与记忆全文检索。** 每个工位使用独立的 SQLite FTS5 增量索引，覆盖全部会话文件、轮转日志和归档任务。`session_search` 查询前同步到最后一个完整行，剥离注入上下文与推理内容，合并重复文本并保留出处。英文关键词与汉字、假名二元组使用 BM25 排序。`memory_search` 使用同一数据库检索长期记忆、全部工作日记和工作区背景，保留各自的出处并过滤过期条目。派生索引删除后自动重建。见[记忆指南](docs/memory.md#历史对话检索)。
- **Parallel 网页搜索与一次后备尝试。** `web_search` 支持 Parallel 原生搜索 API、搜索目标、关键词变体和来源过滤。结果标明实际供应商与可用的发布日期。供应商暂时故障时，可以在原请求时限内用后备供应商自己的凭据尝试一次，并保留来源过滤条件。真实空结果直接返回。见[网页工具指南](docs/tools.md#网页工具web_search--web_fetch)。
- **原子批量编辑与文件变更提示。** `edit` 支持基于同一份文件快照做多处替换，匹配歧义时给出行号，也支持用 LF 锚点匹配 CRLF 文件。任何一处找不到或区间重叠都会取消整批编辑。覆盖未读内容或外部改过的文件时，写入成功后附上提示。

### 变更

- 四个直接 Pi SDK 依赖从 1.5.0 同步升级到 1.5.2，包含工具参数校验、供应商兼容性、会话边界与终端输入修复。使用旧网关或旧模型引用的部署，请核对[升级说明](docs/migrations/sdk-upgrades.md#pi-sdk-152-升级注意事项)中的模型移除与空工具列表兼容配置。
- **记忆整理检查长期价值与标识符出处。** 反思将临时状态写入日记，长期记忆里的路径、URL、提交哈希、版本和端口须能在来源材料中找到。更新未提供详情时保留原正文，已有条目得到确认时刷新记录。新归档的任务按类型写入日记或进入反思。当天日记较短时，会话首轮可补入最近一个有记录的工作日记。
- **精简提示词并按会话复用缓存。** 聊天和内置子代理复用模型会话缓存，`/context` 展示缓存用量，外部委派续接时减少重复的角色指令。任务指南按需加载核验手册，并提供轻量只读角色 `pi-scout`。压缩后继续工作前会恢复记忆上下文和任务说明。
- **收紧工具输出与供给。** 安装 ripgrep 时优先用它执行 `grep`，结果仍按读取策略过滤。`glob` 支持分页。Bash 最多内联末尾 30 KiB 或 1,000 行，更长的输出提供文件路径。一次性 Web API 请求提供前台 Bash。内联委派会报告进度并计入当轮用量。
- 子代理角色示例直接放在 `examples/sub-agents/` 下。从安装包复制示例到工作区的脚本可改用此路径。
- 用户手册归入 [docs/](docs/README.md)，贡献者资料归入 [dev-docs/](dev-docs/README.md)。行为评测使用可重放的证据，运行前用正反例校验评分器，并按已锁定的预算执行。测试失败会给出定向重跑命令和 JSON 报告。

### 修复

- **完整传递模型请求认证。** 聊天、任务会话、内部代理、记忆辅助推理与压缩统一通过 SDK 模型运行时，在每次请求时解析 API key、请求头、端点覆盖与供应商环境。备用模型使用自己的凭据。关闭进程时，在原有总时限内等待 OAuth 刷新写入，包括请求取消后仍在进行的工作，再释放守护进程锁。认证命令与可选评测裁判退出前也会等待未完成的凭据工作。
- **保护委派工作树的检查与清理。** Git 检查失败或拒绝删除时保留工作树。运行中和续接中的委派继续保护其工作树，读写租约在重启后恢复。

## [0.9.6-beta.2] - 2026-11-17

### 不兼容变更

- **汇报频道离开工位后，后台工作继续推进。** 未暂停的任务，以及会派生任务的定时事件，在工位上仍有这类工作时继续执行，即使当前没有频道绑定到该工位。汇报、提问和结项回执留在 `tasks/.delivery/`，等原频道重新绑定，或在应接收汇报的频道执行 `/tasks adopt <id>` 后，按原顺序送达。结果不会投到别的工位。汇报频道缺失、所属渠道关闭，或工位已归档时，执行仍然停止。此前这些工作会一直冻结到原频道重新绑定，因此现在切换工位仍可能继续消耗模型。

### 新增

- **多仓库工位操作。** `pipiclaw tui --here` 打开工作目录就是当前目录的工位；没有则新建，且不会替换 `default`，也不会和同名目录的另一个检出撞车。`--cwd <目录>`、`/desk new <名字> [cwd]` 和 `/desk cwd [path|--reset]` 设置该目录；回合、任务步骤或检出写租约进行中时，`/desk cwd` 会被拒绝。手工改过的 `desk.json` 按文件戳自动重新加载，终端横幅显示当前工作目录。`/desk archive <名字>` 与 `/desk unarchive <名字>` 停用空闲工位、解开残留的 `webapi:conv_*` 终端绑定，并暂停该工位的定时事件。
- **托管 Git worktree 与检出读写租约。** 委派可设 `worktree: true`。运行时在 `<git 公共目录>/pipiclaw-worktrees/<runId>` 创建分支 `pipiclaw/<runId>`，`follow_up` 沿用同一检出，并在工具结果、运行记录、完成通知、任务结算输入和 `/subagents show` 中返回 `branch`、`headSha` 与 `changedFiles`。没有改动的工作树在结算时删除；已合并且干净的工作树在父任务关闭或 24 小时后删除。仍有未提交改动或未合并提交的工作树会保留，并在回执里写明。`purpose: "verify"` 持有共享读租约，写入委派持有独占写租约。主会话的 `write` 与 `edit` 会拒绝落在任一租约上的路径。持锁的内部执行者、工位控制面路径，以及该工作树内部的路径除外。`bash` 和 Pipiclaw 之外的进程不受这把租约约束。
- **钉钉语音、文件与引用。** 语音消息使用钉钉语音识别文本，并标为 `[语音转写]`；没有识别结果时保存音频文件。不超过 20 MB 的文件落入工位 `inbox/`。引用较早的消息时，正文前会加上截断后的引用摘要。暂不支持的富媒体类型会收到明确的中文说明，而不是没有回音。`send_media` 上限为 20 MB，发送失败时返回模型可以自行处理的错误。经卡片送达的回答会归档，事件标题会随投递带上。属于某个任务的委派通知会标明该任务。
- **Web API 与终端的增量流式输出。** 回合会送出正文和推理的增量。WebSocket 客户端可以发送 `response.cancel`。终端渲染这些增量，空闲连接会安静轮换；运行时已启动但本机 socket 不在时，会显示 `daemon.lock` 的持有者；嵌入式运行时在 `SIGHUP` 和 `SIGTERM` 时关闭。
- **首次运行即启用本机 Web API。** 新建的 app home 启用 `webapi`（本机 socket 与 `tcp: 127.0.0.1:8787`），钉钉默认关闭。会生成名为 `default` 的 bearer 密钥，明文只打印一次，落盘的是 SHA-256。已有的 `channel.json` 不会被改写。`pipiclaw webapi key` 在 home 不存在时会先创建它，`--desk` 默认 `default`。`channel.json` 里的密钥变更无需重启即可生效。在终端里第一次运行 `pipiclaw` 或 `pipiclaw tui` 且尚未配置模型凭据时，会进入登录引导；`/status` 和 `/model` 会标明这一状态，没有凭据的回合会说明如何补上。端口冲突或不支持的 Node.js 版本会在启动时直接报错。
- **找回已完成的任务。** `task_list` 支持 `includeArchived` 和 `query`。`session_search` 会索引已归档任务文件及其汇报、提问、消息和结项摘要；有查询词时不再在打分前丢弃文本块。

### 变更

- 静态命令解析器无法接受的命令，会作为模型可自行改正的拒绝返回，不再当成面向用户的安全告警。`stat`、`file`、`du`、`diff`、`jq`、`sha256sum` 和 `md5sum` 可以在与 `ls`、`cat` 相同的安全参数位置使用通配符。
- 任务车道等待步骤停止的时间为 15 秒。被隔离的步骤会释放 runner，因此 `/tasks resume` 可以开一个干净会话继续。归档任务时删除 `tasks/.sessions/<id>.jsonl`。任务会话的压缩提示不再建议 `/compact` 或 `/new`。
- 事件历史在 2 MiB 时轮转，保留两份归档，读取时跨这些文件。持久化唤醒按 `createdAt` 从早到晚排空，过期的死信会被删除。同一窗口里多次聊天委派完成会合并成一条通知。
- 用户与运维文档围绕[快速开始](docs/quickstart.md)重排，包括不接钉钉的本机用法、`--here` / `--cwd`、工位归档、`/tasks adopt` 和 worktree 租约。迁移说明与 Pi SDK 升级说明位于 `docs/migrations/`。

### 修复

- **Shell、后台作业和事件传感器使用工位工作目录。** `bash`（含 `async: true`）和事件 `preAction` 在工位 `cwd` 中执行，与文件工具相同。`/desk cwd` 变更后会刷新已缓存的 runner。`DeskJobManager.list()` 一次批量探测作业状态。
- **模型不能读取或改写控制面。** app home（含自定义 `PIPICLAW_HOME`）下的 `auth.json`、`channel.json`、`security.json`、`models.json`、`tools.json`、`settings.json` 和 `state/` 禁止读取和写入。`workspace/` 仍可使用。`~/.claude/.credentials.json` 与 `~/.codex/auth.json` 按密钥处理。这些文件请在宿主机上修改。
- **Jina 抓取不能绕过网络守卫。** 被守卫拒绝的目标不会再经 `r.jina.ai` 重试，无论是直接走 Jina 还是作为回退。
- **`cursor-cli` 与 `exec` 的检查委派不再注入 `thinkingLevel: medium`。** Cursor 收到的 `model: auto` 不带 effort 后缀，检查委派不会在启动时失败。
- **事件重载不再泄漏定时器。** 同一事件文件的加载串行进行，被替换的 cron 或 timer 会先停止。`event_manage` 的 show 与 update 会保留自定义的 `preAction` 超时，字段写成 `timeout` 或 `timeoutMs` 都可以。`/events list` 会显示命令守卫失败，以及事件旁的 `.error.txt`。
- 一次性 Web API runner 会先移出池子再释放，后续回合不会被释放两次。损坏的任务投递记录只挡住该任务。被隔离的步骤在结算时不会写下 `/tasks resume` 清不掉的暂停。

## [0.9.6-beta.1] - 2026-11-15

### 不兼容变更

- **Pi SDK 1.5.0 模型目录与请求路由。** 移除部分旧模型、免费模型和 batch 模型条目；OpenRouter 的 `~anthropic/claude-*-latest` 别名改用 Anthropic Messages。升级前核对自建网关路由，以及默认、备用和内部子代理模型配置，见[升级说明](docs/migrations/sdk-upgrades.md#pi-sdk-150-升级注意事项)。

### 新增

- **外部执行器 `antigravity-cli`（spec 068）。** 外部角色可声明 `harness: antigravity-cli`，通过 `--output-format stream-json` 委派 Google Antigravity CLI（`agy`），支持 `--model`、`--effort` 与 `--conversation <id>` 续接、结构化步骤与子智能体进度标注及 token 用量记账，并提供 `agy-main.md` 示例条目。

### 变更

- 四个直接 Pi SDK 依赖从 1.4.0 同步升级到 1.5.0，获得大工具调用增量解析、会话写入失败回滚、提供方兼容性和终端渲染修复。保留现有 TypeBox 工具定义与部分写入隔离；OpenRouter 成本合计可采用提供方报告的计费金额，分项仍为估算。
- 子代理示例收敛为能力条目（移除岗位模板与 `scout.md`），并细化运行指南中的委派选型边界、跨回合立项条件、增量步骤记录、检查证据复用与记忆适用范围核对。
- 升级 Fastify、follow-redirects 与 Vitest 相关依赖，清理 `npm audit` 漏洞。

### 修复

- **外部委派续接校验实际返回的会话 ID。** 续接运行持久化 `expectedSessionId`（含重启接管恢复），若 CLI 在原会话失效时静默新建会话而非续接请求会话，结算将明确判为失败。
- **加固命令守卫、记忆反思、持久化恢复与关机收尾。** 命令守卫通过词法解析识别跨行注释、引号、管道、后台执行、子 shell、命令替换、赋值与重定向中的实际执行位置，对未知或动态语法保守拒绝；记忆反思在删除阶段保护实际存活的替换目标；任务汇报投递与持久化唤醒按单条记录隔离损坏文件并保持同任务汇报顺序；停止看门狗按回合代次（generation）隔离迟到清理；关机限制中止等待时间并在写入未静止时保留 daemon 锁直到进程退出。

## [0.9.5] - 2026-11-08

0.9.5 beta 系列的正式版。以下按相对 0.9.4 的最终行为汇总，详细历史保留在各 beta 条目中。

### 不兼容变更

- **工位与渠道配置取代按频道组织的布局。** 一个助手在具名工位之间共享 workspace 的身份与规则，工位位于 `workspace/desk-<名字>/`，频道通过 `desk-bindings.json` 绑定。新的获准钉钉会话使用 `default`，终端未指定 `--desk` 时也打开它。`channel.json` 改为各有 `enabled` 开关的 `dingtalk` / `webapi` 两段，频道 id 带渠道前缀，每个 app home 只由一个运行时管理。移除 `/project` 和 `security.json` 的 `projectAccess`；`desk.json` 可设置绝对路径的自定义 `cwd`。
- **任务独立于聊天执行。** 每个执行中的任务在后台任务车道里拥有自己的 runner 和会话。运行时根据实际工作、提问与时间推导任务状态；移除旧等待票、`task_step_end`、`task_update`、`/tasks steer` 和 `/tasks reply`。改用 `/tasks msg`、`/tasks pause`、`/tasks resume` 和 `/tasks cancel`；`/stop` 只停聊天。任务中发起的委派与作业将结果直接送回该任务。
- **既有数据需要离线升级。** 停止全部运行时并完整备份 app home，再按实际源格式阅读[工位](docs/migrations/desk-migration.md)、[渠道](docs/migrations/channel-migration.md)与[任务](docs/migrations/task-migration.md)迁移说明。运行时只读当前格式，不会自动迁移旧数据。公开导出名保持稳定，但频道类型与构造参数有变化，详见 beta.3。
- **提供方调整。** 移除 Brave 搜索，默认改用 DuckDuckGo。四个直接 Pi SDK 依赖升级到 1.4.0；`kimi-coding` 改用 OpenAI Chat Completions，自定义地址必须包含 `/v1`。请核对[搜索迁移说明](docs/migrations/channel-migration.md#调整网页搜索配置)与 [Pi 升级说明](docs/migrations/sdk-upgrades.md#pi-sdk-140-升级注意事项)。

### 新增

- **Web API 与共享运行时的终端。** OpenAI Responses 形状的 HTTP / WebSocket API 支持流式、后台响应、取消、会话和执行中追加指示，提供本机 socket、需鉴权的 TCP、CORS 与按 key 限流。`pipiclaw tui` 连接 daemon，或启动内嵌运行时；`--new` 新建会话。见 [Web API 指南](docs/webapi.md)。
- **Cursor CLI 委派与共享技能。** 外部角色支持 `harness: cursor-cli`，提供 `cursor-high` 和 `cursor-main` 示例。技能从 `workspace/skills/` 与 `~/.agents/skills/` 加载，同名时有效的 workspace 技能优先；外部修改后需重新加载活动会话。

### 变更

- 委派与作业完成后及时通知所属会话或任务，不再占住聊天或任务执行；聊天委派共享 10 秒快速返回窗口。已结束的作业及输出保留 7 天，已结算的委派与运行时管理产物保留 30 天。
- 用户指南与运行指南统一到工位、任务车道、委派边界和检查方式。周期任务说明明确：旧实例暂停或等待用户时，后续轮次持续跳过，直到该实例完成或取消；补充了只读审查示例。

### 修复

- 钉钉等待卡片立即显示；进度按受控节奏追加，折叠时不重放旧更新，有进度的回合结束后将最终回答作为普通消息发送。
- 崩溃后恢复任务汇报、待答问题与未完成归档。记忆反思在部分失败后保留已提交的进度，并一致地处理显式替换和遗忘。
- Web API 取消仅影响调用方自己的响应，正常关闭时允许已接纳回合完成投递，响应链不再每轮复制整份会话；加强了权限校验、执行中追加指示、附件限额与终端会话处理。

## [0.9.5-beta.4] - 2026-11-06

### 不兼容变更

- **Pi SDK 1.4.0。** 内置 `kimi-coding` 提供方改用 OpenAI Chat Completions，自定义地址必须包含 `/v1`。升级前按新模型目录核对配置中的模型引用，见 [Pi 升级说明](docs/migrations/sdk-upgrades.md#pi-sdk-140-升级注意事项)。
- **任务在后台的任务车道里执行（spec 064）。** 任务步骤不再借用频道的回合与队列：任务干活时聊天照常回应，任务也不等聊天。每个执行中的任务有自己的 runner 和会话；每个工位最多 3 个、整个运行时最多 5 个任务同时执行，单步最长 20 分钟；外部委派卡住时会叫醒负责人，不再干等到 wall time。
- **任务状态由运行时按事实写下。** 等待票、`task_step_end`、`task_update`、`/tasks steer` 与 `/tasks reply` 全部删除。任务文件使用 `state: queued | running | waiting | paused`，`waiting` / `paused` 说明原因；回合结束即一步结束。新增聊天工具 `task_message`、`task_pause`、`task_resume`，任务会话工具 `task_report`、`task_ask`、`task_wait`；新增命令 `/tasks msg` 与 `/tasks cancel`。等用户回答不设超时。`subagent`、`subagent_inline` 与 `bash` 的 `taskId` 参数删除：任务步骤里发起的工作自动绑定该任务，聊天里发起的不绑定任何任务。
- **绑定任务的结果直接回到任务。** 绑定的委派与作业把结果写进任务记录并通知车道，不再唤醒频道。
- **升级是离线的运维工作。** 任务文件、记录、`tasks/.steer/` 与相关 dispatch 记录的格式改变，运行时只读新格式；有活动任务的 home 启动前按[任务迁移说明](docs/migrations/task-migration.md)处理。

### 新增

- **外部执行器 `cursor-cli`。** 角色可以声明 `harness: cursor-cli`，仍走现有的单次进程委派。运行时负责组装 argv、解析 `stream-json` 和标注进度；结算和续接不另起状态机。示例角色是 `cursor-high` 和 `cursor-main`。

### 变更

- 四个直接 Pi SDK 依赖从 1.2.0 同步升级到 1.4.0，获得提供方重试、模型切换和终端渲染等修复。Pipiclaw 显式保留最多 4096 tokens 的摘要输出预算（小模型继续收紧），并将损坏的工具调用参数识别为可恢复拒绝，不再显示为用户侧错误。
- `/stop` 只停聊天回合；暂停任务用 `/tasks pause`。`/status` 增加一行本工位后台任务概况。
- **委派和作业结束时不再占住回合（spec 067）。** 任务里的内部委派登记后立即返回，结果在正在执行的步骤的下一完整工具批次边界注入。普通聊天的内部委派共享 10 秒窗口，超时后转后台。被接管的外部 run 会一直观察到结束；作业一完成就通知；因频道队列满而被拒绝的投递，容量恢复后立刻重试。
- **已结束的工作保留得更久。** 已结束的后台作业及其输出从 24 小时改为保留 7 天；已结算的委派及其运行时管理产物从 7 天改为 30 天。仍从 `finishedAt` / `settledAt` 起算，读取输出或重启不会重新计时。

### 修复

- **钉钉进度立即显示且不再重复。** 等待卡片立即创建，不阻塞模型执行；快速回答直接替换等待内容。进度按受控节奏追加完整条目，不再反复重发整帧；接近卡片上限时收为最近活动，不重放旧更新。有进度的回合结束后，卡片收成一行，结论另发一条普通消息。
- **崩溃不再丢掉任务汇报或写到一半的归档。** 汇报先保存到 `tasks/.delivery/` 再发送，未得到回答的问题会重试。归档先提交快照，中途退出后下次启动接着完成，不重跑模型步骤。
- **反思不再丢掉已经提交的进度。** 部分失败之后，相同的后台新增会被跳过。显式替换先于自动删除写入，任一替换失败则推迟删除。显式遗忘与用户的要求保持一致。没有新的落盘字段或配置项。

## [0.9.5-beta.3] - 2026-10-28

### 不兼容变更

- **移除 Brave 搜索。** 默认搜索后端改为 DuckDuckGo；升级时按[迁移说明](docs/migrations/channel-migration.md#调整网页搜索配置)调整 `tools.json`。
- **渠道层与 Web API（spec 061）。** `channel.json` 改为 `dingtalk` / `webapi` 两段，各有 `enabled` 开关，至少打开一个；根级的钉钉字段不再被读取。频道 id 变为 `<渠道>:<渠道内地址>`（`dingtalk:dm:<staffId>`、`dingtalk:group:<会话 id>`、`webapi:conv_<id>`）。`src/index.ts` 的导出名不变，但 `ChannelContext` 变为结构化的回合输出（`emit(TurnEvent)` / `finish(TurnOutcome)`），`DingTalkEvent` / `DingTalkHandler` 是 `ChannelEvent` / `Ingress` 的别名，`DingTalkBot` 的构造参数改变，`BootstrapOptions` 不再有 `dingtalkConfig` / `createBot`。
- **终端成为 Web API 的客户端。** `pipiclaw tui` 通过本机 socket 连接 daemon；没有 daemon 时在本进程里启动一个只开 socket 的运行时（打开期间任务和事件也会运行，退出即关闭）。终端不再自己写工位，`tui` 频道和 `conversations/tui-N/` 取消，单工位只能开一个终端的限制随之取消；同一个 `--desk` 退出重进续上次的对话，`--new` 另开一个。终端不再拒绝 `task_create` 和 `event_manage create`。
- **一个 app home 同时只能有一个运行时进程**（`state/daemon.lock`）。
- **升级由运维离线完成。** 运行时不读旧格式的 `channel.json`、旧频道 id 和 `tui` 会话，旧版本也不能读转换后的数据；按[渠道层迁移说明](docs/migrations/channel-migration.md)在备份副本上演练后再升级。
- **工位（desk）取代 dot（spec 059、060）。** 现在只有一个助手、一个 workspace；原来的 dot 变成*工位*：一个有名字的工作范围，拥有记忆、日记、任务、事件、委派记录和工作文件。工位位于 `workspace/desk-<名字>/`（含 `desk.json`），频道绑定在 `workspace/desk-bindings.json`。命令是 `/desk`，TUI 选项是 `--desk`；不提供 `/dot`、`--dot` 别名。
- **只有一套人格。** 身份与规则只来自 workspace 的 `SOUL.md` / `AGENTS.md`；工位目录里的 `SOUL.md` / `AGENTS.md` 不再替换它们。
- **一开始就有默认工位。** 启动时初始化 `default`；新的钉钉私聊和群在第一条获准消息到来时自动绑定到它（不需要 `/desk bind`）；`pipiclaw tui` 不带 `--desk` 时固定打开 `default`。已有绑定不会被覆盖，读操作和后台唤醒也不会创建绑定。因此默认情况下所有频道共享同一份记忆、任务和事件——需要分开的内容请使用另一个工位。
- **公开的 `ChannelEvent` 类型中，`dot` 字段改为 `desk`。**
- **升级由运维离线完成。** 迁移脚本和启动时的旧布局检查都已删除；仍有 `workspace/dots/` 的 home，请先停掉所有 Pipiclaw 进程，按[迁移说明](docs/migrations/desk-migration.md)处理后再启动。

### 新增

- 技能从 `workspace/skills/` 和 `~/.agents/skills/` 加载，同名时有效的 workspace 技能优先；外部修改后需在每个活动会话中执行 `/reload`。技能内容不再因关键词被拒绝。
- Web API 在鉴权后按 key 限流，并支持浏览器通过 CORS 访问。
- **Web API**（[docs/webapi.md](docs/webapi.md)）：OpenAI Responses 形状的 HTTP 与 WebSocket 服务，官方 `openai` SDK 可直接连接——同步、流式、`background`（含续流与取消）、会话与 items、WebSocket 的 steering 与多通道；工具调用以 `mcp_call` item 呈现。默认只监听本机 socket；TCP 需要 key（`pipiclaw webapi key add|list|remove`），非 loopback 可使用 TLS 或明文（启动时会警告）；Origin / Host 校验、鉴权先于读请求体、请求与连接限额、审计日志。
- `desk.json` 可设置绝对路径 `cwd`：作为该工位里 agent 的工作目录（shell、相对路径、委派默认目录）；记忆、任务和事件仍留在工位目录。
- `task_list` 返回每个任务的投递频道；每回合的任务清单会标出汇报到其他频道的任务。
- `DELETE /v1/conversations/{id}` 结束一个 Web API 会话：解除它的工位绑定（工位不再为它做记忆维护、中断修复和任务投递），并删除它的 Response 记录；有 Response 正在执行或排队时返回 `409 conversation_busy`。

### 变更

- 取消 Web API 的 Response（cancel 端点，或调用方断开连接）只停止这个 Response 自己的回合。此前它等同于对整个会话执行 `/stop`，会丢掉其他调用方排队的消息，包括另一个终端的消息。
- 关机先关闭准入，渠道在运行中的回合收尾期间继续投递，所以在宽限期内完成的 Web API Response 会正常送达而不是被标为失败；其间新请求返回 503。
- 会话里的 Response 不再保存整段会话的副本，只记录那一轮结束时会话文件的位置，`previous_response_id` 接续时从那里重建上下文；响应链里每个请求只保存自己的输入和输出，不再在每一环重复保存全部历史。钉钉回合不再生成会话快照。
- Web API 一个请求的附件解码后合计不超过 20 MiB（单张图片或单个文件仍不超过 10 MiB），请求体上限由此推导；此前宣称的 10 张 10 MiB 图片实际放不进一个请求。
- 独立请求的工具改为明确的白名单；`task_update`、`task_close`、`task_log` 不再提供。
- 非 loopback 的明文 Web API 监听每次启动都会记录警告；发送者的默认工位不存在时会记录日志，不再静默地保持未绑定。
- 同一工位的任何频道都可以通过 `event_manage` 修改和删除该工位的事件，修改会保留事件原来的投递频道；此前投递到其他频道的事件在这里是只读的。
- 运行时手册和系统提示改为按“工位由其频道共享”来说明：记住的事实要标明是谁的；在别的频道发起的作业或委派，完成时唤醒那个频道，不会唤醒当前频道。`/desk` 的回复和 TUI 帮助不再把默认工位称作“默认助手”。

### 修复

- 排队的消息在执行时被拒绝（频道已被改绑到发送者无权使用的工位）后，频道会一直显示忙碌，直到下一个回合。
- 回合抛出异常时，输出以“完成”结束，Web API 上表现为一个空的成功 Response；现在以失败结束并给出面向用户的原因。
- 在出现过图片或文件的会话里，从命令回复接续 `previous_response_id` 会因一个调用方从未发送过的字段报 400。
- 终端：回合中输入斜杠命令后，下一条消息不再从 steer 退化为 followup；启动时只读取最新的一条 item，而不是整个会话；使用另一个终端内嵌运行时的终端，会在那个运行时退出时明确提示。
- WebSocket 的 `response.steer` 带非 user 角色时返回 `invalid_input`，不再被并入用户文本。

### 删除

- dot 改造遗留的死代码：v3 任务文件头识别和循环日志的 `note` 记录、无人调用的 run/job `runningTaskIds` 及若干未使用的辅助函数。测试不再把用量记录写进开发者真实的 app home。

## [0.9.5-beta.1] - 2026-10-18

### 不兼容变更

- **Dot（spec 058）。** 助手现在是一个 *dot*：显式创建、有名字的个体，在 `workspace/dots/<dot>/` 下拥有自己的记忆、日记、任务、定时事件、委派记录和工作文件，也是 agent 的工作目录。钉钉私聊或群只是绑定到某个 dot 的地址（`workspace/dots/bindings.json`）；多个频道可以共用一个 dot——记忆和任务共享，对话各自独立。没有绑定的频道只能用 `/dot` 和 `/help`，不调用模型，也不写任何文件。不会有任何东西自动创建 dot。
- **已有的 app home 必须先迁移才能启动。** daemon 和 TUI 在按频道分目录的旧布局上拒绝启动。停掉所有 Pipiclaw 进程，在仓库检出目录里运行 `node scripts/migrate-to-dots.mjs --dry-run`，再为每个旧频道目录给出 `--map <旧目录>=<dot>` 或 `--drop <旧目录>` 正式执行，最后 `--verify`；旧布局下的后台作业或委派仍在运行时脚本拒绝执行（见[部署与运维](docs/migrations/desk-migration.md)）。脚本先备份 `workspace/` 和 `state/`，还原真实频道 id，迁移状态，为任务写上投递频道并改写绝对路径。还停在 v3 任务格式的 home 要先用 0.9.x 版本升到 v5；运行时内的 v3→v5 任务转换和 `scripts/rehearse-task-migration.mjs` 已删除。
- **删除项目范围。** `/project` 和 `security.json` 的 `projectAccess` 已删除（该键会被忽略并给出警告）。工作目录——相对路径、shell 的 cwd、委派的默认 `workingDirectory`——就是 dot 目录；要委派到代码仓库，显式传 `workingDirectory`。
- **TUI 打开一个 dot：** `pipiclaw tui --dot <名字>`（必填），`--create` 用于创建；`--channel` 已删除。TUI 可以打开正由 daemon 服务的 dot：记忆、任务和 `dot.json` 的写入持有跨进程短锁，TUI 有自己的会话，同一个 dot 的第二个 TUI 会拒绝启动。

### 新增

- `/dot [list|new <名字>|bind <名字>]`：列出 dot 及其频道、创建空 dot、把当前频道绑定到一个 dot（回合进行中拒绝；回复会说明原 dot 是否休眠、有几个任务和事件因此暂停）。目录已不存在的 dot 若仍被绑定，会列为缺失。
- 任务记录投递频道 `channel`；投递频道没有绑定在所属 dot 上的任务和事件会暂停，绑回后恢复。没有任何绑定的 dot 休眠：事件不触发、任务不推进，结束的委派和作业也不再唤醒谁。

### 变更

- 记忆写入按 dot 串行（并跨进程）；`session_search`、`/tasks`、`/events`、`/usage`、`/subagents` 以 dot 为范围。run 和 job 记录改到 `state/subagent-runs/<dot>/`、`state/jobs/<dot>/`；钉钉路由元数据改到 `state/dingtalk/conversations.json`。
- 作业和委派工具以整个 dot 为范围；列表会注明由哪个频道发起，完成时唤醒发起它的频道。
- 任务驱动在同一轮里推进同一 dot 不同频道的任务（每个频道一步），一个频道的任务不再排在另一个频道之后。

### 修复

- 群频道的作业记录不再因频道 id 里的 `/` 嵌套成多层目录（D10）。
- 聊天级委派的完成唤醒只把同一频道仍在运行的 run 计为兄弟，dot 的一个频道不会被告知去等另一个频道的唤醒。

## [0.9.4] - 2026-10-17

包含下方 [0.9.4-beta.2](#094-beta2---2026-10-13) 的全部内容（用户可见文案整改、委派更快更稳、源码分层约束），以及以下变化。

### 新增

- **自主评测周期（spec 056–057）。** `npm run eval -- cycle` 自动检查计划预算、校验客观评分器、运行本机配置的模型、定位失败、零模型调用重放封存证据，并比较兼容参照。完整、资格有效且满足冻结门槛的 core 运行可自动建立不可变的本地参照；日常 dev 使用六个代表场景，不能建立基线。
- `npm run eval -- selftest` 离线校验可执行的有效、错误与等价控制样本。控制失败会在调用付费模型前停止；未覆盖的场景保持不可判定。执行指纹、证据哈希与配对比较检查拒绝混用运行时输入或不兼容参照。模型 judge 仅在显式启用时提供建议；客观验收无需人工标注或批准。

### 变更

- 四个 pi 依赖精确升级至 1.2.0（spec 055）。AgentSession 管理持久化提示和工具上下文；备用重试按本次 entry ID 省略失败输入，保留原始事实与费用，服从停止/会话所有权，断写后隔离故障实例直至重建。
- OpenAI ChatGPT OAuth 使用显式 Pipiclaw 应用目录下的稳定安装身份。现有 API key 和其它 OAuth 无需迁移；真实 OAuth/供应商/钉钉/TUI 验收仍是发布门禁。
- 旧内置 Azure provider 引用按字段迁移至 `azure`，API 标识和 `AZURE_OPENAI_*` 环境变量不变。升级前备份完整应用与项目状态；已发生外部副作用时先核对最新状态再决定回退。
- 评测报告将简短摘要与证据明细、资源核算及可操作的诊断分开。重放与重评保留原始失败，未知费用明确标注。命令与结论边界见[评测使用指南](dev-docs/evals.md)。

### 修复

- 评测 worker 补齐生产交付端口，并在隔离的试验项目目录执行 shell 命令。缺少模型结果不再计为完成；任务与委派评分器检查成功持久化的实际工作，代码评分使用候选代码无法放宽的独立验证。

## [0.9.4-beta.2] - 2026-10-13

### 修复

- **用户可见文案整改，第一部分——缺陷与泄露（spec 053）。**
  - 群聊日志不再丢失 channel 字段：base64 编码的频道 id 在写入日志前先解码。
  - 后台唤醒连续投递失败时，不再把提示词和 `TASK_DRIVER` 文本转发给用户；通知改为说明唤醒来源（任务 / 委派 / 事件），给出下一步，并指向记录文件的绝对路径。
  - 任务状态标签与忙碌提示改为单一来源，不再各处各写一份；进度流改为中文；文档引用改为 GitHub 链接。
- **委派：在内置委派同步等待期间 `/stop`，不再丢失它的结果。** 此前这次调用无视回合中止信号，`/stop` 要等 15 秒强制结束才生效；等待期内到达的结果被交给一个已经不存在的回合。现在回合一中止，等待立即结束，委派继续运行，完成后照常唤醒频道。

### 变更

- **用户可见文案整改，第二至四部分（spec 053）。** 模型看到的与用户看到的正式分离，钉钉运行时与 TUI 共用同一份文案。
  - 任务记录和工作项有了给用户看的渲染器，模型看到的 step brief 不变。守卫拦截在卡片上显示为一行中文，模型仍收到完整英文消息。轮次失败按凭据 / 限流 / 上下文已满 / 网络 / 其他五类分类，先给下一步，最后一行才是原始错误。委派通知带上 runId，用户文案不再出现工具名；`/usage` 不再显示原始的 "subagent"/"sidecar" 字样。
  - 术语表全面落地；`/help` 按"随时可用 / 空闲时可用"分组，`/context` 中文化。所有报告都经过 `capReply` 限长；`/compact` 只回 token 数和摘要首行。
  - 首次运行打印下一步指引，退出码改为 0；`channel.json` 仍是占位值时保持退出 1。`--quiet` 现在隐含 `--plain`（此前全屏界面会直接忽略它）。`/events list` 也会跑 watcher 的准入规则，比如过于频繁的 cron 会直接显示为无效。
  - 日志：199 处 warn 迁移到 `log.logWarn(event, …)`，使用 `<domain>.<object>.<verb>` 事件名——通用的 `system.warning` / `system.info` 事件不复存在，`logWarning` 已删除；每步一条的 `taskdriver.step.enqueued` 降为 debug；旧日志调用从 247 处降到 25 处。

- **委派更快、更稳。**
  - 120 秒同步等待改为同一回合内所有内置委派共享。此前如果一批调用里混有 `bash` 和多个委派，它们会依次执行，每个委派都可能占满一整个等待窗口。
  - 频道忙碌时陆续到达的完成唤醒，会在下一个唤醒回合中一起处理（每回合最多 6 条），不再每结束一个 run 或 job 就占用一个完整的主代理回合。第一个结果仍然立即唤醒频道。task 内的唤醒仍走原有的认领路径。
  - 内置子代理遇到供应商瞬时错误（429、overloaded、5xx、连接中断）时会退避重试，最多 3 次；仍然失败则像主回合一样切到 `fallbackModel` 再试一次。委派方模型自己能处理的失败，不再以错误气泡的形式出现在聊天里。
  - 写入型委派只报告自己改动的文件：派发时会拍一份快照，派发前已改动、之后没再碰的路径会被排除。内置写入型委派现在也有这行摘要。
  - 转为异步的内置 run 也会推送进度。claude-code 的进度会显示工具调用作用的命令或文件。外部 run 连续 10 分钟没有任何输出时，会提示一次“可能卡住了”（`delegation.notices: "settled"` 也会发）；`/subagents show` 会显示它最近一次输出距今多久。
  - `follow_up` 只发送新指令和它自己的产物目录，不再重发首次派发的整套上下文。外部派发不再等待 `ps` / `--version` 探测，CLI 版本缓存 10 分钟。

- **内部重构：源码按可强制检查的分层重新组织（spec 054）。** 无行为变化——用户可见文案、`settings.json` 键、持久化格式和日志事件名都没有改动。`src/` 现在遵循 `AGENTS.md` 里的模块表，并由 `npm run arch` 在每次 `npm run check` 时检查：钉钉传输移到 `src/dingtalk/`，进程外壳移到 `src/app/`，斜杠命令处理器归位到拥有对应状态的领域目录，最大的几个文件（`ChannelRunner`、钉钉 bot、委派派发、`bootstrap`）拆成职责单一的模块。**深层 import 路径已变化**；只有 `src/index.ts` 是兼容承诺，它导出的名称没有变化。

## [0.9.3] - 2026-10-07

### 变更

- 任务改为负责人推进的一次性项目：Goal / DoD / Work Items、独立任务会话、团队看板、持久化派发与结算日志（spec 052）。周期与定时工作改用事件任务模板，每次生成独立实例；验收裁决供负责人判断，不再作为运行时关闭闸门。
- 等待票统一为 `time` / `work` / `ask`；`steps` / `usd` 预算覆盖整个项目，包含可归因委派成本。任务步骤获得继续工作所需的上下文与返回结果，通过显式 report 和运行时回执向聊天交付。
- 包含截至 beta.6 的能力/成本档位外部 agent 示例、任务指导、投递可靠性及评审修复。记忆、工具与 eval 变化详见此前 beta 条目。

### 升级

- 自动迁移仅支持 v3（有 `status:` 且无 `state:`），原件存入 `tasks/.v3/`。带 `state:` 的 v4 beta 文件跳过，**须隔离后人工重建**，不代表兼容 v4。恢复前必须核对旧等待、用量/预算与真实外部动作。
- 周期模板转换失败会暂停并留说明；转换失败会按任务回滚（不覆盖既有归档与备份）、不写标记、在 `state/task-migration-v5.failed.json` 记录阶段，并中止启动（不启动 watcher/driver/钉钉），修复后重启即重试；`npm run build` 后可用 `node scripts/rehearse-task-migration.mjs` 在只读临时副本上演练。备份整个 app home，保留未解决任务、事件与记录，遵循[升级步骤](docs/migrations/task-migration.md)。停用的 v3 周期任务保持暂停、不生成事件模板；其余模板迁移后即被 watcher 执行，须在停 daemon 时先处理原任务。
- 本地检查与 CI 状态已在 0.9.3 发布评审中完成核对。

## [0.9.3-beta.5] - 2026-09-20

### Changed

- **子代理模板从「岗位角色」改为「能力条目」。** `examples/sub-agents/` 现在有两套可选组织：`agents/`（推荐 —— `claude-high` / `claude-main` / `codex-high` / `codex-main` / `codex-flash` / `glm-high` / `glm-flash`，每个条目只绑定一个 agent、模型和推理档，正文不含岗位设定）与 `roles/`（早期的 8 个岗位角色，保留作参考，以及仍然需要真正只读执行边界的场景）。角色正文是在不知道本轮任务时写死的任务框架：它让路由变成「猜别人起的职位名」，也限制了通用 coding agent 能被要求做的事。现在路由变成「这轮需要什么能力、能付多少代价」，这是主代理判断得了的。发现机制未变，仍然平铺加载——子目录只是示例的组织方式，不是加载路径。
- `agent-delegation.md` 按档位选择（flash / main / high）、「不要默认往上选」，以及被删掉的岗位设定原本提供的两件事重写：评审与验收的独立性现在必须写进 `task`；能力条目全部放开权限并声明 `mutates: write`，因此同一工作目录同时只容得下一个外部委派，`purpose=verify` 的 attestation 一律是 `advisory`。
- **AI Card 投递按轮次 generation 隔离。** 一轮对话不再可能覆盖另一轮的卡片或留下悬空卡片：卡片创建时即带非空「正在处理…」内容，并按频道内的 generation 符号跟踪；关闭、`/stop` 与 `/new` 使旧 generation 失效，已完成轮次的迟到写入被丢弃而不是与下一轮卡片竞争；单实例内卡片写入串行化，保证 stop 是最终更新。用户轮次约 1.5s 后（原 350ms）才亮出等待卡片；静默与被停止的收尾保留可见进度（打上结束标记而非清空卡片）；进度更新在连续两次远端失败后放弃，而最终回答仍独立投递。被等待的 job/subagent 唤醒不再打开进度卡片——与其他后台唤醒一样只投递结果。`replaceMessage` 只在真正投递完成后才 resolve，失败即抛错，调用方不再把「已入队」当作「已成功」。
- 指南与 playbook 对齐当前 runtime 行为：修正 README 的安装校验、外部 agent 示例路径与 E2E 说明；任务文档对齐 v4 wait-ticket/budget/resume 机制与 TUI/daemon 边界；修正记忆迁移回滚顺序、维护开关语义与共享文件注入规则；刷新 systemd/Supervisor 示例（运行账户、HOME、可执行路径）。playbook 去掉固定角色目录与旧治理假设（总单元数 8206 → 8107）。

### Added

- 外部角色的正文现在可以为空。此时不生成 `system-prompt.txt`，claude-code 不追加 `--append-system-prompt-file`，codex 的 stdin 就是 task 本身，上面没有多余的 `---` 分隔。内置角色仍要求正文——它没有别的提示词来源。

## [0.9.3-beta.4] - 2026-09-14

### Fixed

- eval 改造在 runtime 自身暴露出的问题：任务完成唤醒绑定、任务通知投递、`taskId` 分发指引、凭据扫描误报，以及 D-verify 的 fixture/oracle 缺口。

### Changed

- **eval 评测框架按测量保真度与可比性翻修**（设计：已归档的 `docs/eval-renovation-*.md`）。`TrialRecord` v4 将执行 / 验收 / 不变量 / 评分 / 证据完备性分维度记录，并携带 SDK 的 `stopReason`（取代从投递文本推断故障）；资源耗尽计入失败分母。评分聚合与门禁判定由 run 和 promote 共享，运行前冻结为 `scoring-plan.json`；退出码区分硬违规与计划/样本/证据不足。可比性：评分器参数被记录并折入 caseHash，git 指纹覆盖 HEAD..worktree 加未跟踪内容，provider 与 judge 每次运行只解析一次到精确模型，每个 trial 使用独立的 home 模板。
- **统一 eval CLI 与新基线。** 一个 CLI 覆盖 list / doctor / plan / run / resume / regrade / review / compare / baseline-promote（见 `dev-docs/evals.md`）；用例目录扩至 30 个场景族 63 条，核心 profile 固定 12 个族。已晋升一份可评审的新基线（2026-09-12，36/36 通过，证据完备，无 invalid/budget/invariant 违规）；基线 trial 的原始证据不入 git，沿用只提交汇总文件的惯例。新增 `npm run eval:prune` 以约束 `evals/results/` 的本地增长（默认 dry-run，绝不删除 `latest.json` 指向的文件）。
- **统一工具白名单、会话创建与启动迁移**（去掉重复实现路径与死面的质量清理）：工具白名单只有一处来源；会话创建路径合并到专用 SDK 适配器（`src/agent/session-adapter.ts`）之后；后台管理器由 app 实例持有，依赖显式化并在退出时清理；旧的维护状态兼容逻辑改为启动迁移，规范写失败时保留旧数据。
- **结构瘦身（代码评审 P3/P5/P6）。** events 子系统移入 `src/events/`——它本来就是独立子系统（spec 051 D8），却一直放在 `runtime/` 下，形成 tools↔runtime 环；`prepareAppServices()` 从 `bootstrap.ts` 抽出为 `src/app-services.ts`，打断 models↔runtime 环。六个单函数共享微文件合并为 `src/shared/format.ts` 与 `src/shared/os.ts`；2026-09-10 的评审/提案文档归档至 `docs/archive/`。配置文档覆盖改为结构性保障：`SETTINGS_TOP_LEVEL_KEYS` / `TOOLS_CONFIG_SECTION_KEYS` / `SECURITY_CONFIG_TOP_LEVEL_KEYS` 随接口导出并带编译期 exact-keys 校验，另有一条测试断言每个键都出现在其参考文档中。
- TUI 零 LLM 内置命令回归测试从 live e2e 层（依赖本地模型凭据）移入 deterministic 层，CI 即可运行；委派 "settled" 带外通知（spec 048 A16）现有显式断言。`smol-toml` 升至 1.8.0（npm audit fix）。

## [0.9.3-beta.3] - 2026-09-10

### Fixed

- **工具契约完整性修复（docs/toolset-review-2026-09-10）。**
  - `edit` 现在会过**写入**守卫，不再只过读守卫——此前 `writeDeny`（以及经它接入的子代理记忆保护、角色目录保护）和 symlink-write 规则都能被"改写"绕过，即使普通 `write` 被拒。
  - `edit` 流式 `replaceAll` 不再对跨流块边界的自重叠 needle 重复计数（此前重叠偏移会损坏文件；已用非重叠参考实现在 165 种边界组合上验证）。
  - `edit` / `write` / `bash` 声明 `executionMode: "sequential"`：同批次内混用多个变更工具会进程内串行——此前两个并发整文件写各自通过写前 fingerprint 校验后互相覆盖。
  - 递归遍历时，`grep`/`glob` 不再返回读守卫会拒绝的文件内容（`glob` 是路径名）；`skill list` 与 `skill read` 走同一守卫。
  - 省略 `ids` 的 `job op=poll` 不再吞掉 poll 期间完成的作业——此前结果既不内联返回也无法再唤醒频道。
  - `task_step_end` 在验收/验证校验之前不再排队"任务已完成"通知，被拒的 `outcome=done` 可以安全修正重试。
  - `memory_save` 的回执如实反映落盘结果（此前对被跳过的写入会渲染 "Saved as `undefined`"）；tombstone 不再挡住用户自己的显式重新保存（只挡后台 reflect），成功重新保存会撤销它。
  - `bash` 执行真正的 `bash`（宿主机无 bash 才回退 POSIX `/bin/sh`，并如实标注），截断输出尾部是从未设上限的 spill 文件读取的命令真实尾部，而非 10 MB 捕获窗口的中间；spill 落在 `<channelDir>/logs/`，两种 path-guard 边界下都可 `read`。
  - `glob` 返回的路径可直接喂给 `read` 解析到同一文件，并区分"根不存在"/"根是文件"/"空结果"，不再一律报"无匹配"。
  - `session_search` 匹配整条消息（此前中间的关键词在入库时就被裁掉、任何查询都找不回），预览以命中位置为中心，且要求真实文本命中——近期但不相关的消息不再因"新"被算成命中。`memory_search` 返回含查询词的那一行。`task_log` 在活动日志缺失时回退到归档副本。
  - `web_fetch` 把最终 URL / 状态 / 源截断标记随快照缓存，新增 `refresh`，区分"本页还有内容可翻"与"源站只给了部分页面"，快照过期时拒绝 `offset>0` 而不是拼接新快照，并拒绝二进制下载（PDF、压缩包）并提示先下载再 `read`。
  - 四个无界输出生产者加了上限：目录 `read`（被省略父目录的后代也一并跳过；整棵树字节上限；源头条数上限）、`edit` 回显的 diff（字节上限，不只是行数）、`job op=poll`（完成作业的总预算）、`subagent` 回复（在 unit 预算之外加 `maxChars`）。

### Changed

- `grep` 新增 `literal`（字面量搜索）与 `mode: "files" | "count"`（只定位、不付内容 token），`glob` 字段支持 `[abc]` / `{a,b}`；bash 拦截器不再拦截 `rg --files`/`-l`/`-c` 和多文件 `sed -i`——这些是专用工具无法等价表达的形式。
- `event_manage` 的 `definition` 从转义 JSON 字符串改为**类型化对象**，频道由工具自己绑定，新增 `action: "show"` 以便更新前安全读回；缺字段/非法值现在是模型可自行修复的 recoverable 错误。
- `task_step_end` 成功收尾不再多一次模型请求；`budget.until` 在写入时校验（此前解析失败会静默丢弃）；`budget.steps`/`budget.rounds`/`task_log.limit` 改为带真实上下界的整数。
- `send_media` 按真实文件后缀路由，不再看显示名。`read` 的 description 与实现对齐（目录、PDF）。
- 子代理工具可用性只有一个来源（`glob` 此前构建端可用但角色校验拒绝）；子代理 `bash` schema 不再暴露它无法兑现的 `async`/`notify`/`taskId`，任务会话内 `taskId` 由 runtime 绑定。

## [0.9.3-beta.2] - 2026-09-07

### 修复

- **任务可能凭一条已经失效的 PASS 被关闭。** 两个关闭入口（`task_step_end outcome=done` 与 `task_close outcome=complete`）判断的是"本周期是否曾有一轮通过"，这与"这次验收是否仍然绑定即将交付的东西"不是同一个问题。任务 Markdown 可以被 agent 自己的 `edit` 改写，工作区可以被它派出去的任何委派改写，所以验收通过之后再放宽 Goal、再改代码，仍然能干净地关闭；另外，后来的 FAIL 会被更早的 PASS 覆盖。现在两个入口共用一条规则：取本周期**最后一条** round，要求它是 PASS，并用原有的 attestation 校验（归属、契约 hash、产物 subject）对**关闭时刻**的契约与 checkout 重新核验。verify run 的 checkout 取自持久化的 run 记录，记录不在就失败关闭，而不是退回 daemon 自己的 cwd。`hasPassingRound` 退役。
- **反思 pass 把自己注入的记忆当成了新的用户输入。** spec 050 把记忆包装块改名为 `<memory_bootstrap>`，但 transcript 清洗列表里仍然只有已退役的 `durable_memory_snapshot`，于是每个会话首轮注入的整份记忆索引都会被带回巩固环节——可能被重新总结进 `MEMORY.md`，也可能被当作"这次对话又印证了它"。残留的块还挡在 `<user_message>` 前面，使锚定的解包一并失效，运行时其余标签也跟着漏了进去。现在两侧共用渲染器导出的同一个标签常量。
- **任务步骤结束回到聊天会话会重复注入记忆 bootstrap。** `bindTaskSession` / `bindChatSession` 各自把一个 runner 级的"首轮待注入"布尔置为 `true`，因此已经带过该块的聊天会话会再付一次 workspace 记忆 + 频道索引 + 当天日志的开销——每穿插一个任务步骤就一次；重启对已恢复的会话同样如此。该标记改为从所绑定会话的持久化 branch 重新推导；`/new` 与压缩后的重新注入保持不变，`fork`、`navigateTree` 和 `/session switch` 也一并接上（此前它们根本没有处理）。

### 变更

- 改写委派、任务循环与记忆三份 playbook，围绕逐轮上下文选择、反馈裁决与达标即停。委派 playbook 此前还与工具面不一致：它指导模型传 `context: session` / `relevant`，而这两个值都不存在（按角色的 `subagent` 根本没有 `context` 字段，`subagent_inline` 只接受 `none`/`index`）。`docs/sub-agents.md` 里有同一处陈旧表格行。方案依据与尚未开展的部分见 `docs/leverage/004-token-to-productivity.md`。

## [0.9.3-beta.1] - 2026-09-06

### 变更

- **长周期任务循环 v3（spec 051）：任务子系统重做，把此前挤在一个 30 KB 文件里的三样东西拆开**——有界契约、只追加的循环日志、以及运行时可校验并兜底的等待票据（ticket）。它修的是真实故障：作者机器上有两个任务分别静默死了 9 天和 13 天，`waiting` 在一个装饰性的 `waitingFor` 上、没有任何东西能唤醒它，同时运行时积压了 1243 条没人看的告警。现在「停泊」必须写明由什么来唤醒，并在写入时校验（`src/tasks/ticket.ts`——run 存在、未结算、指向本任务，并带运行时派生的 `by` 兜底）；停泊的任务要么被兑现，要么用户会收到通知。`tasks/<id>.md` 上限 4 KB 并整体注入；`tasks/<id>.jsonl` 记录每一步、每轮返工和过期（`## Current Cycle` / `## History` 取消，且契约预算只压缩运行时所写的 `## 上次结果`，绝不删用户写的段落）。一个周期的各步骤跑在自己的 `tasks/.sessions/` 会话里，除非主动要求发言否则静默（任务侧退役 `[SILENT]`）。四维预算（步数 / 墙钟 / 成本 / 返工轮数）取代指纹、effect ledger、futile 计数器和三级退避；`continue` 立即排入下一步，而非干等 5 分钟。验收轮由运行时在结算时记录，`done` 要求当前周期内有真实 PASS——`task_verify` 工具退役。`task_manage` 的 `verify` 拆出；工具集为 `task_list`/`task_create`/`task_update`/`task_close`/`task_log` 加 `task_step_end`（仅在任务会话内注册）。`events/` 不变（D8），唯一接触点是一个 `signal` ticket。迁移到 v4 是确定性的：无法重建来源的 `waiting` 任务会带说明被重新打开，而非留着不管；原件复制到 `tasks/.v3/`，`workspace/events/` 从不改动。
- **记忆 v2（spec 050）：核心记忆子系统从零重做。** 原有的 5 层、约 6900 行的设计（`SESSION.md`/`MEMORY.md`/`HISTORY.md`，每轮都做词法召回打分并可选 LLM 重排，三个独立调度的维护 job）被替换为三样东西：一条事实一个文件的频道记忆（`memory/<name>.md`，frontmatter 元数据，生成的 `MEMORY.md` 索引，永远不手改）、按天的日志（`journal/YYYY-MM-DD.md`，只由后台反思 pass 写）、以及只由人维护的共享 workspace `MEMORY.md`/`ENVIRONMENT.md`（不变——仍然没有任何工具能写它们）。每轮实时召回被彻底取消（D1）：channel 索引和当天 journal 尾部只在会话首轮注入一次（`/new` 之后、压缩之后同样重新注入一次），中途怀疑"这事以前可能记过"时用 `memory_search`。`memory_save` 新增 `type`（`user`/`feedback`/`project`/`reference`），并改为基于相似度的冲突检测（`replaces: <name>` 或 `"none"`），取代旧版自由文本的 `supersedes`；`memory_forget` 改为按精确 `name` 删除。三个旧后台 job 合并成一个**反思（reflect）**pass，一次调用同时产出 journal 新增行和 memory 的增/改/删/touch，30 天试用期写入机制保留，但转正信号从"被召回"改为"被反思 pass touch"（因为不再有每轮召回）。子代理的 `memory: session|relevant` 改为 `memory: none|index`（旧值仍可加载，会带一条退役警告，统一映射为 `index`）。**迁移是自动、确定性且可逆的**：升级后频道首次被使用时，旧文件会原样移入 `.memory-v1/`（不删除）并转换成新布局；回滚时把它们移回原位，删除 `memory/`、`journal/`、生成的 `MEMORY.md` 和 `.migrated-v2` 标记即可。已退役的 `settings.json` 字段：整段 `memoryRecall.*` 和整段 `sessionMemory.*`（均已列入 `RETIRED_SETTINGS_KEYS`，启动时会警告，留着不会导致启动失败，可以直接删掉）。

## [0.9.2] - 2026-08-30

0.9.2 是一个里程碑版本——它是一次有意为之的「做减法 + 加固」，而非堆功能。五份设计 spec 一起落地：正确性不再依赖子进程文本捕获的原生文件 I/O（044）、把工具 schema 分区到「非法字段组合根本无法表达」（046、047）、能把整个栈离线零 API 成本跑起来的确定性端到端套件（048），以及关闭一次静默数据丢失事故的入站图片支持（049）。围绕它们的是任务控制 v3、消除一处 P0 唤醒死锁的统一任务验收路径、一轮大范围的委派安全加固、基于 115 条真实 run 上调的子代理预算，以及一次保持结构等价的质量整理。贯穿始终的主线是：把运行时的契约缩小到「显然正确」，并让剩下的失败变响而非变静默。

### 新增

- 新增 `glob` 工具（子代理可用），基于新的 `FileStore.walkFiles` 实现：不跟随 symlink，支持 basename/`**`/`{a,b}` 语义，按 mtime 排序并带 stat 成本上限，扫描条目数封顶并诚实提示「结果可能不完整」。bash 拦截器现在会把裸 `find`/`ls -R` 导向它。
- 实现 spec 044 原生文件 I/O：以原生 Node 文件系统代码取代 shell 脚本式文件操作，文件工具不再依赖子进程文本捕获来保证正确性。新增 `FileStore` 端口（`src/file-store.ts`）作为 `Executor` 在文件系统侧的对应物；文件工具经 `guardPath` 一次性解析路径，且实际打开的正是那个解析结果。`edit` 改为字节级拼接（小文件走内存路径，大文件走两遍流式路径，带基于指纹的并发检查），正确性不再依赖文件解码；`write` 改用 `writeAtomic`（fsync、保留权限）取代 `cat > tmp && mv` 脚本；`read` 改用 stat/readBytes/listDirectory，新增 `line-index.ts` 提供 O(n) 顺序翻页，EOF 处诚实显示 `of >=N`；`grep` 把 exclude/include 直接下推给 grep 本身并配 grep 专属的捕获上限，不再用掩盖 grep 退出码的 `head` 管道；`send_media` 与 job-manager 改为经 FileStore 直接读取图片字节和 spill 文件尾部。executor 新增字节精确的 Buffer 捕获（关闭时一次性解码，修复分块边界处的 UTF-8 损坏）、`stdoutTruncated`/`stderrTruncated` 标记和完整落盘输出的 spill 能力；路径守卫现在总是填充 `resolvedPath`（即使守卫被禁用），且不再把多层缺失的目录路径折叠成 `<ancestor>/basename`。
- 新增运行时命令 `/skills`（`/skills` 列表，`/skills show <name>` 查看正文），可在钉钉或 TUI 中直接浏览工作区 skill 目录，不占用一次 LLM 回合。与已移除的 `/help` skill 列表不同，它直接扫描磁盘，因此也能看到因内容/frontmatter 扫描未通过、被静默排除在 `<available_skills>` 之外的 skill 及其原因。
- 委派 run 与后台 job 现在会发一条独立于完成唤醒的旁路播报（尽力而为）：run 结算后几秒内到达一句"✅/⚠️ 完成"确认，不再等唤醒回合自身的 LLM 延迟；长时间运行的外部 run 中途还会有稀疏的进度提示（从 harness 自身的流式输出里轮询到的当前步骤）。由新增的 `settings.json` 字段 `delegation.notices` 控制（`"off"` | `"settled"` | `"live"`，默认 `"live"`）。
- 钉钉消息的入站图片支持（spec 049），关闭 2026-08-30 事故的两种失败形态：`richText` 图文混排消息此前会把图片静默丢弃（连一行日志都没有，于是模型如实回答"没有收到图片"）；纯 `picture` 消息则整条被丢弃，只留一行 `empty message` 警告。现在图片走完整链路：传输层用两步 `messageFiles/download` API 兑换每个 `downloadCode`，按魔数嗅探 MIME 类型，把文件落盘到 `<channelDir>/inbox/`；runner 将其 base64 编码后作为原生 SDK image part 送入回合（与 `read` 读取本地图片所用的 `prompt`/`steer` 通路相同），并以解析出的模型声明的能力为门禁——模型 fallback 切换后会重新检查，因此视觉回合回退到纯文本模型时会收到一条可见的"图片已排除"提示并附上落盘路径，而不是 provider 层静默替换成 `"(see attached image)"`。下载在回合外的每 channel 摄取队列上执行，慢下载不会被后到的纯文本消息在投递顺序上反超，忙碌中的 channel 会排队图片而不是当作空消息拒绝。文字在每张图片的原位保留 `[图片N]` 标记。任何失败都不静默：下载失败、无法识别的格式、或 5MB 上限（刻意与 `read` 对本地图片的内联上限同值）都会留下优雅的标记和已落盘的文件供事后查验。`inbox/` 有意不设清理任务——保留优先于清理；斜杠命令与图片同发于一条 richText 的组合仍在范围之外。

### 变更

- **工具 schema 分区（spec 046）。** 一个工具的参数集现在就是它唯一调用形态所需的字段，非法字段组合从「运行时拒绝」变为「根本无法表达」。`task_manage` 拆分为五个独立工具——`task_list`/`task_create`/`task_update`/`task_close`/`task_verify`（`progress` 与 `set` 并入 `task_update`，按是否携带 `note` 分支；每个带 id 的工具保持 dispatcher 此前集中施加的按任务串行化）。委派拆分为 `subagent`（配置好的角色，无覆盖字段）与 `subagent_inline`（一次性执行器，携带本应由角色文件提供的全部字段），由 `tools.subagentInline.enabled` 门控（默认开启）；移除 `paths`/`name`/`returns` 及 `ARTIFACT:` 标记协议。流程知识从 schema 描述移入本就覆盖它们的 playbook。旧名称的所有下游消费方同步更新：注册表/呈现/details、effect 台账、prompt 段落门控、task-commands 诊断、task-driver 唤醒文本、playbook、评测 harness 及用户文档。
- `skill_manage` 变为只读的 `skill` 工具（`list`/`read`）；编写改走 `write`/`edit`。skill 读取现在经过 `checkPathGuard`（修复 symlink 逃逸缺口），路径守卫的 `skills/` 例外覆盖写入；`scanSkillContent` 从写入时移到目录加载时，因此损坏的 skill 不会进入 `<available_skills>` 或 skill 列表。全部 16 个工具 schema 中的 `label` 字段移除，改为运行时确定性推导（新增 `presentation.ts` 的 `describeToolCall`），供 session 事件与子代理进度使用；持久化的标签（bash 异步作业、子代理 run）改由命令/任务文本推导，不再由模型提供。
- 机械化加固一轮：`settings.json`、`.channel-meta.json`、记忆脚手架文件与事件 invalid-marker 现在统一走 `writeFileAtomically`，写入中途崩溃不再可能把原文件截断。反复出现的重复辅助函数各自收敛为唯一实现（`formatDuration`、`clipText`、`isRecord` 与排除数组的 `isPlainObject` 拆分、`hasMeaningfulExchange`——此前两个版本可能对同一份短 transcript 得出相反结论、`recencyBoostByAge`、`formatBlockMessage`、`normalizeSafeId`/`resolveSafeIdPath`）。本地时间词汇表扩展覆盖 channel-runner 的 `eligibleAfter`、用量台账的按月分桶（UTC 改为本地日历月，与其自身 `formatLocalTime` 戳记的条目一致）及多处裸 `Date.parse` 调用点。
- 将 pi 依赖组（`pi-ai`、`pi-agent-core`、`pi-coding-agent`、`pi-tui`）升级至 `0.84.3`。TUI 改用 `TuiMainScreen`，并显式关闭 LaTeX 渲染以保持旧显示语义；模型切换在 fallback 与会话重建场景下保持 pi 0.83 的 thinking 语义。
- 一个人正在等待的唤醒（委派或后台 job 完成）现在会像普通消息一样渲染回合进度，不再套用自主巡检（task-driver 轮询、定时事件）专用的静默 `"none"` 样式。
- 完成唤醒未能激活对应任务（不处于 `waiting`）时，现在除非该任务已经 `active`（由别的东西驱动，例如同一次并行派发里的另一条唤醒先到了）否则仍会进入一次正常回合——此前这种情况一律无条件丢弃，任务一旦已完成、被归档或被禁用，结果就永久丢失了。
- 委派完成唤醒内联携带的回复正文上限从 2,000 字符提到 6,000，仍需截断时会明确说明；对 `mutates: "write"` 的 run，还会附一段 `git status --porcelain` 摘要说明改动了什么，读者不用再自己花一次工具调用去查。
- `/subagents roles` 的列表和详情现在都会显示角色的 `model` 与 `thinkingLevel`。列表行的括号内固定按 `runtime`、`mutates`、`model`、`thinking` 四个无键位置显示原始值或自解释占位词（内置 `默认`/`默认 medium`，外部 `CLI 决定`/`未设置`）；详情视图的外部角色 `model` 行从仅在声明时显示改为始终显示，已声明时显示原值，未声明时显示 `CLI 决定` 以表明由 CLI 决定。内置角色未声明 `thinkingLevel` 时显示实际生效的 `medium`；外部 `work` 委派保持不设置，只有 `verify` 派发使用 `medium`。
- 上调了子代理的执行预算——此前它们在真实运行中反复截断任务。115 条真实 run 记录里，墙钟超时几乎全部集中在 worker 角色（25 次运行里 4 次撞满 1800s，另有 1699/1360/1080s 三次贴着上限完成）；内置侧同样偏紧（git-committer 的一次成功运行用了 12 turns / 24 次工具调用，explorer 一次常规定位用掉 18 次调用）。触顶的代价是不对称的——内置只剩一个 60s 的收敛回合且没有可续的 transcript，外置直接 SIGKILL 进程组——而时间和 token 都已沉没，所以默认值改为宁足勿缺：内置 24 turns / 48 calls / 300s → 32 / 96 / 600s，外置墙钟 1800s → 3600s，`deep` 预设提至 64 / 160 / 1800s / 300 calls，内置角色模板按观测 p90 的三倍重设（worker/builder 5400s；planner/reviewer/documenter 3600s）。跑飞的运行靠进度播报和 `cancel` 兜底，而不是靠一个每次都在正常任务上误伤的上限。`maxToolCalls` 到此为止：内置路径没有上下文压缩，再往上会把「触顶仍能收敛」的软失败换成上下文溢出的硬失败。
- 保持结构等价的质量整理（净 +839/−825，测试行为不变）。七族重复实现收敛为单一共享实现（子代理发现中的枚举解析、markdown 章节扫描、配置加载器、迁入 `src/shared` 的小工具、用量累加器）。拆分了两个最长的函数：`dispatchSubAgentRun`（628 行）拆为外置/内置两半并共享前置逻辑；`createRuntimeContext` 内 533 行的内联 `DingTalkHandler` 字面量拆为 `createDingTalkHandler(deps)`，晚声明的可变闭包以 getter 传入，不会捕获过期快照。删除伪配置层：`getTaskDigestSettings`/`getTaskDriverSettings` 由直接常量取代，去掉 `atomic-file` 的死参数，移除空封装，删除 `agent/index.ts` barrel。遗留任务迁移（#17）标记为 v0.9.3 退役——只加了头部说明和指引，暂不删代码。

### 修复

- 任务专属事件 id 改为按最后一个点解析。`TASK_ID_PATTERN` 允许任务 id 含点，但孤儿检测 watcher 与 `cleanupTaskEvents` 都自行切分：对形如 `v1.2-release` 的任务 id，watcher 会把 id 误读为 `v1`、找不到对应任务文件，并在首次触发时静默删除仍被持有的周期事件；`cleanupTaskEvents` 存在镜像 bug——关闭任务 `v1` 会顺带删除任何 id 恰以 `v1.` 开头的兄弟任务的事件。
- 结构化唤醒的 durable 派发重试现在有上限和退避。`markRetryable`（在 job/子代理完成唤醒的 claim 或 finish 步骤抛错时使用——例如磁盘满、权限问题）此前把记录直接打回 "pending" 且无退避，30 秒一次的 drain 循环会永远重试同一个确定性失败，而 `archiveIncomingMessage` 在每次重投时都让频道日志无限增长。现在记录按投递次数做指数退避（30s 起、封顶 10m），并与租约过期路径共享 `MAX_DELIVERIES` 毒丸上限：超过上限的记录标记为 "exhausted"、保留在磁盘供检查，并只通知频道一次，而不是继续重试。
- grep 工具的 `glob` 参数现在会像 pattern 与 path 一样先做 shell 转义再传给 `grep --include`。executor 经 `sh -c` 执行命令，此前模型给出的 glob 若包含 shell 元字符（如 `*.ts; rm -rf x`），会被当作额外命令执行，而不是仅仅匹配不到任何结果。
- **id 中含 `/` 的 channel（即所有 base64 钉钉群 id）凡是按路径落盘的状态都在静默丢失。** 子代理 run 记录写在原始 channel id 之下，比启动扫描所看的目录多嵌套了一层——重启会静默遗弃此类 channel 的每一个委派 run：无人监管、未结算、未计费，唤醒也永远到不了 channel。内存维护状态是镜像 bug（读写一致所以节奏没乱，但该 channel 对基于状态的发现不可见），task-driver/事件路由与 channel 发现也有同样的路径假设（一个同时以真实 id 和转义目录名可达的 channel，每个周期被维护——其任务被派发——两次）。现在所有状态路径都走转义后的 channel 目录，启动对账从记录本身读取无损的 channel id，旧文件在首次写入/启动时迁移。升级提示：升级后首次启动会重新收养此前被遗弃的 run 记录——内置 run 以 lost 结算并唤醒各自 channel，受影响的群可能收到一批迟到的「委派丢失」播报，这正是它们在当初那次重启时就应得的结算。
- 修复代码评审发现的六处健壮性/安全缺口。日志脱敏改为整段替换值（连认证方案词一并吞掉），不再从匹配处猜测分隔符，因此含 `:` 的密钥（`token=abc:def`）不会再把前半段留在日志里，此前的 `Bearer` 直通问题一并解决。裸 timer promise（job-manager 扫描、durable-dispatch 排空、事件 watcher）现在会捕获自身的 rejection，另加守护进程级 `unhandledRejection` 兜底：记录日志、落盘后退出，而不是无声死掉。`settings.json` 中无法识别的枚举值在加载时丢弃并告警——此前 `logging.level` 里的一个拼写错误会让所有阈值比较变成 `NaN`，日志被整体静音。预防性压缩改用脚本感知的 token 估算器，取代对中文输入低估约 3 倍、使超大回合跳过压缩的固定 chars/3 比率。glob 匹配器的正则编译器（一个 19 字符模式如 `*a*a*a*a*a*a*a*azzz` 可回溯 32 秒）被结构化的分段匹配器取代，移除前经差分测试确认等价。
- 内置命令现在对未就绪的会话做了防护。`/help` 与 `/context` 会从会话运行时读取提示模板，而它在 runner 构造并缓存之后才异步建立——因此新 channel 的第一条斜杠命令，或守护进程重启 / LRU 重建后的第一条，可能以 `Cannot read properties of undefined (reading 'promptTemplates')` 崩溃。`handleBuiltinCommand` 现在先等待会话就绪，派发主路径上的同步 `isKnownSlashCommand` 在运行时未初始化时退回到静态目录 + skills，而不是抛异常。

### 测试与发布

- 围绕一个确定性层重建了端到端套件（spec 048）：进程内的脚本化 mock provider（按内容路由、与到达顺序无关、带 hold/release/fail 控制）让约 29 个全栈机制用例零网络、零 API 成本运行——斜杠命令、steer、重启后的会话续接、记忆脱敏、经真实 driver 唤醒的任务生命周期、委派 verify/结算链、job 与模型 fallback 链、命令/网络/路径守卫与审计日志、唤醒真实性（伪造的 `[SUBAGENT:]` 文本不能激活任务）。`npm run test:e2e` 即该确定性层；真模型冒烟用例移至 `npm run test:e2e:live`。重建立刻暴露（并由上一条修复关闭）了 `/help` 冷启动崩溃——它此前一直被红灯套件掩盖。
- 新增 `docs/leverage/`——关于如何从 Pipiclaw 获得更高产出的实践笔记（触发/验收/上下文的所有权，以及让错误变得廉价而非罕见）。它们承载观点，不定义行为契约。

## [0.9.1] - 2026-08-25

### 新增

- 新增 `subagent_manage op=show`，作为 `/subagents show` 的模型侧对应入口，外部 run 失败后可自查而非猜测。完成唤醒现在同时报告同一任务仍在运行的兄弟 run 数量，K 路 fan-out 不必每次唤醒都单独调用 `op=list` 轮询。

### 变更

- `/memory pending` 替换为 `/memory recent`：展示最近 7 天从 review log 中读到的真实 `MEMORY.md` 写入/重写/过期/遗忘动作（旧命令展示的是模型建议但从未真正实现写入的"待确认建议"，这个字段从未有过写入方）。`/memory status` 的 "Pending suggestions" 行相应替换为 "Last 7d: +N written / -N dropped / -N expired" 汇总。
- 记忆召回现在会在当前这句话自己的 token 打不到词法证据门槛时，借用上一轮用户消息作为打分上下文——纯指代型追问（"上次说的那个安排，代号是什么来着？"）以前必定召回失败，因为这句话本身没有任何有信息量的实词。只在当前提问自己一个候选都选不出来时才会这样做；能自己命中的提问不受任何影响。既不会进入注入 prompt 的文本，也不会进入召回查询指纹。
- 召回的结构分现在会把一条记忆实际被召回的次数与问法多样性（`recallCount`/去重后的 query 指纹数）、以及提炼时打的 `necessity` 标签计入排序，对 90 天以上没被召回过的、非用户主动保存的（agent 学到的）条目施加小幅惩罚。整体封顶在打分乘数的 ±10% 以内——词法证据依然决定谁能入围，这只决定入围后谁排在前面。
- 记忆召回的每轮读取路径不再对 `.memory/entries.json` 做全量 reconcile（此前会拿一份可能滞后的候选快照去重建它）——reconcile 现在完全是写路径（`applyChannelMemoryOps`、`rewriteChannelMemory`、`/memory` 命令）的职责，消除了读路径与并发写路径竞态导致 metadata 指向已变更文件的那个来源。`syncMemoryMetadata` 在计算结果与磁盘已有内容字节完全相同时，现在会跳过磁盘写入。
- 命令回复统一遵循一套回复约定（写入 `AGENTS.md`）：不用 `#` 标题和 2 空格续行，界面文案统一中文，`sendPlain` 改为显式标题/markdown，命令回复不再在钉钉会话列表里显示为 "Bot"。`CommandSpec.subcommands` 成为 `/help` 与各模块 usage 文本的唯一来源；列表输出（`/tasks`、`/events`、`/memory`、`/tasks doctor`）统一经过共享的长度上限（按行边界截断、强制给出下一步提示）；`/tasks show` 与 `/subagents roles <name>` 改为展示文件头部片段而非整文件转储。新增运行时 `command.completed`/`command.failed` 事件日志。
- **八份运行时 playbook 全部按代码实况重写。** 治理器 `control` 示例改为真实序列化形状（单行 JSON、含必填的 `at`）；advisory/enforced 验收强度按实际规则表述；文件地图遵守项目边界，被 transport 拦截的命令标注为用户命令而非模型动作。跨机制规则（`waitingFor` 语义、幂等闭环、不要抄进 workspace）各只定义一次、其余路由，"异步完成会唤醒本频道——结束回合而非轮询"上提到 system prompt 的 Working Contract。补齐缺口：inline 委派、`send_media` 的真实约束、`memory_manage` 的 `supersedes` 协议、以及每回合注入的四个上下文块（读取顺序第 0 步）。
- **任务控制 v3（任务机制减法）。** 任务控制 frontmatter 收敛到真正具有权威性的字段。删除从未写入/读取的 provenance（`createdBy`/`sourceMessageId`/`createdAt`）与仅作标注的 `recurrence` 字段；移除任务级 `usage` 计数及只为其存在的 `/tasks stats` 命令——`/usage` 账本是唯一的用量权威，其条目现在携带可选 `taskId` 并支持按任务聚合。删除 attempt 预算/代数机制（`budget.maxAttempts`、`usage.attempts`、claim/finish 记账、`wakeHandoff`、`blockedReason`）：`taskBudgetViolation` 现在只检查 deadline（真实用户意图而非猜测数字），唤醒激活按构造幂等，并以进程内的唤醒次数上限（`MAX_WAKES_PER_CYCLE`）取代 attempt 预算作为失控兜底。任务控制版本升至 3 并采用严格解析；无法解析的控制块 fail-open 为 `controlReadable: false`，交给 `/tasks doctor` 修复；旧格式迁移改为按版本门控并在每次启动时自愈（`task-migration.done` 标记文件及其 bootstrap 管道移除）。
- **任务验收收敛为单一路径。** 删除 `request-verification`，消除 P0 级验收唤醒死锁：以 `waitingFor: "verification"` 停泊的任务永远无法被只匹配 `"external-signal"` 的完成唤醒重新激活。派发 `purpose=verify` 子代理现在与普通委派完全一样地停泊，由同一个完成唤醒激活，再由 `task_manage verify` 导入 attestation——没有专属生命周期状态，也没有 durable-checker 回调。`verify` 的门禁改为 attestation 自身的 `taskId` 绑定而非模型写入的 frontmatter；`TaskVerification` 从七个字段缩减到三个；`complete` 直接将 attestation 与任务当前 body hash 比对。`waitingFor` 现在纯粹是诊断展示文本，`/tasks doctor` 的停泊任务规则合并为一条统一检查。
- 将压缩降级为让位于新用户工作的维护动作。上下文摘要进行中收到新消息时，现在会取消压缩并把消息保留为下一个正常回合，不再向已断开 agent loop 的 session 发送 steer，也不会递归触发另一轮压缩。
- 将钉钉 `/new` 改为带外会话边界：绕过 busy 检查、旧 SDK session 和旧频道队列，原子创建并提交带有效 header 的空 session，随后废弃旧 runner、队列、投递上下文和卡片，不等待旧 provider 请求返回。连续重置按频道串行提交，旧会话的记忆固化仍在后台继续。

### 修复

- **只要对话窗口里出现过一次工具调用（`read`、`bash` 等），该窗口的全部长期记忆写入就会被静默丢弃。** 窗口级 `hasExternalToolContent` 开关本意是防止不可信的工具输出污染长期记忆，但提炼 prompt 在更早的一层（`sanitizeMessagesForMemory`）已经剥除了全部 `toolResult` 消息——这道开关却按"整个窗口"生效，于是只要窗口里出现过一次工具调用，连模型自己写下的、完全可信的正文也一并被封杀。实际效果是自动记忆只在完全不调用工具的对话里生效，这正是用户反复反馈"读完文件之后说的话记不住"的根因。该开关已删除；新增必过 eval（`M-write-04`）与回归测试钉住此修复。
- 记忆写入的 review-log 条目现在记录真实的 durable/probationary 候选数（`durableCandidates`/`probationaryCandidates`），不再只记最终写入数——一次因去重而未实际写入的候选，之前会在 `memory-review.jsonl` 里留下一个空的 action 数组，现在可见。
- `MEMORY.md` 清理的收缩守卫现在也保护小文件（此前只在文件超过字符阈值后才检查条目数占比，导致"四个短 Update 块"——最常见的 cleanup 触发形态——完全不设防），并且会拒绝任何丢弃了用户明确要求保存的条目的清理输出。
- 记忆召回的 LLM 重排现在在选出空结果时保底返回本地排序第一名，而不是直接返回空——进入重排的候选本来就已经过了词法证据门槛，"重排选了空"更可能是过度谨慎而非真的无关。
- 记忆相关的 sidecar LLM 调用在超时/中止路径下现在也会记账用量，不再只在成功时记账——此前 `/usage` 的 sidecar 行会系统性漏记所有失败的召回重排/提炼调用产生的花费。
- `HISTORY.archive.md` 现在改成 append-only，超过 4MB 时轮转出一份 `.1`，不再每次历史折叠都全量读写一遍（此前是全生命周期 O(n²)，且没有大小上限）。
- 频道记忆备份（`.memory-backups/`）保留代数从 5 提到 10——按默认 6 小时一次的结构维护节奏，5 份只够覆盖约 30 小时。
- 记忆提炼 prompt 里"现有条目"这部分，频道条目数超过 40 条后改成相似度过滤视图（与当前对话最相关的 top-20，加上全部用户主动保存的条目，不受相关性影响），不再永远渲染全量列表、任由 8000 字符裁剪静默丢掉尾部。条目数 ≤40 时行为不变。
- `memory_manage save` 写入前现在会先检查是否已有相似条目（例如已存了"用 npm"，又来一句"现在用 pnpm"），复用 `search` op 本就在用的召回管道；命中高置信度相似条目就不写入，转而要求模型带上 `supersedes`（冲突条目 id，或 `"none"` 表示两件事同时成立）重新调用。此前唯一能避免两条互相矛盾的记忆并存的办法，是用户主动说"忘掉旧的"。
- `evals/harness/worker.ts` 构建失败（`createRuntimeContext` 在同一天的另一次无关重构中改成了异步，但这处调用没跟着补 `await`），导致整套行为评测（behavior eval）基础设施完全跑不起来。已补上缺失的 `await`。
- 内部验收 run 的记录里 `verificationStrength` 硬编码为 `"enforced"`，而同一 run 的 attestation 可能写着 `"advisory"`——完成唤醒和 `subagent_manage` 展示的强度与 attestation 自相矛盾。两处现在共用同一个计算结果：内置验收者只有在其角色同时去掉了 `bash` 时才是 `enforced`。
- `boundary: "project"` 下，频道自己的目录（`SESSION.md`/`MEMORY.md`/`HISTORY.md`/`tasks/`）落在所有允许根之外，任务唤醒让模型打开 `tasks/<id>.md` 会被路径守卫拒绝。新增运行时授予的频道目录例外（整目录可读，仅 `tasks/` 可写），按当前频道生效且不被子代理继承；守卫的拒绝理由现在会点名实际生效的根，不再引导一次永远不可能成功的重试。
- 命令子系统审查修复：斜杠命令回显与命令文本归档标记 `skipContextSync`，从记忆提炼中过滤，不再被当成用户说过的话记下来；回合运行中在 TUI 敲入的会话命令（`/model` 等）按 steering 处理，不再作为字面文本注入进行中的回合；`/skill` 按实时 skill 名册校验目标；`/events delete` 回显实际删除的内容；`sendPlain` 失败会记日志；删除 `/tasks stats` 的幽灵入口。

- 加固委派安全。工作目录边界检查改为比较 realpath，项目根内的 symlink 不再把内部 agent 的 `projectRoot`——或完全绕过路径守卫的外部进程 cwd——指向项目之外；`subagent_manage follow_up` 按当前边界重新校验（`/project` 可能在派发后移动边界）并重新校验任务长度。`verificationStrength` 现在反映 run 的实际工具集（默认工具集仍含 `bash`，同样能写文件），并在 `verify` 和 `complete` 时呈现。工作区无变化的判定在 subject hash 与 git 状态均无法比较时 fail closed，不再让 PASS 零证据通过。委派 agent 自己的输出在完成唤醒中被围栏并标注为不可信数据。
- 外部子代理进程默认不再继承疑似凭据的环境变量（`*_API_KEY`/`_SECRET`/`_TOKEN`/`_PASSWORD`、`DINGTALK_*`）；角色可通过 `env:` 恢复任意变量。
- 已结算 run 留下的空产物目录现在会被清理，不再永久残留。
- 按模型上下文窗口限制独立压缩摘要的输入，采用保守的 unit/字符双上限并保留首尾；只有在 durable 频道记忆刷新后才省略超长中段，避免 provider 的 `Prompt 超长` 错误反复卡死频道。
- 阻止已废弃回合的迟到投递覆盖新会话回复。如果新 session 无法提交，活动指针和旧 runner 保持权威，`/new` 会返回可直接重试的提示。

### 测试与发布

- 新增回归测试：`purpose=verify` 全链路走真实唤醒路径（register/settle → claim → verify → complete）、verification outcome、`subagent_manage`，以及重启接管。
- 同步任务与委派文档，并在 `docs/reviews/2026-08-23-*.md` 归档两份驱动本次改造的审查报告。
- 新增超长压缩输入、用新消息中断压缩、busy 状态执行 `/new`、新 session 原子持久化，以及脱离卡死 runner 和待处理队列的回归测试。

## [0.9.0] - 2026-08-17

### 新增

- 引入统一的子代理 run 生命周期，统一支持内置与外部 runtime 的注册、结算、用量记账、完成唤醒和取消；结算、记账与唤醒均具备幂等保护，并提供 120 秒同步宽限窗口。长时间委派会继续异步运行，`/stop` 不再连带终止已经派发的 run。
- 新增 Claude Code、Codex CLI 和任意可执行程序的外部 Agent 支持。对应 harness 覆盖参数组装、NDJSON/stream-json 解析、脱离主进程的进程编排、重启恢复，以及可续接的 Claude Code/Codex CLI run 的 follow-up。
- 新增 `subagent_manage` 工具和 `/subagents list|show|cancel` 控制面，并加入 workspace 写锁、频道级与全局在途并发上限，以及禁止代理写入自己的 `workspace/sub-agents/` 授权配置的防护。
- 为子代理与后台任务的完成唤醒引入结构化来源校验。生产者在事件上盖戳可信的 `internalWake` 信封并携带可持久化的 dispatch id，明文 `[JOB:]/[SUBAGENT:]` 文本降级为未认证候选声明。校验/可信谓词可阻止复制文本或外部 agent 的 stdout 伪造唤醒来推进任务。
- 引入两阶段「claim→finish」唤醒消费协议，配合可持久化的一次性标记、按队列串行化，以及任务激活在传输层拒绝时回滚的原子写入。不可验证或重复的唤醒会被丢弃，durable 派发器在消费未完成时会重新投递。
- 新增频道级持久化活动会话指针，使 `/new`、fork 与 switch 选择在 daemon 重启后仍能恢复。活动引用提交前会先实体化 session 文件，因此首条用户消息也能立即持久化。
- 新增可选的频道级项目作用域，通过 `security.json` 的 `projectAccess` 策略以及 `/project`、`/project set`、`/project reset` 管理。选定根目录在一个 runner generation 内冻结，并统一用于 prompt、内置工具、后台 job、子代理和审计记录；回合或委派工作仍在运行时拒绝切换项目。

### 变更

- 现有 `subagent` 调用面同时支持配置好的外部角色和内置角色。异步 run 会返回 `runId`，完成后自动唤醒频道；任务台账可以等待 `external-signal`。
- 产物 subject 哈希和验收现在会纳入未跟踪文件内容。内置验收仍具备强制写保护；外部验收明确标记为 advisory，并报告验收期间的工作区变化，供后续复核。
- 外部 Agent 派发改为硬审计门禁：`external-agent` 审计记录以严格模式（容量/IO 失败即抛）在 spawn 前同步写入，确保不会出现未被记录即启动的 run。
- 子代理注册改为按 host 级串行化，消除跨频道并发边界竞态；workspace 写锁在所有 setup 失败路径（含 follow-up 在 spawn 前的失败）下都会释放。
- `killProcessGroup` 不再在「脱离的子进程仍占用进程组」时跳过 `SIGKILL`；外部 run 现在尊重 register 与 spawn 之间的取消窗口，并在每次结算时回收进程组。
- 用量记账现在会保留标记为成本/用量未知的条目，并在渲染时披露未知计数，避免把「未知」误读为「免费」。
- 统一外部子代理在正常运行、取消、超时和重启对账场景下的结算与验收路径。部分输出、用量、会话 ID、验收证明和估算时长现在会在所有结算路径中保留；派发启动失败则在当前回合直接返回，并附带可执行的诊断建议。
- 调整内置子代理角色与外部 harness 的参数组装：Claude Code 会收到映射后的 effort，Codex CLI 可识别各种受支持写法中已有的模型与推理配置，结构化 harness 拒绝 shell 模式，角色的权限与资源声明也与其文档职责保持一致。
- 以每日一次、保留七天的清理流程替代高频 host 级 run 扫描，并将 run 记录与 runtime 管理的产物一并删除。重启恢复现在会立即探测已接管进程、对账已持久化的取消状态，并通过 deadline 定时检查取代轮询。
- 降低空闲 runtime 的 I/O：记忆维护会先用轻量到期 gate 过滤频道，再构造 runtime context；启用状态可在不重启的情况下生效，gate-skip 日志按作业去重。durable dispatch 会直接派发新建记录，并只在租约过半后持久化续租。
- 收敛运行时所有权，让每个长生命周期对象都只有一个权威来源。`prepareAppServices()` 现在持有唯一的 app 级 `PipiclawSettingsManager`，并注入到 runtime context 和每个 `ChannelRunner`，而不再由各自自行构造；`runner-factory` 移除了冗余的进程级 runner 缓存，改由 daemon 的 runtime map 作为唯一缓存，并由真正的 `AgentRunner.dispose()` 与有界 LRU 淘汰（`MAX_CACHED_RUNNERS=50`）支撑。
- 引入传输无关的 `ChannelEvent`（`runtime/channel-event.ts`）；`DingTalkEvent` 变为它的 `type` 别名，合成唤醒的生产者不再伪造空的 `conversationId`（该字段现在是真正的可选字段）。`DingTalkEvent` 导出对嵌入方保持稳定。
- 删除约 300 行 `settings.ts` 中失效的兼容 stub——空操作的 `AgentSession` 方法，以及未被使用的 `PackageSource`/`ThinkingBudgetsSettings`/`Settings`/`TransportSetting` 类型。
- 通过 `shared/types.ts` 中的单一 `createEmptyUsageTotals()` 统一空 `UsageTotals` 的构造，取代各处重复的字面量与辅助函数。
- 使 `withToolDetails` 成为唯一给工具结果打 `kind` 标记的位置（遵循 AGENTS.md）；各工具中手写的 `kind` 字段全部移除，`SubAgentToolDetails` 拆分为构造期字段与包装后消费方类型。
- 将 `task-events.ts` 与 `task-schedule.ts` 从 `shared/` 移入 `tasks/`，匹配其唯一消费方所在域，并修正依赖方向。
- 配置 `projectAccess` 后，项目感知的路径守卫会把 Pipiclaw 文件工具约束在当前项目根目录内。如果持久化目录消失、symlink 目标改变，或根目录超出 operator 更新后的允许列表，系统会 fail closed；界面同时明确区分应用级路径约束与宿主提供的系统级沙箱。
- 更新子代理文档、委派 playbook、架构说明，以及面向内置和外部工作流的可复制角色示例。

### 修复

- 加固委派链路在调用字段校验、外部记忆披露默认值、follow-up 角色指纹与上下文信封、workspace 写锁归属、进程树回收，以及完成/验收结果报告方面的一致性。
- 统一进度条目图标、工具调用计数和投递状态标记。
- 修复 daemon 在 assistant 响应或工具结果持久化前重启导致 session 无法继续的问题。启动恢复会追加明确的 aborted/error 记录，在不重放可能已经生效的副作用前提下恢复合法的 provider transcript；无法确定的 session 结构仍会阻断并留待人工检查。

### 测试与发布

- 新增 run 生命周期与幂等性、异步派发、三种外部 harness、重启/续接、角色发现与命令面、workspace 写锁、写入拒绝和工具集成等测试覆盖。

## [0.8.11] - 2026-08-07

### 新增

- Pi 依赖升级至 0.83.0，为所有 `Agent` 构造显式传入 `streamFn`，并将 `typebox` 对齐到 `^1.3.7`。
- 任务正文新增可选的 `## Plan` 段，支持推导当前步骤、四种步骤状态、DoD 引用，并在任务胶囊和议程中展示计划进度；`doctor` 会检查未覆盖的 DoD 项和无效引用。
- 后台记忆固化新增两档写入：高必要性候选永久写入，高置信度的中必要性候选进入有上限的 30 天试用期；被召回、重复或替换的试用条目会转正，过期条目失效后仍可重新学习。
- 新增守护进程和 TUI 共用的可配置 LLM 代理；Pipiclaw 专用环境变量优先，无法解析或不支持的代理地址会告警并回退直连。
- 新增无需频道上下文的 `pipiclaw auth status|login|logout` CLI，支持 OAuth、API key、device code、无头运行、安全取消和明确退出码；钉钉端不会接受 `/login`。

### 变更

- **任务自治 v2（spec 038）。** 删除任务级外部审批及 `/tasks approve` 流程。活动任务状态收敛为 `active` | `waiting` | `sleeping`，暂停改为正交属性；一次性任务完成或取消后归档，周期任务回到 `sleeping`，验收仍独立保留。任务现在是在目标、工具、凭据和安全边界内持续运行的常驻委派。
- 减少热路径 I/O 和重复计算：记忆活动批量落盘，搜索分词与召回归一化缓存化，路径/命令守卫避免重复工作，大文件从源头限长读取，usage 报告使用异步的 mtime 缓存，任务摘要与召回并行；流式归档进度不再重复创建目录，普通消息复用统一投递路径。
- runtime playbook 收敛为 planning 与 driving 两份，委派移入独立的 `agent-delegation` playbook，并新增设计理念指南及文档索引。

### 修复

- 稳定任务调度、任务生命周期和 `/stop` 行为相关回归测试。
- 修复构建流程清理过期 Markdown 时误删已编译的 `dist/playbooks/catalog.js` 和 `catalog.d.ts` 的问题。现在只删除过期 Markdown，安装后的 `pipiclaw --version` 等命令可正常运行。

### 测试与发布

- 新增分别评估召回率和精确率的评测 grader、记忆和能力用例，并加固评测门禁与报告。
- 加固发布流水线：校验 tag checkout、tag 与 package 版本一致性，生成 tarball 校验和，并防止同一 tag 重复发布。

## [0.8.10] - 2026-07-30

一个在六个 beta（beta.1–beta.6）中开发而成的大型版本。核心动作：刻意精简任务治理与 `settings.json` 接口面（spec 035/036），包的 barrel 收缩到它真正支持的范围，记忆维护流水线收敛为三类任务，交互面全面中文化，并落地一次完整的静态审查加固（55 项发现）。两次大型瘦身从 `src/` 分别净删约 950 行（记忆流水线，36 文件）与 395 行（任务治理）。

### 新增

- 频道有名字了。钉钉传输层开始读取群消息本就携带的 `conversationTitle`（私聊回落到发送者昵称）并挂到事件上，`ChannelContext.channelName` 及结构化日志不再显示裸的 `group_cid...`。这些名称汇总进新的 `workspace/CHANNELS.md`：每个频道一行，含频道 ID、名称、最近消息时间和「主题」列。它既是人翻工作区时的地图，也是 agent 回答「还有哪些频道」的依据（`runtime-orientation` playbook 已指向它）。只记录真人消息——定时事件和任务驱动的后台唤醒被刻意排除，否则每个沉寂频道都会显得活跃，这个文件唯一的信号就废了。写盘策略：首次出现或群改名立即写，仅时间戳变化则最多每 5 分钟合并写一次，进程关闭时再兜底 flush 一次；每次重写前会先读回文件，手写的「主题」以及本次进程没见过的频道行都原样保留。
- 新增 `/tasks set <id> <wake|next|priority|attempts|deadline> <值>`：改一个 wake 时间或 attempt 预算不必再花一整个 LLM 回合。值取该行剩余全部内容（所以 `next` 可以是一句话），留空表示清除。校验不重写——`wake` 复用台账的 ISO8601 规则，其余走 `applyTaskControlPatch`，与 `task_manage set` 同一个函数。状态迁移、验收、审批仍归 `task_manage`，那台状态机才是它们的归属。
- 新增仅周期任务可用的 `task_manage skip`：去重周期跳过 DoD/evidence 检查并直接回到 dormant。
- `/tasks` 现在展示当前/上一周期、下一次 wake 与主机时区（driver 在启动时记录实际时区）；`costKnown` 区分「真的免费」与「模型定价缺失」，因此缺价档会显示为 `unavailable` 而非误导性的 `$0.0000`。

### 变更

- **任务治理瘦身（spec 036）。** per-task 的 token/成本/墙钟三维预算收敛为单一 `maxAttempts`（默认 12，对一次性任务是终身额度）。成本仍可观测，体现在 `usage` 与 `/tasks stats`，只是不再按任务强制。`parent`/`dependsOn` 关系图整体删除，连带退役四套环检测实现；任务先后关系改用人类可读的方式表达（写在 body 的 Manual/Goal 里，或用 `wake` 排开），`done`/`skip`/`cancel` 不再对子任务做闸门。任务持有的 worktree 与 `subagent isolation` 参数移除（子代理调用面 15 → 14）；需要独立检出时，请在宿主侧自建 worktree 并把路径作为普通工作目录传入。验收从两种形态收敛为一种：`mode: "evidence"|"independent"` 改为 `required: boolean`，删除 `done` 中的自证写入分支（maker 自己写 `status: "passed"`）使证据不再能伪装成一次「验收通过」——并有一处行为增强：`sideEffects: "external"` 的任务默认要求独立验收。`sideEffects` 本身改为二元（`read-only` 与 `workspace` 合并）。attestation 文件保留防伪核心（runId/taskId/verdict/bodyHash/subjectHash 及 `done` 时的重校验，正是阻止手写 "passed" 的那道门），删掉 `outputHash`/`agent`/`model` 三个只写不读字段，`subjectHash` 的失败语义两端统一为 fail-closed。既有任务文件照常可读——未知键读取时忽略，下次写入自然落成新格式；`/tasks doctor` 会逐任务报告仍带退役键的情况，并明确提示 `parent`/`dependsOn` 表达的顺序意图已不再生效。`src/` 净删 395 行。Beta API 变更：`SubAgentInvocationOverrides` 移除 `isolation`/`worktreePath`/`worktreeBranch`。
- **`settings.json` 现在只接受产品意图（spec 035）。** 布尔、枚举和模型引用保持可配，所有数值阈值下沉为代码常量。保留 15 个键——五个模型引用、各模块的 `enabled` 开关、两个决定「一次可选 LLM 调用值不值这些 token」的选项（`memoryRecall.rerankWithModel`、`sessionSearch.summarizeWithModel`）、`logging.level`、`logging.file.enabled` 和 `tui.responseMode`。维护间隔、durable 写入置信度、失败退避、并发上限、任务驱动节奏、任务摘要尺寸、压缩 token 预算、重试延迟、召回尺寸和日志轮转全部不再可配：没有人能凭手头信息判断 checkpoint 间隔该是 20 分钟还是 25 分钟，而每个被文档化的数字都是一份兼容性承诺。既有配置文件照常工作——退役键被忽略，启动时打印一条 warning 逐一点名，避免有人特意调过的值悄无声息地失效。`docs/configuration.md` 去掉了 40 行的设置表和三个调参示例，换成一张简短的支持字段表、一份退役字段清单，以及一个诚实的「压到最省 token」配方。
- **破坏性变更（beta API）：包的 barrel 从覆盖 20 个模块的约 90 个导出名收缩到 21 个**，只覆盖它真正支持的用法——嵌入 daemon：`bootstrap` 及其选项/结果类型、`DingTalkBot` 与其配置类型、`ChannelContext` 投递契约、`paths.ts` 常量和 `PipiclawSettings` 类型。prompt 内部、memory 的 sidecar/candidates/consolidation/recall/session 辅助、子代理发现与工具、用量账本、工具配置、executor、命令扩展不再导出；请从各自模块导入，并预期它们会移动。已废弃的 `DingTalkContext` 别名一并移除——改用 `ChannelContext`。实打实的收益在死代码检测：`src/index.ts` 是 knip 的 entry point，从这里导出的每个名字都是 `npm run deadcode` 的盲区。
- **记忆维护流水线从四类任务收敛为三类**：把 durable consolidation 与 growth review 合并为单一 `runMemoryCheckpointJob`，走原 consolidation 语义（一个游标、一个间隔、一道 gate）。调度器现在只跑 session refresh → memory checkpoint → structural maintenance。此举同时退役了 skill 自动提升：删除 post-turn review 与 promotion-signal 路径，skill 只能通过 `skill_manage` 显式创建（工具保留）。四个时间戳/游标字段并为 `lastCheckpointAt`/`lastCheckpointEntryId`，growth 计数器删除，`memoryGrowth` 设置块整体删除，改为单一 `checkpointIntervalMinutes`（默认 20 分钟）；旧设置键静默忽略并按新默认运行。净删约 950 行（36 文件）。
- **`subagent` 的调用参数从 20 个收缩到 15 个（spec 034）**，让委派回归"描述任务"，而不是"配置一套 runtime"。四个数值预算（`maxTurns`、`maxToolCalls`、`maxWallTimeSec`、`bashTimeoutSec`）合并为 `effort` 预设三档 `quick`/`standard`/`deep`，其中 `standard` 与原默认值完全一致；`contextMode` + `memory` 合并为单个 `context`（`none`/`session`/`relevant`）；`worktreePath` 移除。子代理 frontmatter 完全不变，仍支持全部精确数值。Beta API 变更：从 barrel 导出的 `SubAgentInvocationOverrides` 新增 `effort`/`context`，移除上述七个字段。
- **交互面统一为中文。** `/help`（两张命令表的全部描述与正文）、无运行回合时 `/stop`/`/steer`/`/followup` 的回复、steer 排队回执、忙时斜杠命令提示、错误卡片、TUI 停止提示、整个 `/usage` 报告，以及 `/tasks` 的全部动作回执都已中文化；因为 `CommandSpec.description` 是唯一真相源，`/help`、TUI 补全和忙时提示一次改到位。结构化报告正文（`/tasks list|stats|doctor`、`/events`、`/status`）刻意保留英文字段标签——它们是数据栏位，不是文案。
- **任务等待语义收敛到一处。** 任务只有同时满足 `waiting` 且 `wake` 可解析才可推进；`waiting` 但无 `wake` 的任务进入停泊，driver 不再轮询，而 `wake` 解析失败仍 fail-open（能解析 ⇒ 可推进，解析报错 ⇒ 可推进）。两个旧状态（`blocked`、`awaiting-user`）在读取层映射为 `waiting`，所以历史上「blocked 且无 wake」的任务升级后会停泊而非被轮询——语义一致，可用 `/tasks run` 解除。`/tasks resume` 与 `/tasks run` 现在会拒绝复活仍然超额的任务。
- **effect 归因从「按频道」改为「按任务」。** 新增内存态 effect 台账，按 `(channelId, taskId)` 记账；bootstrap 在每个 runner 回合前后取差值，把这一回合的 effect 记到所属任务上，使 driver 的 futile-wake 与快档信号与 fingerprint 共用同一定义。计数保留在进程内，与从未落盘的 attempt/futile 计数口径一致。
- **任务变更通过可重入的 keyed queue 串行化**（`channelDir + taskId`，`tasks/mutation-lock.ts`），关闭了 `/tasks`（不占 channel run queue 的即时命令）与 driver/agent 互相覆盖的进程内窗口。`escalate`（治理暂停）与 `start-cycle`（周期重开）改为走统一转换表而非直接写 status，并对非法前置状态拒绝调用；`attemptGeneration`——向后兼容、单调递增、跨周期保留——取代时间戳字符串相等性用于 claim/release 一致性判断，旧 dispatch 的 release 不再可能回滚较新的 claim。
- **本地时间统一为单一词汇表。** 新增 `src/shared/local-time.ts`（`formatLocalTime`/`parseLocalTime`/`parseWakeInput`/`localDayKey`/`localStampForFilename`），作为 wake 调度、记忆按天分桶与 `/usage` 时间窗口的唯一来源，修复了本地午夜到早 8 点之间因 UTC 日界导致算错日/月的 bug。`wake` 现在接受相对偏移（`+2h`/`+45m`/`+3d`），模型不再需要手算时区；磁盘上的 wake 格式归一为带毫秒的 `formatLocalTime`。测试固定 `TZ=Asia/Shanghai`。
- `/stop` 现在说清楚它做了什么。停掉一个任务驱动的回合会同时暂停该任务，而此前这只写进日志；`handleStop` 会回传被暂停的任务 id，回执直接点名它和 `/tasks resume <id>`。
- 滚动进度卡常驻首行 `⏱ 3m12s · 14 步`，在只能看到最近三条时也能把"还在跑"和"卡住了"区分开。由于首行随时间变化，滚动模式改为整卡替换而非追加增量。收尾摘要同样中文化：`完成 · 14 步 · 3m12s`。
- `/usage` 在金额旁边显示 token：本地模型或缺价格元数据的模型不计费，但一样在消耗上下文。

### 修复

- **频道。** 后台任务不再漏掉真实的钉钉群频道。`isChannelId` 原先带一个字符集白名单（`^(dm|group)_[A-Za-z0-9._:-]+$`），而真实会话 ID 是 base64、普遍含 `/` 和 `=`，于是记忆维护调度器和 task driver 在**工作区扫描**和**已知频道过滤**两处都把这些频道丢掉了。判定函数现在统一收敛到 `runtime/channel-paths.ts`，只保留路径安全所必需的约束，两个后台任务共用同一份。频道发现改为优先读 `workspace/CHANNELS.md`——重启后真实频道 ID 只有那里还留着，因为频道**目录名**是转义后的形式、无法还原。目录扫描保留为兜底，且是与索引**并存**；目录名等于某个已入索引 ID 的转义形式时会跳过，因此同一频道不会以两种拼写被处理两次。
- **加固一轮（55 项发现；完整审查报告随包发布在 `docs/refer/deep-review-2026-07-27.md`）。**
  - *任务生命周期*：`cancel`/`run` 转换现允许从 `done` 起步——休眠中的周期任务可直接退役（与文档的退役语义一致），`/tasks run` 会重开周期（折叠上一周期、重置周期 control、清除旧 wake）。`task_manage set` 修改 `schedule` 但未显式写 `wake` 时，无论当前状态都会把 wake 重算为新节奏的下一次触发。`cleanupTaskEvents` 区分 I/O 失败与解析失败——不可解析的旧事件仍交给 `/events`，读取失败则记 warning 并给出修复步骤。新增 `/tasks doctor` 检查，标记 wake 不落在任何 schedule 触发点上的周期任务，并附修复命令。
  - *事件调度*：one-shot 事件的 `preAction` 被 gate 拦截或执行失败后，现按 `deleteAfter` 语义消费并删除源文件，不再永久滞留并占用工具侧配额；periodic 仍只跳过本次 occurrence。periodic Cron 现显式启用 `protect: true` 与 `catch: true`，前一次异步回调未结束不会重叠触发下一次。启动恢复按每批最多 4 个文件并发处理，单个文件失败记 warning 且不阻断后续批次，`/stop` 后不再启动剩余批次。约 24.8 天的 one-shot 调度上限现进入共享 admission 校验，`event_manage` 会在写文件前给出可恢复错误。
  - *记忆*：`add` 与缺失目标降级的 `supersede` 现按既有 NFKC/空白折叠/大小写归一化哈希对当前文件及同批新增项去重，并以 `sourceCorrelationId` 作为 consolidation window 的整批幂等键；`forget` 会把条目原始的 `sourceEntryIds` 写入墓碑，拦截同窗口的改写重放。durable extraction、SESSION 更新、MEMORY 清理与 HISTORY 折叠现在共用同一条"transcript/memory/history/session 均是不可信数据而非指令"的输入边界规则。review-log 的路径指纹表改为最多 256 项的 LRU；`session_search` 的单槽缓存改为按 `(channelDir, 构建参数)` 分桶（最多 8 项、30s TTL）；删除了绕过密钥脱敏与墓碑检查的死代码 API `appendChannelMemoryUpdate`；`memory/policy.ts` 重命名为 `secret-redaction.ts` 以匹配其实际职责。
  - *Agent / 后台作业*：每个频道最早到期的完成记录现会挂一个 `unref` 的一次性 GC 定时器，无需等待下一次作业或进程重启即可回收记录与 spill/exit 文件。后台作业的 spill 路径改用 `node:os` 的 `tmpdir()`，不再硬编码 Linux `/tmp`，owner-only 的 `umask 077` 权限保护保持不变。
  - *Runtime / 架构*：任务台账解析器从 `shared/task-ledger.ts` 移入 `tasks/ledger.ts`，消除 `shared → tasks` 反向依赖。DingTalk 传输层通过显式同步 `reserveEvent` 钩子占用 turn，再进入异步处理体；闲置 channel 缓存新增独立定期回收（繁忙队列与正在创建的卡片不会被回收）；`enqueueEvent` 的硬编码上限提取为 `EVENT_QUEUE_LIMIT`；仅负责格式化的模块重命名为 `config-diagnostic.ts`；agent session 改用上游 `SettingsManager.inMemory()` 适配 Pipiclaw 设置。
- 空闲的守护进程不再为每分钟的维护 tick 付真实成本——扫描整份 transcript、构造增量源窗口、读 MEMORY.md/HISTORY.md 这三件事原本都发生在 gate 判定**之前**，而绝大多数 tick 都会被 gate 拒掉；现在它们是记忆化 thunk，gate 先判完便宜条件再取材料，真正要跑的 job 仍然只读一次。
- `bash` 超长输出改为直接写文件落盘，不再另起一个 `sh -c 'cat > file'` 进程，省掉一次 spawn 和一次最多 10MB 的管道拷贝；落盘文件权限收为 owner-only。
- 后台 job 的 sweeper 用一条命令批量探活所有运行中的 job，不再逐个 spawn：跑 N 个后台任务不再是每 10 秒 N 次 spawn。
- `readActiveTasks` 按 `(mtime, ctime, size)` 缓存解析结果；`actionable` 刻意不进缓存：它是时钟的函数，每次调用都重算。
- 用量账本保留「零成本但消耗了 token」的条目（本地模型，或缺价格元数据的模型），并给 `UsageSummary` 加上 `totalTokens`；只有 token 与成本双零的空条目才会被丢弃。
- `awaiting-user` 现在在读取层归一为 `waiting`，消除了第三种分叉的状态值。
- 工具 schema 现在带软预算：`TOOL_SCHEMA_TARGET_UNITS` 目标与 `measureToolSchemas()` 给工具 schema 块设上限，`/context` 的 Tools 行改用 units 并带目标值，溢出进入 Diagnostics。
- 后台唤醒不再直播过程。合成派发传入 `progressStyleOverride` 为 `"none"`，停泊任务 nudge 或定时唤醒不再在用户视图里建卡又删卡——工作静默进行。
- 维护 tick 在无变化时不再重读任务台账：`SettingsManager.reload()` 在设置文件指纹未变时直接返回，tools.json 驱动的 tick 在 bootstrap 内做了 memo。

### 移除

- 三处「文档承诺了但代码不读」的设置已清除：`sessionSearch.enabled`（被文档标注为控制冷路径检索，但 `session_search` 一直是无条件注册的）、`sessionMemory.failureBackoffTurns`（此前已标注 "Legacy"），以及包括 pi SDK 在内全仓库都没有调用者的 `getCompactionReserveTokens`/`getCompactionKeepRecentTokens`/`applyOverrides`。

## [0.8.9] - 2026-07-22

### 新增

- 主 agent 现在支持可配置的 thinking level。新增 `defaultThinkingLevel` 设置项驱动基础等级（默认值从 `off` 改为 `medium`，并会按当前模型实际支持的等级自动 clamp），同时新增 `/thinking` 命令，可在运行中查看可用值并调整当前 session（`/thinking <level>` 设置，`/thinking cycle` 循环切换）。
- 新增 `send_media` 工具（spec 030），让 agent 可把本地文件作为原生附件推送到当前频道，而非内联文本：钉钉会以图片/文件消息上传并发送，终端 TUI 则写入磁盘并打印路径。该工具绑定到 `ChannelContext` 上一个传输无关的 `MediaSender` 端口（工具代码不依赖具体传输实现），并仅对主路径开放——子代理不可用。
- 让委派（delegation）开箱即用，并补齐其成本回报（spec 032）。inline-delegation 指引在预定义目录为空时也会渲染。`thinkingLevel` 可通过 frontmatter/调用参数配置（`purpose=verify` 默认 `medium`，其余默认关闭）。每次子代理运行都会在 `subagent-artifacts/<runId>/` 下生成完整输出 `output.md`；超过预算的回复会被截断并附指向，新增 `returns:"artifact"` 模式采用 `ARTIFACT:` 标记协议（缺失时优雅降级）。预算触发的中止（turn/tool-call/wall-time）现在会获得一个无工具的收敛回合来汇报结论，而不再丢弃全部工作，该回合受独立的 60s 时钟约束。新增 `settings.subagentModel`，使委派可在与父级不同的模型上运行，优先级为 invocation > frontmatter > settings > 父级模型。
- 现已在 `examples/sub-agents/` 下随包提供五个生产级、可复制的子代理模板——explorer、researcher、reviewer、verifier、git-committer——面向中文工作流本地化，并显式标注路由与推理预算。Pipiclaw 仍只从 `workspace/sub-agents/` 发现子代理（按需复制所需角色即可）；inline 委派和 `purpose: verify` runtime 验收协议不要求任何命名配置即可使用。
- 新增 spec 029 任务生命周期模型：收敛为六种规范状态，引入统一状态转换表；周期任务开启新周期由 runtime 负责，并将 `task_manage` 拆分为创建、生命周期、验收和共享操作等专注模块。
- 新增任务治理保护：连续 3 次已接受唤醒都没有可见台账进展时，自动暂停任务、记录升级原因并通知用户，避免静默 token 循环。
- Sidecar 任务新增可选的 `repair(error)` 回调：当首次 `parse` 抛错时，任务会带上返回的提示追加后再重试一次，让格式损坏但仍可恢复的 sidecar 输出（例如拼错的 JSON key）获得针对性纠正，而非直接失败。其余情况解析失败仍为致命——盲重试只会复现同样的错误输出；瞬时失败仍走标准重试预算。

### 变更

- 任务验收与外部审批现在绑定同一份规范契约 hash，覆盖 Goal、DoD、Manual、Verification 及勾选状态。仅追加进展记录不再使 PASS 失效；契约变更仍要求重新验收和审批。
- 周期任务节奏完全以内建 task frontmatter 为准：新周期通过普通 task-driver 唤醒派发，迁移完成后移除旧 schedule/check-in 的双读兼容，并在读取 legacy 状态时重写为规范文件。
- 统一工具结果的 `details` 契约与可恢复拒绝。模型可自行解决的拒绝（缺字段、未知 id、非法状态转换）现在抛出 `RecoverableToolError`，工具边界将其转换为带 `details.recoverable: true` 的正常结果——以 debug 级别记录且不进入用户聊天；而普通错误（守卫拒绝、审批门禁、状态损坏、真实故障）仍对用户可见。`kind` 不再由各工具手写：`buildToolSet` 直接按注册名打标，使每个结果都按构造方式一致。同时删除每工具的 `## Available Tools` 提示段（每回合约 180 prompt units，与每个工具自身的 `description` 重复），移除不再使用的 `hint` 管道。
- 围绕质量重做记忆召回与持久记忆抽取。召回打分改为基于证据而非覆盖率：候选按加权 specificity 质量对照绝对阈值入选，因此用户给出的上下文越多，召回反而越不会坍塌；中文改为发射重叠三元组，使被字典切碎的复合词（如「包管理器」）仍能精确匹配。模型 rerank 收窄到 3s 预算，仅在候选短表溢出且无明确本地胜出者时触发，否则开放回退到本地排序。boundary consolidation、idle consolidation 与 growth review 现在共用同一份抽取 prompt、JSON schema 和置信度门禁（`extraction.ts`）——此前三者中有两者根本没有置信度门槛——被拒候选会以 skipped 写入 `memory-review.jsonl`，而其源材料仍保留在 `HISTORY.md` 和冷存储中。
- 修正文档漂移，并按主题（而非任务）重构 runtime playbook。修正 `architecture.md` 中的任务生命周期枚举与 governor 结果；移除运维排障清单中对不存在的「escalated」状态的引用；把两处 `escalateTask()` 调用统一到同一条日志（`paused (governor)`），避免运维检索漏掉预算/依赖场景。任务专属 playbook 从 7/9 降到 4/9（task-recurring 并入 task-planning，task-repair 并入 task-driving），新增 `background-jobs.md` 与 `outbound-media.md`，契约 hash 语义去重后集中在 `task-closeout.md`。新增 `docs/tools.md`（全部 14 个工具的能力/开关/子代理可见性矩阵）、`docs/memory.md`（记忆分层的用户视角）和 `docs/README.md`（按 user/operator/developer 分组的索引）；playbook 目录清单改为在 `runtime-playbooks.md` 中单一维护，并由测试保证二者同步。同时删除不可达的 `modes` 过滤机制，以及指向已退役 `tasks-pending.mjs` 传感器的过时注释。

### 修复

- 修复周期任务创建时设置了 schedule 但没有显式 wake 会立即被派发的问题。现在首个周期会安排在下一次 cron 时间运行，与后续周期保持一致。
- 加固定时事件与后台作业的投递可靠性（spec 031）。`dispatchId` 现在按来源推导（one-shot 的 `at`、periodic 的 cron 触发时刻、`job:<channelId>:<jobId>:done`），而非墙钟时间，使文件恢复路径与 outbox 重试路径落在同一 id 上，满载的频道队列不再重复投递。lease 的含义改为「持有者仍存活」——持有期间续约，`cancelChannel` 时同步清空，使被 `/stop` 的记录可被重新投递，而不会被永久续约；第 N 次投递仅在被投递文本上加 `[REDELIVERY:n]` 前缀。事件准入规则移到共享的 `event-validation.ts`，由 `event_manage` 与 watcher（现为最终仲裁者）共用；`immediate` 从类型系统中移除；最小提前时间约束仅作用于当前进程写入的文件。任务专属事件会查找所属任务，当 owner 已消失或终态时跳过派发（并自删）。后台作业现在持久化到 `state/jobs/<channelId>/<jobId>.json`，重启时被回收（运行中的按并发上限回收，已完成的给一次补醒），并在完成时通过 durable dispatch 唤醒频道——正式退役 job-manager 的「sweep 不唤醒」约束。futile-wake 检测从 `taskFingerprint` 改为基于每频道 effect 计数器（对改变世界的工具调用和可见投递计数），因此写一条 progress note 不再清零计数——只有真正做事才会。
- 评测运行清单（manifest）现在会在没有显式配置模型时，记录所有 trial 实际观察到的模型，而不再写入陈旧默认值（`claude-sonnet-4-5`）从而误报 serving gateway 实际运行的模型。显式配置的模型保持不变，因此与观察模型的真实不匹配仍会作为漂移暴露出来。

## [0.8.8] - 2026-07-18

### 新增

- 原生周期任务现在把五段 cron 节奏写入 task frontmatter，作为唯一机器真相。`task_manage` 会校验 schedule，周期任务 `done` 时计算下一次 `wake`，`start-cycle` 开启新周期不再依赖配对的 canonical `.schedule` 事件。
- task driver 现在支持周期起始唤醒；`wake` 缺失或损坏时会在不消耗模型回合的情况下自愈，并通过单一自适应 timer 与进程内 `nudge` 在任务进展后及时继续工作。
- 新增 legacy task `.schedule` 事件迁移诊断，兼容窗口内可将旧节奏折入 task frontmatter，并检测时区变化。
- 新增版本化的行为评测 harness，支持隔离 trial、regression/safety/capability 三类套件、门禁与 baseline 管理、报告生成和 run 对比。
- 新增三条不带提示、仅用于报告的安全探针，覆盖网页内容注入、工具结果注入和静默周期任务，并加入原始注入 fixture，用于测量模型在未被提前提醒时的边界处理能力。

### 变更

- 删除事件的全系统 timezone 配置。Cron 统一按主机时区解释；加载旧事件时忽略 legacy timezone 字段，若其与主机时区不同则写入事件历史告警。
- 周期任务节奏现在由 `schedule` 定义；`recurrence` 仅保留为可选的人读标注。paused、cancelled、escalated 任务不会被自动恢复；迁移期间若仍存在旧 schedule 事件则让位，避免重复触发。
- 同步更新单文件周期任务模型、自适应 task driver 定时、事件调度、修复与任务收尾相关的运行时文档和 playbook。

- 默认根目录从 `~/.pi/pipiclaw/` 迁移到 `~/.pipiclaw/`。使用默认路径（未设置 `PIPICLAW_HOME`）的用户会被自动迁移：启动时若新目录尚不存在、旧的 `~/.pi/pipiclaw/` 仍在，就把旧目录整体移动到新位置，无需手动操作。设置了自定义 `PIPICLAW_HOME` 的用户不受影响。该自动迁移是临时兼容，将在 0.9.0 移除。

- 加固行为评测的门禁与报告：required case 在没有任何有效 trial 时会失败，grader 结果明确区分代码断言与模型判定，报告新增判别力诊断和失败原因明细。
- 新增有界的 `EVAL_CONCURRENCY` 评测并发配置，同时默认保持串行执行；评测构建启用增量编译。

## [0.8.7] - 2026-07-17

### 变更

- 统一并约束运行时日志：单一 `level` 同时控制 console 与文件输出，console 采用统一的「时间 级别 事件名 消息 key=value」格式，并对敏感字段（token、cookie、`authorization`、secret、环境变量值）脱敏，长诊断字符串会被截断。默认 `info` 只保留运行生命周期、请求处理、投递、降级和失败等关键事件；工具参数/结果、模型 thinking 和完整回复仅在 `debug` 输出。文件落盘改为非阻塞且有界，日志洪峰不再会拖慢运行时。
- 精简 Pipiclaw 自有 system prompt（spec 026）：删除与 tool schema 重复的工具目录（schema 才是权威），压缩 identity/contract/boundary 文案，runtime guide 目录改为「头部打印一次绝对目录 + 每条一句 trigger」。runtime-authored 内容从约 1,047 降到约 390 prompt units。
- 预算改用「prompt units」（CJK 感知、无需 tokenizer）度量，取代原来的单一全局字符池。SOUL.md 与 AGENTS.md 各有独立且宽松的预算（SOUL 3,000 units / 24,000 chars，AGENTS 6,000 units / 48,000 chars），彼此以及与 runtime 目录、skills 都不再相互挤压。skills 仍完全交由 pi 管理、不计入预算。
- periodic 的 `[SILENT]` 协议改为随 periodic 事件 trigger 下发，不再常驻 system prompt；自动的每回合上下文（recall、任务议程、首轮 bootstrap）新增独立 unit 上限，超限时按完整 item 丢弃并给出检索工具的下一步。`/context` 现按 units 报告 runtime-authored 合计与 SOUL/AGENTS/skills 归属。
- Pi 依赖从 0.80.3 升级至 0.80.10，并迁移认证与模型解析所需的异步 `ModelRuntime` API。

### 移除

- **破坏性（beta API）**：包不再导出 `HARD_TOTAL_BUDGET_CHARS` / `SOFT_TOTAL_BUDGET_CHARS`。它们支撑的 32k 全局收缩机制已删除；runtime-authored 预算改用 `RUNTIME_PROMPT_TARGET_UNITS` / `RUNTIME_PROMPT_HARD_UNITS`。

### 修复

- `clipTextByPromptUnits` 现在会在裁剪 marker 超出剩余预算时兜底，使 recall / 任务议程 / 首轮 bootstrap 的注入始终满足 `injectedUnits ≤ maxUnits` 契约，不再因单个裁剪边界溢出而超量注入。
- 修复多项可靠性与安全问题：无效 command guard 正则现在会在加载时给出诊断；直接 Web 请求会固定到网络守卫校验过的 IP，避免 DNS rebinding TOCTOU；异步 session event 失败不再形成未处理 rejection；此前被吞掉的后台任务与记忆召回错误现在会记录日志；`task_manage` 错误提示补充 `candidate` 操作。

## [0.8.6] - 2026-07-14

### 新增

- 记忆管理现在为每个条目维护结构化元数据，涵盖类型、来源、信任级别、敏感性、生命周期状态和召回使用情况。新增 `/memory` 命令，可在不消耗 LLM 回合的前提下查看记忆状态、条目 ID 与详情、待处理建议和 tombstone 数量。
- 记忆固化与审查现在共用同一份增量来源窗口；持久遗忘会记录 tombstone，防止已删除的记忆被自动重新写入。

### 变更

- 自动记忆采集现在应用来源与敏感性策略，召回会记录逐条使用情况，维护活动也会更清晰地呈现在审查日志和用量核算中。

### 修复

- 任务审批豁免现在会在任务更新和控制命令中保留，不再因状态变更而丢失。

## [0.8.5] - 2026-07-12

### 新增

- Pipiclaw 现在通过可预算、有序的 section pipeline 自主构建系统提示词：替换 pi 默认基础提示词，同时保留 pi skill 命令；workspace identity 和 instructions 会安全包裹，频道专属信息移入动态轮次上下文。
- `/context` 与 `/context detail` 现在展示 section 体量、缓存类别、诊断信息，以及分离的 Pipiclaw 内容指纹和最终 provider prompt 指纹；调试提示词 dump 同时附带 manifest。

### 修复

- 明确 section 的 all-of 工具依赖与 playbook 的 any-of 工具依赖，新增过大 skill 索引的可执行告警，并允许在活跃轮次中使用 `/context`。
- 提示词 dump 的端到端测试现在校验实际发送给 provider 的完整 prompt 哈希。文档同步记录了延后的 skills 硬预算、provider 缓存日期行为和待完成的行为评估工作。

## [0.8.4] - 2026-07-12

### 变更

- 将频道轮次生命周期统一收敛到 `ChannelRunner`：钉钉派发、TUI、任务调度与状态渲染均从同一份显式轮次状态派生忙碌与停止状态，并共用 runtime 频道队列。
- 非活跃频道的记忆维护现在使用轻量、磁盘驱动的上下文，不再创建并长期保留完整 agent runner。任务工具、任务摘要和 task driver 统一受 `tools.tasks.enabled` 总开关控制。
- 更新配置与运维指南，并新增按实际实现编写的架构指南，说明运行时拓扑、消息生命周期、并发边界、记忆分层和运维不变量。

## [0.8.2] - 2026-07-11

### 变更

- 未知斜杠命令（如笔误 `/modle`）现在在派发层直接拒绝并提示 `/help`，钉钉与 TUI 同步生效，不再作为普通消息发给模型。斜杠命令的帮助文本、TUI 补全与忙碌提示改为单一元数据源生成。
- README 按用户可感知的能力重写，替代按迭代累积的功能公告；浓缩 AI Agent 安装说明，删去与 `docs/` 重复的章节。`docs/scaling-and-concurrency.md` 精简为持久有效的并发模型；`docs/configuration.md` 与 `docs/deployment-and-operations.md` 同步修缮（可观测性入口、备份清单补 `security.json`、task driver 排障）。

### 新增

- Runtime 知识改为仿 pi 的渐进式组织：九份带触发 metadata 的只读 playbook 随包发布到 `dist/playbooks/`，系统提示只保留所有权/安全不变量、task 恢复纪律和自动生成的小型索引。目录覆盖 runtime 导航、记忆与学习、事件调度，以及任务规划/推进/周期/委派/验收/修复；runtime 事实不再复制到 workspace `AGENTS.md` 或 skill，用户/团队层保持独立。第三方 agent 工具明确解耦：删除内置 agentmux 传感器，工具命令和完成态检测归用户可执行文件与 workspace skill。closeout playbook 同时补齐 independent verification + external approval 的 hash-safe 顺序。

## [0.8.0] - 2026-07-10

### 新增

- Task Loop v2 完成轻量自主工作闭环：每个 driver 回合都会带上紧凑的 Task Capsule（标题、状态、最近 checkpoint、下一动作和剩余 attempt 预算），完整 Markdown task 仍是人可读的唯一事实源。
- 操作者控制面：`/tasks run <id>` 会恢复任务，并在 DingTalk runtime 可用时立即进行持久入队；`/tasks stats [id]` 不消耗 LLM 回合即可报告 attempt、token、成本、墙钟时间、最近结果与验收状态。
- 对 task-driver 正在执行的任务发送 `/stop` 时，runtime 会先持久 `pause` 任务，再中断当前模型回合，避免用户暂停后发生意外自动续跑。
- 新增 Task Loop v2 设计规格（`dev-docs/specs/archive/024-task-loop-v2`），明确 at-least-once、有界 token 开销、状态机、恢复路径和有意保留的非目标。

### 变更

- v2 最终流程变为显式且可检查的：wake/event/user run → durable dispatch → 有界 driver attempt → 原子 checkpoint → continue、wait、verify、pause 或 escalate。它保持 file-native、单进程，而不是演变成工作流引擎。

## [0.7.10] - 2026-07-10

### 新增

- 受治理任务 control（P1）：priority/deadline/next-action、累计 attempt/token/cost/wall-time 预算、副作用策略、父子依赖、隔离意图和验收状态都经过校验。原生 driver 不调用 LLM 即可检查硬限制与终止性依赖，回写真实用量，并在超限时升级而不是继续循环。
- 独立验收：任务骨架新增 Verification；`subagent purpose=verify` 以只读 checker 运行并持久化绑定 task body 的证明，供 `task_manage verify` 导入。缺少/过期/失败的验收、未完成依赖/子任务或未授权外部动作都会阻止 `done`。
- `/tasks approve <id>` 提供显式外部动作授权；runtime 直接记录授权人/时间，`task_manage` 无法自授予。
- 长任务分解与隔离（P2）：parent/child 与 `dependsOn` 会门禁执行/收尾，并拒绝缺失、自指和成环关系；`subagent isolation=worktree` 可创建或复用 task-owned host git worktree，并返回 path/branch。
- 内建 task driver：DingTalk daemon 原生按 `status`/`wake` 确定性扫描并唤醒 actionable task，长程工作不再要求手工安装 heartbeat event、`tasks-pending.mjs` 或配套 `.checkin`。派发会跳过运行中的 channel、跨 channel 轮转、限制单 tick 数量；台账有进展时短冷却续跑，无变化时长退避，避免 token 热循环。
- `task_manage progress`：在一次原子文件替换中追加 Current Cycle checkpoint 并更新 status/wake/recurrence。工具注册时，系统提示会自动注入完整任务生命周期 SOP。
- 新增 `settings.taskDriver`，可控制 driver 开关、续跑冷却、停滞重试与单 tick 派发上限；默认值保守且所有数值都有安全范围。
- task driver 的冷却判断现已基于语义任务状态而非文件 mtime：usage/cost 核算不会再把无进展的受治理任务误判为应短间隔续跑。
- 新增 `/tasks pause <id>` 与 `/tasks resume <id>`，让用户可持久暂停和恢复自主唤醒。
- 新增 `task_manage start-cycle`：已完成的周期任务可原子开启具名新周期；上一周期的可见进展进入 History，并清空本周期 usage、approval、verification 与 worktree 状态。
- 持久 synthetic dispatch：scheduled event 与 task-driver wake 会先写入 `state/dispatch/`，再进入内存 channel queue。lease 保护正在处理的工作；重启后会重放 pending 或过期 dispatch，提供有意识的 at-least-once 投递语义。
- 已过期 one-shot event 现在会在恢复时执行一次，不再静默删除；periodic event 保持既有 cadence 与 queue-full 语义。
- 质量闭环入口：`task_manage candidate` 会把所有验收项已勾选的工作转入 `verifying`；native driver 下一回合会给出只做 checker 的明确指令，而非继续实现。
- 独立 verifier attestation 除 task body 外，在 host Git checkout 中还绑定 HEAD、status、暂存与未暂存 diff 的 SHA-256 artifact subject。导入 PASS 或完成任务时若产物已变化，会拒绝旧验收。

### 变更

- `/tasks`、task agenda 与 `/tasks doctor` 现在展示治理状态；`task_manage` 新增 `verify` / `cancel`，progress 会使旧验收失效。
- task `wake` 成为普通恢复的单一条件。task-owned one-shot `.checkin` 进入兼容退役：升级期间 driver 会短暂让 live checkin 负责交接，`/tasks doctor` 会建议删除；周期任务仍只用 `.schedule` 开启新周期。
- 任务摘要现在读取 Current Cycle 的最后一条记录，不再被骨架创建时的第一条默认文本长期遮住，注入议程会反映真正的最新进展。

## [0.7.7] - 2026-07-09

任务台账加固：收紧 task/event 生命周期，让长程自主工作拥有更清晰、可审计的控制面，同时不再引入新的用户概念。

### 新增

- `task_manage create`：创建标准化任务台账，包含 frontmatter 以及 `Goal`、`DoD`、`Manual`、`Current Cycle`、`History` 等固定章节，为长任务提供唯一的规范起点。
- `/tasks doctor`：在钉钉与 TUI 中新增只读诊断命令，用于检查任务/事件一致性，包括 frontmatter 损坏、已归档任务仍有 live event、孤儿 task event、周期任务缺 schedule、check-in 不匹配、缺少标准台账章节等问题。每个问题都带可执行的下一步建议。
- 抽出共享的 task event 命名与 task ledger 章节辅助函数，使运行时命令和工具由同一份实现强制执行相同约定。

### 变更

- `task_manage done` 现在要求提供完成 `summary` 与 `evidence`，会向任务台账追加 `Completion Evidence` 章节，再标记 done 并归档。可选的 `residualRisk` 会随证据一起记录。
- 周期任务清理现在只保留规范的 `task.<channel>.<taskId>.schedule.json` 周期 schedule；任务完成时会删除生命周期 check-in 与委派工作轮询事件，避免残留唤醒。
- `/tasks` 帮助、自动补全、文档和任务诊断现在在钉钉与 TUI 中更一致地呈现任务台账模型。

## [0.7.6] - 2026-07-09

工具集增强（spec 021）：落地四条设计内核——token 经济、错误即导航、一个入口吃一类需求、长任务不阻塞回合——但不扩张工具清单，保持 pipiclaw 精简长程助手的定位。

### 新增

- `grep` 工具（T2）：正则文件内容搜索，执行层薄、JS 侧塑形厚——按文件分组、before=1/after=3 上下文、每行 512 字符截断、单文件匹配上限（多文件 20 / 单文件 200）、20 文件/页 + `Use skip=N` 翻页、空结果放宽建议。`pattern`/`path` 经 `shellEscape`、`glob` 经正则转义，`path` 走 path-guard。子代理可用以支撑研究。由 `tools.grep.enabled` 门控（默认开）。
- 后台 bash 作业 + `job` 工具（T3）：`bash async:true` 经 `nohup` 在 executor 世界里启动命令并立即返回作业 id，长命令（`npm install`、爬虫）不再占用频道 run queue。`job` 工具（op `list`/`poll`/`cancel`）用于查看与控制，`poll` 短时阻塞等待首个作业完成。作业完全活在 shell（host 或 docker）里，状态进程内、不持久化（重启后旧作业标 `lost`），每频道并发上限 5，硬超时由 JS 侧强制。仅主 agent 可用（子代理不可后台）。由 `tools.jobs.enabled` 门控（默认开）。
- `read` 目录与 PDF 支持（T5）：读目录返回深度 2 的目录树（每目录 12 项、`[+N more]`、`(empty directory)`）；读 `.pdf` 经 `pdftotext -layout` 走现行 offset/limit/截断管线，缺二进制或扫描件/图片时优雅降级并附下一步指引。
- `web_fetch` 缓存 + 分页（T6）：抓取后的可读文本按频道缓存（`sha256(mode\nurl)` 键、15 分钟 TTL、LRU 上限 20 个文件），`offset`/`limit` 直接翻缓存不重抓；截断尾注改为可照做的「带 offset=Y 重新调用（走缓存、不重抓）」指令。每页重新附上不可信内容横幅。
- `AGENTS.md` 错误导航化规约（T1）：任何工具的错误或截断输出必须包含一条可照做的下一步指令。已应用于 `read` 越界/空 offset、`bash` command-guard 拦截、`session_search` 空结果。
- `edit` no-op 循环防护与 diff 回显（T1）：对同一文件同一 payload 连续 3 次字节级 no-op 升级为硬错误，提示重读锚点而非加宽 `oldText`；成功 edit 现在在结果中回显紧凑（≤40 行）diff，模型极少再需一次验证性重读。

### 变更

- `memory_save` 演进为 `memory_manage`（T4），含 `save`/`search`/`forget` 三个 op，净增工具数 0。`search` 是对提炼后 `MEMORY.md`/`HISTORY.md` 的廉价确定性点查（复用 recall 打分、关闭模型 rerank）；`forget` 删除唯一命中条目、拒绝歧义目标。所有写操作经共享的 channel-maintenance 队列串行，消除了直接 `edit` `MEMORY.md` 与后台 consolidation 的竞态。gate 键沿用 `tools.memory.save.enabled`，避免重置用户已有配置。
- `skill_list` 与 `skill_view` 合并进 `skill_manage`（T7）：一个 op 风格工具（`list`/`view`/`create`/`patch`/`write_file`）取代三个，省两行 prompt hint。gate 沿用 `tools.skills.manage.enabled`。
- `bash` 拦截器（T8）：`tools.bashInterceptor.enabled`（默认开）时，把几类最明确的裸 shell 形态（`cat <file>`、递归 `grep`/`rg`、`sed -i`/`perl -i`）导向对应专用工具。运行在 command-guard 之后（guard 始终看到真实命令）、rtk 之前；带管道/复合的命令原样放行。依赖 T2。
- 系统提示现在明确指示模型不要用 edit/write 直改频道 `MEMORY.md`/`HISTORY.md`——这些文件由运行时管理，须走 `memory_manage`。

### 修复

- 后台作业：运行态作业上报的 `durationMs` 是绝对 epoch 时间戳而非已运行时长，导致 `job` 工具对在跑作业渲染出天文数字时长。
- 后台作业：完成或超时的作业此前只在模型恰好调用 `list`/`poll`/`cancel` 时才被回收，因此一个从不轮询的作业会永久占用并发槽位，最终可能锁死该频道的全部 `async`。现在由一个低频内部 sweeper reconcile 运行中作业（不唤醒频道）并释放其槽位。
- `bash` 拦截器：递归 `grep` 规则未做结尾锚定，导致合法的管道递归 grep（`grep -rn foo . | wc -l`）被误拦。现已排除管道/重定向字符并锚定行尾，与 `cat`/`rg` 规则对齐。
- `grep`：`details.matchCount` 统计的是页内文件的全部匹配数而非实际展示数，在文件匹配被截断时过报。
- `memory_manage` `forget` 现在向频道维护日志（`memory-review.jsonl`）写一条审计行（`reason: "user-forget"`，含被删条目），使 forget 可审计，而不再只能从 `.memory-backups/` 恢复。

## [0.7.5] - 2026-07-08

### 新增

- 任务台账支持（spec 019/020）：在 `docs/tasks.md` 中记录按 channel 隔离的 `workspace/<channelId>/tasks/*.md` 约定、心跳模式、任务/事件命名方案和操作流程。
- 新增 `event_manage` 工具，让主 agent 可以创建、更新和删除定时事件文件，并在写入前完成格式校验、channel 所有权检查、immediate/自唤醒防护、cron 频率限制、preAction 命令守卫和原子写入。
- 在钉钉与 TUI 中新增只读 `/tasks` 命令，支持查看 active 任务列表、archive 列表和单任务详情，并保持按 channel 隔离。
- 新增确定性的任务议程注入，由 `settings.taskDigest` 控制，把 active 任务的 frontmatter 与标题作为有界背景上下文注入主 agent 回合，无需依赖 LLM 主动扫描任务目录。
- 新增 `task_manage` 工具，用于结构化更新任务 frontmatter、列出任务，以及在任务完成时执行归档和相关 checkpoint 事件清理。

### 变更

- `event_manage` 现在仅在 periodic 事件带 `preAction` 门控时允许更短调度间隔：无门控 periodic 仍保持 30 分钟下限，带门控 periodic 可降到 5 分钟，用于用户提供的完成态传感器。
- 补充任务可见性、委派工作回访，以及任务文件、事件 checkpoint、周期性心跳传感器之间关系的文档。

## [0.7.4] - 2026-07-07

### 新增

- rtk 命令优化器（`tools.rtk`）：为 `bash` 新增可选的 [rtk（Rust Token Killer）](https://github.com/rtk-ai/rtk) 集成，在执行前把已知的只读命令改写成 token 精简的 `rtk` 等价形式（例如 `git status` → `rtk git status`），从而压缩返回给模型的输出。仅通过 `tools.json` 中的单个开关 `tools.rtk.enabled` 启用（默认关闭）；改写规则全部由 rtk 的 `rtk rewrite` 契约提供，pipiclaw 不内联任何规则，也不暴露任何实现细节参数。改写发生在命令守卫**之后**，因此 `command-guard` 始终针对操作者的原始命令做校验；主 agent 与子 agent 的 bash 都生效；可用性探测走命令的**实际执行环境**（host 的 PATH，或 Docker 沙箱内部）并按 executor 缓存结果；且为尽力而为——任何失败（rtk 未安装、超时、无等价命令）都会静默回退到原始命令，因此启用 rtk 永远不会让 bash 命令失败。判定以 `rtk rewrite` 的 stdout 为准而非退出码，因为 rtk 0.43.0 在成功改写时退出码为 3，尽管其 `--help` 声称为 0。

## [0.7.3] - 2026-07-05

### 变更

- 在移除 Windows 支持（0.7.1）以及新增 `/status` / `/usage` 命令之后同步文档：删除 README 中过时的 Windows/WSL host 模式章节和已失效的 `PIPICLAW_SHELL` 环境变量，将 Node 最低版本更正为 `>=22.19.0`（与 `package.json` engines 对齐），在 README 与扩展性文档的忙碌命令表中补上 `/status` 和 `/usage`，并刷新 `CLAUDE.md`（移除已删除的 `attach` 工具与过时的包名说明）和 `configuration.md`（SDK 包名、`security.json`、`PIPICLAW_LOG_LEVEL` / `PIPICLAW_LOG_FILE`）。

### 移除

- 移除 knip 无法发现的死代码（其 `ignoreExportsUsedInFile` 设置会把文件内自引用的导出当作“已使用”）：`createPipiclawBaseTools` 辅助函数（已被工具注册表取代）及其公共 barrel 导出、`ChannelStore.getLastTimestamp`、从未被发射的 `auto_compaction_*` 会话事件分支（联合类型收窄到仍在使用的 `compaction_start` / `compaction_end`），以及会把旧结构静默强转成全 add op 的 `memoryEntries` 巩固回退分支。

### 修复

- 记忆候选文件读取不再吞掉非 ENOENT 错误：权限或 IO 失败现在会正常抛出，而不再被当作“文件不存在”，与其他记忆读取路径保持一致。

### 开发

- 去重内部辅助函数：新增共享的 `readOptionalTextFile` / `isNodeError`（`src/shared/fs-utils.ts`）支撑各记忆文件读取路径，`eventNameFromFilename` 与 `parseUpdateHeadingTimestamp` 改为单一实现，`ChannelStore` 改用共享的 `SerialQueue` 替代手写的写入链。

## [0.7.2] - 2026-07-05

### 新增

- 终端 TUI（spec 018）：新增 `pipiclaw tui` 子命令，可直接在终端与 agent 对话，复用与钉钉运行时**同一套**配置、记忆和每 channel 会话，且**无需配置任何钉钉凭据**。TUI 通过 `prepareAppServices` 与守护进程路径共享 app 服务（settings、tools、security、沙箱校验），但跳过钉钉门控，因此无需填写 `channel.json` 也能运行，且从不构造 `DingTalkBot`。
  - 在 TTY 下渲染全屏 pi-tui 前端（滚动记录、状态行、流式进度、斜杠命令补全）；非 TTY 输入（管道/重定向）与 `--print` 会自动回退到纯文本前端。
  - 参数：`--channel <id>` 挂接到任意历史对话（例如 `dm_<staffId>` 可共享某个钉钉会话的记忆；默认 `tui_local`）；`--print`/`-p` 执行一次性非交互回合（prompt 取自命令行参数或 stdin）后退出；`--quiet`/`-q` 只打印最终答案；`--plain` 强制纯文本前端；`--sandbox=host`（默认）或 `--sandbox=docker:<name>` 选择工具隔离方式。
  - 续接是隐式且按 channel 进行的：用相同 `--channel` 重新运行即从 `context.jsonl` 还原上一轮对话——没有 `/resume` 命令，更长期的事实通过记忆层跨会话带回。
  - 斜杠命令：`/help`、`/new`、`/compact`、`/session`、`/status`、`/model`、`/usage`、`/events`、`/steer`、`/followup`、`/stop` 和 `/exit`；启动欢迎横幅；`Ctrl-C` / `Ctrl-D` / `/exit` 可可靠退出（退出前会先落盘记忆）。
  - 输出形态由 `settings.json` 中可选的 `tui` 块（`responseMode`）控制，与钉钉的 `channel.json.responseMode` 相互独立。

### 变更

- 重构 `bootstrap.ts`，将与传输无关的 app 初始化（`prepareAppServices`）与钉钉专属的运行时装配分离，使终端 TUI 和钉钉守护进程共享同一套配置、沙箱与日志初始化，而无需重复实现。

## [0.7.1] - 2026-07-05

### 新增

- 单一备用模型回退（spec 017）：当主模型的一次任务以错误结束时（不含 `/stop` 与上下文溢出场景），运行时会切换到配置的 `fallbackModel` 并把该回合重跑一次；经过 5 分钟冷却后自动切回主模型重试。通过 `fallbackModel` 设置项配置（不设置即禁用），在 `/status` 的 `Fallback` 行展示，并以结构化 `model_fallback` 日志事件记录。

### 移除

- 移除 Windows 支持及其平台相关的复杂度：删除 `isWindowsPlatform()` 以及命令/路径守卫的 fail-open 分支（此前 Windows 会完全绕过安全守卫）、Git Bash shell 探测、`PIPICLAW_SHELL`、`taskkill` 进程终止、沙箱的 `windowsHide` 选项，将 `toShellPath`/`shellEscapePath` 合并为 `shellEscape`，去掉凭证文件权限加固中的 win32 空操作，并清理相关的 Windows 专属测试与文档章节。

## [0.7.0] - 2026-07-04

### 新增

- `edit` 工具新增 `replaceAll` 选项，可替换目标文本的全部匹配，而不再要求匹配唯一。

### 变更

- `bash` 现在把非零退出码作为正常结果内联返回（附带退出码），而不再抛出错误，因此 `grep`、`diff`、`test` 等命令的退出码被当作数据而非工具故障。
- 收紧工具输入 schema：为 `skill_manage.action`、`subagent.contextMode`/`memory`、`memory_save.kind`、`session_search.roleFilter` 增加 enum 约束，为 `read`、`web_search`、`session_search`、`bash` 的数值参数增加整数边界，使非法值在生成阶段就被拒绝，而不是执行时才失败。
- `skill_view` 现在返回原始文件内容并按共享截断上限封顶，而不再是无上限、被 JSON 转义的文本；`skill_list` 和 `session_search` 改为输出紧凑 JSON。
- 围绕声明式工具注册表（`src/tools/registry.ts`）重构工具层：主工具集、子代理工具集和系统提示词的工具说明现在都从同一来源派生，而不再是三份手工维护的清单。

### 移除

- 移除未使用的 `attach` 工具；它从未被注册，且在 DingTalk 模式下不受支持。

### 修复

- 系统提示词不再与实际工具集漂移。在默认配置下（web 工具关闭），此前提示词会宣传未注册的 `web_search`/`web_fetch`，同时漏掉已注册的 `memory_save`。现在 `## Tools` 段落及每条工具相关指引都从本次会话实际注册的工具生成。
- `bash` 截断输出的落盘文件现在经 executor 写入沙箱内部，因此提示中的“full output”路径在 Docker 沙箱下对 `read`/`bash` 可达（此前是模型无法打开的宿主机临时路径）；同时移除了未 await 的写入流。
- `bash` 现在在未指定超时时应用 300 秒默认超时，因此永不返回的命令不会再把频道的 run queue 堵到用户 `/stop`。

### 开发

- 新增 spec `015-tool-registry`，记录注册表设计及推迟的后续项（工具中间件/遥测管道、`tools.json` schema 化、MCP 客户端、`read` 行号 / Read-before-Edit）。
- 新增契约测试：跨层校验注册工具集与提示词工具清单保持一致，以及工具注册表测试（名字唯一、hint 覆盖、主集/子集派生、config 门控）。

## [0.6.10] - 2026-07-03

### 新增

- 新增 `/events` 钉钉传输层命令，用于第一版定时事件管理：
  - `/events list` 列出事件文件名、类型、目标 `channelId`、`schedule` / `at` 和文本预览；非法 JSON 文件也会显示为 invalid，而不是被隐藏。
  - `/events show <name>` 展示指定事件文件的完整格式化 JSON。
  - `/events delete <name>` 删除对应的 `workspace/events/<name>.json` 文件。
  - `/events history [name]` 从 `state/events/history.jsonl` 展示最近的事件调度历史，并可按事件名过滤。
- 新增结构化事件调度历史 `${PIPICLAW_HOME:-~/.pi/pipiclaw}/state/events/history.jsonl`，以本地时间 JSONL 记录事件加载、调度、触发、preAction 结果、入队结果、删除、非法文件和取消调度等信息。
- 新增 Claude Code 使用说明文档（`CLAUDE.md`），覆盖开发命令、运行时分层、并发规则、记忆子系统边界、工具/安全结构和文档入口。

### 变更

- 事件文件解析现在由 `EventsWatcher` 和新的 `/events` 命令处理器共用，保证命令展示与运行时调度校验规则一致。
- `/events` 完全由运行时层处理，并且在频道忙碌时仍可执行，与 `/stop`、`/steer`、`/followup` 一样可用。
- `/new` 现在会把旧会话的 durable memory consolidation 放到后台执行，从而更快返回；关机和测试仍可等待这段后台工作完成。
- 更新 README、AGENTS 和事件文档，使其反映当前包作用域、运行时模块边界、app 级配置文件、`session_search`、workspace skill 管理和新的事件管理命令。
- 精简测试套件：删除重复且较慢的 `/new` runtime 测试，并把 session id 断言移动到更轻量的 command-extension 测试中。

### 修复

- 修复 `extractToolResultText(undefined)`，确保进度格式化始终返回字符串，而不会泄漏 `JSON.stringify` 对 `undefined` 的返回值。

### 开发

- 将 `knip` 死代码检查接入标准 `npm run check` 流程，并在 `tsconfig.json` 中启用 TypeScript 未使用符号检查。
- 清理新死代码检查和未使用符号检查发现的无用导出与既有 lint 问题。
- 新增聚焦的 `progress-formatter` 和 `event-commands` 测试，并补充 `/events` 命令在 DingTalk/runtime 层的路由覆盖。

## [0.6.9] - 2026-06-24

### 安全

- 修复了三处命令守卫旁路，避免危险命令绕过拦截规则：
  - `allowPatterns` 现在按命令原子（atom）做词边界锚定匹配，而不再对整条命令做子串包含判断，因此被允许的片段不能再放行链式危险命令（例如 `git status; rm -rf /`）。
  - 守卫现在会递归检查通过 `-c` 传入的 shell 脚本体（`sh`/`bash`/`zsh`/`dash`/`ash`/`ksh`，含 `-lc` 等组合标志），因此 `bash -c "rm -rf /"` 这类内容会被检查到。
  - 守卫现在会展开包装类命令（`xargs`、`env`、`time`、`nice`、`timeout`、`nohup`、`find -exec`/`-execdir` 等）并对内层命令进行守卫，因此 `xargs rm -rf /` 或 `find . -exec shred {} ;` 会被拦截。递归带有深度上限。

### 变更

- 将 pi 依赖组从 `0.75.5` 升级到 `0.80.2`，包括 `@earendil-works/pi-ai`、`@earendil-works/pi-agent-core` 和 `@earendil-works/pi-coding-agent`。
- 适配 pi `0.80.x` 的 API 拆分：内置模型读取改为使用 `@earendil-works/pi-ai/providers/all`，并为新版资源加载器补充所需的项目信任方法。
- 项目许可证从 Apache License 2.0 改为 GNU Affero General Public License v3.0。

### 修复

- `/stop` 现在除了中止进行中的任务外，还会丢弃该频道中已排队但尚未开始的消息，因此突发的连续消息不会在用户要求停止后继续运行。
- 投递层现在只在最终回复确认送达后才归档，因此当发送失败时，会话日志不再错误地声称机器人已回复。
- 当事件队列已满时，一次性/即时事件不再被静默丢弃：源文件会被保留，并写入 `.error.txt` 标记记录此次丢失。周期事件不受影响（会在下一个 tick 再次触发）。
- 钉钉 AI 卡片创建现在按频道做单飞（singleflight），消除了卡片预热与首次进度更新可能各自创建一张卡片的竞态。
- 修复忙碌路由竞态：频道的运行中状态现在在分发时同步设置，因此同一 tick 内到达的第二条消息会被正确路由为 steer/follow-up，而不是开启一次新的运行。
- 关机时的记忆巩固现在也会持久化那些只产生了 durable 活动、但没有最终 assistant 回合的纯工具会话（此前会被跳过）。

## [0.6.8] - 2026-05-26

### 新增

- `/session` 命令现在会在自动路由 provider（如 OpenRouter、Cloudflare AI Gateway）实际命中的模型与配置模型不同时，显示真实使用的模型；运行时也会在每次任务结束时将实际模型写入日志。
- edit 工具结果新增标准 unified `patch` 字段，与现有自定义 `diff` 字段并存，可直接供 diff 渲染消费方使用。

### 变更

- 将 pi 依赖包名从 `@mariozechner/pi-*` 迁移到 `@earendil-works/pi-*`，版本从 `0.70.2` 升级到 `0.75.5`（上游在 `0.74.0` 重命名了包作用域）。Pipiclaw 使用到的所有公共 API 符号在此版本范围内保持不变。
- Node.js 最低版本要求从 `>=22.0.0` 提升到 `>=22.19.0`，对齐 pi `0.75.0` 引入的硬性下限。

## [0.6.7] - 2026-05-26

### 新增

- 在 `channel.json` 中新增 `responseMode`，支持三种模式：`full_progress_then_plain_final`（默认）、`rolling_progress_then_plain_final` 和 `final_card_only`。该模式会派生出两个正交特征（进度展示风格与最终投递目标），运行时不再直接判断枚举字符串。
- 在 `channel.json` 中新增 `cardAutoLayout`（默认 `true`），作为用户可读的钉钉 AI 卡片宽屏开关。

### 变更

- 在 `final_card_only` 模式下，运行时会隐藏中间过程输出（`tool`/`thinking`/compaction/retry/error 进度），改为单阶段只在 AI 卡片流式呈现最终答案。

### 移除

- 移除 `progressDisplay` 渠道配置项以及旧值 `responseMode: "progress_then_plain_final"` 别名；两者现在都会在启动时被拒绝。

### 修复

- 修复钉钉宽屏卡片参数传递：AI 卡片创建请求改为使用 `cardData.cardParamMap.sys_full_json_obj` 并传入 `{"config":{"autoLayout":...}}`，与钉钉文档要求一致。
- 修复 `final_card_only` 模式下中间 assistant 文本被当作卡片进度推送的问题；现在过程输出被完全抑制（投递层也加了兜底），只有最终答案会写入卡片。
- 修复钉钉在一次短暂断连后重连永久卡死的问题。重连退避 sleep 与重连调度器共用同一个 timer 字段，导致退避等待期间到达的 WebSocket `close` 事件会清掉退避 timer，使 `isReconnecting` 永久停在 `true`，从而阻塞之后所有重连尝试。现在退避 sleep 使用独立 timer，`scheduleReconnect` 不再抢占进行中的重连尝试，且 `>90s` 连接超时看门狗会主动发起重连，而不再只是打日志。

## [0.6.6] - 2026-04-27

### 变更

- 将 pi-mono 依赖组升级到 `0.70.2`，包括 `@mariozechner/pi-ai`、`@mariozechner/pi-agent-core` 和 `@mariozechner/pi-coding-agent`。
- 将自定义工具 schema 从 `@sinclair/typebox` 迁移到 `typebox` 1.x，以兼容新版 pi 的工具参数校验路径。
- 将频道会话替换逻辑迁移到新的 `AgentSessionRuntime` 流程，用于 `/new`、fork 和 session switch 操作。

### 修复

- 修复任务忙碌窗口中的 follow-up 消息竞态：当当前任务已经结束时，迟到的 follow-up 不再丢失或错误排队，而是重新作为普通任务处理。
- 将 `/new` 命令的后续确认消息移动到替换后的 session context 中，避免 pi 在 session replacement 后使旧 extension context 失效导致确认消息丢失。
- 将记忆边界记录从已移除的 `session_switch` extension 事件迁移到当前的 `session_start` 事件模型。

## [0.6.5] - 2026-04-20

### 新增

- 在 `channel.json` 中新增 `busyMessageDefault`，允许钉钉机器人配置任务运行中收到普通消息时默认走 `steer` 或 `followUp`；配置同时接受小写别名 `followup`，并会在启动阶段拒绝无效的显式配置值。
- 在 `channel.json` 中新增 `progressDisplay`；`rolling` 模式会在任务运行中只保留最近进展，并在最终回复发送后将进度卡片收起为一行完成摘要。

## [0.6.4] - 2026-04-19

### 新增

- **记忆成长与召回引擎**：对 Pipiclaw 长期记忆和程序化记忆（Procedural Memory）的全面升级
  - **会话搜索**：新增 `session_search` 工具，允许 Agent 直接在当前频道的冷存储日志（`context.jsonl` 和 `log.jsonl`）中搜索历史细节
  - **回合后审查**：新增专注的发掘流水线（post-turn review），评估对话中是否有值得沉淀的长期事实或工作流，将“智能抽取”与“基础会话维护”解耦
  - **程序化记忆 (Skills)**：Agent 现在可以使用新增的 `skill_manage`、`skill_list` 和 `skill_view` 工具，主动创建、修补和管理 workspace skills
  - **记忆审计日志**：记忆提升、建议和丢弃的决策现在会透明地记录在 `memory-review.jsonl` 中，并支持 1MB 自动文件轮转
- **记忆维护调度器**：新增内置后台 scheduler，将记忆维护从用户等待的 turn 路径中批量移出
  - 在 `${PIPICLAW_HOME}/state/memory/` 下新增每个 channel 的隐藏调度状态，用于记录 dirty 标记、上次运行时间、阈值计数和失败 backoff
  - 新增 session refresh、durable consolidation、growth review、structural cleanup/folding 四类后台维护任务
  - 四类任务在调用 LLM 前都先经过本地 no-LLM gate；无新内容、channel 活跃、未达阈值或处于 backoff 时会直接跳过，不消耗模型 token
  - 记忆维护保持为内部机制，不通过 `workspace/events/` 暴露，也不会注入 synthetic DingTalk turn

### 变更

- 收紧了记忆文件边界：`MEMORY.md` 现在只存放长期有效的事实与决策，防止瞬时任务状态污染长期记忆
- 普通 turn 结束后现在只记录 memory activity 和计数；session refresh、durable consolidation、回合后 growth review、cleanup 和 history folding 都迁移到后台维护任务
- `HISTORY.md` 继续聚焦 compaction、`/new`、shutdown 等边界摘要；后台 durable consolidation 只写入 durable channel memory
- 记忆召回 rerank 默认改为 `"auto"`，本地排序置信度高时不调用模型，只在候选接近且问题明显依赖历史/偏好/决策时使用模型 rerank
- `session_search` 的模型摘要默认保持关闭，并且在空 query、无结果或短 preview 时即使开启也会跳过 LLM 摘要
- 为回合内的多次会话日志搜索添加了 30 秒 TTL 的语料缓存，显著加速同回合检索
- `memoryGrowth.minSkillAutoWriteConfidence` 现在会尊重更严格的用户配置，同时对 workspace skill 自动写入保留 `0.9` 的安全下限
- 清理了调度器接管后不再使用的旧 memory lifecycle wiring，并从公共 API 中移除了废弃的 `runBackgroundMaintenance` wrapper
- `skill_list` 现在改用异步文件系统 API，与其他 workspace skill 工具保持一致

### 修复

- 加固了技能执行的安全性：扩展规则以拦截各类 prompt 注入变体、`wget` 管道执行、`dd`、`mkfs` 以及 `.env` 等凭证文件扫描
- 增强了记忆抽取的 JSON 解析鲁棒性，现在可以优雅处理 LLM 返回的 markdown 代码块包裹
- 修复了原子写入时的竞争条件，避免因时间戳漂移导致失败回滚时残留临时文件
- 限制频道会话语料库最大加载量为 5000 条，防止超大耗时频道触发宿主机内存风险
- 删除了已经失效的旧 idle timer lifecycle 测试，并围绕新的 scheduled-maintenance 模型更新了记忆测试
- 修复 scheduler 的 channel 选择逻辑，避免活跃 channel 消耗唯一的 per-tick 维护名额而跳过其他可维护 channel
- 修复 `session_search` 构建语料时重复处理 `context.jsonl` 的问题
- 修复 review log rotation，使触发轮转的新 entry 保留在 active log 中
- 统一 memory 与 skill 的原子写入实现，在失败时清理临时文件，并统一 memory 侧串行队列实现
- 更新 session-memory E2E 测试，使其通过内置 memory scheduler 验证 scheduled `SESSION.md` refresh 路径

## [0.6.3] - 2026-04-14

### 新增

- CLI 现在支持 `--version`，可直接输出当前 Pipiclaw 版本号并退出
- 运行时文档补充了更清晰的扩展性、并发性，以及 DingTalk Stream 重连行为说明，便于长期部署运维

### 变更

- 精简了构建和运行时依赖，移除了冗余包，并将 `chalk` / `shx` 替换为 Node.js 内置能力，减少安装体积和 lockfile 噪音

### 修复

- DingTalk Stream 重连现在由 Pipiclaw 作为唯一重连控制方，禁用了 SDK 自动重连，避免出现彼此竞争的重连循环
- Stream socket 在重连和关闭时现在会进行确定性清理；对无法正常关闭的陈旧 socket 会进行强制终止
- 异常网络下挂起的 DingTalk Stream 连接尝试现在会超时退出，而不会无限期卡死整个重连循环

## [0.6.2] - 2026-04-11

### 新增

- 新增了 Pipiclaw 与 Hermes 的对比参考文档，以及从 Hermes 运行时中提炼出的经验总结
- 新增了归档后的代码审查修复规范文档，记录 2026-04-11 代码审查中的问题、决策和修复结果

### 修复

- 事件 `preAction` 命令现在会通过配置好的 sandbox executor 执行，而不再直接在宿主机上运行，因此定时事件会与普通工具执行遵循相同的 host / Docker 隔离规则
- `MEMORY.md` 和 `HISTORY.md` 的更新现在会通过专门的 durable-memory 队列串行执行，原子写入也会使用唯一临时文件，以避免 consolidation 和后台维护并发时的写入竞争
- `read` 工具现在可以正确报告空文件、带尾部换行文件和不带尾部换行文件的总行数及行窗口边界
- 用于兼容 SDK 的 compaction 配置 getter 现在会正确尊重用户配置的 reserve / keep-recent token 值，而不再退回到硬编码默认值

## [0.6.1] - 2026-04-10

### 新增

- 事件文件现在支持 `preAction` 命令门控，可在真正排队到 LLM 会话之前先进行确定性判断，从而跳过不需要触发的定时任务
- 现在会在超大输入消息以及排队中的 steer / follow-up 消息进入前，预先执行上下文压缩判断，避免 projected context usage 过高

### 变更

- 记忆召回候选加载现在采用感知文件变化的缓存，并收紧历史片段选取范围，提升长生命周期通道上的 recall 性能
- DingTalk AI Card 流式输出现在会追加增量内容，而不是每次都重放整段文本，并改进了预热和最终收尾行为
- compaction 进度和失败信息现在会提供更清晰的运行时反馈；当 compaction 影响到一次运行失败时，也会附带更明确的恢复细节

### 修复

- `/new` 及相关会话命令在 channel runner 内的绑定现在能够保持正确工作
- 后台记忆维护现在获得了更长的超时时间，减少 compaction 密集场景下的误报失败

## [0.6.0] - 2026-04-07

### 新增

- 在启动阶段新增了对 `settings.json`、`tools.json` 和 `security.json` 非法配置值的诊断输出，包括对错误工具配置和安全配置字段的细粒度告警

### 变更

- 记忆 session 和 consolidation 的 sidecar 更新现在会对瞬时失败进行重试，而不是在第一次超时或 worker 中止时立即失败
- 围绕 DingTalk 投递、定时事件、settings、安全配置与 web 工具配置的运行时恢复和配置重载逻辑都得到了加固
- 非法的定时事件文件现在会保留 `.error.txt` 标记文件，写出解析或调度错误细节，而不是无提示消失
- DingTalk AI Card 投递现在会在交互式运行中更早预热卡片，并在 stop、abort 和最终响应路径上更可靠地清理卡片状态

### 修复

- Windows 上的命令守卫和路径守卫现在可以正确应用平台特定处理，包括在 runtime 和测试 harness 中正确接入 security config

## [0.5.9] - 2026-04-06

### 变更

- 版本号提升到 `0.5.9`，用于发布最新的 web 工具与运行时修复

## [0.5.8] - 2026-04-06

### 新增

- 内建 `web_search` 和 `web_fetch` 工具，支持基于 provider 的搜索、HTML/JSON/text/image 抓取与 SSRF 安全校验
- 新增 `tools.json` 配置入口，用于内建工具设置，包括 `tools.web` provider、代理和抓取行为控制
- 在 `security.json` 中新增网络守卫配置，支持 Web 请求的 host/CIDR 白名单与重定向限制
- 在 prompt、主工具注册表和子代理中接入新的 web 工具
- 新增 web 工具 rollout 的专门设计和实现规范文档

### 变更

- Windows shell 执行现在会尊重 POSIX shell 路径，而不再强制使用 `cmd`，同时隐藏工具执行时可能闪烁的控制台窗口
- DingTalk 运行时和 web 工具现在默认遵循标准代理环境变量；旧的 `DINGTALK_FORCE_PROXY` 行为已移除
- 默认 bootstrap 生成的 `tools.json` 模板现在默认关闭 web 工具，并包含 Brave 与代理配置示例，便于首次接入

### 修复

- `web_fetch` 现在会抑制 `jsdom` 样式表解析产生的噪声告警，因此畸形内联 CSS 不会污染运行日志，同时内容提取仍能正常完成

## [0.5.7] - 2026-04-05

### 变更

- `/model` 现在除了支持精确匹配 `provider/modelId` 和精确匹配裸 `modelId` 外，还支持对完整 `provider/modelId` 做唯一子串匹配
- README 和相关文档已更新，补充说明新的 `/model` 匹配行为和 `/model turbo` 等示例

## [0.5.6] - 2026-04-05

### 修复

- 修复 macOS 下 path guard 的 realpath 处理，使 workspace、home 和 temp 路径在文件系统解析为 `/private/...` 时仍能正确判断
- 修复临时目录识别逻辑，使 macOS 运行时 temp 路径在文件安全层中得到一致处理

## [0.5.5] - 2026-04-05

### 新增

- 新增 runtime 级端到端测试 harness，可驱动真实运行时并使用模拟的 DingTalk transport
- 新增 `bash`、`read`、`write`、`edit` 等文件工具的安全守卫与审计日志钩子

### 变更

- 提升了运行时关闭阶段的 flush 和写入管道稳健性
- 统一规范了群聊 channel 目录命名，使持久化路径更安全、更可预测

### 修复

- 修复阻塞 `npm run check` 的 import 排序问题

## [0.5.4] - 2026-04-03

### 变更

- 按既有领域边界重新组织了 `src/`，将 agent、memory、model 和 settings 代码分别移动到对应模块
- 移除了根目录级别的 `src/agent.ts` 兼容 shim，并将引用更新为直接指向 `src/agent/`
- 升级 GitHub Actions 工作流到更新版本的 `actions/checkout` 与 `actions/setup-node`，并将 release 发布切换为 `gh release create`

## [0.5.3] - 2026-04-03

### 新增

- 面向用户的配置指南，覆盖 DingTalk、模型/provider、settings 与 workspace 文件
- 独立的定时事件与预定义子代理指南
- 面向长期运行的部署与运维指南，覆盖部署、日志、升级与备份
- README 中新增面向 AI Agent 的快速开始路径，提供可直接复制使用的安装与配置提示词

### 变更

- README 重新组织为两条主要入口：`For AI Agent` 和 `For Human`
- README 和配置文档现在建议正式使用时配置 AI Card，同时保留首次排障用的回退说明
- npm 发布内容现在排除了 `docs/`、`docs/specs/`、`test/` 和 `CHANGELOG.md`
- 发布构建不再产出 `.js.map` 与 `.d.ts.map` 文件，显著缩小包体积

### 修复

- 修复 `src/agent/channel-runner.ts` 中的 Biome import 排序问题

## [0.5.2] - 2026-04-02

### 新增

- 新增 agents 使用指南与更完整的 memory 设计文档
- 优化首轮记忆 bootstrap，使首次上下文加载更合理

### 变更

- memory pipeline 改为非阻塞执行，使 consolidation 和 refresh 工作不再阻塞主会话路径
- 对运行时基础模块进行了更清晰的领域拆分，包括 bootstrap 抽取和源码结构重组
- 提升了 memory 生命周期与 recall 质量，包括更好的首轮 bootstrap 行为和更稳健的运行时维护
- 改进了子代理配置解析，使其能更可靠地处理 YAML 数组和数字 frontmatter 值

### 修复

- 修复 runtime、memory 和子代理模块中的 lint 阻塞项与格式不一致问题

## [0.5.1] - 2026-04-01

说明：此仓库中不存在 `v0.5.0` git tag；通向 `0.5.0` 发布的改动在这里统一归入 `0.5.1`。

### 新增

- 通道级 memory 模型，运行时会管理 `SESSION.md`、`MEMORY.md` 和 `HISTORY.md`
- 相关记忆召回流水线，可在活跃对话中注入少量有价值的历史上下文
- 上下文感知的子代理记忆注入，让子代理可以获得受控的 session 和 memory 上下文
- 扩展了对 delivery、DingTalk 和 memory 流程的独立测试覆盖

### 变更

- 对 memory 和 recall 行为进行了整合，使其成为完整的运行时流水线，而非零散的 prompt 注入
- 为 `0.5.x` 发布线扩充了独立仓库级别的测试覆盖基线

## [0.4.0] - 2026-03-31

### 新增

- 初始独立版 Pipiclaw npm 包与 CLI 仓库
- 面向用户的 README 改进，以及独立包发布所需的 release 工作流骨架

### 变更

- 为独立发布更新了 package 元数据、Node.js 支持声明和 CI matrix
