# Pipiclaw 架构演进路线图与 Spec 拆解蓝图

> 2026-12-25 · 初始评估基线 `cd1c1226`；已于 `9de12b42` 完成第一批双端口（入站事件触发器 + 守护进程级轻量 MCP Client）与真实模型基线校准，现更新第二阶段路线为**钉钉 + Web Console（`channels.web`）双主渠道完整工作台**。
>
> **定位与分工**：这是一份面向架构演进与后续 Spec 拆解的总纲文档，与[产品定位与发展蓝图](./product-roadmap.md)互补——后者锚定个人生产力经济学与可验证交付试点，本文聚焦**后反应式编排时代的系统能力评估、结构性短板诊断、业界对标，以及可直接拆分为独立 Spec 逐步落地的工程蓝图**。现行系统行为始终以源码、测试、[架构文档](./architecture.md)和[用户文档](../docs/README.md)为准。

**核心判断**：反应式编排与可靠跟进（`9876fc11`、`5aa89152`）已经把 Pipiclaw 的**进程内并发调度、崩溃恢复与状态机引擎**打磨到行业第一梯队，第一枪（`9de12b42`）又补齐了**真实模型基线验证、入站事件触发器与守护进程级轻量 MCP Client**。下一阶段最具决定性意义的承重墙工程，是**正面突破钉钉纯文本窗口的天花板**：基于现有 OpenAI Responses Web API 扩展后端控制台 API，并以独立轻量的前端应用建设完整的 **Codex 级 Web Console（`channels.web`）**，将 Pipiclaw 正式演进为**钉钉 / Web Console 双主渠道并存**的个人 AI 工作台；之后再推进声明式 Lifecycle Hooks、主力外部执行器活体化与现实梯度复利闭环。

---

## 1. 阶段复盘：080/081 走到了哪里，这个方向是否已经足够？

### 1.1 已经建成的 T1 级架构护城河

合看反应式编排（`9876fc11`）与可靠跟进收口（`5aa89152`），这是一套典型的“**先打通毫秒热路径，再以分布式系统纪律闭合状态机**”的双拍演进。在当前同类自托管个人 Agent Runtime 中，这套并发与恢复内核具备罕见的工程密度：

| 维度 | 关键实现 | 架构水平评估 |
|---|---|---|
| **热路径极速 + 冷路径不丢** | `src/executor.ts`（`spawnManaged`）、`src/jobs/live-process.ts` | 用 `detached: true` + 文件 fd 直写 `spillFile` + `.exit` 落盘，兼得 `<5ms` 退出结算、`promoteOnTimeout` 无损晋升与 daemon 崩溃无 `SIGPIPE` 跨重启接管 |
| **单确认方与游标一致性** | `src/jobs/pickup.ts`、`src/runtime/durable-dispatch.ts` | 清晰拆开读权限与确认权，分离 `notified` / `modelCursor` / `DurableDispatch` 租约，锁不嵌套，历史确认入账后再推进游标（消息中间件 consumer offset 级别严谨度） |
| **竞态收口与语义隔离** | `src/runtime/wake-injection.ts`、`src/subagents/internal/lifecycle.ts` | 80ms 频道防抖合并绕开单次单条 steer 限制；用对象引用而非文本前缀彻底隔离人类 steer 与内部唤醒；单 run 串行锁内原子关闭入口并暴露结算信号，释放锁后再等结算 |
| **独立进程崩溃恢复与诚实取舍** | `src/runtime/bootstrap.ts`、`src/subagents/internal/fork.ts`、`src/subagents/mid-run-update.ts` | 借 `daemon.lock` 排他性在启动期瞬时回收旧进程编排租约（独立进程 `SIGKILL` 实测）；真实线缆验收发现父 system 壳覆盖角色职责后，果断放弃未经实测的前缀复用宣称；普通进度收敛为零唤醒附带 |
| **工程纪律与可观测性** | `src/agent/status-render.ts`、`evals/harness/selection.ts`、`scripts/check-architecture.mjs` | 100+ 文件大改下保持 12 层 DAG `0/0/0`、900 行红线、350u/700u Prompt 预算、零副作用 `/status` 后台视图与正反例 Oracle 评测 |

### 1.2 必须冷静看见的三个结构性张力

1. **机制确定性已大幅超前于真实模型实测**：
   离线单测、独立进程 E2E 与 Oracle 评分器已经闭合，但**本地中小模型（如 Qwen4-35B-A3B）与云端主力模型在多轮真实监控/纠偏/改口里的配对评测**，以及隔离 `fork` 路径在长历史下的真实首 token 耗时差值，目前仍标为“未知”。
2. **编排心智表面积已经非常厚，接近中小模型决策上限**：
   主模型当前面对的是高度正交但也相当稠密的后台能力面：`bash(async)` + `promoteOnTimeout` + `job(list/output/cancel, wait)` + `event_manage(one-shot/periodic/preAction)` + `subagent`/`subagent_inline`/`subagent_run(follow_up=steer|resume)` + `fork` + `report_parent` + `task_*` 四模式 + 聊天到任务交接。对架构师每条边界都清晰，但对 LLM（尤其 35B 级模型）而言，选型犹豫、忘续挂或在“聊天盯梢 vs 建任务”间摇摆的概率会随概念数上升。
