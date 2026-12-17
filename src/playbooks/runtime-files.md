---
name: runtime-files
description: 文件地图、产物存放与守卫边界。
order: 11
---

# 文件地图、生命周期与存放规范

需要定位文件、确认谁拥有某份状态、判断新产物该写到哪里或排查路径守卫拒绝时读取。路径始终以 `<runtime_turn_context>` 给出的 `workspace`、工位目录（`<deskDir>`）和 `cwd` 为准，不从 `cwd` 猜测状态位置。`default` 对应 `<workspace>/desk-default/`，其他工位同构。

## App Home 与运行态（部署者所有）

默认位于 `~/.pipiclaw/`，可由环境变量 `PIPICLAW_HOME` 覆盖。**以下路径属于部署配置与宿主控制面，受 `path-guard` 保护，模型文件工具默认不可读写**：

| 路径 | 作用 | 所有者与维护 |
|---|---|---|
| `channel.json` / `settings.json` / `tools.json` / `security.json` / `auth.json` / `models.json` | 通道开关、产品设置、网页工具、安全守卫、凭据与模型配置 | 部署者维护；缺失或报错时向用户/部署者说明，不尝试绕过读取 |
| `state/daemon.lock` | 单实例 daemon 进程锁 | 运行时维护 |
| `state/search-index/<desk>.sqlite` | 每工位 FTS5 增量全文索引（覆盖对话、笔记、日记与归档任务） | 运行时派生缓存；部署者删后会自动重建，模型不可直接访问 |
| `state/logs/` / `state/usage/` / `state/events/` / `state/jobs/` / `state/subagent-runs/` / `state/webapi/` | 运行日志、用量账本、事件历史、在途作业与委派控制记录、Web API 状态 | 运行时与部署者维护；体积过大时只能提示部署者处理，不能越权清理 |

## Workspace 全局层（`<workspace>/`）

| 路径 | 作用与正确入口 | 所有者与注意事项 |
|---|---|---|
| `SOUL.md` / `AGENTS.md` | 助手身份与团队共同工作原则，注入 system prompt | 用户维护；工位同名文件不覆盖它们 |
| `MEMORY.md` | 跨工位共享背景；首轮按预算注入，`memory_search` 可查 | 用户维护；仅在用户明确要求时 `read`/`edit`，不把工位记忆自动搬到这里 |
| `ENVIRONMENT.md` | 机器已安装工具、依赖、环境变量来源（禁存密钥） | 用户与代理共同维护，可按实核查后更新 |
| `CHANNELS.md` | 频道与工位索引表 | 运行时自动重建；**仅主题列可补写**，其余列勿手改 |
| `desk-bindings.json` | 唯一的 `channelId → desk` 绑定真源 | 运行时锁控维护；**严禁文件写入模拟切换或手工编辑** |
| `skills/` 与 `~/.agents/skills/` | 两处全局共享技能；同名有效技能以 workspace 优先 | 用 `skill` 工具列举/读取；沉淀与创作见 [自动学习与技能沉淀](learning-and-skills.md) |
| `sub-agents/` | 已配置委派角色定义，名称已列在系统目录 | 部署者维护；**模型禁止 `write`/`edit` 角色文件** |
| `.pipiclaw/security.log` | 安全守卫与外部委派审计日志 | 运行时追加，审计真源，**禁止清理或篡改** |

## 工位目录（`<deskDir>/`）完整地图

