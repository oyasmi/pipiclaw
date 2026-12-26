---
name: runtime-cleanup
description: 盘点或清理工位空间，删除前读，先核实保护项。
order: 12
---

# 工位与工作区清理指南

当用户要求清理 `workspace/` 或工位积压文件、释放磁盘空间，或你被要求盘点磁盘占用时读取。各目录归属与自动维护规则详见 [文件地图与存放规范](runtime-files.md)。

## 核心原则与权限边界

1. **先盘点，后执行**。只要求盘点时只读，列出占用与候选后停止。删除必须在授权范围内，依据实际占用、用途和活跃状态逐项决定。
2. **只清当前工位**。以 `<runtime_turn_context>` 给出的 `<deskDir>` 为准。用户明确要求盘点整个工作区或其他工位时，只读查看并分开汇报。其他工位的清理从对应工位发起。
3. **授权档位控制**：
   - 用户只说“帮我清理一下空间”未指定级别 → 先盘点并按**轻度 / 标准 / 深度**三档列出候选清单与预计释放量，请用户选择档位或勾选项目。
   - 用户明确指定“做轻度清理” → 轻度项在逐项通过活跃状态核查后可直接执行，完成后汇报明细。
   - 涉及**标准级中的散落草稿/副本、`output/` 历史输出、`inbox/` 用户附件**，以及**全部深度级项目** → 必须先给出具体清单、修改时间和不可逆影响，获得用户明确确认后再删。已有确认覆盖的项目无需重复询问。
4. **`workspace/` 与 `state/` 权限边界**：Pipiclaw 仅清理 `workspace/` 内可合法访问的文件。`~/.pipiclaw/state/`（如 `state/search-index/*.sqlite` 删后可自动重建、`state/logs/`、`state/webapi/`、第三方缓存目录）以及 App Home 下的配置文件与 `backups/` 归部署者所有，受 `path-guard` 保护。盘点时若发觉主要占用在 `state/` 或 `backups/`，如实告知用户并提供部署者侧建议，**绝不越权删除**。

## 绝对红线（任何级别禁止直接删除）

**保护项优先于所有候选表。不得删除保护项，也不得整删包含它们的父目录。** 没有相应工具或查不到活跃状态时，先用现有只读证据核实。仍不能排除风险的项目保留并说明原因，其他已核实项目可继续。

- **身份与配置元数据**：`workspace/` 下的 `SOUL.md`、`AGENTS.md`、`MEMORY.md`、`ENVIRONMENT.md`、`CHANNELS.md`、`desk-bindings.json`、`skills/`、`sub-agents/`；工位下的 `desk.json`、`.locks/`。
- **记忆与反思状态**：工位 `memory/`（含 `.tombstones.jsonl`）与生成的 `MEMORY.md`（删记忆只走 `memory_forget`）、`journal/`（体积小且是长期事实日志）、`.memory-work/`（含待消费边界反思 `<conv>/*.json` 与任务摘要水位线 `tasks.json`）。
- **活跃任务与未闭环队列**：`tasks/<id>.md`、`tasks/<id>.jsonl*`、`tasks/<id>.experiments.jsonl`（进行中/暂停中任务）；`tasks/.closing/`（原子归档提交记录）；`tasks/.delivery/`（待投递汇报与关单回执）；活跃或关单中任务对应的 `tasks/.sessions/<id>.jsonl` 与 `work/<activeTaskId>/`；`events/*.json`（退役事件只走 `event_manage`）。
- **活跃委派、运行中作业与活跃对话**：运行中或未结算委派的 `subagent-artifacts/<runId>/`；运行中异步作业的 `logs/pipiclaw-job-<runningId>.log*`（含 `.exit` 退出码文件，误删会导致作业无法正常结算）；各频道仍在追加的 `log.jsonl`、当前活跃会话文件（即 `conversations/<conv>/active-session.json` 指向的文件；**若目录下无 `active-session.json`，则 `context.jsonl` 就是当前活跃会话**）以及 `active-session.json` 本身。
- **活资产、被引用文件与未合并改动**：`evolutions/<topic>/`（`evolve` 持续演进活资产）；被活跃 `events/`、`tasks/`、`memory/` 或 `skills/` 引用的本地脚本、配置与数据目录；任何含未提交或未合并改动的 Git worktree（`.git/pipiclaw-worktrees/<runId>` 或 `work/<taskId>/opt-worktree`）。

## 三级清理策略

三级为递进包含关系：**标准包含轻度，深度包含标准**。优先从低风险高收益项开始，不为了省几百 KB 去冒险删关键历史。

### 第一级：轻度清理（Light）—— 可重建缓存、临时环境与零损失残留

*适用场景：日常瘦身。只清已收尾工作留下的纯缓存、可重建依赖/工具和零检索损失的运行时孤儿文件；删后不影响记忆、对话检索或业务产物。*

