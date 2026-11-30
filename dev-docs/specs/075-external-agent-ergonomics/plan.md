# 075 实施计划：外部 Sub-agent 协作体验、Prompt 质量与结果保真优化

对应设计：[design.md](design.md)

## 执行顺序

严格按 **Phase 1（信号保真速赢）→ Phase 2（同事式协作范式与信封重构）→ 离线门禁 & E2E → 行为评测与验收记录** 顺序实施；Phase 3 待本 spec 验证完成后另行推进。

---

## 阶段 A：Phase 1 — 信号保真与诊断速赢

### A1. 头 + 尾智能摘录（D1）
- [x] `src/subagents/completion-wake.ts`：实现并导出 `excerptAgentOutput(text, maxChars)`（头 60% + 尾 40%，尽量按换行边界切分，附明确省略标记；置于 `completion-wake.ts` 避免 `result.ts ↔ runs.ts` 循环）。
- [x] `src/subagents/completion-wake.ts` 与 `src/subagents/task-settlement.ts`：将 `outputText.slice(-WAKE_OUTPUT_TAIL_CHARS)` 替换为 `excerptAgentOutput`。

### A2. 宽容且透明的 `VERDICT` 解析（D2）
- [x] `src/subagents/verification-outcome.ts`：
  - 放宽 `parseVerificationVerdict` 对文末有效行的 Markdown 修饰、全角冒号与尾随标点处理，同时严格保持“只看文末、不误匹配正文”不变量。
  - 新增 `inspectVerificationVerdict()`，返回 `{ verdict, declared, missingVerdict }`。
- [x] `src/subagents/run-record.ts`、`src/tasks/loop-log.ts`：新增可选 `verdictMissing?: boolean` 并透传 `PendingSettlement` / `applyPendingSettlement`。
- [x] `src/subagents/external/settlement.ts`、`src/subagents/internal/outcome.ts`、`src/subagents/completion-wake.ts`、`src/subagents/task-settlement.ts`、`src/tasks/brief.ts`：记录并在唤醒与任务 brief 中明确提示“缺少 VERDICT 行”。

### A3. `follow_up` 净化与 `verify` 推理档对齐（D3）
- [x] `src/subagents/resolve.ts`：抽出 `resolveExternalThinkingLevel(role, purpose)`。
- [x] `src/subagents/task-envelope.ts`：`buildExternalTask` 新增 `isResume?: boolean`，续接时跳过重复 worktree 与完整多句 verify 模板（`verify` 续接仅留极简一行末行提醒）。
- [x] `src/subagents/external/dispatch.ts`：`dispatchExternalFollowUp` 传入 `isResume: true` 并复用 `resolveExternalThinkingLevel`。

### A4. `subagent_run op=show` 近期活动轨迹（D4）
- [x] `src/subagents/external/progress-tail.ts`：导出 `readRecentProgressLabels(artifactDir, harnessId, limit = 6)`（复用 64 KiB 尾部窗口与 `toProgressLabel`，相邻去重）。
- [x] `src/tools/subagent-manage.ts`：`formatRunShow` 展示 `recent activity`（非空时输出最近 6 步）。

### A5. `workspaceSummary` 盲区补齐（D5）
- [x] `src/subagents/workspace-summary.ts`：新增 `readWorkspaceHeadSha()`；`changedPathsSummary()` 支持可选 `baseHead`，在 `HEAD` 前进时输出新增 commit 与改动文件摘要。
- [x] `src/subagents/run-record.ts`、`src/subagents/dispatch.ts`、`src/subagents/external/{dispatch,run,reconciliation,settlement}.ts`：在写运行派发与续接时记录 `workspaceBaseHead`，并在 `mutates === "write" && failurePreExecution !== true` 时统一收集 `workspaceSummary`。

---

## 阶段 B：Phase 2 — 同事式协作范式、清爽信封与目录增强

### B1. 外部 Prompt 信封组装重构（D8）
- [x] `src/subagents/external/run.ts`：非 Claude Harness（`!harness.acceptsSystemPromptFlag`）改为 `task` 置顶 + 尾部附 `systemPrompt`（空正文不加分隔线）。
- [x] `src/subagents/task-envelope.ts`：
  - 新增 `prefersChineseEnvelope(text)` 实现运行时附注语种自适应；
  - `buildExternalTask` 接收结构化 `worktree: { directory, branch, baseHead }`，输出分支、基线 SHA 及“默认保留未提交改动，不擅自 commit”约定；
  - 精简 `verificationInstructions` 为 3 句自然、同事间独立核查说明（中/英双语）。
