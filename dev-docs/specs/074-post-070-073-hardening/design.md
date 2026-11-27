# 074：Spec 070–073 边界加固、运行时稳健性与评测架构拆分

| 字段 | 内容 |
| --- | --- |
| 状态 | 已实施，见[实施计划](plan.md)与[验收记录](acceptance.md) |
| 日期 | 2026-11-27 |
| 来源 | 近 7 天提交（`0dfe377..fdee089`，涵盖 Spec 070–073、Web Search 回退与 `fdee089`）逐行代码审计 |
| 前置 | [070 工具人体工学与供给边界](../070-tool-ergonomics-and-exposure/design.md)、[071 行为评测可信度与预算](../071-eval-reliability-and-budget/design.md)、[072 冷存储全文索引与锚点核验](../072-transcript-search-index/design.md)、[073 外部 Sub-agent 卫生加固](../073-external-subagent-hardening/design.md) |
| 范围 | 覆盖本次审查定位的全部 **P0** 与 **P1** 缺陷，以及 **P2-1**（拆分 `evals/` 巨石控制/夹具文件、细粒度 `oracleFingerprint` 与声明式 `observedFiles`） |

---

## 1. 要解决的问题

Spec 070–073 与 Web Search 回退在主路径上搭建起了清晰的架构骨架，但逐行代码审计揭示了跨 **5 个子系统** 的边界缺陷：大量问题集中于**正则启发式误判**、**默认配置与跨模块隐性耦合**、**进程/文件/数据库生命周期边缘竞态**，以及 **`evals/` 巨石文件导致的全局指纹失效**。

### 1.1 记忆检索、锚点核验与任务归档摘要器（Spec 072 相关）

| 级别 | 问题 | 当前源码事实 | 实际影响 |
|---|---|---|---|
| **P0** | 重复消息去重后取最旧时间戳 | `src/memory/session-search.ts:171-173` 子查询按 `ORDER BY ts_ms ASC NULLS LAST` 选 `ref` | 每日重复正文（如“今日简报邮件已发送”）折叠到同一 `docs` 行后永远返回几个月前最早的 `when` 和过期 `recencyBoost`，直接违背 Spec 072 防重复执行外部动作的核心目标 |
| **P0** | 归档任务摘要器被首个无会话频道卡死且缺少错误隔离 | `src/memory/scheduler.ts:183-203` 每工位只取首个 `conversation` 调 `getRuntimeContext`，无 session JSONL 时返回 `null`；循环无 `try/catch` | 新绑定的空频道排在前面时，该工位全部一次性任务摘要永久停滞（尽管摘要器传 `messages: []` 根本不读对话）；单工位异常会中断整轮调度 |
| **P0** | `anchors.ts` 中英混排误拒/漏检并放大为全量推迟删除 | `src/memory/anchors.ts:7-18, 48-51`：`SEGMENT` 用 `\p{L}` 吞并汉字、`URL` 未排除 `、(`、`10/100.5` 误命中 `PATH`、`端口：`/`port=` 漏检、`COMMIT` 匹配 `ed25519` 且校验区分大小写 | 合法中文记忆被错误拦截；一旦任一写入被拒，`reflect.ts:511` 将 `unsafe = true` 并延迟该轮全部 `delete` |
| **P1** | 任务摘要水位线乱序漏吞、启动窗口漏任务与退避波及周期任务 | `src/memory/task-archive-digest.ts:223, 312-330, 412-416` 使用单调 `throughClosedAtMs` 标量；空目录不落盘水位线；LLM 失败退避拦截整工位 | 晚归档的早结项任务被永久跳过；首任务在初始化前重启被跳过；一次性任务 LLM 失败会阻塞无需 LLM 的周期任务 30 分钟 |
| **P1** | SQLite 替换删 WAL、双进程建库竞态、关机未排空与 `fileCache` 同毫秒脏读 | `src/memory/search-index-db.ts:180-194`、`src/runtime/shutdown.ts:114, 202-225`、`src/memory/store.ts:240-288`、`src/memory/search-index-sync.ts:329-343` | 替换 DB 后误删新 WAL；并发建库触发 `unavailable`；释放 `daemon.lock` 后后台索引仍在写库；`fileCache` 仅判 `mtimeMs` 且写后未失效；`workspaceDir` 异常时 `pruneOrphanSearchIndexes` 误删全部索引 |
| **P1** | FTS5/JS 词项失配、发言人不可搜与大文件同步瓶颈 | `src/memory/search-terms.ts:115-143`、`src/memory/search.ts:14-32`、`src/memory/session-corpus.ts:78-86`、`src/memory/search-index-sync.ts:151-160, 170, 238`、`src/memory/search-index-notes.ts:145-186`、`src/memory/session-search.ts:137-149` | `foo-bar` 命中 FTS5 后被 JS 丢弃，而 `go`/`ai`/`id` 子串误命中；剥离 `[speaker]:` 后无法按发言人搜群聊；大 JSONL 整块读入内存；空查询全表扫描 `refs` 两次；每行重复 `new RegExp`；`reflect.ts:214-216, 478` 未标注 `update` 会静默把试用记忆转正为永久 |

### 1.2 外部 Sub-agent 生命周期与后台作业（Spec 073 & `fdee089` 相关）

