# 部署与运维指南（Deployment and Operations Guide）

> **适合谁**：准备在 Linux 服务器、Mac mini 或开发机上把 Pipiclaw 作为 7×24 小时常驻服务托管、升级、备份与排障的维护者。
> **读完你会得到**：上线前核对清单、`systemd` / `launchd` / `pm2` / `supervisor` 常驻配置模板、渠道与单实例锁规则、零成本排障命令与慢请求定位方法，以及一致性备份恢复流程。

> Pipiclaw 面向 Linux 与 macOS 等 POSIX 环境（工具执行层依赖 `bash` / `sh` 语义），不支持原生 Windows（Windows 用户请使用 WSL2）。首次安装验证请先完成 [快速上手指南](./quickstart.md)。

---

## 1. 上线前检查清单

| 检查项 | 建议标准 |
|---|---|
| **运行环境与账号** | Node.js `>= 24.16.0`（推荐最新 24.x 安全补丁版，macOS 需 `>= 13.5`）；生产服务器建议使用独立的低权限系统账号（如 `pipiclaw`），数据盘持久化保存 `~/.pipiclaw/` |
| **模型真实可用** | 已通过 `pipiclaw auth login` 或 `models.json` 配好模型，并在 Web 工作台或钉钉实测一轮普通问答成功（仅模型列表可见不代表密钥或代理链路畅通） |
| **渠道与访问边界** | 开启 Web 工作台时确认 `channels.webapi.tcp`（远程访问须配置 `tls` 或前置 HTTPS 反向代理，并用 `pipiclaw webapi key add web --all-desks` 签发密钥）；接入钉钉时已开启 Stream 模式，初期建议通过 `dingtalk.allowFrom` 限制测试人员 `staffId`（按群灰度可配置 `dingtalk.allowFromGroup` 并绑定独立工位） |
| **外部智能体与 MCP 环境** | 若启用了 `workspace/sub-agents/` 外部角色或 `tools.mcp` 服务，须切换到**服务运行账号**实测 `claude` / `codex` / `agent` / `agy` / `pi` 与 MCP 命令在 `PATH` 中且凭据/环境变量有效（可用 `pipiclaw doctor` 一键离线校验） |

---

## 2. 常驻进程托管方案

长期使用（尤其是挂载钉钉机器人、定时事件、后台任务与异步外部委派）应让 `pipiclaw` 常驻运行：
- **个人开发机 / WSL2 / 容器轻量后台**：直接使用内置命令 `pipiclaw start / stop / restart / status`（替代手工 `nohup` + `ps | grep` + `kill`）；
- **7×24 生产服务器 / Mac mini（需崩溃自动拉起与开机自启）**：使用 `systemd`（Linux）/ `launchd`（macOS）/ `pm2` / `supervisor` 托管前台命令 `pipiclaw`（或 `pipiclaw run`）。

### 方式零：内置后台管理命令（本机轻量首选）

```bash
pipiclaw start            # 后台启动（等待就绪确认，输出定向到 state/logs/daemon.log）
pipiclaw status           # 查看运行状态、PID、启动时间、渠道与日志路径
pipiclaw doctor           # 一站式只读体检（Node、config.jsonc、权限、模型凭据、代理、渠道、角色与锁）
pipiclaw restart          # 等待原进程优雅退出释放锁后重新启动
pipiclaw stop             # 发送 SIGTERM 优雅停止（超时未退可加 --force）
```

> 说明：
> - 标准输出与错误日志写入 `${PIPICLAW_HOME:-~/.pipiclaw}/state/logs/daemon.log`（在 `start` / `restart` 启动前检查，超过 10 MiB 时自动轮转为 `daemon.log.1`），不再在当前工作目录遗留 `nohup.out`。
> - `stop` / `restart` 会基于 `state/daemon.lock` 校验主机名、进程启动时间（防止 PID 复用误杀）以及运行模式（拒绝误杀正在交互的 `pipiclaw tui` 内嵌运行时）。
> - 内置命令不负责崩溃自动拉起与开机自启；若服务已交由 `systemd` / `launchd` / `pm2` 托管，请继续用对应管理器的重启/停止命令。

