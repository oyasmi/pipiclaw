# 074：验收记录

| 字段 | 内容 |
| --- | --- |
| 日期 | 2026-11-27 |
| 对应设计 | [design.md](design.md)（D1–D8，不变量 I1–I10） |
| 对应计划 | [plan.md](plan.md)（阶段 0–6） |
| 基线提交 | `fdee089` |
| 实施提交 | `ccdfa1e`（阶段 1）、`57ee544`（阶段 2）、`5463dcc`（阶段 3）、`1544554`（阶段 4）、`9705c52`（阶段 5）及本验收收口提交（阶段 6，含 `src/security/path-guard-filter.ts` 清理未用导出 `readGuardAllows`） |
| 结论 | 离线与确定性门禁全量通过，不变量 I1–I10 全部满足 |

---

## 1. 基线与最终结果对比

### 1.1 门禁结果

| 门禁命令 | 基线（`fdee089`） | 最终结果 | 净变化 |
| --- | --- | --- | --- |
| `npm run lint`（`biome check .`） | 通过 | 644 files，0 issues | 无回归 |
| `npm run typecheck` | 通过 | 通过 | 无回归 |
| `npm run arch` | 0 R1 / 0 R2 / 2 R3 | 0 R1 / 0 R2 / 2 R3 | 未新增基线项 |
| `npm run deadcode`（`knip`） | 0 issues | 0 issues | 无回归 |
| `npm run test`（单元测试） | 153 files / 1,067 tests | 153 files / 1,067 tests | **+0 用例**（全部通过扩展既有最贴近场景覆写/加固） |
| `npm run test:e2e`（确定性 E2E） | 29 files / 73 tests | 29 files / 73 tests | **+0 用例**（扩展既有 S1 场景并做 mutation check） |
| `npm run eval:typecheck` | 通过 | 通过 | 无回归 |
| `npm run test:evals` | 6 files / 107 tests | 6 files / 107 tests | **+0 用例**（扩展既有 `spec071-reliability.test.ts`） |
| `npm run eval -- selftest --all` | 43/43 qualified | 43/43 qualified（0 model requests） | 全量合格 |
| `git diff --check` | 干净 | 干净 | 无空白/冲突标记问题 |

> 测试准入说明：遵循 `AGENTS.md` “默认零净增长”原则，所有新修复的失败模式均通过扩展最贴近的既有单测/E2E/评测用例覆盖，单元、E2E、评测三层用例数净变化均为 `0`。

### 1.2 临界文件与拆分文件行数变化

| 文件 | 基线行数 | 最终行数 | 约束与结论 |
| --- | ---: | ---: | --- |
| `src/agent/session/session-host.ts` | 788 | 788 | ≤ 800（无增长） |
| `src/runtime/bootstrap.ts` | 787 | 794 | ≤ 800（desk 级反思上下文下沉至 `src/agent/maintenance-context.ts`） |
| `src/subagents/runs.ts` | 1,026 | 1,022 | ≤ 1,026（低于 R3 基线，提取 `recordToSettleFallback` 至 `run-record.ts`） |
| `src/jobs/manager.ts` | 893 | 884 | ≤ 893（低于 R3 基线，提取 `probeInterruptedLaunchGroup` 至 `probe.ts`） |
| `evals/controls/catalog.ts` | 1,612 | 51 | 拆分为 `shared.ts`（274）及 6 个领域文件（`domains/*.ts`：162–441 行） |
| `evals/controls/fixtures.ts` | 811 | 41 | 拆分为 6 个领域夹具文件（`fixtures/*.ts`：61–214 行） |

---

## 2. 不变量 I1–I10 逐项验收证据

