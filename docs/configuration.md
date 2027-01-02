# 配置指南与速查（Configuration Guide）

> **适合谁**：已经安装 Pipiclaw，想按轻重缓急理清**“先配什么、后配什么、改哪个文件、改完怎么生效”**的使用者与维护者。
> **怎么用**：本页按**实操优先级**组织（必配模型与渠道 → 高频网络与联网 → 按需治理与定制 → 生效与排障）。逐字段完整类型、默认值与校验细则请查 [配置字段参考](./configuration-reference.md)。

---

## 从工作台修改设置

开启[工作台](./quickstart.md)后，点侧栏底部的「设置」，或按 `Ctrl/Cmd + ,`。主题只保存在当前浏览器。其余设置作用于整个实例，使用本机身份或[全工位密钥](./webapi.md)才能修改。浏览、保存和验证均不发送模型推理请求。

| 页面 | 可以做什么 | 何时生效 |
|---|---|---|
| 模型 | 选择默认模型、思考档位、备用模型和子智能体模型。清空默认值可恢复自动选择 | 默认值用于新会话，备用与子智能体选择用于后续回退和委派 |
| 模型供应商 | 添加或替换官方 API Key，配置自定义网关、模型能力、请求头和认证方式。订阅登录用 `pipiclaw auth login` | 保存后刷新目录，再选默认模型。已有会话需要新资源时重载 |
| 联网搜索 | 设置主备搜索源、网页读取回退和代理。「自动」会按配置及环境选择，备用源选「关闭」会明确禁用回退 | 新会话或重载工具后 |
| MCP 服务器 | 添加、编辑、停用或移除 HTTP 和 stdio 服务。参数一行一个，密钥建议通过环境变量引用 | 保存后只更新有变化的连接。检查连接仅列出工具，可能使用缓存。会话工具列表变更需重载 |
| 钉钉 | 填入应用凭据和使用名单，可选过程卡片。验证只申请令牌 | 保存后执行 `pipiclaw restart`。重启前原渠道和名单仍然有效 |
| 通用 | 主题、自动命名（`autoTitle`）、委派通知、空闲记忆整理、后台任务、日志和实例状态 | `autoTitle` 与 `logging.level` **免重启即时生效**；通知和调度从下一次起使用新配置；任务工具需重载；文件日志开关需重启 |

每页单独保存，供应商和 MCP 每次保存一项。已存密钥不回填，留空保留原值。带认证信息或查询参数的地址只展示脱敏结果，更换时请填写完整地址。若其他页面或 CLI 已经修改同一文件，保存会中止，先记下草稿再点「重新读取」。遇到重载失败，只需重试重载。安全规则、监听地址、TLS 和访问密钥由文件或 CLI 管理。

## 一眼看懂配置全貌

Pipiclaw 默认将全部配置、工作区与状态存放在 `~/.pipiclaw/`（可用环境变量 `PIPICLAW_HOME` 覆盖，**不**读取项目目录内的 `.pipiclaw/` 或 `.pi/settings.json` 覆盖）。整个配置体系收敛为清晰的 **3 个根级文件 + 工作区定制层 + 进程环境变量**：

1. **3 个根级配置文件（`~/.pipiclaw/`，均自动收紧为 `0600`）**：
   - **`config.jsonc`**（人类维护）：统一承载模型偏好、渠道开关、工具开关、安全守卫与日志，原生支持 `//`、`/* */` 注释与尾随逗号，并通过离线 `"$schema": "./state/config.schema.json"` 在 VS Code / Cursor 等编辑器内开箱提供中文悬停提示、自动补全与拼写标红。
   - **`auth.json`**（CLI / 运行时维护）：OAuth 订阅令牌与 API Key 凭据（通常由 `pipiclaw auth login` 管理）。
   - **`models.json`**（按需编辑，支持 JSONC）：仅在接入中转网关、本地 Ollama/vLLM 或覆写内置供应商 `baseUrl`/`headers` 时才需修改。
   - *(Web API 的 Bearer 密钥哈希独立存放在 `state/webapi/keys.json`，由 `pipiclaw webapi key` 管理并在线热重载，绝不改写你的 `config.jsonc` 注释。)*
