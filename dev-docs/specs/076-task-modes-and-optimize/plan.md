# 076 实施计划：高杠杆任务模式与指标优化运行时

对应设计：[design.md](design.md)

## 给实施 Agent 的执行说明

1. **先读前置文档**：动手前通读 [AGENTS.md](../../../AGENTS.md)、[dev-docs/runtime-playbooks.md](../../runtime-playbooks.md) 与 [design.md](design.md)。
2. **分阶段边界（重要）**：
   - **默认仅实施 Phase 1（阶段 A → 阶段 B → 阶段 C）**，完成后交付 Phase 1 验收记录并停下等待实战反馈与下一步指令；
   - **Phase 2（阶段 D → 阶段 G）** 仅在 Phase 1 经真实工作流验证且明确获批启动后再实施，不要在 Phase 1 中预先向 `TaskFrontmatter` 或 `task_create` 添加半成品过渡字段。
3. **硬红线检查**：
   - 常驻系统提示预算：`ALL_TOOLS` 下 `runtimeAuthoredUnits <= 700`（Phase 1 前基线 `631 / 700`，禁止通过调大 `RUNTIME_PROMPT_TARGET_UNITS` 过关）；
   - `src/playbooks/task-lead.md` 保持 `countPromptUnits <= 800`（基线 `703u`）；
   - 界面与用户文档严格遵循 Spec 053 D4：使用 **标准任务 / 指标优化 / 多路择优 / 持续演进**，不得向用户文案泄露“棘轮 / ratchet / Best-of-N / frontier”等设计词或工具名；
   - Phase 2 严格遵守 Layer DAG：Layer 2 `src/tasks/` 只能依赖 Layer 0–1（含 `Executor`），**禁止**导入 Layer 2 `src/security/` 或 Layer 7 `src/subagents/`；`npm run arch` 必须零新增基线豁免。

---

## Phase 1：零侵入落地「多路择优」与「持续演进」

### 阶段 A：编写与联动 Runtime Playbooks（D1 + D2）

#### A1. 新增 `src/playbooks/task-compete.md`（多路择优）
- [x] 创建 `src/playbooks/task-compete.md`，严格设置 frontmatter：
  - `name: task-compete`
  - `description: 多路择优：并发探索、评审与融合。`（≤ 18u，守住常驻目录预算）
  - `requires-tools: task_create, task_report`（**不加** `event_manage`，保持关闭任务工具时 `withoutTasks` 不含 `task-*`）
  - `order: 73`
- [x] 正文控制在 `450–650u`，按操作顺序覆盖：
  1. **适用判据与立项要点（聊天侧）**：无单一数值公式但值得用 2–4 倍算力换顶尖质量；在 `goal` / `dod` 中明确评判维度、硬约束、多路差异轴、候选数（默认 2–3）与中间目录 `<deskDir>/work/<taskId>/candidates/`。
  2. **防“假多样性”并行委派（任务侧）**：必须显式声明至少一条差异轴（异构外部代理/模型、竞争假设路线或专业视角分工）；禁止同模型同提示词机械复制；写代码的多路必须各自使用托管 Git worktree（相对链接指向 `agent-delegation.md`）。
  3. **去偏评审与“主干吸收式融合”**：所有候选返回后按既定评判维度逐项查证硬伤与证据，不以篇幅判优劣；可按风险派独立只读评审角色挑刺；收官明确选择**唯一主干**并定向吸收他路经验证的局部优势，禁止无主干的平庸拼接。
  4. **验证、汇报与关单**：代码类融合后必须跑完整检查/测试再关单；`task_report` 简述各路差异、选中主干原因、吸收亮点与放弃理由；禁用“执行者/执行器”措辞。

#### A2. 新增 `src/playbooks/task-evolve.md`（持续演进）
- [x] 创建 `src/playbooks/task-evolve.md`，严格设置 frontmatter：
  - `name: task-evolve`
  - `description: 持续演进：活资产、清单与蒸馏。`（≤ 17u）
  - `requires-tools: task_create, task_report`
  - `order: 74`
