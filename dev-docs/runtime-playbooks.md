# Runtime Playbooks 与知识分层

Pipiclaw 把当前版本的产品机制和用户自己的工作方式分开维护：常驻提示词只保留必要边界，机制知识通过同一套扁平 playbook 目录按需读取，不在 workspace 留升级后会漂移的副本。

## 四层模型

| 层 | 内容 | 更新者 | 加载方式 |
|---|---|---|---|
| System prompt | 安全边界、资源所有权、最小恢复纪律 | Pipiclaw | 常驻 |
| Runtime playbooks | memory/event/task/subagent 的操作与恢复知识 | Pipiclaw 包 | metadata 常驻，正文按需 read |
| Workspace AGENTS.md / skills | 团队策略、偏好、环境 SOP、第三方工具用法 | 用户与 agent | 规则注入，skills 按需加载 |
| Task 契约与记录 | 单项工作的 Goal、DoD、进展与证据 | 负责人维护正文，运行时维护状态 | 首步契约，后续按需 brief |

“这个版本怎样工作”放 playbook，“团队希望怎样工作”放 AGENTS/skill，“当前做到哪里”放 task。只有不能漏掉的少量通用纪律留 system prompt；不要复制 runtime 手册到 workspace，运行时也不改写内置 playbook。

## 同一套渐进加载机制

