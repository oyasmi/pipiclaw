# 076：高杠杆任务模式与指标优化运行时（`standard` / `optimize` / `compete` / `evolve`）

| 字段 | 内容 |
| --- | --- |
| 状态 | 已实施（Phase 1 与 Phase 2 均已实施并通过离线门禁与确定性 E2E） |
| 日期 | 2026-12-01 |
| 来源 | 算力复利化实践复盘（见 [006 从线性复制到复利进化](../../../docs/leverage/006-from-linear-to-compounding.md)）与 TaskLane 全链路审查 |
| 前置 | [052 任务 v5：负责人模式](../052-task-lead/design.md)、[053 对外文案](../053-user-facing-copy/design.md)、[064 任务车道](../064-task-lane/design.md)、[069 Prompt 体系与渐进加载](../069-prompt-cache-and-playbooks/design.md)、[071 评测可信度与成本](../071-eval-reliability-and-budget/design.md)、[075 外部 Sub-agent 协作体验](../075-external-agent-ergonomics/design.md) |
| 范围 | **Phase 1（本期立即可实施）**：零运行时侵入落地「多路择优（`compete`）」与「持续演进（`evolve`）」按需 Playbook、立项分流引导与用户实战模板；**Phase 2（Phase 1 实战验证后实施）**：落地统一 `TaskMode` 契约与「指标优化（`optimize`）」一等运行时原语（独立 Git worktree、不可变边界校验、标准 JSON 双通道评测协议、`task_trial` 权威账本、平台期自动破局一次与二次硬暂停） |

---

## 1. 要解决的问题

Pipiclaw 经由 Spec 052 / 064 / 069 / 075 已建成稳固的后台长程任务与多外部代理委派底座：任务可在独立 `TaskLane` 跨小时运行、崩溃无损恢复、按步数与美元硬止损，并能并发调度异构外部代理（Claude Code / Codex / Cursor / Antigravity）。

但在实际长期使用中，现有任务抽象天然把用户引向**线性扩量模式**（探索一两次 → 写 Skill → 定时事件反复跑，跑 100 次产出 100 份独立消耗品），难以把额外投入的算力（token）转化为**单次质量上限跃迁**或**跨周期资产复利**。具体卡点对应以下源码事实：

| 级别 | 问题 | 当前源码事实 | 实际影响 |
|---|---|---|---|
| **P0** | 任务模型单一偏向“满足即停（Satisficing）” | `src/tasks/contract.ts:321-356`（`assertTaskAcceptance`）强制以 `## DoD` 勾选清单作为唯一完结门禁；`src/tasks/frontmatter.ts:45-67` 仅保存通用状态与预算，无基线/最优解/平台期概念 | 有硬指标的优化任务无法持续围绕基线刷高上限；多给 10 倍预算也没有受控的寻优循环可消费 |
| **P0** | 缺少防 Reward Hacking 与防无效空转的运行时守卫 | `src/tasks/state.ts:185-205`（`checkGuards`）仅守 `steps` / `usd` / `idle`（无工具调用）/`timeout` / `error` | 靠提示词自跑优化时，模型遇到连续挫败极易修改测试/放宽阈值刷分，或每步都在调工具改代码却次次失败、一路烧穿 `$20` 预算而不触发 `idle` 守卫 |
| **P0** | 周期任务默认产出消耗品，跨周期状态积累极薄 | `src/tasks/brief.ts:80-108` 仅把上一实例的一段收尾备注/汇报带给下一实例；`src/playbooks/event-task-template.md` 未建立活资产、演进清单与到期核查的工作范式 | 定时任务跑 100 次仍原地重复，且不会把稳定重复步骤蒸馏为确定性脚本或 `preAction` 传感器 |
| **P1** | 异构多外部代理的“多路择优/融合”优势缺少系统化战术引导 | `src/playbooks/agent-delegation.md` 与 `src/playbooks/task-verify.md` 覆盖了“实现 + 核验”与并行分片，但未给出面向无硬指标高难问题的多路差异轴、盲评去偏与主干融合协议 | 用户难以把 Pipiclaw 独有的“多厂商 Coding Agent 并存”优势稳定转化为高难方案/架构/疑难排障的质量跃迁 |
| **P1** | 后台任务无 `event_manage` 权限导致延迟验真闭环断裂 | `src/playbooks/task-lead.md:10` 明确任务无 `event_manage`（有意为之，防后台擅自建定时事件失控） | 若直接让后台任务为每个判断种 `one-shot` 回查事件会撞权限墙且污染 `/events list`；需要与权限模型自洽的延迟验真机制 |

---

## 2. 概念模型与命名（严格对齐 Spec 053）

### 2.1 为什么采用“扁平四模式”而非二级继承树

设计过程中放弃了“普通任务 vs 优化型任务（下分多引擎）”的两级分类方案，原因有三：
1. **避免名实不符**：多路并行做架构方案、长期维护活资产并不完全等同于狭义“优化”；强行给原任务改叫“交付型”又会暗示其他模式不交付。
2. **降低认知与 Schema 成本**：用户和模型只需做一次平级选择（默认即标准任务，零侵入），不必在两级概念与多套分叉表单之间徘徊，也守住 `TOOL_SCHEMA_TARGET_UNITS = 3,000` 约束。
3. **名字自带分流功能**：每个中文名都能让用户在 1 秒内判断适用边界，无需背诵生僻词或机制隐喻。

### 2.2 四种任务模式（`TaskMode`）

| 英文标识 (`mode`) | 界面中文名 | 一句话定义（零解释成本） | 典型场景 | 复利杠杆 |
|---|---|---|---|---|
| `standard`（默认，可省略） | **标准任务** | 目标与验收清单明确，做完即结束 | 功能开发、缺陷修复、明确范围的调研/巡检 | 可靠交付（现有默认行为完全不变） |
| `optimize` | **指标优化** | 有可测硬指标，围绕基线反复试验、保留更优、差就回滚，直到达标或收敛 | 查询/接口性能优化、检索/评测精度提升、构建提速、测试覆盖压降、脚本/参数调优 | **算力换深度**（防刷分、防退化、防空转） |
| `compete` | **多路择优** | 无单一数值指标，多路并行独立攻坚，交叉评审后择优或融合 | 关键架构设计、复杂技术选型、疑难根因排查、高价值报告/关键实现 | **算力换上限**（放大异构模型与竞争假设优势） |
| `evolve` | **持续演进** | 长期目标无终点，每次按预算推进最有价值的一步，持续沉淀活资产与脚本 | 长期技术债/代码质量治理、监控与脚手架建设、持续领域研究台账、工作流去 Token 化 | **算力换资本**（活资产积累 + 延迟验真 + 脚本蒸馏） |

