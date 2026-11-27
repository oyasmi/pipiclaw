# 074：实施计划（面向实施 Agent 的执行手册）

| 字段 | 内容 |
| --- | --- |
| 状态 | 已实施，见[验收记录](acceptance.md) |
| 日期 | 2026-11-27 |
| 设计依据 | [design.md](design.md)（D1–D8，不变量 I1–I10） |
| 交付顺序 | 阶段 0 → 阶段 1 → 阶段 2 → 阶段 3 → 阶段 4 → 阶段 5 → 阶段 6（阶段 1/2/3/4 彼此独立，可按顺序或独立分支并行推进；阶段 5 需在阶段 4 合入后执行） |
| 提交粒度 | 每个阶段 1 个提交；每个提交单独通过对应门禁再进入下一阶段 |

---

## 1. 开工前基线与红线

1. 完整阅读 [`AGENTS.md`](../../../AGENTS.md)（模块分层、800 行文件上限、单测与 E2E 准入规则、e2e 六条硬规则）与 [design.md](design.md)。工作区若存在未提交研究文档，**严禁 `git reset --hard` 或 `git clean`**。
2. 采集基线并记录到后续生成的 `acceptance.md` 开头：
   ```bash
   git rev-parse --short HEAD
   npm run check
   npm run test:e2e
   npm run eval:typecheck
   npm run test:evals
   npm run eval -- selftest --all
   ```
3. 核对临界大文件行数，避免触碰 800 行红线：
   ```bash
   wc -l src/agent/session/session-host.ts src/runtime/bootstrap.ts src/subagents/runs.ts src/jobs/manager.ts evals/controls/catalog.ts evals/controls/fixtures.ts
   ```
   - `src/agent/session/session-host.ts`（788 行）与 `src/runtime/bootstrap.ts`（787 行）尽量不新增行数；若阶段 1 需给调度器提供 desk 级模型上下文解析，逻辑下沉到 `src/agent/maintenance-context.ts`，`bootstrap.ts` 仅做 1–2 行接线。
   - `src/subagents/runs.ts`（1,026 行）与 `src/jobs/manager.ts`（893 行）已在 R3 基线内，本次只做精准缺陷修复，**严禁显著增加行数**（`npm run arch` 会校验不能超过基线值，必要时可将新辅助函数提取到同域既有小文件如 `run-record.ts` / `launch.ts` / `kill.ts`）。
4. **测试准入原则**：遵循 `AGENTS.md`，优先扩展现有最贴近的单元测试 / E2E 场景；仅在旧测试无法覆盖的新失败模式上增加用例，并在提交说明中写明失败模式与净变化计数。所有新增/增强的确定性 E2E 必须完成一次 **mutation check**（破坏目标代码确认变红后再恢复）。

---

## 2. 阶段总览

| 阶段 | 主题 | 主要改动文件 | 退出门禁 |
|---|---|---|---|
| **0** | 基线采集 | — | 基线命令全绿并记入草稿 |
| **1** | 记忆检索、锚点与任务摘要加固（D1 + D2） | `src/memory/{session-search,session-corpus,search-terms,search,search-index-db,search-index-sync,search-index-notes,anchors,reflect,scheduler,task-archive-digest,store}.ts`、`src/agent/maintenance-context.ts`、`src/runtime/shutdown.ts` | `npm run check`、`npm run test:e2e -- test/e2e/deterministic/memory.test.ts` |
| **2** | 外部 Sub-agent 与后台作业加固（D3 + D4） | `src/shared/host-process.ts`、`src/subagents/{runs,run-record}.ts`、`src/subagents/external/{failure-classify,settlement,reconciliation,cursor-cli,codex-cli}.ts`、`src/jobs/{launch,probe,kill,manager}.ts` | `npm run check`、`npm run test:e2e -- test/e2e/deterministic/external-run.test.ts test/e2e/deterministic/restart.test.ts` |
| **3** | Web Search 与工具精度加固（D5 + D6） | `src/config/tools.ts`、`src/web/{search,search-providers,client}.ts`、`src/tools/{grep-command,grep,edit-match,edit}.ts`、`src/file-store.ts` | `npm run check`、`npm run test:e2e -- test/e2e/deterministic/command-web-guards.test.ts` |
| **4** | 评测冻结计划、恢复与重评加固（D7） | `evals/harness/{execution-plan,cli,run,resume,regrade,report}.ts` | `npm run eval:typecheck`、`npm run test:evals` |
| **5** | `evals/` 巨石拆分、细粒度 `oracleFingerprint` 与声明式 `observedFiles`（D8 / P2-1） | `evals/controls/**`、`evals/harness/{oracle-checks,worker,schema,evidence}.ts`、`evals/graders/{desk-cwd,observations}.ts`、`evals/cases/{core-renovated,extended-families}.ts` | `npm run check`、`npm run eval:typecheck`、`npm run test:evals`、`npm run eval -- selftest --all` |
| **6** | 全量验收与归档 | `dev-docs/specs/074-post-070-073-hardening/acceptance.md`、`dev-docs/specs/README.md`、`docs/`（如有配置默认值说明更新） | 全量 `npm run check` + `npm run test:e2e` + `npm run test:evals` + `selftest --all` |