### 方式一：`systemd`（Linux 服务器首选）

创建 `/etc/systemd/system/pipiclaw.service`（请用 `command -v pipiclaw` 确认实际二进制路径；敏感 API Key 与 `PIPICLAW_PROXY` 放入权限 `0600` 的 `runtime.env`）：

```ini
[Unit]
Description=Pipiclaw Daemon
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=pipiclaw
Group=pipiclaw
WorkingDirectory=/home/pipiclaw
Environment=HOME=/home/pipiclaw
Environment=PIPICLAW_HOME=/home/pipiclaw/.pipiclaw
# systemd 不会加载交互式 ~/.bashrc / ~/.zshrc，请按需补全 Node（nvm/fnm/Homebrew）与外部 CLI（claude/codex/agy/npx）所在目录
Environment="PATH=/home/pipiclaw/.local/bin:/usr/local/bin:/usr/bin:/bin"
EnvironmentFile=-/home/pipiclaw/.config/pipiclaw/runtime.env
ExecStart=/usr/local/bin/pipiclaw run
Restart=always
RestartSec=5
StandardOutput=journal
StandardError=journal

[Install]
WantedBy=multi-user.target
```

> **关于 `PATH`**：`systemd` 默认仅提供最小系统 `PATH`。若通过 `nvm` / `fnm` / `volta` / Homebrew 安装了 Node，或启用了外部 Coding CLI（`claude`、`codex`、`agent`、`agy`、`pi`）与 `stdio` MCP（如 `npx`、`uvx`），务必将对应 `bin` 目录加入上述 `Environment="PATH=..."`（或写入 `runtime.env`），否则 `pipiclaw` 启动后可能找不到外部命令或触发 `ENOENT`。

启用并查看实时日志：

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now pipiclaw
sudo systemctl status pipiclaw
journalctl -u pipiclaw -f
```

### 方式二：`launchd`（macOS / Mac mini 首选）

在 macOS 上推荐使用用户级 LaunchAgent 托管前台命令 `pipiclaw run`。创建 `~/Library/LaunchAgents/com.pipiclaw.daemon.plist`（将 `<你的用户名>`、`/opt/homebrew/bin/pipiclaw` 与 `PATH` 替换为 `command -v pipiclaw` 和本机 Node/CLI 实际路径；Intel Mac 的 Homebrew 路径通常为 `/usr/local/bin`）：

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.pipiclaw.daemon</string>

  <key>ProgramArguments</key>
  <array>
    <string>/opt/homebrew/bin/pipiclaw</string>
    <string>run</string>
  </array>

  <key>WorkingDirectory</key>
  <string>/Users/&lt;你的用户名&gt;</string>

  <key>EnvironmentVariables</key>
  <dict>
    <key>HOME</key>
    <string>/Users/&lt;你的用户名&gt;</string>
    <key>PIPICLAW_HOME</key>
    <string>/Users/&lt;你的用户名&gt;/.pipiclaw</string>
    <!-- launchd 同样不加载 ~/.zshrc，务必包含 Node、Homebrew/nvm 与 claude/codex/agy/npx 所在目录 -->
    <key>PATH</key>
    <string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/Users/&lt;你的用户名&gt;/.local/bin</string>
    <!-- 如需代理访问海外模型与网页工具，取消注释并修改为实际代理地址：
    <key>PIPICLAW_PROXY</key>
    <string>http://127.0.0.1:7890</string>
    -->
  </dict>

  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>

  <key>StandardOutPath</key>
  <string>/Users/&lt;你的用户名&gt;/.pipiclaw/state/logs/launchd.out.log</string>
  <key>StandardErrorPath</key>
  <string>/Users/&lt;你的用户名&gt;/.pipiclaw/state/logs/launchd.err.log</string>
</dict>
</plist>
```

> **提示**：首次加载前先确保日志目录存在（`mkdir -p ~/.pipiclaw/state/logs`）；如需防止 Mac mini 无人值守时休眠，可在「系统设置 → 能源」关闭自动休眠或按需配置 `pmset`。

常用 `launchctl` 运维命令（现代 GUI 用户域语法，无需 `sudo`）：