2. **工作区定制层（`workspace/`）**：用 Markdown 与目录管理助手人格（`SOUL.md`）、通用规矩（`AGENTS.md`）、跨工位背景（`MEMORY.md`）、可复用技能（`skills/`）与委派角色（`sub-agents/`）。
3. **进程环境变量**：覆盖根目录（`PIPICLAW_HOME`）、统一网络代理（`PIPICLAW_PROXY`）、日志级别（`PIPICLAW_LOG_*`），或直接提供内置模型/搜索供应商 API Key。

### 你想做什么 → 改哪里 → 怎么生效

| 优先级 | 目标 | 改哪里 / 用什么命令 | 最少改动 | 生效方式 |
|---|---|---|---|---|
| **必配** | 登录订阅或官方 API Key（内置 40+ 供应商） | `pipiclaw auth login`（无头加 `--device-code`） | 交互式登录并引导设默认/备用模型（保注释写 `config.jsonc`） | 新会话自动生效；已有会话发 `/reload` |
| **必配** | 用环境变量免编辑启用内置模型 | 进程环境变量 | 如 `export ANTHROPIC_API_KEY=sk-...` / `DEEPSEEK_API_KEY=...` | 重启服务 |
| **按需** | 接入中转网关 / 本地 Ollama / 覆写内置地址 | `models.json` + `config.jsonc` | 在 `models.json` 配 provider，用 `/model <id> --default` 或改 `model.default` | 发 `/reload`（新会话生效）或 `/model` 切换 |
| **开箱默认** | 内置 Web 工作台（桌面主力渠道） | `config.jsonc → channels.web` + `channels.webapi.tcp` | 新初始化默认已设 `webapi.tcp: "127.0.0.1:8787"`、`web.enabled: true`（`autoTitle` 默认 `true`；本机直连免密钥，远程按[所需权限](./webapi.md)签发密钥） | `tcp`/`web.enabled` 需重启；**`autoTitle` 与密钥在线即时生效** |
| **必配** | 接入钉钉机器人（移动主力渠道） | `config.jsonc → channels.dingtalk` | `enabled: true`，填 `clientId`、`clientSecret`、`allowFrom` | 重启服务 |
| **按需** | 开放 Web API 远程端口与密钥（SDK 与脚本集成） | `config.jsonc → channels.webapi` + CLI | 设 `channels.webapi.tcp`，用 `pipiclaw webapi key add <名称>` 签发密钥（写入 `state/webapi/keys.json`） | `tcp`/`tls` 需重启；**密钥在线热生效** |
| **高频** | 让大模型与网页工具走代理（不干扰钉钉直连） | 环境变量 `PIPICLAW_PROXY` | `export PIPICLAW_PROXY=http://127.0.0.1:7890` | 重启服务 |
| **按需** | 调整联网搜索源或关闭联网工具 | `config.jsonc → tools.web`（默认已开启） | 导出 `PARALLEL_API_KEY`/`EXA_API_KEY`/`TAVILY_API_KEY`/`JINA_API_KEY` 自动升级，或改 `tools.web` | 发 `/reload`（环境变量需重启） |
| **按需** | 挂载外部 MCP 工具服务（Playwright / GitHub / 数据库等） | `config.jsonc → tools.mcp`（默认空，零开销） | 在 `tools.mcp.servers` 添加 `stdio` 或 `http` 服务（密钥用 `$ENV_VAR`） | 发 `/reload`（增量重连） |
| **进阶** | 配置备用模型自动回退 / 内置子智能体模型 | `config.jsonc → model` 或登录第 2 个供应商 | 设置 `model.fallback` / `model.subagent`（`provider/model`） | 发 `/reload` |
| **进阶** | 收紧或放宽文件、命令、SSRF 网络守卫 | `config.jsonc → security` | 调整 `security.pathGuard` / `commandGuard` / `networkGuard` | 会话工具发 `/reload`；全局重启最稳妥 |
| **定制** | 调整助手语气、通用规范、技能或外部 CLI 角色 | `workspace/SOUL.md`、`AGENTS.md`、`skills/`、`pipiclaw subagents init` | 编辑 Markdown 或按需启用外部 CLI 模板（默认自带 `scout`/`web-scout`） | `sub-agents/` 实时发现；其余发 `/reload` 或 `/new` |
| **体检** | 一站式只读检查配置、模型、代理、渠道与权限 | `pipiclaw doctor`（支持 `--json`） | 只读零副作用，秒出绿/黄/红诊断报告 | 即时输出 |

