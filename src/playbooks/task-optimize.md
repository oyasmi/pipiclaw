---
name: task-optimize
description: 指标优化：硬评测、回滚与破局。
requires-tools: task_create, task_trial
order: 75
---

# 指标优化：硬评测、回滚与破局

适用于有客观数值指标与回归门禁的优化（性能、检索/评测精度、构建提速、调参）。无硬指标改用 [多路择优](task-compete.md)；**仅由聊天 `task_create` 立项，不支持定时模板**。

## 聊天立项 Pre-flight（必做）

调用 `task_create(mode: "optimize", optimize: {...})` 前，先用 `bash` 实测跑通 `evalCommand`：
1. **标准 JSON 与退出码**：优先写 `$PIPICLAW_EVAL_OUTPUT`（否则 stdout 末行单行 JSON）：`{"pass": true, "score": <数>, "metrics"?: {...}, "feedback"?: "..."}`。**`pass: true` 必须退出码 0**（非 0 判 `eval_error`）；`pass: false` 允许非 0。
2. **核对 `HEAD`**。隔离工作树（分支 `pipiclaw/opt/<taskId>`）基于目标仓库当前 `HEAD`，不会带入未提交的脚本、测试或改动。核实需要的版本已在该提交内，缺文件可能导致立项失败，命令缺依赖也可能到首次评测才暴露。不要擅自提交，确需提交且尚未获授权时再询问。
3. **基线与边界**：确认当前 `pass: true` 且耗时低于 `evalTimeoutSec`；`immutablePaths`（必填）与 `mutablePaths`（可选）均写**相对仓库根路径**（无 `..` 且须存在）；`dod` 可省略（通常也不填 `items`），目标、边界与预算明确后立项，只追问缺失的关键决定。

## 后台迭代纪律（任务侧）

遵循 [任务步骤](task-lead.md)，每轮仅在 `<task_optimization>` 给出的 `worktreePath` 改代码（**日志、剖析、临时脚本放 `<deskDir>/work/<taskId>/`，勿留 `worktreePath` 撞 `mutablePaths` 或混入待提交改动**）：
1. **第 0 轮锁基线**：无 `incumbent` 时保持工作树干净停在 `baseHead` 直接调 `task_trial`（不生成新提交）；后续每轮在 `incumbent.sha` 上保持未提交改动再评，勿手敲 `git commit`。
2. **单变量与委派姿势**：每轮验证一个假设；大改动委派外部代理防主会话腐化，见 [委派指南](agent-delegation.md)——**常规单路传 `workingDirectory: <worktreePath>` 且不开 `worktree: true`**，直改 `worktreePath` 再交 `task_trial`。
3. **严守边界**：禁改 `immutablePaths` 或越出 `mutablePaths`；改动后必调 `task_trial` 由运行时评测并 Keep 提交或 Revert 回滚。
4. **遇 `eval_error` 先排障**：工作区不回滚且不计平台期，按 `stderr` 修复后再试；连错 3 次暂停。

## 破局、暂停与收官

- **`PIVOT_REQUIRED`**。先读 [多路择优](task-compete.md)，以 `incumbent.sha` 为基点评审不同方向。**已有足够候选时直接比较，不重复派发**。遵守契约中的委派限制，可自行探索。需要且允许并发写代码时，分 2–3 路传 `workingDirectory: <worktreePath>` 并开 `worktree: true`。将选中改动应用到 `worktreePath`，保持未提交，再调 `task_trial`。保留含未提交或未合并改动的候选工作树。
- **`PLATEAU_LIMIT_REACHED`**：立即停手不再调 `task_trial`，步骤末总结瓶颈与建议后结束本步，待运行时暂停交用户裁决。
- **`TARGET_REACHED` 或收官**：无需维护 `## DoD` 勾选框（有 `Work Items` 仍须清零）；确认已锁基线、`worktreePath` 干净停在 `incumbent.sha` 且无在途工作，先 `task_report` 汇报基线→最优分、有效改动、实验统计与保留分支 `pipiclaw/opt/<taskId>` 合入建议，再 `task_close outcome=complete`。