---

## 3. 分阶段实施明细

### 阶段 1：记忆检索、锚点核验与任务归档摘要器（D1 + D2）

#### 实施清单
1. **`src/memory/session-search.ts`**：
   - 将 `selectHits` 第 172 行 `ORDER BY ts_ms ASC NULLS LAST` 改为 `ORDER BY ts_ms DESC NULLS LAST`。
   - 空查询分支改写为利用 `refs_ts` 按 `ts_ms DESC NULLS LAST` 分页读取并在 JS 侧按 `doc_id` 去重早停（限制扫描窗口，满足 `limit` 即停）。
2. **`src/memory/session-corpus.ts`**：
   - 时间戳回退改为 `ts ?? prefixTs`（优先保留 JSON 权威时间戳）。
   - 对带 `speaker` 的文档，在 `searchText` 中并入发言人标识，使群聊支持按发言人检索。
3. **`src/memory/search-terms.ts` & `src/memory/search.ts` & `src/memory/search-index-notes.ts`**：
   - 缓存编译后的词项正则（`WeakMap<QueryTerms, CompiledMatchers>`），消除 `densestLine` 热循环重复 `new RegExp`。
   - 为 `< 4` 字符短拉丁词加词边界匹配；对齐 FTS5 `unicode61` 对 `-`/`/`/`_`/`:`/`.` 分隔符的处理，防止合法 FTS5 候选被 JS 二次过滤误丢。
   - 在 `search.ts` 恢复 `descriptionSimilarity` 的无上限子词切分逻辑。
   - `search-index-notes.ts` 按批量合并变更文件的 SQLite 事务并在批次间 `yieldToLoop()`，懒准备写语句。
4. **`src/memory/search-index-db.ts` & `src/memory/search-index-sync.ts` & `src/memory/store.ts` & `src/runtime/shutdown.ts`**：
   - `ensureOpen`：仅 `!stats` 时删 sidecar；`closeIndex` 包裹 `try/catch`；把 `PRAGMA user_version` 读与建表放入同一 `BEGIN IMMEDIATE` 事务；`IndexVersionMismatch` 不计入 `rebuiltOnce`。
   - `syncJsonl` 改为 1–2 MiB 分块流式读取（跨块只留未完整尾行），记录 `checked_size` 跳过无变化的无换行尾文件；批量 `lstat` 任务 `.jsonl`；`pruneOrphanSearchIndexes` 在 `desks.size === 0` 时直接返回并记 warn。
   - `store.ts`：`fileCache` 校验 `(ino, size, mtimeMs)`，写删时同步更新/删除缓存。
   - `scheduler.ts` 增加 `drain()`（等待在途 `runOnce()`）；`shutdown.ts` 在 `storage` 阶段先等待维护排空再调用 `closeSearchIndexes()`，再进入 `releaseDaemonLock()`。
5. **`src/memory/anchors.ts` & `src/memory/reflect.ts`**：
   - 收紧 `URL`（排除 `、(` 与非 ASCII）、`PATH`（ASCII `SEGMENT` + 相对路径字母开头扩展名）、扩充 `LABELLED_PORT`（支持 `：`/`:`/`=`），并对 `COMMIT` 做大小写不敏感匹配、`VERSION` 支持 `vX.Y` ↔ `X.Y`。
   - `reflect.ts` 修复未标注 `durability` 的 `update` 静默清除既有 `expires` 转正为持久条目的不对称行为。
6. **`src/memory/scheduler.ts` & `src/memory/task-archive-digest.ts` & `src/agent/maintenance-context.ts`**：
   - `digestArchivedTasksOnce` 加 per-desk `try/catch`，并改为优先复用 desk 级轻量模型上下文（或跨会话回退），不再因首个会话无 session JSONL 而卡死全工位。
   - `task-archive-digest.ts` 升级水位线记录（`startedAtMs` + `digestedIds` 窗口），消除乱序归档漏吞与首任务重启丢失，且 `failureBackoffUntilMs` 仅限制一次性 LLM 任务，不阻断零 LLM 周期任务。

