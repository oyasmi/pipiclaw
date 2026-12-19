# 工作区智能体配置示例

本目录的角色示例按底层 CLI、能力与成本组织，不按 planner / builder / reviewer 等岗位预设工作。每次做什么、背景与目标是什么、怎样验证，由主代理在 `task` 中像给同事交接一样自然交代；配置文件只绑定模型、工具、权限姿态、预算与简短的跨任务工作边界。

按需将角色文件平铺复制到 `~/.pipiclaw/workspace/sub-agents/`。`pi-scout` 使用现有 Pipiclaw 模型，外部角色使用各自 CLI 的登录与配置。

## 安装

```bash
# 源码 checkout：
mkdir -p ~/.pipiclaw/workspace/sub-agents
cp examples/sub-agents/pi-scout.md ~/.pipiclaw/workspace/sub-agents/

# npm 全局安装：
PIPICLAW_PACKAGE_DIR="$(npm root -g)/@oyasmi/pipiclaw"
cp "$PIPICLAW_PACKAGE_DIR"/examples/sub-agents/{pi-scout,codex-main}.md ~/.pipiclaw/workspace/sub-agents/
```

CLI 不在 PATH 上时条目仍会列出，但标为 `unavailable`，调用时给出安装提示。删除包内示例不会删除已经复制到工作区的配置；现有配置由部署者自行管理。删除条目或更改其 command/model/shell 后，旧 run 不能再原样续接。

## 选择能力条目

| 条目 | harness | model | thinkingLevel | maxWallTimeSec | 选择条件 |
|---|---|---|---|---|---|
| `claude-high` | claude-code | `opus` | high | 3600 | Claude 高推理候选：需求冲突、架构取舍、疑难排查 |
| `claude-main` | claude-code | `sonnet` | medium | 3600 | Claude 主力候选：范围和验收较明确的实施、排查、文档 |
| `codex-high` | codex-cli | `gpt-6.2-sol` | high | 3600 | Codex 高推理候选：关键取舍、根因未明或难验证的工作 |
| `codex-main` | codex-cli | `gpt-6.1-terra` | high | 3600 | Codex 主力候选：常规实施、排查、文档 |
| `codex-flash` | codex-cli | `gpt-6-luna` | high | 1800 | Codex 低成本候选：做法明确、易检查且易恢复的批量工作 |
| `cursor-high` | cursor-cli | `grok-4.7-high` | — | 3600 | Cursor 固定高推理候选：关键取舍与疑难排查 |
| `cursor-main` | cursor-cli | `auto` | — | 3600 | Cursor 自动路由：常规实施、排查、文档 |
| `agy-high` | antigravity-cli | `gemini-4-carbon` | high | 3600 | Antigravity 高推理候选：复杂架构取舍、疑难排查、长上下文与内置子代理协作；使用 Antigravity 额度 |
| `agy-main` | antigravity-cli | `gemini-4-neon` | high | 3600 | Antigravity 主力候选：范围和验收较明确的实施、排查、文档，支持长上下文与内置子代理协作；使用 Antigravity 额度 |
| `pi-main` | pi-cli | 随 `pi` 默认配置 | medium | 3600 | Pi 主力候选：范围和验收较明确的跨文件实施、自测与排查；默认使用本机 `pi` 配置模型，也可按 `pi --list-models` 固定 `provider/model` |
| `glm-high` | claude-code | `glm-5.3` | high | 3600 | GLM 高推理候选，使用独立于 Claude/Codex 的额度 |
| `glm-flash` | claude-code | `glm-5.3-flash` | medium | 1800 | GLM 低成本候选：做法明确、易检查且易恢复的批量工作 |
| `codex-review` | codex-cli | `gpt-6.2-sol` | high | 1800 | CLI 强制只读；独立审查与 `purpose=verify` |
| `pi-review` | pi-cli | 随 `pi` 默认配置 | high | 1800 | `--tools read,grep,find,ls --no-mcp --no-extensions` 强制只读且无 shell；独立审查与 `purpose=verify` |
| `pi-scout` | 内置 | 随 Pipiclaw 配置 | medium | 300 | 仅 `read/grep/glob`（无 shell），快速只读检索代码、日志和配置并汇总证据 |

先满足输入能力、权限与可用状态，再按不确定性和错误代价选档。**flash** 用于做法明确、结果易检查、失败易恢复的工作；**main** 用于常规实施；**high** 用于关键取舍、疑难诊断或难以验证的工作。缺输入、缺权限或环境故障不能靠升级模型解决。