> 对外文档在整体介绍后三种模式时可统称为任务的**“精进模式”**；但在产品字段、斜杠命令与用户界面中永远只有扁平的 `mode`。

### 2.3 界面用语与设计词隔离（Spec 053 D4 增补）

严格区分设计文档词与用户界面词——**“棘轮 / ratchet”、“Best-of-N”、“前沿 / frontier”只留在设计文档与代码注释中，绝不进入用户文案**：

| 概念 | 设计词（仅 spec / 架构 / 注释） | 界面用语（用户可见） | 示例 |
|---|---|---|---|
| `standard` | 满足型任务 / satisficing | 标准任务（常规可省略） | 任务 `export-v2` |
| `optimize` | 棘轮优化 / ratchet loop | 指标优化 | `模式：指标优化` |
| `compete` | Best-of-N / 并行合成 | 多路择优 | `模式：多路择优` |
| `evolve` | 前沿推进 / frontier backlog | 持续演进 | `模式：持续演进` |
| `incumbent` | 当前最优基线 / incumbent | 当前最优 | `当前最优：42.3ms（较基线 -38.2%）` |
| `plateau` | 平台期 / plateau streak | 连续无改进 | `连续无改进：2/4 轮` |
| `pivot` | 自动破局 / auto-pivot | 换方向探索 | `已触发换方向探索（1/1）` |
| `experiments.jsonl` | 实验账本 | 实验记录 | `实验记录：11 轮（保留 4 / 回滚 7）` |

### 2.4 复合使用矩阵

`compete` 复用现有并发 `subagent` 与托管 worktree 机制，天然可作为战术嵌入其他模式：

| 组合 | 触发时机 | 协作方式 |
|---|---|---|
| `optimize` + `compete` | 指标优化连续 `maxPlateau` 轮无改进、首次触发自动破局（`PIVOT_REQUIRED`） | 负责人跳出局部微调，并发派出 2–3 路独立 worktree / 异构代理探索不同大方向，再经同一 `evalCommand` 硬评测择优锁定新基线 |
| `evolve` + `compete` | 持续演进队列中遇到高不确定性的方案/调研项 | 本轮认领该项时按 `task-compete.md` 多路竞争假设查证，收敛结论写回活资产 |
| `evolve` + `optimize` | 持续演进识别出具备明确硬指标的性能/精度瓶颈（Phase 2 就绪后） | 在报告中提议或由聊天侧立项一次专项 `optimize` 攻关，成果合并回活资产 |

---

## 3. 目标、非目标与不变量

### 3.1 目标

1. **分两阶段稳步落地，用实战验证驱动运行时投入**：
   - **Phase 1**：不改任务持久化格式、不膨胀工具 Schema，先通过按需 Playbook、立项引导与实战模板让 `多路择优` 和 `持续演进` 立即可用并接受真实工作检验；
   - **Phase 2**：在 Phase 1 跑通真实样本后，一次性定型统一 `TaskMode` 与 `指标优化（optimize）` 运行时 MVP，不留半成品过渡格式。
2. **运行时守住硬不变量，模型专注提出更好假设**：
   - `optimize` 的不可变边界、评估执行、标准 JSON 解析、Git 保留/回滚、权威实验账本、达标停机与平台期破局/暂停全部由代码确定性执行；
   - `compete` 和 `evolve` 保持极轻的运行时表面，重点通过高质量按需 Playbook 约束差异轴、评审纪律、活资产与蒸馏节奏。
3. **对话式零表单上手**：用户只需用自然语言说明目标、评判方式与预算，不手填内部路径或 JSON；`optimize` 立项前由聊天侧主代理预跑通基准评测。
4. **严格守住 Pipiclaw 预算与架构红线**：
   - 保持 `RUNTIME_PROMPT_TARGET_UNITS <= 700`（当前 `ALL = 631`，余量 69u）；
   - 保持 `task-lead.md <= 800u`（当前 703u）；
   - 严格遵守 12 层单向 DAG（`npm run arch` 零违例、零新增基线豁免）。

### 3.2 非目标

| 不做 | 理由 |
|---|---|
| 用 LLM 主观打分（如 1–10 分）冒充硬指标跑无监督 20–50 轮 `optimize` | 必触发 Goodhart 刷分退化（与 Spec 071 结论一致）；无硬指标的高难任务应走 `compete` 多路择优 |
| 在 Phase 1 提前向 `TaskFrontmatter` / `task_create` 写入临时过渡字段 | 遵循 `AGENTS.md` 不做旧格式迁移/兼容字段纪律；待 Phase 1 验证后再在 Phase 2 一次定型 |
| 给后台任务开放 `event_manage` 权限以自建 `one-shot` 回查事件 | 维持后台任务最小权限边界；`evolve` 改用台账内“待回查项 + 下次唤醒先核验”闭环 |
| 在用户当前工作目录或主分支上直接执行 `git reset --hard` | 极易误删用户未提交工作；`optimize` 强绑定隔离 Git worktree + 任务专属分支 |
| 支持非 Git 目录的目录快照复制回滚 | 本期明确回滚载体统一为 Git，保持实现极简与恢复语义确定 |
| 在 Phase 1/2 同步建设独立 Web 控制台或自动化 Skill 修改守护进程 | Phase 3 在 `optimize` 稳定后可直接将其应用于 `workspace/skills/`（以历史锚点样本集作 `evalCommand`），无需另起炉灶 |

### 3.3 核心不变量（对应 Pipiclaw 设计哲学七问）

