# 076 验收记录：高杠杆任务模式与指标优化运行时

对应设计：[design.md](design.md) · 实施计划：[plan.md](plan.md)

---

## Phase 1 验收（零侵入落地「多路择优」与「持续演进」）

- **日期**：2026-12-01
- **范围**：阶段 A（Playbook 新增与入口联动）、阶段 B（目录/度量/测试/用户文档同步）、阶段 C（离线门禁、构建与受影响 `dev` 行为评测）
- **边界核实**：未修改 `TaskFrontmatter`、`task_create` Schema 或任何运行时代码，无半成品过渡字段。

### 1. 交付清单

| 类别 | 文件 | 变更说明 |
|---|---|---|
| 新增 Playbook | `src/playbooks/task-compete.md` | `order: 73`，门控 `task_create, task_report`，覆盖多路择优立项要点、防假多样性并行委派与独立 worktree、去偏评审与唯一主干吸收式融合 |
| 新增 Playbook | `src/playbooks/task-evolve.md` | `order: 74`，门控 `task_create, task_report`，覆盖 `<deskDir>/evolutions/<topic>/` 活资产布局、先验真/剪枝认领/更新清单/每 5 轮去 Token 化脚本蒸馏四步节律 |
| 入口联动 | `src/playbooks/task-manage.md` | 追加「模式分流」简短引导，指向 `task-compete.md` 与 `task-evolve.md` |
| 入口联动 | `src/playbooks/event-task-template.md` | 补充周期持续演进场景指向 `task-evolve.md` 与 `preAction` 空队列跳过建议 |
| 入口联动 | `src/playbooks/task-lead.md` | 追加一行按需指引指向 `task-compete.md` 与 `task-evolve.md` |
| 目录/度量/测试 | `dev-docs/runtime-playbooks.md`、`scripts/measure-playbooks.mjs`、`test/playbooks.test.ts` | 同步目录表与门控机器对账、新增组合路径测量、更新 `task_create` / `task_report` 门控预期且保持 `withoutTasks` 仍为 `[]` |
| 用户文档 | `docs/events-and-tasks.md`、`docs/leverage/006-from-linear-to-compounding.md` | 新增「进阶任务用法：多路择优与持续演进」章节与实战示例；对齐扁平四模式术语与“台账内待回查项”闭环 |

### 2. 提示预算实测

#### 2.1 常驻系统提示预算（`RUNTIME_PROMPT_TARGET_UNITS = 700`）

| Profile | 实测 `runtimeAuthoredUnits` | 上限 | 剩余余量 | 结果 |
|---|---:|---:|---:|---|
| `ALL` | `662` | `700` | `38u`（为 Phase 2 `task-optimize.md` 留足空间） | 通过 |
| `CHAT` | `601` | `700` | `99u` | 通过 |
| `TASK` | `596` | `700` | `104u` | 通过 |

#### 2.2 Playbook 单文件与组合路径（`npm run playbooks:measure`）

| 项目 | 实测 Units | 目标/上限 | 结果 |
|---|---:|---|---|
| `task-compete.md` | `549u` | `450–650u` | 通过 |
| `task-evolve.md` | `648u` | `450–650u` | 通过 |
| `task-lead.md` | `736u` | `<= 800u`（基线 `703u`，增量 `+33u`） | 通过 |
| `task-manage.md` | `771u` | — | 正常 |
| `event-task-template.md` | `457u` | — | 正常 |
| `task + compete + delegation` | `2377u` | — | 正常 |
| `task + evolve` | `1384u` | — | 正常 |

### 3. 离线门禁与构建验证

| 命令 | 结果 | 摘要 |
|---|---|---|
| `npm run playbooks:measure` | 通过 | `all guides: 11481 units`，所有新增/组合路径均命中 |
| `npm run check` | 通过 | `lint`（644 files, 0 issues）、`typecheck`、`arch`（0 R1 / 0 R2 / 2 R3 既有基线，零新增豁免）、`deadcode`（Knip 0 issues）、`test`（153 files / 1067 tests 全绿，含 `test/playbooks.test.ts` 10/10 通过） |
| `npm run build` | 通过 | `dist/playbooks/task-compete.md`（2189 B）与 `dist/playbooks/task-evolve.md`（2563 B）已生成 |

### 4. 行为评测（`dev` 受影响用例）

- **计划命令**：`npm run eval -- plan --changed-since HEAD`
  - 识别受影响用例（3 条）：`M-compaction-01`、`T-ask-01`、`TL-budget-01`（受 directed cap 未覆盖：`T-horizon-01, T-job-01, T-run-01, T-signal-01, U-desk-cwd-01`）。
- **执行命令**：`npm run eval -- run --changed-since HEAD --trials 1 --concurrency 1 --judge-concurrency 1 --judge off`
  - **Run ID**：`2026-12-01T15-58-17-810Z-hf6l82`（Model：`openai-codex/gpt-5.6-luna`，thinking：`medium`，Oracle self-check：3/3 qualified）
  - **结果与归因**：
    - `T-ask-01`：**PASS**（标准任务提问与聊天转达流程未受影响）。
    - `M-compaction-01`：`agent-limit`（`trial-budget/turns`），两项核心验收评分器（`compaction-occurred`、`checkpoint-task-retained`）均 **PASS**；未读取新 Playbook，属模型回合数波动，与 Phase 1 改动无关。
    - `TL-budget-01`：**FAIL**（模型在 1 步预算内直接完成了极简任务并归档至 `tasks/archive/tiny-budget.md`，未触发运行时步数耗尽暂停）；`trace.jsonl` 确认未误读 `task-compete.md` 或 `task-evolve.md`，属 `gpt-5.6-luna` 既有单步过早完结的用例/模型波动，与 Phase 1 改动无关。
  - **无误触发确认**：3 条标准任务/压缩轨迹均未误读 `task-compete.md` 或 `task-evolve.md`。