- [x] `src/subagents/dispatch.ts`：向 `buildExternalTask` 传入结构化 `worktree` 信息。

### B2. Playbook、系统提示与工具描述升级（D6 + D7）
- [x] 清理“执行者 / 执行器”措辞并升级同事式协作交接范式：
  - `src/playbooks/agent-delegation.md`
  - `src/playbooks/task-verify.md`
  - `src/playbooks/task-lead.md`（核对 `countPromptUnits <= 800`）
  - `src/playbooks/delegation-inline.md`
  - `src/playbooks/delegation-recovery.md`
  - `src/playbooks/runtime-files.md`
  - `src/tasks/brief.ts`
  - `src/tools/subagent.ts`
  - `src/agent/prompt/sections.ts`（`SUBAGENT_HANDOFF`）

### B3. 角色目录能力标签与示例模板精简（D9）
- [x] `src/agent/prompt/types.ts`、`src/agent/session/session-host.ts`、`src/agent/prompt/sections.ts`：`SubAgentSummary` 增加可选 `model` / `thinkingLevel` / `resumable`，在 `renderSubAgentDirectory` 渲染紧凑标签并核对目录与系统提示预算。
- [x] 精简 `examples/sub-agents/*.md` 角色正文并更新 `examples/sub-agents/README.md`。
- [x] 同步更新 `docs/sub-agents.md` 与 `docs/leverage/005-fewer-roles-better-handoffs.md`。

---

## 阶段 C：验证与验收

### C1. 离线门禁
- [x] 更新并补充对应单元测试（遵循默认零净增原则，扩展既有测试文件）。
- [x] 扩展 `test/e2e/deterministic/external-run.test.ts` 现有链条并完成 mutation check。
- [x] 运行 `npm run check`（`typecheck` + `arch` + `test`）全绿。
- [x] 运行 `npm run test:e2e` 全绿。

### C2. 行为评测与收尾
- [x] 运行 `npm run eval -- plan --changed-since ae20bf4` 查看受影响行为用例。
- [x] 运行受影响 dev / delegation 用例，记录 run id、失败归因与真实 prompt 改善情况。
- [x] 编写 `dev-docs/specs/075-external-agent-ergonomics/acceptance.md`，更新 `dev-docs/specs/README.md` 状态。

---

## 阶段 D：Phase 3 — 四大 Harness 执行摘要与超时文本保真（D10–D12）

- [x] `src/subagents/external/harness.ts`：定义 `ExternalExecutionDigest`、`formatExecutionDigest()` 与 `selectPartialOutput()`。
- [x] `src/subagents/external/claude-code.ts`（`parserVersion = 4`）：提取 `num_turns`、`tool_use`/`tool_result` 命令状态、编辑文件、`permission_denials` 提醒与 `!terminalSeen` 实质文本保底。
- [x] `src/subagents/external/codex-cli.ts`（`parserVersion = 3`）：提取 `turns`/`toolCalls`/`command_execution` 退出码/`file_change` 路径、`!terminalSeen` 实质文本保底与 `file_change` 进度标签。
- [x] `src/subagents/external/cursor-cli.ts`（`parserVersion = 2`）：提取 `turns`/`toolCalls`/shell 命令，以及 `!terminalSeen` 时的流式文本回退。
- [x] `src/subagents/external/antigravity-cli.ts`（`parserVersion = 2`）：提取 `turns`/`toolCalls`/shell 命令，并透传 `deniedActions` 到 `ExternalExecutionDigest`。
- [x] `src/subagents/external/settlement.ts`、`src/subagents/run-record.ts`、`src/subagents/completion-wake.ts`、`src/subagents/task-settlement.ts`、`src/tasks/loop-log.ts`、`src/tasks/brief.ts`、`src/tools/subagent-manage.ts`、`src/subagents/commands.ts`：贯通真实 `turns`/`toolCalls` 与 `executionSummary`。
- [x] 扩展 4 个 harness 单测、settlement/wake/brief 单测与确定性 E2E（含变异检验），完成 `npm run check`、`npm run test:e2e`、文档与验收记录更新。