- **INV-1（真相落盘与可恢复）**：`optimize` 的当前最优（`incumbent`）、实验轮次、平台期与破局计数落盘于 `tasks/<id>.md` frontmatter（经 `commitTask` 带 checkpoint 同步写入 `tasks/<id>.jsonl`），完整实验轨迹追加于 `tasks/<id>.experiments.jsonl`；进程重启后从文件恢复，不重猜。
- **INV-2（不可变防作弊）**：`optimize` 每次评测前由运行时核验 `immutablePaths` 的 SHA-256 哈希（以及可选 `mutablePaths` 白名单）；任何越界修改均拒绝评测并返回 `RecoverableToolError`，不执行 `evalCommand`。
- **INV-3（隔离零污染）**：`optimize` 全部试错、提交与回滚均发生在独立 Git worktree 的专属分支 `pipiclaw/opt/<taskId>` 上，永不触碰用户原工作区与主分支；`compete` 涉及写代码时强制各路独立 worktree。
- **INV-4（权威评分与噪声隔离）**：`evalCommand` 仅由运行时亲自执行并按双通道标准 JSON 协议解析；`pass === false` 永不刷新最优解；评测进程崩坏/超时/无合法 JSON 记为 `eval_error`，不与业务退步混淆。
- **INV-5（确定性止损与限次破局）**：`optimize` 除沿用 `steps` / `usd` / `idle` / `timeout` / `error` 五道守卫外，确定性执行 `plateau` 计数：首次触达 `maxPlateau` 且 `pivots < maxPivots` 时仅自动触发破局（`pivots += 1`、`plateau = 0`、`pivotPending = true`）；破局后再触达 `maxPlateau` 必硬暂停交给人裁决。无限自动破局在结构上不可表示。
- **INV-6（架构与工具面隔离）**：Layer 2 `src/tasks/` 不导入 `src/security/` 或 `src/subagents/`；`commandGuard` 守卫落在 Layer 6/8；`task_trial` 仅挂载到 `mode === "optimize"` 的任务会话，不暴露给普通聊天、其他模式任务、子代理或无会话请求。
- **INV-7（归档原子性）**：`tasks/<id>.experiments.jsonl` 纳入 `src/tasks/archive.ts` 的 `ArchiveCommit` SHA-256 核验与崩溃恢复，任务关闭时与 `.md`、`.jsonl` 原子归档到 `tasks/archive/`。

---

## 4. 总体分层与数据流

```mermaid
flowchart TD
  U["用户（钉钉 / TUI 对话或 periodic 事件）"] --> C["聊天立项 / 事件模板\ntask-manage.md + event-task-template.md"]
  C -->|"standard（默认）"| M0["标准任务\nGoal + DoD 清单 → 完成即关单"]
  C -->|"Phase 1: compete"| M1["多路择优（Playbook 驱动）\ntask-compete.md\n差异轴并发 subagent + 独立 worktree → 去偏挑刺 → 主干吸收融合"]
  C -->|"Phase 1: evolve"| M2["持续演进（Playbook + 工位活资产）\ntask-evolve.md\n工位 evolutions/<topic>/ → 先到期回查 → 推进高收益项 → 定期脚本蒸馏"]
  C -->|"Phase 2: optimize\n先 Pre-flight 跑通基线"| M3["指标优化（运行时原语 + Playbook）\ntask-optimize.md + 独立 Git worktree\n假设改动 → task_trial(哈希校验+标准JSON评测+Keep/Revert) → experiments.jsonl"]
  M3 -->|"首次触达 maxPlateau\n自动破局 PIVOT_REQUIRED"| M1
  M1 -->|"多路候选回流硬评测"| M3
  M3 -->|"达标 / 二次平台暂停 / 预算耗尽"| R["最终 task_report + 保留分支/最优 diff 交付用户"]
```

---

## 5. Phase 1 详细设计：零侵入落地「多路择优」与「持续演进」

Phase 1 聚焦 **Runtime Playbooks + 测试与度量同步 + 用户实战指南**，不修改 `TaskFrontmatter`、不修改 `task_create` Schema、不引入新工具。

### D1 新增两份按需 Runtime Playbook（含精确预算控制）

当前基线实测（`npm run playbooks:measure` 与 `buildPipiclawSystemPrompt`）：
- `ALL_TOOLS` 常驻 `runtimeAuthoredUnits = 631 / 700`（余量 **69 units**）；
- `CHAT` 实测 `570 / 700`（余量 130u），`TASK` 实测 `565 / 700`（余量 135u）；
- `task-lead.md = 703 / 800`（余量 **97 units**）。

Phase 1 新增两份扁平 Playbook，严格使用短触发描述，合计目录增量为 **33 units**（`631 → 664 / 700`，仍为 Phase 2 的 `task-optimize.md` 预留 36u 空间）：

| 文件 | `order` | `requires-tools` | `description`（严格 ≤ 25 字） | 目录增量 | 正文目标预算 |
|---|---|---|---|---|---|
| `src/playbooks/task-compete.md` | `73` | `task_create, task_report` | `多路择优：并发探索、评审与融合。` | ~17u | `450–650u` |
| `src/playbooks/task-evolve.md` | `74` | `task_create, task_report` | `持续演进：活资产、清单与蒸馏。` | ~16u | `450–650u` |

**门控关键说明**：
- 为什么用 `requires-tools: task_create, task_report` 而**不加** `event_manage`？
  1. `task_create`（聊天立项）与 `task_report`（后台执行）两侧均需查阅各自章节，且在 `test/playbooks.test.ts:48-53` 中，关闭全部任务工具（但保留 `event_manage`）时断言 `withoutTasks.filter(n => n.startsWith("task-"))` 必须为 `[]`；
  2. 正常聊天中 `event_manage` 与 `task_create` 同在，写事件模板时也能直接命中目录或通过 `event-task-template.md` 相对链接读取。

#### `src/playbooks/task-compete.md` 必须包含的核心协议
1. **适用判据与立项要点（聊天侧）**：
   - 适用于无单一客观数值公式、但值得用 2–4 倍算力换顶尖质量的高难工作（架构设计、方案选型、疑难排查、关键实现）；
   - 立项契约中明确：**评判维度与硬约束**、**多路差异轴（至少选一：异构外部代理/模型、竞争假设路线、专业视角分工）**、**候选数 N（默认 2–3，防过度铺开）**、以及最终产物落点（中间候选放 `<deskDir>/work/<taskId>/candidates/`）；
   - DoD 写成可核查清单（各路候选已产出并保存、已完成去偏评审与缺陷核查、终稿已验证并汇报交付）。