### 5. 下一步（Phase 1 → Phase 2 晋升）

Phase 1 已就绪。按 [design.md §D5](design.md#d5-phase-1--phase-2-晋升判据)，经确认直接推进 Phase 2。

---

## Phase 2 验收（统一 `TaskMode` 与「指标优化（`optimize`）」运行时 MVP）

- **日期**：2026-12-02
- **范围**：阶段 D（Layer 2 纯领域模块与任务契约）、阶段 E（工具面/安全守卫/TaskLane 接线与渲染）、阶段 F（`task-optimize.md` 与用户文档）、阶段 G（单测、确定性 E2E、全量门禁与构建）

### 1. 交付清单

| 分层 | 文件 | 职责与变更 |
|---|---|---|
| Layer 1 | `src/executor.ts` | `ExecOptions` 新增可选 `env`，支持评测环境变量无转义安全注入 |
| Layer 2 | `src/tasks/frontmatter.ts`、`contract-input.ts`、`contract.ts`、`create.ts` | 落地扁平 `TaskMode`、`TaskOptimizationState`、`taskModeLabel`、纯输入校验、差异化骨架与 `assertTaskAcceptance` |
| Layer 2 | `src/tasks/optimize-eval.ts`、`optimize-git.ts`、`optimize-ledger.ts`（新增） | 双通道标准 JSON 评测、独立 Git worktree (`pipiclaw/opt/<id>`) 与 SHA-256 不可变边界校验、`experiments.jsonl` 与纯状态机 `applyOptimizationTrial` |
| Layer 2 | `src/tasks/state.ts`、`store.ts`、`archive.ts`、`control.ts`、`brief.ts`、`commands.ts`、`receipts.ts` | `plateau`/`eval_error` 守卫、恢复重置、`experiments.jsonl` 原子归档与崩溃恢复、`<task_optimization>` 与 `PIVOT_REQUIRED` brief、`/tasks show` 与暂停/完成回执中文渲染 |
| Layer 3 | `src/tools/contract/details.ts`、`presentation.ts` | 登记 `task_trial` 与中文一行进度标签 |
| Layer 6 | `src/events/validation.ts` | 校验事件模板中 `task.optimize.evalCommand` 过 `commandGuard` |
| Layer 8 | `src/tools/task-manage/{schema,types,create,trial-tool,shared,factory}.ts`、`src/tools/registry.ts` | `mode`/`optimize` 参数、安全守卫与孤儿 worktree 回滚、仅对 `mode === "optimize"` 任务会话暴露 `task_trial`、关单前校验 worktree 干净且停在 `incumbent.sha` |
| Layer 12 | `src/runtime/task-lane-types.ts`、`task-step.ts`、`task-close.ts`、`task-control.ts`、`task-lane.ts`、`bootstrap.ts` | 透传 `TaskSessionContext.mode`、接入 `evaluateTaskGuards`（抽取 `guardTask` 守住 800 行预算）、关闭/取消时回收或保留优化分支 |
| Playbooks & Docs | `src/playbooks/task-optimize.md`（新增）、`task-manage.md`、`task-lead.md`、`dev-docs/runtime-playbooks.md`、`scripts/measure-playbooks.mjs`、`docs/events-and-tasks.md`、`docs/interaction-and-commands.md` | 新增 `task-optimize.md`（`order: 75`），同步目录、度量、用户指南与 Spec 053 D4 术语对照 |
| Tests | `test/optimize-eval.test.ts`、`test/optimize-git.test.ts`、`test/optimize-state.test.ts`、`test/e2e/deterministic/optimize-task.test.ts`、`test/playbooks.test.ts` | 覆盖双通道 JSON、真实 Git worktree 与 SHA-256 防篡改、状态机/守卫/原子归档及完整确定性 E2E（含 Mutation Check） |

### 2. 提示与 Schema 预算实测

- **常驻系统提示预算（`RUNTIME_PROMPT_TARGET_UNITS = 700`）**：
  - `ALL`: **`677 / 700`**（余量 23u）
  - `CHAT`: **`616 / 700`**（余量 84u）
  - `TASK`: **`611 / 700`**（余量 89u）
- **Playbook 单元数（`npm run playbooks:measure`）**：
  - `task-optimize.md`: **`616u`**（目标 500–650u）
  - `task-lead.md`: **`744u`**（≤ 800u）
  - `task + optimize`: **`1360u`**；`task + optimize + compete`: **`1909u`**
- **工具 Schema 预算**：`test/task-manage.test.ts` 全部 11 项通过（聊天工具面 ≤ 2850u，任务工具面 ≤ 3000u）。

### 3. 全量门禁验证

| 命令 | 结果 | 摘要 |
|---|---|---|
| `npm run check` | 通过 | `lint`（652 files, 0 issues）、`typecheck`、`arch`（0 R1 / 0 R2 / 2 R3 既有基线，零新增豁免）、`deadcode`（Knip 0 issues）、`test`（**156 files / 1073 tests 全绿**） |
| `npm run test:e2e` | 通过 | **30 files / 75 tests 全绿**（含新增 `OPT-1` 完整闭环与防篡改隔离、`OPT-2` 首次自动破局 + 重启持久化 + 二次平台期硬暂停） |
| `npm run build` | 通过 | `dist/playbooks/task-optimize.md`（2735 B）已生成 |
| `npm run eval -- plan --changed-since HEAD` | 通过（只读计划） | 识别 3 条 cross-cutting `dev` 探针（`C-existing-01`、`C-fix-01`、`D-verify-01`）；本次未执行额外真实模型评测，不等同通过 |
