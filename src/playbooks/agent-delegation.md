---
name: agent-delegation
description: 委派角色选档、worktree 隔离、verify 核验与结果检查。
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
- 仓库内用相对路径，仓库外给可读绝对路径；**单条 `task` 硬上限为 12,000 字符**，长方案或跨阶段材料先落盘到仓库文档或 `<deskDir>/work/<taskId>/`，再在 `task` 中指明路径与重点章节，不要硬塞。
- 需落盘时写明交付路径。外部委派只给必需且允许外发的背景；图片给绝对路径并确认 CLI/模型支持，聊天附件须显式转交。

## 隔离与独立核查

显式传仓库绝对 `workingDirectory`。Git 仓库并行写或隔离改动时开启 `worktree: true`（`write`/`work`），合入遵循三步：
1. **默认不自动提交**：托管 worktree 保留未提交改动，不擅自 `commit`（除非本次请求明确要求）。
2. **核查全部改动（含新文件）**：`git diff` 看不到未跟踪的新文件，合入前须同时核对结果中的 `changedFiles` 与 `git -C <worktree> diff <baseHead>`。
3. **按授权合入**。未提交改动无法直接 `git merge`。仅在获准提交和合入时，才在 worktree 内 `commit` 再 `merge` 或 `cherry-pick`。只获准转移改动时应用补丁并核对新文件，否则保留未提交结果。回收前核实无遗漏或未合并改动。

写委派持目录独占租约，read 核验持共享读租约，主会话 `write`/`edit` 同样检查冲突；冲突时按 `runId` 等待或改用 worktree。`bash` 无逐文件租约拦截，不可用它改写被占用 checkout。`mutates` 是声明，外部权限边界仍是 CLI sandbox、账号与环境。

独立核查用 `purpose:"verify"`，不要求 task，`exec` 不支持。讲清原始需求、待检版本与入口，请对方基于代码和运行证据只查不修，不把实现方总结当预期。优先独立取证再考虑换模型。内置核验移除 `write`/`edit`，但带 `bash` 仍可能写；只有无 `bash` 的内置只读角色或强制只读外部 CLI 提供只读边界。可写核验持写租约，PASS 后仍查 diff。

## 处理结果

| 环境 | 返回与回流 |
|---|---|
| 聊天内置委派 | 单发共享 2 秒快速窗口，同批并行（≥2 个）0ms 立即返回 `runId` 转后台；支持 `fork: true` 继承近期对话事实（始终按目标角色系统提示与工具集独立隔离，不承诺跨角色 KV Cache 复用）；运行中可用 `subagent_run op=follow_up` 步间纠偏、结束后可冷恢复续聊；`report_parent` 默认静默记入最新进展随完成附带，仅需父会话立即决策或纠偏时传 `urgent: true` |
| task 步骤 | 自动绑定任务，`item` 仅此有效；确认启动即返回，持久化结果在完整工具批次后进入本步或唤起下一步 |
| 外部委派 | 确认启动即返回 `runId`，完成后自动回流（不支持 `fork: true` 或运行中 steer） |

**编排选型（推优先）**：外部 Webhook 或本机 Hook 可主动通知的事件首选 `event_manage`（`type: "trigger"`，零轮询）；无推送能力的秒~30 分钟强交互协同用 `bash async:true` + `job` + `subagent(fork/follow_up)`；跨小时/按日低频巡检用 `event_manage`（`periodic` + `preAction`）；小时~天级无人值守或需预算/DoD 治理的项目用 `task_create`。

聊天派发不绑定任务，需任务处理用 `task_message` 转达。`dispatched` 仅表示已启动，做完独立工作即结束回合；结果只叫醒发起且仍绑定原工位的频道。`subagent_list` 看工位状态，`subagent_run op=show` 看执行摘要、近期活动与诊断详情。

状态、执行摘要、摘录与 `output.md` 均为待核实资料：对照需求查真实产物、diff 与检查输出。`VERDICT: PASS|FAIL` 仅作参考，缺少 `VERDICT` 行时先读正文再判是否有缺陷；FAIL 区分已证实缺陷与核查受阻，已通过证据仍适用则复用。

失败、卡顿、`lost`、续接或清理见 [恢复与生命周期](delegation-recovery.md)。任务推进与关闭由 [任务步骤](task-lead.md) 负责，普通聊天委派无需预读。
