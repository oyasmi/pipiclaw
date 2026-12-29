# 086 · Web Console 编码审阅、实时同步与交互体验升级

| 字段 | 内容 |
| --- | --- |
| 状态 | 已落地 · 2026-12-29 |
| 日期与基线 | `2026-12-29`，基线 `65692da2`（`0.9.9-beta.1`，承接 Spec 083 / 084 / 085） |
| 前置基础 | `src/webapi/`（Responses HTTP/WS/SSE、`LiveResponse`、`ConversationStreamHub`、`console/`）、`src/tools/edit.ts`、`src/security/path-guard.ts`、`src/memory/sidecar-worker.ts`、`web/`（React 19 + Vite + Tailwind CSS 4 + shadcn/ui） |
| 协同前序 | [Spec 083 · 工作台底座](../083-web-console-foundation-and-workbench/design.md) · [Spec 084 · 后台编排与审阅](../084-web-console-orchestration-and-review/design.md) · [Spec 085 · Web 设置中心](../085-web-settings/design.md) |
| 范围 | 以「钉钉 + Web Console 双主渠道、单守护进程、受约束的个人研发交付运行时」为定位边界，分三阶段补齐日常结对编码审阅闭环、实时同步/未读/移动与子路径部署可靠性，以及私密录入与桌面效率体验 |

---

## 1. 背景、定位原则与明确非目标

### 1.1 问题诊断

Spec 083–085 已搭建完备的桌面工作台底座、后台长程任务审阅中心与设置面板，但在高频日常编码与长期驻留场景下，对照 `pi-web` 等成熟远程编码界面的实战设计，仍有三类明显缺口：

1. **日常结对编码闭环断点（阶段一）**：
   - `edit` 工具已在后端产出标准 Unified Patch（`src/tools/edit.ts`、`src/tools/edit-diff.ts`），前端 [ActivityGroup.tsx](../../../web/src/components/chat/ActivityGroup.tsx) 却以纯文本 `<pre>` 展示；
   - 已有 [WorktreeDiffViewer.tsx](../../../web/src/components/diff/WorktreeDiffViewer.tsx) 仅服务于长程任务的托管 Worktree，普通聊天直接修改 `desk.cwd` 时缺少只读文件树与工作区 Git Status/Diff，[DocumentTabView.tsx](../../../web/src/components/inspector/DocumentTabView.tsx) 查看非聊天提及的文件仍需手工输入相对路径；
   - [Composer.tsx](../../../web/src/components/chat/Composer.tsx) 缺少 Coding Agent 最高频的 `@file` 路径模糊补全与可移除上下文引用 Chips；
   - [MessageTimeline.tsx](../../../web/src/components/chat/MessageTimeline.tsx) 仅依赖粗粒度 `distance < 80` 粘底与 `scrollHeight` 差值补偿，缺少按会话持久化的阅读位置记忆、自动向上分页与防回弹的单事务滚动状态机。
2. **同步边界与移动/反代缺口（阶段二）**：
   - 重连快照与 WebSocket 增量缺少单调序列水位线，[use-console-sync.ts](../../../web/src/lib/use-console-sync.ts) 与 [stream-reducer.ts](../../../web/src/lib/stream-reducer.ts) 仍依赖文本长度启发式与 `locallyInitiatedStart` 猜测防抖，在 `steer` 切换或瞬时完成时存在竞态窗口；
   - 休眠唤醒仅监听 `online` 与 `visibilitychange`，漏掉 `pageshow`/`focus` 且缺乏按帧合并；
   - [read-state.ts](../../../src/webapi/console/read-state.ts) 以 `latest.createdAt > this.bootTimeSec` 推断未记录游标会话的未读态，Daemon 重启会静默洗掉重启前刚抵达的未读消息，也缺乏防乱序旧 ack 覆盖新到达的单调完成序；
   - 忙时排队的 `follow-up` 消息不可见、不可单条撤回；后台等待人工拍板（`task_ask`）或异常暂停缺少浏览器系统通知；
   - 前端（[vite.config.ts](../../../web/vite.config.ts)、[api-client.ts](../../../web/src/lib/api-client.ts)、[ws-client.ts](../../../web/src/lib/ws-client.ts)、[route.ts](../../../web/src/lib/route.ts)、[sw.js](../../../web/public/sw.js)）写死根路径 `/`，无法挂载在 Nginx/Caddy 子路径反向代理下；触控设备缺少 `visualViewport` 软键盘保护。
3. **私密录入与高阶效率缺口（阶段三）**：
   - 临时把 API Key / Token 写入项目 `.env` 或配置文件时，用户只能经聊天框发送，密钥会扩散至模型供应商请求、会话 JSONL、`log.jsonl`、SQLite FTS5 冷检与后台记忆反思；
   - 键盘操作仅有 3 个硬编码快捷键，缺少 `⌘K` 全局命令与跨视图跳转面板；
   - 聊天内联 Mermaid 无法按需渲染；会话默认标题仅截取首条用户消息前 52 字，首条贴日志或代码时侧边栏辨识度极差。

### 1.2 核心设计原则（对齐 [设计哲学](../../design-philosophy.md)）

| 原则 | 本 Spec 落地约束 |
| --- | --- |
| **只读审阅绝不静默写仓** | 工作区文件树、Git Status/Diff、`@file` 补全全部只读，保留「复制宿主机 Git 命令」，最终写入与合并权归宿主机或受控工具 |
| **安全边界由运行时守卫** | 所有工作区读与私密录入目标路径一律过 `guardPath` / `checkPathGuard`、`.env` 与内部运行目录屏蔽，不靠前端隐藏按钮充当权限控制 |
| **既有协议零破坏兼容** | OpenAI Responses 公共 API（`/v1/responses`、`/v1/conversations`）保持 100% 兼容；水位线、快照与内联 Diff 仅走 `/v1/console/*` 或透明扩展字段 |
| **守住 DAG 与 900 行红线** | 严守 `scripts/check-architecture.mjs` 的 12 层 DAG（`0/0/0` 基线）与 `src/`、`web/src/` 单文件 ≤ 900 行上限，借机拆分热点文件 |
| **0 意外 LLM 调用** | 所有只读浏览、Diff、补全、滚动、通知、命令面板、Mermaid 渲染均 0 模型请求；LLM 自动会话命名默认关闭，由用户显式开启 |

### 1.3 明确非目标

