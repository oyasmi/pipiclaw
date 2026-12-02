# 0.9.x 版本迭代复盘与 0.9.6（Beta）工程思考

- **记录日期**：2026-12-02
- **统计基线**：`v0.9.0`（2026-08-17）→ `v0.9.5`（2026-11-08）→ `0.9.6-beta.5` + `HEAD`（`f7ef0dc`，2026-12-02）
- **定位说明**：本文记录 0.9 系列跨版本的架构演进脉络、0.9.6 beta 阶段的改动拆解以及面向后续版本发布的工程反思。文中的行数、用例数与预算数字对应快照时刻；判断当前行为请以源码、[架构文档](../architecture.md)、[CHANGELOG](../../CHANGELOG.md) 和[用户文档](../../docs/README.md)为准。

---

## 一、0.9.0 → 0.9.5：从钉钉助手到独立个人 Agent 运行时

在 2026-08-17 至 2026-11-08 约 12 周内，0.9.0–0.9.5 共发布 6 个正式版（累计 275 个 commits），完成了三次结构性跃迁：

1. **委派体系从“跑通外部 CLI”走向“低延迟、可控成本的异构协作”**（0.9.0 → 0.9.4 → 0.9.5）：统一内/外部子代理生命周期，接入 `claude-code` / `codex-cli` / `cursor-cli` / `exec`；示例从“岗位角色模板”收敛为“能力与成本分档”，并发共享等待与合并唤醒显著压低轮次延迟。
2. **记忆与任务经历“先减法、再彻底解耦”的两次重写**（0.9.1 → 0.9.3 → 0.9.5）：记忆从 6900 行的 5 层每轮召回重构为“一事一文件 + 按需检索 + 单一反思 pass”；长程任务从“借用聊天队列 + 模型自报状态”演进为“独立 TaskLane 会话 + 运行时从客观事实推导状态”。
3. **传输、工位与工程基础设施全面定型**（0.9.2 → 0.9.4 → 0.9.5）：先后补齐原生文件 I/O、零成本确定性 E2E、自动化行为评测闭环、12 层单向 DAG 架构门禁，最终将“助手工位（Desk）”与“传输渠道（DingTalk / Web API / TUI）”彻底拆离。

### 1.1 分版本里程碑总览

