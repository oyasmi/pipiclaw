# 084 · Web Console 后台编排、多路审阅与工位资产中心

| 字段 | 内容 |
| --- | --- |
| 状态 | 草案（紧接 Spec 083 落地后启动实施） |
| 日期与基线 | `2026-12-25`，基线 `9de12b42`（`0.9.8-beta.3`） |
| 前置依赖 | [Spec 083 · Web Console 底座、双主渠道配置与核心交互工作台](../083-web-console-foundation-and-workbench/design.md)（`channels.web`、Cookie 鉴权、`/v1/console/events` SSE、`/raw/` Markdown Serve、三栏 `shadcn/ui` 工作台） |
| 范围 | 将 Pipiclaw 落盘在工位与状态目录中的所有后台执行真相（长程任务车道、`optimize` 实验账本、`compete` 多路候选、托管 Worktree Git Diff、子代理委派与后台作业、长期记忆与日记、事件与入站触发器、Skills 与 MCP）投影为高带宽、零模型消耗的可视化审阅与受控操作中心，并与 `pipiview` 建立零耦合 HTTP 协作契约 |

---

## 1. 背景与核心目标：击穿“审阅带宽墙”

Spec 083 完成了“双主渠道底座 + Codex 级核心聊天与工位工作台”，但 Pipiclaw 真正的差异化生产力不只在聊天框，而在其强大的**后台并发生成力**：

- **长程任务车道（TaskLane）**：支持 `standard` / `optimize` / `compete` / `evolve` 四种模式，维护任务契约、`Work Items`、append-only `loop-log`、预算计数与独立执行步骤；
- **异步委派与后台作业**：同一工位可同时运行多个内部/外部子代理（含托管 Git Worktree、`purpose=verify` 独立验证器）与后台 Shell 作业；
- **工位长期资产**：一事实一文件的长期记忆与忽略名单（Tombstone）、按日追加的工位日记、定时与入站 Webhook 触发器、两源 Skills 与常驻轻量 MCP 客户端。

当后台并发生成 3 个分支改动、跑完 15 轮 `optimize` 指标实验、同时悬停 2 个等待人类拍板的 `task_ask` 与 1 个卡顿的外部子代理时，**纯聊天文本流（无论是钉钉还是单栏聊天框）都会迅速退化为信息瓶颈**。人类不得不靠 `/tasks show`、`/subagents show`、本地切终端看 `git diff` 才能做 30 秒决策。

Spec 084 的目标非常聚焦：**以 0 额外模型调用、零破坏既有不变量的方式，把这整套后台编排与资产真相变成可一眼总览、一键审阅、安全拍板的控制塔**。

### 明确非目标

- **仍不做全局配置文件编辑器**（`config.jsonc` / `models.json` / `auth.json` / 模型 Provider 与 MCP 服务器编辑界面仍留待远期独立 Spec）；
- **不做在线代码编辑或自动合并推送**：Git Diff 审阅器坚持严格只读 + 复制宿主机 Git 命令（`git diff` / `git merge` / `git cherry-pick`），绝不在前端按钮中静默执行破坏性合并或 `git push`；
- **不把状态判断挪进前端**：任务状态（`queued` / `running` / `waiting` / `paused`）、卡顿判定、预算越线与 `VERDICT` 仍 100% 由后端磁盘与运行时真相派生，前端只做投影与受控指令下发；
- **不引入新的持久化数据库**：所有只读投影直接读取既有磁盘权威文件与内存管理器快照，零双写同步债。

---

## 2. 后端只读投影与受控操作 API（`/v1/console/*` 扩展）

所有端点沿用 Spec 083 的同源 Cookie / Bearer 鉴权、`Principal.allowedDesks` 隔离与 Cookie 写操作同源 CSRF 守卫；全部只读接口保证 **0 模型调用、零副作用**。

### 2.1 长程任务全景、控制与托管 Worktree Diff API