- [x] 正文控制在 `450–650u`，按操作顺序覆盖：
  1. **适用判据与工位目录约定（聊天侧 & 事件模板）**：针对无绝对终点的长期演进目标；约定工位持久目录 `<deskDir>/evolutions/<topic>/`（小主题可用单文件 `ledger.md`，常规拆 `asset.md` / `backlog.md` / `verifications.md`）；周期触发建议配合 `preAction`（无到期回查项且演进清单无可执行项时返回非 0 静默跳过）；若每次只产消耗品且不改写下轮方向，则用标准周期任务。
  2. **固定四步推进节律（任务侧）**：
     - ① **先验真**：扫描已到期的待回查项，核对事后现实并写回偏差归因（明确遵守“后台任务无 `event_manage`，不写文件绕过”；仅在确实需要精确日期单次提醒时通过 `task_report` 建议聊天侧创建）；
     - ② **剪枝与择优认领**：保持活跃候选软上限 ≤ 15 条，先淘汰低价值/过时项，再按“预期收益/信息增益 × 可验证性”认领本轮预算内可闭环的 1–2 项推进；
     - ③ **更新活资产与刷新清单**：增量改写 `asset.md`（记录现状、结论与置信度，不堆按天流水账），为新延迟判断登记到期回查日，重排 `backlog.md`；
     - ④ **定期“去 Token 化脚本蒸馏”**：账本记录累计轮次，每累计 5 轮（或同类重复消耗 token 的抓取/清洗/核验连续出现 3 次以上）必须认领一次蒸馏动作——把稳定步骤沉淀成带测试的确定性脚本或 `preAction` 传感器，把算力升维到更难的问题。
  3. **汇报与关单**：`task_report` 仅交付本轮实质增量、事后验真纠偏、新增脚本/工具与下轮最高优方向，不复抄整份活资产。