```bash
# 加载并立即启动
launchctl bootstrap "gui/$(id -u)" ~/Library/LaunchAgents/com.pipiclaw.daemon.plist

# 修改配置或升级后强制重启（kickstart）
launchctl kickstart -k "gui/$(id -u)/com.pipiclaw.daemon"

# 查看服务状态与退出码
launchctl print "gui/$(id -u)/com.pipiclaw.daemon"

# 停止并卸载服务
launchctl bootout "gui/$(id -u)/com.pipiclaw.daemon"
```

### 方式三：`pm2`（跨平台快速托管）

```bash
pm2 start "$(command -v pipiclaw)" --name pipiclaw
pm2 save
pm2 logs pipiclaw
```

### 方式四：`supervisor`

```ini
[program:pipiclaw]
user=pipiclaw
command=/usr/local/bin/pipiclaw
directory=/home/pipiclaw
autostart=true
autorestart=true
startsecs=5
stopasgroup=true
killasgroup=true
stdout_logfile=/var/log/pipiclaw.stdout.log
stderr_logfile=/var/log/pipiclaw.stderr.log
```

---

## 3. 渠道组合与单实例锁（`daemon.lock`）

- **单实例互斥锁**：同一个 `PIPICLAW_HOME` 同一时刻只允许运行**一个** daemon 进程（由 `state/daemon.lock` 保证）。重复启动第二个 `pipiclaw` 会明确提示持锁进程的 `pid` 并拒绝启动；进程异常崩溃遗留的陈旧锁会在下次同机启动时自动检测并回收。`pipiclaw tui` 检测到已有 daemon 在线时会自动复用其本机 Socket，不会冲突。
- **按需组合 `config.jsonc` 中 `channels` 段的渠道**（`dingtalk` 与 `webapi` 至少开启一个；开启 `web` 需同时开启 `webapi` 并配置 `tcp`）：
  - **Web 工作台 + 钉钉双主渠道（推荐）**：同时启用 `channels.web`（配合 `channels.webapi.tcp`，如 `"127.0.0.1:8787"`）与 `channels.dingtalk`（在 `allowFrom` 配置白名单 `staffId`），桌面与手机端同源共享全部工位记忆与后台任务；
  - **纯 Web 工作台（默认初始模板，无需钉钉）**：`channels.web.enabled: true`、`channels.webapi.tcp: "127.0.0.1:8787"`、`channels.dingtalk.enabled: false`，本机直连 `http://127.0.0.1:8787/` 免密钥即可使用完整桌面工作台；
  - **只用钉钉**：将 `channels.webapi.enabled` 与 `channels.web.enabled` 设为 `false`，完全不监听任何本地端口或 Socket；
  - **局域网 / 远程访问与跨机器集成**：配置 `channels.webapi.tcp`（非回环地址须配 `tls` 或前置 HTTPS 反向代理）并用 `pipiclaw webapi key add web --all-desks`（或 `--desk <工位>`）签发密钥到 `state/webapi/keys.json`（**新增或吊销密钥在线热生效，无需重启 daemon，且已签发浏览器会话在下一次请求立即失效**）。
- 某渠道暂时关闭时，绑定在该渠道上的定时事件与后台任务汇报会自动挂起暂存，重新开启渠道后自动恢复。

---

## 4. 日志、慢阶段定位与运维排障

### 4.1 零成本运行时自检（Web 工作台与斜杠命令）

遇到异常时，可直接在 **Web 工作台** 的对应视图（任务、委派与作业、记忆与日记、事件与触发器、Skills & MCP）可视化排障，或发送以下**不调用大模型、忙碌时也立即可用**的斜杠命令缩小范围：

| 排查目标 | 命令 |
|---|---|
| 查看当前模型、备用模型状态、后台任务计数与运行中活动 | `/status` |
| 查看本工位/本频道/全局 Token 与已知费用汇总 | `/usage [7d\|month]` |
| 诊断任务卡顿、状态、执行记录或文件异常 | `/tasks show <id>`、`/tasks log <id>`、`/tasks doctor` |
| 查看在途/失败委派的实际 `argv`、PID 与 `stderr` | `/subagents`、`/subagents show <runId>`、`/subagents output <runId>` |
| 查看定时事件与入站触发器定义及最近触发/跳过原因 | `/events list`、`/events history [name]` |
| 查看外部 MCP 服务实时连接状态、工具数与缺失环境变量（零网络） | `/mcp`、`/mcp show <名称>` |
| 查看记忆条目与后台整理状态（仅空闲时可用） | `/memory status`（记忆机制详见 [记忆管理](./memory.md)） |

