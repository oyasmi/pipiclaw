# 安全指南（Security Guide）

> **适合谁**：决定 Pipiclaw 实例允许访问哪些目录、执行哪些命令、暴露哪些网络端口，以及如何审查外部 Coding Agent 权限边界的使用者与管理员。
> **读完你会得到**：五层安全边界的清晰职责、默认拦截清单、`~/.pipiclaw/config.jsonc` 中 `security` 段实用配置模板，以及 Web API 与外部 CLI 的真实信任边界。

---

## 1. 五道安全防线总览

理解 Pipiclaw 安全模型最关键的一条原则是：**区分“内置工具层守卫”与“外部子进程宿主边界”**。

| 防线 | 约束对象 | 配置位置 | 能力与边界 |
|---|---|---|---|
| **命令守卫（Command Guard）** | 主智能体与内置子代理的 `bash` 工具 | `config.jsonc → security.commandGuard` | 默认放行 + 极简高危黑名单；有界 Shell 切分并拆包 `sudo`/`env`/`bash -c` 等外层封装，仅拦截毁灭性破坏、关机、账户篡改、反弹 Shell、混淆管道与特权容器逃逸 |
| **路径守卫（Path Guard）** | `read` / `write` / `edit` / `send_media` 工具 | `config.jsonc → security.pathGuard` | 解析真实路径与符号链接，放行工作目录并硬性拒绝密钥、浏览器凭据与系统敏感路径 |
| **网络守卫（Network Guard）** | `web_search` / `web_fetch` 出站请求与重定向 | `config.jsonc → security.networkGuard` | 拦截 `localhost`、云元数据（`169.254.169.254`）与私网 CIDR，防 SSRF |
| **Web 工作台与接口鉴权** | 浏览器工作台、HTTP/WS API 与入站触发器 | `config.jsonc → channels.web / webapi` + `state/webapi/keys.json` | 本机 Socket 凭 `0600` 权限、本机回环直连免密且防跨站；远程/反向代理强制 SHA-256 Bearer Key 或可即时吊销的 `HttpOnly` 签名 Cookie + CSRF 防护；触发器支持 HMAC-SHA256 验签；工作区只读 Git 与文件接口强制 `sanitizedGitEnv()`、`--no-optional-locks`、`realpath`、`.env` 屏蔽与 `guardPath`；Web 主聊天支持零进对话历史的私密内容录入（二次路径校验 + `O_CREAT\|O_EXCL\|O_WRONLY\|O_NOFOLLOW` `0600` 排他新建，绝不写入日志/JSONL/FTS5/记忆/SSE） |
| **外部智能体与 MCP 宿主边界** | `runtime: external` 角色（Claude / Codex / Cursor / Antigravity / Pi / 脚本）与外部 MCP 服务 | `workspace/sub-agents/*.md`、`config.jsonc → tools.mcp` | **不经过前四道工具守卫**；真实边界取决于目标 CLI 沙箱、MCP 启动命令、环境变量与系统运行账号 |

当内置守卫拦截操作时，模型会收到结构化拒绝原因以自行改用合规方案，而你的聊天进度卡会清晰显示一行中文提示（完整记录同时写入审计日志 `~/.pipiclaw/state/logs/security.jsonl`）：

```text
✕ 已拦截：写入允许范围以外的路径 `/etc/hosts`（如需放行，由部署者调整 config.jsonc 的 security 段）
✕ 已拦截：命令 `rm -rf /` 属于破坏性文件操作（如需放行，由部署者调整 config.jsonc 的 security 段）
```

---

## 2. 默认拦截与放行策略

安全策略位于 `${PIPICLAW_HOME:-~/.pipiclaw}/config.jsonc` 的 `security` 段（配置文件权限自动收紧为 `0600`）。

### 2.1 `bash` 默认放行与显式拦截范围

命令守卫采用**默认放行 + 极简高危黑名单**策略（与 `test/security-command-guard.test.ts` 保持一致）：