| 版本 | 发布日期 | 改动体量（相对上一版） | 关键 Spec | 核心里程碑与取舍 |
| --- | --- | --- | --- | --- |
| **v0.9.0** | 2026-08-17 | 43 commits<br>+18,980 / -6,432 | 040, 042, 043 | **统一委派运行时与外部代理接入**：建立内/外部共享的 `SubAgentRunManager` 生命周期（幂等结算、用量归集、120s 同步宽限、`/stop` 不误杀在途委派）；支持 `claude-code` / `codex-cli` / `exec` 与 `follow_up` 续接；引入可信 `internalWake` 两阶段 claim→finish 防伪造唤醒；持久化活跃会话指针与 `/project` 范围守卫。 |
| **v0.9.1** | 2026-08-27 | 27 commits<br>+7,184 / -8,022 | — | **稳定性止血与机制减法**：修复“含工具调用的对话窗口静默丢弃全部持久记忆写入”的严重缺陷；任务控制 v3 裁减冗余字段并合并核验路径，消除 `waitingFor: "verification"` 死锁；`/new` 改为带外原子切换，压缩让位于新用户消息；全部 8 份运行手册按代码重写；收紧外部委派环境变量脱敏与 realpath 边界检查。 |
| **v0.9.2** | 2026-08-30 | 54 commits<br>+18,794 / -8,149 | 044, 046, 047, 048, 049 | **契约收缩与确定性基础建设**：落地原生 `FileStore` 文件 I/O（告别 shell 文本捕获依赖，新增 `glob`，字节级 `edit` 与原子写）；按调用形态拆分工具 Schema，使非法参数组合不可表达（`task_*`、`subagent`/`subagent_inline`）；建成离线零成本确定性 E2E 套件；补齐钉钉入站图片全链路；修复含 `/` 群 ID 重启后静默丢失子代理/记忆状态的严重缺陷；依据 115 次真实运行数据上调委派预算并增加实时进度回执。 |
| **v0.9.3** | 2026-10-07 | 58 commits<br>+32,303 / -20,455 | [050](../specs/050-memory-v2/design.md), [051](../specs/051-long-horizon-task-loop/design.md), [052](../specs/052-task-lead/design.md) | **记忆 v2 + 任务负责人模式 + 评测翻新**：记忆彻底重写为“一事一文件 + 生成索引 + 按天 journal + 单一 reflect pass”，取消每轮召回；任务收口为一次性项目（Goal / DoD / 工作项 / 独立任务会话 / 团队板 / 步数与美元预算），周期工作改由事件模板按次实例化，核验 `VERDICT` 改为参考信息而非硬门禁；完成工具契约审计（修复 `edit` 绕过写守卫等）、外部角色去岗位化、AI 卡片按 turn 代际隔离，以及评测 `TrialRecord v4`。 |
| **v0.9.4** | 2026-10-17 | 46 commits<br>+24,813 / -13,826 | [053](../specs/053-user-facing-copy/design.md), [054](../specs/054-code-organization/design.md), [055](../specs/055-pi-1.2-upgrade/design.md), [056](../specs/056-eval-workflow/design.md), [057](../specs/057-autonomous-evals/design.md) | **对外文案治理 + 架构强制分层 + 无人评测闭环 + Pi 1.2**：按受众严格隔离模型文本与用户中文文案，结构化 199 处告警日志；将源码重构为 12 层单向 DAG 并接入 `npm run arch` 机器门禁；落地 `eval cycle` 正反例评分器自检、封存证据重放与客观基线晋升；升级 Pi SDK 1.2.0；补强委派并发共享等待、合并唤醒与内置子代理重试/备用回退。 |
| **v0.9.5** | 2026-11-08 | 87 commits<br>+47,576 / -18,915 | [058](../specs/058-dots/design.md)–[067](../specs/067-execution-latency/design.md) | **Desk + Web API 渠道平面 + 独立任务车道（最大架构跃迁）**：单助手多工位（`workspace/desk-<name>/` + `desk-bindings.json` + 可选 `desk.json` `cwd`）取代按频道隔离与 `/project`；`dingtalk` 与 OpenAI Responses `webapi`（HTTP/WS）并列，`pipiclaw tui` 改为 Web API 客户端；任务迁入独立 `TaskLane`（每工位 3 并发 / 全局 5 并发），由运行时从客观事实推导 `queued/running/waiting/paused`，彻底移除等待票与 `task_step_end`；新增 `cursor-cli` harness、共享技能目录 `~/.agents/skills/`、10 秒聊天快返窗口、Pi SDK 1.4.0，并移除 Brave 默认改用 DuckDuckGo。 |

### 1.2 0.9.0–0.9.5 沉淀出的三条高价值工程规律

1. **先做减法再做扩展，才不会把复杂度固化进地基**：0.9.1（净删行数）、0.9.2（工具 Schema 收缩）、0.9.3（记忆 v2 砍掉 6900 行旧链路）、0.9.4（纯重构不改行为建立分层门禁）为 0.9.5 的大重构清出了通道；没有 0.9.4 的 `npm run arch`，0.9.5 同时落地 Desk + Web API + TaskLane 极易演化成循环依赖泥潭。
2. **凡是“必须成立”的不变量，最终都会从 Prompt 迁入运行时代码**：从 0.9.0 的可信 `internalWake`、0.9.2 的工具契约拆分，到 0.9.5 取消模型自报 `state`/等待票改由运行时推导状态，反复印证了[设计哲学](../design-philosophy.md)中的核心原则——模型负责判断，运行时守住不变量。
3. **测试分层清晰才能支撑高频大改**：0.9.2 建成零成本确定性 E2E（验证机制与恢复）+ 0.9.4 建成可重放的行为评测（验证真实模型行为质量）后，大幅重构不再依赖昂贵且不稳定的端到端手工回归。

---

## 二、0.9.6（Beta 阶段）改动拆解

自 `v0.9.5` 以来（`2026-11-08` → `2026-12-02`，历经 `beta.1`–`beta.5` 及后续提交 `f7ef0dc`），0.9.6 已累计 **63 commits、675 文件变更、+42,533 / -19,758 行**（净增 +22,775 行），体量已接近 0.9.5 整版。

### 2.1 代码变动热点分布（`v0.9.5..HEAD`）

