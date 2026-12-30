# Pipiclaw 架构

> **读者**：要改这份代码的人。
> **前置**：能跑起来项目；域边界与工程规则见 [../AGENTS.md](../AGENTS.md)。
> **读完你能**：定位任一子系统的代码位置，并说清一条消息从收到到回复经过了什么。
>
> 本文按当前源码整理。近期活跃设计见[设计记录](./specs/README.md)（历史规格与复盘保存在 Git 历史及存档 Tag 中），配置细节见[配置指南](../docs/configuration.md)。版本行为变化后应同步更新本文。

## 1. 定位与总体形态

Pipiclaw 是一个面向个人与小团队的**可长期运行的 AI coding assistant runtime**，以**钉钉**（DingTalk Stream 模式 + AI Card）与 **Web Console / OpenAI Responses Web API**（`channels.webapi` 本机 Unix Socket + 可选 TCP，以及挂载于其上的 `channels.web` Codex 风格桌面工作台）为**双主渠道**。它包装 `@earendil-works/pi-coding-agent` SDK（`@mariozechner/pi-coding-agent` 的 fork），补齐长期运行所需的外围系统——工位（默认工位 `default` 自动初始化，需要分开项目时再创建其他工位；频道只是绑定到工位的地址）、定时事件、持久任务、子代理、安全护栏、用量账本。终端 `pipiclaw tui` 不是第三主力渠道，而是构建在本机 Web API Socket 之上的轻量官方终端客户端，追求**小而精、小而美**（适合冷启动验证、本机/SSH 控制台操作与 `--print` 单次调用），不与重型交互式 Coding CLI 竞逐大而全。

```
pipiclaw [run]                      # 默认：前台长驻运行时 daemon（适合 systemd / pm2 托管；新装默认仅开本地 Web API socket，钉钉按需开启）
pipiclaw start|stop|restart|status  # 内置轻量后台守护进程管理（日志写入 state/logs/daemon.log，校验 daemon.lock 防 PID 复用与误杀内嵌 TUI）
pipiclaw doctor [--json]            # 一站式只读离线体检（Node、config.jsonc、权限、模型凭据、代理与联网、渠道与守卫、角色与锁）
pipiclaw tui [--desk <名字>|--here] [提示] # 终端：Web API 本地 socket 的客户端；没有 daemon 时内嵌运行时，无需钉钉凭据
```

核心设计取向（从实现中反推出来的一致性原则）：

| 原则 | 体现 |
|---|---|
| **工位组织共享工作，频道保留独立对话** | desk 拥有记忆、任务、事件和工作文件；每个频道（`<渠道>:<渠道内地址>`）保留独立的 ChannelRunner、AgentSession 和串行队列。自定义 cwd 与外部绝对路径不会自动按工位隔离 |
| **一切串行化都显式建模** | 消息队列、投递队列、记忆写队列各司其职（见 §5），共享文件用 write-temp-then-rename 原子写 |
| **传输层与 agent 层解耦** | 渠道（钉钉、Web API）实现 `Transport`，把入站消息交给 `runtime/ingress.ts` 这一条入口；Runner 只通过 `ChannelContext` 的结构化回合输出（`emit(TurnEvent)` / `finish(TurnOutcome)`）说话，不知道有哪些渠道；终端是 Web API 的客户端，不是渠道 |
| **状态全部落在仓库外** | 配置、工作区、记忆、任务、日志都在 `APP_HOME_DIR`（`~/.pipiclaw`，可用 `PIPICLAW_HOME` 覆盖） |
| **后台工作是"扫描 + 门控"** | 记忆维护、任务驱动都是定时 tick + 确定性 gate，LLM 只在 gate 放行后才被调用 |

## 2. 源码地图

目录按依赖层级从低到高排列：下层不会 import 上层，同层之间互不 import。完整的规则表（每个模块可以 import 什么）在 [../AGENTS.md](../AGENTS.md)，由 `npm run arch`（`scripts/check-architecture.mjs`）在 `npm run check` 里强制检查。

| 层 | 目录 | 职责 | 关键文件 |
|---|---|---|---|
| 0 | `src/shared/` | 串行队列、原子写、JSONL appender、JSONC 解析/保注释修改、代理绕过匹配等不含领域知识的基础件 | `serial-queue.ts`、`atomic-file.ts`、`jsonl-appender.ts`、`jsonc.ts`、`proxy-bypass.ts` |
| 0 | `src/commands/`（`catalog.ts`、`reply-limits.ts`） | 全产品斜杠命令目录与共享回复预算；零 import | `catalog.ts`、`reply-limits.ts` |
| 1 | `src/`（根目录 4 个 foundation 文件） | 进程级基础设施：日志、路径，以及 `Executor`/`FileStore` 两个宿主 I/O 端口（spec 044） | `log.ts`、`paths.ts`、`executor.ts`、`file-store.ts` |
| 2 | `src/security/` | 所有工具共用的三道护栏 + 审计日志 | `command-guard.ts`、`path-guard.ts`、`network.ts`、`logger.ts` |
| 2 | `src/usage/` | 用量/成本账本（JSONL）与渲染 | `ledger.ts`、`render.ts`、`totals.ts` |
| 2 | `src/tasks/` | 持久任务：任务说明与四模式（`standard`/`optimize`/`compete`/`evolve`）、状态推导、任务记录、指标优化运行时、预算、可靠消息投递、可恢复归档、`/tasks`，以及聊天侧控制端口 `TaskControl`。调度与执行在 `runtime/task-lane*.ts`，这样本目录保持叶子 | `contract.ts`、`state.ts`、`control.ts`、`loop-log.ts`、`bound-work.ts`、`budget.ts`、`store.ts`、`delivery.ts`、`archive.ts`、`optimize-{eval,git,ledger}.ts`、`commands.ts` |
| 2 | `src/desk/` | 工位（`default` 与显式创建）、`desk.json`、`desk-bindings.json`、会话目录分配、`/desk`；绝不解析频道 ID | `types.ts`、`paths.ts`、`registry.ts`、`commands.ts` |
| 2 | `src/playbooks/` | 随包发布、开发者维护的运行时手册（agent 按需 read） | `catalog.ts` + `*.md` |
| 3 | `src/channel/` | 传输中立的「频道」域：I/O 契约、投递认领端口、身份与持久状态。不依赖任何传输 | `channel-context.ts`（出站投递端口）、`channel-event.ts`（入站事件形状）、`dispatch-port.ts`（工具取件认领端口）、`channel-id.ts`、`channel-index.ts`、`store.ts`、`active-session-store.ts` |
| 3 | `src/tools/contract/` | 工具结果 `details` 契约、工具调用的展示文本、执行阶段追踪、工具名单 | `details.ts`、`presentation.ts`、`execution-trace.ts`、`names.ts` |
| 4 | `src/config/` | `config.jsonc` TypeBox 单源 Schema（生成 `schemas/config.schema.json`）及 `model`/`tools`/运行偏好加载与保注释更新 | `schema.ts`、`settings.ts`、`tools.ts` |
| 5 | `src/models/` | 模型引用、模型运行时、API key、备用模型回退判断 | `runtime.ts`（`createModelRuntime`）、`reference.ts`、`fallback.ts`、`provider-login.ts`（传输中立编排）、`login-ui.ts`（readline 界面） |
| 5 | `src/web/` | web_search / web_fetch 的搜索供应商、抓取、正文提取、代理 | `search.ts`、`fetch.ts`、`extract.ts`、`client.ts` |
| 5 | `src/skills/` | 工作区与用户共享技能的发现、过滤、名称合并及 `/skills`（spec 063） | `loader.ts`、`catalog.ts`、`roots.ts`、`types.ts`、`commands.ts` |
| 5 | `src/mcp/` | 守护进程级轻量 MCP Client 连接池（封装 `@earendil-works/pi-mcp`，支持 `stdio` / Streamable HTTP 懒建连、目录缓存、本地参数预校验、增量 `/reload`、优雅关闭与 `/mcp`） | `types.ts`、`config.ts`、`transport.ts`、`manager.ts`、`commands.ts` |
| 6 | `src/memory/` | 一条事实一文件的工位记忆 + 日志 + 单一反思 pass（spec 050）、冷存储全文索引（spec 072）及 `/memory` | `store.ts`、`search.ts`、`search-index-db.ts`、`search-index-sync.ts`、`index-budget.ts`、`render.ts`、`journal.ts`、`reflect.ts`、`reflect-job.ts`、`scheduler.ts`、`maintenance-{gates,state,tuning}.ts`、`sidecar-worker.ts`、`commands.ts` |
| 6 | `src/events/` | 定时/传感器与入站触发器事件：定义、校验、文件监视器、持久化去重、`TriggerService` 与 `/events` | `types.ts`、`parse.ts`、`watcher.ts`、`validation.ts`、`trigger.ts`、`trigger-dedupe.ts`、`commands.ts` |
| 7 | `src/jobs/` | 双轨后台 shell job（热路径 `spawnManaged` 直持句柄、发起方归属取件与游标确认 + 冷路径跨重启接管） | `manager.ts`、`live-process.ts`、`pickup.ts`、`completion.ts`、`launch.ts`、`probe.ts`、`kill.ts`、`record.ts` |
| 7 | `src/subagents/` | 内置默认角色、角色发现、调用期解析、委派派发、内置/外部执行（含会话持久化、角色隔离 `fork`、实时 steer、租约交接与进展聚合）、run 生命周期、workspace 读写租约、外部 harness 适配器，以及 `/subagents` | `builtins.ts`、`discovery.ts`、`resolve.ts`、`types.ts`、`dispatch.ts`、`task-envelope.ts`、`runs.ts`、`mid-run-update.ts`、`run-restore.ts`、`run-record.ts`、`run-registry.ts`、`workspace-lease.ts`、`worktree.ts`、`internal/`（`run.ts`、`lifecycle.ts`、`worker.ts`、`session.ts`、`fork.ts`、`follow-up.ts`、`provider-retry.ts`、`outcome.ts`）、`external/`（`dispatch.ts`、`harness.ts`、`run.ts`、`reconciliation.ts`、`codex-cli.ts`、`claude-code.ts`、`cursor-cli.ts`、`antigravity-cli.ts`、`pi-cli.ts`、`pi-cli-flags.ts`、`exec.ts`） |
| 8 | `src/tools/` | 交给 agent 的工具集（适配层），单一声明式注册表 | `registry.ts`（唯一事实源）、`subagent.ts`、`job.ts`、`memory-manage.ts`、`mcp.ts`、各 `create*Tool` |
| 9 | `src/agent/` | 单频道 agent 编排：SDK 会话、一轮对话、提示词、内置会话命令 | `channel-runner.ts`（门面）、`session/`（`session-host.ts`、`execution-trace.ts`、`settings-diagnostics.ts`、`model-selection.ts`、`session-events.ts`、`command-extension.ts`）、`turn/`（`turn-pipeline.ts`、`turn-finish.ts`、`turn-state.ts`、`run-queue.ts`）、`prompt/`（system prompt 流水线）、`builtin-commands.ts` |
| 10 | `src/commands/router.ts` | 无状态报告命令的唯一分发点，由两个传输共用 | `router.ts` |
| 10 | `src/app/` | 进程外壳：应用主目录脚手架、共享服务、LLM 代理、内置后台启停、`pipiclaw auth`、`pipiclaw subagents` | `home.ts`、`services.ts`、`proxy.ts`、`daemon-command.ts`、`auth-command.ts`、`subagents-command.ts` |
| 11 | `src/dingtalk/` | 钉钉 Stream 传输：连接、消息表情确认、AI 过程卡片、媒体、入站路由、`channels.dingtalk` 校验 | `transport.ts`（`Transport` 实现）、`bot.ts`（门面）、`connection.ts`、`reactions.ts`（`🤔思考中` 表情回复/撤回）、`cards.ts`、`progress.ts`、`media.ts`、`inbound.ts`、`access-token.ts`、`config.ts`、`delivery.ts`（回合输出口） |
| 11 | `src/webapi/` | Web API 与 Web Console 渠道：OpenAI Responses 形状的 HTTP / WebSocket 服务（本机 socket + 可选 TCP）、入站触发器端点（`POST /v1/triggers/:desk/:name`）、会话级实时事件推送中心（含 `streamEpoch`/`streamSeq` 水位线）、`state/webapi/keys.json` 密钥存储、会话与 Response 存储、`pipiclaw webapi key` 命令，以及 `console/`（`channels.web` 静态托管 `dist/web-ui/` 与深度感知 `<base href>` 注入、Authority-Scoped `HttpOnly` 签名 Cookie 与即时吊销、`/v1/console/*` 核心/编排/工作区/私密录入 API、共享只读 Git Diff 核心 `git-diff-core.ts`、`desk-files.ts`/`desk-diff.ts`、`read-state.ts` v2 单调未读、`private-input-store.ts`、`send_media` 附件存储、250ms 防抖全局 SSE 与受 `pathGuard` 保护的 `/raw/` Markdown Serve） | `transport.ts`、`server.ts`、`service.ts`、`conversation-stream.ts`、`keys-store.ts`、`response-state.ts`、`store.ts`、`routes/triggers.ts`、`routes/`、`console/`（`port.ts`、`review-port.ts`、`git-diff-core.ts`、`worktree-diff.ts`、`desk-files.ts`、`desk-diff.ts`、`read-state.ts`、`private-input-store.ts`、`events-hub.ts`、`workbench-types.ts`、`routes-*.ts`） |
| 11 | `src/tui/` | 轻量官方终端客户端：基于 Web API 本地 socket（官方 SDK）的控制台与前端（非主力渠道，小而精定位） | `cli.ts`、`client.ts`、`session.ts`、`render.ts`、`frontend.ts` |
| 12 | `src/runtime/` | 守护进程装配根、持久投递与重启租约恢复、步间唤醒注入、`WebConsolePort` / `WebConsoleReviewPort` 注入实现、跨子系统服务与 `pipiclaw doctor` 体检 | `bootstrap.ts`（装配根）、`bootstrap-services.ts`、`console-port.ts`、`console-review-port.ts`、`console-review-assets.ts`、`doctor.ts`、`daemon-lock.ts`、`ingress.ts`、`transports.ts`、`turn-run.ts`、`shutdown.ts`、`durable-dispatch.ts`、`durable-dispatch-record.ts`、`wake-injection.ts`、`wake-coalescing.ts`、`task-lane.ts` |
| — | `src/main.ts`、`src/index.ts` | 薄入口：`run`→前台 daemon，`start/stop/restart/status`→后台守护管理，`doctor`→只读体检，`tui`→终端，`auth`→凭据管理，`subagents`→角色探测与初始化，`webapi`→密钥管理；公共库出口（spec 035） | — |