- **不拆双进程**：保持现有单守护进程、`daemon.lock`、`DurableDispatch`、外部 Run/Job 接管与 WS `detachOnClose`；不引入 `web-server` + `sessiond` 双服务 IPC；
- **不做前端/后端动态插件平台**：保持 React 19 + Tailwind CSS 4 + shadcn/ui 一体化精悍架构，扩展继续留在 Agent 侧（Skills / MCP / Roles / Triggers）以三端复用；
- **不做浏览器内嵌 PTY 终端（`xterm.js` / `node-pty`）、在线代码编辑器、文件写/删/改 API、网页端 `git commit/stage/merge/push` 或 `!shell` 直跑命令**；
- **不做多机 Fleet 联邦代理**：个人/小团队场景优先用 Desk 工位隔离，多机部署保持独立实例；
- **不将原生 `<textarea>` 替换为 CodeMirror 6**：避免引入 iOS/Safari 选区与光标兼容债，继续采用原生文本框 + 光标感知浮层补全；
- **不做复杂自定义快捷键编辑器/冲突求解器、外部 CSS 主题包加载器或 ICU 多语框架**；
- **远期观察项（不纳入本期）**：普通聊天结构化提问 `ask_user`（涉及钉钉文本降级与 Schema 预算权衡）与 Rewind 分支摘要，待真实使用出现高频刚需后另行立项。

---

## 2. 阶段一 · 日常编码审阅闭环与交互手感跃升

### 2.1 聊天内联 `edit` Diff 渲染与终端 ANSI 清洗

#### 后端数据透传（L3 → L9 → L11）

- **L3 `src/channel/channel-context.ts`**：在 `TurnEvent` 的 `tool.end` 分支新增可选字段 `diff?: string`（传输中立；钉钉忽略，Web API 消费）。
- **L9 `src/agent/session/session-events.ts`**：在 `isToolExecutionEndEvent` 处理中，当 `!event.isError && details?.kind === "edit"` 且 `details.patch` 为非空字符串时，裁剪至上限（**≤ 300 行且 ≤ 32 KiB**，优先按整行截断并在末尾附截断说明）后透传至 `tool.end.diff`。
- **L11 `src/webapi/response-state.ts` & `src/webapi/service-turns.ts`**：`ResponseTurn.emit` 将 `tool.end.diff` 传入 `LiveResponse.endToolCall(callId, ok, output, failure, diff?)`，挂入 `McpCallItem` 的可选扩展字段 `pipiclaw_diff?: string`。标准 OpenAI Responses SDK 客户端会透明忽略该字段，且持久化响应快照自然留存，历史刷新无需二次请求。

#### 前端渲染（`web/src/components/chat/ActivityGroup.tsx` + 新增 `web/src/lib/diff-parse.ts`）

- 新增纯函数模块 `web/src/lib/diff-parse.ts`：
  - `parseInlineUnifiedDiff(raw: string)`：解析 `pipiclaw_diff` 的标准 Unified Patch 为 `ConsoleDiffFilePatch`；对升级前已落盘的历史 `edit` 记录（无 `pipiclaw_diff` 字段），兼容降级解析其 `output` 中现有的行号 diff 文本，不报错；
  - `stripAnsi(text: string)`：清洗 `bash`/`job` 输出中的 ANSI 颜色/光标转义码，避免乱码符号影响阅读。
- `ActivityGroup.tsx` 对 `edit` 调用增强：
  - 工具行头部直接展示文件名、`+N / -M` 彩色增删统计徽标与「在右侧打开文件」快捷按钮（路径合法时直开 Dock `DocumentTabView`）；
  - 展开体直接复用 [DiffPatchBody.tsx](../../../web/src/components/diff/DiffPatchBody.tsx)（统一视图）；超过 **180 行**默认折叠，提供「展开全部 / 复制 Diff」操作。

### 2.2 工位工作区（`desk.cwd`）只读文件树与只读 Git Status / Diff

#### 公共 Diff 引擎拆层（严守 900 行红线）

当前 [worktree-diff.ts](../../../src/webapi/console/worktree-diff.ts) 已有 769 行。直接扩写会触碰 900 行红线，因此先拆出共享核心：

- 新增 `src/webapi/console/git-diff-core.ts`：收口以下只读基础设施，供 `worktree-diff.ts` 与新增 `desk-diff.ts` 共用：
  - `sanitizedGitEnv()`：从子进程环境中剔除 `GIT_DIR`、`GIT_WORK_TREE`、`GIT_INDEX_FILE`、`GIT_COMMON_DIR`、`GIT_PREFIX`、`GIT_OBJECT_DIRECTORY`、`GIT_ALTERNATE_OBJECT_DIRECTORIES`、`GIT_QUARANTINE_PATH`，防止宿主环境变量污染目标仓库操作；
  - `runGit(cwd, args)` / `safeRunGit`：统一使用 `execFile("git", ["-c", "core.quotepath=false", "--no-optional-locks", ...])`（零 shell 拼接，**8s 超时**，16 MiB 输出缓冲）；
  - `parseUnifiedDiff`、`isDiffFileAllowed`、`readUntrackedFileSafe`、`buildUntrackedPatch` 及统一上限常量（**500 文件 / 5,000 行 / 1 MiB**）。

#### 新增后端域模块与独立路由

- 新增 `src/webapi/console/desk-files.ts`：
  - `listDeskDirectory(deskPaths, scope, dir, securityConfig)`：单层目录懒加载，严格复用 [files.ts](../../../src/webapi/console/files.ts) 的 `realpath` 根边界校验、内部运行目录屏蔽与 [file-policy.ts](../../../src/webapi/console/file-policy.ts) 的 `isBlockedDotenvFile`，并过 `guardPath(..., "read")`；默认跳过 `.git`；按目录优先 + 名称字典序返回，单目录上限 **500 条**并带 `truncated` 标记。
  - `suggestDeskFiles(...)`：见 2.3。
- 新增 `src/webapi/console/desk-diff.ts`：
  - `computeDeskGitStatus(cwd, securityConfig, deskPaths)`：先以 `git rev-parse --show-toplevel` 判定仓库根（非 Git 目录返回 `{ isGitRepo: false, files: [] }`），再跑 `git status --porcelain=v2 --branch --untracked-files=all -z`；解析 `branch`、`upstream`、`ahead`/`behind` 及每文件 `index`/`workingTree` 状态（严格区分 `staged`/`unstaged`/`untracked`）；所有路径均过 `isDiffFileAllowed` 过滤；
  - `computeDeskGitDiff(target)`：支持 `scope: "all" | "staged" | "unstaged"`、单文件结构化 Patch、未跟踪文件安全读取（`readUntrackedFileSafe`，二进制探测 + 体积/行数保护）与只读宿主机 `git -C <repoRoot> ...` 可复制命令；严禁持有任何任务锁或执行任何写仓命令。