3. **两处尚未打通的不对称性**：
   - **活体化只覆盖了内置子代理，未覆盖外部主力执行器**：真正承担重型编码任务的外部 CLI（`src/subagents/external/harness.ts`）仍是一次性黑盒进程 + 结束才唤醒 + 冷 `--resume`，中途方向微偏或用户改口无法无损纠偏。
   - **监控本质仍在借壳 `bash(while ... sleep)` 轮询**：热路径大幅改善了体感，但用长驻 shell 循环轮询 PR、CI、审批或告警，本质上仍在用进程槽硬扛事件驱动。

### 1.3 收束判断：这个方向是否已经足够？

**结论：在“进程内反应式调度引擎”维度上，已经达到 85%–90% 饱和点；继续猛砸投入会快速进入边际收益递减区。**

- **必须先做的唯一收尾（Phase 0）**：用真实模型跑完 081 留下的定向行为评测与日常工作流，用真实轨迹决定是**微调/裁剪冗余工具描述**还是补局部短板，先验证再加新机制。
- **明确的停手边界（不要沿着 080/081 滑向的陷阱）**：
  - 不再继续微调 80ms 合并窗或把进程热路径继续卷微秒延迟；
  - 不新增第三种介于“聊天编排”与 `TaskLane` 之间的任务状态机或通用 DAG 工作流语言；
  - 不在运行时写启发式规则把多轮自然对话“自动猜成”统一交办单。

---

## 2. 全局木桶诊断：当前 Pipiclaw 最短的短板在哪里？

将 Pipiclaw 放在完整的个人常驻 AI Agent 能力体系中审视，强项与短板的反差非常清晰：

| 能力维度 | 当前水位 | 关键事实与定位 |
|---|---|---|
| 并发控制、崩溃恢复、状态机与测试分层 | **9.5 / 10** | 核心护城河，远超绝大多数开源个人 Agent 运行时 |
| 长程自主任务与客观验证（`TaskLane` / `optimize` / 单文件自动修复） | **8.5 / 10** | 隔离 worktree、防作弊 SHA-256 校验、预算止损均已成型 |
| 记忆纪律与 Prompt 预算治理 | **8.0 / 10** | 极克制、不腐烂；但检索偏纯词法，且交付后反馈闭环断了一半 |
| **人机审阅与异步控制面（验收带宽）** | **4.5 / 10** | **关键瓶颈**：10 倍后台生成力撞上了纯文本聊天框与斜杠命令的窄口 |
| **对外连接面：出站工具生态（MCP/浏览器）+ 入站事件源（Webhook）** | **3.5 / 10** | **当前最短板**：顶级发动机只连了时钟与键盘，未连外部生态与真实事件流 |
| **跨执行器动态调度与复利学习闭环** | **4.0 / 10** | [复利进化](../docs/leverage/006-from-linear-to-compounding.md)与[算力经济学](../docs/leverage/008-compute-economics.md)思考已超前，运行时原语尚未落位 |

四大结构性短板全部位于**系统的外沿边界与反馈闭环**，而非内核可靠性：

1. **世界连接面封闭（缺出站 MCP + 缺入站 Webhook/Trigger）**：
   - `src/tools/registry.ts` 是静态内置工具表，没有原生 MCP Client，也没有浏览器交互能力（`src/web/` 仅支持静态抓取）。接入 GitHub、Linear、Jira、钉钉表格/日程、数据库或 Playwright 前端验证，只能靠模型拼脆弱的 `bash` 胶水。
   - `src/events/types.ts` 仅支持 `one-shot` 与 `periodic` 时钟触发，缺少入站事件推送端口。凡是外部系统能主动通知的变化，目前全被迫退化为定时或循环轮询。
2. **后台生成力与人类审阅体验严重失衡**：
   - 钉钉侧（`src/dingtalk/cards.ts`）虽已使用 `callbackType: "STREAM"`，却只做单向流式渲染，缺少**交互式回调按钮**；任务阻塞提问、平台期暂停或分支交付时，用户在手机上仍需手敲带长 ID 的斜杠命令。
   - 桌面侧缺少**轻量异步审阅工作台**：磁盘上已经规整落盘了任务契约、循环日志、`experiments.jsonl` 得分记录、托管 worktree diff、独立 verifier 意见与用量账本，Web API 也刚补齐 SSE/WS 推送（`src/webapi/conversation-stream.ts`），但仍缺少让人类 3 分钟扫完多路并行成果的一站式审阅界面。
3. **差异化护城河未打穿（外部执行器缺活体控制 + 缺用户级确定性 Hooks）**：
   - Pipiclaw 最独特的价值在于“一个大脑统一调度多家异构 Coding Agent”，但外部执行器至今无法运行中 steer 或主动报阻塞。
   - 运行时未开放用户级确定性生命周期 Hooks，导致“编辑后自动跑项目检查”“关单前强制跑自定义验证器”“触发前调配额探针脚本”都无法免改源码接入。