### 4.2 结构化运行日志与慢请求定位

- **运行日志**：`${PIPICLAW_HOME:-~/.pipiclaw}/state/logs/runtime.jsonl`（按大小自动轮转），每行均带结构化 `event` 字段，可用 `jq` 精确过滤：
  ```bash
  jq 'select(.event == "subagent.settle.failed" or .level == "error")' ~/.pipiclaw/state/logs/runtime.jsonl
  ```
- **月度成本账本**：`${PIPICLAW_HOME:-~/.pipiclaw}/state/usage/usage-YYYY-MM.jsonl`。
- **定位一轮响应慢在哪里**：临时设置环境变量 `PIPICLAW_LOG_LEVEL=debug` 重启复现后，按同一 `request` / `toolCallId` 观察三段耗时（排查完毕请恢复默认 `info` 级别）：
  - `agent.provider.started` → `agent.provider.output`：等待大模型首字响应的网络与推理耗时；
  - `agent.tool.preparing` → `agent.tool.execute_started`：工具参数准备与同批次调度等待；
  - `agent.tool.execute_started` → `agent.tool.execute_finished`：工具真实执行耗时（含 `elapsedMs`）。
- **检查最终组装 Prompt**：设置 `PIPICLAW_DEBUG=1` 后，运行时会在对应频道会话区（`workspace/desk-<name>/conversations/<kind>-<n>/`）写出最近一轮的 `last_prompt.json`。

---

## 5. 版本升级、一致性备份与恢复

### 标准升级步骤

1. 阅读 [中文更新日志](../CHANGELOG.zh-CN.md) 与 [SDK 升级说明](./migrations/sdk-upgrades.md)；
2. 用 `/subagents list running` 确认无关键在途外部委派（或等待其完成），停止 daemon 并备份整个 `~/.pipiclaw/`；
3. 升级包并重启服务：
   ```bash
   npm install -g @oyasmi/pipiclaw@latest
   pipiclaw restart                  # 内置后台模式；或 sudo systemctl restart pipiclaw / pm2 restart pipiclaw
   ```
4. 发送 `/status`、`/model` 及一条普通消息做冒烟验证。

### 一致性备份清单

备份整个应用根目录 `${PIPICLAW_HOME:-~/.pipiclaw}/` 即可完整保留实例状态，核心内容包括：
- **3 个根级配置文件**：`config.jsonc`、`auth.json`、`models.json`
- **`workspace/`（最核心资产）**：全局 `SOUL.md` / `AGENTS.md` / `MEMORY.md`、`skills/`、`sub-agents/`、`desk-bindings.json`，以及所有 `desk-<name>/` 工位的记忆、工作日记、任务、事件与会话历史（若使用了宿主账号共享的 `~/.agents/skills/`，需另行备份）
- **`state/`（运行恢复状态）**：`auth/identity.json`、`webapi/`（含 `keys.json`、`web-session.secret`、`read-state.json`、`media/` 与会话记录，不含 `api.sock`）、`dispatch/`、`events/`（含 `trigger-dedupe/`）、`subagent-runs/`、`jobs/`、`memory/`、`dingtalk/`、`usage/`（`search-index/` 与 `config.schema.json` 为派生缓存，删除后自动重建）

> **跨机器迁移注意**：外部 Coding Agent 是独立 detached 进程，其持久化的 `pid` 仅对原宿主机有效。**迁移到新服务器前，必须先等待所有在途外部委派结算完成或用 `/subagents cancel all` 终止**，停机后再打包复制 `~/.pipiclaw/`。

---

## 6. 常见运维故障速查