> [!IMPORTANT]
> **四条关键设计规则（先看一眼少踩 90% 的坑）**：
> 1. **`config.jsonc` 只放产品意图与你的覆盖项**：除 `channels` 外其余分段全部可省略，默认值归代码所有（升级即生效）；`pipiclaw auth login`、`/model --default`、`/thinking --default` 会原位更新 `model.*` 并**完整保留你的 JSONC 注释**。未知字段、非法值与语法错误会在 `pipiclaw doctor`、`pipiclaw start` 与 `/reload` 中直接告警。
> 2. **在配置文件中引用环境变量必须带 `$` 前缀**：`auth.json`、`models.json` 与 `config.jsonc`（钉钉凭据、搜索 `apiKey`）均支持 `"$ENV_VAR"` 或 `"${ENV_VAR}"`（例如 `"$MY_GATEWAY_API_KEY"`）；裸写 `"MY_GATEWAY_API_KEY"` 会被当作字面量发送。
> 3. **同一供应商凭据解析优先级**：`auth.json` > `models.json` 中该 provider 的 `apiKey` > 供应商内置环境变量。
> 4. **开箱默认安全最小化**：首次初始化默认仅开启本机 Unix Socket 与回环地址 `127.0.0.1:8787`（本机免密钥 Web 工作台），不监听非回环地址、不生成远程密钥、默认关闭钉钉；绝不读取仓库目录下的项目级配置覆盖。

---

## 1. 第一步（必配）：配置模型与凭据

### 路径 A：内置供应商（首选，零手写 JSON）

Pipiclaw 内置 40+ 常见模型供应商，覆盖 **Anthropic、OpenAI、OpenAI Codex、Google Gemini、GitHub Copilot、OpenRouter、DeepSeek、Kimi For Coding、Moonshot、MiniMax、Qwen Token Plan、Z.AI、xAI、Mistral、Groq** 等（完整实时列表以 `pipiclaw auth status` 为准）。**只要目标服务在内置列表里，优先用 CLI 登录或环境变量，无需手写 `models.json`。**

```bash
pipiclaw auth status                 # 查看全部内置供应商状态、凭据来源与 models.json 报错
pipiclaw auth login                  # 交互式选择 OAuth 订阅或 API Key，登录后直接引导设默认/备用模型
pipiclaw auth login --device-code    # SSH 无头服务器：打印授权链接与设备码，免本机浏览器回调
pipiclaw auth login deepseek         # 也可直接指定供应商 ID（可加 --oauth / --api-key / --no-browser）
pipiclaw auth logout openai-codex    # 移除已保存凭据
```

若偏好用进程环境变量管理 API Key（常用于 `systemd` / Docker），直接导出对应变量即可，例如：
- `ANTHROPIC_API_KEY`、`OPENAI_API_KEY`、`GEMINI_API_KEY`、`OPENROUTER_API_KEY`
- `DEEPSEEK_API_KEY`、`KIMI_API_KEY`、`MOONSHOT_API_KEY`、`MINIMAX_CN_API_KEY`、`ZAI_CODING_CN_API_KEY`、`QWEN_TOKEN_PLAN_CN_API_KEY`

### 路径 B：自定义中转网关 / 本地 Ollama / 覆写内置地址（`models.json`）

以下三种情况才需要编辑 `~/.pipiclaw/models.json`（支持 `//`、`/* */` JSONC 注释）：
1. 接入第三方 OpenAI / Anthropic 兼容中转网关（OneAPI、NewAPI、LiteLLM、企业内部网关等）；
2. 接入本地推理服务（Ollama、vLLM、LM Studio）；
3. 覆写内置供应商的 `baseUrl`、`headers` 或 `compat` 参数。