- **默认放行的日常开发与个人运维命令**：常规开发工具（`git`、`npm`、`python3`、`node`、`bash ./script.sh`）、常规目录清理（`rm -rf ./dist`、`rm -rf /tmp/...`、`find ./build -delete`）、Shell 控制流与脚本初始化（`while`/`for`/`case`、`eval "$(fnm env)"`、heredoc 纯数据）、常见个人运维与网络操作（`sudo apt update`、`sudo systemctl restart nginx`、`curl --upload-file`、`curl ... | sh`、`nc -l`、`socat`、`pkill`、`killall`、`systemctl --user`、`scp`）。
- **默认显式拦截的极简高危模式**（会递归拆包 `sudo`、`env`、`timeout`、`bash -c`、`find -exec`、`xargs`、`parallel`、子命令 `$()` 及链式语句，例如 `sudo rm -rf /` 仍被拦截）：
  - **毁灭性文件与磁盘操作**：`rm -rf /`、`rm -rf ~` / `$HOME`、`rm -rf .` / `..` / `*`、`find / -delete` / `find ~ -delete`、`mkfs`、`wipefs`、`shred`、`dd` 覆写块设备
  - **系统开关机与关键进程清杀**：`shutdown`、`reboot`、`halt`、`poweroff`、`init 0`、`kill -9 1` / `kill -KILL -1`
  - **账户与特权位篡改**：`su root`、`passwd`、`visudo`、`chmod +s`、`chown root`
  - **反弹 Shell 与编码管道执行**：`/dev/tcp/...` 重定向、`bash -i`、`base64 -d | bash`
  - **特权容器逃逸与非法命令**：`nsenter`、`docker run/exec --privileged`、含 NUL 字节命令
- **按需收紧与放行**：托管服务器或多服务环境可通过 `additionalDenyPatterns` 按需拦截 `sudo`、`systemctl restart`、`kubectl delete` 等操作；`allowPatterns` 按单条命令原子锚定，无法通过拼接 `; rm -rf /` 绕过拦截。

### 2.2 文件工具默认允许与硬性拒绝路径

- **默认允许访问**：`~/.pipiclaw/workspace/`、当前系统用户主目录下的普通工作文件、`/tmp`（及 `/var/tmp`、macOS `/private/tmp`）。内置 Playbook 目录额外允许读取。该例外不授予写权限，也不覆盖其他路径规则。若安装位置本来可写，可通过 `writeDeny` 限制文件工具写入。
  > 注意：同一系统账号下不同工位（`desk-<name>/`）属于应用层会话与记忆隔离，并非 OS 文件隔离；需强隔离请使用独立系统账号或容器。
- **默认硬性拒绝位置**：
  - Pipiclaw 控制平面与外部代理凭据：当前应用根目录（`~/.pipiclaw/` 或自定义 `PIPICLAW_HOME`）下的 `config.jsonc`、`auth.json`、`models.json`、旧版 4 个配置文件名与 `state/`（含 `state/webapi/keys.json`）均禁止模型读写（`workspace/` 保持可用）；同时拦截 `~/.claude/.credentials.json` 与 `~/.codex/auth.json`
  - 常见密钥与云凭据：`~/.ssh/`、`~/.gnupg/`、`~/.aws/`、`~/.azure/`、`~/.gcloud/`、`~/.kube/`、`~/.docker/`、`~/.netrc`、`~/.npmrc`、`~/.pypirc`
  - Shell 历史、系统钥匙串与浏览器资料：`~/.bash_history`、`~/.zsh_history`、`~/Library/Keychains/`、`~/.local/share/keyrings/`、Chrome / Firefox 配置目录
  - 系统敏感文件：`/etc/shadow`、`/etc/sudoers*`、`/var/run/secrets/`、`/proc/kcore`、`/proc/<pid>/mem`
  - 启发式私钥文件名拦截：`.pem` / `.key` / `.p12` / `.pfx` 扩展名及含 `id_rsa`、`id_ed25519`、`private`、`secret`、`credentials` 的文件名（启发式规则不扫描文件内容，自定义敏感目录请显式加入 `readDeny` / `writeDeny`）。

### 2.3 网络守卫的默认行为与适用场景

- **统一默认值**：`config.jsonc` 省略 `security` 段时，代码内置默认策略为 `"networkGuard": { "enabled": false }`，确保个人开发机访问本地服务或内网 SearXNG 开箱顺畅；
- **云主机与多服务环境建议显式开启**：将 `networkGuard.enabled` 设为 `true` 后，网页工具会自动拦截回环、云元数据（`169.254.169.254`）与私网 IP 解析（含每次 HTTP 重定向重检），并可通过 `allowedHosts` 或 `allowedCidrs` 精确放行可信内网服务。
- **与代理共存（兼容 fake-IP）**：当网页工具通过 `tools.web.proxy`、`PIPICLAW_PROXY` 或标准代理变量发起请求时，网络守卫会自动跳过本机 DNS 解析（避免 Clash/Surge fake-IP `198.18.0.0/15` 误拦公网域名），同时继续严格拦截非 `http(s)` 协议、`localhost` / `*.localhost`、云元数据主机名与所有字面私网 IP。