| 端点 | 方法 | 职责与边界 |
| --- | --- | --- |
| `/v1/console/desks/:desk/tasks` | `GET` | 列出工位任务（`?status=active\|archived\|all&mode=`）。活跃任务联合 `readActiveTasks` + `LaneControl.snapshot` 返回实时状态、等待事由（`waiting.kind`/`question`/`until`）、暂停原因（`paused.by`/`reason`）、冻结标记（`frozen`）、`mode`、预算/已消耗（`steps`/`usd`）、当前步工具活动、待结算 `pending` 计数、`Work Items` 进度、最新 `stall` 警告与 `optimize` 摘要；归档任务分页返回（默认每页 30 条） |
| `/v1/console/desks/:desk/tasks/:id` | `GET` | 返回单任务完整投影：Frontmatter、契约正文 Markdown（含 `Work Items` 结构化列表与 `dodRefs`）、`live` 快照、关联的绑定 Runs/Jobs 摘要、`optimize` 完整实验账本（`readOptimizeLedger`）、发现的托管 Worktrees 清单（来自 `fields.optimization` 与 `loop-log` 的 `settle.worktree`），以及该任务契约文件的 `/raw/desk/tasks/...` 链接 |
| `/v1/console/desks/:desk/tasks/:id/log` | `GET` | 分页读取 `tasks/<id>.jsonl`（经 `readTaskLog` 自动合并 `.2`/`.1`/当前轮转文件），支持 `?beforeSeq=&limit=100&kinds=`，返回结构化事件流（`step`/`step_end`/`dispatch`/`settle`/`stall`/`ask`/`report`/`message`/`pause`/`resume`/`close`）及 `VERDICT` 标记 |
| `/v1/console/desks/:desk/tasks/:id/diff` | `GET` | **只读托管 Worktree Git Diff 投影**。支持查询参数：`?source=optimize\|run:<runId>&rev=<sha>&file=<path>&context=3`。不传 `file` 时返回变更文件清单（路径、状态 `A/M/D/R/?`、增删行数、是否二进制/超限、baseHead/headSha/branch/dirty 状态与可复制宿主机 Git 命令）；传 `file` 时返回单文件 Unified Diff Hunks 与原始/变更文本片段（支持前端 Side-by-Side 切换） |
| `/v1/console/desks/:desk/tasks/:id/message` | `POST` | 向任务留言或直接回复 `task_ask`：`{ text, channelId? }`，直接调用 `LaneControl.message`（先落盘 `loop-log` 再尽力注入运行中步骤或唤醒等待任务），返回 `TaskMessageOutcome`（`injected` / `woke` / `queued_for_next_step` / `held_paused` / `held_frozen`） |
| `/v1/console/desks/:desk/tasks/:id/pause` | `POST` | 暂停任务 `{ reason? }` → `LaneControl.pause`（中止当前步骤，飞行中委派与作业继续保留） |
| `/v1/console/desks/:desk/tasks/:id/resume` | `POST` | 恢复任务并可选追加预算 `{ addSteps?, addUsd? }` → `LaneControl.resume`（`addSteps` / `addUsd` 必须为有限正数，后端做严格边界校验） |
| `/v1/console/desks/:desk/tasks/:id/adopt` | `POST` | 将任务汇报频道接管到指定 Web 会话 `{ conversationId }` → 校验该会话归属当前 `Principal` 且已绑定到 `:desk`，调用 `LaneControl.adopt` 并自动排空 `tasks/.delivery/` 中积压的待投递汇报 |
| `/v1/console/desks/:desk/tasks/:id/cancel` | `POST` | 取消任务 `{ note? }` → `LaneControl.cancel`（二次确认后调用，取消绑定飞行工作并归档，返回保留的未合并 Worktree 路径列表供人工处置） |

#### 托管 Worktree Git Diff 安全与性能护栏（`src/webapi/console/worktree-diff.ts`）

参照 `dsh` `ui-deliverables` 与 Pipiclaw 并发纪律，Diff 计算器必须硬性落实以下规则：

1. **绝不持有 `withTaskMutation` 锁**：先读取任务快照拿到 `{ repoRoot, worktreePath, baseHead, headSha, cleaned }`，锁外执行只读 `git` 命令；
2. **零 Shell 拼接**：全程通过 `execFile("git", [...], { cwd, timeout: 8_000, maxBuffer })` 并附加 `--no-optional-locks`（防止阻塞或竞争仓库 `.git/index.lock`）与 `--` 分隔路径参数；对 `rev` 严格校验 `/^[0-9a-f]{7,40}$/`，对 `file` 校验相对路径且禁止 `..` 与空字节；
3. **支持三类目标源**：
   - `source=optimize` 且未指定 `rev`：对比 `baseHead` 到当前 `worktreePath` 工作区（含未提交改动 + `git ls-files --others --exclude-standard` 未跟踪文件）；若 worktree 已清理但 `branch` 或 `incumbent.sha` 仍在 `repoRoot`，自动降级为 `git diff baseHead..incumbent.sha`（只读历史提交对比）；
   - `source=optimize&rev=<sha>`：校验 `<sha>` 确实出现在该任务的 `experiments.jsonl` 账本中，返回 `git show --format= <sha>` 单轮增量 Diff（或与 `baseHead` 的累计 Diff），让人类点击实验曲线上的任意点即可直看那一轮改了什么；
   - `source=run:<runId>`：解析该任务的托管写委派 `worktree`（`baseHead..headSha` + 仍存在且未清理的 worktree 脏改动）；
4. **体积与二进制硬上限**：
   - 文件列表最多返回 500 个文件（超出返回 `truncated: true` 与剩余计数）；
   - 单次文件 Diff 上限 **5,000 行 / 1 MiB**；二进制文件（`git diff --numstat` 返回 `-`）或超限文件只返回元信息与大小提示，不灌入浏览器内存；
   - 未跟踪文件在返回内容前同样经过 `validateReadPath` 与文本/二进制检测，防止意外把大型构建产物或敏感密钥展示出来。

### 2.2 子代理委派（SubAgents）与后台作业（Jobs）监控 API