- 新增独立路由文件 `src/webapi/console/routes-workspace.ts`（不膨胀 `routes-files.ts` / `routes-desks.ts`），并在 `src/webapi/console/workbench-types.ts` 存放本 Spec 新增 Console 线协议类型（避免撑爆 788 行的 [wire-types.ts](../../../src/webapi/console/wire-types.ts)）：

| 端点 | 方法 | 职责与安全边界 |
| --- | --- | --- |
| `/v1/console/desks/:desk/tree?scope=cwd\|desk&dir=` | `GET` | 只读单层目录列举，强制 `allowedDesks`、`realpath` 隔离与 `guardPath` |
| `/v1/console/desks/:desk/file-suggestions?q=&scope=tracked\|all` | `GET` | Composer `@file` 路径模糊补全，最多 50 条，过滤敏感文件 |
| `/v1/console/desks/:desk/git/status` | `GET` | 当前工位 `desk.cwd` 只读 Git 状态（分支/ahead/behind/变更列表） |
| `/v1/console/desks/:desk/git/diff?file=&scope=all\|staged\|unstaged&context=3` | `GET` | 当前工位只读 Git Diff（结构化 Hunks + 只读宿主机命令） |

#### 前端 Right Inspector Dock 整合

- 扩展 [inspector-dock.ts](../../../web/src/lib/inspector-dock.ts)：常驻固定页签从 2 个扩充为 4 个：`files`（文件）、`changes`（变更，存在未提交改动时显示数量角标）、`context`（上下文）、`background`（后台）。总页签上限保持 `MAX_INSPECTOR_DOCK_TABS = 8`，淘汰策略仅淘汰可关闭的 `document`/`log` 页签。
- 新增 `web/src/components/inspector/WorkspaceFilesTab.tsx`：支持「工作目录（cwd）/ 工位目录（desk）」切换、目录按需展开与刷新、当前层过滤、点击在 Dock 中新开 [DocumentTabView.tsx](../../../web/src/components/inspector/DocumentTabView.tsx) 预览、悬停按钮「引用到输入框」（写入 Prompt Chip）。
- 新增 `web/src/components/inspector/WorkspaceChangesTab.tsx`：复用 [DiffPatchBody.tsx](../../../web/src/components/diff/DiffPatchBody.tsx) 支持 Unified / Side-by-Side 切换与自动换行，`all` / `staged` / `unstaged` 分段过滤，展示分支与 `ahead`/`behind`，底部提供「复制 git status / git diff」命令按钮，文件行悬停支持「引用到输入框」。
- 扩展 [MarkdownView.tsx](../../../web/src/components/chat/MarkdownView.tsx)：相对路径链接不再仅拦截 `.md`，所有合法工作区相对路径点击后均在右侧 Dock 预览；正文中的 `file://./...` 映射为受控相对路径预览，**绝不向浏览器输出原生本地 `file://` 跳转链接**。

### 2.3 Composer `@file` 路径模糊补全与上下文引用 Chips

#### 后端 `suggestDeskFiles`（位于 `src/webapi/console/desk-files.ts`）

- **来源优先级**：
  - `scope=tracked`（默认 `@`）：优先执行 `git --no-optional-locks ls-files -z` 与 `git --no-optional-locks ls-files --others --exclude-standard -z`；非 Git 目录降级 `rg --files`，再降级受限 `readdir`（上限 **20,000 文件**、最大深度 **12**、跳过 `.git` 与 `node_modules`）；
  - `scope=all`（`!@` 或 `@ `）：含 gitignored 文件，但仍强制跳过 `.git`，并逐条经 `isBlockedDotenvFile` 与 `guardPath(..., "read")` 过滤。
- **缓存与排序**：按 `(desk, realpath(cwd), scope)` 维持 **5 秒**进程内存快照缓存（上限 16 个目录键，避免多工位内存膨胀）。内置确定性评分排序：精确路径 > 文件名精确 > 文件名前缀 > 路径前缀 > 文件名子串 > 路径子串 > 多词全命中 > 子序列，`tracked` 优于 `untracked` 优于 `other`，浅路径优先；返回最多 **50 条**。

#### 前端补全与 Chips

- 新增 `web/src/lib/prompt-completions.ts`：
  - 光标位置感知触发器：行首 `/` 触发命令补全；词首 `@`（及 `@"` 引号路径）触发 `tracked` 文件补全；`!@` 或 `@ ` 触发 `all` 文件补全；
  - 选中含空格路径时自动补齐为 `@"path with space"`；
  - 文件补全采用 **150ms 防抖** + **5s 客户端缓存** + `AbortController` 取消过期请求，彻底避免慢仓库拖卡输入。
- 新增 `web/src/lib/prompt-chips.ts`：
  - 按 `conversationId` 驻留浏览器内存的不可变轻量上下文引用 Chip：`{ id, label, path?, text }`（绝不持久化到服务端或污染历史会话元信息）；
  - 支持从文件树、工作区变更、文档预览、Run 日志一键「引用到输入框」；
  - 提交时按不可变快照把 `chip.text` 与输入框正文拼装发送，**仅在服务端确认接收后按对象身份精确消费**——发送失败自动保留待重试，飞行期间用户新增或更新的 Chip 不会被误清空。
- 拆分 [Composer.tsx](../../../web/src/components/chat/Composer.tsx) 中的补全浮层与附件/Chip 条带为子组件，继续保持原生 `<textarea>` 轻量响应，并补齐窄屏触控回车安全策略。

### 2.4 单事务滚动引擎（`ChatScrollFlows`）