4. **“记事”到“复利进化”之间断了一环**：
   - 任务归档后与现实结果失联：人类是否采纳了分支、合入前亲手修改了哪几行（Human Edit Diff）、因什么缺陷打回，目前没有低摩擦回流入口，使现有的 `evals/` 锚点体系与 `optimize` 棘轮还无法自动吸收日常交付梯度。
   - `src/memory/` 的检索索引目前仅依赖 SQLite FTS5 词法匹配；长期跨月日记、归档任务与中英混排概念检索缺少轻量语义补充。

---

## 3. 业界标杆横向对标：借 20% 架构撬动 80% 杠杆

不盲目照搬任何重型平台，而是聚焦业界领先项目已被验证的高杠杆设计，并与 Pipiclaw 的核心优势形成互补：

| 业界标杆 | 最值得借的架构设计 | Pipiclaw 的既有优势 | 组合后的杠杆效应 |
|---|---|---|---|
| **OpenClaw** | Gateway-first 的原生 **MCP**、**Inbound Webhooks/Triggers** 与浏览器生态接入 | 并发状态机、崩溃恢复、任务预算与架构分层严谨得多 | 用极薄双端口打开外部世界，同时守住确定性内核 |
| **Claude Code** | **MCP + Deferred Tool Discovery（按需展开工具不爆上下文）** + **声明式生命周期 Hooks** | 常驻后台、多工位记忆、移动异步闭环、跨厂商外部执行器 | 完美兼容 Pipiclaw 的 `3,000u` 工具预算纪律与“确定性下沉”哲学 |
| **Codex App / Cursor Automations** | **多并行 Worktree 异步审阅工作台** + **事件驱动自动触发**（PR/CI/告警）+ 低噪音交付 | 开源自托管、模型与执行器中立、原生防作弊 `optimize` 棘轮 | 直接打穿[验收带宽墙](../docs/leverage/007-review-bandwidth.md)，释放多路后台算力价值 |
| **DeepSeek Harness / Pi** | 极速热路径、插件化模型抽象、轻量双向 RPC 会话协议 | 跨进程崩溃恢复、长程任务车道与多渠道治理更完整 | 080/081 已追平热路径；可借其 RPC 协议思想打通主力外部执行器活体控制 |
| **Hermes / Letta** | 轨迹到技能的持续演化 + 词法/语义混合记忆检索 | 已有客观验证器、不可变边界与正反例锚点门禁（避免伪进化） | 接通现实采用与修改 Diff 后，形成业界稀缺的**有客观梯度的复利飞轮** |

---

## 4. 高杠杆演进路线图与 Spec 拆解蓝图

### 4.1 总体依赖与推进节奏

```mermaid
flowchart LR
    S82["082（已落地 9de12b42）<br/>真实模型校准 + 入站 Trigger + 轻量 MCP"] --> S83["083（已落地）<br/>Web Console 底座与核心工作台<br/>(channels.web + 聊天/工位/媒体)"]
    S83 --> S84["084（已落地）<br/>Web Console 后台编排与审阅中心<br/>(Tasks / Diff / Optimize / 资产)"]
    S84 --> S85["085（已落地）<br/>Web 设置中心与应用配置管理"]
    S82 --> SE["Spec E（P1）<br/>声明式生命周期 Hooks"]
    S82 --> SF["Spec F（P2）<br/>主力外部执行器双向活体协议"]
    S84 --> SG["Spec G（P2）<br/>现实梯度回流与可选混合检索"]
    S84 --> SC["Spec C（P2 可选）<br/>钉钉移动端轻量交互卡"]
```

083 至 085 已完成工作台底座、后台审阅与应用配置，支持从工作台接入模型、工具与钉钉。各候选 Spec 保持高内聚、可独立立项；正式开案时按[设计记录](./specs/README.md)规范分配递增编号。

---

### 4.2 Phase 0（前置校准 · 不单开大型架构 Spec）：真实模型闭环与工具面瘦身

- **目标**：消除 081 明确留下的“未知项”，防止在未验证真实模型行为前继续叠加复杂度。
- **具体动作**：
  1. 使用本地高速模型（如 Qwen4-35B-A3B）与云端主力模型，运行 `npm run eval -- run --changed-since dc98999e --trials 1` 及 `T-monitor-01` / `D-correct-01` / `I-revise-01` 配对对照；
  2. 在真实长会话上测量 `fork: true`（隔离路径）与普通摘要委派的首 token 延迟、角色遵守率与任务成功率，据此决定是否有必要为同模型场景补建受限前缀复用；
  3. 依据 10+ 条真实运行轨迹，对工具描述与 `src/playbooks/` 做**减法**（消除中小模型在聊天编排与任务创建间摇摆的摩擦点）。
- **退出判据**：形成一份可复查的真实模型基线记录，明确 080/081 机制零阻断缺陷，并完成一轮提示/工具描述瘦身。

---

### 4.3 候选 Spec 拆解总览

