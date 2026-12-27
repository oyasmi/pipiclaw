# 工具总览（Tool Reference）

> **读者**：想知道"这个助手到底能干什么"、以及某个能力为什么没出现的使用者和管理员。
> **前置**：已完成 [README](../README.md) 的安装与配置。
> **读完你能**：说出每个工具的用途、开关位置，以及它对子代理是否可见。

工具是 agent 在一个回合里能采取的**动作**。Pipiclaw 的工具集在 `src/tools/registry.ts` 里单点注册，每个 runner（一个已绑定频道在其工位中的会话）启动时按当前配置构建一份——所以同一个实例上，开关不同的部署看到的工具集也不同。

关于每个工具的参数细节，不需要查文档：agent 拿到的是带完整 schema 的工具定义。这份文档回答的是**有哪些能力、谁能用、怎么开关**。

## 全表（At a Glance）

| 工具 | 做什么 | 默认 | 开关 | 子代理可用 |
|---|---|---|---|---|
| `read` | 读文件 | 恒开 | — | 是 |
| `write` | 创建或覆盖文件 | 恒开 | — | 是 |
| `edit` | 精准替换单处或原子应用多块编辑 | 恒开 | — | 是 |
| `grep` | 正则搜索文件内容，分组分页、有 token 上限 | 恒开 | — | 是 |
| `glob` | 按模式发现文件路径，支持分页 | 恒开 | — | 是 |
| `bash` | 执行 shell 命令与外部程序 | 恒开 | — | 是 |
| `web_search` | 搜索公网，返回标题/URL/摘要 | **开** | `tools.web.enabled` | 是 |
| `web_fetch` | 抓取 URL 并提取正文 | **开** | `tools.web.enabled` | 是 |
| `send_media` | 把本地文件作为附件发进当前会话或指定已知群 | 随渠道 | 开启 Web 工作台（`channels.web`）或钉钉渠道时自动注册（启用钉钉后单聊/群聊/Web/任务均可跨群发送） | 否 |
| `send_group_message` | 向已知群主动发言，可选真实 `@` 群成员 | 随前端 | 进程是否启用支持群发的传输（启用钉钉后，私聊/群聊/TUI/事件/长程任务均可用） | 否 |
| `job` | 查看/等待/取消 `bash async` 后台作业 | 恒开 | — | 否 |
| `session_search` | 检索本工位所有频道的冷存储历史对话与归档任务 | 恒开 | — | 否 |
| `memory_save` / `memory_search` / `memory_forget` | 保存或遗忘长期记忆，按需检索记忆、工作日记与共享背景 | 恒开 | — | 否 |
| `skill` | 只读列出/加载工作区与 `~/.agents/skills/` 的可复用流程，有效工作区同名版本优先 | 恒开 | — | 否 |
| `event_manage` | 列出/查看/创建/更新/删除定时事件、入站 `trigger` 触发器与 preAction 传感器 | 恒开 | — | 否 |
| `task_list` | 列出本工位的活跃任务，含状态、等待条件、正在执行的步骤和在途委派（聊天） | 开 | `tools.tasks.enabled` | 否 |
| `task_create` | 创建你负责的一次性项目（支持 `standard`/`optimize`/`compete`/`evolve` 四模式，含目标、DoD、工作项、预算） | 开 | `tools.tasks.enabled` | 否 |
| `task_message` | 把用户的话转给任务：执行中的步骤直接收到，否则排给下一步（聊天） | 开 | `tools.tasks.enabled` | 否 |
| `task_pause` / `task_resume` | 暂停任务（中止当前步骤，在途委派继续）/ 恢复并可追加预算（聊天） | 开 | `tools.tasks.enabled` | 否 |
| `task_close` | 完成（DoD 全勾选且没有在途委派/作业）或取消任务；聊天里取消会连带取消在途工作，任务会话里登记后在本步结束时关闭 | 开 | `tools.tasks.enabled` | 否 |
| `task_log` | 读任务记录（步骤、派发与结算、卡顿、用户消息、汇报、暂停与收尾） | 开 | `tools.tasks.enabled` | 否 |
| `task_report` / `task_ask` / `task_wait` | 任务会话专用：立刻向用户汇报（每步至多 3 条）/ 向用户提问并等回答 / 约定一个时刻再继续；后两者结束本步 | 开 | `tools.tasks.enabled`，且只在任务会话里注册 | 否 |
| `task_trial` | 指标优化任务专用：校验不可变边界、运行硬评测并原子保留（commit）或回滚（reset/clean），记录 `experiments.jsonl` | 开 | `tools.tasks.enabled`，且仅在 `mode: "optimize"` 任务会话里注册 | 否 |
| `subagent` | 把工作委派给已配置的角色 | 恒开 | — | 否（不可嵌套） |
| `subagent_inline` | 没有合适角色时定义一次性内联执行者 | 恒开 | — | 否（不可嵌套） |
| `subagent_list` / `subagent_run` | 查看委派 run；对单个 run show/cancel/follow_up | 恒开 | — | 否 |
| `mcp_discover` / `mcp_call` | 按需发现外部 MCP 服务工具及参数定义，并调用对应外部工具 | 按需 | `tools.mcp` 配置至少一个启用服务时注册 | 否 |

