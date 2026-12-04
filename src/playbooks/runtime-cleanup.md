---
name: runtime-cleanup
description: 清理工位/工作区积压：红线、轻/标/深三级策略与合规执行。
order: 12
---

# 工位与工作区清理指南

当用户要求清理 `workspace/` 或工位积压文件、释放磁盘空间，或你被要求盘点磁盘占用时读取。各目录归属与自动维护规则详见 [文件地图与存放规范](runtime-files.md)。

## 核心原则与权限边界

1. **先盘点、后分级、再确认、最后删**：任何清理都必须先只读扫描实际占用，核实活跃状态，严禁凭猜测盲删。
2. **默认只清当前工位**：以 `<runtime_turn_context>` 给出的 `<deskDir>` 为默认范围。只有用户明确要求清理整个 `workspace/` 或指定其他工位时，才扫描并汇报其他工位（含已归档或遗留工位），未经确认不跨工位删除。
3. **授权档位控制**：
   - 用户只说“帮我清理一下空间”未指定级别 → 先盘点并按**轻度 / 标准 / 深度**三档列出候选清单与预计释放量，请用户选择档位或勾选项目。
   - 用户明确指定“做轻度清理” → 轻度项在逐项通过活跃状态核查后可直接执行，完成后汇报明细。
   - 涉及**标准级中的散落草稿/副本、`output/` 历史输出、`inbox/` 用户附件**，以及**全部深度级项目** → 必须先给出具体清单、修改时间和不可逆影响，获得用户明确确认后再删。
4. **`workspace/` 与 `state/` 权限边界**：Pipiclaw 仅清理 `workspace/` 内可合法访问的文件。`~/.pipiclaw/state/`（如 `state/search-index/*.sqlite` 删后可自动重建、`state/logs/`、`state/webapi/`、第三方缓存目录）以及 App Home 下的配置文件与 `backups/` 归部署者所有，受 `path-guard` 保护。盘点时若发觉主要占用在 `state/` 或 `backups/`，如实告知用户并提供部署者侧建议，**绝不越权删除**。

## 绝对红线（任何级别禁止直接删除）

以下文件与目录维系运行时一致性、记忆或未完结工作，**无论用户要求哪种级别都不得直接删除**：

- **身份与配置元数据**：`workspace/` 下的 `SOUL.md`、`AGENTS.md`、`MEMORY.md`、`ENVIRONMENT.md`、`CHANNELS.md`、`desk-bindings.json`、`skills/`、`sub-agents/`、`.pipiclaw/security.log`；工位下的 `desk.json`、`.locks/`。
- **记忆与反思状态**：工位 `memory/`（含 `.tombstones.jsonl`）与生成的 `MEMORY.md`（删记忆只走 `memory_forget`）、`journal/`（体积小且是长期事实日志）、`.memory-work/`（含待消费边界反思 `<conv>/*.json` 与任务摘要水位线 `tasks.json`）。
- **活跃任务与未闭环队列**：`tasks/<id>.md`、`tasks/<id>.jsonl*`、`tasks/<id>.experiments.jsonl`（进行中/暂停中任务）；`tasks/.closing/`（原子归档提交记录）；`tasks/.delivery/`（待投递汇报与关单回执）；活跃或关单中任务对应的 `tasks/.sessions/<id>.jsonl` 与 `work/<activeTaskId>/`；`events/*.json`（退役事件只走 `event_manage`）。
- **活跃委派、运行中作业与活跃对话**：运行中或未结算委派的 `subagent-artifacts/<runId>/`；运行中异步作业的 `logs/pipiclaw-job-<runningId>.log*`（含 `.exit`/`.ready`/`.meta` 状态控制文件，误删会导致作业无法正常结算）；各频道当前的活跃会话文件（即 `conversations/<conv>/active-session.json` 指向的文件；**若目录下无 `active-session.json`，则 `context.jsonl` 就是当前活跃会话**）以及 `active-session.json` 本身。
- **活资产、被引用文件与未合并改动**：`evolutions/<topic>/`（`evolve` 持续演进活资产）；被活跃 `events/`、`tasks/`、`memory/` 或 `skills/` 引用的本地脚本、配置与数据目录；任何含未提交或未合并改动的 Git worktree（`.git/pipiclaw-worktrees/<runId>` 或 `work/<taskId>/opt-worktree`）。

## 三级清理策略

三级为递进包含关系：**标准包含轻度，深度包含标准**。优先从低风险高收益项开始，不为了省几百 KB 去冒险删关键历史。

### 第一级：轻度清理（Light）—— 可重建缓存、临时环境与零损失残留

*适用场景：日常瘦身。只清已收尾工作留下的纯缓存、可重建依赖/工具和零检索损失的运行时孤儿文件；删后不影响记忆、对话检索或业务产物。*