| 模块 / 目录 | 变更文件数 | 新增行 | 删除行 | 净变更 | 主要驱动因素 |
| --- | ---: | ---: | ---: | ---: | --- |
| `test/` | 129 | +9,018 | -1,285 | +7,733 | FTS5、worktree/租约、外部委派加固与 `optimize` 确定性 E2E |
| `src/subagents/` | 37 | +4,235 | -1,199 | +3,036 | `antigravity-cli`、worktree/租约、失败分级、执行摘要与协作体验（068/073/074/075） |
| `src/tasks/` | 16 | +1,820 | -91 | +1,729 | 四种任务模式与 `optimize` 运行时（worktree/评测/账本/平台期状态机，076） |
| `src/memory/` | 23 | +2,576 | -1,253 | +1,323 | `node:sqlite` FTS5 索引、反思耐久度分流与标识符锚点核验（072/074） |
| `src/tools/` | 33 | +2,136 | -1,245 | +891 | 原子多块 `edit`、软提示、`rg`/`glob`/`bash` 收敛与 `task_trial`（070/076） |
| `src/runtime/` | 18 | +1,191 | -404 | +787 | 后台工位解耦、TaskLane 接入模式守卫与停机/恢复加固 |
| `src/desk/` & `src/app/` | 6 | +819 | -178 | +641 | `--here`/`--cwd`、工位归档、本地 Web API 开箱即用与首启登录引导 |
| `src/web/` & `src/webapi/` & `src/tui/` | 20 | +1,110 | -348 | +762 | Parallel 搜索与有界回退、增量流式输出、SSRF 防护 |

### 2.2 五大核心改动主线

1. **高杠杆任务模式与指标优化运行时（`beta.5`，[Spec 076](../specs/076-task-modes-and-optimize/design.md) + [Leverage 006–008](../../docs/leverage/README.md)）**
   - 引入扁平四模式：`standard`（标准任务）、`optimize`（指标优化）、`compete`（多路择优）、`evolve`（持续演进）。
   - `compete` 与 `evolve` 保持零重型运行时，通过按需 Playbook（`task-compete.md`、`task-evolve.md`）提供多路差异轴/盲评融合与活资产/脚本蒸馏范式。
   - `optimize` 作为一等运行时落地：独立 Git worktree（`pipiclaw/opt/<id>`）、`task_trial` 试验前执行 **SHA-256 `immutablePaths` 不可变边界校验**（防改测试刷分）、双通道标准 JSON 评测结果解析（`PIPICLAW_EVAL_OUTPUT` / stdout 末行）、原子 Keep（commit）或 Revert（`reset --hard` + `clean -fd`）、`experiments.jsonl` 权威账本与崩溃归档恢复、首次平台期自动触发一次 `PIVOT_REQUIRED` 换向破局，二次平台期或连续评测错误硬暂停。
   - 配套补齐 `docs/leverage/` 三阶八篇体系（新增 `006` 复利进化、`007` 验收带宽、`008` 算力经济学）。

2. **外部委派升级：新 Harness + Worktree 隔离 + 协作体验与客观执行摘要（`beta.1` / `beta.2` / `beta.4`，Specs [068](../specs/068-antigravity-cli-harness/design.md), [073](../specs/073-external-subagent-hardening/design.md), [074](../specs/074-post-070-073-hardening/design.md), [075](../specs/075-external-agent-ergonomics/design.md)）**
   - 接入 `antigravity-cli`（`agy`），形成 Claude Code / Codex / Cursor / Antigravity 四大结构化外部 Harness。
   - 支持托管 Git worktree（`worktree: true`）与读写 checkout 租约（`verify` 共享读租约、写委派独占写租约，阻断主会话 `write`/`edit` 踩踏，并明确声明不覆盖 `bash` 与外部进程）。
   - 落地 8 类结构化失败分级（`auth_required`、`quota_exceeded`、`invalid_model`、`resume_rejected` 等）、无副作用执行前失败标记与无效 `follow_up` 自动拦截、续接 `expectedSessionId` 核对、以及 `pgid`/`lstart`/僵尸进程清理与 CPU 探活加固。
   - 落地同事式协作范式与四大 Harness 确定性 `ExecutionDigest`（置于 `<untrusted_agent_output>` 之外）、头 60% + 尾 40% 输出摘录、失败/超时仍保留部分文本与 `workspaceSummary`、非 Claude Harness 任务置顶与 `follow_up` 去重、宽容解析带 Markdown 修饰的 `VERDICT`。