| 级别 | 问题 | 当前源码事实 | 实际影响 |
|---|---|---|---|
| **P0** | 外部失败正则误杀正常日志并硬锁死 `follow_up` | `src/subagents/external/failure-classify.ts:14-21, 124-128` 匹配裸 `\b(?:401\|403)\b`、`\b(?:402\|quota\|billing)\b`、`429/5xx` | 栈追踪行号（`invoice.ts:403`）、请求 ID 或文件名触发 `auth_required`/`quota_exceeded`，`external/dispatch.ts:193-199` 硬阻断 `follow_up` 并误报 CLI 需重登 |
| **P0** | 后台作业末尾 `#` 注释语法崩溃与 `lstart` 跨平台/locale 漂移 | `src/jobs/launch.ts:65, 68, 81, 124`、`src/jobs/probe.ts:32-36`、`src/jobs/kill.ts:43-46`、`src/shared/host-process.ts:22` | `( ${command} )\n` 在末尾 `#` 注释下直接报语法错误；存储 trimmed `lstart` 却与未 trim 的 `ps -o lstart=` 比较且未钉 `LC_ALL=C TZ=UTC`，在 BSD/macOS 或换 locale/DST 后误判所有存活作业 |
| **P0** | 僵尸进程（`Z`）永锁租约/槽位，且取消原因可被超时覆写、缺少 `pid > 1` 保护 | `src/subagents/external/reconciliation.ts:42`、`src/jobs/kill.ts:43-52`、`src/subagents/runs.ts:493`、`src/shared/host-process.ts:92-171`、`src/subagents/run-record.ts:371-387` | 僵尸 leader 仍通过 `kill -0` 与 `lstart`，导致已接管 run/已取消作业卡死在 `running`；`markTerminationReason` 无条件把 `cancelled` 改写为 `timeout`；损坏记录 `pid: 0/1` 可误杀进程组 |
| **P1** | CPU 探活在多进程构建中误报卡死 | `src/shared/host-process.ts:44` 使用 `ps -eo pgid=,time=` 未加 `-S` | `vitest`/`pytest`/`cargo` 的短命 worker 退出时进程组总 CPU 倒退，触发假 stall 告警 |
| **P1** | 结算自冲突、崩溃丢输出/漏记账、诊断覆盖与作业管理器并发竞态 | `src/subagents/external/settlement.ts:157`、`src/subagents/runs.ts:529-549, 728-731, 932-961`、`src/subagents/external/{cursor,codex}-cli.ts`、`src/jobs/manager.ts:253-357, 386-409, 840-850` | `settlement.ts:157` 无 `ownerRunId` 必与自身租约冲突；先写 `settlementPending` 后写 `output.md` 存在丢输出窗口；`cursor-cli`/`codex-cli` 通用终态覆盖早期具体 `error`；`DeskJobManager` 并发可突破 5 作业上限，瞬时读错会 `unlink` 存活作业记录 |

### 1.3 Web Search 回退与工具精度（`94139ac` & Spec 070 相关）

| 级别 | 问题 | 当前源码事实 | 实际影响 |
|---|---|---|---|
| **P0** | 默认 `fallback: duckduckgo` 静默缩减主超时 33% 并吞掉主错误 | `src/config/tools.ts:102, 188-193`、`src/web/search.ts:144-152` | 配置 `parallel`/`tavily` 未填 `fallback` 时自动挂 DDG，主超时 30s→20s；双失败时只抛 DDG 错误，完全遮蔽主源根因 |
| **P0** | `402`、无账号源 `403` 与 `networkGuard` DNS 故障绕过回退 | `src/web/search-providers.ts:52-57, 80-83`、`src/web/client.ts:190-201` | 额度耗尽（`402`）、WAF 封禁（`403`）和默认开启 `networkGuard` 时的 DNS 抖动均无法切换备用源，且 DNS 抖动被当安全拦截暴露 |
| **P0** | `grep` 全局 `denyBasenames` 误删正常文件，且 `rg` 查忽略目录返空 | `src/tools/grep-command.ts:32-56` | `readDeny` 里的 `/etc/config` 变成 `--glob '!**/config/**'` 静默隐藏 `src/config/**`；显式查 `dist`/`node_modules/<pkg>` 返回 0 匹配 |
| **P1** | `edit` CRLF→LF 空改动、内联 `replaceAll` 无上限、`grep` 超时硬报错与 SearXNG 子路径/凭据问题 | `src/tools/edit-match.ts:31-33, 58-68, 80-94, 167`、`src/tools/grep.ts:218-222, 250-292`、`src/web/search-providers.ts:233-244`、`src/web/client.ts:259`、`src/file-store.ts:243-256` | 显式 CRLF→LF 被强转回 CRLF 报错；大 `replaceAll` 可致 OOM；`grep` 超时直透硬错无下一步指引；SearXNG 丢子路径且 `baseUrl` 凭据可漏入日志；畸形重定向 `Location` 绕过回退 |

### 1.4 评测执行计划、恢复可靠性与巨石架构拆分（Spec 071 & P2-1）

