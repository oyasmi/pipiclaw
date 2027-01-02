---
name: runtime-cleanup
description: 盘点或清理工位空间，删除前读，先核实保护项。
order: 12
---

# 工位与工作区清理指南

盘点磁盘占用或清理工位积压文件时读取。目录归属与自动维护见 [文件地图与存放规范](runtime-files.md)。

## 原则与权限边界

1. **先盘点，后执行**：仅要求盘点时只读汇报后停止；删除须在授权内按占用与活跃状态逐项决定。
2. **只清当前工位**：以 `<runtime_turn_context>` 的 `<deskDir>` 为准；查全工作区或其他工位仅只读并分开汇报。
3. **授权档位**：
   - 未指定档位：先盘点并按**轻度 / 标准 / 深度**列候选与预计释放量请用户选；
   - 指定“轻度清理”：核查活跃状态后直接执行并汇报明细；
   - **标准级草稿/副本、`output/`、`inbox/`** 与**全部深度级**：先列路径、日期与不可逆影响，获明确确认后再删（已覆盖项不重复问）。
4. **`workspace/` 与 `state/` 边界**：仅清 `workspace/` 内合法可访问文件。`~/.pipiclaw/state/`（如 `state/search-index/*.sqlite`、`state/logs/`、`state/webapi/`）、配置与 `backups/` 归部署者所有并受 `path-guard` 保护；大头在此须如实告知并给部署者建议，**绝不越权删**。

## 绝对红线（禁删，亦禁整删含保护项的父目录）

缺工具或无法排除风险时保留并说明，已核实项可继续。

- **身份与配置**：`workspace/` 下 `SOUL.md`、`AGENTS.md`、`MEMORY.md`、`ENVIRONMENT.md`、`CHANNELS.md`、`desk-bindings.json`、`skills/`、`sub-agents/`；工位 `desk.json`、`.locks/`。
- **记忆与反思**：工位 `memory/`（含 `.tombstones.jsonl`）、生成态 `MEMORY.md`（删记忆走 `memory_forget`）、`journal/`、`.memory-work/`（待消费 `<conv>/*.json` 与 `tasks.json` 水位线）。
- **活跃任务与队列**：`tasks/<id>.md`、`tasks/<id>.jsonl*`、`tasks/<id>.experiments.jsonl`、`tasks/.closing/`、`tasks/.delivery/`；活跃/关单中任务的 `tasks/.sessions/<id>.jsonl` 与 `work/<activeTaskId>/`；`events/*.json`（退役走 `event_manage`）。
- **活跃委派、作业与对话**：运行中/未结算 `subagent-artifacts/<runId>/`；运行中作业 `logs/pipiclaw-job-<runningId>.log*`（含 `.exit`）；各频道当前 `log.jsonl`、`active-session.json` 及其指向会话（**缺 `active-session.json` 时 `context.jsonl` 即活跃会话**）。
- **活资产、被引用文件与未合并改动**：`evolutions/<topic>/`；被活跃 `events/`、`tasks/`、`memory/`、`skills/` 引用的脚本/配置/数据；含未提交或未合并改动的 Git worktree（`.git/pipiclaw-worktrees/<runId>`、`work/<taskId>/opt-worktree`）。

## 三级清理清单（标准含轻度，深度含标准）

### 1. 轻度（Light）—— 可重建缓存、临时依赖与零损失孤儿
- `<deskDir>/web-cache/`：整目录（`.json` / 旧 `.txt`）均可清，15 分钟缓存自动重抓。
- 构建/测试缓存：`.pytest_cache/`、`__pycache__/`、`.mypy_cache/`、`.ruff_cache/`、`.cache/`、`.turbo/`（核实确可重建）。
- 已收尾一次性工作的可重建依赖/安装包：`node_modules/`、`.venv/`、`build/`、`dist/`、`*.whl`/`*.tar.gz`/`*.zip`（必查非活跃项目或事件依赖）。
- 调试快照：`conversations/*/last_prompt.json`。
- 干净已合并的过期 worktree：核对 `git status` 与合并状态后 `git worktree remove <path>`。
- 已归档任务中间目录 `work/<id>/`：三查无 `tasks/<id>.md`、无 `.closing/<id>.json`、无待投递引用且产物已交付。
- 旧版归档任务孤儿会话 `tasks/.sessions/<id>.jsonl`：三查无活跃任务、无 `.closing/`、无 `.delivery/`；零检索损失。

