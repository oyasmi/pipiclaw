# 旧版配置迁移指南（面向用户的 AI Agent 执行手册）

> **本文件的定位**：这是一份**写给用户的 AI Coding Agent**（如 Claude Code、Codex、Cursor、Antigravity、Pi 或其他本机编码助手）执行的标准迁移手册。
> 适用于将已有 Pipiclaw 实例（`<= 0.9.8-beta.1` 的旧版 4 配置文件结构）安全、无损迁移到新版的统一配置文件 **`config.jsonc` + `state/webapi/keys.json`**（`>= 0.9.8-beta.2`）。
>
> **新安装用户不需要本指南**；手工对照全部新字段请看 [配置字段参考](../configuration-reference.md)。

---

## 给用户的 10 秒用法

将下方指令复制发给你本机的 AI Agent（若使用自定义 `PIPICLAW_HOME`，把 `~/.pipiclaw` 替换为你的目录路径）：

```text
请先阅读 Pipiclaw 的配置迁移指南（docs/migrations/config-jsonc-agent-guide.md），严格遵守其中的安全红线与执行步骤，帮我将本机的 ~/.pipiclaw 从旧版配置迁移到新版 config.jsonc。
要求：
1. 绝不要在对话中回显任何 API Key、clientSecret、Token 或密钥哈希原文；
2. 先确认服务已停止并完成备份，再生成新文件；
3. 遇到需要我拍板的歧义项先停下来问我；
4. 用 `pipiclaw doctor` 验收通过后，再向我确认是否清理旧文件与重启服务。
```

---

## 给执行迁移的 AI Agent：硬性安全红线（必须全部遵守）

在执行任何命令或修改任何文件之前，你必须遵守以下 6 条红线：

1. **严禁泄露凭据到对话或日志**
   - 读取 `channel.json`、`tools.json`、`auth.json`、`models.json`、`webapi.keys` 时，只能在本地文件或脚本内存中完成转换。
   - 向用户汇报时，**绝不可原样打印** `clientSecret`、`apiKey`、`sha256`、OAuth Token、自定义 `headers` 密钥值或进程环境变量的真实值；仅报告“字段名 + 是否已迁移 / 已设环境变量”。
2. **先停服、后备份，严禁原地破坏**
   - 修改配置前必须确认对应 `PIPICLAW_HOME` 的 `pipiclaw` 进程（含 `pipiclaw start`、`systemd`、`pm2`、`pipiclaw tui` 内嵌实例）已停止。
   - 必须先将现有旧配置文件完整备份到独立时间戳目录（权限 `0700`），保留原始文件直至 `pipiclaw doctor` 验收通过且用户明确同意清理。
3. **严禁擅自编造配置或放宽安全边界**
   - 旧配置未开启的渠道不要擅自开启；`allowFrom` / `allowFromGroup` **绝不可擅自设为 `["*"]`**；`security.enabled` **绝不可擅自改为 `false`**。
   - 任何缺失的真实凭据或 ID，不要猜测，直接暂停询问用户。
4. **遇到行为变更或歧义点必须暂停确认**
   - 以下情况必须明确列出选项请用户拍板，不要替用户擅自决定：
     - 旧 `tools.json` 中存在 `tools.web.enabled: false`（或 `enable: false`）：新版默认已改为 `true`，需确认用户是刻意禁用联网，还是仅仅保留了旧版初始化模板默认值；
     - 钉钉已启用（`enabled: true`）但 `allowFrom` 与 `allowFromGroup` 同时为空，或仍含 `your-*` 占位值；
     - 发现自定义内置子智能体（`workspace/sub-agents/*.md`）未显式声明 `tools:`（新版默认工具集已从 `read, bash` 收紧为无 shell 的 `read, grep, glob`）；
     - 验收通过后，是否移走 4 个旧文件以及是否立即重启服务。
5. **严格收紧敏感文件权限**
   - `config.jsonc`、`auth.json`、`models.json`、`state/webapi/keys.json` 权限必须为 **`0600`**；`state/webapi/` 与备份目录权限必须为 **`0700`**。