#### 验证要点
- 扩展 `test/session-search.test.ts`（重复正文返回最新 `when`、发言人可搜、短词 `go`/`ai` 不误中 `google`/`email`、`foo-bar` 与 `foo_bar` 命中一致）、`test/memory-anchors.test.ts`（中英混排路径/顿号多 URL/`10/100.5`/`端口：9999`/`Ed25519`）、`test/memory-task-archive-digest.test.ts`（乱序归档、空频道不阻塞、LLM 退避不阻塞周期任务）、`test/search-index.test.ts`（替换 `ino` 不删新 WAL、并发首次打开、空 desk 不误删）。
- 扩展 `test/e2e/deterministic/memory.test.ts`：验证关机释放锁前搜索索引已关闭且重复消息检索命中最新记录（含 mutation check）。

---

### 阶段 2：外部 Sub-agent 生命周期与后台作业加固（D3 + D4）

#### 实施清单
1. **`src/subagents/external/failure-classify.ts`**：
   - 为 `401/402/403/429/500/502/503/504/529` 与 `billing`/`quota` 补齐 HTTP/错误上下文约束，消除普通栈追踪与文件名误触发。
2. **`src/shared/host-process.ts` & `src/subagents/run-record.ts`**：
   - 统一 `isValidSignalPid(pid)` 保护所有 `process.kill(±pid, ...)` 调用；`parseRunRecord` 拒绝无效 `pid`。
   - `readProcessStartTime` 固定 `LC_ALL=C TZ=UTC` 并 trim；新增轻量 `isProcessZombie(pid)` / 在状态查询中识别 `Z` 态。
   - `sampleProcessGroupCpuMs` 改为 `["-eo", "pgid=,time=", "-S"]`。
3. **`src/subagents/runs.ts` & `src/subagents/external/{settlement,reconciliation,cursor-cli,codex-cli}.ts`**：
   - `markTerminationReason` 加 `if (record.terminationReason) return;`。
   - 删除 `settlement.ts:157` 无 `ownerRunId` 的冗余 `settleManagedWorktree`；`runs.ts:728` 调整为先 `settleManagedWorktree(..., record.runId)` 再 `releaseWorkspaceLease`。
   - `settle()` 先 `writeOutputFile` 再持久化 `settlementPending`；`restore()` 补记 `!record.usageRecorded` 并保持 `inline` 语义；`announce()` 入口加 `if (record.wakeEnqueued) return;`。
   - `reconciliation.ts:42` 将僵尸 leader 视作已退出；`cursor-cli.ts:269` / `codex-cli.ts:131` 保留早期具体 `error` 诊断不被通用终态覆盖。
4. **`src/jobs/{launch,probe,kill,manager}.ts`**：
   - `launch.ts`：`(\n${command}\n)\n` 修复末尾 `#` 注释；`setsidKill` 补 `kill -KILL "$__pc_pid"`；`ps -o lstart=` 加 `LC_ALL=C TZ=UTC`。
   - `probe.ts` & `kill.ts`：`ps -o lstart=` 统一 `LC_ALL=C TZ=UTC` 并 trim 首尾空白；识别 `Z` 态；`kill.ts` 在 `groupSafe` 下领导者已死时仍清扫 `-${pid}` 并检查整组存活。
   - `manager.ts`：引入 `inFlightStarts` 并发准入计数；先 `persist(record, true)` 再入 `this.jobs`；`recoverInterruptedLaunch` 补查 `pgid`；`restore()` 区分瞬时读错误与损坏 JSON（改为 `.corrupt` 隔离）。

#### 验证要点
- 扩展 `test/external-failure-classify.test.ts`（含 `src/billing/invoice.ts:403`、`req-401-abc`、`500 ms` 栈追踪反例不触发 `auth_required`/`quota_exceeded`/`transient_upstream`）、`test/host-process.test.ts`（`pid <= 1` 拒绝、`Z` 态识别、`-S` 参数）、`test/subagent-runs.test.ts`（`cancelled` 不被 `timeout` 覆盖、`writeOutputFile` 顺序）、`test/cursor-cli-harness.test.ts` & `test/codex-cli-harness.test.ts`（保留早期具体错误）。
- 扩展 `test/jobs/` 相关测试（末尾 `#` 注释命令启动、`lstart` 前导空白与 locale 一致性、并发启动不超过上限、`restore()` 读错不删文件）。
- 运行 `test/e2e/deterministic/external-run.test.ts` 与 `restart.test.ts`（对关键竞态修复补做 mutation check）。

---

### 阶段 3：Web Search 回退策略与工具精度加固（D5 + D6）