| 目标 | 判定与安全核查 | 影响说明 |
|---|---|---|
| `<deskDir>/web-cache/` | 整目录内容（含过期 `.json` 与旧版残留 `.txt`）均可清 | 15 分钟网页缓存，需要时自动重抓 |
| 语言/测试/构建缓存 | 工位及已收尾子目录下的 `.pytest_cache/`、`__pycache__/`、`.mypy_cache/`、`.ruff_cache/`、`.cache/`、`.turbo/` 等 | 纯本地缓存，自动重建 |
| 已收尾一次性工作的可重建依赖与工具 | 临时实验或已结项目录里的 `node_modules/`、`.venv/`、`build/`/`dist/`、可重复下载的安装包（`*.whl`/`*.tar.gz`/`*.zip`）。**必查**：确认不属于常驻项目、活跃事件脚本或长期工具环境 | 需要时可通过包管理器或重新下载恢复 |
| 调试快照 `conversations/*/last_prompt.json` | 仅 `PIPICLAW_DEBUG=1` 留下的调试转储，可清 | 无业务影响 |
| 干净已合并的过期 Git worktree | 先核对 `git status` 与分支合并状态，确认无未提交/未合并改动，再用 `git worktree remove <path>` 清理 | 仅回收工作树副本，保留已合并提交 |
| 已归档任务的纯中间目录 `<deskDir>/work/<id>/` | **三查**：① `tasks/<id>.md` 不存在；② `tasks/.closing/<id>.json` 不存在；③ 核实目录内仅为过程抓取/草稿/发送日志，且最终产物已交付或另存（特别适合周期任务高频生成的 `work/` 子目录） | 释放中间素材占用；任务摘要仍在 `tasks/archive/` 与 `journal/` |
| 旧版遗留的已归档任务孤儿会话 `tasks/.sessions/<id>.jsonl` | **三查**：① `tasks/<id>.md` 不存在；② `tasks/.closing/<id>.json` 不存在；③ `tasks/.delivery/` 中无该 `taskId` 的待投递记录 | **零检索损失**（新版归档本就会自动删除它，且它不进入 `session_search` 索引）；老工位常可一次释放数十 MB |

### 第二级：标准清理（Standard）—— 含轻度 + 过期日志、委派轨迹、草稿副本与附件

*适用场景：运行数周至数月后的常规维护。清理已失去排查价值的日志、体积庞大的委派原始轨迹、过时草稿副本和已处理附件；不影响记忆、归档任务与主对话历史。*

| 目标 | 判定与安全核查 | 影响说明 |
|---|---|---|
| `<deskDir>/logs/` 过期日志 | 先调 `job op=list` 排除所有运行中作业；保留最近数天日志，清理较早的 `pipiclaw-bash-*.log`、已结束旧作业的 `pipiclaw-job-<id>.log`（连同其 `.exit`/`.ready`/`.meta` 旁车文件）以及已收尾工作的自建调试日志 | 失去历史命令/作业完整输出，不影响运行中作业与当前状态 |
| 已结算委派轨迹 `subagent-artifacts/<runId>/` | **三查**：① 核对 `subagent_list` 确认已结算（非 `running`）；② 确认不再需要 `follow_up`；③ 确认无未合并 `.worktree.json`。<br>**两步策略**：优先仅删体积占比 95%+ 的 `events.jsonl`、`stderr.log`、`prompt.txt`、`system-prompt.txt`（保留轻量的 `output.md` 便于回看）；超过一定时间（如 >7 天）且父任务已归档的目录可整目录清理 | 删轨迹后无法再看原始流式事件；整目录删后 `/subagents output <runId>` 将无原文，但 `subagent-runs.jsonl` 仍留存摘要 |
| 自动轮转历史副件 | `memory-review.jsonl.1`、`subagent-runs.jsonl.1`（只删 `.1`，不动当前写入的 `.jsonl`） | 仅少一半早期审计记录，影响极小 |
| 散落草稿、旧版副本与中间输出 | `<deskDir>/` 根目录与 `output/` 中已被终版替代的草稿、历史邮件副本（`.eml`/`.mime`）、一次性基线快照与已发送压缩包。**必查**：先搜 `events/`、`tasks/`、`memory/` 确认无活跃引用，再**逐项列路径/日期/用途请用户确认** | 防止误删用户还想保留的终版产物或自动化依赖 |
| 过期入站附件 `<deskDir>/inbox/` | 早期用户发送的图片、PDF、文档与超长文本原文。核实对应需求已完结且无活跃任务引用后，**列出文件名、大小与日期请用户确认** | `inbox/` 可能是钉钉附件的唯一本地副本，删后 `log.jsonl` 的图片相对路径将失效 |

### 第三级：深度清理（Deep）—— 含标准 + 旧会话、归档任务与废弃工位

*适用场景：长期运行后空间紧张、且用户明确接受裁减冷历史检索面。**本级所有项均不可逆，必须先给明细与检索影响说明，经用户明确确认后再删**。*