| 端点 | 方法 | 职责与边界 |
| --- | --- | --- |
| `/v1/console/desks/:desk/runs` | `GET` | 列出工位所有委派运行记录（`SubAgentRunManager.list()`，支持 `?status=&taskId=&limit=`），每项附实时 `stalled`（`isExternalStalled`）、`cpuActive`（`isExternalCpuActive`）、耗时、`purpose`、`verificationVerdict`、`worktree` 摘要与是否支持运行中插话（`canSteer: runtime === "internal" && status === "running"`） |
| `/v1/console/desks/:desk/runs/:runId` | `GET` | 单条 Run 完整详情（含 `executionSummary`、`workspaceSummary`、`invocationWarnings`、`artifactDir` 下可用产物文件清单如 `output.md`/`stderr.log`，以及对应的 `/raw/desk/...` 只读链接） |
| `/v1/console/desks/:desk/runs/:runId/output` | `GET` | 只读分页/尾部读取该 Run 的 `output.md` 或 `stderr.log`（`?stream=output\|stderr&offset=&maxBytes=65536`），支持大日志向前/向后增量拉取，**零副作用** |
| `/v1/console/desks/:desk/runs/:runId/steer` | `POST` | 对**运行中的内部子代理**发送实时引导 `{ text }`（调用 `SubAgentRunManager.trySubmitInternalSteer`，不触发主对话模型；若非运行中或外部 CLI 返回 409 并建议改在主对话发起跟进） |
| `/v1/console/desks/:desk/runs/:runId/cancel` | `POST` | 直接取消运行中的委派（内部 worker 中止 / 外部进程组安全强杀，0 模型调用） |
| `/v1/console/desks/:desk/jobs` | `GET` | 列出工位后台作业（`DeskJobManager.list()`，支持 `?status=&taskId=`） |
| `/v1/console/desks/:desk/jobs/:jobId/output` | `GET` | **严格只读**读取 `spillFile` 指定字节窗口或尾部（`?offset=&maxBytes=65536`，底层走只读切片 / `readSpillTail`）。**核心不变量：绝不调用 `prepareOutputPickup`、绝不推进 `modelCursor`、绝不撤回或吞掉给发起会话/任务的完成唤醒！** |
| `/v1/console/desks/:desk/jobs/:jobId/cancel` | `POST` | 直接取消运行中的后台作业（`DeskJobManager.cancel([jobId])`，0 模型调用） |

> **为什么不在后台详情页直接暴露冷启动 `follow_up` 接口？**
> 已终结子代理的冷启动 `follow_up` 需要重新装配角色工具、检查工作区写租约并消耗模型/外部 CLI 额度，属于主代理编排职责。Web Console 对已终结/失败的 Run 与 Job 提供 **「带入对话继续跟进」** 一键动作（将带 `runId`/`jobId` 与摘要的提示模板预填入当前工位聊天 Composer，经主对话自然调度），既 1 秒直达又绝不绕开租约与主会话上下文。

### 2.3 工位资产中心 API（Memory / Journal / Events & Triggers / Skills / MCP）

| 资产域 | 端点 | 职责与不变量 |
| --- | --- | --- |
| **长期记忆** | `GET /v1/console/desks/:desk/memory` | 列表 + 健康概览（按 `user`/`feedback`/`project`/`reference` 分类计数、观察期 `expires` 条目、久未印证 `>90d`、`malformed`、上次后台整理时间与索引预算占比，支持 `?type=&q=`） |
| | `GET /v1/console/desks/:desk/memory/:name` | 单条记忆详情（含 frontmatter 全字段、正文与 `/raw/desk/memory/<name>.md` 链接） |
| | `DELETE /v1/console/desks/:desk/memory/:name` | 遗忘该条记忆：复用 `DeskMemoryQueue` 串行执行 `applyMemoryOps(delete)` + 写入 `.tombstones.jsonl` 忽略名单 + `review-log`（与 `/memory forget` 100% 同源语义，防止后台整理重新写回） |
| **工位日记** | `GET /v1/console/desks/:desk/journal` | 返回可用日记日期列表（`listJournalDates` 倒序）及最近日期内容预览 |
| | `GET /v1/console/desks/:desk/journal/:date` | 校验 `YYYY-MM-DD`，返回该日日记内容与 `/raw/desk/journal/<date>.md` 直链 |
| **事件与触发器** | `GET /v1/console/desks/:desk/events` | 列出工位 `events/` 下所有 `one-shot`、`periodic`、`trigger` 定义（含下次触发时间、绑定目标频道、是否 `task` 模板；对 `trigger` 类型额外计算展示用只读 Webhook 端点路径 `/v1/triggers/:desk/:name`、鉴权模式 `webapi`/`hmac-sha256`、`secretEnv` 变量名（**绝不回传环境变量值**）、`dedupe`/`cooldown` 配置，以及脱敏后的 `curl` 调试片段） |
| | `GET /v1/console/desks/:desk/events/history` | 分页返回工位事件执行历史（`?name=&limit=100`，复用 `src/events/history.ts`，覆盖 `triggered`/`deduped`/`cooldown`/`pre_action_*`/`error`） |
| | `DELETE /v1/console/desks/:desk/events/:name` | 路径受限于该工位 `events/`（复用 `src/events/commands.ts` 同等防穿越校验），删除事件文件并通知 `EventWatcher` |
| **Skills** | `GET /v1/console/skills` | 返回当前加载的全部 Skills 列表（名称、描述、来源 `workspace` vs `user` `~/.agents/skills/`、文件路径与碰撞覆盖标记、加载诊断警告 `SkillDiagnostic[]`，以及允许读路径的 `SKILL.md` 预览链接） |
| **MCP** | `GET /v1/console/mcp` | 直接调用 `McpManagerPort.getServerStatuses()`（**零网络建连、零副作用**，与 `/mcp` 100% 同源）：返回每台 MCP Server 的名称、传输方式（`stdio`/`http`）、开关状态、实时状态灯（`idle`/`connecting`/`connected`/`disconnected`/`failed`/`closed`）、已缓存工具数、缺失环境变量列表、脱敏后目标地址与最近错误；提供 `POST /v1/console/mcp/reload` 触发轻量重载 |