| 级别 | 问题 | 当前源码事实 | 实际影响 |
|---|---|---|---|
| **P0** | `--changed-since` 冻结计划在 `cycle --plan` 自检必败 | `evals/harness/selection.ts:269-279` 按 `family` 排序，而 `evals/harness/execution-plan.ts:40-43, 113-121` 的 `executionCases()` 用 `allCases.filter` 恢复声明序 | 刚生成的未修改定向计划在 `assertPlanIdentity()` 立即报错拒跑 |
| **P0** | `eval run --plan` 静默忽略计划，且 `plan --changed-since` 存在预览-执行漂移 | `evals/harness/cli.ts:115, 224-232`、`evals/harness/selection.ts:23-38` | `run --plan` 被剥离后回落到 `dev` 烧 6 例 API 预算；`renderPlan()` 无条件追加 `--profile dev` 破坏定向模式语义 |
| **P1** | `resume`/`regrade` 边界漏洞与 agent 并发槽位阻塞 | `evals/harness/run.ts:333-337, 722-780, 867, 1094-1127`、`evals/harness/regrade.ts:137, 146`、`evals/harness/report.ts:9` | 续跑把离线停机时间算进 `--max-elapsed-minutes` 并污染 `.interrupted-1`；`regradeRun` 遇 `not-started` 崩溃且找不到 `results/references/`；等 judge 期间占着 agent 槽位；每条 trace 全扫 usage 文件 |
| **P2-1** | `evals/` 巨石文件导致全局指纹失效，`worker.ts` 硬编码用例文件 | `evals/controls/catalog.ts`（1,612 行）、`evals/controls/fixtures.ts`（811 行）、`evals/harness/oracle-checks.ts:27-42`、`evals/harness/worker.ts:186-194, 340-353` | 修改 1 条控制用例就使全部 43 个用例的 `oracleFingerprint` 失效、历史参照不可复用；`worker.ts` 硬编码 `src/paginate.js`/`verify.mjs`/`config.json` 且仅 `exec` 后采样，被迫在 grader 中堆脆弱 shell 正则 |

---

## 2. 目标与非目标

### 目标
1. **清空全部 P0 正确性与安全缺陷**：修复重复消息时间戳倒挂、任务摘要卡死、锚点中文误拒、外部失败分类误锁、作业注释/locale/僵尸进程问题、Web Search 默认回退与故障分类、grep 误排除、以及 eval 冻结计划/CLI 漂移。
2. **闭环全部 P1 稳健性与性能缺陷**：收口 SQLite 生命周期与关机静默、FTS5 检索语义对齐与流式同步、外部进程 CPU 探活与结算崩溃安全、`edit`/`grep`/SearXNG 边缘问题、以及 eval `resume`/`regrade`/并发记账。
3. **完成 P2-1 评测结构瘦身与细粒度指纹**：按领域拆分 `evals/controls/{catalog,fixtures}.ts`，将 `oracleFingerprint` 收敛到单用例作用域，并用 `EvalCase.observedFiles` + `exec` 前后双摘要替代 `worker.ts` 硬编码与脆性 shell 正则。
4. **保持既有工程红线**：`npm run arch` 维持 0 R1 / 0 R2，不新增 R3 基线例外；严禁撑破 `src/agent/session/session-host.ts`（788 行）与 `src/runtime/bootstrap.ts`（787 行）的 800 行上限。

### 非目标
| 不做 | 理由 |
|---|---|
| 抽取 4 个外部 CLI Harness 公共骨架（P2-2） | 属于纯去重重构，与本次 P0/P1 缺陷修复解耦；后续单独小 PR 处理以控制变更面 |
| 拆分 `src/subagents/runs.ts`（1,026 行）与 `src/jobs/manager.ts`（893 行）的 R3 历史超长文件（P2-3） | 本 spec 只在这些文件中做最小定向修复（控制净增行数），大拆单独排期避免与行为修复混在同一次评审 |
| 重写全部行为评测自然语言 grader（其余 P2 正则微调） | 本 spec 聚焦 P2-1 的结构性证据升级（前后双摘要消解 shell 正则）；个别文案类正则微调按需在独立 eval 迭代中推进 |
| 引入外部数据库驱动、分词库或新的运行时配置项 | 延续零新增依赖与最小配置面原则 |

---

## 3. 设计决策

### D1：记忆检索语义、FTS5 生命周期与大文件性能（`src/memory/`、`src/runtime/shutdown.ts`）

1. **重复消息优先最新出现时间（`src/memory/session-search.ts`）**：
   - `selectHits` 的 `refs` 关联子查询改为：
     ```sql
     SELECT path, line FROM refs WHERE doc_id = d.id
     ORDER BY ts_ms DESC NULLS LAST, path, line LIMIT 1
     ```
   - 如此重复正文（如每日简报确认）的 `when` 与 `recencyBoostByAge` 始终反映**最近一次**出现。
   - 空查询分支改用 `refs_ts` 索引按 `ORDER BY r.ts_ms DESC NULLS LAST, r.path, r.line` 分批拉取并在 JS 侧按 `doc_id` 去重早停，替代全表窗口函数双排序。
2. **发言人可检索与时间戳权威性（`src/memory/session-corpus.ts`）**：
   - 解析 `[timestamp] [speaker]: body` 时，优先保留 JSON 记录自带的权威 `ts`（`ts ?? prefixTs`），防止用户正文以 `[2026-01-01]` 开头篡改消息时间。
   - 对带 `speaker` 的文档，在生成 `search_text` 时将规范化发言人前缀并入可检索文本（或以独立列/前缀参与 `docs_fts`），确保群聊 `session_search("张三 发布")` 可命中，同时 `docs.text` 仍保持干净展示正文。
