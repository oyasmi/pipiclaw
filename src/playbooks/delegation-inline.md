---
name: delegation-inline
description: 临时内置子代理 subagent_inline 配置。
requires-tools: subagent_inline
order: 61
---

# 临时内置子代理（`subagent_inline`）

仅在**系统目录中没有合适预配置角色**、且独立上下文或并行收益明确高于自做成本时使用。只要已有匹配角色，一律优先用 `subagent`；如果当前环境未注册 `subagent_inline`，直接自己完成或请部署者新增角色文件，不要用 `bash` 绕过。

## 一、必填与可选字段选型

`subagent_inline` 在进程内启动一个一次性内置子代理（不支持嵌套派发其他子代理），**`task` 与 `systemPrompt` 必填**：

| 字段 | 规则与建议 |
|---|---|
| `task`（必填） | 像给资深同事交接一样自足写清：**背景与目标、已核实线索、硬约束、关键路径（仓库内相对路径/仓库外绝对路径）与验证方式**，留出合理工程判断空间；**硬上限 12,000 字符**，长材料先落盘再指路 |
| `systemPrompt`（必填） | 简明交代这个临时子代理的工作定位、边界与交付格式（如只读取证或按约束修改并自测），不要堆砌生硬角色扮演套话 |
| `tools` | 按实际需要给最小白名单（仅支持暴露的文件/shell/web 工具，如 `["read","grep","glob"]` 或 `["read","edit","write","grep","glob","bash"]`） |
| `mutates` | **`"read"` 或 `"write"`，控制工位写锁租约。极易踩坑：自动推断只识别 `write`/`edit`，不识别 `bash` 写入——只要给了 `bash` 且可能改文件，必须显式传 `mutates: "write"`** |
| `effort` | `"quick"`（窄范围快查）、`"standard"`（默认）、`"deep"`（长分析/复杂修改）；决定回合数、工具调用与墙钟预算 |
| `thinkingLevel` | 推理深度（`off`/`minimal`/`low`/`medium`/`high`/`xhigh`/`max`），默认 `medium`，不自动继承主聊天的推理档 |
| `model` | 精确模型引用；未填时优先使用 `model.subagent`，未配置则跟随父会话当前模型 |
| `context` | `"none"`（默认，完全隔离无历史）；`"index"`（额外注入 workspace 背景、工位记忆索引与当天 `journal` 尾部，**仍不包含聊天记录**） |
| `workingDirectory` | 已存在的绝对工作目录，默认继承当前 `cwd`；单独改目录不提供写隔离 |
| `worktree` | Git 仓库并行写或隔离改动时传 `true`（配合 `mutates: "write"`），结果返回 `branch`、`headSha` 与 `changedFiles` |
| `purpose` | `"work"`（默认）或 `"verify"`（独立核验，返回参考性 `VERDICT: PASS|FAIL`；注意内置核验虽移除 `write`/`edit`，若白名单含 `bash` 仍可能写盘，严格只读请不给 `bash`） |
| `fork` | 布尔值；继承父会话已完成的对话轮次上下文 |
| `item` | **仅后台任务步骤可用**：绑定到工作项编号（如 `"W2"`） |

## 二、常见合法调用模式

**1. 轻量只读代码/日志侦察（普通只读探索，不含持共享读租约的 verify）**：

```json
{
  "task": "排查 src/events/watcher.ts 中 preAction 失败后的文件删除逻辑，确认 one-shot 与 periodic 行为差异，返回 path:line 证据。",
  "systemPrompt": "严格只读侦察：只基于代码事实回答，结论先行，关键发现附 path:line，不修改任何文件。",
  "tools": ["read", "grep", "glob"],
  "mutates": "read",
  "effort": "quick",
  "context": "none"
}
```

**2. 隔离修改与测试（带 `bash` 必须显式标 `mutates: "write"`）**：

```json
{
  "task": "修复 src/foo.ts 的空数组边界问题并补充针对性单测，运行 npx vitest run test/foo.test.ts 验证通过，保持改动最小。",
  "systemPrompt": "聚焦问题范围完成修改与验证，不改动无关文件，交付时汇报改动文件、测试命令与结果。",
  "tools": ["read", "edit", "write", "grep", "glob", "bash"],
  "mutates": "write",
  "worktree": true,
  "effort": "standard",
  "workingDirectory": "/abs/path/to/repo"
}
```

## 三、执行方式、唤醒与恢复

- **普通聊天**：共享 10 秒同步快速窗口，超时或 `/stop` 后无缝转后台异步运行（预算不变）；
- **后台任务步骤**：自动绑定当前任务，启动确认后立即异步返回 `runId`；
- **收敛等待**：完成本轮互不依赖的工作与派发后，只剩等待时直接结束回合，运行时自动回流结果；
- **支持续接**：运行中或已结算的内置子代理（含临时子代理）均可通过 `subagent_run op=follow_up` 续接（运行中插话或冷恢复）；失败、卡顿、超时或 `lost` 排查见 [委派恢复与生命周期](delegation-recovery.md)，需要多角色协作或 worktree 合入规范见 [委派指南](agent-delegation.md)。