### 2.4 全局实时事件流扩展（复用 Spec 083 的 `GET /v1/console/events`）

不新增第二条 SSE 连接，直接在 Spec 083 建立的 `GET /v1/console/events` 上按 Principal 的 `allowedDesks` 过滤并增量广播以下轻量事件（内部对高频更新做 **250ms 合并防抖**，只发摘要/ID，前端按需增量刷新，永不推送整份大日志或 Diff 载荷）：

- `task.updated`：`{ desk, taskId, state, waitingKind?, paused?, archived?, reason }`
- `run.updated`：`{ desk, runId, taskId?, status, stalled?, progressStep? }`
- `job.updated`：`{ desk, jobId, taskId?, status }`
- `assets.updated`：`{ desk, kind: "memory" | "journal" | "events" | "skills" | "mcp" }`

断线重连后，客户端自动对当前可见视图做一次轻量 baseline 刷新，确保状态零漂移。

### 2.5 L11 `WebConsoleReviewPort` 与热点文件保护

为避免膨胀 Spec 083 的 `src/webapi/console/port.ts` 与 `src/runtime/console-port.ts`，以及**严禁撑爆已逼近 900 行红线的 `src/jobs/manager.ts`（896 行）、`src/subagents/runs.ts`（866 行）与 `src/runtime/bootstrap.ts`（~872 行）**：

- 在 L11 新增独立窄接口 `src/webapi/console/review-port.ts`（`WebConsoleReviewPort`），按域分文件挂载路由（`routes-tasks.ts`、`routes-runs-jobs.ts`、`routes-assets.ts`）；
- 在 L12 新增独立实现 `src/runtime/console-review-port.ts`，直接组合现有只读/控制接口（`LaneControl`、`SubAgentRunManager.list/get/cancel/trySubmitInternalSteer`、`DeskJobManager.list/readOutput/cancel`、`listMemoryEntries`/`applyMemoryOps`、`listJournalDates`/`readJournalDay`、`EventWatcher`、`McpManagerPort.getServerStatuses`），**几乎不向 `jobs/manager.ts` 与 `subagents/runs.ts` 增加代码**（仅需极小事件钩子通知 `consoleEventsHub` 时通过既有 `RunNotifier`/`TaskLane` 回调完成）。

---

## 3. 前端多视图工作台与高带宽审阅界面（`web/`，shadcn/ui）

### 3.1 导航骨架：从“对话工作台”无缝升级为“全功能控制塔”

完全复用 Spec 083 的三栏自适应 `ThreeColumnFrame`，在左侧栏顶部（Desk 选择器下方）激活预留的紧凑视图切换导航：

| 导航项 | 图标与角标 | 主舞台内容 |
| --- | --- | --- |
| **对话** | 活跃/未读点 | Spec 083 核心会话线程与聊天流（切到其他视图后，活跃 WS 连接与当前会话草稿仍保持不断开） |
| **任务** | 醒目徽标：优先以琥珀色数字提示 **等待决策 / 卡顿任务数**，否则灰显活跃任务数 | 长程任务全景看板 + 30 秒决策区 + 任务深度工作台 |
| **委派与作业** | 运行中脉冲数 + 卡顿警告标 | 当前工位实时/历史 SubAgents 与 Background Jobs 监控台 |
| **记忆与日记** | 观察期/异常微标 | 长期记忆浏览检索与遗忘 + 按日日记阅读器 |
| **事件与触发器** | 事件数 | 定时任务与入站 Trigger 面板、Webhook 调试片段与触发历史 |
| **Skills & MCP** | MCP 异常红点 | Skills 来源与诊断列表 + MCP 服务器实时状态灯与热重载 |

同时，在对话流与任务流中保持**跨视图上下文直达**：在聊天里提到某个 `taskId`、`run_xxxxxx` 或 `.md` 路径，点击直接在右侧多标签面板（Right Inspector）中打开对应检视器，无需丢掉当前对话滚动位置。

### 3.2 任务全景与“30 秒决策区”

进入「任务」视图时，严格按**人类注意力稀缺优先级**分组排序，而不是按创建时间平铺：

1. **⚠️ 需要你拍板 / 异常暂停（最高优先级，置顶高亮卡片）**：
   - `waiting.kind === "user"`（`task_ask`）：直接展示任务标题、待回答问题原文、已消耗步数/花费与当前 Work Item；内嵌 **快速回复框 + 发送按钮**，一键回答即唤醒任务；
   - `paused`（预算耗尽 `steps`/`usd`、连续空转/超时/报错、`optimize` 平台期耗尽）：展示清晰中文停机原因，一键弹出 **「追加预算并恢复」** 快捷胶囊（如 `+10 步` / `+$2` 或自定义数值）；
   - `frozen`（原汇报频道已解绑或丢失）：提供醒目 **「接管到当前 Web 会话」** 按钮（调用 `/adopt` 并即时排空积压汇报）；
   - 存在 `stall` 记录且关联 Run 仍在运行：标红提示静默时长，一键跳转该 Run 日志或取消。
