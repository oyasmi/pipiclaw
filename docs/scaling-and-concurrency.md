# 并发与容量参考（Scaling and Concurrency Reference）

> **读者**：想知道"这个实例能扛多少人、什么时候该拆"的维护者。
> **前置**：已经在运行 Pipiclaw（[deployment-and-operations.md](./deployment-and-operations.md)）。
> **读完你能**：说出哪里串行、哪里并行、真正的瓶颈是什么，以及何时该拆成多个实例。

Pipiclaw 是单进程 Node.js 应用，定位是个人助手。一个用户可以从多个入口交办工作，多个任务和执行器并行消耗资源；私聊与群聊仍保留各自的共享语义。本页说明它的隔离与并发模型、共享资源边界，以及什么时候应该拆分实例。可调参数见 [configuration.md](./configuration.md)。

## 会话隔离模型（Session Isolation Model）

Pipiclaw 区分两样东西：**频道（channel）**是消息的地址，**工位（desk）**是同一 Pipiclaw 用来组织记忆、任务、事件和工作文件的工作范围。安装后首次运行自动初始化 `default`，新私聊和群聊在第一条获准消息到来时自动绑定到它；普通使用无需理解工位。终端省略 `--desk` 时也打开 `default`。

| 场景 | 频道 ID | 说明 |
|------|---------|------|
| 私聊 | `dingtalk:dm:{staffId}` | 按发送者区分 |
| 群聊 | `dingtalk:group:{conversationId}` | 按群区分 |
| Web API / 终端 | `webapi:conv_{id}` | 一个会话一个频道；`pipiclaw tui` 默认打开 `default`，可用 `--desk <名字>` 选择 |

- **同一个工位下的频道**共享记忆、日志、任务、事件和文件；对话上下文按频道分开（每个频道在工位里有自己的会话区 `conversations/<kind>-<n>/`），别的频道说过的原话要用 `session_search` 查。
- **不同工位** 之间不共享记忆和检索。要让私聊的内容不进群，就不要把它们绑到同一个工位。
- workspace 根目录的 `MEMORY.md` 是所有工位共享的知识。

这是应用层状态隔离，不是 OS 级文件隔离：通用文件工具或 shell 仍可能访问运行账号可读的其他工位目录。强隔离应使用独立账号或容器。

自定义 `desk.json.cwd`、脚本或共享规则中的绝对路径不会自动按工位分开。任务中间产物和自建日志使用 `<deskDir>/work/<taskId>/`，持续产物放在本工位内；外部输出明确使用包含工位名的目录，例如 `/home/you/logs/<desk>/`。排查碰撞时同时检查各工位的 cwd、workspace `AGENTS.md` / skills 和脚本里的固定路径，只改变 cwd 不会改变脚本中的绝对路径。运行时不会自动改写这些路径。

### 按需分开工位

当一个项目需要独立的记忆、任务和工作文件时，在对应私聊或群里执行：

```text
/desk new research
/desk bind research
```

其他私聊和群继续使用原来的工位；新加入的群仍默认使用 `default`。需要切回来时发送 `/desk bind default`，会恢复这个频道之前在默认工位里的会话。切换不会搬移记忆和文件；原工位的后台任务继续推进但汇报暂存（聊天提醒事件暂停），重新绑定或 `/tasks adopt <id>` 后自动送达并恢复。终端可用 `pipiclaw tui --here` 一键打开或创建当前仓库工位，或用 `pipiclaw tui --desk research`（首次加 `--create`）打开指定工位；不再使用的临时工位可用 `/desk archive <名字>` 归档回收。

同一工位的所有私聊和群共享长期记忆、任务、事件和文件，独立会话不代表资料保密；需要分开的内容放进另一个工位。把机器人加入新群后，群消息由 `config.jsonc` 中 `channels.dingtalk` 的 `allowFrom`（受信个人账号）与 `allowFromGroup`（受信群 `conversationId`）两层放行；将团队群加入 `allowFromGroup` 前，建议为该群新建并绑定独立工位，避免群内成员直接访问个人默认工位的记忆与工作文件。

## 并发模型（Concurrency Model）

**通道之间并行。** 每个已绑定的通道有自己的消息队列和 Runner。不同通道不会因为另一个通道正在等待 LLM 或钉钉网络 I/O 而被串行阻塞，因此多个私聊和群聊可以同时推进。它们仍共享同一个 Node.js 进程、模型账号、网络连接和宿主机资源，所以“并行”不代表无限吞吐。

**同一通道内串行。** 每个通道同一时刻只执行一个聊天回合。群里多人同时 @机器人，仍在同一条共享会话线上；后台任务使用独立会话，不占这条队列。同工位的记忆写入另行串行处理，避免聊天、显式保存与后台整理相互覆盖。回合内模型一次发出的多个工具调用并发执行（包括多条相互独立的 `bash` 命令），只有 `edit` / `write` 按发出顺序与其前后的文件类调用错开，避免改写互相覆盖。钉钉频道忙碌时，新消息的行为：