| 目标 | 判定与安全核查 | 影响说明 |
|---|---|---|
| `<deskDir>/web-cache/` | 整目录内容（含过期 `.json` 与旧版残留 `.txt`）均可清 | 15 分钟网页缓存，需要时自动重抓 |
| 语言/测试/构建缓存 | 工位及已收尾子目录下的 `.pytest_cache/`、`__pycache__/`、`.mypy_cache/`、`.ruff_cache/`、`.cache/`、`.turbo/` 等。核实内容确实可重建，不能单凭目录名判断 | 纯本地缓存，自动重建 |
| 已收尾一次性工作的可重建依赖与工具 | 临时实验或已结项目录里的 `node_modules/`、`.venv/`、`build/`/`dist/`、可重复下载的安装包（`*.whl`/`*.tar.gz`/`*.zip`）。**必查**：确认不属于常驻项目、活跃事件脚本或长期工具环境 | 需要时可通过包管理器或重新下载恢复 |
| 调试快照 `conversations/*/last_prompt.json` | 仅 `PIPICLAW_DEBUG=1` 留下的调试转储，可清 | 无业务影响 |
| 干净已合并的过期 Git worktree | 仅在获准移除工作树时，先核对 `git status` 与分支合并状态，确认无未提交/未合并改动，再用 `git worktree remove <path>` 清理 | 仅回收工作树副本，保留已合并提交 |
| 已归档任务的纯中间目录 `<deskDir>/work/<id>/` | **三查**：① `tasks/<id>.md` 不存在；② `tasks/.closing/<id>.json` 不存在；③ 确认任务已归档、无待投递引用，目录内仅为可丢弃的过程材料，且最终产物已交付或另存（特别适合周期任务高频生成的 `work/` 子目录） | 释放中间素材占用；任务摘要仍在 `tasks/archive/` 与 `journal/` |
| 旧版遗留的已归档任务孤儿会话 `tasks/.sessions/<id>.jsonl` | **三查**：① `tasks/<id>.md` 不存在；② `tasks/.closing/<id>.json` 不存在；③ `tasks/.delivery/` 中无该 `taskId` 的待投递记录 | **零检索损失**（新版归档本就会自动删除它，且它不进入 `session_search` 索引）；老工位常可一次释放数十 MB |

### 第二级：标准清理（Standard）—— 含轻度 + 过期日志、委派轨迹、草稿副本与附件

*适用场景：运行数周至数月后的常规维护。清理已失去排查价值的日志、体积庞大的委派原始轨迹、过时草稿副本和已处理附件；不影响记忆、归档任务与主对话历史。*

| 目标 | 判定与安全核查 | 影响说明 |
|---|---|---|
| `<deskDir>/logs/` 过期日志 | 先调 `job op=list` 排除所有运行中作业；保留最近数天日志，清理较早的 `pipiclaw-bash-*.log`、已结束旧作业的 `pipiclaw-job-<id>.log`（连同其 `.exit` 文件）以及已收尾工作的自建调试日志 | 失去历史命令/作业完整输出，不影响运行中作业与当前状态 |
| 已结算委派轨迹 `subagent-artifacts/<runId>/` | **三查**：① 核对 `subagent_list` 确认已结算（非 `running`）；② 确认不再需要 `follow_up`；③ 确认无未合并 `.worktree.json`。<br>**两步策略**：优先仅删体积占比 95%+ 的 `events.jsonl`、`stderr.log`、`prompt.txt`、`system-prompt.txt`（保留轻量的 `output.md` 便于回看）；超过一定时间（如 >7 天）且父任务已归档的目录可整目录清理 | 删轨迹后无法再看原始流式事件；整目录删后 `/subagents output <runId>` 将无原文，但 `subagent-runs.jsonl` 仍留存摘要 |
| 自动轮转历史副件 | `memory-review.jsonl.1`、`subagent-runs.jsonl.1`（只删 `.1`，不动当前写入的 `.jsonl`） | 仅少一半早期审计记录，影响极小 |
| 散落草稿、旧版副本与中间输出 | `<deskDir>/` 根目录与 `output/` 中已被终版替代的草稿、历史邮件副本（`.eml`/`.mime`）、一次性基线快照与已发送压缩包。**必查**：先搜 `events/`、`tasks/`、`memory/` 确认无活跃引用，再**逐项列路径/日期/用途请用户确认** | 防止误删用户还想保留的终版产物或自动化依赖 |
| 过期入站附件 `<deskDir>/inbox/` | 早期用户发送的图片、PDF、文档与超长文本原文。核实对应需求已完结且无活跃任务引用后，**列出文件名、大小与日期请用户确认** | `inbox/` 可能是钉钉附件的唯一本地副本，删后 `log.jsonl` 的图片相对路径将失效 |

### 第三级：深度清理（Deep）—— 含标准 + 旧会话与归档任务