3. **冷存储 SQLite FTS5 全文索引与记忆锚点核验（`beta.3`，[Spec 072](../specs/072-transcript-search-index/design.md)）**
   - 每工位维护增量 `node:sqlite` FTS5 派生索引（删库即重建），覆盖全量对话、轮转日志与归档任务，查询前增量追平、剔除注入块与推理段、支持英文词元与中日文二元组 BM25 排序。
   - `memory_search` 并轨共用该库；反思 pass 新增耐久度分流（瞬态信息进 journal）和**标识符出处锚点核验**（路径、URL、hash、版本、端口必须在源语料中出现才可落盘持久记忆）。

4. **Prompt 缓存闭环、工具人体工学、搜索回退与评测可信度（`beta.3`，Specs [069](../specs/069-prompt-cache-and-playbooks/design.md), [070](../specs/070-tool-ergonomics-and-exposure/design.md), [071](../specs/071-eval-reliability-and-budget/design.md)）**
   - 聊天与内置子代理复用会话缓存，`/context` 呈现缓存命中，任务核验指南按需加载，新增轻量只读模板 `pi-scout`。
   - `edit` 支持单快照原子多块编辑、歧义行号定位与 CRLF 兼容；覆盖未读/外部变更文件输出非阻塞软提示；`grep` 优先用 `rg` 并维持读守卫，`glob` 分页，`bash` 内联预算收紧到 30 KiB / 1000 行；`web_search` 接入 Parallel Search API 与单次有界故障回退。
   - 评测体系将评分绑定到可重放证据、按领域拆分 controls 并细化 `oracleFingerprint`。

5. **开箱体验、工位人体工学、安全边界与 Breaking 变更（`beta.1` / `beta.2` / `beta.3`）**
   - 新装 app home 默认开启本地 `webapi`（socket + `127.0.0.1:8787`，仅存 bearer key SHA-256），首次 TTY 启动无凭据自动引导登录；Web API 与 TUI 支持文本/推理增量流式输出与 `response.cancel`。
   - 新增 `pipiclaw tui --here`、`--cwd`、`/desk cwd`、`/desk archive|unarchive`；统一 `bash`/后台作业/事件传感器使用工位 `cwd`；补齐钉钉语音转写、20 MB 文件收发与回复引用。
   - **安全加固**：全面禁止模型读写控制平面文件（`auth.json`、`channel.json`、`security.json`、`models.json`、`tools.json`、`settings.json`、`state/`，含自定义 `PIPICLAW_HOME`）及 `~/.claude`/`~/.codex` 凭据；封堵 Jina fetch 绕过网络守卫的 SSRF 缺口；命令守卫词法化解析并 fail-closed；升级 Pi SDK `1.4.0 → 1.5.0 → 1.5.2`，收口请求态凭据解析与停机 OAuth 落盘。
   - **Breaking 行为变更**：报告频道离开工位后，非暂停任务与任务型定时事件**不再冻结，会继续后台执行**，回执暂存 `tasks/.delivery/` 待原频道切回或 `/tasks adopt` 后按序补发。

---

## 三、工程评论与反思

### 3.1 值得坚持的优势

1. **问题来源于真实重度使用，而非凭空加功能**：0.9.6 几乎每一组 spec 都对应一个真实痛点——外部代理黑盒与误改代码（073/075 + worktree）、长程记忆幻觉与检索失明（072）、多仓库与首次上手摩擦（beta.2）、以及“线性定时任务无法把额外算力转化为质量上限”（076）。
2. **代码不变量与模型自由度的切分非常克制**：
   - Spec 075 把运行时客观观测到的 `ExecutionDigest` 放在 `<untrusted_agent_output>` 之外，直接补齐主代理复核外部代理结果时的事实依据。
   - Spec 076 只为 `optimize` 构建硬运行时（防改测试刷分、Git 原子 Keep/Revert、平台期熔断），而把 `compete` 和 `evolve` 保持在按需 Playbook 层，避免了过度抽象和状态机膨胀。