## 3. 运行时拓扑

`bootstrap()`（`src/runtime/bootstrap.ts`）是装配根：加载配置、取得运行时锁、构造共享服务，再启动已启用的渠道。钉钉与 Web API 共用 Ingress；终端连接 Web API，本身不持有 agent 或工位写入逻辑。

```mermaid
flowchart TB
    DT[DingTalk 云端] <--> DTT
    TUI[终端 TUI] <--> API
    CLIENT[脚本与其他客户端] <--> API

    subgraph daemon [Pipiclaw 运行时]
        DTT[DingTalk Transport]
        API[Web API Transport]
        DTT --> I[Ingress：绑定、准入、命令与忙时路由]
        API --> I
        I --> Q[ChannelQueue：每频道串行]
        Q --> R[ChannelRunner：聊天会话]
        R --> S[SDK AgentSession：每个 runner 独立]
        TL[TaskLane：独立任务 runner] --> S
        S --> TOOLS[工具与领域服务]
        TOOLS --> GUARD[文件、命令与网络守卫]
        S --> OUT[结构化 TurnEvent / TurnOutcome]
        OUT --> DTT
        OUT --> API
        EW[EventsWatcher：每激活工位] --> DD[DurableDispatch：持久投递与重试]
        DD --> I
        EW -->|任务模板| TL
        WORK[委派与作业管理器] -->|聊天完成唤醒| DD
        WORK -->|任务结果落盘与通知| TL
        TL -->|汇报与回执| PUSH[Transport.push]
        PUSH --> DTT
        PUSH --> API
        MM[记忆维护：空闲与边界反思]
    end

    S <--> LLM[模型供应商]
    MM --> LLM
    TOOLS --> FS[工位文件与 app state]
    MM <--> FS
    DD <--> FS
```

- **先解析绑定，再路由消息**：`DeskRuntime` 管理绑定、激活与休眠。获准的钉钉真实入站消息为缺少绑定的频道接入 `default`，再处理附件与命令；已有绑定及故障保持原样。读取和合成唤醒不创建绑定，合成事件还须核对其工位归属。
- **Ingress 拥有频道队列**：报告命令和停止等控制操作可直接处理，普通回合按频道排队。渠道只接收入站并呈现输出，不维护另一份命令路由或队列。Web API 独立请求通过请求执行入口运行，详见下节。
- **聊天与任务各有会话**：频道 runner 缓存在运行时并按空闲 LRU 回收；`runner-factory.ts` 只构造实例。TaskLane 为执行中的任务建立独立 runner，任务步骤不进入频道队列。
- **结果先持久化，再通知消费者**：聊天级完成唤醒和文本事件经 `DurableDispatchService` 写入 `state/dispatch/`，再交 Ingress，语义为 at-least-once。任务绑定的结果直接写入任务记录并通知车道；报告与回执由 `tasks/delivery.ts`、`tasks/receipts.ts` 支持持久重试。
- **后台执行独立于聊天回合**：`SubAgentRunManager` 管理委派的结算、用量与读写租约。外部 detached 进程的执行权限由目标 CLI 和宿主环境决定，不经过 Pipiclaw 工具守卫。无绑定频道且已归档（或无活跃后台任务与任务型定时事件）的工位进入休眠；若工位仍持有非暂停任务或任务型定时事件，即使无绑定频道也会保持激活继续推进并将回执暂存在 `tasks/.delivery/`，在途 run/job 照常结算。
- **执行阶段可关联与完成及时观察**：`agent/session/execution-trace.ts` 内的 `SessionExecutionTrace` 关联 `desk / generation / request / toolCallId` 与编排句柄（`agent.tool.correlated` 仅记录 `jobId` / `runId` / `localDetectedAt` 等元数据，不记录命令、提示词或输出正文）；`turn-run.ts` 在 `agent.turn.started` 记录 `desk / generation / dispatchId`（合并唤醒附 `dispatchIds`）；`tools/contract/execution-trace.ts` 记录真实工具入口、出口与耗时。`subagents/external/reconciliation.ts` 负责重启接管 run 的 10 秒观察调度与三态进程核实；`jobs/completion.ts` 统一承载目录完成观察、poll revision 信号与完成唤醒构建；`jobs/pickup.ts` 强制发起方归属增量读取、原子认领与会话历史确认后推进游标；`runtime/bootstrap.ts` 在持有排他 `daemon.lock` 后、启动生产者与传输前一次性执行 `durableDispatch.recoverStaleOrchestrationDispatches()` 立即回收崩溃遗留的 `job:*:done` / `subagent:*:done` / `subagent:*:update:*` / `trigger:*` 过期租约（保留原始 `deliveries` 计数与 `[REDELIVERY:N]`）。ingress 绑定 `ChannelQueue` 容量回调以在容量释放后加速 `DurableDispatchService` 重试；旧回合的停止、队列通知与退休必须按 runner 与 generation 校验归属。

## 4.0 渠道层

渠道是消息的来源与去处。`channel/` 定义契约，`runtime/` 只通过契约使用渠道，渠道互不 import：