6. **绝不覆盖用户工作区内容**
   - `workspace/SOUL.md`、`AGENTS.md`、`MEMORY.md`、`ENVIRONMENT.md`、`skills/`、`sub-agents/` 与全部 `workspace/desk-*/` 数据保持原样；除非用户明确要求，不要改写任何工作区文件。

---

## 迁移适用范围判断

在开始前先确定 `HOME_DIR`（优先级：`PIPICLAW_HOME` 环境变量 > `~/.pipiclaw`），并核对当前目录处于哪种状态：

| 目录状态 | 处理方式 |
|---|---|
| 不存在 `config.jsonc`，存在 `channel.json` / `settings.json` / `tools.json` / `security.json` 之一或多个 | **标准迁移场景**：按下方 Step 1 – Step 6 完整执行。 |
| 已存在 `config.jsonc`，同时也残留旧的 4 个文件之一或多个 | **半迁移/残留场景**：先只读比对 `config.jsonc` 与旧文件，确认所有用户意图均已迁入且 `pipiclaw doctor` 除“旧版配置文件残留”外无其他配置错误，再询问用户归档旧文件；**绝不要直接覆盖已有 `config.jsonc`**。 |
| 存在极旧格式（如无 `workspace/desk-default/`、存在 `dots/` 或 `tickets/` 目录） | **早于 `v0.9.6` 的极旧实例**：暂停并提示用户先参阅 [升级与兼容说明](./README.md) 中的历史归档迁移文档，不要直接套用本手册。 |
| 已存在 `config.jsonc` 且无任何旧文件 | **无需迁移**：直接运行 `pipiclaw doctor` 检查健康状态即可。 |

---

## 标准 6 步迁移流程（Agent SOP）

### Step 1：确认二进制版本、停止服务并建立备份

1. 确认已安装的新版 `pipiclaw` 可执行文件包含 `doctor` 子命令（即目标版本 `>= 0.9.8-beta.2`）：
   ```bash
   HOME_DIR="${PIPICLAW_HOME:-$HOME/.pipiclaw}"
   pipiclaw --version
   pipiclaw doctor --help
   ```
   - 如果 `pipiclaw doctor --help` 报错，说明用户尚未升级 `pipiclaw` 二进制本身；提醒用户先升级再验收，或完成配置转换后升级再跑 `pipiclaw doctor`。
2. 检查服务是否正在运行：
   ```bash
   PIPICLAW_HOME="$HOME_DIR" pipiclaw status || true
   ```
   - 若正在运行（包括 `daemon` 或 `embedded` 锁），先停止服务：
     - 后台托管：`PIPICLAW_HOME="$HOME_DIR" pipiclaw stop`
     - `systemd` / `pm2` 托管：请用户或按用户授权用对应服务管理器停止（避免刚停就被自动拉起）。
   - 再次确认 `pipiclaw status` 显示未运行后再继续。
3. 创建权限为 `0700` 的备份目录，完整备份现有配置文件（保留时间戳与权限）：
   ```bash
   BACKUP_DIR="$HOME_DIR/backup-pre-config-jsonc-$(date +%Y%m%d-%H%M%S)"
   mkdir -m 700 -p "$BACKUP_DIR"
   for f in channel.json settings.json tools.json security.json auth.json models.json; do
     if [ -f "$HOME_DIR/$f" ]; then
       cp -p "$HOME_DIR/$f" "$BACKUP_DIR/$f"
     fi
   done
   ```
   - 记录 `BACKUP_DIR` 完整路径，供最终汇报和回滚使用。

---

### Step 2：只读盘点旧文件与运行环境

在不把密钥内容输出到对话的前提下，检查以下信息（可用本地 `node -e` 脚本做脱敏摘要）：

1. **盘点旧配置文件**：检查 `$HOME_DIR/` 下存在哪些旧文件：
   - `settings.json`
   - `channel.json`
   - `tools.json`
   - `security.json`