这些是候选用途，不是跨供应商能力排名。成本取决于输入、推理与重试，额度取决于实际账号；`codex-review` 与 `codex-high` 的模型和推理档相同，只读不意味着更便宜。部署者可根据本地评测在 description 中声明默认偏好，注明适用任务，不将体验写成永久排名。

图片不会自动继承自聊天。需要读图时在 `task` 中给出目标 CLI 可读的本地路径，并确认当前 CLI、模型与端点支持；模型原生支持图片不等于整个调用链支持。`opus`、`sonnet`、`auto` 等别名会变化，升级后应重验实际任务。

`cursor-*` 不写 `thinkingLevel`：当前适配器会将它编码为 model 的 `[effort=…]` 后缀，而示例用的 Cursor CLI 不接受此形式。需要换档时改 model（以本机 `agent models` 为准）。

### GLM 包装脚本

`glm-*` 使用 claude-code harness，通过独立配置目录指向 Z.ai 的兼容端点。将包装脚本放到 PATH 上：

```bash
#!/bin/bash
# ~/bin/claude-zai.sh
export CLAUDE_CONFIG_DIR="$HOME/.claude-zai"
exec claude --dangerously-skip-permissions "$@"
```

首次使用前在该配置目录完成登录和端点配置。其他兼容供应商同理，需核对其模型和推理参数；注意 `claude-code` harness 会将 `thinkingLevel` 透传为 `--effort`，若目标兼容端点不支持或行为异常，删去该角色中的 `thinkingLevel` 即可。

## 交付约定与执行边界

每个模板的正文给出执行时适用的约定。可写角色按请求授权操作，保护已有改动，交付时附上实际验证结果。`codex-review` 按原始要求独立核查，并说明哪些检查受限。`pi-scout` 聚焦当前问题，只读查找并汇报可定位的证据。

- **十二个写条目在 CLI 中启用自动写入。** 它们声明 `mutates: write`，实际权限边界由 CLI、宿主账号与环境提供。
- **并行写必须隔离。** 同一及父子目录只能有一个写委派，独立写分片各用 worktree；主代理也不要同时修改活跃委派的工作树。
- **`codex-review` 与 `pi-review` 的只读分别由 CLI sandbox 与工具白名单提供。** 它们不能运行需写文件的测试或构建（`pi-review` 同时禁用了 shell、MCP 与扩展）；可核查已有且对应当前产物的检查证据，或将缺失检查交给具备适当权限的协作角色。
- **`pi-scout` 只有 `read`、`grep` 和 `glob`。** 访问路径受 Pipiclaw 守卫约束。模型优先取 `settings.subagentModel`，缺省时取主会话模型。聊天内置委派共享 10 秒快速窗口。
- **独立性来自验收依据与取证。** 给检查者原始要求、待检版本和入口，不把实现者总结当预期行为；先保证独立检查，再考虑不同模型。
- **`VERDICT` 是信息，不是门禁。** PASS 要有本次范围内的证据；FAIL 应区分已证实缺陷和验证受阻，由负责人决定修复还是补检查。

Claude（`--append-system-prompt-file`）与 Pi（`--append-system-prompt`）每次运行都会经专用标志接收非空角色正文。Codex、Cursor 和 Antigravity 首次运行时以 `task` 置顶、非空角色正文附于末尾的方式送入标准输入（不把通用约定压在真正问题前面；角色正文也可留空，完全依赖目标 CLI 原生提示与仓库 `AGENTS.md`/`CLAUDE.md`），续接时只传增量反馈。调优时可检查实际 run 的 `system-prompt.txt`、`prompt.txt`、argv 和结果。内置角色直接使用正文作为子会话的系统提示词。

## 自己写条目

- **description 管路由，正文管轻边界。** 主代理目录展示角色名、结构化能力标签（`harness` / `model` / `thinkingLevel` / `resumable`）与 `description`，不展示正文；正文只需保留真正跨任务的工作边界，具体目标、背景和资料由每轮 `task` 自然交代。目录预算为 2400 字符，描述优先放会改变选择的条件。
- **声明可核查的能力与边界。** 输入能力以实际链路为准；本地模型偏好写明适用范围，额度与成本不作永久承诺。
- **每个条目都应改变一次选择。** 只有岗位名称不同不值得新增；本轮方法、检查与交付要求交给 task 或适用 skill。

委派、等待、续接和授权规则见[委派文档](../../docs/sub-agents.md)与运行时 `agent-delegation.md`。