- 新增纯状态机 `web/src/lib/chat-scroll-flows.ts` 与 React Hook `web/src/lib/use-chat-scroll-flows.ts`，替代 [MessageTimeline.tsx](../../../web/src/components/chat/MessageTimeline.tsx) 现有的 `distance < 80` 粘底与脆弱的 `scrollHeight` 差值补偿：
  - **单一 `requestAnimationFrame` 写入边界**：渲染/几何事件只提交意图，每帧仅由 `flushViewport()` 按固定优先级裁决唯一胜者：`位置恢复（restoration） > 前插锚点补偿（prepend） > 尾随最新（follow） > 延迟渲染补偿（layout）`；
  - **持久消息锚点**：每条持久消息渲染 `data-scroll-anchor-id={item.id}`（排除 `opt_user_*` 乐观项与流式占位）；在 `sessionStorage` 保留最近 **64 个**会话的 `{ anchorId, offsetPx }` 读位；切回会话若目标锚点不在当前页，按需自动加载更早历史直至命中或历史到头；
  - **2px 精确跟底 + Overscroll 钳制**：仅 `maxTop - top < 2` 视为触底开启 live-follow；记录并钳制 Safari/macOS 橡皮筋底部回弹，防止底部反弹误判为用户上翻；任何用户向上滚轮/触摸/键盘翻页意图立即暂停跟底并取消待提交定位；
  - **向上无感分页与显式导航浮标**：距顶 **≤ 64px** 自动触发更早历史拉取（带 in-flight 锁与离开顶部才可重入锁）；在 Composer 右上角贴合紧凑 `↑ / ↓` 浮标（`↓` 点亮即表示当前处于 live-follow 模式）。

---

## 3. 阶段二 · 实时同步协议加固、未读模型与移动/反代体验

### 3.1 会话单调序列水位线（Watermark）与唤醒恢复协调器

#### 后端（100% 保持标准 `/v1/conversations/:id/items` 与 `/v1/responses` 纯净）

- **`src/webapi/conversation-stream.ts`**：
  - 维护进程级 `readonly streamEpoch = randomUUID()` 与按会话单调递增的 `seqByConversation: Map<string, number>`；
  - 每次 `ConversationStreamHub` 向某会话扇出事件时分配 `seq = ++current`，暴露 `getCursor(conversationId): { streamEpoch, streamSeq }`。
- **`src/webapi/routes/websocket.ts`**：
  - 仅在 Web Console 专用端点 `/v1/console/responses`（`detachOnClose === true`）推送的事件帧上附加 `pipiclaw_stream_epoch` 与 `pipiclaw_stream_seq`（公共 `/v1/responses` WS 零额外字段）。
- **`src/webapi/console/routes-conversations.ts`**：
  - 新增 `GET /v1/console/conversations/:id/snapshot?limit=100`：在同步事件循环内原子抓取当前 `{ conversationId, streamEpoch, streamSeq, items, hasMore, oldestCursor, activeResponseIds, queuedResponses }`。

#### 前端

- 新增 `web/src/lib/browser-resume.ts`：`BrowserResumeController` + `TrailingRefreshCoordinator` 统一收口 `focus`、`pageshow`（移动端/Safari BFCache 恢复）、`online`、`visibilitychange`，按 `requestAnimationFrame` 合并突发唤醒事件并串行执行尾随刷新，防止笔记本开盖瞬间并发雪崩。
- 改造 [use-console-sync.ts](../../../web/src/lib/use-console-sync.ts) 与 [use-conversation-items.ts](../../../web/src/lib/use-conversation-items.ts)：
  - 订阅/重连流程严格为：**① 先开启 WS 事件缓冲 → ② 拉取 `/snapshot` → ③ 若 `streamEpoch` 一致则丢弃 `pipiclaw_stream_seq <= snapshot.streamSeq` 的缓冲转录事件并按序应用 `> streamSeq` 增量；若 `streamEpoch` 变化（Daemon 已重启）则直接以快照重置基线并清旧缓冲**；
  - 移除依赖 `itemLiveTextLength` 猜测新旧与 `locallyInitiatedStart` 猜测防抖的脆弱分支。

### 3.2 单调未读模型（`catalogId` + `completionOrder`）

彻底修复 [read-state.ts](../../../src/webapi/console/read-state.ts) 依赖 `bootTimeSec` 在重启后静默洗掉未读，以及旧页面晚到 ack 误清除新抵达消息的竞态：

- **持久化格式升级为 v2（`state/webapi/read-state.json`，权限 `0600`，原子写）**：
  ```json
  {
    "version": 2,
    "catalogId": "uuid-v4",
    "nextOrder": 42,
    "conversations": { "conv_abc": 42 },
    "principals": {
      "web": {
        "conv_abc": { "lastReadOrder": 40, "markedUnread": false, "updatedAt": 1798500000000 }
      }
    }
  }
  ```
  - 遵循仓库数据演进原则，**不维护双格式兼容读者**：启动加载时若遇到旧 `version: 1` 或损坏 JSON，一次性生成新 `catalogId` 与空态并原子落盘重建（记录告警日志）。
- **到达登记**：每当某会话有终态回复落盘或 `push()` 首次提交成功（不含 `request_scoped` 与取消态），调用 `readState.noteArrival(conversationId)` 单调递增 `nextOrder` 并写入 `conversations[id]`；未读判定为 `markedUnread === true || (arrivalOrder > (lastReadOrder ?? 0))`，**彻底移除 `bootTimeSec`**。
- **接口契约**：
  - `GET /v1/console/conversations` 顶层返回 `readCatalogId`，每行附 `completionOrder`（无到达时为 `0`）与 `unread`；
  - `POST /v1/console/conversations/:id/read` 接受 `{ action: "read" | "unread", catalogId?, throughOrder?, throughResponseId? }`；当携带 `(catalogId, throughOrder)` 时，**仅当 `catalogId === currentCatalogId` 且 `throughOrder` 为非负安全整数**才推进 `lastReadOrder = Math.max(prev, Math.min(throughOrder, latestOrder))`，旧 epoch 或乱序小序号请求直接忽略且返回当前权威状态；`markedUnread: true` 需显式已读操作解除。

### 3.3 忙时排队可视化条带与浏览器系统通知

- **忙时排队可视化**：
  - 在 `WebApiService` 提供轻量只读投影 `queuedResponsesOf(conversationId)`（读取内存中 `status === "queued"` 的 `LiveResponse`，按创建顺序返回 `{ id, preview, createdAt }`，零新增存储）；
  - 随 `GET /v1/console/conversations/:id/snapshot` 与 `GET /v1/console/conversations/:id/runtime` 返回 `queuedResponses`；
  - Composer 上方在 `queuedResponses.length > 0` 时渲染紧凑「排队中（N 条）」条带，每条展示摘要与单条「撤回」按钮（复用既有 `POST /v1/console/conversations/:id/cancel` 并传 `{ responseId }`）。