2. **盘点相关环境变量（只看是否已设置，不打印值！）**：
   - 代理：`PIPICLAW_PROXY`、`PIPICLAW_NO_PROXY`、`HTTP_PROXY`、`HTTPS_PROXY`、`ALL_PROXY`、`NO_PROXY`
   - 搜索密钥：`PARALLEL_API_KEY`、`TAVILY_API_KEY`、`JINA_API_KEY`
   - 日志覆盖：`PIPICLAW_LOG_LEVEL`、`PIPICLAW_LOG_FILE`
   - （若是 `systemd` / `pm2` 托管，提醒用户环境变量可能写在 service/ecosystem 文件而非当前 shell。）
3. **盘点周边关联文件**：
   - `auth.json`、`models.json` 是否存在且语法合法；
   - `workspace/sub-agents/*.md` 中有哪些自定义角色文件；
   - `workspace/.pipiclaw/security.log` 是否存在（旧审计日志路径）。

---

### Step 3：逐文件映射并生成目标 `config.jsonc`

新版统一配置文件位于 `$HOME_DIR/config.jsonc`，支持标准 JSONC（`//`、`/* */` 注释与尾随逗号），**顶层仅允许以下 8 个键**：

`"$schema"`、`"model"`、`"channels"`、`"tools"`、`"security"`、`"delegation"`、`"memoryMaintenance"`、`"logging"`

**核心组装原则**：
- 必须在顶层写入 `"$schema": "./state/config.schema.json"`（解锁离线编辑器补全与字段检查）；
- **极简优先**：除 `channels` 外，凡是与新版代码默认值完全一致的整段或子字段**可以省略不写**，只保留用户的真实意图与覆盖项；
- 严禁把任何已废弃或旧版顶层键（如顶层 `dingtalk`、`webapi`、`defaultProvider`、`defaultModel`、`compaction`、`retry`、`tui` 等）带入 `config.jsonc`；
- 严禁把 `webapi.keys` 留在 `config.jsonc`（否则会触发硬报错）。

请严格按下方 4 张映射表逐项转换：

#### 3.1 `settings.json` → `config.jsonc`

| 旧路径（`settings.json`） | 新路径（`config.jsonc`） | 转换规则与说明 |
|---|---|---|
| `model`（字符串 `"provider/model"`） | `model.default` | **重要**：新版顶层 `model` 必须是对象，不能再是字符串！保留有效 `"provider/model"`，空字符串转为 `null` 或省略。 |
| `defaultProvider` + `defaultModel`（更早旧版） | `model.default` | 若无 `model` 字符串但同时存在这两个键，拼接为 `"${defaultProvider}/${defaultModel}"`；二者本身**不要**迁入。 |
| `defaultThinkingLevel` | `model.thinking` | 合法值：`"off" \| "minimal" \| "low" \| "medium" \| "high" \| "xhigh" \| "max"`（默认 `"medium"`）。 |
| `fallbackModel` | `model.fallback` | `"provider/model"` 或 `null`。 |
| `subagentModel` | `model.subagent` | `"provider/model"` 或 `null`。 |
| `delegation.notices` | `delegation.notices` | `"off" \| "settled" \| "live"`（默认 `"settled"`）。 |
| `memoryMaintenance.enabled` | `memoryMaintenance.enabled` | 布尔值（默认 `true`）。 |
| `memoryMaintenance.*`（其余周期/阈值子键） | **删除** | 如 `checkpointIntervalMinutes` 等已收归代码常量，不要迁入。 |
| `logging.level` | `logging.level` | `"debug" \| "info" \| "warn" \| "error"`（默认 `"info"`）。 |
| `logging.file.enabled` | `logging.file.enabled` | 布尔值（默认 `true`）。 |
| `logging.file.maxSizeBytes`、`logging.file.maxFiles` | **删除** | 已固定为 5 MiB × 3 轮转，不要迁入。 |
| `compaction`、`retry` | **删除** | 均已改为恒开代码常量，不再提供配置开关。 |
| `tui`（含 `tui.responseMode`） | **删除** | 已移出配置文件。若用户此前设了 `"final"` / `"final_card_only"`，在迁移报告中提示改用 `pipiclaw tui --final` 或在 TUI 内按 `Ctrl-O` 切换。 |
| `memoryRecall`、`sessionSearch`、`taskDriver`、`taskDigest` 等其他历史内部调优键 | **删除** | 已退役，迁入会产生未知键告警。 |