| 候选方向 | 状态 / 优先级 | 解决的核心短板 | 核心复用底座 | 主要涉及层级 |
|---|---|---|---|---|
| **082 · 真实模型校准 + 入站触发器 + 轻量 MCP** | **已落地（`9de12b42`）** | 工具预算收口、外部事件零轮询推入、MCP/浏览器生态 | `src/events/`、`src/webapi/`、`src/mcp/`、`src/tools/` | L4–L12 |
| **083 · Web Console 底座与核心工作台** | **已落地** | 打破钉钉界面上限与接入壁垒，建立完整 Codex 级 Web 交互主渠道 | `src/webapi/`、SSE/WS、`DeskRuntime`、`pathGuard`、独立 `web/` SPA | L3、L4、L11、L12、`web/` |
| **084 · Web Console 后台编排与审阅中心** | **已落地** | 后台多任务/Worktree Diff/`optimize`/委派/记忆/事件/MCP 一站式审阅与操控 | 083 Console 底座、`TaskControl`、`SubAgentRunManager`、`DeskJobManager`、`McpManager` | L11、L12、`web/` |
| **085 · Web 设置中心与应用配置管理** | **已落地** | 在工作台完成应用接入与日常配置 | 现有配置文件、SDK 凭据、MCP 与渠道校验 | L4、L5、L11、L12、`web/` |
| **Spec E · 声明式生命周期 Hooks** | **P1（暂缓 · 待实跑验证后立项）** | 验证前置、跨事件统一门控与外联通知需改源码 | `src/executor.ts`、`src/config/schema.ts`、`src/security/path-guard.ts`、`src/tasks/`、`src/events/` | L2、L4、L8、L12 |
| **Spec F · 主力外部执行器双向活体协议试点** | **长期观察（暂不立项 · 优先中断续跑）** | 外部编码代理运行中改口/纠偏（优先低成本 Interrupt-and-Resume） | `src/subagents/runs.ts`、`src/subagents/external/dispatch.ts`、`src/subagents/external/harness.ts` | L7 |
| **Spec C · 钉钉移动端轻量交互决策卡** | **P2（按需后置）** | 有了 Web Console 作为桌面主战场后，仅在移动端高频拍板场景按需补齐 | `src/dingtalk/cards.ts`（STREAM）、`TaskControl`、`capReply` | L2、L3、L11、L12 |
| **Spec G · 现实梯度回流与可选混合记忆检索** | **P2（二期复利）** | 关单失联无梯度；长周期冷存储词法召回受限 | `tasks/archive/`、`evals/`、`src/memory/` SQLite 索引 | L2、L6、L11 |

---

### 4.4 各候选 Spec 详细蓝图

#### 候选 Spec A：入站事件触发器（Inbound Event Triggers / Webhooks）

- **要解决的问题**：把 PR 评论、CI 失败、告警、审批结果、本地 Git hook 从 `while sleep` / 定时轮询彻底升级为**零轮询、毫秒级、确定性事件驱动**。
- **架构要点**：
  1. 在 `src/events/` 扩展第三种事件定义 `trigger`（与 `one-shot` / `periodic` 同源存放在工位 `events/`，继续遵守“events 不直接读写 task 文件，只经回调 `dispatch` / `spawnTask`”的层级约束）；
  2. 在 `src/webapi/` 暴露极薄入口（如 `POST /v1/triggers/:desk/:name`），支持独立校验密钥 / HMAC 验签、幂等去重键（`dedupeKey`，时间窗防重复风暴）与载荷大小上限；
  3. 复用 `preAction` 作为零 Token 确定性过滤/提取器（将精简后的事件载荷通过环境变量或临时只读文件交给脚本筛选，退出码非 0 即静默跳过，0 模型调用）；
  4. 通过既有 `DurableDispatch` 唤醒指定频道（正忙时自动享受 080/081 的步间注入），或按 `task` 模板直接拉起任务实例（如直接联动单文件回归修复流程）。
- **明确非目标**：不做内置公网内网穿透服务（由用户反代/Tailscale/Cloudflare Tunnel 承载）；不做复杂可视化规则编排器；不做全量第三方 SaaS 专属解析器（交给 `preAction` 或极薄模板字段映射）。
- **验收判据**：离线 E2E 证明重复 Webhook 幂等去重、过滤脚本拦截时 0 provider 请求、触发期间崩溃重启由 `DurableDispatch` 无损续投、可直接触发 `TaskLane` 任务或聊天步间注入。

---

#### 候选 Spec B：轻量 MCP Client 与按需工具发现（Deferred Tool Discovery）

- **要解决的问题**：在不往 Pipiclaw 核心堆砌垂直集成代码的前提下，一次性打通 Playwright 浏览器自动化、GitHub/Linear/Jira、数据库、个人知识库与钉钉开放平台生态。
- **架构要点**：
  1. **传输最小集**：支持 `stdio`（本地子进程 MCP server）与 `Streamable HTTP`（远程/本地托管 MCP server），配置统一收敛在 `config.jsonc`（声明 server 列表、开关与归属范围，不膨胀数值调优项）；
  2. **按需发现守住预算与缓存（最关键设计）**：
     - 绝不把外部 MCP server 的几十上百个工具 Schema 默认塞进每轮请求；
     - 常驻只注入极薄的已启用 server 一行摘要 + 单一发现/调用适配器（或按需激活的 deferred schema 机制），确保聊天默认工具 Schema 仍严守 `TOOL_SCHEMA_TARGET_UNITS = 3,000`，且不破坏主会话 KV Cache 前缀稳定；
  3. **错误与预算边界一致**：外部工具参数错误归入 `RecoverableToolError`，长输出走既有截断 + 落盘续读约定，进程生命周期随 daemon 统一托管并支持优雅关闭与崩溃隔离；
  4. **层级边界**：按 DAG 规则将 MCP 客户端注册在 L5（与 `web`/`skills` 同级），工具适配落在 L8 `src/tools/`，子代理是否可用由角色声明显式门控（默认关闭防盲目扩散）。