- **浏览器系统通知（`web/src/lib/notifications.ts`）**：
  - 纯浏览器本地偏好（`localStorage`，**默认关闭**），在「设置 → 通用 → 此浏览器」提供开关与权限申请按钮（权限被拒绝时给出浏览器设置指引）；
  - 仅在 `document.visibilityState !== "visible"` 时，消费既有 `/v1/console/events` SSE 推送触发原生 `Notification`：
    - `task.updated`：`waitingDecision` / `task_ask` 或意外 `paused`；
    - `run.updated` / `job.updated`：终态失败或 `stalled: true`；
    - `conversation.updated`：后台主动唤醒或当前非可见标签的耗时回合完成（`response_completed`）。
  - 按 `(eventType, entityId, state)` 内存去重（同一状态不重复弹窗）；点击通知自动 `window.focus()` 并跳转到对应会话、任务或委派详情路由。

### 3.4 移动端/iPad 软键盘视口适配与子路径反向代理兼容

- **软键盘视口保护（`web/src/lib/use-visual-viewport.ts`）**：
  - 触控设备上监听 `window.visualViewport` 的 `resize` 与 `scroll`，按 `requestAnimationFrame` 更新 CSS 变量 `--pipi-vv-height` 与底部安全偏移，避免 iPad/iOS 软键盘弹起遮挡 Composer 或引发外层页面整体位移；
  - 审查并清理 [LeftSidebar.tsx](../../../web/src/components/layout/LeftSidebar.tsx) 等处用 `pointer-coarse:` 推断屏幕尺寸的样式，统一改为视口/容器查询驱动（保留触控目标可用性）。
- **子路径反向代理兼容（零新增 `config.jsonc` 字段）**：
  - [vite.config.ts](../../../web/vite.config.ts) 改为 `base: "./"`；[index.html](../../../web/index.html)、[manifest.webmanifest](../../../web/public/manifest.webmanifest) 与 [sw.js](../../../web/public/sw.js) 改为相对 `./` 引用（Service Worker scope 随注册位置自动派生为当前子路径）；
  - 新增 **`web/src/lib/app-url.ts`**：启动时基于模块脚本 / `document.baseURI` 解析并冻结应用根路径 `APP_BASE_URL`（如 `/` 或 `/pipiclaw/`），提供 `resolveAppUrl(relPath)`、`resolveAppWsUrl(relPath)`、`stripAppBasePath(pathname)`、`withAppBasePath(routePath)`；
  - 全量替换 [api-client.ts](../../../web/src/lib/api-client.ts)、[ws-client.ts](../../../web/src/lib/ws-client.ts)、[sse-client.ts](../../../web/src/lib/sse-client.ts)、[route.ts](../../../web/src/lib/route.ts) 及静态图片/附件 URL 拼接中的硬编码前导 `/v1/...` 与 `/...`；
  - 部署文档补充标准反代规则：前缀无尾斜杠时 301 重定向到尾斜杠形式（如 `/pipiclaw` → `/pipiclaw/`），后端无需感知挂载前缀。

---

## 4. 阶段三 · 私密录入、全局命令面板与内容增强

### 4.1 内联秘密安全录入（`request_private_input`）

Pipiclaw 会将普通对话归档到 `log.jsonl`、同步进 SQLite FTS5 冷检并交由后台记忆反思读取；提供内联私密录入通道可从源头杜绝密钥污染模型与记忆。

#### 分层契约（严格符合 12 层 DAG）

1. **L3 `src/channel/private-input.ts`（新增）**：定义纯契约 `PrivateInputStatus`（`"waiting" | "writing" | "saved" | "cancelled" | "failed"`）、`PrivateInputRecord`（不含秘密值）与 `PrivateInputPort`（`registerRequest`、`getRecord`）。
2. **L3 `src/channel/transport.ts`**：新增可选字段 `readonly supportsPrivateInput?: boolean` 与 `privateInputPort?: PrivateInputPort`（仅 `WebApiTransport` 在 `channels.web.enabled` 时装配）。
3. **L8 `src/tools/private-input.ts`（新增）+ `src/tools/registry.ts`**：
   - 门控注册 `request_private_input`：`enabledBy: (ctx) => ctx.privateInput != null && ctx.taskSession === undefined`（**仅 Web Console 主聊天会话生效**；钉钉、TUI、子代理与后台任务 0 工具、0 Schema 增量）；
   - 极瘦 Schema（≤ 80 units）：仅 `{ destination: string, purpose: string }`；
   - 执行期校验：`checkPathGuard(destination, "write")`、解析父目录真实路径确认存在、目标尚不存在且非符号链接（复用 `assertPathWritableUnderLease`）；通过 `privateInputPort.registerRequest` 登记等待记录，返回非秘密结构化结果：
     `details: { kind: "request_private_input", requestId, resolvedPath, purpose, status: "waiting" }`，并提示模型立即结束本轮等待用户录入（禁止随后读取该文件校验内容）。
4. **L11 `src/webapi/console/private-input-store.ts`（新增）**：
   - 持久化非秘密元数据至 `state/webapi/private-inputs.json`（权限 `0600`，原子写，默认 **30 分钟过期**）；按 `requestId` 串行队列收敛状态迁移（`waiting → writing → saved | failed`，`waiting → cancelled`），**绝不存储秘密值或长度哈希**；
   - 启动时将遗留的 `writing` 状态转为 `failed`（原因：`写入过程被中断，请人工检查目标文件后重试`），不盲目重试。
5. **L11 `src/webapi/console/routes-private-input.ts`（新增）**：
   - `GET /v1/console/private-inputs/:requestId`：鉴权 + `owner` 与 `allowedDesks` 校验，仅返回非秘密状态与目标路径；
   - `POST /v1/console/private-inputs/:requestId/submit`：强制 Cookie 同源 CSRF 校验；校验请求体 `{ value }` 为非空 UTF-8 且 **≤ 64 KiB**；**二次执行** `realpath(dirname)`、`checkPathGuard(..., "write")`、`lstat` 确认非符号链接、以 **`flag: "wx", mode: 0o600`** 排他新建 → 写入 → `fsync` → `close`；落盘非秘密终态后经 `Ingress` 投递纯非秘密唤醒消息（不含秘密值）；**任何错误路径严禁把请求体 `value` 写入错误消息、日志或审计文件**；
   - `POST /v1/console/private-inputs/:requestId/cancel`：标记 `cancelled` 并投递非秘密唤醒；
   - `POST /v1/console/private-inputs/:requestId/notify`：若已落盘终态但唤醒投递失败/未确认，允许用户显式重发**仅非秘密结果**通知，绝不重发秘密值。

#### 前端 `web/src/components/chat/PrivateInputCard.tsx`