2. **⏳ 进行中 / 等待委派 / 等待定时**：显示当前正在执行的步骤、实时工具摘要（如 `执行 bash: npm run test`）、已运行耗时与挂起中的 Runs/Jobs 徽标。
3. **✅ 已归档（可折叠/分页切换）**：区分 `completed` 与 `cancelled`，支持按关键词与模式筛选，保留完整实验曲线、loop-log 与历史 Diff 回溯。

#### 任务详情工作台（中栏 + 右栏协同）

点选任意任务后，顶部为紧凑状态头（状态标签、模式标签 `标准任务`/`指标优化`/`多路择优`/`持续演进`、预算进度条、暂停/恢复/接管/取消操作按钮），主体采用清晰的分页签布局（`shadcn/ui Tabs`）：

- **总览与契约**：展示结构化 `Work Items` 进度清单（`[x]` 完成、`[ ]` 待办、`[!]` 阻塞、`[~]` 放弃，关联 `dodRefs` 与挂接的 `runId` 胶囊）+ 完整任务契约正文 + 底部留言输入框（随时给任务发消息引导）+「在 PipiView / 新标签打开契约 `.md`」按钮；
- **执行时间线（Loop Log）**：按步骤折叠展示每步的 `reason`、`tools`、花费、`note`、`dispatch`/`settle` 绑定卡片；`purpose=verify` 结算醒目渲染 **`VERDICT: PASS`（绿）/ `FAIL`（红）/ `MISSING`（琥珀）** 徽标；点击任意 `runId` 在右侧面板展开该 Run 完整输出；
- **代码变更（Git Diff）**：当任务存在托管 Worktree（`optimize` 或任何 `worktree: true` 写委派）时自动高亮显示变更文件数徽标；
- **实验曲线（仅 `mode: "optimize"`）**：专属指标优化可视化面板；
- **候选对比（`mode: "compete"` 或存在多路托管 Worktree 时）**：多路并行产出横向比较面板。

### 3.3 托管 Worktree Git Diff 审阅器（借鉴 `dsh` `ui-deliverables` 交互密度）

- **左-右双区结构**：
  - 左侧变更文件树（可折叠，带 `A`/`M`/`D`/`R`/`?` 彩色圆标、`+N / -M` 行数统计、搜索过滤与 Worktree 来源切换下拉——支持在 `optimize` 工作树、单轮试验提交或各个 `run_xxxxxx` Worktree 之间无缝切换）；
  - 右侧代码差异视口：支持 **Unified（统一视图）** 与 **Side-by-Side（双栏对照，同步滚动）** 一键切换、自动换行开关、语法高亮、Hunk 折叠与行号锚定；
  - 对二进制文件、已删除大文件或超过 5,000 行上限的文件给出友好占位与「下载/复制宿主机命令查看」提示，绝不卡死页面；
- **审阅闭环条（底部/顶部工具栏）**：展示 Worktree 路径、分支名、`baseHead..headSha` 与脏工作区提示，提供一键复制的宿主机操作命令（例如 `git -C <repoRoot> diff <baseHead>..<branch>`、`git -C <repoRoot> merge --no-ff <branch>`），将最终落库决定权 100% 交还人类，安全可控。

### 3.4 `optimize` 指标优化实验曲线与 `compete` 多路择优面板

1. **`optimize` 实验面板**：
   - **顶部 KPI 条**：基线分（`baselineScore`）、当前最优分（`incumbent.score` + 较基线变化百分比）、目标线（`targetScore`，若设）、试验统计（`kept` / `reverted` / `eval_error`）、平台期与转向计数（`plateau / maxPlateau`、`pivots / maxPivots`、`pivotPending` 标识）；
   - **轻量纯 SVG 交互折线图（零重型图表包依赖）**：横轴为试验轮次 `R0..Rn`，纵轴为 `score`（自动适配 `min`/`max` 优化方向），绘制虚线目标线、单调递增/递减的 Incumbent 阶梯包络线，点位按语义着色——实心绿点 `kept`、空心灰点 `reverted`、红叉 `eval_error`、菱形标 `pivotTriggered`；悬浮显示假设（`hypothesis`）、分数与 `deltaFromIncumbent`；**点击任意 `kept` 点直接联动打开该轮 `sha` 的 Git Diff**；
   - **试验明细表**：展示每轮假设、改动摘要、关键 `metrics` 键值对、评测反馈与耗时，方便人类一眼识别优化是否走向死胡同并决定介入或停止。
2. **`compete` 多路择优对比视图**：
   - 自动聚合该任务下所有并行 `dispatch`/`settle` 候选 Run（按 `item` 或角色分组），以 2–3 列并排卡片呈现每个候选的：模型/角色、耗时与费用、修改文件数、验证器 `VERDICT` 徽标、结果尾部摘要；
   - 支持一键在右侧面板切换预览任意候选的 `output.md`（或直开 PipiView），以及一键打开该候选的托管 Worktree Diff；底部提供快捷留言栏，方便人类直接向 Task Leader 拍板选定胜出方案。