2. **防“假多样性”纪律（任务侧）**：
   - 禁止同模型同提示词机械复制 N 份；发给各路代理的任务描述必须体现差异轴，并让各路独立作答、互不见面；
   - 涉及写代码的多路**必须**各自独立托管 Git worktree（见 `agent-delegation.md`），避免共享工作区写锁串行化或互相覆盖。
3. **去偏评审与“主干吸收式融合”**：
   - 全部在途候选返回后，按事先约定的评判维度逐项核查真实证据与硬伤（必要时单派一名独立评审角色只读挑刺），不以篇幅长短判优劣；
   - 明确收官策略：**择优定唯一主干**，仅定向吸收其他路经证据确认更优的局部组件；**禁止无主干的平庸拼接**；
   - 代码类任务融合完成后，必须对最终产物跑完整检查/测试再汇报关单；报告简要列出各路差异、选中主干原因、吸收的亮点与放弃方案的理由。

#### `src/playbooks/task-evolve.md` 必须包含的核心协议
1. **适用判据与工位资产布局（聊天侧 & 事件模板）**：
   - 适用于无绝对终点、需要持续滚雪球积累的长期目标（技术债治理、监控脚本演进、持续领域研究台账）；若每次跑完不更新跨周期活资产、也不改写下一步优先级，则用普通标准周期任务即可；
   - 约定工位级持久目录：`<deskDir>/evolutions/<topic>/`（普通项目代码资产则在目标仓库，但演进账本放此目录），包含 3 份紧凑文件（小主题可合并为 1 份带三小节的 `ledger.md`）：
     - `asset.md`（或结构化 JSON/SQLite）：持续更新的单一活资产，写现状、结论与置信度，不堆按天流水账；
     - `backlog.md`：演进清单，记录候选事项、预期收益/信息增益与状态，**活跃候选软上限 15 条**（超限时必先剪枝淘汰）；
     - `verifications.md`（或 `asset.md` 的「待回查项」小节）：记录需要事后验真的判断、**到期日期**、核查方法与历史校准结论。
   - **立项与周期模板要点**：单次任务仍是预算有界、可干净关单的实例（每次只认领 1–2 个高收益项）；配置周期事件时建议配 `preAction` 零 Token 检查脚本（无到期回查项且演进清单无可执行项时返回非 0 静默跳过）。
2. **四步固定推进节律（任务侧）**：
   - **① 先验真（解决无 `event_manage` 的延迟反馈闭环）**：首先扫描 `verifications.md` 中**已到期的待回查项**，核对现实事实，把“原判断 vs 事后事实 + 偏差归因”写回活资产与清单（不擅自创建事件文件）；
   - **② 剪枝并择优认领**：清理过时/低价值清单项，按“预期信息增益/实际收益 × 可验证性”认领本轮预算内可交付的 1–2 项推进并核验；
   - **③ 更新活资产与新待回查项**：把本轮经核实的增量合并进 `asset.md`，对新的延迟可证判断登记到期回查日，并按新认知重排 `backlog.md`；
   - **④ 定期“去 Token 化蒸馏”**：在账本记录累计轮次，每累计 **5 轮**（或连续出现 3 次以上重复消耗 token 的抓取/清洗/校验步骤时），专门认领一项蒸馏动作——把稳定重复步骤编译成带测试的确定性脚本或 `preAction` 传感器，并把原任务下一步算力升维到更难的问题。
3. **汇报与关单**：`task_report` 只汇报**实质增量、事后验真纠偏、新增工具/脚本与下轮最高优方向**，禁止复抄整份活资产。

### D2 现有入口 Playbook 的极简联动

1. `src/playbooks/task-manage.md`：
   - 在「创建短而自足的任务」末尾增加一小段**“模式分流”**（≤ 60u）：默认建标准任务；用户要求多路方案比选/融合时先读 `[多路择优](task-compete.md)`，要求长期滚动积累活资产/演进清单时先读 `[持续演进](task-evolve.md)`（若提及硬指标反复自动寻优，说明当前先用任务约定实验台账推进，待后续版本原生支持）。
2. `src/playbooks/event-task-template.md`：
   - 补充一句：周期性长期积累活资产与演进清单的工作，先读 `[持续演进](task-evolve.md)` 并尽量配合 `preAction` 空队列跳过。
   - **测试红线**：若在 `event-task-template.md` 中增加 JSON 示例，必须能通过 `test/playbooks.test.ts:138-164` 的 `parseScheduledEventContent` + `validateScheduledEvent` 真实校验（包括 `commandGuard`）。
3. `src/playbooks/task-lead.md`：
   - 仅增加一行紧凑按需引导（≤ 35u，保证 `countPromptUnits(taskLead) <= 800`，当前 703u → ~735u）：
     `契约标明多路择优或持续演进时，首步再读 [多路择优](task-compete.md) 或 [持续演进](task-evolve.md)。`

### D3 目录文档、度量脚本与测试同步

1. `dev-docs/runtime-playbooks.md`：在「当前目录」表中按 `order` 升序补入 `task-compete.md`（`73`）与 `task-evolve.md`（`74`），门控列精确写 `` `task_create` / `task_report` ``（`test/playbooks.test.ts:70-81` 会逐字段解析对账！）。
2. `scripts/measure-playbooks.mjs`：在组合测量数组中追加：
   - `["task + compete + delegation", ["task-lead.md", "task-compete.md", "agent-delegation.md"]]`
   - `["task + evolve", ["task-lead.md", "task-evolve.md"]]`
3. `test/playbooks.test.ts`：
   - 更新第 61–64 行的预期列表：
     - `task_create` → `["task-manage", "task-compete", "task-evolve"]`
     - `task_report` → `["task-lead", "task-verify", "task-recovery", "task-compete", "task-evolve"]`
   - 验证 `withoutTasks` 仍返回 `[]`、`ALL` / `CHAT` / `TASK` 的 `runtimeAuthoredUnits <= RUNTIME_PROMPT_TARGET_UNITS (700)`、相对链接全有效、`task-lead.md <= 800u`。

### D4 用户文档与实战模板

1. `docs/events-and-tasks.md`：
   - 新增简洁一节**「进阶任务用法：多路择优与持续演进」**（链接至 [006-from-linear-to-compounding.md](../../../docs/leverage/006-from-linear-to-compounding.md)），提供：
     - 什么时候选标准任务 / 多路择优 / 持续演进的一页对照；
     - 两条可直接复制的对话启动示例（多路择优异构模型出方案 + 持续演进周期任务）；
     - `<deskDir>/evolutions/<topic>/` 活台账极简骨架与 `periodic + preAction` 空队列跳过示例。