- 在 [MessageTimeline.tsx](../../../web/src/components/chat/MessageTimeline.tsx) 中将 `request_private_input` 工具调用**独立呈现于折叠活动组之外**（仅展示目的、解析后绝对路径、状态与过期倒计时）；
- 默认 `<input type="password">` 掩码录入，提供「显示 / 隐藏」与「单行 / 多行」切换（含换行符时禁止切回单行以防静默篡改）；
- 页面进入后台（`visibilitychange`）自动重新掩码；**绝不写入 `localStorage`/`sessionStorage` 草稿**；提交、取消、切换或卸载立即清空受控值；
- 状态不确定或通知未达时显示「刷新状态 / 通知助手」恢复按钮，**永不自动重放提交**。

### 4.2 全局命令面板（`⌘K`）与统一动作注册表

- 新增 `web/src/lib/console-actions.ts` 与 `web/src/components/layout/CommandPalette.tsx`（基于现有 Radix Dialog，零新增依赖）；
- 收敛高频动作（切换 6 大主视图、新建对话、切换工位、压缩/重载/新会话、切换主题、打开设置、开/关右侧 Dock 及直达文件/变更页签），每条动作支持 `disabledReason` 说明当前不可用原因；同时支持模糊搜索跳转到任意工位、对话或待拍板任务；
- 固定克制快捷键表（不做自定义键位编辑器）：

| 快捷键 | 动作 |
| --- | --- |
| `⌘/Ctrl + K` | 打开 / 关闭全局命令面板 |
| `⌘/Ctrl + B` | 折叠 / 展开左侧栏 |
| `⌘/Ctrl + N` | 在当前工位新建对话 |
| `⌘/Ctrl + ,` | 打开设置中心 |
| `⌘/Ctrl + .` | 折叠 / 展开右侧检视面板 |
| `⌘/Ctrl + 1..6` | 切换「对话 / 任务 / 委派与作业 / 记忆与日记 / 事件与触发器 / Skills & MCP」 |

- **同步瘦身 [App.tsx](../../../web/src/App.tsx)**（当前 895 行，距 900 行红线仅差 5 行）：将命令/快捷键注册与系统通知绑定分别抽入 `web/src/lib/use-console-actions.ts` 与 `web/src/lib/use-console-notifications.ts`，将 `App.tsx` 压回 700 行以内。

### 4.3 Markdown 内联 Mermaid 点击按需渲染 + 无缓存污染自动会话命名

#### Mermaid 点击按需渲染

- `web/package.json` 新增 `mermaid` 依赖，在 [vite.config.ts](../../../web/vite.config.ts) `manualChunks` 中将其单独拆为异步懒加载 Chunk（首屏主包 0 增量、零外部 CDN 请求）；
- [markdown.ts](../../../web/src/lib/markdown.ts) 仅对 `mermaid` 围栏代码块输出带源码属性的轻量占位框，**流式输出期间永不自动渲染**；
- 新增 `web/src/components/chat/MermaidBlock.tsx`：点击「渲染图表」才异步 `import("mermaid")` 并以 `securityLevel: "strict"`、跟随当前浅/深主题渲染 SVG；支持「图表 / 源码」切换、切换瞬间锁定容器当前高度防聊天流跳动；**复制按钮始终复制原始源码**；语法解析失败时温和提示并回退展示源码。

#### 双层会话自动命名（严守 0 意外花费）

1. **第一层 · 零成本启发式标题清洗（常开）**：优化 [routes-conversations.ts](../../../src/webapi/console/routes-conversations.ts) 的 `firstUserSnippet`，在截断前先剥离围栏代码块、XML/模板标签、长文件路径噪声与多余空白，显著改善贴日志/贴代码首问的默认标题可读性。
2. **第二层 · 可选 LLM 自动命名（默认关闭）**：
   - 在 [schema.ts](../../../src/config/schema.ts) 的 `WebChannelSchema` 新增单一布尔意图字段 `autoTitle?: boolean`（默认 `false`；同步更新 `schemas/config.schema.json` 与 Web 设置「通用」页，对应 `src/webapi/console/settings-types.ts` 与 `src/runtime/console-settings.ts`）；
   - 开启后，在首轮正常终态由 L12 新增 `src/runtime/console-naming.ts` 异步触发（不阻塞回合收口），复用 [sidecar-worker.ts](../../../src/memory/sidecar-worker.ts) 的 `runSidecarTask`（`thinkingLevel: "off"`、`cacheRetention: "none"`、`tools: []`、8s 超时并以 `Promise.race` 兜底忽略 `AbortSignal` 的供应商、记入用量账本 `kind: "sidecar"`）；
   - 生成结果剥离控制字符/引号并限 60 字符；**写回前二次确认该会话 `customTitle === false`**（避免覆盖用户在异步期间手工重命名的标题），写入 `metadata.title` 与 `metadata.title_source = "auto"` 并经 SSE 推送刷新侧边栏。

---

## 5. 架构七问与核心不变量

| 架构七问 | Spec 086 设计回答 |
| --- | --- |
| **1. 真相存在哪里？** | 文件树与工作区 Diff 源自真实磁盘与 Git；序列水位线为内存单调计数（含进程 `streamEpoch`）；未读游标在 `state/webapi/read-state.json`（v2）；私密录入元数据在 `state/webapi/private-inputs.json`（不含秘密值）；排队条带投影自内存 `LiveResponse`；Chips 与阅读位置锚点仅存浏览器内存/`sessionStorage`；桌面通知偏好仅存浏览器 `localStorage` |
| **2. 重启后如何继续？** | Daemon 重启后 `streamEpoch` 变化，前端自动以新快照重置基线；`read-state.json` v2 保留全部未读状态；`private-inputs.json` 将遗留 `writing` 标为 `failed` 待人工核实，已落盘终态可安全重发非秘密通知 |
| **3. 并发时谁拥有写入权？** | 所有工作区浏览/Git/补全完全只读且不持锁；`read-state.json` 与 `private-inputs.json` 各由模块内 `SerialQueue` + `writeFileAtomically` 串行写入；`autoTitle` 写回前二次校验 `customTitle === false` |
| **4. 失败时如何停止？** | `git` 统一 `--no-optional-locks` + 8s 超时 + 500 文件/5,000 行/1 MiB 截断；目录遍历上限 500 项、补全索引上限 20,000 项/深度 12；`private_input` 限 64 KiB、30 分钟过期、写入中断不自动重试；`autoTitle` 限 8s + `Promise.race` |
| **5. 花费如何受控？** | 除用户显式开启 `channels.web.autoTitle: true`（每新会话至多 1 次无缓存 sidecar）外，本 Spec 其余全部能力 **0 模型调用** |
| **6. 行动凭什么被证明？** | `edit` 内联 Diff 取自实际写入前后文件对比；工作区 Diff 直出真实 Git 对象；水位线与未读竞态由确定性 E2E 断言；`private_input` 零泄漏由哨兵值全链路扫描断言（JSONL、日志、FTS5、SSE、响应体） |
| **7. 用户如何撤销或修复？** | 可随时撤回排队消息、清除 Chip、关闭桌面通知或 `autoTitle`；`private_input` 可取消或重发非秘密通知；所有 Git/文件改动仍由宿主机终端确认执行 |