#### A3. 微调现有入口 Playbooks
- [x] `src/playbooks/task-manage.md`：在「创建短而自足的任务」末尾追加简短「模式分流」说明（≤ 60u），引导聊天侧识别“多路择优”时先读 `[多路择优](task-compete.md)`、识别“持续演进”时先读 `[持续演进](task-evolve.md)`。
- [x] `src/playbooks/event-task-template.md`：补充周期性长期积累活资产/演进清单时先读 `[持续演进](task-evolve.md)` 与 `preAction` 空队列跳过建议（若添加任何 ` ```json ` 示例，必须确保通过 `test/playbooks.test.ts:138-164` 的 `parseScheduledEventContent` + `validateScheduledEvent` + `commandGuard` 真实校验）。
- [x] `src/playbooks/task-lead.md`：仅追加 1 行紧凑按需指引（链接 `task-compete.md` 与 `task-evolve.md`），确认更新后 `countPromptUnits(taskLead) <= 800`。

---

### 阶段 B：同步目录、度量、测试与用户文档（D3 + D4）

- [x] `dev-docs/runtime-playbooks.md`：在「当前目录」表格中按 `order` 升序新增 `task-compete.md`（`73`）与 `task-evolve.md`（`74`），门控工具列准确写作 `` `task_create` / `task_report` ``，确保与 `test/playbooks.test.ts:70-81` 机器对账一致。
- [x] `scripts/measure-playbooks.mjs`：在组合测量列表中新增：
  - `["task + compete + delegation", ["task-lead.md", "task-compete.md", "agent-delegation.md"]]`
  - `["task + evolve", ["task-lead.md", "task-evolve.md"]]`
- [x] `test/playbooks.test.ts`：
  - 更新第 61–64 行门控断言：
    - `task_create` → `["task-manage", "task-compete", "task-evolve"]`
    - `task_report` → `["task-lead", "task-verify", "task-recovery", "task-compete", "task-evolve"]`
  - 确认未削弱任何既有断言（`withoutTasks` 仍为 `[]`、`ALL` / `CHAT` / `TASK` 的 `runtimeAuthoredUnits <= 700`、全部相对链接与反引号文件引用有效、`task-lead.md <= 800u`、`copy-md-assets.mjs` 完整复制新文件）。
- [x] `docs/events-and-tasks.md`：
  - 新增简洁一节**「进阶任务用法：多路择优与持续演进」**（链接至 `docs/leverage/006-from-linear-to-compounding.md`），包含：
    1. 标准任务 / 多路择优 / 持续演进的一页选型表；
    2. 两条可直接复制使用的中文对话启动示例；
    3. 工位 `<deskDir>/evolutions/<topic>/` 活台账骨架与 `periodic + preAction` 空队列跳过示例。
- [x] `docs/leverage/006-from-linear-to-compounding.md`：核对全文措辞，确保与定稿后的界面术语（`标准任务` / `指标优化` / `多路择优` / `持续演进`）以及“持续演进在台账内维护到期回查项”保持一致（保留“棘轮”仅作原理阐述，不作为产品名）。

---

### 阶段 C：Phase 1 门禁验证与验收交付

- [x] 运行 `npm run playbooks:measure`，记录每个新增/修改 playbook 的 units 及组合路径 units，核实 `task-lead.md <= 800u`。
- [x] 运行 `npm run check`（`lint` + `typecheck` + `arch` + `deadcode` + `test`）全绿。
- [x] 运行 `npm run build`，核实 `dist/playbooks/task-compete.md` 与 `dist/playbooks/task-evolve.md` 已生成。
- [x] 运行 `npm run eval -- plan --changed-since <baseRef>` 查看受影响的行为评测用例；若环境有模型凭据，运行受影响的 `dev` 用例并记录 run id、结果与归因（无凭据则明确写明“未运行真实模型评测，不等同通过”）。
- [x] 编写 `dev-docs/specs/076-task-modes-and-optimize/acceptance.md` 的 Phase 1 验收章节（记录实测 units、常驻 `runtimeAuthoredUnits` 数值、`npm run check` 与 `eval plan` 证据），并将 `dev-docs/specs/README.md` 中 `076` 状态更新为“Phase 1 已实施，待实战验证后推进 Phase 2”。

---

## Phase 2：统一 `TaskMode` 与「指标优化（`optimize`）」运行时 MVP

> **启动前提**：Phase 1 已完成实战验证并收到明确启动指令。实施时严格遵守 Layer DAG（见 [design.md §7](design.md#7-模块边界与-layer-dag-合规核查)）。

### 阶段 D：Layer 2 纯领域模块与任务契约（D6 + D7 + D8 + D10）

#### D1. 模式类型与 Frontmatter 持久化
- [x] `src/tasks/frontmatter.ts`：
  - 新增 `TaskMode = "standard" | "optimize" | "compete" | "evolve"`、`OptimizeDirection = "min" | "max"`、`OptimizeIncumbent`、`TaskOptimizationState` 及 `taskModeLabel(mode)`（单一中文标签源：`指标优化` / `多路择优` / `持续演进`，`standard` 返回 `标准任务`）；
  - `TaskFrontmatter` 新增可选 `mode?: TaskMode`、`optimization?: TaskOptimizationState`；更新 `FIELD_ORDER`、`parseTaskFrontmatter`、`normalizeTaskFrontmatter` 与 `renderTaskFrontmatter`（归档态保留 `mode` 与 `optimization` 摘要以便回溯）。

#### D2. 立项纯校验与差异化关单门禁
- [x] `src/tasks/contract-input.ts`：
  - `TaskCreateInput` 新增可选 `mode?: TaskMode` 与 `optimize?: OptimizeCreateInput`；
  - 在 `validateTaskContractInput` 中做纯结构与数值范围校验（`optimize` 仅允许配合 `mode === "optimize"`；`evalCommand` 非空、`direction` 为 `"min" | "max"`、`immutablePaths` 非空且为无 `..` 的相对路径、`mutablePaths` 同样规范化、`minDelta >= 0`、`maxPlateau` 2–10、`maxPivots` 0–2、`evalTimeoutSec` 5–600；`optimize` 允许省略传统 DoD checklist，其余模式仍校验 DoD checklist）。
- [x] `src/tasks/contract.ts`：
  - 扩展 `renderStandardTaskBody`（或按模式渲染骨架）：`optimize` 渲染 `## Goal`、`## Objective & Constraints` 与 `## Eval Contract`；
  - 扩展 `assertTaskAcceptance(content, fields?)`：`optimize` 不要求勾选 `## DoD`，转为要求 `fields?.optimization?.incumbent !== undefined`（工作树干净与 `HEAD === incumbent.sha` 校验在异步 `assertCompletable` 中执行）。