### 3.5 委派（SubAgents）与后台作业（Jobs）监控台

- **上半区/默认筛选：正在运行（Live）**：实时刷新已运行时间、最后活动摘要、CPU 活跃指示与 **卡顿警告徽标（`⚠️ 静默 X 分钟`）**；支持一键「取消」，对内部运行中子代理提供行内 **「插话引导（Steer）」** 弹出框；
- **下半区：近期历史记录**：按状态/任务/角色过滤，展示终态、耗时、费用、验证器结论与失败分类（`failureKind`）；
- **右侧增量日志检视器**：点击任意 Run 或 Job 在右侧面板打开增量日志流（Run 切换 `output.md` / `stderr.log`，Job 读取只读 `spillFile` 尾部），带自动滚底锁、关键词高亮搜索、复制与「带入对话继续跟进」按钮（再次强调：查看 Job 日志严格零 `modelCursor` 变更）。

### 3.6 工位资产中心（Memory / Journal / Events & Triggers / Skills & MCP）

- **记忆与日记**：
  - 记忆页：顶部展示健康概览条（总数、四类分布、观察期条目、久未印证告警、索引预算占用），支持按类型胶囊过滤与实时搜索；点击条目右侧展示完整 frontmatter、印证日期与正文，提供「在 PipiView 打开 `.md`」与带确认弹窗的 **「遗忘（加入忽略名单）」** 按钮；
  - 日记页：左侧按月份分组的日期导航，右侧渲染当日 `journal/YYYY-MM-DD.md` 并带「在 PipiView 打开」直链；
- **事件与触发器**：
  - 清晰区分 `periodic`（Cron 周期）、`one-shot`（一次性定时）与 `trigger`（入站 Webhook 触发器）；
  - 选中任意 `trigger` 事件时，右侧详情直接展示 **Webhook 端点 URL、鉴权模式、环境变量名（无明文）、去重/冷却窗口、一键复制的 `curl` 测试命令**，以及该事件最近的触发/去重/冷却/拦截历史时间轴，并支持安全删除；
- **Skills & MCP**：
  - Skills 卡片表展示名称、来源徽标（`workspace` 覆盖 / `~/.agents/skills/` 共享）、路径与加载告警，支持点开右侧预览 `SKILL.md`；
  - MCP 状态板展示每台已配置服务器的实时健康灯（`connected` 绿 / `idle` 灰 / `failed` 红 / `disabled` 暗）、传输方式（`stdio`/`http`）、已缓存工具数、脱敏目标、缺失环境变量提示与报错详情，右上角配「热重载 MCP」按钮。

### 3.7 右侧多标签停靠面板（借鉴 `dsh` `ui-sidebar-right`）

将 Spec 083 的右侧单面板升级为可同时打开多个检视页签的轻量 Dock（最多保留 8 个页签，支持关闭、切全屏与宽度记忆）：
- `文档预览`（`.md` / 文本文件轻量预览 + PipiView 直开按钮）
- `上下文与用量`（Spec 083 `/context` + `/usage`）
- `代码变更 Diff`（从对话交付卡片或任务页直接弹出，无需离开当前上下文）
- `运行日志`（实时查看某个 Run / Job 的输出尾流）

---

## 4. 与 `pipiview` 的零耦合协作契约

经核验 `~/projects/pipiview`（`v0.3.0`），其 `manifest.json` 当前 `content_scripts.matches` 仅声明 `file://*/*`，尚未开放 `http(s)://` 页面注入。因此本方案采用**彻底解耦、两端各自独立可用**的协作契约：

1. **Pipiclaw 侧（Spec 083 + 084 完整落地，零依赖 `pipiview`）**：
   - 所有 Markdown 资产（工作区文档、任务契约、`memory/*.md`、`journal/*.md`、子代理 `output.md`、`SKILL.md`）统一通过路径后缀型受控端点提供：
     `GET /v1/console/desks/:desk/raw/:scope/<path>.md`
   - 响应严格返回 `Content-Type: text/markdown; charset=utf-8`、`X-Content-Type-Options: nosniff`、`Content-Security-Policy: default-src 'none'; sandbox` 与辅助头 `X-Pipiclaw-Document-Title`；
   - 文档内相对链接（`./fig.png`、`../other.md`）经浏览器原生解析后自动命中同一 `/raw/` 端点并复用同源 `HttpOnly` Cookie；
   - Web Console 内置轻量 Markdown 渲染器始终可用作默认右侧预览（即使浏览器未安装 `pipiview`，体验依然完整流畅）；同时在每份 `.md` 卡片与预览页签右上角提供 **「新标签打开原文件」** 按钮（直接打开 `/raw/.../*.md`）。