#### 3.2 `channel.json` → `config.jsonc` 的 `channels` 段（+ `state/webapi/keys.json`）

> 注意：旧 `channel.json` 里的顶层 `dingtalk` / `webapi` 必须整体下移到 `config.jsonc` 的 **`channels.dingtalk`** 与 **`channels.webapi`** 下。

| 旧路径（`channel.json`） | 新路径 | 转换规则与说明 |
|---|---|---|
| `dingtalk.enabled` | `channels.dingtalk.enabled` | 布尔值，保持原意。 |
| `dingtalk.clientId`、`clientSecret`、`robotCode`、`cardTemplateId` | `channels.dingtalk.*` | 原样搬运（现支持 `"$ENV_VAR"` / `"${ENV_VAR}"` 插值；必须带 `$` 前缀）。若 `robotCode` 为空或与 `clientId` 相同可省略。 |
| `dingtalk.cardTemplateKey` | `channels.dingtalk.cardTemplateKey` | 字符串（默认 `"content"`）。 |
| `dingtalk.allowFrom`、`allowFromGroup` | `channels.dingtalk.*` | 字符串数组，**必须为原生 ID**（禁止 `dingtalk:dm:` / `dingtalk:group:` 前缀、纯空白项或 `your-*` 占位值）。若 `enabled: true` 且两项同时为空，**必须暂停询问用户**填入真实 `staffId` 或群 `conversationId`。 |
| `dingtalk.busyMessageDefault` | `channels.dingtalk.busyMessageDefault` | 规范化为小写：`"followUp"` → **`"followup"`**；合法值仅 `"steer" \| "followup"`（默认 `"steer"`）。 |
| `dingtalk.stateDir`、`cardAutoLayout`、`responseMode`、`groupResponseMode` | **删除** | 已移除（AI Card 宽屏自动布局已恒开；过程展示已统一为表情回应 + 单聊按需滚动过程卡）。 |
| `webapi.enabled`、`socket`、`tcp`、`tls` | `channels.webapi.*` | 保持原意；注意 `enabled: true` 时不能同时 `socket: false` 且 `tcp: null`。`tls` 为 `{ "cert": "/绝对路径", "key": "/绝对路径" }` 或 `null`。若旧 `channel.json` 未包含 `webapi` 段，可询问用户是否启用本机默认 `{ "enabled": true, "socket": true, "tcp": null }` 以供 `pipiclaw tui` 连接。 |
| `webapi.keys` | **搬迁至 `state/webapi/keys.json`** | **必须从 `config.jsonc` 删除！** 详见 Step 4。 |

#### 3.3 `tools.json` → `config.jsonc` 的 `tools` 段

> **高频易错点（务必核对）**：旧 `tools.json` 外层有一个 `"tools": { ... }` 包装壳！迁入 `config.jsonc` 时**必须拆掉这层外壳**，直接放到 `config.jsonc` 顶层的 `"tools": { "web": ..., "tasks": ... }`，**绝不要写成 `tools.tools.web`**！