2. `docs/leverage/006-from-linear-to-compounding.md`：
   - 如有必要，微调其中涉及“种 `one-shot` 回查”与术语处，使之与本 spec 定稿的“台账内待回查项”及“标准任务 / 指标优化 / 多路择优 / 持续演进”完全一致。

### D5 Phase 1 → Phase 2 晋升判据

Phase 1 上线后，建议用 2–3 个真实高频工作流（至少包含 1 个多路异构择优任务、1 个跨周持续演进任务）运行收集真实轨迹，核实：
- `task-compete.md` 是否稳定产出差异化多路而非雷同重复，融合后质量是否明显高于单路；
- `task-evolve.md` 的到期回查与去 Token 化脚本蒸馏是否真实发生且未造成台账膨胀；
- 若出现强刚需的硬指标持续优化场景，即正式启动 Phase 2。

---

## 6. Phase 2 详细设计：一等 `TaskMode` 与「指标优化（`optimize`）」运行时 MVP

Phase 2 在 Phase 1 验证基础上，一次性引入扁平 `TaskMode` 契约与 `optimize` 所需的最小运行时原语，不遗留过渡格式。

### D6 统一 `TaskMode` 与持久化契约

1. **类型定义（`src/tasks/frontmatter.ts`）**：
   ```ts
   export type TaskMode = "standard" | "optimize" | "compete" | "evolve";

   export type OptimizeDirection = "min" | "max";

   export interface OptimizeIncumbent {
     round: number;
     score: number;
     sha: string;
     metrics?: Record<string, number | string | boolean>;
   }

   /** 运行时维护的指标优化状态；由 task_trial + commitTask 原子更新（INV-1）。 */
   export interface TaskOptimizationState {
     repoRoot: string;
     worktreePath: string;
     branch: string;
     baseHead: string;
     direction: OptimizeDirection;
     targetScore?: number;
     minDelta: number;
     maxPlateau: number;
     maxPivots: number;
     evalCommand: string;
     evalTimeoutSec: number;
     immutablePaths: string[];
     mutablePaths?: string[];
     /** 基线建立前为空；第 0 轮成功后锁定。 */
     baselineScore?: number;
     incumbent?: OptimizeIncumbent;
     trials: { total: number; kept: number; reverted: number; evalErrors: number };
     plateau: number;
     pivots: number;
     /** 首次触达平台期触发破局后置 true，直到刷新 incumbent 或完成破局轮。 */
     pivotPending?: boolean;
     targetReached?: boolean;
   }
   ```
   - `TaskFrontmatter` 新增可选字段 `mode?: TaskMode`（省略时解析为 `"standard"`，向后完全兼容）与 `optimization?: TaskOptimizationState`（仅 `mode === "optimize"` 时存在）。
   - `FIELD_ORDER` 固定追加 `"mode"`, `"optimization"`，保持 diff 确定性。

2. **创建入参校验（`src/tasks/contract-input.ts` & `src/tools/task-manage/schema.ts`）**：
   - `TaskCreateInput` 新增可选：
     - `mode?: TaskMode`（默认 `"standard"`）；
     - `optimize?: OptimizeCreateInput`（仅 `mode === "optimize"` 必填，其他模式传入时拒绝并报 `RecoverableToolError`）：
       - `evalCommand: string`（必填，非空）
       - `direction: "min" | "max"`（必填）
       - `immutablePaths: string[]`（必填，至少 1 项，防止空防护；规范化为相对仓库根路径，拒绝 `..` 越界）
       - `mutablePaths?: string[]`（可选白名单，相对仓库根路径）
       - `repoDir?: string`（可选，默认当前 desk `cwd`）
       - `targetScore?: number`（可选达标值）
       - `minDelta?: number`（可选，默认 `0`，须 `>= 0`）
       - `maxPlateau?: number`（可选，默认 `4`，范围 `2–10`）
       - `maxPivots?: number`（可选，默认 `1`，范围 `0–2`）
       - `evalTimeoutSec?: number`（可选，默认 `120`，范围 `5–600`）
   - **安全校验分层（INV-6，严守 Layer DAG）**：
     - `src/tasks/contract-input.ts`（Layer 2）只做纯结构/范围校验，**绝不导入 `src/security/`**；
     - `src/tools/task-manage/create.ts`（Layer 8）与 `src/events/validation.ts`（Layer 6）在准入时调用 `guardCommand(evalCommand, securityConfig.commandGuard)` 和 `guardPath(repoDir, "write", securityContext)`；被拦截时直接抛出 `GuardBlockedError`（用户必须知情）。

### D7 独立 Git Worktree 托管与不可变边界校验（`src/tasks/optimize-git.ts`）

位于 Layer 2，通过参数接收 Layer 1 `Executor`（不导入 Layer 7 `src/subagents/worktree.ts`）：

1. **隔离初始化（`prepareOptimizeWorktree`）**：
   - 在 `createTask` 或任务第 0 轮初始化时校验 `repoDir` 是合法 Git 仓库并解析 `repoRoot` 与当前 `baseHead`（`git rev-parse HEAD`）；
   - 创建专属分支 `pipiclaw/opt/<taskId>` 与独立工作树 `<deskDir>/work/<taskId>/opt-worktree`（`git worktree add -b pipiclaw/opt/<taskId> <worktreePath> <baseHead>`）；
   - 用户的原始工作目录与当前分支全程只读不改（INV-3）。
2. **不可变路径 SHA-256 基线与每次评测前校验**：
   - 初始化时对 `immutablePaths`（支持文件与目录递归展开）计算真实文件内容 SHA-256，持久化写入 `tasks/<id>.experiments.jsonl` 的 `kind: "baseline"` 首条记录（或伴生基线字段）；
   - 每轮评测前确定性核验：
     1. 逐项重算 `immutablePaths` 的真实路径（拒绝 symlink 指向仓库外）与 SHA-256，任何缺失、新增或内容变化 → 抛出 `RecoverableToolError`，提示修改了不可变路径并要求先还原；
     2. 若设置了 `mutablePaths`，检查 `git status --porcelain` 与 `git diff --name-only <incumbent.sha>`，任何落在白名单之外的改动路径 → 抛出 `RecoverableToolError` 要求还原。
