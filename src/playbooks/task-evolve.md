---
name: task-evolve
description: 持续演进：活资产、清单与蒸馏。
requires-tools: task_create, task_report
task-modes: evolve
order: 74
---

# 持续演进：活资产、清单与脚本蒸馏

下文条数和轮次为建议，按本轮授权、验收目标与预算调整。适用于无终点、需跨周期积累的长期目标（技术债治理、监控脚本、领域台账、工作流去 Token 化）。只产消耗品且不改下轮方向时用标准周期任务。

## 工位布局与立项（聊天侧 & 事件模板）

立项传 `task_create(mode: "evolve")` 或模板 `task.mode: "evolve"`。在工位维护 `<deskDir>/evolutions/<topic>/`（代码留目标仓库，账本放此目录；小主题可用单文件 `ledger.md`，常规拆三份）：
- `asset.md`（或 JSON/SQLite）：单一活资产，记现状、已核实结论、置信度与累计轮次，不堆按天流水账。
- `backlog.md`：跨周期清单，记候选、预期收益/信息增益与状态，**活跃软上限 15 条**。
- `verifications.md`（或 `asset.md`「待回查项」）：记延迟验真判断、**到期日期**、核查法与校准结论。

**划清边界**：`backlog.md` 存长期候选；单次契约 `DoD` / `Work Items` 只写本轮认领项（建议 1–2 项），保证预算有界、可干净关单。配 [事件调度与任务模板](event-scheduling.md) 时建议加 `preAction`（无到期回查且清单为空时返回非 0 静默跳过）。

## 四步推进节律（任务侧）

遵循 [任务步骤](task-lead.md)。**首轮目录为空时**，先建极简骨架（`asset.md` 记初始基线与 `round: 1`、`backlog.md` 填首批 ≤ 15 项、`verifications.md` 可空）并完成首个闭环；常规轮按四步推进：
1. **先验真**：查 `verifications.md` **已到期项**，核对现实后将“原判断 vs 事后事实 + 偏差归因”写回活资产。任务无 `event_manage`，禁写事件文件绕过；确需精确日期提醒时在 `task_report` 建议聊天侧创建。
2. **剪枝认领**：淘汰过时/低价值项，按“收益/信息增益 × 可验证性”认领本轮可闭环的 1–2 项推进并核验。无到期回查且无高收益项时**不硬造水活**，简报无增量后直接收尾。
3. **更新资产与清单**：核实增量合入 `asset.md`（累加轮次），新延迟判断登记到期日，重排 `backlog.md`。
4. **定期去 Token 化蒸馏**：每满 **5 轮**（或同类抓取/清洗/校验连现 3 次以上），评估脚本化的收益。仅在本轮授权和预算内将值得复用的稳定步骤写成带测试脚本存 `<deskDir>/evolutions/<topic>/scripts/` 并自测通过；需挂 `preAction` 时在 `task_report` 给脚本路径、验证命令与建议配置，由聊天侧更新模板。不在本轮范围内时只记建议。

## 汇报与关单

`task_report` 只报**实质增量、验真纠偏、新增脚本/蒸馏建议与下轮最高优方向**，禁复抄整份活资产；核查本轮 DoD 后 `task_close outcome=complete`。
