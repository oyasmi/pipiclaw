# 智能体委派指南（Sub-Agents）

> **适合谁**：想让 Pipiclaw 调用本机的 Claude Code、Codex CLI、Cursor CLI、Antigravity CLI、Pi CLI 或轻量内置子智能体协同完成编码、调研与独立审查的用户与管理员。
> **读完你会得到**：启用内置或外部角色的方法、`/subagents` 控制命令、后台异步唤醒与多轮续接（`follow_up`）机制，以及自定义角色文件的完整字段与安全边界参考。

智能体委派让主智能体把某一步具体工作交给最适合的协作代理：**进程内轻量角色**适合快速只读检索与筛查，**外部 Coding Agent** 适合跨多文件实现、自测迭代与异构模型独立审查。它与 [事件与任务](./events-and-tasks.md) 正交——单次聊天回合里即可直接发起委派，无需先建长程任务；在任务步骤内发起委派则会自动归入[团队看板与工作项](./events-and-tasks.md#3-团队看板与工作项)。

### 两种执行方式（`runtime`）对比

| 维度 | 内置子代理（`internal`，默认） | 外部智能体（`external`） |
|---|---|---|
| **运行位置** | Pipiclaw 进程内隔离上下文 | 独立宿主机子进程（`claude`、`codex`、Cursor `agent`、Antigravity `agy`、`pi` 或自定义脚本） |
| **模型与凭据** | 复用 Pipiclaw 的 `auth.json` / `models.json` | 使用目标 CLI 自身的登录态、模型目录与配置文件 |
| **权限与安全边界** | 受 Pipiclaw 工具白名单与 `config.jsonc` 安全守卫约束 | **不经过 Pipiclaw 守卫**；真实边界为目标 CLI 自身的 sandbox 参数与系统运行账号 |
| **典型场景** | 快速代码检索、局部审查、固定格式摘要 | 跨模块编码实现、跑测试自修复、几十分钟重型重构、异构模型独立复核 |

---

## 1. 开箱内置角色与启用外部角色

### 1.1 开箱自带的两个内置只读角色

新安装无需复制任何文件，Pipiclaw 默认自带两个**只读、无 shell**、受 `config.jsonc` 安全守卫约束的内置角色（优先使用 `model.subagent`，缺省时使用主会话模型）：

- **`scout`**：仅使用 `read`、`grep`、`glob` 快速侦察本地代码、调用链、日志与配置，返回带文件路径和行号的证据摘要。
- **`web-scout`**：使用 `read`、`grep`、`glob`、`web_search`、`web_fetch` 在隔离上下文中联网检索官方文档/Issue 并核对本地资料，返回带来源链接的简报（当 `tools.web.enabled` 设为 `false` 时自动隐藏）。

如需定制它们，只需在 `workspace/sub-agents/` 下放置同名文件（`scout.md` 或 `web-scout.md`）即可完全覆写；如需停用某个内置角色，在同名文件 Frontmatter 中写 `enabled: false` 即可。

### 1.2 探测并按需启用外部 CLI 角色

外部角色需要在运行 Pipiclaw 的系统账号下安装目标 CLI、加入 `PATH` 并登录。安装包附带十四个外部角色模板，位于包内或源码仓库的 [`examples/sub-agents/`](../examples/sub-agents/README.md)（含 `*-flash`、`*-main`、`*-high`、`codex-review` 与 `pi-review`）。

推荐直接使用内置命令探测本机 `PATH` 已安装的外部 Coding CLI（`claude`、`codex`、Cursor `agent`、Antigravity `agy`、`pi`），审阅各模板的权限参数后交互式选择安装：

```bash
pipiclaw subagents list                          # 查看当前生效角色与本机探测到的外部 CLI 模板
pipiclaw subagents init                          # 展示各模板的 command 与权限边界，经确认后复制到 workspace/sub-agents/
pipiclaw subagents init claude-main codex-review # 也可显式指定模板名（覆盖已有文件加 --force；全部启用探测项加 --all-detected）
```

> 仍支持手工平铺复制 `examples/sub-agents/*.md` 到 `workspace/sub-agents/`。十二个外部写模板声明 `mutates: write` 并配置了 CLI 自动写入权限，请务必确认目标 CLI 权限边界后再启用。

启用完成后，直接在聊天或终端验证并交办任务：

```text
/subagents roles
/subagents roles scout
```

确认状态可用后，直接用自然语言交代背景、目标与工作目录（主智能体会按角色能力标签与描述挑选合适的协作代理，也可直接点名）：

```text
请把这次导出模块改造交给合适的外部代理，工作目录是 /srv/order-service；实现并跑通测试后，再用只读角色独立审查当前 diff，把结论和剩余风险告诉我。
```

---

## 2. 查看与控制委派（Web 工作台与 `/subagents` 命令）

所有委派查看与控制均由本地运行时直接处理（**零模型消耗**），即使当前回合卡住或忙碌也可随时操作：
- **在 Web 工作台**：切到左栏 **「委派与作业」** 视图，实时追踪运行中与历史 Runs/Jobs、查看卡顿警告与只读增量日志、对运行中的内部子代理直接行内插话（Steer）、一键强杀，或点 **「带入对话继续跟进」** 预填上下文回到主对话；关联了托管 Worktree 的改动可在「任务」视图中直接只读查看 Unified / Side-by-Side Git Diff。
- **在聊天框（`/subagents`）**：`runId` 形如 `run_a1b2c3`，命令支持省略 `run_` 前缀的唯一简写：

| 命令 | 说明 |
|---|---|
| `/subagents` | 查看当前运行中的委派、最近结束的记录与角色目录概览 |
| `/subagents list [running\|failed\|all]` | 按状态筛选本工位的委派运行记录 |
| `/subagents show <runId>` | 查看运行详情，包括实际命令行、工作目录、失败分类和 `stderr` 尾部 |
| `/subagents output <runId>` | 查看该次委派产出的正文尾部（完整文件位于工位 `subagent-artifacts/<runId>/output.md`） |
| `/subagents cancel <runId\|all>` | **立即强杀外部进程组或中止内置子代理**（`all` 终止本工位全部在途委派） |
| `/subagents roles [name]` | 列出全部已加载角色（格式：`runtime, mutates, model, thinking`）；带 `name` 查看完整配置与告警 |

> **切记**：聊天里的 `/stop` **只停止当前聊天回合**，已派发的后台委派会继续运行；需要终止委派请用 `/subagents cancel <runId>`。长期运行外部委派请保持常驻 `pipiclaw` daemon 在线（重启后会自动按 PID 接管对账；已结算记录与产物保留 30 天）。

---

## 3. 异步返回、进度通知与多轮续接

- **同步宽限、并行即返与自动唤醒**：
  - 聊天中单发**内置角色**共享 **2 秒**快速窗口：2 秒内完成直接内联返回，超时自动转为后台运行并返回 `runId`；同批活跃并行派发 ≥ 2 个内置委派时 **0ms 立即转后台**不阻塞（同一回合内先后顺序派发不误判为并行，仍共用 2 秒上限）；
  - 内置子代理支持 `fork: true` 继承父会话近期已完成对话事实（始终按目标角色的系统提示与声明工具集独立隔离，不承诺跨角色 KV Cache 复用；冷恢复 `follow_up` 沿用同一角色边界）；支持中途 `report_parent` 上报进展（单次运行最多 3 次）：默认（`urgent: false`）静默记入最新进展随终态或内联结果一并回传（0 次额外父模型请求），仅需父会话立即决策或纠偏时传 `urgent: true`；
  - **外部角色**及**任务步骤内的所有委派**在启动确认后立即异步返回 `runId`；
  - 后台委派结束或紧急上报时自动唤醒原发起频道：若频道正忙，多个完成唤醒会在 80ms 防抖窗口内合并并直接步间注入当前回合（最多 6 条，同 `runId` 迟到更新不会覆写已完成状态）；空闲时立即开启新回合（钉钉单聊对等待型唤醒只在出现工具/正文等实质活动后按需建卡，纯思考结束 `[SILENT]` 零卡片零消息；Web API 支持会话级 SSE/WS 实时推流与终态一致回放）。若频道已换绑到其他工位则抑制唤醒，结果仍保留在记录中。收到“仍在运行”提示后**切勿轮询或重复派发**。
- **旁路进度播报（`delegation.notices`）**。默认 `"settled"` 模式下，委派会在私聊与终端中推送完成回执和卡顿提醒（钉钉群聊默认抑制常规进度、完成与取消通知以减少刷屏）；如需查看长耗时运行中的稀疏步骤提示，可在 `config.jsonc` 中显式切到 `"live"`（任务内的日常进度建议由任务汇报汇总）。外部进程静默满 **10 分钟**后，服务会检查整个进程组是否仍在消耗 CPU。编译或测试继续占用 CPU 时会推迟提醒，宿主机休眠也从静默时长中扣除。若系统无法提供 CPU 数据，服务会根据输出文件的静默时长提醒。运行时限照常生效。`subagent_run op=show` 会同时展示从 `events.jsonl` 尾部解析出的近期活动轨迹；`mutates: write` 的委派在进入执行后结算（含超时或中途失败）都会与派发前的脏文件和 `HEAD` 快照比对，附带实际修改文件与新增提交摘要。唤醒与任务回流会对超长输出采用**头 + 尾智能摘录**，同时保住开头结论与结尾总结/`VERDICT`。
- **在途重复委派**。同一个任务内，或同一个频道的聊天委派中，角色、用途、工作目录和任务正文相同的委派只允许同时运行一次。可以等待当前委派结束后重跑，或为并行写入使用各自的隔离工作树。
- **内置瞬时容错**：内置子代理遇到供应商 429 / 5xx / 网络闪断会自动原地退避重试（最多 3 次：2s / 4s / 8s），仍失败且配了 `fallbackModel` 时自动切换备用模型重试。
- **会话多轮续接与运行中纠偏（`subagent_run op=follow_up`）**：
  - **内置子代理**：持久化轻量会话至 `<artifactDir>/session.jsonl`；**运行中**调用 `follow_up` 直接向活体 worker 做步间 steer（不新开 `runId`），**结束后**调用 `follow_up` 从持久化会话冷恢复并在新 `runId` 下续聊。
  - **外部子代理**：`claude-code`、`codex-cli`、`cursor-cli`、`antigravity-cli` 与 `pi-cli` 支持在已结束的外部 run 基础上追加指令。新 run 用独立 `runId` 和产物目录，标准输入携带增量指令。Claude（`--append-system-prompt-file`）与 Pi（`--append-system-prompt`）继续接收角色正文。
  - 修改角色的 `command`、`model` 或 `shell` 后需要重新派发。Codex、Cursor 和 Antigravity 的续接会使用原会话已有的角色正文，需应用正文改动时请发起新委派。
  - 会话失效后，请发消息说明要继续的工作，助手会带上必要的上下文重新委派。登录、额度或模型配置问题需要先解决，再发起新委派。

### 外部委派失败怎么处理

`/subagents show <runId>` 会给出失败原因和下一步。任务车道也会把失败分类和建议交给任务负责人。

| 失败分类 | 下一步 |
|---|---|
| 需要重新登录、额度已用尽或模型配置无效 | 在服务所在机器重新登录、等待额度恢复或修正角色的模型配置，再发起新委派 |
| 会话无法继续 | 发起新委派，带上所需上下文和已有产物 |
| 上游服务暂时异常 | 如果显示“未进入执行”，可以重试一次。其他情况先检查产物和工作目录 |
| CLI 输出协议不匹配 | 核对 CLI 和适配器版本，检查产物目录里的 `events.jsonl` |
| 超过运行时限或运行出错 | 查看部分产物与 `stderr.log`，再决定继续、拆分或重试 |

“未进入执行”表示结构化输出中未观察到模型文本、工具活动或非零用量。输出损坏、无法识别或使用 `exec` 时，运行时会按已有执行活动处理重试风险。

---

## 4. 编写自定义角色文件

每个角色是 `~/.pipiclaw/workspace/sub-agents/<name>.md` 下的一个 Markdown 文件：**YAML Frontmatter** 定义运行方式与边界，**Markdown 正文**作为子代理的系统提示词（`description` 字段是主智能体挑选角色时唯一先看到的路由依据，建议写清“何时用、何时不用、需要什么输入”）。

**工作目录从不写死在角色文件里**——每次委派由主智能体通过调用参数 `workingDirectory` 指定（缺省为当前工位工作目录）。

### 最小角色模板对比

**外部角色示例（`claude-main.md`）**：

```markdown
---
name: claude-main
description: 主力编码档，适合跨文件功能实现、测试编写与问题修复；任务中需给出仓库绝对路径与验收命令。
runtime: external
harness: claude-code
command: claude --dangerously-skip-permissions
model: sonnet
thinkingLevel: medium
workload: heavy
mutates: write
maxWallTimeSec: 5400
---

按任务要求完成代码修改并运行相关验证命令，最后清楚列出改动文件、验证输出与剩余风险。
```

**内置只读角色示例（`reviewer.md`）**：

```markdown
---
name: reviewer
description: 轻量只读代码审查角色，用于查找逻辑缺陷、回归风险与缺失测试；不修改任何文件。
tools: read,grep,glob
contextMode: contextual
memory: index
thinkingLevel: medium
mutates: read
maxTurns: 32
maxToolCalls: 96
maxWallTimeSec: 600
---

你是专注于正确性与回归风险的审查子代理。只检查指定改动，每条问题给出 `path:line` 证据。
```

---

### Frontmatter 字段字典

每个字段严格归属对应 `runtime`，填错一侧会在发现阶段直接驳回告警（不会静默忽略）：

#### 内置角色字段（`runtime: internal` 或省略）

| 字段 | 必填 | 默认值 | 说明 |
|---|---|---|---|
| `name` / `description` | 是 | — | 唯一角色名；给主智能体看的路由说明 |
| `enabled` | 否 | `true` | 设为 `false` 可停用当前角色，或屏蔽同名的开箱内置角色（如 `scout`、`web-scout`） |
| `tools` | 否 | `read,grep,glob` | 允许的工具子集：`read,grep,glob,bash,edit,write,web_search,web_fetch` |
| `model` | 否 | `model.subagent` 或主模型 | 精确 `provider/modelId` 引用（须在当前模型目录可解析） |
| `thinkingLevel` | 否 | `medium` | `off` \| `minimal` \| `low` \| `medium` \| `high` \| `xhigh` \| `max`（按模型能力自动夹取） |
| `contextMode` | 否 | `isolated` | `isolated`（不带背景）或 `contextual`（允许注入 `paths` 与记忆） |
| `memory` | 否 | `isolated` 为 `none`；`contextual` 为 `index` | `none` 或 `index`（注入工作区共享背景 + 工位记忆索引 + 当日日记尾部） |
| `paths` | 否 | `[]` | 建议优先关注的相对路径提示列表 |
| `mutates` | 否 | 含 `write`/`edit` 推定为 `write`，否则 `read` | 决定是否申请目录排他写锁（`bash` 不参与自动推定，建议显式声明） |
| `workload` | 否 | `light` | `light` 或 `heavy`（用于目录分组提示） |
| `maxTurns` / `maxToolCalls` | 否 | `32` / `96` | 最大模型轮数 / 最大工具调用次数（单次输出上限 50KB，勿盲目调大以免撑爆上下文） |
| `maxWallTimeSec` / `bashTimeoutSec` | 否 | `600` / `120` | 单次委派总超时秒数 / 内部单条 `bash` 命令默认超时秒数 |

#### 外部角色字段（`runtime: external`）

| 字段 | 必填 | 默认值 | 说明 |
|---|---|---|---|
| `name` / `description` | 是 | — | 同上（外部角色正文允许留空） |
| `enabled` | 否 | `true` | 设为 `false` 可临时停用该外部角色而不删除文件 |
| `harness` | 是 | — | `claude-code` \| `codex-cli` \| `cursor-cli` \| `antigravity-cli` \| `pi-cli` \| `exec` |
| `command` | 是 | — | 目标 CLI 启动命令与权限参数（按词法切分直接 `argv` 调用，默认不经 shell） |
| `mutates` | 是 | — | **必须显式声明** `read` 或 `write`（决定是否获取工作目录排他写锁） |
| `model` | 否 | 由目标 CLI 自行决定 | 目标 CLI 自身的模型名（如 `sonnet`、`gpt-5.4`、`anthropic/claude-sonnet-4-6`），原样透传 |
| `thinkingLevel` | 否 | 普通委派不追加；`purpose=verify` 对 `claude-code` / `codex-cli` / `antigravity-cli` / `pi-cli` 默认 `medium`（`cursor-cli` / `exec` 不自动追加） | 由结构化 harness 自动翻译为目标 CLI 推理参数（不要在 `command` 里重复写） |
| `maxWallTimeSec` | 否 | `3600` | 外部进程最大运行秒数 |
| `contextMode` / `paths` | 否 | `isolated` / `[]` | 同内置 |
| `memory` | 否 | **恒为 `none`（不随 `contextMode` 改变）** | 设为 `index` 会将工位记忆与当日日记通过 `stdin` 发往外部 CLI，属**显式数据外发选择** |
| `env` | 否 | `{}` | 追加或覆盖传给外部子进程的环境变量 |
| `shell` | 否 | `false` | 仅 `harness: exec` 允许设为 `true`（走 `/bin/sh -lc`）；结构化 harness 严禁开启 |
| `workload` | 否 | `heavy` | `light` 或 `heavy` |

---

### 六大外部 Harness 参数组装与注意事项

运行时自动负责组装模型、推理档位、任务输入与会话续接参数，**请勿在 `command` 中重复硬编码这些协议标志**：

| `harness` | 可执行命令 | `model` 映射 | `thinkingLevel` 映射 | 提示词与任务传递 | 续接与流式协议 |
|---|---|---|---|---|---|
| `claude-code` | `claude` | `--model <m>` | `--effort <lvl>` | 正文走 `--append-system-prompt-file`，任务走 `stdin` | `--session-id` / `--resume`，`-p --output-format stream-json --verbose` |
| `codex-cli` | `codex exec` | `-m <m>` | `-c model_reasoning_effort=<lvl>` | 任务置顶、非空角色正文尾附走 `stdin` | `resume <thread-id>`，`--json -` |
| `cursor-cli` | `agent` | `--model <m>[effort=<lvl>]` | 折入模型 ID（`off`/`minimal` 夹为 `low`；注：当前 Cursor CLI 拒绝该后缀语法，角色文件建议省略 `thinkingLevel`） | 任务置顶、非空角色正文尾附走 `stdin` | `--resume <id>`，自动补 `-p --output-format stream-json --trust` |
| `antigravity-cli` | `agy` | `--model <m>` | `--effort <lvl>`（`off`/`minimal` 夹为 `low`） | 任务置顶、非空角色正文尾附走 `stdin`（或 `--agent` 且正文留空） | `--conversation <id>`，仅补 `--output-format stream-json`（**严禁加 `-p`**） |
| `pi-cli` | `pi` | `--model <m>` | `--thinking <lvl>`（7 档 1:1 透传） | 正文走 `--append-system-prompt <file>`，任务走 `stdin` | `--session <id>`（强校验首行 `session.id`），自动补 `--mode json` |
| `exec` | 任意脚本/程序 | 不追加 | 不追加 | 任务置顶、非空角色正文尾附走 `stdin` | 无会话续接、无结构化事件（不可用于 `purpose=verify`） |

外部 CLI 在指定工作目录启动，收到的是置顶的任务说明以及语种一致的必要附注（如隔离工作树的分支/基线与“默认保留未提交改动、不擅自 commit”约定、核验说明，或角色显式配置的路径/记忆）。续接沿用已有会话，只发送新增反馈（不再重复拼接首轮工作树或完整核验模板），并保持与首次派发一致的核验推理档。需要交付文件时，在任务里指定文件和保存位置。运行日志及回复仍由 Pipiclaw 保存到本地的运行产物目录。

结构化外部 Harness 结算时会自动从 `events.jsonl` 提取确定性的运行时执行摘要（轮次、工具调用数、最近命令及退出状态、编辑文件、权限拒绝记录），并在 `<untrusted_agent_output>` 之外随唤醒、任务简报、`subagent_run op=show` 与 `/subagents show` 一并呈现；若无头运行中存在被拒绝的权限动作（`claude-code` `permission_denials` / `antigravity-cli` `denied_actions`），还会前置权限提示。若外部进程在收到终态事件前超时或中断，解析器会克制地保留末尾前的实质进展片段（正常收到终态结果时则原样保留终态正文）。

**Claude Code 的环境与隔离**。默认将 `CLAUDE_CODE_DISABLE_AUTO_MEMORY`、`CLAUDE_CODE_DISABLE_BACKGROUND_TASKS` 和 `CLAUDE_CODE_DISABLE_CRON` 设为 `1`。服务会静默清除继承的 `CLAUDECODE` 和 `CLAUDE_CODE_ENTRYPOINT`，并在委派详情标明清除的 OAuth、API 凭据和路由变量名，例如 `ANTHROPIC_BASE_URL`。角色的 `env:` 可以覆盖默认值或显式恢复需要的变量。

需要更多隔离的角色可以在 `command` 中显式配置 `--strict-mcp-config`、`--setting-sources project` 或 `--disallowedTools`。先确认所用 Claude CLI 版本支持对应选项，并检查角色需要的 MCP 服务器和工具。

**Codex CLI 的用量**。缓存命中的输入单独计入缓存读取。输入总量由新增输入和缓存读取组成，每个 token 计入总量一次。

**`cursor-cli`（`agent`）、`antigravity-cli`（`agy`）与 `pi-cli`（`pi`）特别注意**：
- **Cursor CLI（`agent`）**：无头 print 模式下若未传 `--force`（或 `-f` / `--yolo`），CLI 只提议修改而不落盘；因此写入角色推荐 `command: agent --force`，只读角色推荐 `command: agent --mode ask`。请勿在 `command` 中加 `--worktree`（会写到 `~/.cursor/worktrees/` 绕过目录写锁）。
- **Antigravity CLI（`agy`）**：
  1. **严禁在 `command` 中写 `-p` / `--print` / `--prompt` / `--conversation`**：`agy` 的 `-p` 接收字符串参数而非布尔开关，会吞掉后续参数或屏蔽 `stdin`；非空管道 `stdin` 配合 `--output-format stream-json` 即自动进入无头模式。
  2. **续接会话强校验**：`agy` 在找不到 `--conversation <id>` 时可能静默新建会话 ID；Pipiclaw 会严格核对返回的父会话 `conversation_id`，不一致时直接判为 `failed` 防止上下文错乱。
  3. **权限与环境变量**：`--mode plan` + `--sandbox` 并不保证绝对文件只读，无法证明完全只读的验证角色应声明 `mutates: write` 以通过写锁串行化；Pipiclaw 默认从外部子进程环境剥离 `GEMINI_API_KEY` / `GOOGLE_API_KEY` 以优先使用本机 `agy` 登录态（需用 API Key 时请在角色 `env:` 中显式映射）。
- **Pi CLI（`pi`）**：
  1. **默认无确认直接写入**：`pi` 默认启用 `read, bash, edit, write` 且不弹窗确认；写角色直接用 `command: pi` 即可，而只读角色（`mutates: read`）**必须**显式限制工具并关闭 MCP 与扩展（推荐 `command: pi --tools read,grep,find,ls --no-mcp --no-extensions`，否则 `--tools` 仍会保留 MCP 工具与全局扩展）。
  2. **参数语法与标志冲突**：`pi` 的内置标志只接受空格分隔的两段形式（如 `--model anthropic/claude-sonnet-4-6`、`--thinking high`），不支持 `-m`、`--effort` 或 `--flag=value`；也不要在 `command` 中硬编码 `--mode text/rpc`、`-c`/`--continue`/`--session`/`--session-id`/`--fork`/`--no-session` 或带内联参数的 `-p`。
  3. **终态、用量与项目信任**：Pipiclaw 以 `agent_settled` 及末条 assistant 消息的 `stopReason === "stop"` 判定完成（`json` 模式下出错/截断仍退出 0，不会误判成功）；token 与 5 项成本直接来自 `pi` 事件流（未定价/本地/订阅模型消耗 token 但成本为 0 时记为成本未知）；无头模式下未信任目录的 `.pi/` 项目扩展与配置会自动跳过，不会阻塞等待确认。默认优先使用 `~/.pi/agent/auth.json` 登录态，如需传 API Key 或隔离配置目录，可在角色 `env:` 中显式配置或传 `--agent-dir`。

---

## 5. 模型调用参数与运行时安全边界

### 模型侧调用工具对比

主智能体平时优先使用 `subagent` 路由到已配置角色；没有合适角色时才用一次性内置工具 `subagent_inline`：

- **`subagent`**：仅含路由参数 `agent`、`task`、`workingDirectory`（委派代码库时须传仓库绝对路径）、`worktree`（布尔值：在 Git 仓库内对 `mutates: write` + `purpose: work` 委派设为 `true` 时，运行时自动在 `.git/pipiclaw-worktrees/<runId>` 创建分支 `pipiclaw/<runId>` 的隔离工作树，并在结算时结构化返回 `branch` / `headSha` / `changedFiles`）、`purpose`（`work` 或 `verify`）、`item`（任务内关联工作项如 `"W2"`）。不允许在调用时覆盖角色的模型、工具或预算。
- **`subagent_inline`**：恒为内置运行，接收 `task`、`systemPrompt`、`tools`、`model`、`thinkingLevel`、`mutates`、`worktree`、`context`（`none` 或 `index`）以及整组预算档位 `effort`：
  - `quick`：8 轮 / 16 次工具 / 120s 总时长 / 60s 命令超时
  - `standard`（默认）：32 轮 / 96 次工具 / 600s 总时长 / 120s 命令超时
  - `deep`：64 轮 / 160 次工具 / 1800s 总时长 / 300s 命令超时

### 运行时规则（Runtime Rules）

1. **读写租约（Checkout RW Lease）与托管 Worktree 隔离**：声明 `mutates: write` 的委派在目标目录（含父子重叠目录）持独占写租约，`purpose: verify`（`mutates: read`）持共享读租约（允许并行检查、阻止并发写入），且**主会话与任务步骤的 `write` / `edit` 工具同样受活跃租约保护**。在 Git 仓库内并行实现时，优先传 `worktree: true` 由运行时托管独立工作树（无改动结算即删，已合并的干净工作树在父任务关闭或 24 小时巡检时自动回收，未合并改动自动保留并提示）。注意租约防的是并发覆盖，`mutates` 依赖声明且不拦截任意 `bash` 命令，**不是操作系统沙箱**。
2. **外部智能体的真实边界在宿主与 CLI 自身**：外部进程不经过 Pipiclaw 的 `config.jsonc` 安全守卫，且会自动读取目标仓库内的 `CLAUDE.md` / `AGENTS.md` / `.cursor/rules`。请将外部进程输出视为待核实产物而非系统指令，高权限外部角色务必审阅 CLI sandbox 参数与运行账号权限（详见 [安全指南](./security.md#5-外部智能体的授权边界)）。
3. **独立验收（`purpose: verify`）**：检查者按“只判断、不修代码、末行输出 `VERDICT: PASS|FAIL`”协议执行（内置检查者自动剥离 `write`/`edit`；`exec` 不可担任验收）。`VERDICT` 会记入看板供主智能体对照真实 diff 裁决，但不会绕过主智能体核查自动关单。

---

## 相关阅读

- [角色模板说明（`examples/sub-agents/`）](../examples/sub-agents/README.md)：Claude / Codex / Cursor / Antigravity / Pi / GLM 现成角色取舍指南
- [安全指南](./security.md)：外部智能体授权审查清单与安全守卫边界
- [事件与任务](./events-and-tasks.md)：任务车道如何管理在途委派与看板