2. **`pipiview` 侧未来可选增强（完全可选，不影响 Pipiclaw 验收）**：
   - 若用户希望点击「新标签打开原文件」时自动由 `pipiview` 进行出版级排版、目录大纲与 Mermaid 渲染，仅需在 `pipiview` 中增加 `optional_host_permissions`（由用户在扩展弹窗中按需授予自己的 Pipiclaw 域名，如 `http://127.0.0.1:8787/*`），并对匹配 `*.md` 且 `document.contentType === "text/markdown"` 的页面激活既有渲染管线即可（注意扩展内容脚本位于 Chrome Isolated World，不受页面 `CSP: default-src 'none'; sandbox` 限制，仍可安全接管排版，而页面自身脚本仍被彻底禁止执行）。

---

## 5. 回答七问与核心不变量

| 架构七问 | Spec 084 设计回答 |
| --- | --- |
| **1. 真相存在哪里？** | 全部复用既有磁盘真相：`tasks/*.md`/`*.jsonl`/`*.experiments.jsonl`/`.delivery/`、`state/subagent-runs/`、`state/jobs/`、`memory/`（含 `.tombstones.jsonl`）、`journal/`、`events/`、`state/events/`、`skills/` 与内存 `McpManager` 状态；Spec 084 **不新增任何业务状态文件** |
| **2. 重启后如何继续？** | Daemon 重启后，任务经 `reconcileOnBoot`、外部 Run 经 `AdoptedRunObserver`、后台 Job 经 `DeskJobManager.restore` 恢复；浏览器 SSE 自动重连并触发当前视图 baseline 刷新，所有卡片即时恢复准确状态 |
| **3. 并发时谁拥有写入权？** | 任务操作严格走 `LaneControl`（内含 `withTaskMutation` 锁）；Git Diff 严格锁外只读执行；记忆遗忘走过程级单例 `DeskMemoryQueue`；Run/Job 取消走各自管理器串行队列；Job 日志查看严格只读不碰 `modelCursor` |
| **4. 失败时如何停止？** | `git diff` 强制 8 秒超时 + `--no-optional-locks` + 5,000 行/1 MiB 硬截断；日志读取按字节窗口切片（单次 ≤ 64 KiB）；`addSteps`/`addUsd` 严审有限正数；单接口异常仅在对应卡片原地展示重试提示，绝不拖垮整个工作台 |
| **5. 花费如何受控？** | 本 Spec 全部投影视图、Diff、曲线、日志查看、暂停/恢复/取消、记忆遗忘、MCP 探活均 **0 模型调用**；任务决策卡片把花费与预算进度摆在人类眼前，防止失控任务静默烧钱 |
| **6. 行动凭什么被证明？** | `optimize` 曲线与每轮 `sha` Diff 均直接源自 append-only `experiments.jsonl` 与真实 Git 仓库；`VERDICT` 源自独立验证器真实结算记录；`job/output` 零副作用由确定性 E2E 断言 `modelCursor` 与完成唤醒完好无损 |
| **7. 用户如何撤销或修复？** | 任务支持一键暂停/恢复/取消；记忆遗忘记录 Tombstone 且可因用户重提自动撤销；Git Diff 审阅器零自动写仓，宿主机分支合并与回滚完全由人工掌控 |

### 关键不变量（INV）

- **INV-1（Job 只读零副作用）**：`GET /v1/console/desks/:desk/jobs/:jobId/output` 绝不推进 `modelCursor`，绝不调用 `prepareOutputPickup`，绝不抑制或提前消费发起会话/任务的完成唤醒。
- **INV-2（MCP 零网络探活）**：`GET /v1/console/mcp` 仅返回 `McpManagerPort.getServerStatuses()` 内存快照，绝不触发 `connect` 或远程网络请求。
- **INV-3（Diff 只读与锁隔离）**：Worktree Diff 计算全程通过 `execFile("git", ["--no-optional-locks", ...])`（零 shell 拼接），绝不在 `withTaskMutation` 锁内执行，绝不对仓库或工作区产生任何写副作用。
- **INV-4（资产与路径强边界）**：所有 `/tasks`、`/runs`、`/jobs`、`/memory`、`/journal`、`/events` 均校验 `Principal.allowedDesks`；事件删除严格路径受限于该工位 `events/`；`trigger` 详情绝不泄漏 `process.env[secretEnv]` 的明文值；未跟踪文件预览强制过 `validateReadPath`。
- **INV-5（DAG 0/0/0 与 900 行红线）**：L11 `src/webapi/console/` 仅通过 `WebConsoleReviewPort` 调 L12，绝不直引 `src/runtime/`；严禁向热点文件 `src/jobs/manager.ts`（896 行）、`src/subagents/runs.ts`（866 行）或 `src/runtime/bootstrap.ts` 追加大段逻辑。
- **INV-6（零状态伪造）**：前端绝不缓存伪造终态或推断隐式状态；任何控制动作（暂停/恢复/取消/留言/遗忘）一律以后端权威返回值 + SSE 增量刷新为准。

---

## 6. 分层改动地图

