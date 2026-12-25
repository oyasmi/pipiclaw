# 设计记录（Specs）

这里仅存放**正在设计/实施中**，以及**落地后 7 天稳定窗口内**的规格文档。历史规格与实施证据永久保存在 Git 历史与归档标签中（2026 年 12 月清理前的完整历史见 `git show archive/pre-doc-cleanup-2026-12:dev-docs/specs/...`）。

当前系统行为的权威来源依次为：

1. 当前源码与测试
2. `README.md`、[用户文档](../../docs/README.md) 与 [架构文档](../architecture.md)
3. 当前版本的 `src/playbooks/`
4. 本目录下的近期活跃 Spec

## 设计与实施中

暂无。

## 近期活跃 Spec（落地 7 天窗口内）

| 编号 | 设计 | 落地日期 | 预计退场日期 |
|---|---|---|---|
| `077` | [钉钉群主动发言与真实 `@` 成员](./077-group-outbound-and-mentions/design.md)：`GroupMessenger` 端口、`send_group_message` 工具（无 `atAll`）、跨群 `send_media` 与 `dingtalk.groupResponseMode` | 2026-12-10 | 2026-12-17 |
| `078` | [群聊延迟建卡与被 `@` 后的语义静默](./078-group-silent-and-deferred-card/design.md)：群聊 1.2s 延迟建卡、静默思考抑制 `reasoning`、`[SILENT]` 四象限先验与自动 `@` 提问人 | 2026-12-10 | 2026-12-17 |
| `079` | [无人值守的单文件回归修复](./079-automatic-repair/design.md) | 2026-12-12 | 2026-12-19 |
| `080` | [Super Agent 反应式编排与异步推进（P0–P2）](./080-super-agent-reactive-orchestration/design.md)：`command-guard` 改为默认放行 + 极简高危黑名单、双轨热路径后台作业与 `promoteOnTimeout`、聊天步间唤醒注入与钉钉/Web API 流式唤醒、可对话与可 Fork 的活体子代理 | 2026-12-24 | 2026-12-31 |
| `081` | [Super Agent 可靠编排与持续跟进](./081-reliable-reactive-orchestration/design.md)：作业结果单一确认方、委派租约原子交接与 `follow_up` 竞态收口、角色隔离 `fork`、人工 steer 与内部唤醒分离、Web API 回放终态一致与首次提交广播、独立进程重启租约回收、静默可见性、资源槽/日志/并行窗对齐、多轮交接与 `/status` 只读后台活动视图、行为评测定向选择与链路关联 | 2026-12-25 | 2027-01-01 |
| `082` | [真实模型编排校准与对外双端口（入站触发器 + 轻量 MCP）](./082-external-ports-triggers-and-mcp/design.md)：真实模型基线验证与工具 Schema 瘦身、`type: "trigger"` 入站 Webhook/事件触发器（含本机 Socket 免签）、基于 `@earendil-works/pi-mcp` 的守护进程级 L5 `src/mcp/`、`mcp_discover`/`mcp_call` 固定双代理工具与 `/mcp` 只读命令 | 2026-12-25 | 2027-01-01 |
| `083` | [Web Console 底座、双主渠道配置与核心交互工作台](./083-web-console-foundation-and-workbench/design.md)：三段式渠道配置（`channels.web` 复用 `webapi` TCP/TLS）、Authority-Scoped `HttpOnly` 签名 Cookie 与即时吊销、打通 `WebApiTransport.sendMedia` 与受 `pathGuard` 保护的 `/raw/` Markdown Serve、`/v1/console/*` 核心 API 与 `WebConsolePort`，以及 `web/`（React 19 + Vite + Tailwind CSS + shadcn/ui）核心聊天与工位工作台 | 2026-12-25 | 2027-01-01 |
| `084` | [Web Console 后台编排、多路审阅与工位资产中心](./084-web-console-orchestration-and-review/design.md)：`WebConsoleReviewPort` 与只读托管 Worktree Git Diff 引擎（Unified / Side-by-Side）、长程任务 30 秒决策区（`task_ask` 回复 / 预算恢复 / 接管）、纯 SVG `optimize` 实验曲线与 `compete` 多路对比、子代理与后台作业只读监控（零 `modelCursor` 副作用）、工位资产中心（Memory Tombstone / Journal / Events & 脱敏 Triggers / Skills & 零网络 MCP）、250ms 防抖 SSE 与右侧多标签 Dock | 2026-12-25 | 2027-01-01 |
| `085` | [Web 设置中心与应用配置管理](./085-web-settings/design.md)，覆盖模型、模型供应商、联网搜索、MCP 服务器、钉钉和通用设置 | 2026-12-26 | 2027-01-02 |

## 生命周期与维护规则

- **编号递增不复用**：新功能/重大重构按递增编号建立 `dev-docs/specs/<NNN>-<slug>/design.md`。
- **落地即沉淀**：功能合入主干时，同步把最终用户用法写入 `docs/`、系统机制与不变量写入 `dev-docs/architecture.md` 或源码注释、模型侧操作知识写入 `src/playbooks/`。
- **落地后保留 7 天即退场**：Spec 在合入落地后保留 **7 天** 作为稳定期对照参考；满 7 天后（以及不再需要的 `plan.md`/`acceptance.md` 施工清单）从工作树移除，不再在工作树维护 `archive/` 目录，历史追溯一律通过 Git 历史完成。
- **不跨层强依赖**：`AGENTS.md`、`docs/` 和 `dev-docs/architecture.md` 不得把短期 Spec 当作长期规范锚点。