| 新消息 | 行为 |
|--------|------|
| 普通消息 | 按 `config.jsonc` 的 `channels.dingtalk.busyMessageDefault`：默认作为 steer 插入当前聊天回合，配置 `followup` 则排队 |
| `/steer` / `/followup` / `/stop` | 即时干预 / 排队 / 中止 |
| `/help` `/desk` `/events` `/tasks` `/status` `/usage` `/context` `/subagents` `/skills` | 由运行时立即响应，不占用运行队列（注：`/desk bind` 与修改/重置 `/desk cwd` 需空闲时执行，只读 `/desk cwd` 可随时查看） |
| `/new` | 绕过 busy 检查和旧 channel queue，立即建立新的会话边界；旧回合在后台收尾 |
| 空闲会话命令（`/model` `/thinking` `/memory` `/compact` `/session` `/reload`） | 提示空闲后再用（完整命令清单见 [交互与命令](./interaction-and-commands.md#斜杠命令速查总表)） |
| 未知 `/` 命令 | 直接拒绝并提示 `/help`，不发给模型 |

**一个运行时，多个客户端。** 一个 app home 由 `state/daemon.lock` 保证只有一个运行时进程；终端连接它的本机 Web API socket。多个终端可同时打开同一工位，默认续上该工位最后使用的对话并排队执行；希望各聊各的，使用 `pipiclaw tui --new`。Web API 的同会话请求排队，终端还可通过 steering 调整自己的当前回合。

没有 daemon 时，第一个终端内嵌运行时，其他终端连接它；第一个终端退出会关闭这个运行时。长期多入口使用应运行 daemon。任务与记忆写入由运行时串行协调，终端不直接写工位状态；拆分实例时必须使用彼此独立的 app home 和 workspace。

**后台负载也在同一进程里。** 除用户回合外，还有几类受控的后台工作会消耗 LLM API：

- 记忆维护调度器：本地闸门通过后才做 LLM 整理，每 tick 最多处理 1 个会话区（只看激活工位中已绑定频道的会话区）（内置常量；整体可用 `memoryMaintenance.enabled` 关闭）；
- 任务车道：维护本身零 token；执行中的任务（"执行中"与"等结果"）每个工位最多 3 个、整个运行时最多 5 个，各有自己的 runner，最多 5 个任务步骤与聊天回合同时调用模型，单步 20 分钟后请求中止，未响应则暂停并通知部署者重启；汇报频道暂时换绑离开工位时后台任务仍继续执行并将回执暂存 `tasks/.delivery/`（切回或 `/tasks adopt <id>` 后补发），仅在工位已归档、缺少汇报频道或所属渠道关闭时停止推进；连续空转、超时、出错、平台期/连错或超预算会暂停并通知（整体由 `tools.tasks.enabled` 控制）；
- 后台作业（`bash async`）：每个工位最多 **10 个**并发槽（由后台异步作业与可晋升前台进程统一预留共享），不占频道队列；前台默认 120 秒超时可无损晋升后台，`async: true` 默认 3600 秒。
- 委派 run：聊天单发内置子智能体共享 **2 秒**快速窗口，同批活跃并行（≥2 个）**0ms** 立即转后台（顺序派发不误判并行），task 内及外部智能体从派发开始即独立于主回合；每个工位最多 6 个、单个 Pipiclaw 实例最多 20 个运行中 run。

聊天委派 run 完成后通过 durable dispatch 唤醒发起它的频道，队列释放容量即重试被拒通知，30 秒扫描仍保留；那时该频道已经换绑到别的工位的话，唤醒不投递（结果仍记录在 run 里，任务的等待条件照常兑现）。task 内的委派与作业先写任务记录，再按任务合并提交到正在执行的步骤，下一完整工具批次后进入推理；未消费输入可在重启后重放。`/stop` 只停止主回合；委派必须用 `/subagents cancel` 单独终止。

结果送入任务的记录保存在磁盘；步骤结束或进程重启后，尚未消费的输入仍可供后续步骤处理。相关实现见[架构](../dev-docs/architecture.md)。

### 委派读写租约与托管 Worktree

`mutates: write` 的委派按 `workingDirectory` 真实路径持独占写租约，`purpose: verify`（`mutates: read`）持共享读租约；同一目录及互为父子的目录冲突时立即拒绝并返回持锁 `runId`（主会话与任务步骤的 `write` / `edit` 工具同样遵守该租约）。

在 Git 仓库内需要并行写实现时，直接为写委派传 `worktree: true`，由运行时自动在 `.git/pipiclaw-worktrees/<runId>`（分支 `pipiclaw/<runId>`）分配隔离工作树并在合并后回收。注意租约仅拦截 Pipiclaw 自身的委派与 `write`/`edit` 工具；`bash` 命令、宿主机外部进程或谎报 `mutates: read` 的角色仍可能并发写入。

### 跨通道共享代码目录

工位隔离的是会话与记忆状态，不会自动复制或锁住项目 checkout。两个频道（无论是否属于同一个工位）可以同时在同一个代码仓库里工作；虽然主会话与任务步骤的 `write`/`edit` 工具会避让在途委派的读写租约，但两个主智能体之间以及 `bash`、Git 或宿主机外部进程不受租约约束，因此不能把工位或频道之间的隔离理解成项目文件的事务隔离。

如果多个群或私聊可能同时交办写代码任务，建议按风险从低到高选择：

- 约定同一时刻只有一个频道对共享 checkout 做写操作；
- 为并行任务创建独立 Git worktree，让各频道用绝对路径（委派时用 `workingDirectory`）在各自的 worktree 里工作；
- 按隔离需要或项目拆分 Pipiclaw 实例，并使用彼此独立的 workspace 和 checkout。

## 资源占用与已知瓶颈（Footprint and Known Bottlenecks）

**通常最先遇到的约束是模型 API 和外部 CLI 配额。** 一个活跃通道的一轮对话可能产生多次模型请求；多个频道、内置子智能体和记忆 sidecar 同时活跃时容易触发 provider rate limit。外部 Claude Code / Codex CLI / Cursor CLI / Antigravity CLI 使用各自账号和限额，Pipiclaw 的主模型限流不会替它们做统一配额管理。

CPU、磁盘 I/O 在个人使用规模下通常不是主瓶颈；内存上每个通道常驻约几 MB 到几十 MB，随对话长度增长。重型外部角色会额外启动完整 coding-agent 进程，其 CPU、内存、子进程和网络占用由目标 CLI 决定。成本可用 `/usage` 查看，但 Codex CLI、Cursor CLI、Antigravity CLI 与 `exec` 不报告美元成本，报告中的 unknown 不能当成 0。

**通道 Runner 有空闲 LRU 驱逐。** 单个 daemon 的 Runner 缓存目标上限是 50；创建新 channel 的 Runner 并超过上限时，会优先释放最久未使用且当前空闲的 Runner，忙碌 Runner 不会被中途销毁。释放只清理内存中的 session、订阅和维护状态，持久化的会话、`memory/*.md`、`journal/` 等不受影响。若同时忙碌的通道很多，缓存可暂时超过 50；它们空闲后，会在后续创建新 channel Runner 时再次参与回收。

**单 WebSocket 连接是单点。** 所有通道共享一条钉钉连接，断开时全部通道暂停收发直到重连完成。运行时自己接管重连：重连前清理旧 socket，对长时间无响应的连接强制终止后按退避重试，降低复杂网络下僵尸连接叠加的风险。日志里频繁出现 reconnect / forced termination 时优先排查网络或代理层。

**子进程无池化。** 每次 `bash` 调用和每个外部委派都会启动新进程。频道/实例 run 上限只约束委派，不会把后台 job、外部 CLI 自己派生的子进程和其他系统进程纳入同一个总量预算。

## 部署与监控建议（Recommendations）

- 个人使用：单实例足够，2C4G 级别机器即可；用 `allowFrom` / `allowFromGroup` 控制访问范围，关注模型提供方 API 配额。
- 使用量上来后：监控 Node.js RSS 与日志中的 rate limit / timeout 报错；Runner 会自动驱逐，但后台进程、长会话和其他缓存仍可能推高内存。
- 如果同时活跃对话的通道经常超过 10–30 个（取决于 API 速率配额）：按入口或项目拆分多个实例，各自绑定不同的钉钉应用、独立管理工作区。

| 监控指标 | 获取方式 | 关注点 |
|----------|---------|--------|
| Node.js RSS | `ps aux` 或进程管理器 | 接近可用内存 80% |
| API 报错 | 进程日志、`state/logs/runtime.jsonl` | rate limit / timeout 频繁出现 |
| LLM 成本 | `/usage`、`state/usage/usage-YYYY-MM.jsonl` | 后台维护与任务驱动的额外消耗 |
| 委派 run | `/subagents`、`state/subagent-runs/` | 长时间运行、失败、lost、unknown usage、写锁冲突 |
| 外部进程 | 进程管理器、`ps`、角色产物目录 | Claude/Codex 的 CPU、内存、派生进程和 stderr |
| WebSocket 重连 | 日志中的 reconnect / forced termination | 频繁出现时排查网络、代理、防火墙 |
| 磁盘 | `du -sh ~/.pipiclaw/workspace/` | 长期运行后归档或清理旧工位/会话目录 |