3. **原子 Keep / Revert**：
   - **Keep**：先执行 `git add -A`（如存在 `.gitignore` 尊重之），再 `git commit -m "opt(<taskId>): round <n> score=<score>"` 得到新 `sha`；若无文件改动却声称试错（round > 0）→ 明确返回 `RecoverableToolError`（第 0 轮基线允许干净树）；
   - **Revert**：执行 `git reset --hard <incumbent.sha>` + `git clean -fd`，确保工作树恢复至上一最优提交且无残留脏文件。
4. **收尾与回收**：
   - 任务关闭或取消时，若分支 `HEAD !== baseHead`（存在已锁定优化成果），保留分支与 worktree 路径，并复用 `RetainedWorktreeInfo` 格式在 `completedReceipt` / `cancelledByLeaderReceipt` 中清晰展示分支名、路径与合入建议；若无任何有效提交（`HEAD === baseHead` 且工作树干净），自动 `git worktree remove` 并清理空分支。

### D8 双通道标准 JSON 评测协议（`src/tasks/optimize-eval.ts`）

1. **执行与环境注入**：
   - 运行时在 `worktreePath` 下通过 `Executor` 执行 `evalCommand`（同步超时 `evalTimeoutSec`，执行前在 Layer 8 再次经 `commandGuard` 核验）；
   - 注入环境变量：
     - `PIPICLAW_EVAL_OUTPUT=<临时 JSON 文件路径>`（位于任务工作目录临时位置，每轮唯一，评测结束读取后清理）；
     - `PIPICLAW_TASK_ID=<id>`、`PIPICLAW_OPT_ROUND=<n>`。
2. **标准 JSON 解析与校验**：
   - **通道 1（优先）**：若 `PIPICLAW_EVAL_OUTPUT` 文件存在且非空，对全文做 `JSON.parse`；
   - **通道 2（回退）**：否则取 `stdout` 按行切分后的最后一个非空行做 `JSON.parse`；
   - **协议体定义**：
     ```json
     {
       "pass": true,
       "score": 42.3,
       "metrics": { "p50_ms": 18.1, "p99_ms": 42.3 },
       "feedback": "倒排索引过滤减少 60% 扫描行数；长查询仍占大头"
     }
     ```
   - 校验规则：
     - 顶层必须是纯对象，且 `typeof pass === "boolean"`；
     - `pass === true` 时，`score` 必须为有限数字（`Number.isFinite(score)`）；
     - `metrics` 可选，值限扁平 `number | string | boolean`（最多保留 16 个键）；
     - `feedback` 可选字符串，运行时截断上限 `1,000` 字符防爆上下文。
3. **结果分级（区分业务失败与基础设施故障）**：
   - `pass === true` 且改进满足 `direction` + `minDelta`（`min`: `score <= incumbent.score - minDelta`；`max`: `score >= incumbent.score + minDelta`）→ **`kept`**；
   - `pass === false` 或未达到有效改进门槛 → **`reverted`**（计入 `plateau + 1`）；
   - 超时、命令异常退出且两通道均无合法 JSON、或 JSON 缺必填字段 → **`eval_error`**（**不计入 `plateau`**，回滚还是保留工作区？保留工作区让模型修环境或诊断，但 `trials.evalErrors += 1`，连续 3 次 `eval_error` 触发暂停并附 stderr 尾部告知用户检查评测脚本）。

### D9 专属任务工具 `task_trial` 与权威账本（`src/tasks/optimize-ledger.ts` & `src/tools/task-manage/trial-tool.ts`）

1. **工具暴露边界（零普通会话开销）**：
   - `TaskSessionContext`（`src/tasks/control.ts`）新增 `mode: TaskMode`；
   - `src/tools/contract/details.ts` 的 `ToolDetailsKind` 新增 `"task_trial"`；
   - `src/tools/contract/presentation.ts` 的 `DESCRIBERS` 新增 `task_trial: (args) => "评测实验..."`；
   - `src/tools/registry.ts` 注册 `task_trial`，门控：`enabledBy: (ctx) => ctx.taskSession?.mode === "optimize"`；
   - **绝不加入** `SUBAGENT_TOOL_NAMES` 与 `REQUEST_SCOPED_TOOL_NAMES`（子代理不可绕过负责人自评）。
2. **极简入参 Schema**：
   ```ts
   export const taskTrialSchema = Type.Object({
     hypothesis: Type.String({ description: "What change is being tested and why it should improve the metric." }),
     changeSummary: Type.String({ description: "Concise summary of the concrete edit made in the optimize worktree." }),
   });
   ```
   - 首轮（`incumbent === undefined`）可允许空改动直接跑第 0 轮基线锁定（若立项 Pre-flight 已锁定基线，则直接从第 1 轮开始）；
   - 工具内部持 `withTaskMutation` 串行锁执行：边界校验 → 评测 → Keep/Revert → 追加 `tasks/<id>.experiments.jsonl` → 调用 `commitTask` 原子更新 `frontmatter.optimization` 与 `tasks/<id>.jsonl` checkpoint；
   - `src/tasks/archive.ts` 扩展 `ArchiveCommit`：`experiments?: { sha256: string }`，任务归档时原子核验并搬迁 `<id>.experiments.jsonl` 至 `tasks/archive/<id>.experiments.jsonl`。

### D10 确定性平台期守卫与“自动破局一次”状态机（`src/tasks/state.ts`）

在 `src/tasks/state.ts` 抽离纯函数 `applyOptimizationTrial(state, trialResult)` 与守卫扩展（100% 纯函数可单测）：

```text
if result === "kept":
  incumbent = { round, score, sha, metrics }
  plateau = 0
  pivotPending = false
  if targetScore !== undefined && meetsTarget(score, targetScore, direction):
    targetReached = true

else if result === "reverted":
  plateau += 1
  if plateau >= maxPlateau:
    if pivots < maxPivots:
      pivots += 1
      plateau = 0
      pivotPending = true      // 注入 PIVOT_REQUIRED 信号：强制换方向 / 联动多路择优
    else:
      // checkGuards 下步准入前命中 breach: "plateau"，硬暂停并通知用户
```