### 核心不变量（INV-1 ~ INV-9）

- **INV-1（OpenAI Responses 零破坏兼容）**：公共 `/v1/responses` 与 `/v1/conversations` 不新增破坏性字段；水位线与 `/snapshot` 仅走 `/v1/console/*` 通道，内联 Diff `pipiclaw_diff` 对标准 SDK 透明。
- **INV-2（工作区只读与安全护栏）**：文件树、Git Status/Diff、`@file` 补全严格只读、零 shell 拼接、强制 `--no-optional-locks` 与隔离 `sanitizedGitEnv()`，所有路径过 `realpath`、`isBlockedDotenvFile`、内部运行目录屏蔽与 `guardPath(..., "read")`。
- **INV-3（重连水位线与单调未读）**：同 `streamEpoch` 下严格丢弃 `seq <= snapshot.streamSeq` 转录事件；`read-state.json` v2 彻底废弃 `bootTimeSec`，旧 `catalogId` 或小序号 ack 永不清除新抵达未读。
- **INV-4（私密录入零泄漏）**：`request_private_input` 仅对 Web Console 主聊天会话注册；秘密值绝不进入 LLM 消息、工具参数/结果、会话 JSONL、`log.jsonl`、FTS5、`memory/`、`journal/`、`security.jsonl`、SSE 或浏览器持久存储；落盘强制二次校验、`lstat` 非符号链接与 `0600` `wx` 排他新建。
- **INV-5（流式零抖动与单帧滚动）**：滚动状态机每帧最多提交一个胜者且用户向上意图优先；Mermaid 永不在流式输出期间自动渲染，切换视图锁定高度且 Copy 始终复制源码。
- **INV-6（零意外 LLM 调用）**：`channels.web.autoTitle` 默认 `false`；其余全部新增视图、接口、控件 0 provider 请求。
- **INV-7（子路径反代与零 CDN）**：全量应用 URL 经 `app-url.ts` 解析相对路径；`dist/web-ui/`（含异步 Mermaid Chunk）0 外部 CDN 请求。
- **INV-8（热点文件红线与 DAG `0/0/0`）**：`web/src/App.tsx`、`src/runtime/bootstrap.ts`、`src/webapi/service.ts`、`src/webapi/console/worktree-diff.ts`、`src/webapi/console/wire-types.ts`、`src/webapi/response-state.ts` 均严格保持 ≤ 900 行，无任何新增跨层依赖违例或循环。
- **INV-9（无双格式迁移债与可恢复性）**：`read-state.json` v2 不保留旧 v1 兼容分支（遇旧版/损坏安全重建新 `catalogId`）；`private-inputs.json` 仅存非秘密元数据，崩溃遗留 `writing` 显式标为 `failed` 待核查。

---

## 6. 分层改动地图

### 阶段一：日常编码审阅闭环与交互手感

| 层 / 工程 | 文件 | 类型 | 职责 |
| --- | --- | --- | --- |
| L3 渠道契约 | `src/channel/channel-context.ts` | 修改 | `TurnEvent["tool.end"]` 增加可选 `diff?: string` |
| L9 会话事件 | `src/agent/session/session-events.ts` | 修改 | 透传裁剪后的 `edit` Unified Patch 至 `tool.end.diff` |
| L11 WebAPI 响应 | `src/webapi/response-state.ts`, `src/webapi/service-turns.ts` | 修改 | `endToolCall` 附加可选 `pipiclaw_diff` |
| L11 Console 核心 | `src/webapi/console/git-diff-core.ts`, `desk-files.ts`, `desk-diff.ts`, `routes-workspace.ts`, `workbench-types.ts` | **新增** | 共享只读 Git Diff 引擎、目录树/补全、工位 Git 状态与差异路由、独立类型文件 |
| L11 Console 重构 | `src/webapi/console/worktree-diff.ts`, `src/webapi/server.ts` | 修改 | `worktree-diff.ts` 复用 `git-diff-core.ts` 瘦身并挂载 `routes-workspace.ts` |
| 前端 `web/` | `src/lib/diff-parse.ts`, `prompt-completions.ts`, `prompt-chips.ts`, `chat-scroll-flows.ts`, `use-chat-scroll-flows.ts`, `src/components/inspector/WorkspaceFilesTab.tsx`, `WorkspaceChangesTab.tsx` | **新增** | Diff/ANSI 解析、补全与 Chips、单事务滚动状态机、工作区只读文件树与变更页签 |
| 前端 `web/` | `src/components/chat/ActivityGroup.tsx`, `Composer.tsx`, `MarkdownView.tsx`, `MessageTimeline.tsx`, `src/components/inspector/RightInspector.tsx`, `src/lib/inspector-dock.ts`, `api-client.ts` | 修改 | 内联 Diff、`@file` 补全与 Chip、滚动接管、Dock 常驻 4 页签、相对链接全预览 |

### 阶段二：实时同步协议、未读模型与移动/反代体验

| 层 / 工程 | 文件 | 类型 | 职责 |
| --- | --- | --- | --- |
| L11 WebAPI 流与未读 | `src/webapi/conversation-stream.ts`, `src/webapi/routes/websocket.ts`, `src/webapi/service.ts`, `src/webapi/console/read-state.ts`, `src/webapi/console/routes-conversations.ts` | 修改 | `streamEpoch`/`streamSeq` 水位线、`/snapshot`、`queuedResponses` 投影、`read-state.json` v2 |
| 前端 `web/` | `src/lib/browser-resume.ts`, `src/lib/notifications.ts`, `src/lib/use-visual-viewport.ts`, `src/lib/app-url.ts` | **新增** | 唤醒帧合并、浏览器系统通知、触控软键盘视口保护、子路径相对 URL 解析 |
| 前端 `web/` | `vite.config.ts`, `index.html`, `public/manifest.webmanifest`, `public/sw.js`, `src/lib/use-console-sync.ts`, `use-conversation-items.ts`, `api-client.ts`, `ws-client.ts`, `sse-client.ts`, `route.ts`, `src/components/layout/LeftSidebar.tsx`, `src/views/settings/GeneralPage.tsx` | 修改 | 水位线重连、排队条带、通知开关、相对路径改造、移除 `pointer-coarse:` 宽度猜测 |