```jsonc
{
  "providers": {
    "my-gateway": {
      "baseUrl": "https://gateway.example.com/v1",
      "api": "openai-completions",
      "apiKey": "$MY_GATEWAY_API_KEY",
      "models": [
        { "id": "my-chat-model", "input": ["text", "image"] },
        { "id": "my-reasoner", "reasoning": true }
      ]
    },
    "ollama": {
      "baseUrl": "http://127.0.0.1:11434/v1",
      "api": "openai-completions",
      "apiKey": "ollama",
      "models": [{ "id": "qwen2.5-coder:32b" }]
    }
  }
}
```

- **`apiKey` 与 `headers` 值的三种写法**：`"$ENV_VAR"` / `"${ENV_VAR}"` 环境变量插值（必须带 `$`）、`"!command"` Shell 命令输出（进程期缓存），或字面量字符串。
- **支持看图**：自定义模型如需识别入站图片，请显式声明 `"input": ["text", "image"]`（默认仅 `["text"]`）。更多字段见 [配置字段参考](./configuration-reference.md#4-modelsjson自定义模型与网关定义)。

### 路径 C：指定默认模型、思考档位与故障回退（`config.jsonc → model`）

若未配置 `model.default`，Pipiclaw 会从当前可用模型中自动挑选 `rank` 最低的主力模型（全部未配置凭据时 `/status` 与 `/model` 会如实提示「未配置」）。你可以直接编辑 `~/.pipiclaw/config.jsonc` 的 `model` 段，或在聊天中用 `/model <provider/model> --default`、`/thinking <档位> --default` 保注释原位落盘：

```jsonc
{
  "$schema": "./state/config.schema.json",
  "model": {
    "default": "my-gateway/my-chat-model",
    "thinking": "medium",
    "fallback": "anthropic/claude-sonnet-4-6",
    "subagent": null
  }
}
```

- **`model.default`**：格式 `"provider/model"`，控制**新会话**的初始模型；已在运行中的会话发 `/model <provider/model>` 临时切换，或加 `--default` 同步写入 `config.jsonc`。
- **`model.thinking`**：默认 `"medium"`，可选 `off` \| `minimal` \| `low` \| `medium` \| `high` \| `xhigh` \| `max`（超出模型支持范围自动夹取；`/thinking <档位> --default` 同步保存）。
- **`model.fallback`**（推荐）：填 `"provider/model"`。主模型回合经重试仍失败（不含用户 `/stop` 与上下文超限）时自动切备重跑并冷却主模型 5 分钟；内置子智能体同样生效。当已配好默认模型后再通过 `pipiclaw auth login` 登录第二个不同供应商且尚未设置 `model.fallback` 时，命令行会主动引导一键设为备用模型。
- **`model.subagent`**（可选）：为未显式声明 `model` 的**内置**子智能体统一指定模型；留空或 `null` 时继承主会话模型。

---

## 2. 第二步（必配入口）：渠道与访问边界（`config.jsonc → channels`）

首次初始化生成的 `~/.pipiclaw/config.jsonc` 默认已开启本机 Unix Socket 与本机回环 Web 工作台（`127.0.0.1:8787`，`autoTitle` 默认 `true`），钉钉默认关闭；交互式终端首次运行 `pipiclaw start` 会自动引导模型配置并直接打印 `http://127.0.0.1:8787/` 访问地址：

```jsonc
{
  "$schema": "./state/config.schema.json",
  "channels": {
    "dingtalk": {
      "enabled": false,
      "clientId": "your-dingtalk-client-id",
      "clientSecret": "your-dingtalk-client-secret",
      "cardTemplateId": "",
      "allowFrom": ["your-dingtalk-staff-id"]
    },
    "webapi": {
      "enabled": true,
      "socket": true,
      "tcp": "127.0.0.1:8787"
    },
    "web": {
      "enabled": true
    }
  }
}
```

### 常见部署组合怎么选

| 使用方式 | `channels.web.enabled` | `channels.dingtalk.enabled` | `channels.webapi.enabled` | `tcp` |
|---|---|---|---|---|
| **Web 工作台桌面 + 钉钉移动双主渠道**（推荐） | `true` | `true` | `true` | `"127.0.0.1:8787"` |
| **纯 Web 工作台（默认初始模板，无需钉钉，本机直连免密钥）** | `true` | `false` | `true` | `"127.0.0.1:8787"` |
| **只用钉钉，不监听本机端口或 Socket** | `false` | `true` | `false` | — |
| **仅本地 Socket（关闭桌面工作台，面向本机脚本/命令行）** | `false` | `false` | `true` | `null` |

> `dingtalk` 与 `webapi` 至少开启一个；开启 `web` 时必须同时开启 `webapi` 并配置 `tcp` 监听地址。`enabled: false` 的段既不校验内部字段，也不加载代码或监听端口。

### 2.1 配置内置 Web 工作台（`channels.web`）

Web 工作台（`channels.web`）复用 `channels.webapi` 的 TCP/TLS 监听与密钥体系，零外部 CDN 静态托管，支持与钉钉并存或脱离钉钉独立使用：

1. 新初始化模板已默认写入 `"channels": { "webapi": { "enabled": true, "socket": true, "tcp": "127.0.0.1:8787" }, "web": { "enabled": true } }`，执行 `pipiclaw start`（交互式终端首次运行会自动引导模型配置并输出 `http://127.0.0.1:8787/`）即可直接启动；
2. **本机直连免密钥**：在本机浏览器直接打开 `http://127.0.0.1:8787/`（或 `localhost:8787` / `[::1]:8787`）即可直接进入工作台（全工位可用，无需创建密钥）；
3. **局域网 / 远程 / 反向代理访问**：将 `tcp` 设为对应地址并配置 `channels.webapi.tls`（或前置 HTTPS 反向代理），运行 `pipiclaw webapi key add web --all-desks`（仅授权特定工位可用 `--desk default --desk lab`）签发登录密钥（写入 `state/webapi/keys.json`，**在线热生效无需重启**），在登录页解锁即可换取同源 `HttpOnly` 签名 Cookie。
4. 若从源码仓库运行，请先执行 `npm --prefix web install && npm run build:web` 生成 `dist/web-ui/`；运行 `pipiclaw doctor` 可一键校验配置与构建产物。可选字段 `channels.web.autoTitle`（默认 `true`，修改后**免重启即时生效**）在首轮对话正常完成时异步调用无缓存轻量模型生成简短标题。详见 [Web 工作台与接口手册](./webapi.md)。

### 2.2 开启钉钉渠道

将 `channels.dingtalk.enabled` 设为 `true` 并填写真实凭据（支持 `//` 注释备注每位成员的 `staffId`）：

1. **必填项**：`clientId`、`clientSecret`（钉钉开放平台企业内部应用凭证，须开启机器人 **Stream 模式**并发布版本；支持 `"$ENV_VAR"` 插值，保留 `your-*` 占位值会拒绝启动）。
2. **准入白名单（严格默认拒绝，防未授权驱动本机工具）**：
   - **`allowFrom`**：允许交互的个人钉钉 `staffId` 列表（不要带 `dingtalk:dm:` 前缀）。单聊仅校验 `allowFrom`；命中 `allowFrom` 的个人可在任意群交互。
   - **`allowFromGroup`**：允许交互的受信群原生 `conversationId`（形如 `"cidXXXX=="`，不要带 `dingtalk:group:` 前缀），仅对群聊生效。
   - 两项统一采用 `[]` = 不放行、`["*"]` = 全部放行，**不能同时为空**。
3. **可选项**：`robotCode`（留空复用 `clientId`）、`cardTemplateId`（留空跑通普通 Markdown，配置后解锁单聊按需过程卡）、`busyMessageDefault`（`"steer"` 默认 / `"followup"`）。

### 2.3 管理远程访问密钥与 Web API 端口

本地脚本可直连 Unix Socket（`state/webapi/api.sock`，`0600` 权限，免密）；开启 `channels.webapi.tcp` 后，本机回环直连免密，远程、反向代理或跨源调用需通过 `pipiclaw webapi key` 签发密钥（哈希独立存入 `state/webapi/keys.json`，**绝不改写 `config.jsonc`**，且**在线热生效无需重启**）：

```bash
pipiclaw webapi key add web --all-desks            # 授权全部工位（Web 工作台远程登录推荐）
pipiclaw webapi key add dev                        # 默认仅授权 default 工位
pipiclaw webapi key add ci --desk default --desk lab
pipiclaw webapi key list
pipiclaw webapi key remove dev
```

如监听非回环地址，请同时配置 `channels.webapi.tls`（`{ "cert": "/abs/cert.pem", "key": "/abs/key.pem" }`）或前置 HTTPS 反向代理。协议详情见 [Web 工作台与接口手册](./webapi.md)。

---

## 3. 第三步（高频增强）：网络代理与联网工具

### 3.1 让大模型与网页工具走代理（`PIPICLAW_PROXY`）

直接设全局 `HTTP_PROXY` / `HTTPS_PROXY` 会把钉钉国内 HTTP 接口一并代理；**推荐优先用 `PIPICLAW_PROXY` 统一代理大模型请求与联网网页工具，同时让钉钉保持国内直连**：

```bash
export PIPICLAW_PROXY=http://127.0.0.1:7890
# 可选：对内网或国内直连域名/网段绕过代理
export PIPICLAW_NO_PROXY=localhost,127.0.0.1,internal.example.com,10.0.0.0/8
```

| 环境变量组合 | 大模型 API / OAuth 刷新 | 钉钉 HTTP 接口 | 网页工具（`web_search` / `web_fetch`） |
|---|---|---|---|
| **只设 `PIPICLAW_PROXY`（推荐）** | 走 `PIPICLAW_PROXY` | 国内直连 | 走 `PIPICLAW_PROXY`（遵循 `PIPICLAW_NO_PROXY` / `NO_PROXY`；`tools.web.proxy: "direct"` 可强制直连） |
| 只设 `HTTP_PROXY` / `HTTPS_PROXY` | 走该代理 | 走该代理（Stream WebSocket 仍直连） | 走该代理 |
| 两者都设 | `PIPICLAW_PROXY` 优先 | 走 `HTTP_PROXY` / `HTTPS_PROXY` | `tools.web.proxy` > `PIPICLAW_PROXY` > 标准代理 |

- **协议限制**：`PIPICLAW_PROXY` 仅支持 `http://` 与 `https://`；`tools.web.proxy` 同时支持 `http://`、`https://`、`socks5://` 以及 `"direct"`。
- **OpenAI Codex / Bedrock / Vertex 例外**：Codex WebSocket 仅识别标准 `HTTPS_PROXY` / `HTTP_PROXY`（`pipiclaw doctor` 与 `auth login` 均会主动提醒）；Bedrock / Vertex ADC 走各自云 SDK。

### 3.2 联网搜索与网页读取（`config.jsonc → tools.web`）

文件读写、命令执行、后台作业、记忆、技能、定时事件与智能体委派工具均为**恒开核心能力**。**联网工具（`web_search` / `web_fetch`）默认已开启**，零配置开箱可用：

- **自动搜索源升级**：省略 `tools.web.search.provider` 时，按环境变量 **`PARALLEL_API_KEY` > `EXA_API_KEY` > `TAVILY_API_KEY` > `JINA_API_KEY` > `duckduckgo`** 自动升级；自动升级且省略 `fallback` 时自动附带 `[duckduckgo]` 作为免费备源（纯免 Key 默认无额外备源；显式设 `fallback: null` 或显式固定 `provider` 时尊重你的设置）。`fallback` 也支持最多 3 项的有序数组（如 `[{ "provider": "tavily" }, { "provider": "duckduckgo" }]`）。
- **按需覆盖或关闭**：仅需在切换自建 SearXNG（支持 `headers` 反代鉴权）、指定独立代理（或 `"direct"`）或关闭联网（`enabled: false`）时在 `config.jsonc` 中补充 `tools` 段：

```jsonc
{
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
    "tasks": { "enabled": true }
  }
}
```

改完后在当前会话发送 **`/reload`** 即可热生效（并同步刷新内置 `web-scout` 角色可见性）。

### 3.3 挂载外部 MCP 服务（`config.jsonc → tools.mcp`）

默认未配置任何 MCP 服务（零额外工具、零提示词开销、零进程启动）。在 `tools.mcp.servers` 中声明 `stdio` 或 `http`（Streamable HTTP）服务后，聊天与长程任务会话会自动启用 `mcp_discover` 与 `mcp_call` 固定双代理工具，按需懒建连并保持 Prompt KV Cache 稳定：

```jsonc
{
  "tools": {
    "mcp": {
      "enabled": true,
      "servers": {
        "playwright": {
          "transport": "stdio",
          "command": "npx",
          "args": ["-y", "@playwright/mcp@latest", "--headless"],
          "description": "Headless browser automation and screenshots"
        },
        "linear": {
          "transport": "http",
          "url": "https://mcp.linear.app/mcp",
          "headers": { "Authorization": "Bearer $LINEAR_API_KEY" },
          "description": "Linear issues and projects"
        }
      }
    }
  }
}
```

- **生效与巡检**：修改后发送 `/reload` 仅增量重连配置变化的服务；随时可用 `/mcp`（只读、零网络）查看状态与已发现工具数，或运行 `pipiclaw doctor` 离线核查环境变量与命令可用性。

---

## 4. 第四步（按需治理）：运行体验、安全边界与个性定制

### 4.1 运行行为与工具开关（`config.jsonc`）

| 需求 | `config.jsonc` 路径 | 说明 |
|---|---|---|
| 调整委派/后台作业的进度播报量 | `delegation.notices` | `"settled"`（默认：完成回执 + 卡顿告警）\| `"live"`（额外推送稀疏过程提示）\| `"off"`（全静音） |
| 排查问题调高日志级别或关闭落盘 | `logging.level` / `logging.file.enabled` | 默认 `"info"` / `true`（落盘至 `state/logs/runtime.jsonl`）；`logging.level` **免重启即时生效**（`logging.file.enabled` 需重启）；环境变量 `PIPICLAW_LOG_LEVEL` / `PIPICLAW_LOG_FILE` 优先级更高 |
| 关闭空闲自动记忆反思 | `memoryMaintenance.enabled` | 默认 `true`；关闭空闲反思不影响 `/new`、压缩边界反思和显式 `memory_save` |
| 停用后台长程任务机制 | `tools.tasks.enabled` | 默认 `true`；设为 `false` 同步关闭 `task_*` 工具、后台任务车道、任务模板建实例与回合任务摘要 |
| 精简终端过程展示，只看最终答复 | `pipiclaw tui --final` 或交互中按 `Ctrl-O` | 终端伴侣客户端本地选项，不需改动 `config.jsonc` |

### 4.2 安全守卫策略（`config.jsonc → security`）

代码默认开启命令守卫与路径守卫、关闭出站网络守卫（按需在 `config.jsonc` 中写入覆盖项即可）：

```jsonc
{
  "security": {
    "pathGuard": { "readDeny": ["~/secrets/"], "writeDeny": ["~/secrets/"] },
    "networkGuard": { "enabled": false }
  }
}
```

- **个人开发机**：保持默认即可；需要保护私有目录时补充 `security.pathGuard.readDeny` / `writeDeny`。
- **云主机或多服务宿主机**：建议将 `security.networkGuard.enabled` 设为 `true`，拦截对 `localhost`、云厂商 Metadata（`169.254.169.254`）与私网 IP 的 SSRF 请求；经显式代理发请求时会自动跳过本机 DNS（兼容 Clash/Surge fake-IP）而继续拦截协议、敏感主机名与字面私网 IP。
- **边界提醒**：`security` 仅约束主智能体与**内置**子智能体；外部 Coding Agent 进程不经过此守卫。详见 [安全指南](./security.md)。

### 4.3 工作区个性与扩展（`workspace/`）

- **`workspace/SOUL.md` / `AGENTS.md` / `MEMORY.md`**：初始化生成精简中文模板，未修改时自动跳过注入与索引；系统默认跟随用户语言回复。
- **`workspace/skills/`（与 `~/.agents/skills/`）**：存放可复用工作流技能，同名有效技能以工作区优先；外部编辑后发送 `/reload` 生效（详见 [Skills 指南](./skills.md)）。
- **`workspace/sub-agents/*.md`**：开箱即内置两个无 shell 只读角色（`scout` 与 `web-scout`，可通过同名文件覆写或 `enabled: false` 关闭）；运行 `pipiclaw subagents list` / `pipiclaw subagents init` 可探测本机已安装的外部 Coding CLI 并在显式确认后安装模板（详见 [智能体委派](./sub-agents.md)）。

---

## 5. 修改后如何生效与一键体检排障

### 配置变更生效速查表

| 修改内容 | 生效方式 | 补充说明 |
|---|---|---|
| `state/webapi/keys.json`（含 `pipiclaw webapi key add/remove`） | **即时热生效** | 下一次 API 请求自动重载，无需重启 |
| `config.jsonc`（`channels.web.autoTitle`、`logging.level`） | **免重启即时生效** | 在 Web 设置「通用」页保存或发 `/reload` 后立即生效，无需重启服务 |
| `workspace/sub-agents/*.md` | **实时发现** | 下次委派或 `/subagents roles` 直接生效（更新系统提示角色目录发 `/reload`） |
| `config.jsonc → tools.tasks.enabled` | **后台车道即时生效**；聊天工具列表发 **`/reload`** | 任务车道与定时任务触发每次巡检自动感知变化 |
| `auth.json`、`models.json` | 发送 **`/reload`** | 刷新凭据与模型目录；新模型通过 `/model` 选用 |
| `config.jsonc`（`tools.web`、`tools.mcp`、`model.fallback`、`model.subagent`、`memoryMaintenance`、`delegation.notices`） | 发送 **`/reload`** | `tools.mcp` 仅增量重连变更服务；后台记忆调度与新创建会话也会自动重新读取 |
| `workspace/SOUL.md`、`AGENTS.md`、`skills/` | 发送 **`/reload`** 或 **`/new`** | 刷新系统提示词与技能目录 |
| `config.jsonc`（`model.default`、`model.thinking`） | **新会话生效** | 已有会话用 `/model`、`/thinking` 切换（加 `--default` 同步写入 `config.jsonc`） |
| `config.jsonc → security` | 会话工具发 **`/reload`**；**推荐重启服务** | 重启可一次性同步事件 `preAction` 与 Web API 审计配置 |
| `config.jsonc`（`channels.dingtalk`、`channels.webapi`、`channels.web.enabled`、`logging.file.enabled`）与全部进程环境变量 | **必须重启服务**（`pipiclaw restart`） | 涉及监听端口、TLS 证书、长连接与日志文件句柄初始化 |

### 一键体检（`pipiclaw doctor`）

改完配置或遇到异常时，直接执行一条只读命令即可全盘定位：

```bash
pipiclaw doctor          # 绿/黄/红分块检查：Node、config.jsonc、权限、模型凭据、代理、联网、渠道、外部 CLI 与锁
pipiclaw doctor --json   # 输出结构化 JSON 供脚本检查（存在阻塞错误时退出码为 1）
```

如需进一步查看单个维度，可在终端运行 `pipiclaw auth status` / `pipiclaw status`，或在聊天中发 `/status`、`/model`、`/reload`、`/subagents roles`。

---

## 相关文档

- 逐字段完整字典、默认值与校验规则：[配置字段参考](./configuration-reference.md)
- 新手从零端到端跑通教程：[快速上手指南](./quickstart.md)
- 常驻托管、日志排障与备份迁移：[部署与运维指南](./deployment-and-operations.md)
- 安全守卫拦截清单与权限模板：[安全指南](./security.md)
- 版本迁移与兼容说明：[升级与兼容说明](./migrations/README.md)