- `GuardBreach` 扩展：`"steps" | "usd" | "idle" | "timeout" | "error" | "plateau" | "eval_error"`；
- `checkGuards` 判定：
  - 若 `optimization.plateau >= optimization.maxPlateau && optimization.pivots >= optimization.maxPivots` → 返回 `{ breach: "plateau", reason: "连续 N 轮无改进（已完成 M 次换方向探索），已停下等你确认" }`；
  - 若最近连续 3 条实验记录均为 `eval_error` → 返回 `{ breach: "eval_error", reason: "评测命令连续 3 次异常失败，请检查脚本或环境" }`；
- 用户执行 `/tasks resume <id>`（可选追加预算）恢复时，重置当前 `plateau = 0`（并可按需增加 1 次 `maxPivots` 或保持 `pivots` 计数仅再给一轮段 `maxPlateau` 探索机会），避免恢复后立刻再次被旧 `plateau` 拦截。

### D11 差异化关单门禁与 Pre-flight 基准校验

1. **Pre-flight 基准校验（聊天侧）**：
   - `task-optimize.md` 规定：聊天侧在调用 `task_create(mode: "optimize")` 前，必须先用 `bash` 对当前代码跑通一次 `evalCommand` 验证：① 命令可正常退出并输出合法标准 JSON；② `pass === true` 且能得到初始基线分数；③ 单次耗时在合理预算内；向用户确认目标指标、不可变边界和预算后再建任务。
2. **差异化 `assertTaskAcceptance`（`src/tasks/contract.ts` & `src/tools/task-manage/shared.ts`）**：
   - `standard`：沿用原 DoD 全勾 + Work Items 清零；
   - `optimize`：不强求传统 DoD 勾选列表，改为硬校验：
     1. `optimization?.incumbent` 存在（至少完成基线锁定）；
     2. worktree 当前 `HEAD === incumbent.sha` 且 `git status --porcelain` 为空（防止带着脏工作树关单）；
     3. 无在途委派/作业，且本步已发送最终 `task_report`。
   - `compete` / `evolve`：仍沿用结构化 DoD 勾选门禁（立项契约自动带对应模式 DoD 项），保持统一清爽。

### D12 模型 Brief 浓缩与用户 `/tasks show` 展示

1. **防长循环上下文腐化（`src/tasks/brief.ts`）**：
   - 对 `optimize` 任务，在 `task_brief` 中新增紧凑块 `<task_optimization>`：展示当前 `incumbent`、较基线变化、`worktreePath`、`branch`、`immutablePaths`、`plateau`/`pivots` 状态、以及**最近 8 条 `experiments.jsonl` 的单行浓缩摘要**（附完整文件路径按需 `read`）；
   - 当 `pivotPending === true` 时，在 `<task_inputs>` 顶部注入醒目引导：说明常规路径已达平台期，这是唯一一次自动破局机会，请先读 `task-compete.md` 并采用 2–3 路并行独立 worktree 或异构代理探索新思路。
2. **用户界面渲染（`src/tasks/commands.ts` & `src/tasks/receipts.ts`）**：
   - `/tasks show <id>` 对非 `standard` 模式显示 `- 模式：指标优化 / 多路择优 / 持续演进`；
   - `optimize` 额外展示紧凑中文摘要（全部经 `capReply` 并符合 Spec 053 单层平铺列表约定，不出现工具名或英文内部键）：
     - `- 当前最优：<score>（较基线 <delta> · 第 <round> 轮）`
     - `- 实验记录：共 <total> 轮（保留 <kept> / 回滚 <reverted>）· 连续无改进 <plateau>/<maxPlateau>`
     - `- 优化分支：\`<branch>\`（如已触发破局附“已触发换方向探索 <pivots>/<maxPivots>”）`
   - `pausedReceipt` 对 `plateau` 给出明确下一步：查看当前最优（`/tasks show`）、带新思路发消息继续（`/tasks msg` + `/tasks resume`）或直接收官取消。

### D13 `src/playbooks/task-optimize.md`（Phase 2）

- 元数据：`name: task-optimize`，`order: 75`，`requires-tools: task_create, task_report`，`description: 指标优化：硬评测、回滚与破局。`（约 16u；`ALL` 总计约 `680 / 700`，仍在目标线内）。
- 正文（目标 `500–650u`）覆盖：
  - 聊天侧立项 Pre-flight（确认硬指标、写标准 JSON 评测脚本、先实测基线、锁定不可变边界与预算）；
  - 后台迭代纪律（每轮只改一个变量便于归因；大改动委派给干净上下文的外部代理工作在 `worktreePath` 上，防主会话腐化；严禁触碰 `immutablePaths`）；
  - 收到 `PIVOT_REQUIRED` 时的破局动作（读 `task-compete.md`，以 `incumbent.sha` 为基点并发 2–3 路独立思路或异构模型探索，择优合并进 `worktreePath` 再调用 `task_trial` 硬评测）；
  - 收到 `targetReached` 或决定提前收官时的汇报与关单顺序。

---

## 7. 模块边界与 Layer DAG 合规核查

严格对照 `AGENTS.md` 核心分层表，确认无同层互导、无反向依赖、无新增架构基线豁免：