| 旧路径（`tools.json`） | 新路径（`config.jsonc`） | 转换规则与说明 |
|---|---|---|
| `tools.web.enabled` 或旧拼写 `tools.web.enable` | `tools.web.enabled` | **关键行为变更**：默认值已由 `false` 改为 **`true`**（同步控制内置 `web-scout` 角色可见性）。<br>• 若旧文件显式设为 `true`：可省略或写 `true`。<br>• 若旧文件设为 `false`：核查该文件是否仅是未改过的旧模板，**暂停向用户确认**是保留 `enabled: false`（禁用联网）还是采用新默认 `enabled: true`。 |
| `tools.web.proxy` | `tools.web.proxy` | **关键代理变更**：网页工具现在会自动继承 `PIPICLAW_PROXY`（优先级：`tools.web.proxy` > `PIPICLAW_PROXY` > `HTTP(S)_PROXY`/`ALL_PROXY` > 直连）。<br>• 若用户此前配了与 `PIPICLAW_PROXY` 相同的 URL，现可省略让其自动继承；<br>• 若用户此前在 `PIPICLAW_PROXY` 启用状态下故意把 `tools.web.proxy` 留空以保持网页直连，现在必须显式设为 **`"direct"`**！ |
| `tools.web.search.provider`、`apiKey`、`baseUrl` | `tools.web.search.*` | 原样搬运（`apiKey` 现支持 `"$ENV_VAR"` / `"${ENV_VAR}"` 插值）。若省略 `provider`，现按 `PARALLEL_API_KEY` > `TAVILY_API_KEY` > `JINA_API_KEY` > `duckduckgo` 自动升级并自动附带 `duckduckgo` 备源（设 `fallback: null` 可关闭自动备源）。 |
| `tools.web.search.parallelMode` | `tools.web.search.mode`（或 `fallback.mode`） | **已改名搬迁**：若主源 `provider === "parallel"`，迁至 `tools.web.search.mode`；若备源 `fallback.provider === "parallel"`，迁至 `tools.web.search.fallback.mode`；合法值 `"fast" \| "advanced"`。删除原 `parallelMode`。 |
| `tools.web.search.fallback` | `tools.web.search.fallback` | 保留对象 `{ provider, apiKey?, baseUrl?, mode? }` 或 `null`；清理对象内已删除的旧字段。 |
| `tools.web.search.maxResults`、`timeoutMs` | **删除** | 已收归代码常量。 |
| `tools.web.fetch.enableJinaFallback` | `tools.web.fetch.enableJinaFallback` | 布尔值（默认 `false`）。 |
| `tools.web.fetch.timeoutMs`、`maxChars`、`maxResponseBytes`、`maxImageBytes`、`preferJina` | **删除** | 已收归代码常量或退役。 |
| `tools.tasks.enabled` | `tools.tasks.enabled` | 布尔值（默认 `true`）。 |
| `tools.bashInterceptor`、`tools.subagentInline`、`tools.rtk`、顶层 `_notes` / `_examples` | **删除** | 已移除，不要迁入。 |

#### 3.4 `security.json` → `config.jsonc` 的 `security` 段

| 旧路径（`security.json`） | 新路径（`config.jsonc`） | 转换规则与说明 |
|---|---|---|
| `enabled` | `security.enabled` | 布尔值（默认 `true`）。**行为修复**：设为 `false` 现在会同时停用命令、路径与**网络**三个守卫（过去漏关网络守卫）。 |
| `commandGuard.enabled`、`additionalDenyPatterns`、`allowPatterns` | `security.commandGuard.*` | 原样搬运（注意 `additionalDenyPatterns` 须为合法正则字符串数组）。 |
| `commandGuard.blockObfuscation` | **删除** | 混淆命令拦截已改为随 `commandGuard.enabled` 恒开。 |
| `pathGuard.enabled`、`readAllow`、`readDeny`、`writeAllow`、`writeDeny` | `security.pathGuard.*` | 原样搬运。 |
| `pathGuard.resolveSymlinks` | **删除** | 符号链接穿透解析已改为恒开。 |
| `networkGuard.enabled`、`allowedHosts`、`allowedCidrs` | `security.networkGuard.*` | 原样搬运（默认 `enabled: false`）。**兼容性增强**：现已支持与显式代理 / Clash / Surge fake-IP 共存（经代理请求跳过本机 DNS，同时继续拦截非法协议、`localhost`、云元数据与字面私网 IP），可向曾因代理停用它的用户提示。 |
| `networkGuard.maxRedirects` | **删除** | 已固定为 `5`。 |
| `audit.logBlocked` | `security.audit.logBlocked` | 布尔值（默认 `true`）。 |
| `audit.logFile` | **删除** | 审计日志路径已固定为 `state/logs/security.jsonl`（10 MiB × 5 轮转，`0600`）。 |
| `projectAccess` | **删除** | 已退役。 |

---

### Step 4：迁移 Web API 密钥到 `state/webapi/keys.json`（按需）