*适用场景：长期运行后空间紧张、且用户明确接受裁减冷历史检索面。**本级所有项均不可逆，必须先给明细与检索影响说明，经用户明确确认后再删**。*

| 目标 | 判定与安全核查 | 影响说明 |
|---|---|---|
| 被替换的历史会话 | 逐频道读取 `active-session.json`（缺省保护 `context.jsonl`，指针异常则跳过），保留指针及当前会话。仅列举能证明已被替换的旧会话文件，确认 `.memory-work/<conv>/` 无待处理反思。建议保留最近 14–30 天及重要历史 | 被删会话将退出检索，不能用 `*.jsonl` 批量删除 |
| 已轮转的频道日志 `conversations/<conv>/log.jsonl.1` | 单独核对历史用途与待处理反思，保留当前 `log.jsonl` | 损失部分原始消息记录 |
| 陈旧或重复的归档任务 `tasks/archive/` | **三查**：① `tasks/.delivery/` 中无指向该 `taskId` 的待投递项（尤其是 `receipt`）；② `.memory-work/tasks.json` 水位线已越过该任务归档时间；③ 优先清理高频周期任务（如每日简报）的陈旧历史实例，保留近期实例与重要一次性项目归档（同任务 `.md`/`.jsonl*`/`.experiments.jsonl` 成组清理） | 被删任务将从 `session_search` 消失，但 `journal/` 中已留存摘要 |

长期闲置的 `conversations/webapi-*` 也按上述规则逐文件检查。整频道或整工位退役交由部署者处理，只列出占用、绑定、未完工作和移除影响。归档或长期无活动都不代表文件可删，不手改 `desk.json` 或 `desk-bindings.json`。

## 四步安全执行流程

### 1. 只读盘点与活跃状态采集
先用只读命令摸清真实占用大头，不要凭印象猜哪里占空间：
- 用 `du -sh <deskDir>/* <deskDir>/.[!.]*`（必要时下钻 `conversations/`、`subagent-artifacts/`、`tasks/`、`work/`、`output/`、`inbox/`）按大小排序；若 `cwd` 是 Git 仓库，顺带执行 `git worktree list` 排查滞留在目标仓库 `.git/pipiclaw-worktrees/` 或 `work/<taskId>/opt-worktree` 的工作树；
- 按当前可用工具查询 `task_list`、`subagent_list`、`job op=list`。任务步骤无 `task_list`，独立请求无委派和作业工具。可查任务文件、归档和队列交叉核实，工具缺失或列表未命中不能证明作业或委派已结束；
- 只读检查 `tasks/.delivery/`、`tasks/.closing/`、`conversations/*/active-session.json`、`.memory-work/`（是否有未消费 `*.json` 及 `tasks.json` 水位线）与 `events/` 中引用的本地脚本路径。

### 2. 输出分级方案与影响说明
按**轻度 / 标准 / 深度**分组汇报：每类列出具体路径范围、文件数、估算可释放空间及删除后的影响；同时注明本次保护跳过的红线项。如发现 `state/` 或 `backups/` 占用显著，单独附一句说明归部署者处理。

### 3. 合规执行删除（严守 `command-guard` 规则）
运行时 `command-guard` 采用**默认放行 + 灾难性高危黑名单**，会硬拦截以下操作：
- **禁止** 对 `/`、`/*`、`~`、`~/*`、`$HOME`、`.`、`..`、`*` 等灾难性目标执行递归 `rm`（如 `rm -r`/`rm -rf`）
- **禁止** 对 `/`、`/*`、`~`、`$HOME` 等根目录执行 `find ... -delete` / `find ... -exec rm`
- **禁止** `shred`（及磁盘擦除、关机、反连等灾难操作）

普通具体子目录的删除不会被拦截，但仍建议保持精确可控的写法：
- 删除明确文件列表：`rm '/abs/path/file1' '/abs/path/file2'`（大量文件按批次传明确路径）；
- 删除已核实安全的具体子目录：`rm -r '/abs/path/to/specific-subdir'`（**建议不加 `-f`**，目录必须精确到目标子目录，绝不用通配符）；失败先核对原因、归属和权限，不递归改权限强删；
- 清理已合并的 Git worktree：`git worktree remove '/abs/path/to/worktree'`；
- 删除空目录：`rmdir '/abs/path/to/empty-dir'`。

### 4. 清理后复核与汇报
- 再次运行 `du -sh <deskDir>` 核对前后空间对比；
- 用简洁清单向用户汇报：已清理类别与数量、实际释放空间、跳过保留的受保护项（如活跃任务、未合并 worktree、红线目录或 `state/` 边界）；
- 如发现某类周期任务反复把草稿写进根目录或堆积大量 `work/`，顺带给出一句后续防膨胀建议（如归集到 `work/<taskId>/` 或定期执行轻度清理）。