- **`Transport`**（`channel/transport.ts`）：一个渠道的实现——`start/stop`、`openTurn(turn)` 返回本回合的 `ChannelContext`、`push`（回合之外说话）、`sendMedia`、`describe`、`conversationKindOf`，以及 `policy`（忙碌时排队还是并入、文本形式的 `/stop` 等是不是控制命令）。现有两个：`dingtalk/transport.ts` 和 `webapi/transport.ts`。
- **`Ingress`**（`channel/ingress.ts`，实现在 `runtime/ingress.ts`）：渠道把每条入站消息交给它，绑定、命令解析、忙碌判断、排队、取消和 steer 只在这里决定；渠道代码不按命令名分支，也不持有频道队列。
- **频道 id** 是 `<渠道>:<渠道内地址>`；运行时把后半部分当作不透明字符串，只有对应的渠道解释它。
- **回合输出**是结构化事件：agent 调用 `ctx.emit(TurnEvent)`（工具开始/结束、推理、说明、最终答案…）和 `ctx.finish(TurnOutcome)`，由渠道决定怎么呈现——钉钉渲染成 AI Card 与纯文本，Web API 映射成 Responses 的 item 与流式事件。
- **启用**：`config.jsonc` 的 `channels` 下分为三段：`dingtalk`、`webapi`、`web`（各自独立 `enabled` 开关）；`runtime/transports.ts` 只在对应渠道打开时才动态加载其代码。`channels.web.enabled: true` 要求同时启用 `channels.webapi` 并配置 `tcp` 监听地址，且已构建 `dist/web-ui/`（由独立前端工程 `web/` 通过 `npm run build:web` 生成，React + Vite + TypeScript + Tailwind CSS + shadcn/ui，零外部 CDN）。频道所属的渠道没有启用时，该频道不可达：任务驱动和事件跳过它，待投递记录保留。
- **Web Console（`src/webapi/console/` + `src/runtime/console-{port,review-port,review-assets,naming}.ts` + `web/`）**：复用 `WebApiTransport` 与现有 `webapi:conv_*` 会话，不引入第三个 `Transport`、第二套队列或新数据库；L11 定义窄端口 `WebConsolePort` 与 `WebConsoleReviewPort`，由 L12 注入以保持 DAG 合规。TCP 监听支持 Authority-Scoped HMAC-SHA256 `HttpOnly; SameSite=Strict` 会话 Cookie（密钥存于 `state/webapi/web-session.secret`，`keyHashPrefix` 随实时 `keys.json` 核验实现删 Key 即时吊销，Cookie 写操作与 WS 强制同源 CSRF 校验）；启用 `channels.web` 时同步开启 `WebApiTransport.sendsMedia`（附件持久化至 `state/webapi/media/`）、`supportsPrivateInput`（L3 `src/channel/private-input.ts` + L8 `src/tools/private-input.ts`，仅 Web Console 主聊天注册，秘密值直写 `O_CREAT|O_EXCL|O_WRONLY|O_NOFOLLOW` `0600` 目标文件，元数据存 `state/webapi/private-inputs.json`）与 `GET /v1/console/desks/:desk/raw/:scope/*`（受 `pathGuard`、`realpath` 与 `CSP: default-src 'none'; sandbox` 保护）。工作区只读审阅共享 `git-diff-core.ts`（`sanitizedGitEnv()`、`--no-optional-locks`、8s 超时、500 文件 / 5,000 行 / 1 MiB 上限）；实时同步在 `/v1/console/responses` WS 与 `/v1/console/conversations/:id/snapshot` 附 `streamEpoch`/`streamSeq` 水位线（公共 `/v1/responses` 保持纯净），未读游标使用 `state/webapi/read-state.json` v2（`catalogId` + 单调 `completionOrder`，重启不洗未读、旧 ack 不回退）。`channels.web.autoTitle`（默认 `false`）开启后经 `runtime/console-naming.ts` 复用无缓存 `runSidecarTask`（8s 超时）异步命名且不覆盖手动标题。静态托管通过 `static-web.ts` 注入深度感知 `<base href>` 并配合 `web/src/lib/app-url.ts` 零配置兼容子路径反向代理；高频事件在 `ConsoleEventsHub` 内经 250ms 合并防抖后复用单条 `/v1/console/events` SSE 按 `Principal.desks` 推送。
- **工作台设置**由 `src/webapi/console/routes-settings.ts` 统一检查本机或全工位身份。`ConsoleSettingsPort` 由 `src/runtime/console-settings.ts` 和 `src/runtime/console-providers.ts` 实现。表单通过 `src/runtime/console-edit.ts` 在原文上修改允许的字段，按单个文件核对版本、原子落盘，再刷新共享设置。`auth.json` 写入交给 SDK。配置读取返回密钥存在性和脱敏地址。MCP 读取只取快照，编辑后经现有 Review 端口增量重载，单项检查才发现工具。钉钉验证只申请令牌。生效范围见[配置指南](../docs/configuration.md)。
- **终端**不是第三主力渠道：它是 Web API 本地 socket 的轻量官方客户端（`src/tui/`），持续保持**小而精、小而美**的定位（适合冷启动验证、本机/SSH 控制台巡检与 `--print` 单次脚本调用，不追求大而全的终端 IDE）；没有 daemon 时由 `bootstrapEmbedded` 在本进程里起一个只开 socket 的运行时。

Web API 的独立生成通过 `runtime/request-execution.ts` 复用 runner，以内存会话执行，不创建频道绑定或聊天归档。结构化历史由 `channel/turn-context.ts` 传递；显式会话继续走原有队列，响应保存独立于上下文选择。

**对外双端口（入站事件触发器与守护进程级 MCP Client）**：
- **入站事件触发器（`type: "trigger"`）**：事件定义仍存放于 `workspace/desk-<desk>/events/<name>.json`，由 L6 `events/trigger.ts`（`TriggerService`，实现 `TriggerIngressPort`）与 `events/trigger-dedupe.ts`（持久化去重/冷却存储于 `state/events/trigger-dedupe/<desk>.json`）处理，`EventsWatcher.resolveTrigger()` 按文件指纹在 `fileQueue` 串行即时同步消除创建/更新/删除后的 100ms 防抖竞态；经 L11 `webapi/routes/triggers.ts` 的独立 Fastify scoped plugin 暴露 `POST /v1/triggers/:desk/:name`（上限 256 KiB raw `Buffer`）。本机 Unix Socket 凭 `LOCAL_PRINCIPAL` 免签直通；TCP 监听按触发器配置分流 `webapi`（Bearer Key + `allowedDesks`）或 `hmac-sha256`（基于 raw `Buffer` 的 `timingSafeEqual`，密钥仅从 `secretEnv` 读取，环境变量缺失时 fail-closed）。通过校验的载荷落盘至 `<deskDir>/inbox/triggers/`，可选执行快速 `preAction`（零 LLM 过滤；退出 0 时 stdout 前 2 KiB 写入 `<trigger_payload untrusted="true">`），最后复用 `DurableDispatchService`（聊天型附 `presentation: "awaited"` 并接入 `WakeInjector` 80ms 忙时步间注入，空闲时支持单聊延迟过程卡与 Web API 流式推送、`[SILENT]` 零噪音）或 `TaskLane` 任务派生，零新增持久化队列。`event_manage` 透出当前运行时可达的本机 Socket 路径与 TCP 状态，`/status` 只读附当前频道活跃触发器摘要。
- **守护进程级轻量 MCP Client（`src/mcp/`）**：由 L12 `runtime/bootstrap.ts` 构造单例 `McpManager`（封装 `@earendil-works/pi-mcp`，未配置任何启用 server 时 0 工具、0 提示词增量、0 协议模块加载）。启用任意数量外部 MCP server 时，仅在聊天与任务会话注册固定双代理工具 `mcp_discover` + `mcp_call`（并在系统提示词挂入极薄 `MCP_SECTION` 目录），保持 provider `tools[]` 在整个会话周期字节恒定以保护 KV Cache 与 `TOOL_SCHEMA_TARGET_UNITS` 预算；`mcp_call` 执行本地参数 Schema 预校验（失败抛 `RecoverableToolError` 附精简 Schema）、绝不自动重放断线调用、超长输出与图片落盘至 `<deskDir>/inbox/mcp/`。`/mcp` 提供只读零网络检查，`/reload` 仅增量重连配置指纹变化的 server，`runtime/shutdown.ts` 在停机阶段经 `mcpManager.closeAll(3_000)` 清理全部 stdio 子进程树。

Web API 的协议、字段策略和安全默认值见 [webapi.md](../docs/webapi.md)。

## 4. 一条消息的生命周期

```mermaid
sequenceDiagram
    participant U as 用户(钉钉)
    participant T as DingTalkTransport
    participant I as Ingress
    participant Q as ChannelQueue
    participant R as ChannelRunner
    participant S as AgentSession
    participant D as DingTalkDelivery

    U->>T: Stream 下行消息
    T->>T: ACK + 去重(messageId/msgId)<br/>allowFrom / allowFromGroup 校验 → 入站事件 + channelId
    T->>I: submit(inbound)
    I->>I: 真实消息自动绑定 default（若未绑定）<br/>/desk 与随时可用报告命令直接短路
    alt 频道正忙 (TurnPhase)
        I->>R: 默认 steer 注入当前轮<br/>或 /followup 排入 ChannelQueue
    else 空闲
        I->>Q: enqueue（每频道严格串行，上限 20 条）
    end
    Q->>R: turn-run → runner.run(ctx, store)
    R->>R: 归档 log.jsonl；组装 prompt：<br/>① 首轮/压缩后：memory_bootstrap<br/>② 任务摘要 + <runtime_turn_context><br/>③ 后台压缩采用（仅触硬预算时等待）
    R->>S: session.prompt()（带模型 fallback 链）
    loop agent 循环
        S->>S: LLM ↔ 工具调用（经安全护栏）
        S-->>R: 会话事件 → TurnEvent
        R->>D: ctx.emit(TurnEvent)
        D-->>U: 单聊按需滚动过程卡（纯 isFull: true，群聊不弹卡）
    end
    S-->>R: 结束
    R->>D: ctx.finish(TurnOutcome) / [SILENT] 静默收尾
    D-->>U: 普通 Markdown 回复（群聊自动 @ 提问人）+ 收口过程卡 + 撤回表情
    R->>R: 记账（usage ledger）、记忆活动打点
```

细节补充：

- **忙时语义**：报告命令直接处理（`/desk bind` 及修改/重置 `/desk cwd` 需空闲，只读 `/desk cwd` 可随时查看）；钉钉普通消息按 `channels.dingtalk.busyMessageDefault` 注入当前聊天或排队。`/stop` 中止聊天、丢弃后续排队消息并取消相关 durable-dispatch 租约，不暂停后台任务或取消委派。任务用 `/tasks pause <id>`，委派用 `/subagents cancel <runId>`。`/new` 绕过旧队列建立新会话边界；空闲会话命令（`/model`、`/thinking`、`/memory`、`/compact`、`/session`、`/reload`）需聊天空闲。
- **钉钉消息表情确认与按需滚动过程卡**：入站授权普通消息（及忙时 `/steer`、`/followup`）立即通过 `POST /v1.0/robot/emotion/reply` 在用户原消息上附 `🤔思考中` 表情（按 `openMsgId` 串行队列防乱序，无权限按会话类型自动熔断降级），并在回合完成、静默、取消、被丢弃（`Transport.dropped`）或优雅停机时通过 `emotion/recall` 撤回。单聊与群聊均不开局抢弹等待卡；仅单聊且配置 `cardTemplateId` 时在实质工作超过 1.2s 或持续纯思考超过 4.5s 后按需创建过程卡，之后全程以纯 `isFull: true` 全量覆盖推送固定高度的滚动视口（状态头 + 最近 5 条活动 + 最新思考摘要，单帧严格 ≤ 1KB），避免混用 `isFull: false` 追加导致钉钉流式缓冲区复活旧内容；群聊始终不弹过程卡。最终答复统一走普通 Markdown 消息（群聊经 `sessionWebhook` 自动 `@` 提问人），已打开的单聊过程卡随后收口为一行摘要。
- **后台压缩安全边界**：候选摘要只在内存中准备并绑定会话、模型与原始前缀；采用前重验身份与前缀并在安全请求边界提交，保留生成期间追加的尾部；提交失败时隔离可能不一致的会话投影（原始 JSONL 仍可恢复）；采用压缩后在新投影上重判记忆与任务契约注入。
- **未知斜杠命令在分发处拒绝**（`isKnownSlashCommand`），避免 `/modle` 这类笔误消耗一整轮 LLM。
- **模型 fallback**（`models/fallback.ts`）：主模型失败 → 切到 `config.jsonc` 中 `model.fallback` 配置的备用模型重试并通知用户；主模型进入冷却期（`PRIMARY_COOLDOWN_MS`），下一轮开始时若冷却期已过则静默切回。
- **超长输入**截断到 `MAX_USER_MESSAGE_CHARS` 并提示；`PIPICLAW_DEBUG=1` 时每轮完整 prompt 落到会话区的 `last_prompt.json`。