| 路径 | 作用与正确入口 | 所有者、增长特征与自动维护 |
|---|---|---|
| `desk.json` | 工位记录（名称、自定义 `cwd`、`archivedAt`、频道会话映射） | 运行时持 `.locks/desk-json.lock` 维护；**禁止手工改写** |
| `.locks/` | 跨进程短锁目录（`memory.lock`、`desk-json.lock`、任务锁等） | 运行时维护；**禁止删除** |
| `memory/<name>.md` 与 `MEMORY.md` | 一文件一 durable 事实 + 自动生成的索引（含 `memory/.tombstones.jsonl`） | 正文可 `read`；写删**只能走 `memory_save`/`memory_forget`**，确保索引同步 |
| `journal/YYYY-MM-DD.md` | 按天记录的事实摘要与任务归档摘录 | 后台反思与任务摘要器写入，勿手写；通过 `memory_search` 或按日期 `read` |
| `.memory-work/` | 待消费的压缩/切会话反思队列（`<conv>/*.json` / `*.done`）与任务摘要水位线（`tasks.json`） | 后台记忆维护内部队列；**禁止删除**，否则丢反思或乱水位线 |
| `memory-review.jsonl`（及 `.1`） | 记忆反思与保存审计日志 | 满 1 MB 自动轮转保留 1 份 `.1`，体积有界 |
| `tasks/<id>.md` / `<id>.jsonl*` / `<id>.experiments.jsonl` | 活跃任务契约、步骤日志与 `optimize` 实验台账 | 契约正文可按权限 `edit`，frontmatter 归运行时；查历史用 `task_log` |
| `tasks/archive/` | 已结项归档任务（`.md`/`.jsonl*`/`.experiments.jsonl`） | **无自动清理**；接入 `session_search`，删前须核对投递与摘要水位线 |
| `tasks/.sessions/<id>.jsonl` | 后台任务独立会话文件 | 新版归档时自动删除；仅早期版本或异常可能遗留已归档孤儿文件，**不进 `session_search`** |
| `tasks/.delivery/` 与 `tasks/.closing/` | 待投递汇报/回执队列 + 原子归档崩溃恢复记录 | 运行时持久化状态机；**绝对红线，禁止触碰** |
| `events/*.json` | 定时与传感器事件定义（`channelId` 是投递目标） | 聊天侧走 `event_manage` 管理；任务步骤无权修改 |
| `conversations/<kind>-<n>/` | 频道独立会话：`active-session.json`（活跃指针）、`context.jsonl`（默认会话）、`<ts>_<uuid>.jsonl`（`/new` 历史会话）、`log.jsonl`（及 `.1`，消息归档）、`last_prompt.json`（仅 `PIPICLAW_DEBUG=1`） | `log.jsonl` 1 MB×1 轮转；**历史 `.jsonl` 与一次性 `webapi-*` 目录无自动清理**，常是长期使用最大增长源 |
| `work/<taskId>/` | 任务中间素材、自建调试日志及 `optimize` 隔离工作树（`opt-worktree`） | **无自动清理**；周期任务高频运行时会持续累积 |
| `evolutions/<topic>/` | `evolve` 持续演进任务的活资产（`asset.md`/`backlog.md`/`verifications.md` 与 `scripts/`） | 长期演化资产，**不可当作临时目录清理** |
| `subagent-artifacts/<runId>/` | 单次委派产物：`output.md`、`prompt.txt`、`system-prompt.txt`、`stderr.log`、`events.jsonl`、`.worktree.json` | 结算满 **30 天**自动 GC；但 30 天内外部 CLI 的 `events.jsonl` 动辄单份数 MB–十余 MB |
| `subagent-runs.jsonl`（及 `.1`） | 已结算委派摘要归档（含截断至 16 KB 的输出与用量） | 满 1 MB 自动轮转保留 1 份 `.1`，体积有界 |
| `logs/` | 两类输出：① `pipiclaw-bash-*.log` 同步命令截断溢出；② `pipiclaw-job-<id>.log` 及其 `.exit`/`.ready`/`.meta` 异步作业输出与控制文件 | 同步溢出自动保留最近 **40 份**；已结束异步作业日志与控制文件保留 **7 天**。按工具返回路径 `read`，**运行中作业的 `.log*` 严禁触碰** |
| `inbox/` | 入站图片（`image-*`）、文件附件（`file-*`）与超长消息原文（`message-*`） | **无自动清理**；可能保存着钉钉附件的唯一本地副本 |
| `web-cache/` | `web_fetch` 15 分钟分页缓存（`.json`，上限 20 份；旧版可能残留 `.txt`） | 纯缓存，可随时安全清空重建 |

## 检索覆盖范围

- **`memory_search`**：检索当前工位 `memory/*.md`、workspace `MEMORY.md` 和全部 `journal/YYYY-MM-DD.md`。
- **`session_search`**：基于 FTS5 索引检索当前工位 `conversations/*/` 下的 `.jsonl` / `log.jsonl*` 以及 `tasks/archive/*.md`（附带同 id 归档日志要点）。**不索引** `tasks/.sessions/`、`subagent-artifacts/`、`work/`、`inbox/`、`logs/`、`memory-review.jsonl` 和 `subagent-runs.jsonl`。

## 新产物存放与防膨胀规范

1. **中间过程放 `work/<taskId>/`**：任务的原始抓取、草稿、中间转换文件、对比基线和自建调试日志一律放 `<deskDir>/work/<taskId>/`，不要直接散落在 `<deskDir>/` 根目录——既不污染工位，也便于任务归档后整目录回收。
2. **长期产物放对地方**：项目代码与正式文档留在目标仓库或用户指定目录；`evolve` 活资产留在 `<deskDir>/evolutions/<topic>/`；重要交付物若原本写在 `subagent-artifacts/` 或 `logs/`，必须复制到持久位置（前者 30 天 GC，后者 40 份轮换）。
3. **共享 `cwd` 防串写**：多个工位指向同一 `cwd` 时，不要默认把日志或缓存写到外部共享的 `logs/`；确需共享必须约定明确子路径与写入范围。契约正文锁不覆盖任意 shell 命令或外部代理。

## 路径守卫与访问边界

文件工具默认允许访问 `workspace`、用户主目录和系统临时目录。内置 playbook 由开发者维护，运行时不改写。安装目录有额外的读取许可，写入仍取决于普通路径规则和文件权限。显式 deny 规则、App Home 控制面（`state/` 与配置文件）、敏感凭据路径（如 `~/.ssh/`、`~/.aws/`、私钥文件）和符号链接真实路径校验始终生效。

遇到守卫拒绝时，优先改用对应专用工具；若本环境确无合法入口，直接向用户说明缺失条件或请部署者处理——**不要用 `bash` 尝试绕过路径守卫**。当需要系统性盘点和清理工位积压文件时，读取 [工位与工作区清理](runtime-cleanup.md)；需要了解工位概念、切换命令或 daemon 宿主时，读取 [运行时导航](runtime-orientation.md)。