- **明确非目标**：不做 MCP Server 市场/包管理器；不做 OAuth 动态浏览器弹窗流；不让外部 MCP 覆盖内置文件/命令/任务核心工具。
- **验收判据**：离线 mock MCP server（stdio + HTTP）覆盖发现、调用、超长输出截断、server 崩溃恢复、关闭清理；挂载 50 个虚拟外部工具时常驻 Prompt 与工具 Schema 预算增量满足门禁；实测 Playwright MCP 跑通“访问页面 → 断言/截图 → 返回证据”。

---

#### 候选 Spec C：钉钉交互式决策卡与“30 秒决策包”闭环

- **要解决的问题**：消除移动端拍板摩擦，把高价值决策从“手机上翻长报告 + 手敲带 ID 的斜杠命令”压缩为“30 秒看清风险 + 点一下按钮”。
- **架构要点**：
  1. **双向卡片回调通道**：在 `src/dingtalk/` 注册卡片动作回调监听（复用现有 Stream 长连接与 `callbackType: "STREAM"`），验权复用 `allowFrom` / `allowFromGroup`，按 `actionId` 幂等防连点，回调经统一 `Ingress` 路由到既有 `TaskControl` 或确认端口，绝不绕过核心控制面；
  2. **三个原生交互节点**：
     - `task_ask` 阻塞提问：支持附带 2–4 个结构化快捷选项按钮，点击直接等价于定向回复并唤醒任务；
     - 平台期/预算暂停：提供 `[继续一步/追加预算]`、`[切方案说明]`、`[按现状收尾]` 快捷操作；
     - 交付验收卡：展示结构化“30 秒决策包”（目标与验证证据对照 + Top 3 风险点 + 未覆盖盲区 + 分支/产物定位），并附轻量签收动作（`[标记已采纳]`、`[需要修改]`、`[暂搁置]`，不自动合并主干、不扩大外发权限）；
  3. **结构化决策包契约**：在任务汇报工具与 playbook 层面提供可选结构化字段或模板校验，保持 `capReply` 与用户文案形状规范，未配卡片模板或群聊场景优雅降级为现有纯文本。
- **明确非目标**：不做钉钉端复杂代码 diff 渲染器（深审归 Spec D）；按钮点击绝不静默执行 `git push` 或生产发布。
- **验收判据**：离线确定性 E2E 验证按钮回调幂等（连点两次只生效一次）、未授权人点击拒绝、回调直通 `TaskControl` 零额外 LLM 调用、无卡片模板时无损退回文本流程。

---

#### Spec 083–085 · Web 工作台与双主渠道演进

- **战略定位升级**：不再将 Web 界面局限为附属于钉钉的“极简只读审阅台”，而是以**完整、第一等的桌面主力工作台（Web Console）**为目标，与钉钉构成**可独立开关的双主渠道**（未来稳定后作为首推主界面，钉钉回归移动异步伴侣）。
- **配置与架构分层**：
  - `config.jsonc` 的 `channels` 段清晰划分为三部分：`channels.dingtalk`（默认关）、`channels.webapi`（默认开本地 socket）、`channels.web`（默认关，复用 `webapi` 的 Fastify 监听与 TLS，开启时要求 `webapi.enabled` 且配置了 `tcp`）；
  - 后端控制台 API 归属 `webapi`（独立命名空间 `/v1/console/*`，零破坏 OpenAI Responses 标准路径），运行时仍维持 `DingTalkTransport` + `WebApiTransport` 两个 `Transport`，通过窄端口 `WebConsolePort` 保持 DAG `0/0/0`；
  - 前端位于独立 `web/` 工作区（React + Vite + TypeScript + Tailwind CSS + shadcn/ui，离线零 CDN，构建产物落 `dist/web-ui/`）；
  - Markdown 渲染明确分工：聊天气泡与基础预览使用内置轻量渲染器，工作区/任务产出的独立 `.md` 文件通过受 `pathGuard` 与 `HttpOnly` Cookie 保护的原生后缀路径端点（`/v1/console/desks/:desk/raw/<scope>/*`）提供，支持新标签直开供浏览器插件（如 `pipiview` 后续扩展可选 HTTP 权限后）直接接管出版级渲染。