仅当旧 `channel.json` 中存在非空的 `webapi.keys` 数组时执行本步：

1. 创建目录 `$HOME_DIR/state/webapi` 并收紧为 `0700`：
   ```bash
   mkdir -m 700 -p "$HOME_DIR/state/webapi"
   chmod 700 "$HOME_DIR/state/webapi"
   ```
2. 将原 `webapi.keys` 数组的每一项核验后写入 `$HOME_DIR/state/webapi/keys.json`（权限 **`0600`**），严格使用以下 JSON 结构：
   ```json
   {
     "version": 1,
     "keys": [
       {
         "name": "dev",
         "sha256": "<原64位小写十六进制哈希>",
         "desks": ["default"]
       }
     ]
   }
   ```
   - 逐条校验字段约束：
     - 仅允许 `name`、`sha256`、`desks` 三个键，不能有未知字段；
     - `name` 须匹配 `/^[a-z0-9][a-z0-9-]{0,31}$/`，不可重复，且不能为保留名 `"local"`；
     - `sha256` 须为 64 位小写十六进制字符串；
     - `desks` 须为至少包含 1 个合法工位名的字符串数组。
   - 迁移 `sha256` 后，**用户现有脚本里的明文 Bearer Token 无需更改，零感知无缝继续生效**。
3. 若旧 `channel.json` 中没有 `webapi.keys` 或为空数组，无需创建 `state/webapi/keys.json`。

---

### Step 5：核查关联配置与行为变化（只读检查 + 汇报）

写入新配置前/后，执行以下 4 项关联核查，并在最终报告中向用户说明：

1. **检查 `workspace/sub-agents/*.md` 中的内置角色（非常关键！）**
   - 新版将未显式声明 `tools:` 的**内置**子智能体默认工具集从 `read, bash` 收紧为无 shell 的 **`read, grep, glob`**。
   - 扫描 `$HOME_DIR/workspace/sub-agents/*.md`：
     - 找出所有未设置 `runtime: external`（即内置角色）且 frontmatter 中**未显式写 `tools:`** 的文件；
     - 如果存在这类文件，**告知用户**并询问是否依赖 `bash`（如需要，帮其显式加上 `tools: read, bash`）。
   - 同时告知用户：新版已开箱内置两个无 shell 只读角色 **`scout`** 与 **`web-scout`**（`web-scout` 随 `tools.web.enabled` 自动显隐）。若旧目录里有手动拷贝的 `pi-scout.md`，仍可兼容运行，用户可自行决定是否移除。
2. **检查 `auth.json` 与 `models.json` 凭据插值语法**
   - 两文件格式本身无需迁移（保持 `0600` 权限）。
   - 检查是否存在**未带 `$` 前缀的疑似环境变量名**（例如 `"apiKey": "OPENAI_API_KEY"` 而非 `"$OPENAI_API_KEY"`）；Pi SDK 1.10+ 会把裸名称当作字面密钥发送，发现时提醒用户修正。
   - 若涉及上游模型下架或默认模型变动，一并提醒查看 [SDK 与模型供应商升级说明](./sdk-upgrades.md)。
3. **检查代理与 Codex 提示**
   - 若用户使用 `PIPICLAW_PROXY` 且已登录 `openai-codex`，提醒：Codex 底层 WebSocket 仅识别 `HTTPS_PROXY` / `HTTP_PROXY`，如遇超时需额外导出 `HTTPS_PROXY`。
4. **检查旧安全审计日志**
   - 若存在 `$HOME_DIR/workspace/.pipiclaw/security.log`，告知用户新版审计日志已统一迁至 `$HOME_DIR/state/logs/security.jsonl`，旧文件不再写入，可自行归档或删除。

---

### Step 6：落盘、收紧权限、`pipiclaw doctor` 闭环验收与收尾