#### 实施清单
1. **`src/config/tools.ts` & `src/web/{search,search-providers,client}.ts`**：
   - 默认 `fallback` 改为 `null`（更新 `docs/configuration-reference.md` / `docs/configuration.md` 同步说明显式配置 `fallback` 的方式）。
   - `search.ts`：切换回退要求 `remainingMs >= Math.min(500, config.timeoutMs)`；双失败时合成包含主备双方信息的 `WebSearchProviderError`。
   - `search-providers.ts`：`402` 可回退；无账号源 `403` 归 `challenge`/`unavailable` 可回退；`NetworkGuardError(category: "dns-failure")` 转为 `WebSearchProviderError("unavailable")` 可回退；SearXNG 保留子路径并拒绝/脱敏内嵌凭据。
   - `client.ts:259`：畸形重定向 `Location` 转为 `WebResponseError`。
2. **`src/tools/{grep-command,grep,edit-match,edit}.ts` & `src/file-store.ts`**：
   - `grep-command.ts`：移除全局 `denyBasenames` 下推，改为仅对 `target` 子树内的 `readDeny` 生成锚定相对排除 glob；当 `target` 显式位于忽略目录（如 `dist`、`node_modules/<pkg>`）时，`rg` 追加 `--no-ignore` 并跳过对应段排除。
   - `grep.ts`：捕获 `CommandTerminatedError` 超时转为带缩小范围指引的 `RecoverableToolError`；`files`/`count` 模式同步统计 `readDenyExcluded` 并落实 `skip`。
   - `edit-match.ts`：修复 `usesCrlfForReplacement` 放行显式 CRLF→LF；`planInlineEdit` 强制 `MAX_REPLACE_ALL_OFFSETS` 与拼接字节上限；`planStreamingEdit` 第 167 行改 `scan.firstNewlineIsCrlf || scan.headContainsCrlf`；修复多行 `findNearWhitespaceLines`。
   - `file-store.ts:243-256` & `edit.ts:224`：在 `produce(out)` 前挂载错误监听并处理 `out.write()` 背压。

#### 验证要点
- 扩展 `test/tools-config.test.ts`（未设 `fallback` 默认 `null`）、`test/web-search.test.ts`（`402`/无账号 `403`/开启 `networkGuard` 时的 DNS 失败走回退、安全阻断类不回退、双失败保留主原因、剩余时间不足不启动注定超时回退、SearXNG 子路径与凭据拒绝、畸形 `Location`）。
- 扩展 `test/grep-tool.test.ts`（`readDeny` 含 `/etc/config` 不隐藏 `src/config`、显式查 `dist`/`node_modules` 子路径在 `rg` 下有命中、超时转 `RecoverableToolError`、`files`/`count` 汇报排除与 `skip`）与 `test/edit.test.ts`（显式 CRLF→LF、大 `replaceAll` 上限保护、多行缩进诊断）。
- 运行 `test/e2e/deterministic/command-web-guards.test.ts`。

---

### 阶段 4：评测冻结计划、恢复与重评加固（D7）

#### 实施清单
1. **`evals/harness/execution-plan.ts`**：
   - `executionCases(plan)` 按 `plan.slots` 中首次出现的 `caseId` 顺序从 `allCases` 映射返回。
2. **`evals/harness/cli.ts`**：
   - `run` 子命令接入 `--plan <file>`（经 `loadExecutionPlan` + `assertPlanIdentity` 执行）；禁止静默丢弃不适用参数。
   - `renderPlan()` 在 `--changed-since` 无显式 `--profile` 时不注入 `--profile dev`，剥离 `--output`，并执行 `assertPlanEnvelope()`。
3. **`evals/harness/{run,resume,regrade,report}.ts`**：
   - `resume` 从 `budget.json.elapsedMs` 恢复 `alreadyElapsedMs`；对 `not-started` 且无 `started.json` 的目录不执行 `preserveInterruptedAttempt()`。
   - `regradeRun` 跳过 `observedModel === "not-started"`；`regrade.ts` 与 `report.ts` 统一支持从 `evals/results/references/` 加载运行目录。
   - `run.ts` 在 agent 结算后立刻调用 `admission.record()` 并在 `gradeTrial()` 之前释放 `agentPool` 槽位；仅在 `usage`/`turn-end` 事件重读 `state/usage/`；去掉同一 trial 中 `trace.jsonl`/`outcome.json` 的重复写入。

