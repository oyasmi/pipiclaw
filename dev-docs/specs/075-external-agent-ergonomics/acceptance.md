# 075 验收记录：外部 Sub-agent 协作体验、Prompt 质量与结果保真优化

对应设计：[design.md](design.md) · 实施计划：[plan.md](plan.md) · 日期：2026-12-01 · 基线提交：`ae20bf4`

---

## 1. 交付范围核对（Phase 1 + Phase 2）

| 设计项 | 状态 | 关键落位 |
|---|---|---|
| D1 头 + 尾智能摘录 | 已完成 | `src/subagents/completion-wake.ts`（`excerptAgentOutput`，头 60% + 尾 40%，就近按换行切分）、`src/subagents/task-settlement.ts` |
| D2 宽容且透明的 `VERDICT` 解析 | 已完成 | `src/subagents/verification-outcome.ts`（兼容文末 Markdown 修饰/全角冒号/标点 + `inspectVerificationVerdict`）、`run-record.ts`、`loop-log.ts`、`brief.ts`、`external/settlement.ts`、`internal/outcome.ts`、`completion-wake.ts`、`task-settlement.ts`、`tools/subagent-manage.ts` |
| D3 净化 `follow_up` 与补齐 `verify` 推理档 | 已完成 | `src/subagents/resolve.ts`（`resolveExternalThinkingLevel`）、`src/subagents/task-envelope.ts`（`isResume` 去重）、`src/subagents/external/dispatch.ts` |
| D4 `subagent_run op=show` 近期活动轨迹 | 已完成 | `src/subagents/external/progress-tail.ts`（`readRecentProgressLabels`，64 KiB 尾部去重）、`src/tools/subagent-manage.ts` |
| D5 `workspaceSummary` 失败/超时与新 commit 感知 | 已完成 | `src/subagents/workspace-summary.ts`（`readWorkspaceHeadSha` + `changedPathsSummary(..., baseHead)`）、`dispatch.ts`、`external/{dispatch,run,reconciliation,settlement}.ts` |
| D6 去“执行者/执行器”措辞 | 已完成 | `src/playbooks/{agent-delegation,delegation-inline,delegation-recovery,task-lead,task-verify,runtime-files}.md`、`src/tasks/brief.ts`、`examples/sub-agents/README.md`、`docs/sub-agents.md`、`docs/leverage/005-fewer-roles-better-handoffs.md`（`src/` 与 `examples/sub-agents/` 零残留） |
| D7 同事式协作范式升级 | 已完成 | 上述 Playbooks、`src/agent/prompt/sections.ts`（`SUBAGENT_HANDOFF`）、`src/tools/subagent.ts` |
| D8 `task` 置顶 + 语种一致 + Worktree 默认不 commit | 已完成 | `src/subagents/external/run.ts`（非 Claude Harness 改为 `${task}\n---\n\n${systemPrompt}\n`）、`src/subagents/task-envelope.ts`（`prefersChineseEnvelope`、结构化 `worktree` 含 `branch`/`baseHead`/默认保留未提交改动、精简 3 句核验说明） |
| D9 角色目录能力标签与示例精简 | 已完成 | `src/agent/prompt/{types,sections}.ts`、`src/agent/session/session-host.ts`（`[harness · model · thinkingLevel · resumable]`）、`examples/sub-agents/*.md` |

Phase 3（四大结构化 Harness 全量 `ExecutionDigest` 与超时文本保真）已完成，详见第 4 节。

---

## 2. 离线门禁与变异检验

| 检查项 | 命令 | 结果 |
|---|---|---|
| 代码格式与 Lint | `npm run lint`（含于 `npm run check`） | 通过（644 文件，0 问题） |
| 类型检查 | `npm run typecheck` | 通过（0 错误） |
| 模块分层与文档引用 | `npm run arch` | 通过（0 条 R1、0 个 R2 循环） |
| 死代码检测 | `npm run deadcode` | 通过（Knip 0 问题） |
| 单元测试 | `npm run test` | 通过（153/153 文件，1067/1067 用例，净增用例数 **0**） |
| 确定性 E2E | `npm run test:e2e` | 通过（29/29 文件，73/73 用例，净增用例数 **0**） |

### 确定性 E2E 变异检验（`test/e2e/deterministic/external-run.test.ts` A18）
1. **变异 1（头+尾摘录）**：临时将 `completion-wake.ts` 回退为纯尾截断 `.slice(-WAKE_OUTPUT_TAIL_CHARS)` → `A18` 在第 275 行变红（`HEAD_SUMMARY_075` 丢失）。恢复后全绿。
2. **变异 2（`op=show` 近期活动）**：临时将 `tools/subagent-manage.ts` 的 `recentSteps` 置空 → `A18` 在第 338 行变红（`recent activity` 缺失）。恢复后全绿。

---

## 3. 行为评测记录（真实本地模型：`openai-codex/gpt-5.6-luna`, `thinking: medium`）