所有指南都在 `src/playbooks/*.md` 同一层。常用操作、低频配置和异常恢复各自是独立 playbook，都通过现有 metadata、门控、目录和 read 加载；目录构建时进程读取文件并解析元数据。模型只看到筛选后的目录，正文经 `read` 按需进入上下文，相对链接不会触发递归加载。安装目录的读写范围见[文件工具路径规则](../docs/security.md#22-文件工具默认允许与硬性拒绝路径)。

```yaml
---
name: task-lead
description: TASK_STEP 必读主干：推进、等待、维护 DoD 与汇报关单。
requires-tools: task_report
order: 70
---
```

| 字段 | 作用 |
|---|---|
| name | 必须等于文件名，不含 .md |
| description | 目录里的操作触发器，上限 100 字符；中文意图配必要英文标识，优先短而明确 |
| requires-tools | any-of 门控：一个都没注册时不显示；不是工具激活声明 |
| task-modes | 可选任务会话模式门控（`standard`/`optimize`/`compete`/`evolve`）：仅在任务会话内过滤不适用的模式手册，聊天侧仍按 `requires-tools` 展示 |
| order | 唯一非负整数，按数值升序；常用间隔 10，需要时插入中间值 |

时间和时区偏移明确的单次文本提醒、范围明确的单角色委派，以及明确的记忆存取可直接用工具。单纯查询任务列表可直接调用工具。创建或变更任务先读 task-manage，后台首步读取 task-lead 和适用的模式指南，两者可以并行。依赖前一步结果的操作需要分批，例如等事件 show 返回再构造 update。指南用相对链接指向复杂分支，已有内容仍在上下文就复用，压缩丢失后按需重读。也可以从目录直达相应指南。

构建仍由原脚本复制顶层 Markdown 到 dist/playbooks/ 并清理退役文件；源码 checkout 优先读 src/playbooks/。path guard 对整个 playbooks 目录只授予读取例外，不授予写入或其他能力。

## 当前目录

下表的文件名、顺序、工具门控和任务模式门控由现有目录测试与 metadata 对账，正文不做逐字快照。

| Playbook | order | 门控工具 | 任务模式（`task-modes`） | 读取场景 |
|---|---|---|---|---|
| `runtime-orientation.md` | 10 | 恒在 | 全部 | 工位模型、执行环境、上下文时效、`/desk` 与 daemon 宿主 |
| `runtime-files.md` | 11 | 恒在 | 全部 | 文件地图、所有者、增长特征、存放规范与路径守卫 |
| `runtime-cleanup.md` | 12 | 恒在 | 全部 | workspace/工位积压文件的红线保护、轻/标/深三级清理与安全执行 |
| `memory-operations.md` | 20 | `memory_save` / `memory_search` / `memory_forget` / `session_search` | 全部 | 事实存取、替换遗忘、多人归属与双检索 |
| `learning-and-skills.md` | 25 | `skill` / `memory_save` / `memory_search` | 全部 | 知识沉淀阶梯、后台反思试用期与 skill 创作维护 |
| `outbound-media.md` | 30 | `send_media` | 全部 | 附件格式大小限制、发送恢复与交付回执 |
| `outbound-group.md` | 31 | `send_group_message` | 全部 | 已知群主动发言、真实 `@` 成员、避噪与降级回报 |
| `event-scheduling.md` | 40 | `event_manage` | 全部 | 定时/周期事件、preAction 门控、task 模板、远期提醒与改删 |
| `background-jobs.md` | 50 | `job` | 全部 | 长跑命令、超时、结果和取消 |
| `agent-delegation.md` | 60 | `subagent` | 全部 | 多角色取舍、并行隔离与独立核验 |
| `delegation-inline.md` | 61 | `subagent_inline` | 全部 | 无合适角色时配置临时内置执行者 |
| `delegation-recovery.md` | 62 | `subagent_run` | 全部 | 失败、卡顿、lost、续接与清理 |
| `task-manage.md` | 65 | `task_create` | 全部 | 聊天立项、契约、进度与管理 |
| `task-lead.md` | 70 | `task_report` | 全部 | 后台任务必读，覆盖步骤推进、等待、验证、交付与关闭 |
| `task-verify.md` | 71 | `task_report` | 全部 | 独立核验、返工和外部动作前的证据检查 |
| `task-recovery.md` | 72 | `task_report` | 全部 | 暂停、重启、超时、预算耗尽和周期实例交接 |
| `task-compete.md` | 73 | `task_create` / `task_report` | `compete` / `optimize` / `evolve` | 多路择优：并发探索、去偏评审与主干融合 |
| `task-evolve.md` | 74 | `task_create` / `task_report` | `evolve` | 持续演进：工位活资产、演进清单、到期回查与脚本蒸馏 |
| `task-optimize.md` | 75 | `task_create` / `task_trial` | 全部 | 指标优化：立项 Pre-flight、硬评测保留/回滚与平台期破局 |

聊天读 task-manage，任务会话读 task-lead；按实际工具门控，两者不会在正常 chat/task 目录中同时出现。完整 brief 直接指向 task-lead 和适用的模式指南，恢复或上一步异常时在输入旁提示 task-recovery。任务没有 task_create、memory_save、event_manage，不能换文件写入绕过。任务仍有 memory_forget，仅处理用户明确指定的遗忘请求。

agent-delegation 按 subagent 工具门控，不是恒在。第三方 skill 自带的外部工具规则不由它替代。当前 desk、workspace、工位状态目录、实际 cwd 和频道地址由运行时动态提供，静态指南不推测它们；工位概念见[架构文档](./architecture.md)与[交互与命令](../docs/interaction-and-commands.md#工位desk与频道channel)。

## 编写与验证

1. **按操作组织**：适用环境 → 选择分支 → 正常流程 → 成功证据 → 失败下一步。普通委派不必读 inline，写事件模板不必读后台任务执行协议。
2. **只写产品特有知识**：默认模型已有通用能力。脆弱流程给精确顺序，开放问题给判断条件，不把所有工作固化成流水线。
3. **各有归属**。参数与单位保留在 schema，聊天契约在 task-manage，步骤等待与汇报在 task-lead，独立核验与返工在 task-verify，委派隔离和续接分别在 agent-delegation 与 delegation-recovery。操作点可留关键安全提醒。
4. **触发器要短而准确**：新增独立指南会增加常驻目录成本；预算分两层看——固定运行时正文严守 `RUNTIME_PROSE_TARGET_UNITS`（`350u`），真实会话（`CHAT`/`TASK`/`REQUEST`）的“正文 + 目录”合计严守 `RUNTIME_PROMPT_TARGET_UNITS`（`700u`）。优先用精准的工具或 `task-modes` 门控减少无关条目，不靠提高预算掩盖膨胀。
5. **区分施动者与授权**：斜杠命令由用户发送，不是模型工具；已有明确授权就执行，缺少必要信息或扩大范围才询问。
6. **示例必须合法**：对照序列化代码核实 JSON、字段、类型、必填项和单位；错误要给模型可直接执行的下一步，引用真实协议不得变形。
7. **量实际读取路径，不机械压缩按需正文**。运行 `npm run playbooks:measure` 查看总量、普通路径和按需组合。每次后台任务首步必读的 `task-lead.md` 严守 `800u` 以内；其余按需读取指南（`runtime-*`、`event-scheduling`、`learning-and-skills`、`memory-operations`、`task-optimize`/`compete`/`evolve` 等）**不进入常驻系统提示词，不设机械字数上限**，以“讲透产品机制、防住真实失效、单跳自足”为准，不为凑字数压成电报体或删掉关键边界与示例；真正需要严控短小的是 frontmatter 中的一行 `description` 触发语（确保各真实 profile 合计守住 `700u`）。
8. **与代码共同验证**：沿用 metadata、目录不含正文、path guard、构建复制与事件样例测试，扩展其已有场景核对链接/分流。机制变化跑 unit/e2e，选路与执行质量由 eval 验证，不固定中文措辞。

## 第三方工具与工作区规则

内部与已配置的外部 Agent 通过 subagent/subagent_list/subagent_run 驱动。job/委派完成自动唤醒发起方，先完成独立工作，只剩等待就结束回合，不用 bash async、event 或轮询包裹等待。

未配置为委派角色的工具，其 CLI 命令、状态协议和检测脚本属于用户安装的 skill/可执行文件；长命令用 background job，外部条件探测用 event preAction。不捆绑第三方协议，不让产品手册替代其 skill。

工作区 AGENTS 保存共同规则和团队要求；skills 保存可复用流程，具体来源与刷新见 [Skills 指南](../docs/skills.md)。角色正文聚焦职责、约束和交付标准。用户自己的组织要求保留，重复的 runtime 机制改为引用内置指南。