- **工作台演进**（进度见[设计记录](./specs/README.md)）：
  - **Spec 083（一期 · 底座与核心聊天/工位工作台）**：`channels.web` 配置与联合校验、`HttpOnly` 签名会话 Cookie、打通 `WebApiTransport.sendMedia` 与安全文件/Markdown Serve、会话/Desk/模型/上下文/用量核心 API、Codex 风格三栏聊天主工作台（含忙时实时 Steer/Stop、多图与文件拖放、`/` 命令面板、右侧文档/上下文预览）。
  - **Spec 084（二期 · 后台编排、多路审阅与工位资产中心）**：TaskLane 全景与 `task_ask` 交互决策卡、托管 Worktree Git Diff 审阅器（Unified/Split）、`optimize` 试验曲线、`compete` 多路方案对比、SubAgents/Jobs 实时输出与取消、工位 Memory/Journal/Events/Triggers/Skills/MCP 资产可视化中心。
  - **Spec 085（设置中心与应用配置管理）** 在现有配置体系上提供六个固定页面，一期覆盖自定义供应商、HTTP 与 stdio MCP 编辑和钉钉接入。

---

#### 候选 Spec E：声明式生命周期 Hooks（用户级确定性扩展面）

- **当前状态与立项前置条件**：**暂缓立项**。先用已落地的 Web Console + MCP + Triggers 在 1–2 个真实项目上稳定运行 1–2 周，沉淀真实痛点样本，确认“任务关单漏检 / 跨事件统一门控 / 外部通知”的刚需优先级高于其他候选（如 Spec F 外部执行器活体控制）后再正式开案。
- **要解决的问题**：把[去 Token 化](../docs/leverage/006-from-linear-to-compounding.md)、[验证前置](../docs/leverage/007-review-bandwidth.md)与[配额感知门控](../docs/leverage/008-compute-economics.md)收束到一个极小原语，补齐“运行时守不变量、模型做判断”的用户侧最后一公里——让用户无需改 Pipiclaw 源码就能把项目门禁与个人运维脚本接入受控运行时，而不必停留在 `AGENTS.md` / DoD 祈祷模型自觉，或在每份 `events/*.json` 里重复复制 `preAction`。
- **架构要点与裁剪意见（下次立项直接复用）**：
  1. **首版裁剪为 3 个核心切点，暂缓/重塑 `after_file_change`**：
     - **`before_task_close`（最高杠杆，必做）**：仅对 `outcome === "complete"` 的任务在关单前执行确定性门禁脚本，失败时阻断关闭并把截断后的失败证据作为 `RecoverableToolError` 交还任务负责人返工。立项设计必须显式解决三个关键细节：
       1. **与 `task_report` 的顺序冲突**：现行 `src/tools/task-manage/step-tools.ts` 要求先发 `task_report` 再调 `task_close`，若关单门禁打回，用户会提前收到“已完成”汇报；需通过关单门禁前移/预检，或延迟终报投递至门禁通过后再发出，避免割裂体验；
       2. **取消与强关逃生通道**：`outcome === "cancel"` 永不拦截；人类从聊天或 Web Console 显式强制关单需保留跳过逃生路径；
       3. **防死循环止损**：同一任务连续被关单门禁拦截达到上限后自动暂停交给人裁决，避免无限重试空烧 Token。
     - **`before_event_spawn`（控制面收口，必做）**：定时/触发事件派生任务前的统一探针切点（天然适配 `aiquota` 订阅配额水位、免打扰时段、前沿队列判空，退出码非 0 即 0 Token 静默跳过并记入事件历史）。它区别于单事件 `preAction` 的核心价值不仅是跨事件复用（DRY），更在于**控制面归属**：`events/*.json` 允许模型通过 `event_manage` 增改，而 Hook 归管理员/部署者独占，模型无法遗漏或绕过。
     - **`on_delivery`（极薄外联，必做）**：任务汇报或交付落盘后的纯异步非阻塞外联通知钩子（便于用户用几行脚本对接桌面弹窗、Bark/Pushover、Trilium/Obsidian 或自定义 Webhook，无需新增 `Transport`），失败仅记审计警告，绝不影响主流程结算与投递重试。
     - **暂缓/重塑 `after_file_change`**：Pipiclaw 是多执行器编排器，重型编码常委派给外部 CLI（`codex-cli` / `claude-code` / `pi-cli` 等）或经 `bash` 执行，均绕过内置 `edit`/`write`，直接照搬 Claude Code 的 `PostToolUse(Edit|Write)` 存在严重覆盖盲区；且跨文件修改时若逐次触发还会因中间态产生大量误报并占用 `src/tools/access-gate.ts` 独占期。首版建议暂缓（如后续要做，也只应放在工具批次结束后做秒级非阻断软提示 `Note: ...`）；相反，下次立项时应优先评估更贴合 Pipiclaw 架构的 **`after_subagent_settle`**（外部写委派结算后、唤醒主代理前，自动在对应 worktree 跑轻量确定性检查并把结果附在唤醒摘要中）。
  2. **配置归属与安全边界（必须守死）**：
     - Hook 定义优先统一收口在 `~/.pipiclaw/config.jsonc` 的 `hooks` 段（支持按 `desks`、事件类型等维度匹配，复用 `src/config/schema.ts` 单源 TypeBox Schema），直接继承 `src/security/path-guard.ts` 对 `config.jsonc` 的只读自保护；若未来支持工位级独立 Hook 文件，**必须同步纳入 `pathGuard` 禁写保护**，严禁模型读写或篡改 Hook 配置（防止绕过门禁或构成持久化命令执行提权面）。
  3. **运行协议、锁约束与可观测性**：
     - **零语言绑定协议**：运行时经 `stdin` JSON + 少量环境变量（如 `PIPICLAW_HOOK`、`PIPICLAW_DESK`、`PIPICLAW_CWD`、`PIPICLAW_TASK_ID`）传入上下文，退出码 `0` 放行、非 `0` 拦截/告警；
     - **严格锁外执行**：复用 `src/executor.ts` 执行，带强硬超时上限与输出头尾截断，**严禁在 `withTaskMutation`、`ToolAccessGate` 独占期、`DeskMemoryQueue` 或 `ChannelQueue` 锁内同步执行外部 Hook**；
     - **零模型税与可排障**：Hooks 是确定性基础设施，不向系统提示词和工具 Schema 注入额外负担；配置与触发记录须接入 `/doctor` 校验、Web Console 资产页只读展示及结构化审计日志，并提供全局/单条 `enabled` 开关作为排障逃生舱。