3. **高增速下仍保持了极强的架构与预算纪律**：
   - 在净增 2.28 万行代码后，[architecture-baseline.json](../../scripts/architecture-baseline.json) 仍维持 **0 跨层违规（R1）、0 循环依赖（R2）**，Knip 死代码为 0；单测达 156 文件 / 1073 用例，确定性 E2E 达 30 文件 / 75 用例，且核心链路做了变异检验（Mutation Check）。
   - 依赖 Spec 069 的渐进加载与缓存设计，在新增 3 份任务模式手册后仍守住了常驻系统提示和工具 Schema 预算红线。
4. **安全边界从“防误操作”升级到“对抗级防线”**：控制平面读写隔离、Jina SSRF 封堵、词法级命令守卫 fail-closed、`immutablePaths` SHA-256 校验、续接 `expectedSessionId` 核验，整体防护深度已明显高出一般个人 Agent 工具。

### 3.2 需要警惕的风险与结构性压力

1. **单版本范围偏大，GA 爆炸半径扩大**
   - 0.9.6 同时装入了 9 个 Spec（068–076）、两次 Pi SDK 升级（1.4→1.5.0→1.5.2）、多项底层安全/恢复加固，以及 `beta.5` 刚落地的 `optimize` 新范式运行时。
   - `beta.1–beta.4` 本身已构成一个高完整度的“0.9.5 加固与体验补齐版”；在 `beta.5` 合入全新执行原语后，若继续追加特性会进一步拉长稳定周期。