**“子代理可用”那一列不是权限疏漏，而是所有权设计**：任务台账、记忆、调度、委派控制和对用户的出站投递都归主智能体所有。每次委派都有独立 run 记录和产物，但被委派的执行者不能再调用 `subagent`/`subagent_inline`、`task_*` 或 `subagent_list`/`subagent_run` 把责任继续向下转移。外部 CLI 自己是否会创建下级智能体不受 Pipiclaw 控制，详见 [sub-agents.md](./sub-agents.md)。

## 文件与命令类

`read` / `write` / `edit` / `grep` / `bash` 是 Pipiclaw 主智能体和内置子智能体的基础能力，**全部经过 [security.md](./security.md) 描述的守卫**：路径经 path guard，命令经 command guard，被拦截的动作写入审计日志。放宽或收紧范围在 `config.jsonc` 的 `security` 段，不在 `tools` 段。

外部智能体是独立宿主机进程，不使用这套工具实现，也不经过这些守卫。它的真实边界来自角色 `command` 中目标 CLI 的 sandbox 参数、运行账号和宿主环境。

同一会话的 `read`、`write`、`edit` 共享文件观察记录。覆盖尚未读取的已有非空文件，或改写上次观察后被外部修改的文件时，成功结果会附上提示。会话重新加载工具后会重新记录。

`edit` 优先匹配原始字节，并支持用 LF 锚点编辑 CRLF 文件。多个匹配时返回行号。传 `edits` 可一次应用同一文件中的多个替换，每块都在修改前的内容中定位。任一块找不到匹配或区间重叠时，整次批量编辑取消。超过 8 MiB 的文件可分次使用单块编辑。

`grep` 优先使用宿主上的 ripgrep（`rg`），按工作树的忽略规则搜索并包含隐藏文件。未安装时使用 `grep -I`。两者都按读策略过滤结果并跳过二进制文件。可用 `literal: true` 搜索字面量，`mode: "files"` 返回路径，`mode: "count"` 返回每个文件的匹配行数。可选 `glob` 匹配文件名，支持 `*`、`?`、`[abc]` 和 `{a,b}`。

`glob` 排除常见的版本管理和构建目录。命中不超过 2,000 个文件时按修改时间从新到旧排序。每页最多 100 条，用返回的 `skip` 继续。模式支持 `*`、`?`、跨路径段的 `**` 和可嵌套的 `{a,b}`。模式长度上限 512 字符，花括号展开上限 64 种组合。

`bash` 使用宿主的 Bash，缺少 Bash 时使用 POSIX `/bin/sh`。前台命令默认超时 **120 秒**（在工位作业名额未满时超时自动无损晋升为后台作业继续运行；槽满时回退为前台超时并提示），单个前台或后台作业最多内联末尾 30 KiB 或 1,000 行，以先达到的上限为准。长输出保留完整文件路径，可用 `grep` 定位错误，或用 `read` 分页。主会话的前台大输出保存为工位 `logs/pipiclaw-bash-*.log` 并按前台保留策略清理，不会误删活跃或可恢复的 `pipiclaw-job-*.log`。

持久聊天和任务会话可用 `bash async: true` 运行耗时命令（默认超时 **3600 秒**，上限 `86400` 秒）。一次性 Web API 请求和内置子代理使用前台命令。

## 后台作业（`job`）

`bash` 传 `async: true` 立即返回 job id，命令在后台继续跑；`job` 负责之后的 `list` / `output` / `cancel`。

每工位合计最多 **10 个**并发槽（由后台异步作业与可晋升前台进程在首次异步前统一预留共享）。`job op=output` 默认非阻塞读取增量输出，传 `wait: true` 可短等任一目标作业结束（默认 **30 秒**，上限 **300 秒**；期间收到用户新消息会自动提前退出等待而不取消作业）。**输出游标与完成唤醒采用单一发起方归属**：非发起频道调用 `output` 仅只读查看当前增量，不推进发起方游标也不撤回发起方唤醒；只有发起方消费完整终态输出、结果进入会话历史且本回合正常结束后，才确认推进游标并撤回重复完成唤醒。