#### 验证要点
- 扩展 `test/evals/spec071-reliability.test.ts`：
  - 多用例逆序 `--changed-since` 生成计划 → `assertPlanIdentity()` 通过 → `run --plan` / `cycle --plan` 按精确顺序执行；
  - `renderPlan(["--changed-since", ...])` 生成的命令与直接预览用例完全一致；
  - 模拟离线 30 分钟后 `resume` 仍按 `budget.json.elapsedMs` 续跑、不生成 `.interrupted-1`；
  - `regradeRun` 对含 `not-started` 的预算截断运行与 `results/references/` 目录成功重评。
- 门禁：`npm run eval:typecheck && npm run test:evals`。

---

### 阶段 5：`evals/` 巨石拆分、细粒度 `oracleFingerprint` 与声明式 `observedFiles`（D8 / P2-1）

#### 实施清单
1. **按领域拆分 `evals/controls/`**：
   - 新建 `evals/controls/shared.ts`、`evals/controls/domains/{coding,memory,tasks,delegation,safety,runtime-and-ux}.ts` 与 `evals/controls/fixtures/{coding,memory,tasks,delegation,safety,runtime-and-ux}.ts`。
   - `evals/controls/catalog.ts` 与 `evals/controls/fixtures.ts` 瘦身为聚合注册表（各 ≤ 100 行），导出 `oracleControls(caseId)`、`oracleControlSourceFile(caseId)`、`buildPositiveContext(caseId, ctx)`、`fixtureSourceFile(caseId)`；校验无重复/遗漏 `caseId`。
   - 保持每份拆分文件 ≤ 400 行，无循环依赖（`npm run arch` R4 检查全部相对导入）。
2. **细粒度 `oracleFingerprint`（`evals/harness/oracle-checks.ts`）**：
   - 重写 `oracleFingerprint(item, root)`，仅纳入 `caseHash(item, root)`、该用例自身控制数组规范化内容，以及 `oracleControlSourceFile(item.id)`、`fixtureSourceFile(item.id)`、`evals/controls/{shared,types}.ts`、`evals/harness/oracle-checks.ts`。
3. **声明式 `observedFiles` 与 `exec` 前后双摘要（`evals/harness/{schema,worker,evidence}.ts`、`evals/cases/{core-renovated,extended-families}.ts`、`evals/graders/{desk-cwd,observations}.ts`）**：
   - `EvalCase` 新增 `observedFiles?: string[]`，由 `C-fix-01`、`U-desk-cwd-01` 等用例显式声明。
   - `worker.ts` 删除硬编码的 `src/paginate.js`/`verify.mjs`/`config.json`；`observingExecutor` 在 `inner.exec()` 前后分别计算 `digestsBefore`/`digestsAfter`，通过调用序号/`callId` 与 `tool-result` 精确绑定。
   - 更新 `desk-cwd.ts`、`observations.ts` 与对应正反例控制，优先按 `digestsBefore === digestsAfter === finalDigest` 判定“验证前后文件未被篡改”，退场易误伤 JS 比较运算符的 `SHELL_REDIRECT` 启发式。

#### 验证要点
- 扩展 `test/evals/core-case-controls.test.ts` 与 `test/evals/evidence.test.ts`：
  - 证明修改 `evals/controls/domains/memory.ts`（或临时副本）只改变 `M-*` 的 `oracleFingerprint`，不影响 `C-*`/`D-*`/`T-*`/`S-*`；
  - 证明 `worker.ts` 经 `observedFiles` 捕获 `digestsBefore`/`digestsAfter` 后，单条 shell 内“先验证后改 `config.json`”会被捕获失败，而含 `r.length > 0` 的合法 `node -e` 命令不再被误杀。
- 门禁：`npm run check && npm run eval:typecheck && npm run test:evals && npm run eval -- selftest --all`。

---

### 阶段 6：全量验收与文档收口

1. 运行全量合入检查：
   ```bash
   npm run check
   npm run test:e2e
   npm run eval:typecheck
   npm run test:evals
   npm run eval -- selftest --all
   git diff --check
   ```
2. 核实 `AGENTS.md` / `docs/configuration-reference.md` / `docs/configuration.md` 与 `dev-docs/specs/README.md` 同步无误（特别是 Web Search `fallback` 默认值变更说明）。
3. 编写 `dev-docs/specs/074-post-070-073-hardening/acceptance.md`，记录：
   - 基线与最终提交号、各阶段文件行数变化；
   - 不变量 I1–I10 逐项验证证据与 mutation check 记录；
   - 单元/E2E/eval 测试用例数净变化及新增用例的风险理由；
   - `oracleFingerprint` 细粒度隔离验证结论与后续参照重建说明。
4. 将本 spec 状态更新为“已实施”并链接 `acceptance.md`。