| 目标 | 判定与安全核查 | 影响说明 |
|---|---|---|
| 旧聊天会话 `conversations/<conv>/*.jsonl` 及 `log.jsonl.1` | **四查**：① 读取 `active-session.json`（无则锁定 `context.jsonl`），**严格排除当前活跃会话**；② 检查 `.memory-work/<conv>/` 无待消费 `*.json`（确保边界反思已提炼进 `memory/` 和 `journal/`）；③ 建议保留最近 14–30 天或最近若干份会话，仅清更早的非活跃 `.jsonl`（含已被 `active-session.json` 取代的旧 `context.jsonl`）与 `log.jsonl.1`；④ 告知检索影响 | `memory/` 与 `journal/` 完好保留，但被删旧会话无法再 `/switch` 切回，也无法被 `session_search` 搜到（FTS5 下次同步会自动清理已删索引） |
| 长期闲置的 `conversations/webapi-*` 会话 | **严禁删除当前正在对话的频道目录**，且**严禁手工修改 `desk.json` 或 `desk-bindings.json`**；仅清理长期无活动的旧 `webapi-*` 目录内的会话文件（或经确认后清理整个闲置目录） | 释放大量一次性 TUI/Web API 会话碎片，不影响其他频道 |
| 陈旧或重复的归档任务 `tasks/archive/` | **三查**：① `tasks/.delivery/` 中无指向该 `taskId` 的待投递项（尤其是 `receipt`）；② `.memory-work/tasks.json` 水位线已越过该任务归档时间；③ 优先清理高频周期任务（如每日简报）的陈旧历史实例，保留近期实例与重要一次性项目归档（同任务 `.md`/`.jsonl*`/`.experiments.jsonl` 成组清理） | 被删任务将从 `session_search` 消失，但 `journal/` 中已留存摘要 |
| 彻底闲置/已归档的旧工位 `workspace/desk-<old>/` | 仅用户明确要求清理跨工位空间时评估。核对 `desk-bindings.json` 无绑定、无活跃任务、`tasks/.delivery/` 为空、无启用事件；建议先让用户确认是否 `/desk archive` 留档或彻底移除，二次确认后再删 | 整个工位的记忆、日记、会话与文件永久移除 |

## 四步安全执行流程

### 1. 只读盘点与活跃状态采集
先用只读命令摸清真实占用大头，不要凭印象猜哪里占空间：
- 用 `du -sh <deskDir>/* <deskDir>/.[!.]*`（必要时下钻 `conversations/`、`subagent-artifacts/`、`tasks/`、`work/`、`output/`、`inbox/`）按大小排序；若 `cwd` 是 Git 仓库，顺带执行 `git worktree list` 排查滞留在目标仓库 `.git/pipiclaw-worktrees/` 或 `work/<taskId>/opt-worktree` 的工作树；
- 调用 `task_list`、`subagent_list`、`job op=list` 获取活跃任务、在途委派与运行中作业；
- 只读检查 `tasks/.delivery/`、`tasks/.closing/`、`conversations/*/active-session.json`、`.memory-work/`（是否有未消费 `*.json` 及 `tasks.json` 水位线）与 `events/` 中引用的本地脚本路径。

### 2. 输出分级方案与影响说明
按**轻度 / 标准 / 深度**分组汇报：每类列出具体路径范围、文件数、估算可释放空间及删除后的影响；同时注明本次保护跳过的红线项。如发现 `state/` 或 `backups/` 占用显著，单独附一句说明归部署者处理。

### 3. 合规执行删除（严守 `command-guard` 规则）
运行时 `command-guard` 会**硬拦截以下高危命令**，切勿使用：
- **禁止** `rm -rf ...`（任何同时含 `-r`/`-R` 与 `-f` 的 `rm`）
- **禁止** `find ... -delete` 与 `find ... -exec rm ...`
- **禁止** `shred` 及对 `*`、`/`、`~`、`.`、`..`、`$HOME` 的递归删除

**合规删除写法**：
- 删除明确文件列表：`rm '/abs/path/file1' '/abs/path/file2'`（大量文件按批次传明确路径）；
- 删除已核实安全的具体子目录：`rm -r '/abs/path/to/specific-subdir'`（**不加 `-f`**，目录必须精确到目标子目录，绝不用通配符）；若因目录内含只读文件（如 `.venv`/`node_modules` 中的只读对象）导致 `rm -r` 失败，先对该明确子目录执行 `chmod -R u+w '/abs/path/to/specific-subdir'` 后再 `rm -r`；
- 清理已合并的 Git worktree：`git worktree remove '/abs/path/to/worktree'`；
- 删除空目录：`rmdir '/abs/path/to/empty-dir'`。

### 4. 清理后复核与汇报
- 再次运行 `du -sh <deskDir>` 核对前后空间对比；
- 用简洁清单向用户汇报：已清理类别与数量、实际释放空间、跳过保留的受保护项（如活跃任务、未合并 worktree、红线目录或 `state/` 边界）；
- 如发现某类周期任务反复把草稿写进根目录或堆积大量 `work/`，顺带给出一句后续防膨胀建议（如归集到 `work/<taskId>/` 或定期执行轻度清理）。
