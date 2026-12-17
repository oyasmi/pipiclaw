---
name: task-lead
description: TASK_STEP 必读主干：推进、等待、维护 DoD 与汇报关单。
requires-tools: task_report
order: 70
---

# 任务步骤：推进与交付

运行时负责调度、状态与记账，你负责推进 Goal、核查 DoD 和交付。汇报与提问发往任务投递频道（换绑期间暂存）。任务无 `task_create`、`memory_save`、`event_manage`，不用文件写入绕过。`memory_forget` 仅用于用户明确指定的遗忘请求。

| Brief | 用法 |
|---|---|
| `task_contract` | 首步、压缩丢失或正文改动后提供，仍在上下文就复用 |
| `task_inputs` | 先处理新结果、用户消息、卡顿和恢复信息 |
| `task_board` | 看工作项及关联结果，完整输出按路径 `read` |
| `task_log` | 最近记录，缺证据再调 `task_log` 补查 |
| `task_state` | 看预算、用量和在途工作 |

周期实例首步的 `previous_occurrence` 仅作衔接，沿用本次契约授权。专项首步或指南缺失时读对应的 [指标优化](task-optimize.md)、[多路择优](task-compete.md) 或 [持续演进](task-evolve.md)。

用 `edit` 维护契约正文：核实后勾 DoD，工作项用 `[ ]`/`[x]`/`[!]`/`[~]`，新增写 `- [ ] W4 … → dod:1,2`。frontmatter 归运行时，预算由用户追加。中间产物与共享笔记放 `<deskDir>/work/<taskId>/`。

可自做或按收益委派；步骤内委派和作业自动绑定任务，分片带 `item`，协作与 worktree 查 [委派指南](agent-delegation.md)。并行项陆续返回、仍需等其余在途项汇合时，记录进展后结束本步继续等待。

## 只剩等待时

| 等待对象 | 操作 |
|---|---|
| 本任务委派/作业 | 直接结束本步，由结果、卡顿或用户消息唤醒 |
| 外部条件（CI/文件等） | 启动一个带足够超时的 `bash async:true` 作业只查条件 |
| 指定时刻 | `task_wait until`（如 `+12h`），新输入可提前唤醒 |
| 阻断性用户决定 | `task_ask` 给具体问题与建议；有答案就继续 |

`task_ask`、`task_wait`、`task_close` 成功后结束本步；无等待条件则自动进下一步。长测试用后台作业，不用同步长命令、轮询、`sleep` 或事件占步。

## 核查、汇报与关闭

按 DoD 核查真实产物、diff、检查输出和外部状态，产物与环境未变则复用已通过检查。独立核验、FAIL 返工或复杂外部交付见 [核验与返工](task-verify.md)。

交付、重要进展或风险用 `task_report`（每步最多 3 条、每条 1500 字，已保存报告自动重试）；发附件按 [附件指南](outbound-media.md)。普通回复只进任务日志，写新增结论、证据和下一步。

依赖动作分批，等回执再继续。完成按序：核查产物 → `edit` 勾 DoD 与工作项 → 确认无在途工作和未决必修项 → 本步 `task_report` 交付成果、验证和风险并确认已保存 → `task_close outcome=complete`（`note` 留结果和证据，绑定本步最后报告）。放弃项标 `[~]` 并说明。目标不可行先问用户，已要求取消直接 `close outcome=cancel`。恢复见 [任务恢复](task-recovery.md)。