#### D3. 双通道标准 JSON 评测模块（新增）
- [x] 创建 `src/tasks/optimize-eval.ts`（Layer 2，仅导入 Layer 0–1）：
  - 实现 `parseOptimizeEvalOutput(fileText, stdout)`：优先解析 `PIPICLAW_EVAL_OUTPUT` 文件全文，否则解析 `stdout` 最后一个非空行；校验 `pass: boolean`、`pass === true` 时 `score` 为有限数字、`metrics` 扁平键值（≤ 16 键）、`feedback` 截断 ≤ 1,000 字；
  - 实现 `runOptimizeEval(executor, options)`：注入 `PIPICLAW_EVAL_OUTPUT` / `PIPICLAW_TASK_ID` / `PIPICLAW_OPT_ROUND`，强制 `evalTimeoutSec` 超时，执行后清理临时输出文件，返回区分 `passed` / `failed_gate` / `eval_error` 的结构化结果。

#### D4. 独立 Git Worktree 与不可变边界校验（新增）
- [x] 创建 `src/tasks/optimize-git.ts`（Layer 2，通过参数接收 `Executor`，**绝不导入 `src/subagents/`**）：
  - `prepareOptimizeWorktree(executor, { deskDir, taskId, repoDir })`：校验合法 Git 仓库、读取 `repoRoot` 与 `baseHead`、创建独立分支 `pipiclaw/opt/<taskId>` 与工作树 `<deskDir>/work/<taskId>/opt-worktree`（原仓库只读不改）；
  - `snapshotImmutableHashes(worktreePath, immutablePaths)`：展开文件/目录并校验无 symlink 越出 worktree 根，计算每文件 SHA-256；
  - `verifyOptimizeBoundaries(executor, worktreePath, incumbentSha, baselineHashes, mutablePaths?)`：复核全部 `immutablePaths` SHA-256 与可选 `mutablePaths` 白名单（核查 `git status --porcelain` 与 `git diff --name-only`），越界抛 `RecoverableToolError`；
  - `commitOptimizeKeep(executor, worktreePath, taskId, round, score)` 与 `revertOptimizeWorktree(executor, worktreePath, incumbentSha)`（`git reset --hard` + `git clean -fd`）；
  - `verifyOptimizeCleanAtIncumbent(executor, worktreePath, incumbentSha)` 与 `finalizeOptimizeWorktree(executor, state)`（有优化 commit 则保留并返回 `RetainedWorktreeInfo`，无有效 commit 且干净则移除 worktree 并删除空分支）。

#### D5. 权威实验账本与纯状态转移（新增）
- [x] 创建 `src/tasks/optimize-ledger.ts`（Layer 2）：
  - 定义 `OptimizeBaselineRecord` 与 `OptimizeTrialRecord`；提供 `optimizeLedgerPath(deskDir, id)`、`optimizeArchiveLedgerPath(deskDir, id)`、`appendOptimizeRecord`、`readOptimizeLedger`、`renderOptimizeSummaryForBrief(records, limit = 8)`；
  - 实现纯函数 `applyOptimizationTrial(state, trial)`：计算 `meetsMinDelta`、`meetsTarget`、更新 `incumbent`/`trials`/`plateau`/`pivots`/`pivotPending`/`targetReached`，并明确返回下一步指示（`kept` / `reverted` / `pivot_required` / `target_reached` / `eval_error`）。

#### D6. 平台期与评测异常守卫 + 原子归档
- [x] `src/tasks/state.ts`：
  - `GuardBreach` 扩展 `"plateau" | "eval_error"`；
  - `checkGuards(fields, records, optimizeTail?)` 增加：① `optimization.plateau >= optimization.maxPlateau && optimization.pivots >= optimization.maxPivots` → `breach: "plateau"`；② 最近连续 3 次实验均为 `eval_error` → `breach: "eval_error"`。