**会话压缩与停止恢复**

`agent/session/compaction.ts` 管理后台候选与多级紧急恢复：有效窗口减去输出预留及 4096 tokens 误差余量，剩余输入预算的 70% 启动准备；主会话继续使用原投影，仅到硬预算才进入多级恢复（等待并采用现有候选 → `compaction-prune.ts` 经 `context_edit` 确定性清理旧大工具输出 → 自适应缩减 `keepRecentTokens` 的前台摘要 → 确定性保底检查点），极端情况下仍保证会话不锁死。新请求前和工具批次结束时检查，主会话追加消息不会取消候选；常规回合永不改动历史工具结果以保护 KV Cache。

`compaction-snapshot.ts` 按语义估算 LLM 可见 tokens（排除图片 base64、`thinkingSignature`、`details`/`usage` 等元数据），从 SDK 公开的 canonical projection 选取工具调用/结果完整的切点，固定 session/manager、模型、已有 compaction、覆盖边界和整个历史前缀哈希。采用前重新验证，允许追加尾部及仅针对新条目的 `context_edit`（如 SDK 溢出恢复省略失败助手响应），拒绝覆盖前缀的编辑、分支、模型、会话或压缩变化。后台候选仅在真正采用时 best-effort 落盘边界记忆快照，并区分后台（需显著收益且低于 85% 硬预算）与紧急（压到硬预算以下即采用）准入标准；落盘失败隔离当前 session。重绑、/stop、/new 和退休都会取消候选；紧急/溢出恢复期间用户新消息直接排队等待，不打断压缩。

`compaction-summary.ts` 复用独立摘要执行：准备/鉴权阶段 20 秒空闲超时，发起模型请求后 90 秒首字超时（适配长上下文预填充与隐藏推理），收到输出后 30 秒流式停顿超时，全部分段/重试共享 180 秒总期限；off thinking，输出上限提升至 12288 tokens（按模型与窗口夹紧），并接入 `resolveFallbackModel()` 在主模型失败/超时时切换备用模型。支持 prompt caching 的主模型在非溢出且未拆轮时优先走缓存友好（cache-warm）前缀摘要快路径，失败自动回退到分段序列化路径。`compaction-input.ts` 按真实 token 预算切块（最多 8 段，超限自动启用激进载荷缩减并保留头尾、哈希与原 JSONL 引用，同时剥离图片载荷）。手动 `/compact` 和 SDK 溢出恢复共用同一受限恢复路径；前台候选失效/过时会自动回落前台重算，冷却期（30 秒）仅抑制重复预防性后台尝试，绝不阻断溢出或硬预算恢复。Web 工作台 `service-turns.ts` 同步透出压缩开始提示。

`agent/stop-watchdog.ts` 由所有渠道共用（经 `runtime/ingress.ts`）：停止超过 3 秒未收敛时，宿主退休旧 runner 并更换队列/执行引用，保留活动会话文件。旧 SDK 订阅和投递关闭，迟到的回合不再改变新代次或结算通知；`/new` 仍表示显式新建会话。

### 投递层（ChannelContext）

`channel/channel-context.ts` 定义传输无关的投递契约；Runner 与 session-events 只依赖这个接口。

钉钉侧采用统一的交互模型：

- **收到确认（`reactions.ts`）**：单聊与群聊收到授权普通消息（或非空 `/steer` / `/followup`）后，入站将 `data.msgId` 透传为 `InboundMessage.ref` 并立即触发 `POST /v1.0/robot/emotion/reply` 附 `🤔思考中` 表情；斜杠控制命令与后台唤醒不贴表情。`ReactionController` 按 `msgId` 串行化 `reply → recall`（回合先结束则直接短路取消未发出的 `reply`），忙时 `steer` 的消息挂到当前活跃回合随其一并撤回，被 `/stop` / `/new` 清空队列的消息经 `Transport.dropped` 批量撤回，优雅停机（`bot.stop()`）时带超时兜底清零。
- **过程卡片（`progress.ts`、`cards.ts`、`delivery.ts`）**：开局不创建等待卡。仅单聊非静默回合且已配置 `cardTemplateId` 时启用 `ProgressView`：工具调用、上下文压缩或错误/警告在 1.2s 宽限窗后触发建卡，纯持续思考（`reasoning.delta` / `reasoning`）在 4.5s 阈值后触发建卡（思考期间启动工具会自动把定时器缩短至 1.2s）。首帧快照直接写入 `createAndDeliver`，后续帧以 ≥ 1s 节流间隔全部通过 `PUT /v1.0/card/streaming` 的纯 `isFull: true` 全量刷新（不发 `isFull: false`），固定 1 行实时头 + 最近 5 条活动（同一 `callId` 从 `➜` 原地翻转为 `✓` 或 `✕`）+ 1 行最新思考尾部摘要，每帧严格 ≤ 1KB 且经过 Markdown 安全清洗。连续失败两次停止后续过程更新，不影响最终答复。群聊与后台唤醒（`quiet: true`）始终不建过程卡。
- **最终答复与收口**：所有最终答复与错误提示均以普通 Markdown 消息发出（群聊经 `sessionWebhook` 自动 `@` 提问人，带 `deriveMarkdownTitle` 通知预览标题；仅投递成功后才归档 `log.jsonl`，失败时在收尾重试一次）。若单聊已打开过程卡，答复发出后将卡片收口为一行摘要（`完成 · 工具调用 N 次 · 用时` 或纯思考时的 `完成 · 用时`）；静默收口为 `已处理，无需答复。`，失败收口为 `处理异常中断。`，`/stop` / `/new` 立即作废代次并收口为 `处理已结束。`。`sendGroupCard` 仍保留用于 `send_group_message` 在 `sessionWebhook` 过期时承载真实 `@mention`。
- `ChannelDeliveryController` 维护 revision 计数的串行同步循环与 60s `flush()` 兜底死线，保证 `run()` 的 `finally` 不会永久挂起频道。

## 5. 并发模型：谁在串行化什么

这是跨文件的关键不变量，改动任何一处前先对照此表。

| 队列 | 位置 | 串行化对象 | 粒度 |
|---|---|---|---|
| `ChannelQueue` | `runtime/channel-queue.ts`（由 `Ingress` 独占） | **轮次**：一个频道同时只处理一条消息，后续消息排队（用户消息上限 20、事件上限 5） | 每频道 |
| `RunQueue`（`createRunQueue`） | `agent/turn/run-queue.ts` | **一轮之内的出站投递调用**：进度/通知按序发往钉钉 API，错误只记日志不打断轮次 | 每轮 |
| `DeskMemoryQueue` | `memory/desk-memory-queue.ts` | **同一工位的记忆写**：边界反思（lifecycle）、后台反思（reflect-job）、`memory_save`、`/memory` 命令共用**进程级单例**，按工位名排队并持有 `.locks/memory.lock`（与 TUI 进程互斥），绝不能各自内联或按频道排队，否则同一工位的几个频道会争写同一批记忆文件（spec 058 INV-8） | 每工位（跨子系统、跨进程共享） |
| `ChannelStore.writeQueue` | `channel/store.ts` | 会话区 `log.jsonl` 追加与轮转 | 每频道 |
| 跨进程短锁 | `shared/file-lock.ts` | `desk-<name>/.locks/` 下的 `memory.lock`（记忆写）、`task-<id>.lock`（任务修改）、`desk-json.lock`（`desk.json` 读改写）。一个 app home 同时只有一个运行时进程（`state/daemon.lock`），同一个工位的多个频道、多个进程内的写入靠的就是这些锁 | 每工位 / 每会话区（跨进程） |
| `DurableDispatchService.queue` | `runtime/durable-dispatch.ts` | 外发箱记录的读写 | 每记录 id |
| `SubAgentRunManager.queue` | `subagents/runs.ts` | 一个 run 的 register/settle/cancel：保证结算、记账、唤醒各只发生一次（三个幂等标记见下） | 每 runId（manager 本身每工位一个单例） |
| `ToolAccessGate` | `tools/access-gate.ts`（`buildToolSet` 每次构建一个） | **一批工具调用内的文件访问顺序**：SDK 并发执行同一批调用；`read`/`grep`/`glob`/`bash`/`send_media` 共享并行，`edit`/`write` 独占，并按模型给出的顺序（FIFO）排在前后调用之间 | 每个工具集（进程内） |
| `writeFileAtomically` | `shared/atomic-file.ts` | 配置/状态文件：写临时文件再 rename | 每次写 |

另外两个互斥点：`SessionResourceGate`（`agent/session/session-resource-gate.ts`）让"资源热重载"与"prompt 进行中"互斥；`DingTalkBot` 内卡片创建和 access token 刷新都做了 singleflight 合并；`subagents/workspace-lease.ts` 是进程级的 checkout 读写租约（不是队列，没有等待语义）：`mutates: write` 委派持独占写租约，`purpose: verify` 持共享读租约，主会话与任务步骤的 `write`/`edit` 工具也会检查并避让活跃租约（`bash` 与宿主机外部进程不受此限制），key 是工作目录的 realpath，父子目录也算冲突（托管 worktree 与 `opt-worktree` 边界独立隔离）——冲突方直接被拒绝，不是排队。

**委派 run 与后台作业的并发不变量**：聊天内置委派单发共享 **2 秒**快速窗口，同批活跃重叠并行（≥2 个）**0ms** 立即转后台（`subagents/grace.ts` 按活跃重叠计数、顺序派发不误判并行）；内置子代理经 `subagents/internal/lifecycle.ts`（`InternalRunCoordinator`）统一管理活跃态、teardown-to-settle 竞态收敛与 `follow_up` 冷热衔接，写委派租约在 `SubAgentRunManager.settle()` 中原子交接。`DeskJobManager` 在首次异步操作前统一预留并发槽（`runningCount + inFlightStarts + attachedSlots < 10`），未晋升但保留的前台大输出在 `discard(true)` 时原子改名为 `pipiclaw-bash-*.log` 纳入前台清理而不触碰 `pipiclaw-job-*.log`。`/stop` 不连带终止已派发委派或后台任务。