### 2. 标准（Standard）—— 含轻度 + 过期日志、委派轨迹、草稿副本与附件
- `<deskDir>/logs/` 过期日志：先 `job op=list` 排除运行中作业；留近数天，清旧 `pipiclaw-bash-*.log` 与已结 `pipiclaw-job-<id>.log*`（含 `.exit`）。
- 已结算 `subagent-artifacts/<runId>/`：三查 `subagent_list` 非 `running`、无需 `follow_up`、无未合并 `.worktree.json`。优先只删 `events.jsonl`、`stderr.log`、`prompt.txt`、`system-prompt.txt`（留 `output.md`）；较旧且父任务已归档再整删（`/subagents output <runId>` 将无原文，`subagent-runs.jsonl` 留摘要）。
- 轮转副件：`memory-review.jsonl.1`、`subagent-runs.jsonl.1`（不动当前 `.jsonl`）。
- 根目录与 `output/` 草稿/旧副本：先查 `events/`、`tasks/`、`memory/` 无引用，列路径日期请确认。
- 过期入站附件 `<deskDir>/inbox/`：核实已完结且无引用后列清单请确认（删后 `log.jsonl` 附件相对路径失效）。

### 3. 深度（Deep）—— 含标准 + 不可逆冷历史（须先列明细与检索影响并确认）
- 被替换历史会话：逐频道查 `active-session.json`（缺省保 `context.jsonl`，指针异常跳过），确认 `.memory-work/<conv>/` 无待反思；禁 `*.jsonl` 批删，建议留近 14–30 天。
- 轮转频道日志：`conversations/<conv>/log.jsonl.1`（留当前 `log.jsonl`）。
- 陈旧归档任务 `tasks/archive/`：三查 `.delivery/` 无待投递、`.memory-work/tasks.json` 水位线已越过；优先清高频周期任务旧实例，同任务 `.md`/`.jsonl*`/`.experiments.jsonl` 成组删（退出 `session_search`，`journal/` 留摘要）。
- 闲置 `conversations/webapi-*` 同上逐文件查；整频道/工位退役交部署者，不手改 `desk.json` 或 `desk-bindings.json`。

## 四步安全流程

1. **只读盘点**：`du -sh <deskDir>/* <deskDir>/.[!.]*` 下钻大头，Git 仓库加 `git worktree list`；按可用工具查 `task_list`、`subagent_list`、`job op=list` 并结合文件与队列交叉核实（缺工具或未命中≠已结束）；查 `.delivery/`、`.closing/`、`active-session.json`、`.memory-work/` 与 `events/` 引用。
2. **分级汇报**：按轻/标/深列范围、文件数、估算释放量、影响及跳过红线项（`state/`/`backups/` 大头单独注明）。
3. **合规删除（守 `command-guard`）**：禁对 `/`、`/*`、`~`、`~/*`、`$HOME`、`.`、`..`、`*` 递归 `rm` 或根目录 `find ... -delete` / `-exec rm`，禁 `shred`。传明确路径：`rm '<file>'`、`rm -r '<subdir>'`（不加 `-f`、不用通配符，失败不改权限强删）、`git worktree remove '<path>'`、`rmdir '<empty-dir>'`。
4. **复核汇报**：再跑 `du -sh <deskDir>` 汇报前后对比、已清明细、保留红线项与防膨胀建议。