- [x] `src/tasks/store.ts`：在 `resumeTask` 恢复暂停的 `optimize` 任务时，重置 `optimization.plateau = 0` 并清除旧 `eval_error` 阻塞（通过新 checkpoint 持久化），防止恢复后立刻二次触发同守卫。
- [x] `src/tasks/archive.ts`：扩展 `ArchiveCommit` 可选字段 `experiments?: { sha256: string }`，在 `commitTaskArchive` / `finishCommit` / `recoverTaskArchives` 中原子校验并归档 `tasks/<id>.experiments.jsonl` → `tasks/archive/<id>.experiments.jsonl`。
- [x] `src/tasks/control.ts`：`TaskSessionContext` 新增 `mode: TaskMode`。

---

### 阶段 E：工具面、安全守卫、TaskLane 接线与渲染（D6 + D9 + D11 + D12）

- [x] `src/tools/contract/details.ts`：`ToolDetailsKind` 新增 `"task_trial"`。
- [x] `src/tools/contract/presentation.ts`：`DESCRIBERS` 新增 `task_trial` 的中文一行进度标签（如 `评测实验：...`）。
- [x] `src/events/validation.ts`（Layer 6）：若模板 `task.optimize` 存在，对 `evalCommand` 执行 `guardCommand(evalCommand, commandGuardConfig)`。
- [x] `src/tools/task-manage/schema.ts` & `types.ts`：
  - `taskCreateSchema` 新增极简可选 `mode` 与 `optimize` 对象；
  - 新增 `taskTrialSchema`（仅 `{ hypothesis, changeSummary }`）。
- [x] `src/tools/task-manage/create.ts`：
  - 当 `input.mode === "optimize"` 时：用 `guardCommand` 校验 `evalCommand`、用 `guardPath` 校验目标 `repoDir` 写权限、调用 `prepareOptimizeWorktree` 与 `snapshotImmutableHashes`、初始化 `TaskOptimizationState` 并在立项时写入 `experiments.jsonl` 的 `baseline` 哈希记录（失败时清理半建 worktree，不留孤儿目录）。
- [x] 新增 `src/tools/task-manage/trial-tool.ts`（Layer 8）：
  - 持 `withTaskMutation` 锁执行：验证任务处于 `mode === "optimize"` → `guardCommand` 复核 `evalCommand` → `verifyOptimizeBoundaries` → `runOptimizeEval` → `applyOptimizationTrial` → 执行 Keep/Revert → 追加 `experiments.jsonl` → `commitTask` 更新 `frontmatter` 与 checkpoint → 返回高信号紧凑文本（含是否刷新最优、较基线差值、诊断 `feedback`、以及命中 `PIVOT_REQUIRED` 或 `TARGET_REACHED` 的明确动作提示）。
- [x] `src/tools/task-manage/shared.ts`：`assertCompletable` 对 `mode === "optimize"` 增加 `verifyOptimizeCleanAtIncumbent` 异步校验，防止带着未回滚脏改动关单。
- [x] `src/tools/task-manage/factory.ts` & `src/tools/registry.ts`：
  - 导出 `createTaskTrialTool`，在 `TOOL_REGISTRY` 中注册为 `name: "task_trial"`、`enabledBy: (ctx) => ctx.taskSession?.mode === "optimize"`；
  - 确认 `task_trial` **不在** `SUBAGENT_TOOL_NAMES` 与 `REQUEST_SCOPED_TOOL_NAMES` 中。
- [x] `src/runtime/task-step.ts` & `src/runtime/task-close.ts` & `src/runtime/task-lane.ts`：
  - `ensureRunner` / `sessionContextOf` 从持久化任务读取并透传 `mode`；
  - `checkGuards` 传入最近 `experiments.jsonl` 尾部以支持 `eval_error` 守卫；
  - `finishTaskClose` 对 `optimize` 任务调用 `finalizeOptimizeWorktree`，将其结果并入 `retainedWorktrees` 传给完成/取消回执。
- [x] `src/tasks/brief.ts`：
  - 对 `optimize` 任务注入 `<task_optimization>`（当前最优、较基线差、worktree/分支/不可变边界、平台期与破局状态、最近 8 条实验单行摘要）；
  - 当 `pivotPending === true` 时在 `<task_inputs>` 顶部输出 `PIVOT_REQUIRED` 破局提示（指引按 `task-compete.md` 并行探索）。
