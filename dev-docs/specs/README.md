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
| `086` | [Web Console 编码审阅、实时同步与交互体验升级](./086-web-console-coding-sync-and-ergonomics/design.md)：阶段一（聊天内联编辑 Diff、工位只读文件树与 Git 变更、`@file` 补全与引用 Chips、单事务滚动状态机）、阶段二（重连单调水位线、单调未读模型、忙时排队条带与系统通知、移动端视口与子路径反代）、阶段三（内联秘密安全录入、`⌘K` 命令面板、按需 Mermaid 与可选无缓存污染自动命名） | 2026-12-29 | 2027-01-05 |

## 生命周期与维护规则

- **编号递增不复用**：新功能/重大重构按递增编号建立 `dev-docs/specs/<NNN>-<slug>/design.md`。
- **落地即沉淀**：功能合入主干时，同步把最终用户用法写入 `docs/`、系统机制与不变量写入 `dev-docs/architecture.md` 或源码注释、模型侧操作知识写入 `src/playbooks/`。
- **落地后保留 7 天即退场**：Spec 在合入落地后保留 **7 天** 作为稳定期对照参考；满 7 天后（以及不再需要的 `plan.md`/`acceptance.md` 施工清单）从工作树移除，不再在工作树维护 `archive/` 目录，历史追溯一律通过 Git 历史完成。
- **不跨层强依赖**：`AGENTS.md`、`docs/` 和 `dev-docs/architecture.md` 不得把短期 Spec 当作长期规范锚点。