1. 将生成的 `config.jsonc` 写入 `$HOME_DIR/config.jsonc`（建议写临时文件再 `mv` 原子替换），并统一收紧权限：
   ```bash
   chmod 600 "$HOME_DIR/config.jsonc"
   [ -f "$HOME_DIR/auth.json" ] && chmod 600 "$HOME_DIR/auth.json"
   [ -f "$HOME_DIR/models.json" ] && chmod 600 "$HOME_DIR/models.json"
   [ -f "$HOME_DIR/state/webapi/keys.json" ] && chmod 600 "$HOME_DIR/state/webapi/keys.json"
   ```
2. 运行只读离线体检，**必须先验收通过再清理旧文件**：
   ```bash
   PIPICLAW_HOME="$HOME_DIR" pipiclaw doctor --json
   PIPICLAW_HOME="$HOME_DIR" pipiclaw doctor
   ```
   - 核对结果：
     - `ok` 必须为 `true`（退出码 `0`）；
     - `[配置与权限]` 分段中，`config.jsonc` 必须提示“语法与字段校验通过”，敏感文件权限为 `0600`；此时**唯一允许出现的配置警告**应是“存在未清理的旧版配置文件”（因为 4 个旧文件还在原位）；
     - `[模型与凭据]`、`[代理与联网]`、`[渠道与安全]`、`[委派角色]` 均无意外 `error` 或配置字段 `warn`。
   - 如果 `doctor` 报出任何字段拼写错误、类型错误或缺失必填项，修复 `config.jsonc` 并重跑 `pipiclaw doctor`，直到零阻塞错误。
3. **向用户确认收尾操作**（获得用户明确同意后再执行）：
   - **移走原位置的 4 个旧文件**（完整副本已在 Step 1 存入 `$BACKUP_DIR`，确认安全后删除原位置的 `channel.json`、`settings.json`、`tools.json`、`security.json`，以消除启动与体检时的旧文件残留警告）；
   - 再次运行 `PIPICLAW_HOME="$HOME_DIR" pipiclaw doctor`，确认配置段**零 error、零残留告警**；
   - 按用户原有的运行方式启动服务（如 `PIPICLAW_HOME="$HOME_DIR" pipiclaw start`，或用户指定的 `systemd`/`pm2` 命令）；
   - 运行 `PIPICLAW_HOME="$HOME_DIR" pipiclaw status`，确认服务正常运行，且 `$HOME_DIR/state/config.schema.json` 已自动同步生成。

---

## 目标 `config.jsonc` 参考骨架

下面展示了合法的全分段结构。实际迁移时**只保留与代码默认值不同或用户明确配置的段/键**，注释可按需保留：

```jsonc
{
  "$schema": "./state/config.schema.json",

  // 仅当用户显式配置过默认模型 / 思考档位 / 备模 / 子智能体模型时保留对应字段
  "model": {
    "default": "anthropic/claude-sonnet-4-6",
    "thinking": "medium",
    "fallback": null,
    "subagent": null
  },

  // 至少启用一个渠道；关闭的渠道段不校验内部字段
  "channels": {
    "dingtalk": {
      "enabled": false,
      "clientId": "$DINGTALK_CLIENT_ID",
      "clientSecret": "$DINGTALK_CLIENT_SECRET",
      "cardTemplateId": "",
      "cardTemplateKey": "content",
      "allowFrom": ["staffId123"],
      "allowFromGroup": [],
      "busyMessageDefault": "steer"
    },
    "webapi": {
      "enabled": true,
      "socket": true,
      "tcp": null,
      "tls": null
    }
  },

  // 仅当需要覆盖默认值时保留（注意：无外层 tools.tools 壳）
  "tools": {
    "web": {
      "enabled": true,
      "proxy": null,
      "search": {
        "provider": "duckduckgo",
        "fallback": null
      },
      "fetch": {
        "enableJinaFallback": false
      }
    },
    "tasks": {
      "enabled": true
    }
  },

  // 仅当用户修改过安全策略时保留
  "security": {
    "enabled": true,
    "commandGuard": {
      "enabled": true,
      "additionalDenyPatterns": [],
      "allowPatterns": []
    },
    "pathGuard": {
      "enabled": true,
      "readAllow": [],
      "readDeny": [],
      "writeAllow": [],
      "writeDeny": []
    },
    "networkGuard": {
      "enabled": false,
      "allowedHosts": [],
      "allowedCidrs": []
    },
    "audit": {
      "logBlocked": true
    }
  },

  "delegation": {
    "notices": "settled"
  },

  "memoryMaintenance": {
    "enabled": true
  },

  "logging": {
    "level": "info",
    "file": {
      "enabled": true
    }
  }
}
```