---

## 3. `config.jsonc` 安全段实用配置模板

你只需在 `~/.pipiclaw/config.jsonc` 的 `security` 段中填写需要覆盖的字段（完整字段表见 [配置字段参考](./configuration-reference.md#24-security安全守卫策略)）。

### 模板 A：个人开发机（保护私有财务/密钥目录，保持日常开发顺畅）

```jsonc
{
  "security": {
    "enabled": true,
    "commandGuard": {
      "enabled": true,
      "allowPatterns": ["sudo systemctl status"]
    },
    "pathGuard": {
      "enabled": true,
      "readDeny": ["~/secrets/", "~/finance/"],
      "writeDeny": ["~/secrets/", "~/finance/", "~/bin/"]
    },
    "networkGuard": {
      "enabled": false
    },
    "audit": {
      "logBlocked": true
    }
  }
}
```

### 模板 B：长期托管服务器（收紧运维破坏命令与系统目录，开启防 SSRF）

```jsonc
{
  "security": {
    "enabled": true,
    "commandGuard": {
      "enabled": true,
      "additionalDenyPatterns": [
        "\\bsystemctl\\s+restart\\b",
        "\\bkubectl\\s+delete\\b",
        "\\bterraform\\s+destroy\\b"
      ]
    },
    "pathGuard": {
      "enabled": true,
      "readDeny": ["~/secrets/", "~/ops-private/"],
      "writeDeny": [
        "~/secrets/",
        "~/ops-private/",
        "~/.config/systemd/",
        "~/.local/bin/",
        "/etc/",
        "/usr/"
      ]
    },
    "networkGuard": {
      "enabled": true,
      "allowedHosts": ["searx.internal.example"],
      "allowedCidrs": []
    },
    "audit": {
      "logBlocked": true
    }
  }
}
```

> 💡 `allowPatterns` 按单条命令原子从行首词边界前缀匹配（无法通过拼接 `; rm -rf /` 绕过），但仍请写具体前缀（如 `"sudo systemctl status"`），**切勿单独写 `"sudo"` 或 `"rm"`**。

---

## 4. Web 工作台、Web API 与入站触发器安全边界

首次初始化时，`config.jsonc` 默认启用**本机 Unix Socket 与回环地址 `127.0.0.1:8787`**（`channels.web.enabled: true`），仅限本机回环直连、不向局域网或公网暴露，且不自动生成远程密钥（若无需桌面工作台可将 `tcp` 设为 `null`、`web.enabled` 设为 `false`）：
- **本机 Unix Socket**（`state/webapi/api.sock`，文件权限 `0600`、父目录 `0700`）：仅运行 Pipiclaw 的同一系统用户可连接，无需 Bearer Key。
- **本机回环直连免密与跨站防护**：开启 `channels.webapi.tcp`（例如 `"127.0.0.1:8787"`）后，**仅当同时满足** TCP 对端为回环地址（`127.0.0.1` / `::1`）、`Host` 为回环地址、请求不含任何反向代理转发头（`X-Forwarded-For` / `Forwarded` / `X-Real-IP` 等）且非跨站浏览器请求（拒绝跨站 `Origin` 与 `Sec-Fetch-Site`）时，才跳过密钥以 `local` 身份放行；回环 `Host` 校验同时防御 DNS Rebinding。
- **远程访问、签名会话 Cookie 与即时吊销**：局域网/公网访问、经反向代理转发或跨源请求在读取请求体前强制校验 `Authorization: Bearer pk_...` 或 Web 工作台的同源 `HttpOnly; SameSite=Strict` 签名会话 Cookie（签名密钥存放于 `state/webapi/web-session.secret`，权限 `0600`；配置 `channels.webapi.tls` 时附加 `Secure`）。通过 Cookie 鉴权的写请求与 WebSocket 升级强制校验同源 `Origin` 与 `Sec-Fetch-Site` 防 CSRF。密钥明文永不落盘（`state/webapi/keys.json` 仅存 SHA-256 哈希），运行 `pipiclaw webapi key remove <名>` 后**所有已签发的浏览器会话在下一次请求立即返回 `401` 失效**。
- **工作区文件与媒体防同源 XSS**：Web 工作台的 `/v1/console/desks/:desk/raw/:scope/*` 与 `/v1/console/media/:mediaId` 端点强制执行工位权限检查、符号链接解析与 `pathGuard`（绝不暴露 `~/.ssh`、`config.jsonc`、`auth.json`、`state/` 等敏感路径），响应统一附带 `X-Content-Type-Options: nosniff` 与 `Content-Security-Policy: default-src 'none'; sandbox`，并将 `.html` / `.svg` 降级为纯文本输出。
- **入站 Webhook 触发器**：`POST /v1/triggers/{desk}/{name}` 单次载荷上限 256 KiB，TCP 请求按 `trigger.auth` 校验 Bearer Key（含工位授权）或基于原始字节与 `secretEnv` 的常量时间 HMAC-SHA256 签名（未设环境变量时默认拒绝），载荷始终以 `<trigger_payload untrusted="true">` 隔离标记传入。
- **密钥权限等同于助手工具权限**：持有有效 `pk_...` 密钥即可驱动该密钥 `desks` 白名单内的助手执行命令与读写文件。若将 `tcp` 改为局域网/公网地址，请务必配置 `tls` 证书或置于终止 HTTPS 的反向代理之后（详见 [Web 工作台与接口手册](./webapi.md)）。

---

## 5. 外部智能体的授权边界

将 `runtime: external` 的角色文件放入 `workspace/sub-agents/*.md`，等同于**授予主智能体随时按该 `command` 启动宿主机外部 CLI 的持续授权**（无二次弹窗确认）。管理员在放入或修改外部角色前应逐项审查：

1. **命令与沙箱参数**：`command` 启动的可执行文件是否带有目标 CLI 自身的权限限制（如只读审查角色使用 `codex exec --sandbox read-only` 或 `agent --mode ask`）。仅在提示词里写“不要改文件”不是强隔离。
2. **如实声明 `mutates`**：会改写文件的角色必须声明 `mutates: write`，以便运行时通过工作目录排他锁防止并发写冲突（注意 `mutates` 仅作并发锁与审计，不限制进程系统调用）。
3. **禁止滥用 `shell: true` 与多余环境变量**：结构化 harness 直接以 `argv` 启动进程并拒绝 `shell: true`；切勿在角色 `env` 中注入无关高权限密钥，也不要开启非必要的 `memory: index` 向第三方 CLI 外发工位记忆。
4. **保护 `workspace/sub-agents/` 目录**：内置 `write` / `edit` 工具硬性禁止修改 `workspace/sub-agents/`，防止模型自建高权限外部角色；建议将该目录纳入 Git 版本管理与变更审查。
5. **警惕目标仓库不可信提示词**：外部 CLI 会自行加载目标仓库内的 `CLAUDE.md`、`AGENTS.md`、`.cursor/rules` 等文件，其输出与自评应作为待核实数据对待。每次外部派发均遵循“先写审计日志、后启动子进程”。

### 外部 MCP 服务（`tools.mcp`）的授权边界

在 `config.jsonc` 的 `tools.mcp.servers` 中登记的外部 MCP 服务同样位于 Pipiclaw 内置文件/命令守卫之外：
- **`stdio` 服务**：以当前系统运行账号启动子进程，实际权限由 `command`、`args`、`env` 与宿主机账号决定；凭据请始终通过 `"$ENV_VAR"` 插值注入，切勿把明文 Token 写入 `config.jsonc`。
- **`http` 服务**：启用 `security.networkGuard` 时，Streamable HTTP 端点 URL 会受出站 SSRF 校验约束；同样禁止在 URL 中内嵌账密，请通过 `headers` 配合 `"$ENV_VAR"` 传递认证头。
- **返回值隔离**：所有 MCP 工具返回内容与落盘产物（`<deskDir>/inbox/mcp/`）均视为不可信外部数据，只安装和连接你信任的 MCP 服务。

---

## 6. 已知非内核沙箱边界

Pipiclaw 的内置守卫是**应用工具层硬护栏，而非操作系统内核级沙箱**：
- **进程级隔离**：在多租户或不可信代码分析场景下，请将整个 Pipiclaw 实例放入独立低权限 Linux 账号或 Docker 容器中运行。
- **Shell 内部程序行为**：`commandGuard` 解析并拦截危险 Shell 命令结构，但不追踪被调用的普通脚本（如 `python3 build.py`）内部自行发起的系统调用。
- **极端并发 TOCTOU**：文件工具直接通过 `node:fs` 操作经 `guardPath` 解析后的路径并拒绝覆写符号链接，但若宿主机存在恶意并发进程在检查与打开间隙替换父目录，仍需依赖 OS 账号/容器权限兜底。