| 层 / 目录 | 文件 | 类型 | 职责 |
| --- | --- | --- | --- |
| L11 Console 审阅端口与 Diff | `src/webapi/console/review-port.ts`, `worktree-diff.ts` | **新增** | `WebConsoleReviewPort` 契约与安全只读 Git Worktree Diff 引擎（含未跟踪文件、二进制/5,000 行截断与 `pathGuard`） |
| L11 Console 审阅路由 | `src/webapi/console/routes-tasks.ts`, `routes-runs-jobs.ts`, `routes-assets.ts` | **新增** | 任务全景/控制/Diff、子代理/作业监控与只读输出、记忆/日记/事件触发器/Skills/MCP 路由 |
| L11 Console 事件与挂载 | `src/webapi/console/events-hub.ts`, `src/webapi/server.ts` | 修改 | 扩展防抖事件类型（`task.updated`/`run.updated`/`job.updated`/`assets.updated`）并注册三组新路由 |
| L12 运行时装配 | `src/runtime/console-review-port.ts`（新增）, `src/runtime/bootstrap.ts`（微调 ≤ 15 行） | 新增/修改 | 实现 `WebConsoleReviewPort`，连接既有 `LaneControl`、`SubAgentRunManager`、`DeskJobManager`、Memory/Journal、Events、Skills 与 `McpManager` |
| 前端多视图与审阅器 | `web/src/views/{tasks,runs-jobs,memory,events,skills-mcp}/*`, `web/src/components/{diff,optimize,compete,inspector}/*` | **新增** | 左侧全导航、任务 30 秒决策区、Worktree Git Diff（Unified + Side-by-Side）、纯 SVG `optimize` 曲线、`compete` 对比、Run/Job 实时日志、工位资产中心与右侧多标签 Dock |
| 文档沉淀 | `dev-docs/architecture.md`, `docs/webapi.md`, `docs/tasks.md`, `docs/interaction-and-commands.md` | 修改 | 沉淀 Web Console 完整双主渠道架构与审阅操作指南 |

---

## 7. 验证与验收计划

1. **后端单测**：
   - `test/webapi-worktree-diff.test.ts`：真实临时 Git 仓库 + Worktree，覆盖已提交改动、工作区脏改动、未跟踪文件、重命名、二进制文件、超过 5,000 行截断、非法 `rev`/路径穿越拒绝、`optimize` 已清理 worktree 降级至 `baseHead..incumbent.sha` 对比；
   - `test/webapi-console-review-routes.test.ts`：`allowedDesks` 越权隔离、Trigger `secretEnv` 零明文泄漏、`addSteps`/`addUsd` 非法参数拒绝、事件删除路径越界拒绝。
2. **后端确定性 E2E（`test/e2e/deterministic/web-console-review.test.ts`）**：
   - **任务决策与唤醒闭环**：Mock Provider 触发 `task_ask` → `GET /tasks` 呈现 `waiting.kind === "user"` → `POST /tasks/:id/message` 仅凭 Cookie 回复 → 验证任务自动唤醒并继续完成；验证预算耗尽暂停后 `POST /resume` 追加 `addSteps` 恢复；验证未绑定工位任务经 `POST /adopt` 接管后自动排空 `tasks/.delivery/`；
   - **托管 Worktree Diff 与 `optimize` 账本闭环**：构造真实 Git Worktree 与多轮 `experiments.jsonl`（含 `baseline`、`kept`、`reverted`、`eval_error`），验证 `GET /tasks/:id` 完整返回实验账本、`GET /tasks/:id/diff?source=optimize&rev=<sha>` 精确返回该轮代码改动且原仓库零变更；
   - **Job 只读零副作用不变量（INV-1）**：启动后台作业并输出日志 → 经 `GET /jobs/:jobId/output` 多次拉取 → 断言持久化 `JobRecord.modelCursor` 保持 `undefined`（未推进），且作业完成后原会话/任务仍完整收到唯一完成唤醒；
   - **MCP 零网络不变量（INV-2）**：配置一台不可达/休眠 MCP 服务器 → 调 `GET /v1/console/mcp` → 断言返回 `idle` 快照且零连接尝试；
   - **零模型消耗断言**：整个只读浏览与直接控制（暂停/取消/记忆遗忘/Diff/日志/MCP）过程断言 Mock Provider 收到 `0` 次额外请求；执行一次变异检查（破坏 `modelCursor` 只读或放开越权 desk 校验）并在测试注释记录结果。
3. **前端组件与 Playwright 无头浏览器 E2E**：
   - 组件单测：纯 SVG `optimize` 曲线点位/方向（`min`/`max`）渲染、Diff Unified/Side-by-Side 切换与超限提示、右侧多标签 Dock 状态管理；
   - Playwright E2E（对接真实 `pipiclaw` + Mock Provider + 真实临时 Git Worktree）：
     - 切到「任务」视图看到置顶的 `task_ask` 决策卡片 → 填写回答提交 → 实时收到 SSE 推进完成；
     - 打开 `optimize` 任务 → 点击 SVG 曲线上的 `kept` 节点 → 联动展示 Worktree Git Diff 并切换 Unified / Side-by-Side；
     - 切到「委派与作业」打开运行日志并点击「取消」；
     - 切到「记忆与日记」查看记忆并执行遗忘确认；切到「事件与触发器」核验 Trigger 端点无明文密钥；切到「Skills & MCP」核验状态灯；
     - 全程断言 0 个外部 CDN 请求与 0 个未捕获 Console Error。
4. **全量门禁**：`npm run build:web && npm run check && npm run test:e2e`。