---

## 常见 `pipiclaw doctor` / 启动报错自愈对照

| 报错关键词 | 原因 | 修正方式 |
|---|---|---|
| `检测到 ... 存在旧版配置文件（...），但尚未创建统一配置文件` | `config.jsonc` 尚未生成，而旧 4 文件仍在目录中 | 完成 Step 3 写入 `config.jsonc` 后重试 |
| `存在未清理的旧版配置文件` | `config.jsonc` 已生效，但旧 4 文件仍留在 `$HOME_DIR/` | 备份确认无误并经用户同意后移除原位旧文件 |
| `webapi: keys 已迁至 state/webapi/keys.json` | 仍把 `keys` 写在了 `config.jsonc → channels.webapi` 中 | 删掉 `channels.webapi.keys`，按 Step 4 写入 `state/webapi/keys.json` |
| `unknown key ignored` / `未知配置项` | 残留了已退役键，或把 `tools.json` 外壳写成 `tools.tools`，或把 `dingtalk`/`webapi` 放到了顶层 | 对照 Step 3 映射表清理废弃键或修正层级 |
| `defaultProvider` / `defaultModel` / `defaultThinkingLevel` / `fallbackModel` / `subagentModel` / `tui` `moved to ...` | 旧 `settings.json` 顶层键直接拷入了 `config.jsonc` | 移入 `model.*` 对象或删除 `tui` |
| `tools.web.enable` / `tools.web.search.parallelMode` | 使用了旧拼写/旧路径 | 改为 `tools.web.enabled` / `tools.web.search.mode`（或 `fallback.mode`） |
| `busyMessageDefault 无效` | 旧值 `"followUp"` 未改为小写 | 改为 `"followup"` |
| `allowFrom 和 allowFromGroup 不能同时为空` | 启用了钉钉但两份白名单均空 | 暂停询问用户真实 `staffId` 或群 `conversationId`（勿擅自写 `["*"]`） |
| `权限过宽：...（当前 0644，建议 0600）` | 敏感配置文件权限不是 `0600` | 对对应文件执行 `chmod 600` |

---

## 迁移完成汇报模板（给 Agent 向用户输出）

迁移完成后，按以下脱敏结构向用户做简洁汇报（**严禁包含任何密钥原文**）：

1. **备份位置与回滚方法**：列出 `$BACKUP_DIR` 路径，并说明若需回退到旧版本只需停服、移走 `config.jsonc` 并从 `$BACKUP_DIR` 还原旧文件。
2. **迁移摘要**：
   - 生成的新文件：`config.jsonc`（`0600`），以及（如适用）`state/webapi/keys.json`（`0600`，迁移了 N 把密钥，现有明文 Token 继续有效）；
   - 已迁移的分段与核心生效项（脱敏展示，如模型引用、已启用的渠道、搜索供应商、安全守卫开关）；
   - 已自动改名/规范化的字段清单（如 `defaultThinkingLevel → model.thinking`、`followUp → followup`、`parallelMode → mode` 等）；
   - 已按新版规范丢弃的废弃键清单（如 `compaction`、`retry`、`tui`、`bashInterceptor`、`audit.logFile` 等）。
3. **需用户知晓的行为变更与核查结果**：
   - `tools.web.enabled` 最终取值与原因；
   - 代理继承变化（`PIPICLAW_PROXY` / `tools.web.proxy`）；
   - `workspace/sub-agents/*.md` 扫描结果（是否有未声明 `tools:` 的自定义内置角色）；
   - 旧 `workspace/.pipiclaw/security.log` 提醒（如存在）。
4. **验收与运行状态**：`pipiclaw doctor` 通过汇总结果、旧文件清理状态与服务当前状态。