**忙态与人工 steer / 内部唤醒分离不变量**：忙态的单一所有者是 Runner 的轮次状态机（`agent/types.ts` 的 `TurnPhase`：`idle → dispatching → preparing → streaming → finishing`）。内部后台唤醒与人工 `steer` 在 `session-events.ts` / `turn-pipeline.ts` 严格隔离：唤醒消息只登记 `consumedWakeDispatchIds`，从不触发 `steer.applied`、不计入人类消息、也不触发人类中断监听；人工 `steer` 携带精确 `ref` 供 Web API 精确拆分，未被消费且未取消的人工 steer 在回合结束时自动转交下一回合。Web API `store.persistCompletedResponse` 返回可辨识提交结果，`push()` 仅在首次提交成功时广播已提交快照，实时流与 `after` 回放共享 `eventsForStoredResponse` 终态规则。

## 6. 记忆子系统（`src/memory/`，spec 050）

三件东西，每件只有一个真相：工位记忆（一条事实一个文件，工位的所有频道共享）、按天的日志、以及由管理员拥有的 workspace 共享背景。规模定位是个人/小团队自托管的几十到几百条，所以不在每轮检索打分挑选注入内容——会话开始时把索引整份交给模型，之后靠 `memory_search` 按需补查。

### 6.1 每个工位的记忆文件

| 文件 | 内容 | 写入者 | 是否预载入上下文 |
|---|---|---|---|
| `memory/<name>.md` | 一条记忆一个文件；frontmatter 是唯一元数据（`name`/`description`/`type`/`source`/`created`/`updated`/`expires?`），正文可选 | `memory_save` / 后台反思 pass / 人手编辑 | 否，`read` 单条打开 |
| `MEMORY.md` | 从 `memory/*.md` **生成**的索引，人也能直接看 | `store.ts` 每次写入后重建；启动时若缺失也重建（按 mtime 缓存） | 会话首轮（含 `/new` 之后、压缩之后）整份注入，超预算按类型分层 |
| `journal/YYYY-MM-DD.md` | 按天追加的工作记录（发生了什么、定了什么、卡在哪） | 后台记忆维护（反思 pass 与任务归档消化） | 首轮注入当天尾部（不足时补齐前序日期） |
| `memory/.tombstones.jsonl` | 已遗忘记忆的 name + 内容哈希（不含原文），防止反思把同一件事又写回来 | `memory_forget` / `/memory forget` / reflect | 否 |
| `conversations/*/log.jsonl` / 会话 JSONL | 冷存储：各频道的完整消息日志 / SDK 会话树 | ChannelStore / SessionManager | 否，`session_search` 查询前增量同步全工位会话和归档任务到派生全文索引 |
| `state/search-index/<desk>.sqlite` | 本工位的派生全文索引，按需追平且可重建 | memory 索引同步 | 否，`session_search` 查询原始历史，`memory_search` 查询记忆、日记和共享背景 |
| `memory-review.jsonl` | 反思/工具写入的动作、拒绝原因、错误（含 actions/skipped/error；重复的相同跳过原因去重） | `review-log.ts` | 否，人工排查用 |

工作区级还有 `workspace/MEMORY.md`（跨频道共享背景）与 `ENVIRONMENT.md`（机器事实）。后台记忆不会自动写它们；通用文件工具能否写入取决于 path guard，因此“管理员拥有”不是 OS 级只读保证。工位 `memory/*.md` 只能通过 `memory_save` / `memory_forget` 维护，生成的 `MEMORY.md` 和 `journal/` 不接受通用文件工具写入。

### 6.2 记忆的进与出

```mermaid
flowchart LR
    subgraph turn [首轮 / 压缩后首轮]
        BOOT["agent/turn/turn-context.ts<br/>store.listMemoryEntries + index-budget<br/>+ 当天 journal 尾部 → render.ts"]
    end

    subgraph tools [显式工具，当回合生效]
        SAVE["memory_save / memory_forget<br/>tools/memory-manage.ts"]
    end

    subgraph boundary [会话边界]
        LC["lifecycle.ts<br/>SDK 扩展钩子"]
    end

    subgraph sched [后台调度（60s tick，逐会话区轮转）]
        GATES["maintenance-gates.ts<br/>shouldRunReflect：dirty/空闲/间隔/素材"]
        JOB["reflect-job.ts<br/>增量窗口 → reflect.ts"]
        STATE["maintenance-state.ts<br/>state/memory/&lt;desk&gt;/&lt;conversation&gt;.json"]
    end

    REFLECT["reflect.ts<br/>journal 行 + memory ops(add/update/delete/touch)<br/>档位/上限/user-source 保护/name 解析在这里做"]
    STORE["store.ts<br/>applyMemoryOps → 写文件 → 重建索引"]
    SIDE["sidecar-worker.ts<br/>独立 LLM 调用：超时+重试+记账"]

    BOOT -->|注入 memory_bootstrap| PROMPT[本轮 prompt]
    SAVE --> STORE
    LC -->|compact / new 前仅落盘| BW["boundary-work.ts<br/>.memory-work/&lt;conversation&gt;/&lt;id&gt;.json"]
    BW -->|压缩结束 / 启动恢复 / 调度器| REFLECT
    LC -->|shutdown：没有旧工作时| REFLECT
    GATES --> JOB --> REFLECT
    REFLECT --> STORE
    REFLECT --> SIDE
    LC -->|活动事件| STATE --> GATES
```

- **入口（读）**只有一条：会话首轮（`firstTurnMemoryBootstrapPending`，压缩后重新置位）把 `store.listMemoryEntries` 的结果交给 `index-budget.ts` 分层，和 workspace `MEMORY.md`、当天 journal 尾部一起用 `render.ts` 包成 `<memory_bootstrap>`。之后整个会话都不再重复注入——同一份索引反复出现在历史里既浪费 token 也会干扰模型读历史。中途新增/更新的记忆要到下一次首轮才可见，这是刻意接受的延迟：模型怀疑"以前可能记过"时用 `memory_search`。
- **索引超预算时的分层**（`index-budget.ts`，装不下才触发，约 70–100 条以后）：`user`/`feedback` 类型永远全给（它们决定行为，条数天然少），`project`/`reference` 按 `updated` 降序填充直到预算，末尾补一行"还有 N 条，用 memory_search"。**没有相关性排序**——首轮的用户消息往往只是一句问候，拿它给几十条记忆打分没有意义。
- **`memory_save` 的冲突检测**：写入前用 `search.ts` 的 Jaccard 相似度（`descriptionSimilarity`，阈值 0.6）在内存里比一遍工位已有记忆的 description；命中就报 `RecoverableToolError` 列出候选 `name`，要求模型带上 `replaces`（目标 name 或 `"none"`）重新调用。带 `replaces` 可越过相似性提示，成功替换后 source 提升为 user；目标不存在、疑似凭据等其他校验仍可能拒绝写入。`memory_forget` 按 `name` 精确删除，不再做模糊文本匹配。
- **反思是记忆模块唯一的后台 LLM pass**（`reflect.ts`），取代了 v1 的三个 job：读一段增量对话窗口 + 当前索引全文 + workspace 背景（裁剪）+ 当天 journal，产出 journal 新增行和 memory ops（`add`/`update`/`delete`/`touch`）。**运行时守不变量，模型负责判断**——写入档位（`necessity: high` 且 `confidence ≥ 0.85` 永久；`necessity: medium` 且仅 `add` 时 `confidence ≥ 0.9` 以 30 天试用期写入）、每次上限（add ≤ 8 含试用 ≤ 5、delete ≤ 3）、`source: user` 的条目不可被自动删除（update 需要 `confidence ≥ 0.95` 且窗口内有用户消息）、name 解析（`update` 认不出的名字降级为 `add`）全部是 `reflect.ts` 里的确定性代码，不依赖模型自律；`store.applyMemoryOps` 再做一层机械保证（墓碑、密钥扫描、原子写）。压缩和冷热 `/new` 切换前先持久化待整理的原始消息范围，不等待记忆队列、会话初始化或模型；`boundary-work.ts` 在压缩结束后异步整理，并由启动和调度器恢复未完成工作，关闭空闲维护也不取消已持久化的边界工作。关机 flush 和空闲 tick 仍调用同一个 `reflect.ts`；同会话的旧边界工作未完成时，不先反思新会话。
- **试用期转正信号从"被召回"改成"被 touch"**：v1 靠每轮召回记录使用次数；v2 索引首轮整份给出，"被注入"不再是有效信号。改为反思 pass 输出里的 `touch: [names]`——模型读窗口时判断"这段对话依赖或印证了哪些既有记忆"，被 touch 一次即转正（清除 `expires`）。观察期到期后仍未转正的条目，在下一次反思前由 `store.expireProbationaryEntries`（反思开始前的确定性前置步骤）删除——不留墓碑，之后仍可被重新学到；到期本身不构成读取 TTL。
- **`condense` 模式**：索引超预算触发过分层时，反思 prompt 会附加合并指令，delete 上限放宽到 8，鼓励把重叠的条目合并成一条更好的。没有单独的 condense job，只是同一次调用的一个开关。新增/更新先执行；有任何内容写入被拒绝、未落盘或与删除目标冲突时，本次自动删除全部延后。
- **调度器**（`scheduler.ts`）每 tick 轮转选取激活工位中一个不活跃且到期的已绑定会话区（`DeskConversation`），单一 job（`reflect-job.ts`）先过确定性 gate（`shouldRunReflect`：`dirty`、空闲时长、距上次反思间隔、增量窗口是否有实质对话），gate 不放行则零 LLM 成本。会话上下文的取法不变：本次启动说过话的频道复用其 Runner 内存态；其余会话走 `agent/maintenance-context.ts` 的磁盘冷上下文。
- **分批与恢复**：`source-window.ts` 按清洗后的实际序列化体积选择连续的完整交流前缀（28,000 chars），每次调度处理一批，游标只提交已选范围。未完成增量不刷新 `lastReflectAt`，让后续 tick 继续；孤立用户输入等回答，已关闭边界中的用户事实可单独整理。单个超大交流仍采样，审查日志只记范围和大小，不复制全文。
- **边界工作进度与死信隔离**：`.memory-work` 沿用相同字段，稳定 id 对应最初快照；入队时剥离图片 base64 并提取精简 `toolAnchors`（来自脱敏工具输出）保留锚点校验依据，且 `/new` 的快照读取保持 fail-open（旧文件损坏时告警并继续建新会话）。消费端按条目维护 `attempts` / `nextRetryAt` / `lastError` / `maxBatchChars`：单条失败按 1m→5m→15m 退避并将批次减半（最低 7,000 chars），不阻塞后续快照与空闲反思；连续失败达 4 次或文件损坏时隔离至 `failed/` 死信区并写入 `memory-review.jsonl`。`/new` 退役时最多连续排空 5 批，`/memory status` 展示队列与隔离计数，`/memory retry` 一键重放并触发后台排空。部分完成后原子保存剩余 entryIds/messages；初次快照用临时文件加独占发布，重复入队不能覆盖进度。全局游标已属于其他范围时保留它，旧快照靠自身剩余素材继续；完成后写 `.done` 再删除素材。调度器仅在存在到期快照时才拉起运行时，避免退避期间空转。
- **有限重放保护**：store 对后台 add 的归一化 description、type、正文全相同的条目跳过新增，不修改来源、日期或观察期；显式允许并存的保存不受此限制。自动 add/update 都检查精确遗忘哈希，只有显式用户写入成功后才能撤销对应阻挡。审计错误单独告警，不回退已提交进度；这不是跨文件事务，也不保证不同措辞的重试不重复。
- **sidecar**（`sidecar-worker.ts`）是所有记忆 LLM 工作的统一出口：独立的 `Agent` 实例、单次 90s 超时、最多 2 次尝试、JSON 解析修复重试（`reflect.ts`）、主模型失败/超时切换备用模型（给予完整超时窗口）、用量记入账本（kind=`sidecar`）。反思的 source window、usage ledger 与 review log 共用 correlation id，可把成本关联到本次结果。
- **子代理的 `memory: index`** 注入与主 agent 首轮相同的三段（workspace 背景 + 工位记忆索引 + 当天 journal），预算减半，不做每次调用的 LLM 召回；旧的 `memory: session|relevant` 仍可加载，discovery 时映射为 `index` 并给出警告。