作业记录持久化在 `${PIPICLAW_HOME:-~/.pipiclaw}/state/jobs/<name>/`，热路径直接监听子进程退出事件，重启后自动冷接管跟踪并立即回收上一进程遗留的过期投递租约（无需等待 15 分钟）；已结束的记录与输出保留 7 天，重要产物应另存为项目文件。聊天作业默认通知发起频道（须仍绑定原工位），任务作业直接写入任务记录，在完整工具批次后送入执行中的步骤。终端内嵌运行时退出后停止跟踪，detached 作业可能继续，下次运行时启动再恢复。

## 网页工具（`web_search` / `web_fetch`）

默认开启（可在 `config.jsonc` 中设 `tools.web.enabled: false` 关闭，关闭后同步隐藏内置 `web-scout` 角色）。省略 `tools.web.search.provider` 时，自动按 `PARALLEL_API_KEY` > `EXA_API_KEY` > `TAVILY_API_KEY` > `JINA_API_KEY` > `bing` 升级搜索源并附带免 Key 备源（有 API Key 时默认 `[bing, duckduckgo]`，纯免 Key 时默认 `[duckduckgo]`；也支持自建 SearXNG 及 `fallback` 有序回退数组，最多 3 项）。代理按 `tools.web.proxy`（支持 `"direct"` 强制直连）> `PIPICLAW_PROXY`（遵循 `PIPICLAW_NO_PROXY` / `NO_PROXY`）> `HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY` > 直连解析。搜索结果标明实际供应商、原文链接（自动剥离常见追踪参数）、摘录和可用的发布日期。所有搜索源均支持传入最多两组额外关键词（`queries`）并行去重合并；使用 Parallel 时可额外给出搜索目标（`objective`）。Parallel、Exa 和 Tavily 支持指定或排除域名，以及按起始发布日期筛选。内置短时查询缓存、失败冷却熔断与客户端温和限流；验证页、限流和暂时不可用等故障可按回退链切换重试。真实空结果直接返回。[配置字段](./configuration-reference.md#23-tools联网后台任务与-mcp-开关)

抓取有字符数（默认窗口 20,000 字符）、响应体积、超时等上限。`web_fetch` 优先协商 `text/markdown`，HTML 自动剥离脚本/样式噪音并支持 GFM 表格与代码块语言标记；遇到 HTTP 200 的人机验证页或空壳 SPA 不会缓存，并在开启 `tools.web.fetch.enableJinaFallback` 时优先复用已配置的搜索提取接口（Tavily / Exa / Parallel），最终回落 Jina Reader。`web_fetch` 原生支持纯 JS 解析 **PDF 文本层**（上限 15 MiB、200 页、15 秒，与网页共用 `web-cache` 分页，因此无 shell 的 `web-scout` 也能阅读 PDF）；压缩包、音视频等其他二进制下载会被拒绝并提示先下载再 `read`。缓存键对 URL 归一化（忽略 `#fragment`、小写 host、去默认端口），`offset` 在同一快照内分页续读（快照过期后 `offset>0` 会要求从 0 重取而不是跨版本拼接），`refresh: true` 绕过缓存重抓；返回文本会分别标注"本页没显示完"和"源站没取全"，并给出重定向后的最终 URL。

出站网络同样受 `config.jsonc` 中 `security.networkGuard` 约束。`networkGuard.enabled` 默认值为 `false`；云主机或多服务环境建议将其设为 `true`，并用 `allowedHosts`/`allowedCidrs` 精确放行可信内网地址（经代理发出请求时会自动跳过本机 DNS 解析以兼容代理 fake-IP，同时继续拦截 `localhost`、云元数据与字面私网 IP）。

## 附件交付（`send_media`）

把 workspace 内的本地文件作为**原生附件**发进当前会话（或通过可选 `channelId` 发往任意已知钉钉群）：`.jpg .jpeg .png .gif .webp .bmp` 内联为图片（Web 工作台支持点击 Lightbox 放大），其余作为可下载文件（`.md` 文档在 Web 工作台还支持右侧预览与新标签打开原文件）。典型用途是把生成好的报表、截图、图表、导出文件真正交到用户或项目群手里，而不是只贴一个主机路径。

两个安全性质值得知道：

- **目标受限**：默认发往当前会话；跨频道发送仅允许指向本地已登记的已知群（`channelId` 须在已知群列表中，不能指向任意未知频道或第三方单聊）。
- 路径经与 `read` **相同**的 path guard，越界文件在读取前就被拒绝并记入审计日志。

只要启用了 **Web 工作台（`channels.web.enabled: true`）** 或启用了 **钉钉渠道** 就会自动注册：在 Web 工作台会话中附件持久化到 `state/webapi/media/` 供同源安全渲染/下载，同时启用钉钉时也可从 Web 会话、钉钉私聊或长程任务中直接向指定已知钉钉群跨群投递。没有独立开关。

## 群内主动发言与 `@` 成员（`send_group_message`）

向任意已知钉钉群发送消息，并按需触发真实的 `@` 提醒（传入成员 `userId` / `staffId` 与可选展示名，不提供 `@所有人`）。只要运行时启用了支持群发的传输（当前为钉钉），**钉钉私聊、钉钉群聊、连上常驻服务的终端 TUI、定时事件与长程任务（TaskLane）**均可统一使用，无需额外配置开关；未启用钉钉（如无 daemon 的内嵌 TUI）、子代理与无状态一次性 Web API 请求不会注册该工具。

钉钉侧按三层自动路由发送：
- **不 `@` 人**：直接走 `groupMessages/send` 普通群消息（无过期限制）；
- **需要 `@` 人**：优先复用该群最近入站保存的有效 `sessionWebhook`（原生 `at.atUserIds`）→ 过期或失败时自动切换独立一次性 AI 卡片投放（`imGroupOpenDeliverModel.atUserIds`，不干扰当前回合进度卡）→ 两者都失败时降级发普通群消息并在工具回执中如实说明未能触发真实 `@` 提醒。

跨群发出的消息会同步归档到目标群的 `log.jsonl`（若目标群已绑定工位）。新群只需先在群里 `@` 机器人发任意一句话，即可自动登记进 `workspace/CHANNELS.md` 与 `state/dingtalk/conversations.json`。

## 记忆与知识类

| 工具 | 写到哪 | 什么时候用 |
|---|---|---|
| `memory_save` / `memory_forget` | 工位的 `memory/<name>.md`，并重建 `MEMORY.md` 索引 | 用户说"记住/以后默认/别再这样/忘掉"时立即写 |
| `skill` (只读) + `write`/`edit` | `workspace/skills/`，也可加载 `~/.agents/skills/` | 某个流程跨任务可复用时沉淀 |
| `session_search` | 检索本工位全部会话 JSONL、轮转日志和归档任务 | 用户引用较早的对话、而工作记忆里没有时 |

`session_search` 每次查询前将索引追平到来源文件的最后一个完整行，再围绕匹配最密集的位置截取片段。可以一次给出中英文名称、别称和标识符。超过 200,000 字符的普通消息会截断并在响应中提示。长工具输出保留开头和结尾。无命中不足以证明历史里从未出现过这条信息。

`memory_save` 的回执如实反映落盘结果（成功/疑似凭据/此前被明确遗忘/未知），用户显式重新保存一条被 `memory_forget` 过的事实会放行并撤销 tombstone。

分层原理和"什么该记、什么不该记"见 [memory.md](./memory.md)。

## 调度与长程类

`event_manage` 管定时事件（提醒、cron 节奏、preAction 传感器），`definition` 是**类型化对象**（不是转义 JSON 字符串），投递频道由 runtime 绑定为当前频道；list 覆盖整个工位，同工位的任何频道都能修改和删除其中的事件，修改保留原投递频道；`action: "show"` 读回完整定义以便安全更新。长程任务有两套工具面：聊天里 `task_create`（支持 `mode: standard | optimize | compete | evolve`）/`task_list`/`task_log`/`task_close`/`task_message`/`task_pause`/`task_resume` 创建、查看与管理；任务会话里 `task_log`/`task_close`/`task_report`/`task_ask`/`task_wait`（以及 `optimize` 模式专用的 `task_trial`）——回合结束就是一步结束，`task_ask`/`task_wait`/`task_close` 成功后直接结束本轮，不再多一次模型请求。模型的任何工具参数都不能写任务的状态；`task_log` 会在活动记录缺失时回退到归档副本。两者的心智模型、文件格式和 `/events`、`/tasks` 控制面见 [events-and-tasks.md](./events-and-tasks.md)。

`tools.tasks.enabled: false` 是整套自主长程能力的总开关：它同时关掉全部 task_* 工具、任务车道开新步骤、任务模板事件创建新实例和每回合的任务摘要注入。

## 智能体委派（`subagent` / `subagent_inline` / `subagent_list` / `subagent_run`）

`subagent` 把一项聚焦工作交给**已配置**的角色，必填 `agent`、`task`，可选 `workingDirectory`、`worktree`（Git 仓库写委派自动建 `.git/pipiclaw-worktrees/<runId>` 隔离分支）、`purpose`、`item`。工具、模型、预算和上下文策略来自角色文件，调用侧不能覆盖。任务步骤的委派自动绑定当前任务，工具定义还提供可选的 `item` 字段，用于指定工作项。`subagent_inline` 用于没有合适角色时的一次性内置执行者，携带 `systemPrompt` 和所需的工具、模型、预算档等参数。

- **内置角色**使用 Pipiclaw 的模型和工具：聊天中单发共享 **2 秒**快速返回窗口（同批活跃并行 ≥2 个 0ms 立即转后台，顺序派发不误判为并行），超时转后台；支持 `fork: true` 继承近期对话事实（始终按目标角色系统提示与工具集独立隔离，不承诺跨角色 KV Cache 复用）与中途 `report_parent`（默认静默记入最新进展随完成附带，`urgent: true` 立即唤醒父会话）；任务步骤内确认启动后立即异步返回。
- **外部角色**启动 Claude Code、Codex CLI、Cursor CLI、Antigravity CLI、Pi CLI 或脚本，确认启动后立即返回 `runId`。聊天委派完成时通知发起频道，任务委派直接将结果送入任务。长期后台工作需要常驻 daemon；终端内嵌运行时只在终端打开期间跟踪与通知。

委派执行者默认看不到主对话（内置角色需显式传 `fork: true`），因此任务描述必须自带目标、范围、工作目录、约束、验收方法和交付格式。

`subagent_list` 给出本工位委派 run 的快照；`subagent_run` 对单个 run 执行 `show`（自诊断）/`cancel`（终止）/`follow_up`（内置子代理运行中步间纠偏或结束后冷恢复续聊；支持续接的已结束外部 run 开启新一轮）。用户侧不必经过模型，可直接使用 `/subagents` 命令。

完整角色格式、并发、产物、验收和安全边界见 [sub-agents.md](./sub-agents.md)。

## 外部 MCP 工具（`mcp_discover` / `mcp_call`）

在 `config.jsonc` 的 `tools.mcp.servers` 中配置至少一个启用服务（支持 `stdio` 本地子进程与 `http` Streamable HTTP）后，聊天会话与长程任务会话会自动注册 `mcp_discover` 与 `mcp_call` 两个固定工具，并在系统提示词中附上启用服务目录；**未配置任何启用服务时零工具、零提示词开销、零进程启动**。

- **按需发现、零缓存击穿**：无论挂载多少外部 MCP 工具（如 Playwright 浏览器、GitHub/Linear、内部数据库），发送给模型的工具声明始终固定为 `mcp_discover` + `mcp_call` 两个代理工具，保护 Prompt KV Cache 与工具 Schema 预算；模型先用 `mcp_discover` 浏览或查询单个工具的参数 Schema，再用 `mcp_call` 传参执行。
- **守护进程级懒连接池**：全实例共享单一连接池，按需首次调用时才启动/连接对应 MCP 服务，单台服务故障隔离不影响其他服务；`/reload` 仅增量重连配置变化的服务，守护进程关闭时自动终止全部 `stdio` 子进程树。
- **产物落盘与安全边界**：超长输出与图片结果自动落盘至 `<deskDir>/inbox/mcp/`（图片可直接配合 `send_media` 发送）；所有 MCP 返回内容均按不可信外部数据对待。外部 MCP 服务不经过 Pipiclaw 的内置文件/命令守卫（HTTP 传输在启用 `security.networkGuard` 时受 SSRF 校验），其真实权限边界与外部 Coding CLI 一致，由宿主机账号、启动命令与环境变量决定。默认不向内置子代理与无状态一次性 Web API 请求开放。用户可通过 Web 工作台 **「Skills & MCP」** 视图或 `/mcp`（只读、零网络请求）查看服务状态与已发现工具数。

## 相关文档

- 各开关的完整字段与示例：[configuration.md](./configuration.md)
- 守卫默认策略与放行方式：[security.md](./security.md)
- 记忆分层：[memory.md](./memory.md)
- 事件与任务：[events-and-tasks.md](./events-and-tasks.md)
- agent 侧的使用纪律（随包发布，非用户可编辑）：[runtime-playbooks.md](../dev-docs/runtime-playbooks.md)