- **明确非目标**：不做通用 JS/TS 进程内插件沙箱；不做可任意篡改会话历史或伪造模型回复的中间件链；不内置各家厂商私有配额 API 客户端；不往 `config.jsonc` 膨胀重试/退避等数值微调旋钮。
- **验收判据**：单测与离线确定性 E2E 验证各切点触发时机、`task_report` 与 `before_task_close` 不产生“先报喜后打回”的分裂、`cancel` 永不拦截与连续失败止损、锁外执行与超时清理、`before_event_spawn` 拒绝时 0 provider 调用、`on_delivery` 失败不影响结算，以及 `pathGuard` 阻断模型篡改 Hook 配置。

---

#### 候选 Spec F：主力外部执行器“双向活体协议”试点（External Live Steer）

- **当前状态与重启条件**：**降级为长期观察、暂不立项**。仅当同时满足两个条件时再重新立项：① 高频使用的主力外部 CLI 中至少有两家（不仅限与内置 SDK 同源的 `pi-cli`）收敛出官方承诺向后兼容的双向控制协议（如标准 ACP 或稳定 JSON-RPC）；② 真实使用证明下文“中断并自动冷续跑”的数秒重启耗时或当前工具调用中断损失已构成高频痛点。
- **暂不立项的评估结论（ROI 与架构风险）**：
  1. **现有冷 `--resume` 底座已吃掉约 80% 价值**：5 家结构化外部 harness（`claude-code`、`codex-cli`、`pi-cli`、`cursor-cli`、`antigravity-cli`）全部已支持 `resumable: true`，且 `src/subagents/external/run.ts` 在 `cancel` / `timeout` 后仍先解析 `events.jsonl` 保留 `sessionId`（`claude-code` 甚至提前预设 `--session-id`）。双向热 `steer` 相对冷续跑的净增量仅剩省去数秒冷启动和避免打断当前单个工具调用。
  2. **覆盖面割裂，且不能直接解决“主动报阻塞”**：目前仅 `pi-cli` 拥有原生清晰的双向 RPC（但与内置子代理同源 `@earendil-works/pi-coding-agent`，异构边际价值最低）；`claude-code` 双向 `stream-json` 存在上游漂移与兼容端点差异维护税；其余三家无头模式尚不支持简单 `stdin` 热 steer。同时外部 CLI 并无 `report_parent` 工具，双向管道无法直接带来“主动报阻塞”——反而在现有“一轮一短进程”模式下，外部代理遇阻塞带问题退出并唤醒主代理、再由主代理冷 `--resume` 已天然闭合。
  3. **正面冲击现行最强的崩溃恢复与租约护城河**：现行 `detached: true` + `eventsFd` 直写 + 开局 `child.stdin.end()` 保证了子进程干完必然自然退出且 daemon 崩溃不打断外部编码；改为 `stdin` 长连后，子进程干完会停在 idle 等父进程关 `stdin`（必须跨进程重写 `accepting → closing → settled` 竞态状态机，终态漏判会永久死占写租约与并发槽），且 daemon 崩溃触发 `stdin EOF`（或若改 `stdout` 为 `pipe` 触发 `SIGPIPE`）可能直接中断正在跑的外部编码代理。
- **优先替代方案（10x 性价比 · 中途改口真痛时优先做）**：
  - 不引入跨进程双向管道，改为在 `subagent_run op=follow_up` 上为运行中的可恢复外部 run 提供显式**“中断并自动冷续跑”（Interrupt-and-Resume）**路径（消除当前 `src/subagents/external/dispatch.ts` 拒绝运行中 `follow_up` 且 `cancel` 结算 `announce: false` 导致无法一步链式续接的摩擦）：
    1. 优雅发送 `SIGTERM` 中止当前进程组，在 `SubAgentRunManager` 锁外等待其正常结算并提取保留的 `sessionId`（复用 `src/subagents/internal/follow-up.ts` 的 `wait_closing` 模式）；
    2. 立即复用该 `sessionId` 与同一工作目录/worktree 发起冷 `--resume` 携带新指令（若停得过早尚未落盘 `sessionId`，清晰返回 `RecoverableToolError` 提示新开一轮）；
    3. 一次性覆盖全部 5 家可恢复外部 CLI，零双向管道、零 `SIGPIPE`、零 idle 死锁，100% 保留现有 daemon 崩溃无损接管护城河。