| 现象 | 排查顺序 |
|---|---|
| **进程启动后立即退出（Exit 1）** | 1. 先跑 `pipiclaw doctor` 一键定位（如旧版 4 文件尚未合并到 `config.jsonc`、开启 `channels.dingtalk.enabled: true` 仍留 `your-*` 占位符或白名单为空）；<br>2. 检查是否有另一个 `pipiclaw` 进程正持有 `state/daemon.lock`，或显式配置的 `channels.webapi.tcp` 端口被占用；<br>3. 检查 `config.jsonc` 语法或 `desk-bindings.json` 是否损坏。 |
| **Web 工作台打不开或远程登录报 401/403** | 1. 运行 `pipiclaw doctor` 确认 `channels.web.enabled: true`、`channels.webapi.enabled: true` 且已配置 `channels.webapi.tcp`；若从源码目录运行，确认已执行 `npm --prefix web install && npm run build:web` 生成 `dist/web-ui/`；<br>2. 经反向代理（携带 `X-Forwarded-For` 等转发头）或从非本机访问时，自动跳过回环免密并要求登录密钥，请先执行 `pipiclaw webapi key add web --all-desks`；<br>3. 若远程非回环地址未配 TLS，确保置于 HTTPS 反向代理之后，避免明文传输密钥。 |
| **钉钉发消息无响应或无法流式更新** | 1. 检查 `dingtalk.allowFrom`（单聊与个人群聊）及 `dingtalk.allowFromGroup`（按群放行）是否拦截了当前消息（可在 `dingtalk.message.unauthorized` 日志查看 `senderId` / `conversationId`）；<br>2. 检查钉钉后台是否开启了 **Stream 模式**、群聊是否 **@机器人**；<br>3. 若日志频繁出现 `reconnect` / `forced termination`，优先排查宿主机出站网络或代理闪断；<br>4. 发送 `/model` 与普通消息确认模型凭据有效。 |
| **定时事件或入站触发器未生效** | 1. 执行 `/events list` 与 `/events history <name>` 查看是否有 `channel_not_bound`（目标频道未绑定本工位）、`pre_action_blocked`（门控脚本返回非 0）、`deduped`/`cooldown` 或 `invalid`；<br>2. 确认宿主机系统时区与预期一致（Cron 按主机本地时区解析）；入站 `hmac-sha256` 触发器请检查 `secretEnv` 环境变量是否已导出到 daemon 进程；<br>3. 若是任务模板事件，用 `/tasks` 检查是否因上一轮实例未结束而被防重入跳过。 |
| **外部 MCP 服务状态异常或缺少工具** | 1. 执行 `/mcp` 或打开 Web 工作台 **「Skills & MCP」** 视图查看具体报错与缺失的 `$ENV_VAR` 提示，也可运行 `pipiclaw doctor` 离线检查命令是否在服务账号 `PATH` 中；<br>2. 修正配置或环境变量后发送 `/reload`（或在工作台点热重载）即可增量重连，无需重启整个服务。 |
| **后台任务停滞不推进** | 1. 执行 `/tasks show <id>`：确认是否处于 `等你回复`（无超时，需 `/tasks msg <id> ...` 回答）、`已暂停`（超预算或触发守护，用 `/tasks resume <id> +steps 10` 恢复），或汇报是否因频道换绑而暂存（切回工位或 `/tasks adopt <id>` 即可接收；渠道关闭时冻结）；<br>2. 检查是否达到并发槽上限（单工位 3 / 全局 5）正在排队，或未运行常驻 daemon。 |
| **外部子代理不可用或一直卡住** | 1. 执行 `/subagents roles <name>` 检查是否提示二进制不在服务账号 `PATH` 中或 Frontmatter 字段写错；<br>2. 执行 `/subagents show <runId>` 查看实际 `argv` 与 `stderr` 尾部（排查目标 CLI 登录过期、模型名错误或缺少 `--force` 等权限参数）；不再需要时用 `/subagents cancel <runId>` 终止。 |

---

## 相关阅读

- [配置速查](./configuration.md) · [配置字段参考](./configuration-reference.md)
- [安全指南](./security.md)
- [并发与容量参考](./scaling-and-concurrency.md)
- [升级与兼容说明](./migrations/README.md)