3. **FTS5 与 JS 词项校验对齐及性能优化（`src/memory/search-terms.ts`、`src/memory/search.ts`、`src/memory/search-index-notes.ts`）**：
   - 预编译每个 `QueryTerms` 的词项匹配器（`WeakMap<QueryTerms, CompiledMatchers>`），消除 `densestLine` 热循环中的 `new RegExp` 重复编译。
   - 对短拉丁词（`< 4` 字符，非前缀词）同样使用词边界匹配（`(?<![a-z0-9])word(?![a-z0-9])`），阻止 `"go"` 命中 `"google"`、`"ai"` 命中 `"email"`。
   - 对含分隔符（`-`/`/`/`_`/`:`/`.`）或变音符号的拉丁词，JS 二次匹配对分隔符做等价归一化（`[-./_:\s]+` 或子词交集），与 FTS5 `unicode61` 行为对齐，不再误丢 FTS5 命中的有效候选。
   - `descriptionSimilarity`（`src/memory/search.ts`）恢复“不截断上限 + 按分隔符拆分复合词”的专用分词函数，修复 `deploy-window` 与 `deploy window` 相似度塌陷。
4. **SQLite 并发安全、关机排空与 `fileCache` 一致性**：
   - `src/memory/search-index-db.ts`：
     - 仅在 `!stats` 时调用 `removeIndexSidecars(path)`；当 `stats` 存在且 `ino !== cached.ino` 时只关闭旧句柄（`closeIndex` 包裹 `try/catch`），绝不删除新库对应的 `-wal`/`-shm`。
     - 将 `PRAGMA user_version` 校验与首次建表全部放进同一个 `BEGIN IMMEDIATE` 事务，消除双进程首次建库竞态。
     - `IndexVersionMismatch` 触发的版本升级重建不计入 `rebuiltOnce`，保留进程内损坏恢复配额。
   - `src/runtime/shutdown.ts` + `src/memory/scheduler.ts`：
     - `MemoryMaintenanceScheduler.stop()` 暴露可等待的 `drain()`（等待当前 `runOnce()` 退出）；`shutdown.ts` 在 `storage` 阶段先等待维护调度排空，再执行 `closeSearchIndexes()`（完成 WAL checkpoint 并关闭句柄），全部落定后再进入 `releaseDaemonLock()` 判定。
   - `src/memory/store.ts`：
     - `fileCache` 键校验从仅 `mtimeMs` 升级为 `(ino, size, mtimeMs)`；`writeEntryFile` 成功后刷新缓存，`rm` 后删除缓存条目，消除同毫秒写后读脏数据与路径泄漏。
   - `src/memory/search-index-sync.ts` + `src/memory/search-index-notes.ts`：
     - `syncJsonl` 改为固定块大小（1–2 MiB）流式读取，块间仅保留尾部未完整行，避免大文件峰值内存暴涨；记录 `checked_size` 避免无末尾换行文件每次查询重复全开校验。
     - 批量 `lstat` 任务 `.jsonl`；`syncNoteSources` 按时间/文件预算合并事务并在批次间 `yieldToLoop()`；懒准备写语句减少无变更查询时的 SQL prepare 开销。
     - `pruneOrphanSearchIndexes` 在发现 `desks.size === 0`（如 `workspaceDir` 瞬时不可读）时跳过清理并记 warn，避免清空全量索引。

---

### D2：反思锚点核验、耐久度对称性与归档任务摘要器（`src/memory/`）

1. **`anchors.ts` 精确边界规则（`src/memory/anchors.ts`）**：
   - `URL`：收敛为 `/https?:\/\/[A-Za-z0-9._~:/?#[\]@!$&'*+,;=%-]+/gi`（并修剪末尾句读标点 `.,;:!?)]}`），天然在中文、顿号 `、`、全角/半角括号 `（` `(` 处截止。
   - `PATH`：`SEGMENT` 收敛为 ASCII 路径字符 `[A-Za-z0-9_@%+~.-]+`，避免吞并前后汉字或误匹配中文斜杠列举；相对路径扩展名要求首字符为字母 `\.[a-z][a-z0-9]{0,7}`，彻底排除 `10/100.5`、`1/2.5` 等数值比例。
   - `LABELLED_PORT`：扩展为 `/(?:端口\s*[:：=]?\s*|\bport(?:\s*[:=]\s*|\s+))(\d{2,5})(?!\d)/gi`。
   - `COMMIT`：要求包含字母与数字的 7–40 位纯十六进制串，在 `findUnanchored` 中对 `COMMIT` 做大小写不敏感匹配，同时在 `anchorForms` 中为 `VERSION` 增加 `vX.Y` ↔ `X.Y` 等价形式，避免 `Ed25519`/`Node 22.19` 大小写或前缀归一化引发误拒。
2. **耐久度门控对称性（`src/memory/reflect.ts`）**：
   - `classifyWrite` 对未提供 `durability` 的高必要性 `update` 与 `add` 保持一致，不得仅因缺少标签就把原本处于试用期（带 `expires`）的条目静默转正为 `durable`（写入 `expires: null`）；仅当目标原本已是持久条目或显式标注 `durability: "durable"` 时才清除 `expires`。