| 阶段 | 文件 | Layer | 职责 | 依赖（均为严格下层） |
|---|---|---|---|---|
| Phase 1 | `src/playbooks/task-compete.md`（新增） | 2 (`playbooks`) | 多路择优按需手册 | 无 |
| Phase 1 | `src/playbooks/task-evolve.md`（新增） | 2 (`playbooks`) | 持续演进按需手册 | 无 |
| Phase 1 | `src/playbooks/{task-manage,task-lead,event-task-template}.md` | 2 (`playbooks`) | 入口极简分流指向 | 无 |
| Phase 2 | `src/tasks/optimize-eval.ts`（新增） | 2 (`tasks`) | 双通道标准 JSON 解析、结果分级、单轮评测执行 | Layer 0–1 (`shared`, `executor`) |
| Phase 2 | `src/tasks/optimize-git.ts`（新增） | 2 (`tasks`) | 隔离 worktree 创建/提交/回滚/清理、SHA-256 边界核验 | Layer 0–1 (`shared`, `executor`) |
| Phase 2 | `src/tasks/optimize-ledger.ts`（新增） | 2 (`tasks`) | `experiments.jsonl` 读写、浓缩摘要、`applyOptimizationTrial` | Layer 0–1 (`shared`) |
| Phase 2 | `src/tasks/{frontmatter,contract,contract-input,state,store,archive,brief,commands,receipts,control}.ts` | 2 (`tasks`) | `TaskMode`、`plateau` 守卫、差异化关单、归档与渲染 | Layer 0–1 |
| Phase 2 | `src/tools/contract/{details,presentation}.ts` | 3 (`tools-contract`) | `ToolDetailsKind` 与中文进度标签登记 `task_trial` | Layer 0–2 |
| Phase 2 | `src/events/validation.ts` | 6 (`events`) | 校验模板中 `optimize.evalCommand` 过 `commandGuard` | Layer 0–2 (`security`, `tasks`) |
| Phase 2 | `src/tools/task-manage/{schema,create,trial-tool,factory,shared}.ts` & `src/tools/registry.ts` | 8 (`tools`) | `mode`/`optimize` 参数校验、`commandGuard`/`pathGuard` 检查、仅对 `optimize` 暴露 `task_trial` | Layer 0–7 (`security`, `tasks`, `tools-contract`) |
| Phase 2 | `src/runtime/{task-step,task-close,task-lane}.ts` | 12 (`runtime`) | 透传 `TaskSessionContext.mode`、归档时收集保留优化 worktree | 除 `tui` 外各层 |
| Phase 2 | `src/playbooks/task-optimize.md`（新增） | 2 (`playbooks`) | 指标优化按需手册 | 无 |

---

## 8. 测试与验证策略

严格遵循三层测试分工与默认不盲目膨胀用例数的原则：

### 8.1 Phase 1 验证
1. **Playbook 门禁与预算**：`npm run playbooks:measure` 确认 `task-lead.md <= 800u`；`test/playbooks.test.ts` 扩展核对 `task-compete.md` / `task-evolve.md` 目录同步、相对链接有效、工具门控准确且 `ALL runtimeAuthoredUnits <= 700`、`event-task-template.md` 全部 JSON 示例通过真实解析与守卫检查。
2. **全量离线门禁**：`npm run check`（`lint` + `typecheck` + `arch` + `deadcode` + `test`）与 `npm run build`（验证 `copy-md-assets.mjs` 同步复制新 Playbook 到 `dist/playbooks/`）。
3. **行为评测规划**：运行 `npm run eval -- plan --changed-since <ref>`，有凭据时跑受影响的 `dev` 行为用例核实无回归。

### 8.2 Phase 2 验证
1. **单元测试（扩展既有任务单测，新建极精简优化纯逻辑单测）**：
   - `optimize-eval`：双通道标准 JSON 解析（文件优先 / stdout 末行混日志回退 / `pass: false` / 非法 JSON 判 `eval_error` / 截断 `feedback`）；
   - `optimize-git`（真实临时 git 仓库）：隔离 worktree 创建、原工作区零改动、`immutablePaths` SHA-256 篡改拦截、`mutablePaths` 越界拦截、Keep commit 与 Revert 彻底回滚；
   - `state` / `optimize-ledger`：`minDelta` 比较、`targetReached`、`plateau` 首次触达触发 `PIVOT_REQUIRED` 且 `pivots += 1`、二次触达硬暂停、`eval_error` 不误计入 `plateau`、恢复重置；
   - `archive` / `user-copy-shape`：`<id>.experiments.jsonl` 原子归档与崩溃恢复、`/tasks show` 与 `pausedReceipt` 中文形状合规。
2. **确定性 E2E（扩展 `test/e2e/deterministic/tasks.test.ts` 或新增独立 `optimize-task.test.ts`，满足全部 6 条硬规则 + Mutation Check）**：
   - **完整闭环**：建 `optimize` 任务 → Round 0 基线 → Round 1 提升 Keep → Round 2 篡改 `immutablePaths` 被拒 → Round 3 退步 Revert → 验证分支 HEAD 为 Round 1 且用户原目录完全未变；
   - **破局与硬暂停**：连续失败触达 `maxPlateau` 收到 `PIVOT_REQUIRED` 而不停机 → 再连续失败触达第二次 `maxPlateau` 被运行时硬暂停并收到暂停回执；
   - **跨进程崩溃恢复**：中途杀掉 daemon 进程，起新进程重启后 `incumbent`、`plateau`、`experiments.jsonl` 完好续跑并成功归档。
3. **行为评测**：跑 `npm run eval -- plan --changed-since <ref>` 与受影响 `dev` 用例，并视情况补充 1 个离线/dev 行为用例验证 `optimize` 任务立项 Pre-flight 与 `PIVOT_REQUIRED` 破局响应。

---

## 9. 风险与缓解

| 风险 | 影响 | 缓解措施 |
|---|---|---|
| 常驻 Playbook 目录超 `RUNTIME_PROMPT_TARGET_UNITS (700)` | 触发单测失败与提示膨胀 | Phase 1 两条描述控制在 ≤ 33u（总计 ~664u），Phase 2 描述控制在 ≤ 16u（总计 ~680u），绝不提高预算红线掩盖膨胀 |
| 评测脚本存在性能抖动导致噪声误 Keep | `incumbent` 被噪声锁定甚至越跑越差 | 立项引导建议评测脚本内部多次采样取中位数，并支持 `minDelta` 门槛 |
| `evalCommand` 含破坏性命令或绕过安全边界 | 后台周期/循环执行危险命令 | 立项与每次 `task_trial` 执行前均走 `guardCommand`（Layer 6/8），且带墙钟超时上限 |
| 外部代理修改 `worktreePath` 时绕过不可变测试或遗留未跟踪垃圾文件 | Reward Hacking 或污染后续实验 | 运行时对 `immutablePaths` 逐文件做 SHA-256 校验，Revert 时 `git reset --hard` + `git clean -fd` |
| `evolve` 演进清单无限膨胀变成垃圾堆 | 每轮消耗大量 token 读过时条目 | `task-evolve.md` 规定活跃候选软上限 15 条，每轮执行前先验真与剪枝，每 5 轮强制审查去 Token 化脚本蒸馏 |
| `compete` 多路产出同质化或平庸折中 | 花 3 倍成本无质变收益 | `task-compete.md` 强制声明差异轴、独立 worktree、去偏证据挑刺与“选唯一主干 + 定向吸收”收官原则 |