2. **多条工程预算红线余量告急**
   - **常驻系统提示余量仅剩 23u**：据 [076 验收记录](../specs/076-task-modes-and-optimize/acceptance.md#L95-L98)，`ALL` profile 的 `runtimeAuthoredUnits` 已达 `677 / 700`（`CHAT = 616`、`TASK = 611`）。
   - **Playbook 局部略超目标区间**：在提交 `7274b3d` 收紧表述后，`npm run playbooks:measure` 测得 `task-optimize.md` 为 `706u`、`task-evolve.md` 为 `702u`（原设计目标为 `500–650u` / `450–650u`），`all guides` 总计升至 `12,362u`。虽受渐进加载缓解，但已提示手册膨胀趋势。
   - **核心枢纽文件贴近 800 行红线**：既有基线中的两个超线文件尚未回落（`src/subagents/runs.ts` 1022 行、`src/jobs/manager.ts` 884 行），且另有 5 个核心文件逼近 800 行上限：`src/runtime/bootstrap.ts`（795）、`src/agent/session/session-host.ts`（795）、`src/events/watcher.ts`（775）、`src/runtime/desk-runtime.ts`（766）、`src/runtime/task-lane.ts`（758）。

3. **真实模型与真实环境验收存在欠账**
   - 离线门禁与确定性 E2E 非常扎实，但 [076 Phase 2 验收记录](../specs/076-task-modes-and-optimize/acceptance.md#L112) 明确标注尚未执行受影响的真实模型行为评测。
   - [075 验收记录](../specs/075-external-agent-ergonomics/acceptance.md#L54-L56) 暴露出评测夹具的并发时序缺陷（`evals/harness/worker.ts` 绕过 `ChannelQueue` 导致 `D-external-01` 复现失败）；076 Phase 1 的 `dev` 评测中也出现 `M-compaction-01`、`TL-budget-01` 的模型波动。
   - `optimize` 依赖真实 Git 仓库状态（脏工作区、子模块、不同 `evalCommand` 退出码/超时）以及 `PIVOT_REQUIRED` 衔接 `compete` 多路探索的长程配合，离线 mock 难以替代真实 dogfooding。

4. **“切走工位后后台继续运行”的隐性成本心智风险**
   - `beta.2` 的解耦在语义上更符合多工位并发，但也打破了老用户“切换工位即休眠旧工位”的直觉；一旦用户在旧工位留有 `optimize` 或周期 `evolve` 任务，可能在不察觉的情况下持续消耗模型额度直至预算耗尽。需要确保切工位提示、`/status` 与 `/desk list` 足够醒目地暴露跨工位活跃后台任务与累计消耗。

---

## 四、迈向 0.9.6 GA 与 0.9.7+ 的建议清单

### 0.9.6 GA 发布前（建议立即进入 Feature Freeze）
- **停止新增特性**：不再向 0.9.6 合入新 Spec，集中精力做回归收敛、真实环境验证与文档核对。
- **补齐 `optimize` 实战验证**：在真实仓库中跑通至少 1–2 个完整 `optimize` 任务（覆盖 Keep / Revert / `immutablePaths` 拦截 / 首次 `PIVOT_REQUIRED` 破局 / 成果合回主干），验证真实模型在多轮试验中的遵循度与边界情况。
- **修复评测夹具并跑一轮 `core` 回归**：修复 `evals/harness/worker.ts` 在 `D-external-01` 上的 `ChannelQueue` 并发问题，跑一轮 0.9.6 `core` 行为评测，确认 068–076 无跨模块退化。
- **真实首启与升级核验**：在干净 `PIPICLAW_HOME` 实测本地 `webapi` + `pipiclaw tui --here` 首次开箱链路，以及 Pi SDK 1.5.2 在常用 provider 下的真实收发与 OAuth 刷新。

### 0.9.7 初期（结构减压）
- ~~**回收常驻 Prompt 余量**~~：已按“分桶 + 真实 Profile 门禁 + 任务模式精准过滤”完成治理，见下文第五节。
- **持续清理剩余 R3 基线**：仅剩 `src/subagents/runs.ts`（1,021 行）一个超线文件；后续仅在出现清晰子域切口时再拆，不为凑行数做机械微拆分。
- **强化跨工位后台成本可见性**：在 `/status`、`/desk list` 或切工位回执中明确提示“其他工位仍有活跃后台任务”，降低后台静默烧钱的心理负担。

---

## 五、工程红线复盘与治理调整（2026-12-02 补充）

在审视 0.9.6 逼近两道核心工程红线（常驻 Prompt `700u` 与单文件 `800` 行）后，团队按“**先查口径 → 再查结构 → 最后才调数字**”的原则做了针对性复盘与调整，核心目标统一为：**面向 Coding Agent 友好，让红线真正反映真实成本而非诱发机械凑数**。

### 5.1 红线治理的通用思考框架
1. **红线撞线是信号，不是机械命令**：优先追问“为什么涨上来了”，而不是盲目删有用信息或盲目抬高上限。
2. **在 AI-native 仓库里，硬门禁不可退化为纯 Warning**：Coding Agent 容易忽略软告警并持续往大文件/常驻提示里追加内容；硬门禁必须保留，但**度量口径必须贴近真实成本**，避免 Goodhart 定律（如为躲过 800 行而抠出 15 行零散 helper）。
3. **调红线只允许为了更贴近真实成本，绝不为了掩盖失控增长**。

### 5.2 常驻 Prompt 预算与 Playbook 路由优化（已实施）
- **问题诊断**：
  1. 此前“仅剩 23u”的告警来自测试中合成的 `ALL_TOOLS`（677u），但该聊天与任务工具并集**在线上永不出现**；真实 `CHAT`（616u）与 `TASK`（611u）均仍有充足余量。
  2. `runtimeAuthoredUnits` 中约一半（49%–54%）其实是 `playbooks` 按需目录索引，而真正逐轮竞争模型注意力的固定运行时正文一直稳定在 **313–316u**。把知识迁入按需手册反而推高总预算，属于口径混算。
  3. 后台任务会话内，标准任务（`mode: standard`）此前仍被迫看到 `task-optimize.md` / `task-compete.md` / `task-evolve.md` 三个无关模式条目。
- **落地调整**：
  1. **分桶度量**（`src/agent/prompt/builder.ts`）：新增 `RUNTIME_PROSE_TARGET_UNITS = 350` 与 `runtimeProseUnits`，把**固定运行时正文**（`identity/execution/invariants/tasks/boundary`）与 `playbooks` 目录拆开守卫，继续维持 `RUNTIME_PROMPT_TARGET_UNITS = 700` 不膨胀。
  2. **真实 Profile 门禁**（`test/playbooks.test.ts`）：`700u` 与零告警严格门禁全部真实运行 Profile（`CHAT`、`TASK` 四种模式、`REQUEST`）；合成 `ALL_TOOLS` 仅守固定正文 `≤ 350u` 与硬上限 `1,200u`。
  3. **精准可见性门控**（`src/playbooks/catalog.ts`、`src/playbooks/task-*.md`、`src/agent/session/session-host.ts`）：
     - `task-optimize.md` 改为 `requires-tools: task_create, task_trial`（非优化任务自动不可见）；
     - 新增可选 `task-modes` frontmatter 元数据（仅在任务会话内生效，聊天侧仍保持全部可见以便立项分流）：`task-evolve.md` 仅在 `evolve` 任务可见，`task-compete.md` 仅在 `compete`/`optimize`/`evolve` 任务可见；
     - 在 [runtime-playbooks.md](../runtime-playbooks.md) 明确：`task-lead.md ≤ 800u` 为必读主干硬线，低频专项模式手册（`task-optimize`/`task-compete`/`task-evolve`）的 `650u` 仅作启发参考，不为凑字数删防呆规则。
- **调整后实测**：
  - `CHAT`：`616u`（正文 `313u` + 目录 `303u`，17 篇）
  - `TASK (standard)`：**`565u`**（正文 `316u` + 目录 `249u`，13 篇，较调整前 `611u` 下降 `46u`）
  - `TASK (optimize)`：`596u`（正文 `316u` + 目录 `280u`，15 篇）
  - `TASK (compete)`：`581u`（正文 `316u` + 目录 `265u`，14 篇）
  - `TASK (evolve)`：`596u`（正文 `316u` + 目录 `280u`，15 篇）
  - `REQUEST (Web API)`：`357u`（正文 `256u` + 目录 `101u`，5 篇）

### 5.3 单文件行数红线调整与机械微拆分清理（已实施）
- **决策取舍**：
  - **保持按文件实际物理行数（含注释与空行）计算**：不引入去注释/去空行的复杂口径，保持与 `read_file` 直观一致；
  - **单文件上限由 `800` 行适当放宽至 `900` 行**（`scripts/check-architecture.mjs`、`AGENTS.md`、`CLAUDE.md`）：既守住“一次读完整个核心协调器”的 Coding Agent 友好度，又消除 `758–795` 行协调器的贴线微拆焦虑。
- **≥ 650 行文件及关联文件全面审计与合并（净减少 9 个碎片文件）**：
  - `src/runtime/task-close.ts`（132 行，仅 `task-lane.ts` 调用且重复了 `flushDeliveries`/`say`）与 `src/runtime/task-step.ts` 中为卡 800 行抽出的 `guardTask` → **合并回 `src/runtime/task-lane.ts`**（875 行，同时 `task-step.ts` 瘦身至 357 行）；
  - `src/events/pre-action-error.ts`（14 行，单一错误类）→ **合并回 `src/events/watcher.ts`**（789 行）；
  - `src/agent/session/execution-trace.ts`（63 行，仅 `session-host.ts` 使用）→ **合并回 `src/agent/session/session-host.ts`**（856 行）；
  - `src/runtime/daemon-lock.ts`（34 行，仅 `bootstrap.ts` 使用）→ **合并回 `src/runtime/bootstrap.ts`**（819 行）；
  - `src/jobs/completion-signal.ts`（31 行）+ `completion-wake.ts`（39 行）+ `completion-observer.ts`（112 行，均仅 `manager.ts` 使用）→ **合并为内聚的 `src/jobs/completion.ts`**（183 行）；
  - `src/memory/prompt-safety.ts`（7 行，仅 `reflect.ts` 使用）→ **内联回 `src/memory/reflect.ts`**（574 行）；
  - `src/subagents/external/role-warnings.ts`（30 行，仅 `discovery.ts` 使用）→ **合并回 `src/subagents/discovery.ts`**（656 行）；
  - `src/subagents/external/recovery.ts`（75 行）→ **合并入 `src/subagents/external/reconciliation.ts`**（207 行）；
  - 保留职责独立且高内聚或被多方/单测依赖的小模块（如 `channel-queue.ts`、`wake-coalescing.ts`、`task-spawn.ts`、`session-resource-gate.ts`、`context-input.ts`），不为了少文件而破坏内聚。
- **架构基线结果**：执行 `node scripts/check-architecture.mjs --prune` 后，`src/jobs/manager.ts`（882 行）退出基线，[architecture-baseline.json](../../scripts/architecture-baseline.json) 进一步收缩为 **0 R1 / 0 R2 / 1 R3**（仅余 `src/subagents/runs.ts`）。
