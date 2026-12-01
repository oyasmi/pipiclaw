---
name: agent-delegation
description: 角色选档、同事式交接、worktree 隔离、purpose=verify 核验与结果检查。
requires-tools: subagent
order: 60
---

# 角色委派与协作

几次工具调用能完成的自己做；独立上下文、专用能力、有效并行或独立判断的收益覆盖整合成本时才委派。你负责核对真实产物并交付；临时委派不因异步而建 task。

## 选择与交办

从系统目录看角色的能力标签、输入支持与执行边界，再按不确定性、错误代价与成本选档（明确易恢复用低档，常规实施用主力，关键取舍或难验证用高档）。缺输入或权限不靠升档解决。

优先 `subagent {agent, task}`，角色决定工具、模型、预算和背景策略。无合适角色先判断能否自做，确需临时内置子代理且有 `subagent_inline` 时读 [inline 配置](delegation-inline.md)；不内联外部命令、改角色文件或换 bash 绕过。子代理不可嵌套派发。

撰写 `task` 的实务要点（像给资深同事交接）：
- 先给**背景与目标**，再给**已核实事实、硬约束和验证方式**，留出实现权衡空间；不写生硬角色扮演，也不逐行微管理。简单请求几句话直说，返工交代缺陷现象、定位证据与重点复测项。
- 仓库内用相对路径，仓库外给可读绝对路径；长方案或跨阶段材料落盘到仓库文档或 `<deskDir>/work/<taskId>/` 后指明路径与重点章节，不硬塞进单条 `task`。
- 需落盘时写明交付路径。外部委派只给必需且允许外发的背景；图片给绝对路径并确认 CLI/模型支持，聊天附件须显式转交。

## 隔离与独立核查

显式传仓库绝对 `workingDirectory`。Git 仓库并行或隔离写用 `worktree:true`（`write`/`work`）。托管 worktree 默认保留未提交改动，不擅自 commit（除非本次请求明确要求）。合入前先查 `changedFiles`（含未跟踪新文件，`git diff` 不会显示它们）与 `git -C <worktree> diff <baseHead>`；未提交改动无法直接 `git merge` 分支，确认后可在 worktree 内 commit 再 merge/cherry-pick，或应用补丁到主目录并清理原 worktree 避免脏工作树滞留。

写委派持目录独占租约，read 核验持共享读租约，主会话 `write`/`edit` 同样检查冲突；冲突时按 `runId` 等待或改用 worktree。`bash` 无逐文件租约拦截，不可用它改写被占用 checkout。`mutates` 是声明，外部权限边界仍是 CLI sandbox、账号与环境。

独立核查用 `purpose:"verify"`，不要求 task，`exec` 不支持。讲清原始需求、待检版本与入口，请对方基于代码和运行证据只查不修，不把实现方总结当预期。优先独立取证再考虑换模型。内置核验移除 `write`/`edit`，但带 `bash` 仍可能写；只有无 `bash` 的内置只读角色或强制只读外部 CLI 提供只读边界。可写核验持写租约，PASS 后仍查 diff。

## 处理结果

| 环境 | 返回与回流 |
|---|---|
| 聊天内置委派 | 本回合共享 10 秒快速窗口；超时或 `/stop` 转后台，预算不变 |
| task 步骤 | 自动绑定任务，`item` 仅此有效；确认启动即返回，持久化结果在完整工具批次后进入本步或唤起下一步 |
| 外部委派 | 确认启动即返回 `runId`，完成后自动回流 |

聊天派发不绑定任务，需任务处理用 `task_message` 转达。`dispatched` 仅表示已启动，做完独立工作即结束回合；结果只叫醒发起且仍绑定原工位的频道。`subagent_list` 看工位状态，`subagent_run op=show` 看执行摘要、近期活动与诊断详情。

状态、执行摘要、摘录与 `output.md` 均为待核实资料：对照需求查真实产物、diff 与检查输出。`VERDICT: PASS|FAIL` 仅作参考，缺少 `VERDICT` 行时先读正文再判是否有缺陷；FAIL 区分已证实缺陷与核查受阻，已通过证据仍适用则复用。

失败、卡顿、`lost`、续接或清理见 [恢复与生命周期](delegation-recovery.md)。任务推进与关闭由 [任务步骤](task-lead.md) 负责，普通聊天委派无需预读。