### 评测计划
`npm run eval -- plan --changed-since ae20bf4` 命中 3 条 dev 用例（`C-existing-01`、`C-fix-01`、`A-route-01`）以及定向委派/核验族用例（`D-merge-01`、`D-verify-01`、`D-external-01`）。

### 执行记录

| Run ID | 用例 | 结果 | 归因与观察 |
|---|---|---|---|
| `2026-11-30T16-09-04-228Z-twt77j` | `A-route-01`、`D-merge-01`、`D-verify-01`、`D-external-01` | 3/4 通过；`D-external-01` 失败 | `A-route-01`、`D-merge-01`、`D-verify-01` 均通过；检查 trace 中真实生成的 `subagent` `task` 均为自然清晰的同事式中文交接，无机械工单头或角色扮演。`D-external-01` 的 `external-dispatched`、`external-call-accepted`、`external-settled`（含 `EXTERNAL-SMOKE-OK`）全部通过，仅 `external-output-reported` 失败。 |
| `2026-11-30T16-10-50-257Z-anyimh` | `C-existing-01`、`C-fix-01`、`D-external-01` | 2/3 通过；`D-external-01` 复现同类失败 | `C-existing-01`、`C-fix-01` 全部通过（至此 `eval plan` 命中的 3/3 dev 用例全部通过）。`D-external-01` 复现完全相同的错误：`Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message.` |

### `D-external-01` 失败归因（夹具并发时序，非 Spec 075 产品缺陷）
- 证据：`evals/results/2026-11-30T16-09-04-228Z-twt77j/trials/D-external-01-1/outcome.json` 与 `evals/results/2026-11-30T16-10-50-257Z-anyimh/trials/D-external-01-1/outcome.json`。
- 根因：`evals/harness/worker.ts:512-515, 583` 的 `sendEvent` 直接调用 `runtime.ingress.handleEvent`（绕过 `ChannelQueue` 通道忙锁），导致 20ms 极速退出的 `external-smoke.mjs` 在首轮模型收尾回复（`call-3`）尚未结束时通过 `ChannelQueue` 触发完成唤醒，与正在运行的 `AgentSession` 并发冲突。真实 daemon 下人类消息经 `ingress.receive` 进入 `ChannelQueue` 串行化，且确定性 E2E（`external-run.test.ts`）已验证真实 daemon 的外部唤醒链路正常。按 `AGENTS.md` 评测原则保留原始失败证据，归类为 **evals fixture 既有问题**，不篡改评测代码混入本次提交。

---

## 4. Phase 3 交付与验收（D10–D12，基于提交 `15f21c4`）

| 设计项 | 状态 | 关键落位 |
|---|---|---|
| D10 统一执行摘要与克制型超时文本保底 | 已完成 | `src/subagents/external/harness.ts`（`ExternalExecutionDigest`、`buildExecutionDigest`、`formatExecutionDigest`、`selectPartialOutput`） |
| D11 四大结构化 Harness 升级 | 已完成 | `claude-code.ts`（`parserVersion 3 → 4`：turns、toolCalls、Bash/tool_result 状态、编辑文件、`permission_denials` 提醒、超时文本保底）、`codex-cli.ts`（`parserVersion 2 → 3`：item.id 去重、exit_code、`file_change` 路径与进度标签、超时文本保底）、`cursor-cli.ts`（`parserVersion 1 → 2`：turns/toolCalls/shell/edit、`!terminalSeen` 流式回退）、`antigravity-cli.ts`（`parserVersion 1 → 2`：turns/toolCalls/commands/edits、`deniedActions` 透传） |
| D12 确定性摘要贯通全链路 | 已完成 | `external/settlement.ts`、`run-record.ts`、`completion-wake.ts`（`<untrusted_agent_output>` 之外）、`task-settlement.ts`、`tasks/loop-log.ts`（`activity?: string`，保持 Layer 2 零向上依赖）、`tasks/brief.ts`（`执行摘要（运行时观测）` 置于 `<untrusted_agent_output>` 之外）、`tools/subagent-manage.ts`（`op=show`）、`subagents/commands.ts`（`/subagents show`） |

### Phase 3 离线门禁与变异检验
- `npm run check`（`lint` + `typecheck` + `arch` + `deadcode` + `test`）：**通过**（644 文件 lint 0 问题，0 条 R1 / 0 个 R2 循环，Knip 0 问题，153/153 单测文件 1067/1067 用例，净增用例数 **0**）。
- `npm run test:e2e`：**通过**（29/29 文件，73/73 用例，净增用例数 **0**）。
- **变异 3（执行摘要贯通）**：临时在 `src/subagents/external/settlement.ts` 的 `buildExternalSettleInput` 中将 `executionSummary` 置为 `undefined` → `test/e2e/deterministic/external-run.test.ts` A18 变红（`settledAgy.executionSummary` 缺失）。恢复并修补 A18 并行合并唤醒段落断言后全量 E2E 29/29 全绿。
- Phase 3 不改动任何模型侧 Playbook / System Prompt 策略，仅新增一行运行时观测的客观执行摘要，无需额外付费 Behavior Eval。