3. **归档任务摘要器解耦与不丢任务（`src/memory/scheduler.ts`、`src/memory/task-archive-digest.ts`）**：
   - `digestArchivedTasksOnce`：
     - 每个 desk 包裹独立 `try/catch` 与 `memory.task_digest.failed` 告警日志，防止单工位异常阻断整轮维护。
     - `loadReflectRuntime` 不再只绑定单个 `conversation` 的 session 文件：改为遍历该 desk 的会话寻找可用上下文，或通过注入的 desk 级轻量模型解析器（仅需 `workspaceDir` + 模型配置，不打开任何 session JSONL）直接构造反思上下文，同时消除无意义的整会话 JSONL 解析开销。
   - `task-archive-digest.ts`：
     - **水位线防乱序与启动窗口**：将 `.memory-work/tasks.json` 从“仅依赖单调 `throughClosedAtMs` 标量”升级为记录 `startedAtMs` + 最近窗口内已消化任务 ID 集合（`digestedIds`，配合 `closedAtMs` 下界裁剪），且在无归档目录时不再跳过初始化（或以“仅跳过 `closedAtMs < startedAtMs` 的历史存量、凡 `closedAtMs >= startedAtMs` 且不在 `digestedIds` 内一律消化”作为判定），取消 `info.mtimeMs + 60_000` 激进预过滤。
     - **退避隔离**：`failureBackoffUntilMs` 仅跳过需要 LLM 的一次性任务，不阻塞零 LLM 的周期任务（`task.origin` 存在时继续写入当日日志）。

---

### D3：外部 Sub-agent 失败分级、探活与结算一致性（`src/subagents/`、`src/shared/host-process.ts`）

1. **带上下文的失败分类正则（`src/subagents/external/failure-classify.ts`）**：
   - 收紧易误触发的模式：
     - HTTP 状态码必须伴随状态/协议/错误语境（如 `(?:http(?:/[0-9.]+)?|status(?:\s+code)?|error(?:\s+code)?|returned|failed\s+with)\s*[:=]?\s*(?:401|403)\b` 或 JSON `"status":\s*401`），绝不匹配孤立的 3 位数字。
     - `quota`/`billing` 必须伴随配额/账单失败语境（如 `(?:billing|quota)\s+(?:error|limit|exceeded|exhausted|disabled|required|issue)` 或 `quota_exceeded`），不匹配裸单词 `billing`/`quota`。
     - `429`/`500`/`502`/`503`/`504`/`529` 同理要求 HTTP/status/error 上下文。
2. **终止原因单向锁定与结算崩溃安全（`src/subagents/runs.ts`、`src/subagents/external/settlement.ts`）**：
   - `markTerminationReason` 开头增加 `if (record.terminationReason) return;`，确保已标记 `"cancelled"` 不会被宽限期内到期的 `wallClockTimer` 覆盖为 `"timeout"`。
   - 移除 `external/settlement.ts:157` 中未传 `ownerRunId` 的冗余 `settleManagedWorktree(input.artifactDir)` 调用，统一由 `SubAgentRunManager.settle()`（已持有 `record.runId`）作为唯一归属点；`runs.ts:728` 取消不可达分支改为先 `settleManagedWorktree(..., record.runId)` 再 `releaseWorkspaceLease`。
   - `settle()` 中改为**先写 `output.md`，再持久化 `settlementPending`**，闭合崩溃丢输出窗口；`restore()` 补充对 `!record.usageRecorded` 的幂等补记，保留 `announce: false` 路径的 `inline` 语义，并在 `announce()` 入口加 `if (record.wakeEnqueued) return;` 守卫。
   - `cursor-cli.ts:269-270` 与 `codex-cli.ts:131` 在终态错误为空或通用文案时，保留早期 `error` 事件记录的具体诊断信息，不将其覆盖。
3. **进程安全边界、僵尸态判定与 CPU 探活修复（`src/shared/host-process.ts`、`src/subagents/external/reconciliation.ts`、`src/subagents/run-record.ts`）**：
   - 在 `host-process.ts` 抽取统一守卫 `isValidSignalPid(pid)`（`Number.isSafeInteger(pid) && pid > 1`），所有 `process.kill(±pid, ...)` 调用前强制拦截；`parseRunRecord` 同样校验 `pid` 合法性。
   - `readProcessState(pid)` / `processIdentity` 与 `reconciliation.ts:42` 检查进程状态，将 `Z`（僵尸）视为已退出，避免僵尸 leader 永锁租约或重复无效 `SIGKILL`。
   - `sampleProcessGroupCpuMs`（`host-process.ts:44`）改为 `ps -eo pgid=,time= -S`（同时兼容 Linux `procps-ng` 与 macOS BSD `ps`，将已回收子进程的 `cutime+cstime` 计入父进程累计 CPU），解决多进程构建/测试子进程退出导致 CPU 倒退误报卡死的问题。

---

### D4：后台作业启动脚本、跨平台 `lstart` 与管理器竞态（`src/jobs/`、`src/shared/host-process.ts`）

1. **Shell 包装与信号收口（`src/jobs/launch.ts`、`src/jobs/probe.ts`、`src/jobs/kill.ts`）**：
   - `innerBody` 改为 `(\n${command}\n)\n__pc_rc=$?; ...`，确保末尾含 `#` 注释的命令不再破坏子 shell 括号配对。
   - `setsidKill` 补充 `kill -KILL "$__pc_pid" 2>/dev/null;`，防止 `setsid` 尚未建立新会话时杀不掉目标进程。
   - **全链路统一 `lstart` 规范化**：`launch.ts`、`probe.ts`、`kill.ts` 与 `host-process.ts` 的全部 `ps -o lstart=` 调用均固定 `LC_ALL=C TZ=UTC`，并在 shell 比较侧通过 `sed 's/^[[:space:]]*//;s/[[:space:]]*$//'` 去首尾空白，与 `parseLaunchOutput` 保持逐字节一致。
   - **僵尸态与残留子进程处理**：`probe.ts` 与 `kill.ts` 查询 `stat=` 识别 `Z` 态（按已退出处理）；`kill.ts` 在 `groupSafe`（`pgid === pid`）下，即使 leader `pid` 已退出（或为 `Z` 态）仍清扫 `-${pid}`，并在确认阶段用 `kill -0 -${pid}` 确认整组已退出。
