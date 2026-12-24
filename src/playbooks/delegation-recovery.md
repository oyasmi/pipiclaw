---
name: delegation-recovery
description: 委派失败、卡顿、lost、续接或清理。
requires-tools: subagent_run
order: 62
---

# 委派恢复与生命周期

仅在失败、卡顿、`lost`、续接或清理时读取。先用 `subagent_run op=show` 查看 `failureKind`、执行摘要、近期活动轨迹、真实 `argv`、告警、版本、`stderr` 和产物，再决定下一步；不要把所有异常都变成重派。

| 现象 | 下一步 |
|---|---|
| 外部连续 10 分钟无输出 | 运行时报告可能卡住，task 也收到输入；先看 `op=show` 的近期活动与 CPU 活跃状态，正常长测试可继续等，确实卡死再 `cancel` 并缩范围、换方法或换角色。耗时长本身不是取消理由 |
| `auth_required` / `quota_exceeded` / `invalid_model` | 不可重试或 `follow_up`（运行时已拦截）；直接向用户或部署者报告登录、额度或角色模型配置问题 |
| 瞬时上游错误（`transient_upstream` / 内置） | 内置自动重试并可切备用模型，不重复派发；外部若标明 `pre-execution`（无副作用）可安全重派一次，中途失败先查产物与工作区变更再决定续接或重派 |
| `timeout` / `schema_drift` / `runtime_error` | 先看 `op=show` 的执行摘要、近期活动、`events.jsonl`/`stderr` 与写运行变更摘要（失败或超时也会回传部分输出与磁盘改动），再决定 `follow_up`、拆分或换角色 |
| `resume_rejected` | 不可再 `follow_up`，带仍有效的背景与证据新开 `subagent` |
| daemon 重启后 `lost` | 内置 run 判 `lost`；外部通常继续，但启动信息未落盘也可能 `lost`。`lost` 表示结局未知，先查产物和目标状态再重派；`≈` 重连耗时为估算 |
| 需要取消 | `subagent_run op=cancel`，之后无完成唤醒。用户 `/stop` 和 `task_pause` 不取消已派发工作；取消任务会取消其在途工作 |
| 续接或纠偏子代理 | **内置子代理**：运行中调 `follow_up` 直接步间 steer（不新开 `runId`），结束后从 `<artifactDir>/session.jsonl` 冷恢复并生成新 `runId`；**外部子代理**：仅结束且有 `sessionId` 的 `claude-code` / `codex-cli` / `cursor-cli` / `antigravity-cli` / `pi-cli` 可 `follow_up`（原工作目录须存在，任务 run 续接仍归原任务） |

目标未变、反馈局部且旧上下文可靠时，`follow_up` 像继续同一段同事对话一样只给增量反馈即可（运行时不会重复灌入首轮模板）。换方向、反复陷于错误假设或要独立判断时新开委派，带上仍有效的背景与证据。`exec` 不支持续接，外部角色 `command`/`model`/`shell` 改过也须新开。

## 容量、结果与工作树

`subagent_list` 是整个工位快照，其他频道标 `started in <频道>`。每工位最多 6、宿主共 20 个运行中 run；满额等已有结果，不取消有用工作腾位。频道忙时结果可合并唤醒，逐条处理，全部无需跟进才回 `[SILENT]`。

运行时 worktree 位于 `.git/pipiclaw-worktrees/<runId>`，分支 `pipiclaw/<runId>`。无改动立即回收；合并后干净工作树在父任务关闭或 24 小时到期时回收，未合并改动保留并提示。手工建的工作树自行清理；不为解除租约删别人的工作树，先按 `runId` 查状态。

重要产物留目标 checkout。run 与运行时产物结算满 30 天按日清理，长期证据另存。文件存在、状态 `completed` 和代理自述都不是最终证据，按原始要求核实后交付。
