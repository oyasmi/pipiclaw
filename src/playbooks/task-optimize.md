---
name: task-optimize
description: 指标优化：硬评测、回滚与破局。
requires-tools: task_create, task_report
order: 75
---

# 指标优化：硬评测、回滚与破局

适用于具备客观可复现数值指标与回归门禁的优化任务（性能优化、检索/评测精度、构建提速、参数调优）。无硬指标的高难问题改用 [多路择优](task-compete.md)。

## 聊天立项 Pre-flight（必做）

调用 `task_create(mode: "optimize")` 前，先在聊天侧用 `bash` 实测跑通一次 `evalCommand`：
1. **确认双通道标准 JSON**：脚本优先写 `$PIPICLAW_EVAL_OUTPUT`（否则 stdout 末行输出单行 JSON），含 `{"pass": true, "score": <数字>, "metrics"?: {...}, "feedback"?: "..."}`。
2. **核实基线与耗时**：当前代码 `pass === true`、能得出初始基线分且单次耗时在 `evalTimeoutSec` 预算内。
3. **锁定边界与预算**：明确 `direction`（`min`/`max`）、必填 `immutablePaths`（评测脚本、测试集、回归断言）、可选 `mutablePaths`/`targetScore`/`minDelta` 及步数/美元预算，向用户确认后立项。运行时会在隔离 Git worktree（分支 `pipiclaw/opt/<taskId>`）试错，绝不改用户原工作区。

## 后台迭代纪律（任务侧）

遵循 [任务步骤](task-lead.md)，每轮在 `<task_optimization>` 给出的 `worktreePath` 内工作：
1. **第 0 轮锁基线**：无 `incumbent` 时先不改代码直接调 `task_trial` 锁定基线分。
2. **单变量可归因**：每轮只验证一个清晰假设；改动较大时委派给干净上下文的外部代理工作在 `worktreePath`，避免主会话腐化，见 [委派指南](agent-delegation.md)。
3. **严守不可变边界**：严禁修改 `immutablePaths`（或越出 `mutablePaths`）；每次改动后必须调 `task_trial` 由运行时亲自评测、保留提交（Keep）或自动回滚（Revert）。
4. **遇 `eval_error` 先排障**：工作区不会自动回滚且不计入平台期，根据 `stderr` 修复环境或排查原因后再试；连续 3 次将触发暂停。

## 破局与收官

- **收到 `PIVOT_REQUIRED`**：常规微调已连续 `maxPlateau` 轮无改进。先读 [多路择优](task-compete.md)，以当前 `incumbent.sha` 为基点并发派出 2–3 路不同大方向或异构代理探索，择优合入 `worktreePath` 后再调 `task_trial` 硬评测。破局后再次连续无改进将由运行时硬暂停交人裁决。
- **达标（`TARGET_REACHED`）或提前收官**：确保 `worktreePath` 干净且停在 `incumbent.sha`，先 `task_report` 汇报基线→最优分数、关键有效改动、实验统计与保留分支 `pipiclaw/opt/<taskId>` 合入建议，再 `task_close outcome=complete`。