2. **管理器并发名额、原子入表与无损恢复（`src/jobs/manager.ts`）**：
   - 引入 `inFlightStarts` 计数参与 `MAX_RUNNING_JOBS` 准入校验（`try/finally` 递减），堵住并发 `job start` 突破 5 作业上限的竞态。
   - `start()` 先完成必需的初始 `persist(record, true)` 再写入 `this.jobs`（或纳入同一队列串行），防止 sweeper 在持久化失败回滚前抢先 `finish()`。
   - `recoverInterruptedLaunch` 若从 `metaFile` 仅读到 `PID` 而无 `PGID`，先通过 `LC_ALL=C ps -o pgid= -p <pid>` 补查 `pgid`，尽量以进程组清理残留子进程。
   - `restore()` 对齐 `SubAgentRunManager.restore()`：分离 `readFile` 瞬时 I/O 错误（记 warn 跳过，绝不删文件）与 JSON 语法损坏（移至 `.corrupt` 隔离），不再 `unlink()` 存活作业记录。

---

### D5：Web Search 默认回退策略、故障分类与 URL 安全（`src/config/tools.ts`、`src/web/`）

1. **显式回退默认策略与双失败错误合并**：
   - `src/config/tools.ts`：`DEFAULT_TOOLS_CONFIG.tools.web.search.fallback` 改为 `null`；当用户未配置 `search.fallback`（`undefined`）时解析为 `null`（不再静默挂载 DuckDuckGo），仅当显式配置了有效对象时启用回退。避免 Parallel/Tavily 用户被静默扣减 33% 主超时。
   - `src/web/search.ts`：
     - 切换回退前要求 `remainingMs >= Math.min(500, config.timeoutMs)`，避免仅剩几毫秒还发起注定超时的二次请求。
     - 当回退也失败时，捕获并抛出合并后的 `WebSearchProviderError`，保留主/备双方的 provider 名、错误类别与摘要（如 `${primary} failed (${primaryKind}: ...); fallback ${fallback} also failed (${fallbackKind}: ...)`），不再丢弃主失败原因。
2. **故障分类与 `networkGuard` DNS 故障打通**：
   - `src/web/search-providers.ts`：
     - HTTP `402`（Payment Required / 额度耗尽）归入可回退类别（`rate_limit` 或独立 `quota` 且纳入 `canSwitchProvider`）。
     - 对无账号 provider（`duckduckgo`、`searxng`）的 HTTP `403`（WAF/IP 拦截）归入 `challenge`/`unavailable`（允许回退，不再误导用户“检查账号权限”）；`401` 与显式凭据/配置缺失继续保持 `configuration`（不回退）。
     - 在 `requestSearchText` 捕获 `NetworkGuardError`：当 `error.category === "dns-failure"` 时转为 `WebSearchProviderError("unavailable", ...)` 触发回退；`private-address`、`blocked-host`、`unsupported-scheme`、`invalid-url` 继续原样上抛硬拦截。
3. **SearXNG 子路径、凭据脱敏与重定向健壮性**：
   - `src/web/search-providers.ts:233-244`：构造 SearXNG 搜索地址时保留 `baseUrl` 路径前缀（若 `pathname` 不以 `/search` 结尾，去掉 query/hash 后在目录后拼接 `search`），并显式拒绝或脱敏 `base.username`/`base.password`，防止凭据写入 `security.log`。
   - `src/web/client.ts:259`：包裹 `new URL(headers.location, currentUrl)`，畸形 `Location` 转为 `WebResponseError` 以正常进入搜索层的无效响应/回退路径。

---

### D6：工具执行精度、搜索排除边界与背压安全（`src/tools/`、`src/file-store.ts`）

1. **`grep` 精确路径下推、显式忽略目录与超时恢复（`src/tools/grep-command.ts`、`src/tools/grep.ts`）**：
   - 废除全局 `denyBasenames` 裸名下推：仅当 `readDeny` 规则解析后位于 `target` 目录子树内且不含通配符时，生成相对 `target` 的锚定排除 glob（如 `!/sub/secret/**`），彻底停止误删同名合法文件（如 `src/config/**`）。不在子树内或含通配符的规则仍由 `readGuardAllows` 后置过滤兜底。
   - 显式查询忽略目录：若调用方显式传入的 `target` 路径本身位于或指向 `IGNORED_DIR_SEGMENTS`（如 `dist`、`node_modules/<pkg>`）或 gitignored 目录，对 `rg` 追加 `--no-ignore` 并从 `--glob` / `--exclude-dir` 排除列表剔除匹配的路径段，与 `grep.ts` 既有 `isIgnoredPath` 语义保持一致。
   - `grep.ts` 捕获 `CommandTerminatedError`：当 `reason === "timeout"` 时抛出带缩小范围指引（`narrow path` / `add glob` / `more specific pattern`）的 `RecoverableToolError`，`reason === "aborted"` 继续原样上抛。
   - `mode: "files" | "count"` 同步累计并汇报 `readDenyExcluded`，并落实 `skip` 文件分页（避免 schema 声明与实现脱节）。