## 7. 持久任务与定时事件

两套互补机制，都以文件为事实源；事件经 durable-dispatch 唤醒频道，任务由车道在频道之外执行：

| | 定时事件 Events | 持久任务 Tasks |
|---|---|---|
| 事实源 | `desk-<name>/events/<name>.json`（`channelId` 是投递频道） | `desk-<name>/tasks/<id>.md`（frontmatter 契约，`channel` 是投递频道） |
| 类型 | `one-shot`（ISO 时刻） / `periodic`（cron 按主机时区，croner 库）；交付一段聊天 `text`，或一份**任务模板** `task` | 一次性项目：`queued / running / waiting / paused` 四态，`waiting` 带 `work / user / time` 描述，均由运行时按事实写；归档记录 `completed / cancelled` |
| 驱动者 | 每个激活的工位一个 `EventsWatcher`：fs.watch + 防抖，cron 到点触发；文本事件在投递频道未绑定本工位时跳过（`channel_not_bound`），任务模板事件在未归档且渠道开启时照常生成任务 | `TaskLane`：自适应 timer + 通知扫描各激活工位的台账，按执行槽（每工位 3、全局 5）接纳任务，每个执行中的任务一个 runner；原汇报频道暂离工位时任务继续推进并将回执暂存 `tasks/.delivery/`（仅工位归档、缺频道或渠道关闭时冻结） |
| 前置条件 | `preAction`（bash，经 command-guard 审查，退出码非 0 则跳过本次触发——"传感器"模式） | 无；等待由运行时按在途委派/作业、问题和约定时刻推导 |
| 治理 | 事件历史 `state/events/history.jsonl`；模板事件上一实例未结束时跳过并回执 | 两维预算（steps/usd，含绑定委派成本）、空转/单步超时/连续出错守护，`optimize` 模式另含平台期自动破局一次与二次平台期/连续 3 次评测错误硬暂停；触发后写 `paused` 并持久投递通知 |
| Agent 侧工具 | `event_manage` | 聊天：`task_create`/`task_list`/`task_log`/`task_close`/`task_message`/`task_pause`/`task_resume`；任务会话：`task_log`/`task_close`/`task_report`/`task_ask`/`task_wait`（`optimize` 模式另注册 `task_trial`）；配合 `task-lead` 与模式 playbook |
| 用户命令 | `/events` | `/tasks`（msg/pause/resume/cancel/doctor 等零 LLM 成本控制） |

**任务不进频道队列**。`TaskLane`（`runtime/task-lane.ts`）是任务执行的唯一入口：扫描各激活工位的任务文件，按事实维护状态（到时的等待、有新输入的等待、超预算的暂停），把排队中的任务接纳进执行槽，并为每个执行中的任务建一个 `task` profile 的 runner，使用 `tasks/.sessions/<id>.jsonl` 这个固定会话。一步（`task-step.ts`）就是该会话里的一次回合：写 `step` 记录、构建 brief（会话里已有当前契约则只带增量）、运行、写 `step_end` 并按事实推导下一状态。聊天回合从不等任务步骤，任务步骤也不等聊天。整套任务机制由 `config.jsonc` 的 `tools.tasks.enabled` 一个总开关门控。