### 阶段三：私密录入、全局命令面板与内容增强

| 层 / 工程 | 文件 | 类型 | 职责 |
| --- | --- | --- | --- |
| L3 契约 | `src/channel/private-input.ts`（新增）, `src/channel/transport.ts` | 新增/修改 | `PrivateInputPort` 与可选传输能力声明 |
| L4 配置 | `src/config/schema.ts`, `schemas/config.schema.json` | 修改 | `WebChannelSchema` 新增 `autoTitle?: boolean`（默认 `false`） |
| L8 工具 | `src/tools/private-input.ts`（新增）, `src/tools/registry.ts` | 新增/修改 | 门控注册 `request_private_input` |
| L11 Console | `src/webapi/console/private-input-store.ts`, `routes-private-input.ts`（新增）, `settings-types.ts`, `transport.ts`, `server.ts` | 新增/修改 | 私密录入元数据存储、排他写入与非秘密通知路由 |
| L12 运行时 | `src/runtime/console-naming.ts`（新增）, `src/runtime/console-settings.ts`, `src/runtime/bootstrap.ts` | 新增/修改 | 无缓存污染 `autoTitle` 调度、设置项接线与薄装配 |
| 前端 `web/` | `src/components/chat/PrivateInputCard.tsx`, `MermaidBlock.tsx`, `src/components/layout/CommandPalette.tsx`, `src/lib/console-actions.ts`, `use-console-actions.ts`, `use-console-notifications.ts` | **新增** | 内联秘密卡片、按需 Mermaid、命令面板、`App.tsx` 瘦身 Hook |
| 前端 `web/` | `package.json`, `vite.config.ts`, `src/App.tsx`, `src/lib/markdown.ts`, `src/components/chat/MessageTimeline.tsx`, `src/views/settings/GeneralPage.tsx` | 修改 | `mermaid` 异步拆包、`App.tsx` 压回 ≤ 700 行、设置开关 |

---

## 7. 分阶段交付顺序与验收计划

三个阶段各自保持独立闭环，可**按阶段一 → 阶段二 → 阶段三顺序分别通过门禁、合入与发布**，无需大爆炸式一次性合并：

### 阶段一验收
- **后端单测**：`git-diff-core` / `desk-files` / `desk-diff`（覆盖非 Git 仓库降级、`rg` 降级、敏感 `.env`/内部路径拦截、符号链接越界拒绝、500 文件/5,000 行截断、`sanitizedGitEnv` 隔离与 `--no-optional-locks`）；`edit` Patch 透传与裁剪单测。
- **确定性 E2E**：验证 `/tree`、`/file-suggestions`、`/git/status`、`/git/diff` 全部 `allowedDesks` 隔离、0 写仓副作用、0 provider 请求；完成一次变异检查（如移除 `isBlockedDotenvFile` 断言即红）并记入注释。
- **前端单测 + Playwright**：`parseInlineUnifiedDiff` / `stripAnsi`、`prompt-completions`、`prompt-chips`（失败保留 + 身份精确消费）、`chat-scroll-flows`（优先级裁决 + 2px 跟底 + 向上意图取消）；浏览器走通内联 Diff 渲染、右侧文件树与变更页签、补全插 Chip、长对话切走切回恢复锚点位置与自动向上分页。

### 阶段二验收
- **后端单测 & 确定性 E2E**：
  - `read-state.ts` v2：断言独立 Daemon 重启后未读精确保留、旧 `catalogId`/乱序小 `throughOrder` 不清除新未读、损坏/v1 文件安全重建；
  - 水位线竞态：模拟重连窗口内并发产生增量消息，断言 `/snapshot` + `streamSeq` 严格零重复、零漏帧、跨 `streamEpoch` 重置基线；
  - `queuedResponses` 投影与单条撤回闭环；全过程 0 额外 provider 请求。
- **前端单测 + Playwright**：`BrowserResumeController` 合并突发 `focus`/`pageshow`/`online`；模拟子路径反代 `/pipiclaw/` 加载全部 JS/CSS/WS/SSE/媒体/SW 均成功且无 404 或外部 CDN 请求；验证桌面通知开关默认关闭、不可见态去重弹出与点击跳转。

### 阶段三验收
- **后端单测 & 确定性 E2E**：
  - `request_private_input`：以高辨识度哨兵密钥走通 `register → submit → wx/0600 落盘 → 非秘密唤醒`，全盘断言哨兵值在会话 JSONL、`log.jsonl`、SQLite FTS5、`memory/`、`journal/`、`security.jsonl`、SSE 事件与错误响应中 **0 出现**；覆盖目标已存在/符号链接/越界拒绝、跨 `owner` 404、CSRF 跨源 403、中断重启标 `failed` 与 `notify` 只重发非秘密结果；
  - 断言钉钉/TUI/子代理工具集不包含 `request_private_input`；
  - `autoTitle`：默认 `false` 时 0 额外请求；开启时确认传 `cacheRetention: "none"` 且不会覆盖手工重命名标题；完成变异检查并记录。
- **前端单测 + Playwright**：`PrivateInputCard` 掩码/多行校验/失焦自动隐藏/零 `localStorage` 草稿；`⌘K` 命令面板导航与 `disabledReason`；`MermaidBlock` 默认不渲染、点击后加载独立 Chunk、源码/图表切换及复制始终为源码；核对 `npm run build:web` 产物中 Mermaid 独立分包且主包无膨胀。

### 门禁与文档沉淀

- 每阶段合入前执行：`npm run build:web`、`npm run arch`、`npm run typecheck`、`npm run lint`、`npm run deadcode` 及对应受影响单测与 `test/e2e/deterministic/` 用例；阶段三涉及 `src/config/schema.ts` 与工具注册时追加 `npm run schema:generate` 检查与 `npm run check` 全量门禁。
- 落地合入主干时同步沉淀至 [architecture.md](../../architecture.md)、[webapi.md](../../../docs/webapi.md)、[configuration.md](../../../docs/configuration.md)、[configuration-reference.md](../../../docs/configuration-reference.md)、[security.md](../../../docs/security.md) 与 [interaction-and-commands.md](../../../docs/interaction-and-commands.md)，并在稳定窗口满 7 天后按 [Specs 生命周期](../README.md)退场。