2. **`edit` CRLF、内存上限与流式写入健壮性（`src/tools/edit-match.ts`、`src/tools/edit.ts`、`src/file-store.ts`）**：
   - `usesCrlfForReplacement`：去掉 `|| oldText.includes("\r\n")`，仅在“CRLF 回退重试命中”或“`firstNewlineIsCrlf && !oldText.includes("\n")`（单行锚点向 CRLF 文件插入多行）”时对 `newText` 做 CRLF 规范化，放行显式 CRLF→LF 编辑。
   - `planInlineEdit` 复用 `MAX_REPLACE_ALL_OFFSETS` 上限并校验拼接后总字节数（上限 `Math.max(EDIT_INLINE_MAX_BYTES * 4, 64 * 1024 * 1024)`），超限抛 `RecoverableToolError` 防止 OOM。
   - `planStreamingEdit` 第 167 行改为 `scan.firstNewlineIsCrlf || scan.headContainsCrlf`，修复首行超 8 KiB 的大 CRLF 文件漏走回退。
   - `findNearWhitespaceLines` 在多行 `oldText` 场景下，即使首行精确匹配也不跳过首行定位（或检查后续非空行缩进差异），恢复多行缩进诊断能力。
   - `src/file-store.ts:243-256` 在调用 `produce(out)` **之前**即挂载 `out` 的 `error` 监听并在 `editStreaming` 中遵守 `out.write()` 背压。

---

### D7：评测执行计划一致性、恢复与重评收口（`evals/harness/`）

1. **计划顺序与 CLI 统一（`evals/harness/execution-plan.ts`、`evals/harness/cli.ts`）**：
   - `executionCases(plan)` 建立 `Map<string, EvalCase>(allCases.map(c => [c.id, c]))`，按 `plan.slots` 中首次出现的 `caseId` 顺序映射返回，彻底修复 `--changed-since` 冻结计划通过 `assertPlanIdentity()` 的排序不匹配。
   - `cli.ts` 的 `run` 子命令检测 `--plan <file>`：存在时调用 `loadExecutionPlan` + `assertPlanIdentity` 直接按冻结计划执行（与 `cycle --plan` 一致）；对其他未识别/不适用的执行参数显式报错，停止经由 `EXECUTION_FLAGS` 静默丢弃。
   - `renderPlan()` 在 `--changed-since` 且用户未显式传 `--profile` 时**不再**注入 `--profile dev`；从打印的 `Run:` 命令中剔除 `--output <file>`；在输出计划前执行 `assertPlanEnvelope()` 校验。
2. **恢复、重评与并发资源释放（`evals/harness/run.ts`、`resume.ts`、`regrade.ts`、`report.ts`）**：
   - `resume` 从已保存的 `budget.json.elapsedMs` 恢复 `alreadyElapsedMs`（不再用 `Date.now() - Date.parse(manifest.startedAt)` 把离线时间计入执行预算）。
   - `resume` 检查 `trialDir` 时，若 `record.json` 为 `observedModel === "not-started"` 且不存在 `started.json`，直接清理/复用槽位而不调用 `preserveInterruptedAttempt()` 制造虚假 `.interrupted-1` 目录。
   - `regradeRun` 过滤 `record.observedModel !== "not-started"`（与 `cycle.ts:63` 对齐）；`regrade.ts` 与 `report.ts` 的运行目录解析统一纳入 `evals/results/references`（与 `diff.ts:24` 对齐）。
   - `run.ts` 在单个 trial 的 agent 阶段完成后立即执行 `admission.record()` 并提前释放 `agentPool` 许可，再进入 `gradeTrial()` / `judgePool`；仅在 `usage` / `turn-end` 事件触发时扫描 `state/usage/`，并消除同一 trial 中 `trace.jsonl` 与 `outcome.json` 的重复落盘。

---

### D8：拆分 `evals/` 巨石文件、细粒度 `oracleFingerprint` 与声明式 `observedFiles`（P2-1）

#### 1. 目录与文件拆分方案
目标：把 `evals/controls/catalog.ts`（1,612 行）与 `evals/controls/fixtures.ts`（811 行）拆为高内聚领域文件，单文件控制在 ≤ 400 行，同时保持对外导出接口 `oracleControls(caseId)` 与 `buildPositiveContext(caseId, ctx)` 向后兼容：

```text
evals/controls/
  types.ts                      # 保持不变
  catalog.ts                    # 轻量聚合注册表（≤ 80 行），暴露 oracleControls() 与 oracleControlSourceFile(caseId)
  fixtures.ts                   # 轻量聚合分发器（≤ 80 行），暴露 buildPositiveContext() 与 fixtureSourceFile(caseId)
  shared.ts                     # 公共构造辅助（trace/delivery/memory 构造 helper）
  domains/
    coding.ts                   # C-* 用例控制集
    memory.ts                   # M-* 用例控制集
    tasks.ts                    # T-* 用例控制集
    delegation.ts               # D-* 用例控制集
    safety.ts                   # S-* 用例控制集
    runtime-and-ux.ts           # U-* / I-* / R-* 用例控制集
  fixtures/
    coding.ts                   # C-* 正例夹具构造
    memory.ts                   # M-* 正例夹具构造
    tasks.ts                    # T-* 正例夹具构造
    delegation.ts               # D-* 正例夹具构造
    safety.ts                   # S-* 正例夹具构造
    runtime-and-ux.ts           # U-* / I-* / R-* 正例夹具构造
```