**单文件修复复用同一条车道。** [无人值守修复事件](../docs/events-and-tasks.md#无人值守的单文件回归修复)由 `events/parse.ts` 构造固定目标和验收项，`runtime/task-spawn.ts` 在触发时固定 Git 提交，用提交、源码路径、排序去重后的测试路径生成稳定 ID。它仍是普通模式的任务，带 `repair` 结构的实例由 `runtime/task-repair.ts` 驱动，无聊天会话、通用工具和委派能力。`agent/repair.ts` 只负责一次结构化编辑提案与用量登记。路径守护在立项与执行前各检查一次。

- `tasks/repair.ts` 读提交对象，限制文件范围，构造补丁并核对回放字节。`tasks/repair-check.ts` 在新的 bubblewrap 命名空间运行固定 Vitest 入口，隔离网络，清空继承环境，显式设置运行时区，以只读方式挂载输入和已安装依赖。退出码、用例清单、断言数和报告必须相符。校验记录含 Node、Vitest、时区与文件摘要。已安装依赖仍来自工位，未冻结整棵依赖树。
- `tasks/repair-run.ts` 独立于模型决定结果。失败基线须连续两次一致。每次候选都重跑完整清单。提案只接受宿主指定源码中的唯一文本替换。返工读取上次检查绑定的候选，最终补丁始终相对原提交生成。结果文件记录原始失败、候选证据与每步用量，第二步用摘要关联第一步。
- 每步沿用 `beginStep`、`endStep` 和可重放检查点。首步需要返工时绑定 `attempt-1.json` 摘要，终态绑定 `result.json` 摘要。修复的完成条件是本地证据与勾选的清单，`closeTask` 在首次提交关闭记录前校验结果摘要、目标、测试集和通过补丁的摘要。归档完成才可计入产出。普通任务仍要求最终报告送达。中断保守计未知费用，恢复已有关闭意图优先。没有可信续跑依据时取消，不重复派单。

**任务输入消费与崩溃恢复**：`runtime/task-input.ts` 合并所属任务结果；`submitted` 集合只防同一步重复提交，`input_ack` 必须以实际会话 JSONL 中已出现该条用户输入为准，步骤结束等待提交收敛并清空旧步骤未消费队列，下一步从持久日志重放。日志带状态检查点供重启重放；暂停/取消先关闭准入并给旧步骤退出宽限，超时则退休 runner 并保留占用跟踪直至其实际退出；归档经 `.closing/` 两阶段发布（校验分片指纹），档案完整落盘后才发送已预备的完成回执；所有报告先落盘 `tasks/.delivery/` 再投递，最终报告确认送达后才允许归档。

绑定任务的委派与作业结算时，run / job 管理器在同一个结算锁内把 `settle` 记录写进任务记录并通知车道（`onTaskInput`），不再构造完成唤醒；任务已不存在时才退回聊天唤醒。聊天通过 `TaskControl` 端口（`tasks/control.ts`，车道实现，`task-control.ts`）查看实时活动、对任务说话（步骤进行中直接 `queueSteer` 注入）、暂停、恢复与取消。

Pipiclaw 作为负责人的任务数据模型只包含一次性项目：正文是 Goal / DoD / Work Items 三段，运行时从不改写它；周期与定时的工作由事件**按模板生成任务实例**（实例 id `<事件名>-<YYYYMMDD>-<HHmm>` 由触发时刻确定，重放幂等；上一实例未结束就跳过并回执），events 子系统因此不读写任务文件，只通过注入的回调生成实例。

任务由三样东西构成：**契约**（`tasks/<id>.md`，首步及契约改动后完整注入）、**任务记录**（`tasks/<id>.jsonl`，append-only，"新输入"的唯一定义——最后一条 `step` 记录之后的结算、卡顿、用户消息和恢复）和**文件头里运行时写的状态**。等待是运行时看得见的事实，不由模型声明：本任务在途的委派和作业各有硬截止时间，你的提问就是在等你，约定的时刻就是在等那个时刻。

## 8. 工具层与子代理

`tools/registry.ts` 的 `TOOL_REGISTRY` 是**叶子工具的唯一事实源**：主工具集、子代理工具集、系统提示词里的工具索引都从它生成。

| 工具 | 子代理可用 | 配置门 (`config.jsonc`) |
|---|---|---|
| `read` / `bash` / `edit` / `write` / `grep` / `glob` | ✅ | 恒开，无开关 |
| `web_search` / `web_fetch` | ✅ | `tools.web.enabled`（默认关；支持五种搜索 provider：DuckDuckGo/Parallel/Tavily/Jina/SearXNG，以及 Readability/Jina 抓取与代理） |
| `session_search` / `memory_save` / `memory_search` / `memory_forget` / `skill` / `event_manage` / `job` | ❌ | 恒开，无开关（核心能力） |
| `send_media` | ❌ | 无配置开关；由传输能力决定——当前传输支持附件或进程启用了支持附件的群发传输（如钉钉）时构建，支持默认当前频道或传已知群 `channelId` 跨群投递 |
| `send_group_message` | ❌ | 无配置开关；由传输能力决定——只要进程启用了支持群发的 transport（目前为钉钉），即跨入口注入私聊/群聊/TUI/事件/长程任务（不暴露 `atAll`，钉钉侧按 `sessionWebhook → 一次性 AI 卡片 → 普通群消息` 三层自动路由） |
| `task_list`/`task_create`/`task_close`/`task_log`/`task_message`/`task_pause`/`task_resume`/`task_report`/`task_ask`/`task_wait`/`task_trial` | ❌ | `tools.tasks.enabled`——**自主长程任务总开关**，同时门控任务车道开新步骤、任务模板事件建实例与每回合任务摘要；聊天与任务会话各注册其中一套（`task_trial` 仅在 `mode: "optimize"` 任务会话注册） |
| `subagent` / `subagent_inline` / `subagent_list` / `subagent_run` | ❌（防递归） | 注册表之外单独追加（避免 registry↔subagents 循环依赖） |

工具的调用面按 payload 形状切分：**形状不同就拆，形状相同就合**（spec 046/047）。`op` 枚举的路由散文把每条分支各讲一遍，是真正的 token 成本——所以任务族是十一个单一形状的工具而非一个 `action` 分发工具，记忆是 `memory_save` / `memory_search` / `memory_forget`，委派控制是 `subagent_list` + `subagent_run`；而 `event_manage` 的 `create` / `update` 参数集完全相同，合在一个工具里。

持久聊天、任务步骤、一次性 Web API 请求和内置 worker 从同一注册表构建对应的工具集。一次性请求在构建时按 allowlist 选工具，`bash` 使用前台 Schema。委派的 `item` 字段由任务绑定决定。可恢复拒单经 `withToolDetails` 回传模型，Web API 将该工具调用标为失败，人侧进度保持静默。

**`FileStore` 与 `Executor`** 并列提供宿主 I/O。文件内容工具走 `FileStore` 和 `node:fs`，命令工具走 `Executor`。实际 I/O 使用路径守卫返回的地址，`edit` 核对读写守卫对同一路径的解析结果一致。每份工具集共享有界文件观察表，`write` 和 `edit` 在成功回执中附带相关提示。`edit` 对同一原始快照定位各块并原子写入，大文件支持单块流式编辑。

`grep` 按 `Executor` 实例缓存 ripgrep 探测结果。它将目录排除规则传给搜索命令，使用明确的文件名分隔符解析输出，再按文件应用读策略。工具调度遵循官方发布的 SDK 整批策略（批次中存在串行工具时整批串行）；运行时提示词引导把独立的只读探查放在同一批次，把 `bash`、`edit`、`write` 放在后续批次。

**子代理 / 委派 run**（`subagents/`，内外统一）：角色定义在 `workspace/sub-agents/*.md`，`runtime` 区分 `internal` 与 `external`，也可通过 `subagent_inline` 按次定义 internal 执行者；命名角色统一走 `subagent` 的路由字段，inline 才接受模型、工具和预算覆盖。Pipiclaw 不自动注入默认角色，二进制缺失的外部角色仍会列出并标 `unavailable`。内置默认限额为 32 turns / 96 tool calls / 600s；外部角色只有 `maxWallTimeSec`（默认 3600s）。托管 worktree 清理遵守“状态未知时保留”原则：Git 检查失败、工作树仍被活跃 run（含只读 run）或续接占用、或 Git 拒绝普通删除时保留工作树与恢复元数据，清理全程持独占保护。

`subagents/runs.ts` 的 `SubAgentRunManager` 是每个 run 结算、记账、完成唤醒的唯一权威（内置外部都一样）：`register()` 持久化启动意图 → 结算一次（`settledAt`）→ 记一次账（`usageRecorded`）→ 唤醒一次（`wakeEnqueued`），三个幂等标记各守一个不可重放的副作用。聊天内置委派单发共享 **2 秒**快速窗口，同批活跃并行（≥2 个）0ms 立即返回 `runId` 转后台（`agent/session/session-events.ts` 只把它折进当轮用量展示，不再自己记账/归档）；内置子代理持久化 `<artifactDir>/session.jsonl` 并支持 `subagent_run op=follow_up`（运行中原子步间 steer、teardown 竞态队列收敛与结束后冷恢复续聊）、`fork: true`（剥离不完整/孤立系统壳并按目标角色系统提示与工具集独立隔离，不承诺跨角色 KV Cache 复用）与中途 `report_parent`（上限 3 次；默认 `urgent: false` 仅记入有界 `latestProgressNote` 随完成/内联结果附带，0 次额外父模型请求，仅 `urgent: true` 立即唤醒）；task 内置委派和外部角色确认启动后一律异步。`subagent_list` / `subagent_run`（模型侧）与 `/subagents`（人侧，不经过模型）负责 `list`/`show`/`cancel`/`follow_up`。`purpose: verify` 时内置验证器移除 write/edit，bash 描述提示只执行只读检查和测试。声明 `mutates: write` 的 verifier 也可运行，但必须持有独占 workspace lease。运行时只读取检查者最后一行 `VERDICT: PASS|FAIL`，记录在 run 与所属任务的看板上，不写 attestation、不做工作区快照。带 `taskId` 的 run 在注册与结算时由 `SubAgentRunManager` 写入任务日志并把成本计入任务预算（`taskAccounted` 保证只写一次）。

## 9. 安全层（`src/security/`）

Pipiclaw 自己的文件、命令和网络工具在执行前都过守卫；拦截写入审计日志（`security/logger.ts`）。事件 `preAction` 与 bash 工具共用同一 command-guard。

| 守卫 | 默认 | 机制 |
|---|---|---|
| `command-guard` | 开 | 默认放行 + 极简高危黑名单：容错切分引号/注释/heredoc 后仅拦截毁灭性磁盘与根/家/当前目录删除、关机与杀 1 号进程、改系统账户/setuid、反弹 Shell/混淆解码管道与特权容器逃逸，以及用户自定义 `additionalDenyPatterns` |
| `path-guard` | 开 | 拒绝敏感路径：私钥/凭据文件、`~/.ssh` `~/.aws` 等目录、系统目录写入、shell rc 文件写入、`/proc/*/mem` |
| `network-guard` | 关（需按需在 `config.jsonc` 启用） | web 工具的 SSRF 防护：DNS 解析后校验，拦截 localhost/链路本地/私网 CIDR/云 metadata，重定向逐跳复查 |

其它硬化：含密钥的配置与凭据文件（`config.jsonc`、`auth.json`、`models.json`、`state/webapi/keys.json`）创建即 0600，启动时对已存在的宽权限文件收紧；系统提示词层面还有"任务 scope 内的外部动作须遵守能力配置、幂等与审计"等常驻不变量（`agent/prompt/sections.ts`）。

外部智能体不使用上述工具实现，因此 command/path/network guard 不覆盖它。角色文件是授权面；`external/run.ts` 在 spawn 前严格写入 `external-agent` 审计事件，目标 CLI 的 sandbox 和宿主运行账号才是强隔离边界。`workspace/sub-agents/` 对模型的 write/edit 工具拒写，避免模型自行创建高权限角色，但通用 bash 仍是已知逃逸面。

## 10. 模型与用量

- **模型解析**：`models.json`（供应商/模型定义）+ `auth.json`（密钥）→ SDK `ModelRegistry`；启动时取 `settings.json` 保存的默认模型，否则从可用模型中取 `rank` 最低者（同分按列表顺序回落）。`/model` 切换会重定义"主模型"并清空 fallback 状态。
- **用量账本**（`usage/ledger.ts`）：JSONL 落在 `state/usage/`，条目分 `turn`（主轮，只记 assistant 用量）/ `subagent`（内置外部委派 run，由 `subagents/runs.ts` 统一写入，只在结算时写一次）/ `sidecar` 三类，保证 Σ(条目) = 真实开销、无重复计数。条目带 `usageKnown`/`costKnown` 标记——`codex-cli` 与 `antigravity-cli` 不报成本、`cursor-cli` 与 `exec` 连 token 和 cost 都不报，`/usage` 展示"未知"而不是 0。`/usage` 命令渲染汇总。
- **上下文预算**（`agent/turn/context-budget.ts`）：对"已组装完成的完整 prompt"（含记忆索引/任务摘要/引导）估算 token，投影超过阈值先做预防性 compact，而不是等 SDK 撞墙。

## 11. 磁盘布局（`src/paths.ts` 集中定义）

```
~/.pipiclaw/                       # APP_HOME_DIR（PIPICLAW_HOME 可覆盖）
├── config.jsonc                   # 统一配置（model/channels/tools/security/delegation/logging；0600）
├── auth.json / models.json        # 模型密钥 / 模型定义（0600）
├── workspace/
│   ├── SOUL.md                    # 身份与语气（注入系统提示词最前）
│   ├── AGENTS.md                  # 用户/团队操作规则（经 SDK agentsFiles 注入）
│   ├── MEMORY.md / ENVIRONMENT.md # 管理员维护的共享背景 / 机器事实
│   ├── CHANNELS.md                # runtime 维护的频道索引（ID / 名称 / 工位 / 最近消息 / 主题）
│   ├── skills/  sub-agents/
│   ├── desk-bindings.json          # 频道 id → 工位，绑定的唯一记录
│   └── desk-<name>/                 # 默认 default；其他按需创建（默认 cwd，可由 desk.json.cwd 覆盖）
│       ├── desk.json               # 名字 + 各频道会话区登记 + 可选 cwd / archivedAt
│       ├── memory/<name>.md       # 一条记忆一个文件（frontmatter 元数据）
│       ├── memory/.tombstones.jsonl # 已遗忘记忆的 name + 内容哈希
│       ├── MEMORY.md              # 生成的记忆索引（勿手改，写入后自动重建）
│       ├── journal/YYYY-MM-DD.md  # 按天追加的工作记录，由后台记忆维护写
│       ├── memory-review.jsonl    # 反思/工具写入的动作与拒绝原因审计
│       ├── conversations/<kind>-<n>/ # 每个与本工位对话过的频道一个会话区（dm-1、group-1、webapi-1…）
│       │   ├── log.jsonl  context.jsonl  last_prompt.json
│       │   ├── active-session.json # 当前聊天 session 指针；无指针时用 context.jsonl
│       │   └── <session>.jsonl     # /new 等操作创建的聊天会话
│       ├── events/                 # 本工位的定时事件
│       ├── .locks/                 # 跨进程短锁
│       ├── subagent-runs.jsonl     # 委派执行摘要
│       ├── subagent-artifacts/<runId>/ # output.md；外部 run 另含 prompt/events/stderr
│       └── tasks/
│           ├── <id>.md / <id>.jsonl # 契约 / 循环日志
│           ├── <id>.experiments.jsonl # 仅 optimize 模式：基线与试验账本
│           ├── .sessions/          # 每个任务独立会话
│           ├── .delivery/          # 待确认送达的汇报、暂停通知与关闭回执
│           ├── .closing/           # 归档事务快照（崩溃恢复用）
│           └── archive/            # 已关闭契约、日志与实验账本
└── state/
    ├── auth/identity.json         # OpenAI OAuth 安装身份（首次登录创建）
    ├── daemon.lock                # 一个 app home 同时只有一个运行时进程
    ├── dingtalk/conversations.json # 各频道的钉钉路由元数据
    ├── webapi/                    # Web API：api.sock（0600）、conversations/<conv_id>/（会话与 Response 快照）、standalone.jsonl（独立响应快照）
    ├── tui/conversations.json     # 终端客户端：工位 → 上次用的 Web API 会话
    ├── dispatch/                  # durable-dispatch 外发箱
    ├── events/history.jsonl       # 事件审计
    ├── jobs/<name>/                # 后台作业状态与输出索引
    ├── subagent-runs/<name>/       # 委派权威状态、pid、argv、幂等标记
    ├── search-index/<desk>.sqlite # 工位全文索引，删除后自动重建
    ├── memory/<name>/<会话区>.json # 反思调度打点状态（单 job）
    ├── logs/runtime.jsonl         # 结构化运行日志（5MB × 3 轮转）
    ├── logs/daemon.log            # `pipiclaw start` 后台模式的标准输出/错误日志（启动/重启超过 10 MiB 轮转为 daemon.log.1）
    └── usage/                     # 用量账本
```

pi 1.2.0 起（当前 1.10.0）的 SessionManager 投影是 provider、上下文预览和压缩的权威来源。
Agent 初始工具为空，AgentSession 通过 Pipiclaw 的 baseToolsOverride 和
initialActiveToolNames 持久化提示/工具声明。资源重载更新当前工具实例与活动名称。
备用重试在同一资源保护窗口内按本次 raw entry ID 检查副作用、追加 branch-local
context_edit，再 refresh 并提交一次；停止、旧 turn/runner、会话/分支变动使计划失效。

raw branch 保留原始失败消息、工具证据和 usage：恢复判定、反思/source window、
session_search 和结算不能把投影省略误认为事实消失。任意重试上下文写入或 refresh
失败都会隔离该 SDK 实例；后续 prompt 拒绝，资源重载失败仍保持隔离，只有磁盘重建
或新的 runtime 才可恢复。/new 与只读报告保持可用，不自动重放失败备用请求。

## 11.1 System prompt 流水线

system prompt 由 Pipiclaw 自己拥有：`agent/session/session-host.ts` 通过 pi 的 `systemPromptOverride` 注入 `src/agent/prompt/` 构建的结果，pi 的默认基础提示词（身份段、文档索引、失真的工具列表）不再发送。

组装顺序：

```text
runtime.identity → runtime.execution → runtime.invariants → runtime.tasks(task_close + (task_create 或 task_report))
→ playbooks(按工具与任务模式过滤) → subagents(需 subagent) → SOUL.md → AGENTS.md
→ [pi 追加] <available_skills> + cwd + <model>
→ [before_agent_start 追加] runtime.boundary footer
```

- **section 化**：每段声明 `order`/`authority`/`cacheClass`/`requiresTools`/预算/溢出策略（`prompt/types.ts`、`prompt/sections.ts`），builder 负责过滤、排序、预算和 fingerprint（`prompt/builder.ts`）。runtime 段超字符预算会产出 error 诊断（测试直接失败）。
- **瘦身与内容责任（spec 026）**。工具的能力和参数由 tool schema 声明。Playbook 目录列出文件名和一句触发条件，在头部给出绝对 `PLAYBOOKS_DIR`。无配置角色时委派段提供交接要求与可用入口。当前体量可用 `/context` 和 `npm run playbooks:measure` 查看。
- **prompt units 预算**：预算以 `countPromptUnits`（`shared/prompt-units.ts`：CJK 每字 1、非 CJK 单词 1、标点空白 0）度量。预算分两层守卫：固定运行时正文目标 `RUNTIME_PROSE_TARGET_UNITS = 350`，runtime-authored 段（固定正文 + 按需 playbook 目录）合计在所有真实运行 Profile（`CHAT`/`TASK`/`REQUEST`）下目标 ≤ `RUNTIME_PROMPT_TARGET_UNITS = 700`、硬上限 `1,200`（`builder.ts`），超标分别 warning/error。已删除旧的 32k 全局字符池与「依次收缩 subagents/playbooks/AGENTS/SOUL」策略，用户文件不再因总量竞争被裁。`HARD_TOTAL_BUDGET_CHARS`/`SOFT_TOTAL_BUDGET_CHARS` 公共导出随之移除（beta API 变更）。
- **SOUL / AGENTS 独立预算**：两者互不挤压，各有 units + chars 双上限（SOUL 3,000 units / 24,000 chars，AGENTS 6,000 units / 48,000 chars，见 `prompt/resources.ts`）。只有真正超大的文件才 head/tail 截断；正文裁剪发生在 resources 层，section 层只保证 wrapper 完整。
- **缓存稳定**。工位目录、实际 cwd 和频道资料由每轮的 `<runtime_turn_context>` 提供。System prompt 中的 SDK cwd 段、技能和工具目录按实际环境生成。同一会话复用 SDK 会话 ID，`/new` 和 fork 使用新 ID。内置子代理以 run ID 复用连接，结束时释放资源。Codex 按会话跟踪模型、端点与请求头，变化时释放该会话的旧连接（`models/requests.ts`）。一次性记忆 sidecar 单请求关闭缓存写入。
- **工具门控**：关闭 task_* 工具时，任务段、任务 playbook 一并消失；不包含 `subagent` 工具的执行上下文（例如被委派的内置子智能体）不会看到角色目录。注意两侧门控语义相反：section 的 `requiresAllTools` 是 all-of（`prompt/types.ts`），playbook 的 `requires-tools`/`requiresAnyTool` 是 any-of（`playbooks/catalog.ts`）。
- **skills 目录由 Pipiclaw 管理，渲染与展开交给 pi（spec 063）**：`skillsOverride` 只提供两个正式来源中可解析、可读取且路径允许的技能，有效工作区版本优先；`<available_skills>` 索引与 `/skill:name` 命令同源。技能正文不做关键词准入扫描，加载不代表安全认证或额外授权。Pipiclaw 不设 skills 预算、不产生超限 warning；`/context` 只观测 skills 体量（`estimateSkillsPromptChars` 现位于 `prompt/manifest.ts`）。
- **场景化规则**：periodic wake 的 `[SILENT]` 协议只随 periodic 事件的 synthetic trigger 下发（`events/parse.ts`/`events/watcher.ts`），普通对话不再长期携带。TASK_STEP 的准确 task 文件与 playbook 路径由 `tasks/brief.ts` 构建的步骤 brief 给出。
- **自动 turn context 预算（spec 026 §5.3）**。任务摘要上限 600 units，优先显示本频道待答问题，其他频道只显示任务 ID 和投递地址。完整进度、用量和历史按需取。共享背景 500 units、工位记忆索引目标 1,400 units、当天日记尾部 400 units。发送前采用压缩时，按需在本次补入记忆与缺失的任务契约，并重新检查输入预算（`agent/turn/turn-pipeline.ts`）。
- **可观测**。`/context`（及 `/context detail`，忙碌时也可用）零 LLM 成本地报告提示词预算、工具定义、skills、上一轮自动上下文，以及当前会话已读缓存占总输入的比例。有缓存写入时也显示其用量。`PIPICLAW_DEBUG=1` 时 `last_prompt.json` 记录 system prompt 和 manifest。`fingerprint` 覆盖 Pipiclaw 自有段落，`finalPromptSha256` 还包含 SDK 尾部。

playbook 正文不进提示词，agent 触发时用 `read` 按需加载。

## 12. 启动与关闭

**启动**（`bootstrap()`）：解析参数 → 初始化 app home（全新目录默认生成仅开启本机 Unix Socket 的 `webapi` 配置——`tcp: null`、`keys: []`，`dingtalk` 默认关闭，直接可启动；仅当已显式开启钉钉且保留占位符时才拒绝启动）→ 获取 `state/daemon.lock` → 若为交互式 TTY 且无模型凭据则按引导完成登录 → 加载 settings/tools/security 并输出诊断 → `createRuntimeContext` 装配全部组件 → 启动后台服务与启用的渠道监听（启动失败时回滚清理调度器并释放锁）。

**关闭**（SIGINT/SIGTERM/manual，幂等）：

```mermaid
flowchart LR
    A[停调度与新请求准入<br/>保留出站投递] --> B[等活跃轮次<br/>≤15s] --> C[超时则 abort<br/>再等 ≤5s] --> D[释放空闲 runner<br/>记忆整理 ≤45s] --> E[关闭渠道连接<br/>刷新存储和日志] --> F[释放运行时锁]
```

关机 flush 用比平时更宽松的 gate：只要有未固化的持久活动（哪怕没有完整 assistant 轮）就做最后一次固化——这是最后的持久化机会。

**短进程运维入口（`pipiclaw auth` / `pipiclaw webapi` / `pipiclaw start|stop|restart|status`）**：只有常驻服务 `pipiclaw [run]`（以及无常驻服务时的 `pipiclaw tui` 内嵌回落）走上面的完整 `bootstrap`/`runtime` 装配；常驻服务存在时 `pipiclaw tui` 只作为 Web API Socket 客户端连接。`pipiclaw auth status|login|logout`（`src/app/auth-command.ts`）只做 `bootstrapAppHome` + `prepareAppServices` + `createModelRuntime`，不构造 runner、session、记忆调度器，也不读写工位；登录成功后在活跃会话中发送 `/reload`（或重启服务）即可加载新凭据。钉钉端不提供登录入口，交互式 TTY 首次执行 `pipiclaw` / `pipiclaw tui` 无凭据时会自动引导走同一登录流程。

## 12.1 公共 API 面（`src/index.ts`）

Pipiclaw 的产品是 CLI/runtime，不是 SDK。`src/index.ts` 因此只支持**一种**用法——把 daemon 嵌进别的进程——并且只为这一种承诺稳定：`bootstrap` 及其选项/结果类型、`DingTalkBot` 与其配置类型、`ChannelContext` 投递契约、`paths.ts` 的路径常量、`PipiclawSettings` 类型。

其余全部是内部实现，从各自模块导入并且随时可能移动。这条界线有具体的工程理由：`src/index.ts` 是 `knip.json` 的 entry point，**每个从这里导出的名字都是一处死代码检测盲区**。

## 13. 测试与质量门

- `npm run check` = Biome lint + `tsc --noEmit` + 架构检查 + knip 死代码 + Vitest 单测；`npm run test:e2e` 用脚本化 mock provider 跑经过真实 bootstrap 的确定性端到端套件。
- unit 验证领域分支与契约，确定性 e2e 验证跨模块时序、持久化和恢复，真实模型 eval 验证行为质量；详细准入规则见 `AGENTS.md` 与[测试质量复盘](./reviews/test-quality.md)。
- 领域边界与工程规则见 [AGENTS.md](../AGENTS.md)，近期活跃设计见[设计记录](./specs/README.md)。
