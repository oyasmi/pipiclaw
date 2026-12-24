# 升级与兼容说明

> **新安装用户请直接跳过本目录**（直接阅读 [快速上手指南](../quickstart.md)）。
> 本目录面向**升级已有 `~/.pipiclaw`（或 `PIPICLAW_HOME`）实例**的维护者。

Pipiclaw 运行时只读写当前版本的存储格式，不内置旧格式兼容读取或自动搬迁脚本。升级前请先**停止全部运行进程并完整备份 `PIPICLAW_HOME`**。

| 适用场景 | 升级说明 |
|---|---|
| 从旧版 4 配置文件（`channel.json` / `settings.json` / `tools.json` / `security.json`）迁移到统一 `config.jsonc` + `state/webapi/keys.json` | 停止服务并备份后，新建 `~/.pipiclaw/config.jsonc`（含 `"$schema": "./state/config.schema.json"`），按分段合并：`model`（原 `settings.json` 的 `model`/`defaultThinkingLevel`/`fallbackModel`/`subagentModel` → `default`/`thinking`/`fallback`/`subagent`）、`channels`（原 `channel.json` 的 `dingtalk`/`webapi`，删去 `webapi.keys`）、`tools`（原 `tools.json` 去掉外层 `tools` 壳，直接放 `web`/`tasks`）、`security`（原 `security.json` 整体放入 `security` 段）、`delegation` / `memoryMaintenance` / `logging`；若原有 `webapi.keys`，迁入 `state/webapi/keys.json`（`{ "version": 1, "keys": [...] }`，权限 `0600`）或重新 `pipiclaw webapi key add`。完成后跑 `pipiclaw doctor` 核验并删除 4 个旧文件。 |
| 升级上游 Pi SDK（`1.2` – `1.10.0`）涉及的模型目录调整、默认选模 `rank`、Google AI Ultra OAuth 与旧网关兼容项 | [SDK 与模型供应商升级说明](./sdk-upgrades.md) |

> 如仍需从早于 `v0.9.6` 的极旧实例迁移（旧单段 `channel.json`、`dots/` 布局、旧 `ticket` 任务格式），历史离线迁移手册保存在 Git 归档标签中：`git show archive/pre-doc-cleanup-2026-12:docs/migrations/<file>.md`。