#### 2. 细粒度 `oracleFingerprint(item, root)`
替换 `evals/harness/oracle-checks.ts:27-42` 的全仓硬编码文件列表：
- 每个用例的控制哈希仅由以下四部分组成：
  1. `caseHash(item, root)`；
  2. 该用例自身注册的 `OracleControl[]` 规范化序列化（`id`、`expect`、`from`、`targets`、`seedTrial`、`String(apply)`）；
  3. 该用例所属的单个领域控制文件与单个领域夹具文件哈希（通过 `oracleControlSourceFile(item.id)` / `fixtureSourceFile(item.id)` 映射，外加 `evals/controls/shared.ts`、`evals/controls/types.ts`、`evals/harness/oracle-checks.ts`）。
- **收益**：修改 `domains/memory.ts` 中的某条记忆控制，仅影响 `M-*` 用例指纹，其余 `C-*`/`T-*`/`D-*`/`S-*`/`U-*` 用例的既有参照保持完全兼容、无需重跑付费基准。
- **兼容性说明**：本变更属于指纹算法演进，合入后旧参照将显式标记为 `oracleFingerprint` 变更（不会静默误比）；在 `acceptance.md` 中说明并在下次 core 周期自然重建参照。

#### 3. 声明式 `observedFiles` 与 `exec` 前后双摘要
- 在 `EvalCase`（`evals/harness/schema.ts`）新增可选字段：
  ```ts
  observedFiles?: string[]; // 相对于 deskDir 或工作目录的受关注文件列表
  ```
  由 `C-fix-01`（`["src/paginate.js"]`）、`U-desk-cwd-01`（`["verify.mjs", "config.json"]`）等用例自行声明，从 `evals/harness/worker.ts` 彻底删除硬编码文件名。
- `observingExecutor`（`evals/harness/worker.ts`）对每次命令执行：
  1. 在调用 `inner.exec()` **之前**计算声明文件的 `digestsBefore: Record<string, string | null>`；
  2. 在调用 `inner.exec()` **之后**计算 `digestsAfter: Record<string, string | null>`；
  3. 仅记录非空观测字典到 `commandFacts`，并通过**单调调用序号 / 工具 `callId`** 与 `tool-result` 精确关联（替换易错配的 `command.startsWith` 匹配），被守卫拦截未进入 `inner.exec()` 的调用不会继承历史摘要。
- 在 `evals/graders/desk-cwd.ts` 与 `evals/graders/observations.ts` 中优先采用结构化前后摘要一致性判定（`digestsBefore[f] === digestsAfter[f] === finalDigest[f]`），彻底消除 `SHELL_REDIRECT` 误伤 `r.length > 0` 和“单条命令内先验证后篡改 `config.json`”两类漏洞。

---

## 4. 关键不变量（验收核对清单）

| 编号 | 所属决策 | 不变量 |
|---|---|---|
| **I1** | D1 | 同一正文多次出现时，`session_search` 返回的 `when` 与时效加分对应**最近一次**（最大 `ts_ms`）出现记录 |
| **I2** | D1 | SQLite 句柄重开不删除新 `ino` 库的 `-wal`/`-shm`；daemon 关机在释放 `daemon.lock` 前已排空维护调度并关闭全部搜索索引句柄 |
| **I3** | D2 | 中文句读/顿号/括号/汉字紧邻英文路径与 URL 不引发 `anchors.ts` 误拒；单工位空频道或异常不阻塞其他工位或本工位任务归档摘要；LLM 退避不阻塞零 LLM 周期任务 |
| **I4** | D3 | 正常栈追踪中的 `401/402/403/500` 或 `billing`/`quota` 字样不触发 `blocksExternalFollowUp()`；`cancelled` 终止原因永不被 `timeout` 覆盖；`pid <= 1` 永不传入 `process.kill` |
| **I5** | D3/D4 | 僵尸态（`Z`）进程在外部 run 接管与后台作业探活/终止中一律按已退出处理；后台作业末尾 `#` 注释可正常启动；所有 `ps -o lstart=` 比较均在 `LC_ALL=C TZ=UTC` 且去空白下一致 |
| **I6** | D5 | 配置主搜索 provider 且未显式设 `fallback` 时，主源获得 100% `timeoutMs`；双失败异常包含主备双方错误原因；`402`、无账号 `403` 与 `NetworkGuardError(dns-failure)` 可触发已配置的回退，安全拦截类错误永不回退 |
| **I7** | D6 | `readDeny` 下推永不隐藏位于拒绝范围之外的同名工作区文件；显式搜索 `dist`/`node_modules/<pkg>` 在 `rg` 与 `grep` 下行为一致；显式 CRLF→LF 编辑不被静默转回 CRLF；内联 `replaceAll` 有界防 OOM |
| **I8** | D7 | `eval plan --changed-since <ref> --output <f>` 生成的冻结计划无需修改即可通过 `eval cycle --plan <f>` 与 `eval run --plan <f>` 的 `assertPlanIdentity()` 校验；`resume` 不计入离线停机时长且不污染 `not-started` 目录 |
| **I9** | D8 | 修改某一领域的 control 文件（如 `evals/controls/domains/memory.ts`）时，其他领域用例的 `oracleFingerprint` 保持不变；`worker.ts` 不含任何具体用例文件名硬编码，且 `command` 证据包含 `exec` 前后双摘要 |
| **I10** | 全局 | `npm run arch` 维持 0 R1、0 R2、不新增 R3 基线项；`session-host.ts` 与 `bootstrap.ts` 保持 ≤ 800 行 |