- [x] `src/tasks/commands.ts` & `src/tasks/receipts.ts`：
  - `/tasks show <id>` 对非 `standard` 模式渲染 `- 模式：<中文名>`，对 `optimize` 渲染当前最优、较基线变化、实验统计、平台/破局状态与优化分支（全部经 `capReply`，严守 Spec 053 单层列表、无工具名、无设计词）；
  - `pausedReceipt` 为 `plateau` 与 `eval_error` 提供具体中文原因与用户可执行下一步；
  - `completedReceipt` 对 `optimize` 补充最终最优分数与相对基线提升。

---

### 阶段 F：Phase 2 Playbook 与用户文档

- [x] 创建 `src/playbooks/task-optimize.md`（`order: 75`，`requires-tools: task_create, task_report`，`description: 指标优化：硬评测、回滚与破局。`，正文 `500–650u`）：覆盖聊天侧 Pre-flight 基准实测、单变量假设、委派外部代理防上下文腐化、收到 `PIVOT_REQUIRED` 时联动 `task-compete.md` 多路破局、达标或暂停收官流程。
- [x] 更新 `src/playbooks/task-manage.md`、`src/playbooks/task-lead.md`（仍 `<= 800u`）、`dev-docs/runtime-playbooks.md`、`scripts/measure-playbooks.mjs`、`test/playbooks.test.ts`（确保 `ALL runtimeAuthoredUnits <= 700`）。
- [x] 更新 `docs/events-and-tasks.md`（补全「指标优化」用法、标准 JSON 评测脚本示例与合入流程）与 `docs/interaction-and-commands.md`（同步 Spec 053 D4 界面用语对照）。

---

### 阶段 G：Phase 2 验证、变异检验与验收

- [x] **单元测试**（遵循默认精简原则，聚焦高风险边界）：
  - `test/optimize-eval.test.ts`（双通道标准 JSON 解析、stdout 混日志、非法 JSON、`eval_error` 分级、`feedback` 截断）；
  - `test/optimize-git.test.ts`（临时真 git 仓库：隔离 worktree、主工作区零污染、SHA-256 `immutablePaths` 篡改拦截、`mutablePaths` 越界拦截、Keep commit、Revert `reset --hard + clean -fd`、收尾保留/清理）；
  - 扩展现有任务状态/归档/文案测试（`applyOptimizationTrial`、`plateau` 自动破局一次 + 二次硬暂停、`experiments.jsonl` 原子归档崩溃恢复、`test/user-copy-shape.test.ts`）。
- [x] **确定性 E2E**（满足 `AGENTS.md` 全部 6 条硬规则，并在用例注释中记录 Mutation Check）：
  - 新增 `test/e2e/deterministic/optimize-task.test.ts`（或扩展 `tasks.test.ts`）：
    1. Round 0 基线 → Round 1 提升 Keep → Round 2 篡改 `immutablePaths` 拒绝且不执行评测 → Round 3 退步 Revert → 验证优化分支 HEAD 停在 Round 1 且用户原目录完全不变；
    2. 连续失败触达 `maxPlateau` 触发 `PIVOT_REQUIRED` 而不暂停 → 再连续失败触达二次 `maxPlateau` 由运行时硬暂停并下发暂停回执；
    3. 跨独立 daemon 进程重启后恢复 `incumbent`、`plateau`、`experiments.jsonl` 并正常完成原子归档。
- [x] **全量门禁**：
  - `npm run playbooks:measure`
  - `npm run check`（`lint` + `typecheck` + `arch` + `deadcode` + `test`）
  - `npm run test:e2e`
  - `npm run build`
- [x] **行为评测与收尾**：
  - 运行 `npm run eval -- plan --changed-since <baseRef>` 并执行受影响 `dev` 用例（记录 run id 与归因）；
  - 补全 `dev-docs/specs/076-task-modes-and-optimize/acceptance.md` 的 Phase 2 验收证据，更新 `dev-docs/specs/README.md` 状态为已实施。