- **若未来重启真双向协议的架构红线**：
  1. **克制选型，拒绝强行大一统**：仅在 `src/subagents/external/harness.ts` 增加可选能力声明（如 `supportsLiveSession?: boolean`），绝不给不支持双向协议的外部 CLI 写脆弱的 PTY 键盘模拟；
  2. **复用现有控制面与锁不变量**：对外工具面零新增，统一走 `subagent_run op=follow_up`，在 `SubAgentRunManager` 的 per-run 串行队列内完成 live steer / closing 等待 / 冷 `--resume` 衔接；
  3. **崩溃降级与租约回收绝不倒退**：保持 `stdout` 落盘与 `src/subagents/external/reconciliation.ts` 冷回收可靠度不降级，关闭临界区与超时止损必须确保不会残留 idle 进程死占写租约。
- **验收判据**（按所选路线对应验收）：中断续跑路线验证 `SIGTERM → 等结算 → 保留 sessionId 自动冷续跑` 全链路与早停无 `sessionId` 清晰降级；若未来启用双向协议路线，离线 mock 双向外部进程 E2E 需额外验证运行中 `follow_up` 实时送达、idle 退出不泄漏写租约，以及 daemon 重启后冷接管不丢账本与租约。

---

#### 候选 Spec G（二期复利）：现实梯度回流与可选混合记忆检索

- **前置启动条件**：**必须在 Spec C / D 落地并稳定积累真实交付审阅样本后再启动**，严禁在无真实反馈数据时凭空搭建重型自学习系统。
- **架构要点**：
  1. **关单之外的采用与修改 Diff 记录**（严格遵循[产品蓝图](./product-roadmap.md)核心取舍）：
     - 不阻塞任务自动关单；在工位侧以极薄 append-only 账本记录交付后的结局（`accepted` / `edited_then_accepted` + 精简 Human Edit Diff 引用 / `rejected` + 原因 / `unknown`），由 Spec C 卡片按钮、Spec D Workbench 签收或显式命令写入；
     - 配套离线周期归因流程：定期成批审视失败与高修改样本，生成候选回归用例、Hook 规则或候选 Skill Diff，必须经过 `evals/` 锚点正反例对照且由人工确认后晋升，彻底杜绝无护栏自改写导致的“补丁膨胀”或“上下文坍塌”。
  2. **可选混合记忆检索**：
     - 保持 `state/search-index/<desk>.sqlite` “派生可随时删除重建”的零负担设计；
     - 在现有 FTS5 之上提供可选的轻量向量检索（本地或外部 Embedding API + RRF 融合），重点服务跨月 `session_search`、归档任务与中英混排概念召回；未配置 Embedding 时 100% 退回现有零依赖 FTS5，不引入强制重依赖。
- **明确非目标**：绝不允许模型在干活中途自动静默改写 `workspace/skills/` 或 `SOUL.md`/`AGENTS.md`；不引入独立外部向量数据库服务。
- **验收判据**：离线回放验证采用/改稿账本不影响任务关单且可追踪至产物版本；混合检索在跨语言/同义词基准集上对比纯 FTS5 有可量化的召回提升，删库重建后一致恢复。

---

## 5. 跨 Spec 共同红线与立项准入守则

后续从本文拆出每一份具体 `dev-docs/specs/<NNN>-<slug>/design.md` 时，必须同时守住以下七条工程红线（呼应[设计哲学](./design-philosophy.md)与 [AGENTS.md](../AGENTS.md)）：

1. **先答七问再写代码**：真相存在哪里？重启后如何继续？并发时谁拥有写入权？失败时如何停止？花费如何受控？行动凭什么被证明？用户如何撤销或修复？
2. **严守 DAG 与体积门禁**：`npm run arch` 维持 `0/0/0` 零例外、单文件 ≤ 900 行；新增顶层 `src/` 目录须同步登记架构规则；常驻 Prompt 守住 `350u` / `700u`、工具 Schema 守住 `3,000u`。
3. **零配置膨胀**：`src/config/schema.ts` 只承载产品意图与能力开关，不新增数值微调旋钮；保持 `schemas/config.schema.json` 同步无漂移。
4. **双主力渠道一致，TUI 保持小而精**：能力设计面向钉钉与 Web API 两大主力渠道，传输层与内核解耦；`pipiclaw tui` 继续保持轻量伴侣定位，不堆重型 UI 特性。
5. **模型面只做减法或高信噪比扩展**：每新增一个暴露给模型的工具或字段，必须同步评估对 35B 级中小模型的选型负荷，优先复用既有控制面或采用按需发现。
6. **真实验证优于纸面优雅**：机制正确性靠离线确定性 E2E（含变异检查与独立进程崩溃恢复）守门，行为收益靠真实模型对照与真实采用结果证明；无实测正收益的复杂分支坚决删除。
7. **Spec 生命周期纪律**：每一项落地并完成稳定期后，将持久契约沉淀进[架构文档](./architecture.md)、[用户文档](../docs/README.md)与 `src/playbooks/`，7 天后从工作树退场，并回刷本文对应条目状态。