| 编号 | 验证方式与核心证据 | 状态 |
| --- | --- | --- |
| **I1** | `src/memory/session-search.ts` 去重 `ref` 子查询改为 `ORDER BY ts_ms DESC NULLS LAST`；扩展 `test/e2e/deterministic/memory.test.ts`（S1 场景）断言同一正文先后两次写入时返回最新 `when`。**Mutation check**：临时将 `ORDER BY ts_ms DESC` 改回 `ASC`，运行 `npm run test:e2e -- test/e2e/deterministic/memory.test.ts -t S1` 确认变红（exit 1），恢复后全绿（6/6）。 | 通过 |
| **I2** | `src/memory/search-index-db.ts` 仅在 `!stats` 时清理陈旧 sidecar，替换新 `ino` 库时不删除其 `-wal`/`-shm`；建库检查与初始化收拢在单个 `BEGIN IMMEDIATE` 事务中。`src/runtime/shutdown.ts` 在 `releaseDaemonLock()` 前先执行 `scheduler.drain()` 与 `closeSearchIndexes()`。由 `test/search-index-db.test.ts`、`test/memory-scheduler.test.ts` 与全量 E2E 验证。 | 通过 |
| **I3** | `src/memory/anchors.ts` 收紧 ASCII `SEGMENT`、排除中文标点/括号的 `URL`、要求相对路径扩展名以 `[a-z]` 开头、扩展 `LABELLED_PORT`（`：`/`:`/`=`）、大小写不敏感 `COMMIT` 与 `vX.Y`/`X.Y` 版本等价；`src/memory/scheduler.ts` 与 `src/agent/maintenance-context.ts` 引入 desk 级反思上下文并加逐工位 `try/catch`；`src/memory/task-archive-digest.ts` 采用 `startedAtMs + digestedIds` 水位线且 LLM 退避仅跳过一次性任务、不阻塞周期任务。由 `test/memory-anchors.test.ts`、`test/memory-scheduler.test.ts`、`test/task-archive-digest.test.ts` 验证。 | 通过 |
| **I4** | `src/subagents/external/failure-classify.ts` 要求 HTTP/JSON 上下文才触发 `401/402/403/429/5xx` 与 `billing`/`quota` 分类，正常栈追踪不再触发 `blocksExternalFollowUp()`；`src/subagents/runs.ts` 的 `markTerminationReason` 改为 first-wins，`cancelled` 永不被 `timeout` 覆盖；`src/shared/host-process.ts` 统一用 `isValidSignalPid(pid)`（`> 1`）守卫 `process.kill`，`src/subagents/run-record.ts` 校验持久化 `pid > 1`。由 `test/external-failure-classify.test.ts`、`test/host-process.test.ts`、`test/subagents-runs.test.ts` 验证。 | 通过 |
| **I5** | `src/shared/host-process.ts` 新增 `isProcessZombie(pid)` 并在 `reconciliation.ts`、`jobs/probe.ts`、`jobs/kill.ts` 中将僵尸态（`Z*`）视为已退出；`src/jobs/launch.ts` 用 `(\n${command}\n)\n` 包裹命令支持末尾 `#` 注释；所有 `ps -o lstart=` 调用统一固定 `LC_ALL=C TZ=UTC` 并 `.trim()`。另外在 Linux `procps-ng 4.0.7` 下实测发现 `ps -eo pgid=,time= -S` 会静默过滤无 TTY 后台进程，改用 BSD 风格 `ps axS -o pgid=,time=` 在 Linux 与 macOS 均正确累计退出子进程 CPU。由 `test/host-process.test.ts`、`test/jobs-manager.test.ts` 验证。 | 通过 |
| **I6** | `src/config/tools.ts` 与 `docs/configuration-reference.md` / `docs/configuration.md` 将 `tools.web.search.fallback` 默认值改为 `null`，未显式配置 `fallback` 时主源获得 100% `timeoutMs`；`src/web/search.ts` 与 `search-providers.ts` 合并主备双失败原因、将 `402` 归为 `rate_limit`、无账号源 `403` 归为 `challenge`、`NetworkGuardError("dns-failure")` 归为可回退 `unavailable`，而安全拦截（私有 IP/禁访主机等）继续硬抛。由 `test/web-search.test.ts`、`test/web-client.test.ts` 验证。 | 通过 |
| **I7** | `src/tools/grep-command.ts` 废弃裸 basename 下推，改为锚定子树的 `readDeny` glob，并对显式指向忽略目录（`dist`、`node_modules`）的搜索传 `--no-ignore`；`src/tools/edit-match.ts` 放行显式 CRLF→LF 编辑、给内联 `replaceAll` 增加偏移上限与 64 MiB 输出上限、修复流式 CRLF 判定与多行缩进近邻诊断；`src/file-store.ts` 与 `src/tools/edit.ts` 提前挂载 `error` 监听并遵守写流背压。由 `test/tools-grep.test.ts`、`test/tools-edit.test.ts` 验证。 | 通过 |
| **I8** | `evals/harness/execution-plan.ts` 按 `plan.slots` 顺序返回 `executionCases(plan)`；`evals/harness/cli.ts` 让 `run` 支持 `--plan <file>` + `assertPlanIdentity()`、`renderPlan` 剔除 `--output` 且不向 `--changed-since` 注入 `--profile`；`evals/harness/{run,resume,regrade,report}.ts` 从 `budget.json.elapsedMs` 恢复已用时间、避免污染 `not-started` 目录、在 `regradeRun` 跳过 `not-started` 并统一扫描 `evals/results/references/`。由 `test/evals/spec071-reliability.test.ts` 验证。 | 通过 |
| **I9** | `evals/controls/{catalog,fixtures}.ts` 拆分为 `shared.ts` + 6 个领域控制文件 + 6 个领域夹具文件；`evals/harness/oracle-checks.ts` 的 `oracleFingerprint` 仅绑定本用例所在领域文件与自身控制规格；`evals/harness/worker.ts` 移除所有用例文件名硬编码，改为按 `EvalCase.observedFiles` 记录 `exec` 前后双摘要（`digestsBefore`/`digestsAfter`）并通过 `callId`/`commandSeq` 精确绑定。`test/evals/spec071-reliability.test.ts` 证实修改 `domains/memory.ts` 只影响 `M-*` 指纹，不影响 `C-*`；单条 shell 先验证后篡改 `config.json` 被捕获，含 `r.length > 0` 的合法 `node -e` 不被误杀。 | 通过 |
| **I10** | `npm run arch` 报告 0 R1、0 R2、2 R3（与基线持平）；`session-host.ts` 788 行、`bootstrap.ts` 794 行均 ≤ 800 行。 | 通过 |

---

## 3. `oracleFingerprint` 演进与既有参照说明

- 阶段 5 将 `oracleFingerprint` 从全仓硬编码文件列表收窄为“单用例控制规格 + 单领域控制/夹具文件 + 公共底座文件”。
- 本变更属于指纹算法演进：合入后 `evals/results/references/` 下的历史参照在后续比对时会被显式识别为 `oracleFingerprint` 已变化（不会静默误比），并在下一次 `core` 评测周期自然重建新参照。
- 离线自检 `npm run eval -- selftest --all` 已在拆分后的结构上以 43/43 全部合格通过。
