# 配置指南与速查（Configuration Guide）

> **适合谁**：已经安装 Pipiclaw，想按轻重缓急理清**“先配什么、后配什么、改哪个文件、改完怎么生效”**的使用者与维护者。
> **怎么用**：本页按**实操优先级**组织（必配模型与渠道 → 高频网络与联网 → 按需治理与定制 → 生效与排障）。逐字段完整类型、默认值与校验细则请查 [配置字段参考](./configuration-reference.md)。

---

## 一眼看懂配置全貌

Pipiclaw 默认将全部配置、工作区与状态存放在 `~/.pipiclaw/`（可用环境变量 `PIPICLAW_HOME` 覆盖，不使用项目目录内的 `.pi/settings.json`）。整个配置体系分三层：

1. **6 个应用级 JSON 文件（`~/.pipiclaw/*.json`）**：按“谁维护、改什么”拆分为渠道、凭据、自定义网关、产品开关、工具与安全守卫；创建及启动时自动收紧权限为 **`0600`**（切勿直接提交到公开仓库）。
2. **工作区定制层（`workspace/`）**：用 Markdown 与目录管理助手人格（`SOUL.md`）、通用规矩（`AGENTS.md`）、跨工位背景（`MEMORY.md`）、可复用技能（`skills/`）与委派角色（`sub-agents/`）。
3. **进程环境变量**：覆盖根目录（`PIPICLAW_HOME`）、网络代理（`PIPICLAW_PROXY`）、日志级别（`PIPICLAW_LOG_*`），或直接提供内置供应商 API Key。

### 你想做什么 → 改哪里 → 怎么生效

按日常使用从高频到低频排列：

| 优先级 | 目标 | 改哪里 / 用什么命令 | 最少改动 | 生效方式 |
|---|---|---|---|---|
| **必配** | 登录订阅或官方 API Key（内置 40+ 供应商） | `pipiclaw auth login`（无头加 `--device-code`） | 交互式登录并引导设默认/备用模型 | 新会话自动生效；已有会话发 `/reload` |
| **必配** | 用环境变量免编辑启用内置模型 | 进程环境变量 | 如 `export ANTHROPIC_API_KEY=sk-...` / `DEEPSEEK_API_KEY=...` | 重启服务 |
| **按需** | 接入中转网关 / 本地 Ollama / 覆写内置地址 | `models.json` + `settings.json` | 在 `models.json` 配 provider，用 `/model <id> --default` 或 `settings.json` 设默认 | 发 `/reload`（新会话生效）或 `/model` 切换 |
| **必配** | 接入钉钉机器人（主力 IM 渠道） | `channel.json` 的 `dingtalk` 段 | `enabled: true`，填 `clientId`、`clientSecret`、`allowFrom` | 重启服务 |
| **按需** | 开放 Web API HTTP 端口与密钥（主力集成渠道） | `channel.json` 的 `webapi` 段 + CLI | 设 `webapi.tcp`，用 `pipiclaw webapi key add <名称>` 签发密钥 | `tcp`/`tls` 需重启；**密钥在线热生效** |
| **高频** | 让大模型与网页工具走代理（不干扰钉钉直连） | 环境变量 `PIPICLAW_PROXY` | `export PIPICLAW_PROXY=http://127.0.0.1:7890` | 重启服务 |
| **按需** | 调整联网搜索源或关闭联网工具 | `tools.json`（默认已开启） | 导出 `PARALLEL_API_KEY`/`TAVILY_API_KEY`/`JINA_API_KEY` 自动升级，或改 `tools.json` | 发 `/reload`（环境变量需重启） |
| **进阶** | 配置备用模型自动回退 / 内置子智能体模型 | `settings.json` 或登录第 2 个供应商 | 设置 `fallbackModel` / `subagentModel`（`provider/model`） | 发 `/reload` |
| **进阶** | 收紧或放宽文件、命令、SSRF 网络守卫 | `security.json` | 调整 `pathGuard` / `commandGuard` / `networkGuard` | 会话工具发 `/reload`；全局重启最稳妥 |
| **定制** | 调整助手语气、通用规范、技能或外部 CLI 角色 | `workspace/SOUL.md`、`AGENTS.md`、`skills/`、`pipiclaw subagents init` | 编辑 Markdown 或按需启用外部 CLI 模板（默认自带 `scout`/`web-scout`） | `sub-agents/` 实时发现；其余发 `/reload` 或 `/new` |

> [!IMPORTANT]
> **四条关键设计规则（先看一眼少踩 90% 的坑）**：
> 1. **`settings.json`、`tools.json`、`security.json` 初始均为空 `{}`**：所有默认值归代码所有（升级即自动生效），磁盘仅记录你的覆盖项；未知字段、非法值或已迁移旧键会在 `pipiclaw start` 启动与 `/reload` 时直接告警并忽略。
> 2. **在配置文件中引用环境变量必须带 `$` 前缀**：`auth.json`、`models.json`、`tools.json`（搜索 `apiKey`）与 `channel.json`（钉钉凭据）均支持 `"$ENV_VAR"` 或 `"${ENV_VAR}"`（例如 `"$MY_GATEWAY_API_KEY"`）；裸写 `"MY_GATEWAY_API_KEY"` 会被当作字面量发送。
> 3. **同一供应商凭据解析优先级**：`auth.json` > `models.json` 中该 provider 的 `apiKey` > 供应商内置环境变量。
> 4. **开箱默认安全最小化**：首次初始化只启用 `webapi` 本机 Unix Socket（供 `pipiclaw tui` 免密直连），默认不开 TCP 端口、不生成密钥、不开启钉钉，也不强制要求先配钉钉。

---

## 1. 第一步（必配）：配置模型与凭据

按最省心的顺序，从以下路径中**选一条能满足你的最简方案**即可：

### 路径 A：内置供应商（首选，零手写 JSON）

Pipiclaw 内置 40+ 常见模型供应商，覆盖 **Anthropic、OpenAI、OpenAI Codex、Google Gemini、GitHub Copilot、OpenRouter、DeepSeek、Kimi For Coding、Moonshot、MiniMax、Qwen Token Plan、Z.AI、xAI、Mistral、Groq** 等（完整实时列表以 `pipiclaw auth status` 为准）。**只要目标服务在内置列表里，优先用 CLI 登录或环境变量，无需手写 `models.json`。**

```bash
pipiclaw auth status                 # 查看全部内置供应商状态、凭据来源与 models.json 报错
pipiclaw auth login                  # 交互式选择 OAuth 订阅或 API Key，登录后直接引导设为默认模型
pipiclaw auth login --device-code    # SSH 无头服务器：打印授权链接与设备码，免本机浏览器回调
pipiclaw auth login deepseek         # 也可直接指定供应商 ID（可加 --oauth / --api-key / --no-browser）
pipiclaw auth logout openai-codex    # 移除已保存凭据
```

若偏好用进程环境变量管理 API Key（常用于 `systemd` / Docker），直接导出对应变量即可，例如：
- `ANTHROPIC_API_KEY`、`OPENAI_API_KEY`、`GEMINI_API_KEY`、`OPENROUTER_API_KEY`
- `DEEPSEEK_API_KEY`、`KIMI_API_KEY`、`MOONSHOT_API_KEY`、`MINIMAX_CN_API_KEY`、`ZAI_CODING_CN_API_KEY`、`QWEN_TOKEN_PLAN_CN_API_KEY`

### 路径 B：自定义中转网关 / 本地 Ollama / 覆写内置地址（`models.json`）

以下三种情况才需要编辑 `~/.pipiclaw/models.json`（文件支持 `//`、`/* */` JSONC 注释）：
1. 接入第三方 OpenAI / Anthropic 兼容中转网关（OneAPI、NewAPI、LiteLLM、企业内部网关等）；
2. 接入本地推理服务（Ollama、vLLM、LM Studio）；
3. 覆写内置供应商的 `baseUrl`、`headers` 或 `compat` 参数。

**示例 1：接入 OpenAI 兼容中转网关或本地 Ollama**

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

**示例 2：仅覆写内置供应商的代理地址或额外请求头**（无需重写整个模型列表）

```json
{
  "providers": {
    "anthropic": {
      "baseUrl": "https://anthropic-proxy.example.com",
      "headers": {
        "X-Proxy-Token": "$PROXY_TOKEN"
      }
    }
  }
}
```

- **`apiKey` 与 `headers` 值的三种写法**：
  - **环境变量插值**（推荐）：`"$MY_GATEWAY_API_KEY"` 或 `"${MY_GATEWAY_API_KEY}"`（必须带 `$`；字面量 `$` 写成 `$$`）；
  - **Shell 命令输出**：`"!op read 'op://vault/llm/api-key'"`（以 `!` 开头，结果在进程期内缓存）；
  - **字面量字符串**：`"sk-..."`（本地无鉴权服务如 Ollama 填任意非空字符串如 `"ollama"`）。
- **关于 `compat`**：对于非 `api.openai.com` 的 `openai-completions` 接口，SDK 默认已使用 `system` 角色发送系统提示，通常无需手写 `compat`。仅在遇到特定网关报错时按需补充（常见兼容项见 [配置字段参考](./configuration-reference.md#4-modelsjson自定义模型与网关定义)）。
- **支持看图**：自定义模型如需识别入站图片，请显式声明 `"input": ["text", "image"]`（默认仅 `["text"]`）。

### 路径 C：指定默认模型、思考档位与故障回退（`settings.json`）

若未配置 `model`，Pipiclaw 会从当前可用模型中自动挑选 `rank` 最低的主力模型（全部未配置凭据时 `/status` 与 `/model` 会如实提示「未配置」，不再虚构默认模型）。你可以直接编辑 `~/.pipiclaw/settings.json`，或在聊天中用 `/model <provider/model> --default`、`/thinking <档位> --default` 直接落盘默认设置：

```json
{
  "model": "my-gateway/my-chat-model",
  "defaultThinkingLevel": "medium",
  "fallbackModel": null,
  "subagentModel": null
}
```

- **`model`**：格式 `"provider/model"`（与 `fallbackModel` / `subagentModel` 保持一致），控制**新会话**的初始模型；已在运行中的会话可发 `/model <provider/model>` 临时切换，或加 `--default` 同步写入 `settings.json`。
- **`defaultThinkingLevel`**：默认 `"medium"`，可选 `off` \| `minimal` \| `low` \| `medium` \| `high` \| `xhigh` \| `max`，超出当前模型支持范围时自动夹取到最近可用档位（聊天中 `/thinking <档位> --default` 可同步保存）。
- **`fallbackModel`**（推荐）：填 `"provider/model"`（如 `"anthropic/claude-sonnet-4-6"`）。主模型回合经重试仍失败（不含用户 `/stop` 与上下文超限）时，自动切到备用模型重跑，并冷却主模型 5 分钟；内置子智能体重试耗尽后同样生效。当已配好默认模型后再通过 `pipiclaw auth login` 登录第二个不同供应商且尚未设置 `fallbackModel` 时，命令行会主动引导一键设为备用模型。
- **`subagentModel`**（可选）：为未显式声明 `model` 的**内置**子智能体统一指定性价比模型（如轻量快模型）；留空或 `null` 时继承主智能体当前模型。

---

## 2. 第二步（必配入口）：渠道与访问边界（`channel.json`）

Pipiclaw 有两大主力渠道——**钉钉**（手机端异步 IM）与 **OpenAI Responses Web API**（本机 Socket + 可选 TCP HTTP/WS），而 `pipiclaw tui` 是基于本机 Socket 的轻量终端控制台。

首次初始化生成的 `~/.pipiclaw/channel.json` 如下：**默认仅开启本机 Web API Unix Socket，钉钉默认关闭**：

```json
{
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
    "tcp": null,
    "keys": []
  }
}
```

### 常见部署组合怎么选

| 使用方式 | `dingtalk.enabled` | `webapi.enabled` | `webapi.socket` | `webapi.tcp` |
|---|---|---|---|---|
| **本机体验 / 仅用终端与本地脚本**（默认） | `false` | `true` | `true` | `null` |
| **手机钉钉 + 本机 `pipiclaw tui` 协同**（个人最常用） | `true` | `true` | `true` | `null` |
| **只用钉钉，不监听本机 Socket/端口** | `true` | `false` | — | — |
| **给外部脚本 / 浏览器 / 远程客户端提供 HTTP API** | 按需 | `true` | `true`（或 `false`） | `"127.0.0.1:8787"`（或绑定网卡 + TLS） |

> 两段至少开启一个；`enabled: false` 的段既不校验内部字段，也不加载代码或监听端口。未知顶层键会在启动时直接报错拒绝。

### 2.1 开启钉钉渠道

将 `dingtalk.enabled` 设为 `true` 并填写真实凭据：

1. **必填项**：`clientId`、`clientSecret`（钉钉开放平台企业内部应用凭证，须开启机器人 **Stream 模式**并发布版本；保留任何 `your-*` 占位值会拒绝启动）。
2. **准入白名单（严格默认拒绝，防未授权驱动本机工具）**：
   - **`allowFrom`**：允许交互的个人钉钉 `staffId` 列表（不是姓名或手机号，**不要带 `dingtalk:dm:` 前缀**）。**单聊仅校验 `allowFrom`**；命中 `allowFrom` 的个人可在任意群交互。
   - **`allowFromGroup`**：允许交互的受信群原生 `conversationId`（形如 `"cidXXXX=="`，**不要带 `dingtalk:group:` 前缀**）。**仅对群聊生效**：群聊满足 `allowFrom` **或** `allowFromGroup` 任一即放行，群内增减成员无需改配置。
   - 两项统一采用 `[]` = 不放行、`["*"]` = 全部放行；**两项不能同时为空**，且不允许保留 `your-*`、填写频道前缀或纯空白项列表（违者拒绝启动并列出具体字段）。
3. **可选项**：
   - `robotCode` 省略或留空时自动复用 `clientId`；
   - `cardTemplateId` 留空即可用“收到消息附 `🤔思考中` 表情 + 普通 Markdown 回复”跑通；正式使用推荐配置 AI Card 模板，以解锁单聊按需滚动过程卡（及群主动发言 `sessionWebhook` 过期时的真实 `@` 兜底）；
   - `busyMessageDefault` 控制忙时普通消息默认按 `"steer"`（中途插话，默认）还是 `"followup"`（排队）处理。

### 2.2 开启 Web API HTTP 端口与密钥

`pipiclaw tui` 默认走本机 Unix Socket（`state/webapi/api.sock`，`0600` 权限，免密），无需开启 TCP。如需用 OpenAI SDK、脚本或浏览器通过 HTTP/WebSocket 访问：

1. 在 `channel.json` 中设置 `"tcp": "127.0.0.1:8787"`（IPv6 写 `"[::1]:8787"`）并重启服务；
2. 签发访问密钥（磁盘仅存 SHA-256 哈希，明文只展示一次，**在线热生效无需重启**）：
   ```bash
   pipiclaw webapi key add dev                        # 默认授权 default 工位
   pipiclaw webapi key add ci --desk default --desk lab
   pipiclaw webapi key list
   pipiclaw webapi key remove dev
   ```
3. 如监听非回环地址（如内网网卡或 `0.0.0.0`），请同时配置 `webapi.tls`（`{ "cert": "/abs/cert.pem", "key": "/abs/key.pem" }`）或前置 HTTPS 反向代理；未配 TLS 时每次启动会输出明文传输警告。协议详情见 [Web API 手册](./webapi.md)。

---

## 3. 第三步（高频增强）：网络代理与联网工具

### 3.1 让大模型与网页工具走代理（`PIPICLAW_PROXY`）

Node.js 内置 `fetch` 默认不读系统代理变量；而直接设全局 `HTTP_PROXY` / `HTTPS_PROXY` 又会把钉钉的国内 HTTP 接口一并代理。因此**推荐优先用 `PIPICLAW_PROXY` 统一代理大模型请求与联网网页工具，同时让钉钉保持国内直连**：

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

注意这些边界与例外：
- **协议限制**：`PIPICLAW_PROXY` 仅支持 `http://` 与 `https://`（不支持 `socks5://`，配错会在启动时告警并回退直连）；网页工具的 `tools.web.proxy` 同时支持 `http://`、`https://`、`socks5://`，以及特殊值 `"direct"`（强制绕过所有环境变量代理直连）。
- **OpenAI Codex / Bedrock / Vertex 例外**：Codex 对话底层使用独立 WebSocket 客户端，仅识别标准 `HTTPS_PROXY` / `HTTP_PROXY`（若只设了 `PIPICLAW_PROXY`，`pipiclaw auth login` 结束时会主动提醒）；Amazon Bedrock 与 Google Vertex ADC 令牌刷新各自使用云 SDK 客户端，不经由全局 `fetch` 代理。
- **外部 Coding Agent**：`claude-code`、`codex-cli`、`cursor-cli`、`antigravity-cli`、`pi-cli` 与 `exec` 作为独立子进程运行，是否走代理遵循各 CLI 自身的环境变量与配置。

### 3.2 联网搜索与网页读取（`tools.json`）

文件读写、命令执行、后台作业、记忆、技能、定时事件与智能体委派工具均为**恒开核心能力**。**联网工具（`web_search` / `web_fetch`）默认已开启**，首次初始化生成的 `~/.pipiclaw/tools.json` 为空 `{}`（零配置开箱可用）：

- **自动搜索源升级**：省略 `tools.web.search.provider` 时，运行时会按环境变量优先级 **`PARALLEL_API_KEY` > `TAVILY_API_KEY` > `JINA_API_KEY` > `duckduckgo`** 自动选用对应搜索源；自动升级到付费/Key 源且未显式配置 `fallback` 时，会自动附带 `duckduckgo` 作为免费故障备源（显式设置 `fallback: null` 或显式固定 `provider` 时完全尊重你的设置）。
- **按需覆盖或关闭**：仅需在切换自建 SearXNG、指定独立代理（或 `"direct"` 强制直连）或关闭联网（`"enabled": false`）时编辑 `~/.pipiclaw/tools.json`：

```json
{
  "tools": {
    "web": {
      "enabled": true,
      "proxy": null,
      "search": {
        "provider": "duckduckgo",
        "apiKey": "",
        "fallback": null
      },
      "fetch": {
        "enableJinaFallback": false
      }
    }
  }
}
```

改完后在当前会话发送 **`/reload`** 即可热生效（并同步刷新内置 `web-scout` 角色可见性）。

**搜索供应商怎么选：**

| `provider` | 认证要求 | 来源/日期筛选 | 适用场景 |
|---|---|---|---|
| `duckduckgo`（默认） | 免 Key | 不支持 | 零成本开箱即用；偶发反爬验证页时建议配一个 `fallback` |
| `tavily` | 填 `apiKey`（支持 `"$ENV_VAR"`）或设 `TAVILY_API_KEY` | 支持 | 稳定、高质量搜索，支持按域名与发布日期筛选 |
| `parallel` | 填 `apiKey`（支持 `"$ENV_VAR"`）或设 `PARALLEL_API_KEY` | 支持 | 原生目标式搜索与长摘录（支持在对应 backend 内设 `mode`: `"fast"` 默认 / `"advanced"`，按 [Parallel 账户](https://docs.parallel.ai/getting-started/pricing)计费） |
| `jina` | 填 `apiKey`（支持 `"$ENV_VAR"`）或设 `JINA_API_KEY` | 不支持 | 偏正文摘录检索；开启 `fetch.enableJinaFallback` 时可复用该 Key 或 `JINA_API_KEY` |
| `searxng` | 填 `baseUrl`（不可含内嵌账密） | 不支持 | 自建私有元搜索引擎 |

- **搜索故障回退（`tools.web.search.fallback`）**：默认 `null`（关闭）。配成独立对象（如 `{ "provider": "duckduckgo" }` 或 `{ "provider": "tavily", "apiKey": "..." }`）后，主源遇限流/验证页/超时等临时故障时在 30 秒总预算内自动切备一次（主源最多用 2/3，备源用剩余 1/3）；带域名/日期筛选的搜索仅在同样支持筛选的供应商之间切换。
- **网页抓取降级（`tools.web.fetch.enableJinaFallback`）**：默认 `false`。设为 `true` 时，直连抓取失败会在剩余预算内尝试一次 Jina Reader（二进制下载与网络守卫拦截绝不降级，防内网 URL 泄漏）。

---

## 4. 第四步（按需治理）：运行体验、安全边界与个性定制

前面的配置已足够跑满 95% 的日常场景；以下几项在长期稳定运行时按需微调即可：

### 4.1 运行行为与工具开关（`settings.json` / `tools.json`）

| 需求 | 配置项 | 说明 |
|---|---|---|
| 调整委派/后台作业的进度播报量 | `settings.json → delegation.notices` | `"settled"`（默认：完成回执 + 卡顿告警）\| `"live"`（额外推送稀疏过程提示）\| `"off"`（全静音）；钉钉群聊默认抑制常规进度与完成提示 |
| 排查问题调高日志级别或关闭落盘 | `settings.json → logging` | `level`（默认 `"info"`）与 `file.enabled`（默认 `true`，写入 `state/logs/runtime.jsonl`）；环境变量 `PIPICLAW_LOG_LEVEL` / `PIPICLAW_LOG_FILE` 优先级更高 |
| 关闭空闲自动记忆反思 | `settings.json → memoryMaintenance.enabled` | 默认 `true`；关闭空闲反思不影响 `/new`、压缩边界反思和显式 `memory_save`（自动压缩与瞬态重试为内置常开机制） |
| 停用后台长程任务机制 | `tools.json → tools.tasks.enabled` | 默认 `true`；设为 `false` 同步关闭 `task_*` 工具、后台任务车道、任务模板建实例与回合任务摘要 |
| 精简终端过程展示，只看最终答复 | `pipiclaw tui --final` 或交互中按 `Ctrl-O` | 终端伴侣客户端本地选项，不需改动 `settings.json` |

### 4.2 安全守卫策略（`security.json`）

首次初始化生成的 `~/.pipiclaw/security.json` 为空 `{}`，代码内置默认策略为开启命令守卫与路径守卫、关闭出站网络守卫（需要覆盖时只需写入对应字段）：

```json
{
  "pathGuard": { "enabled": true },
  "commandGuard": { "enabled": true },
  "networkGuard": { "enabled": false }
}
```

- **个人开发机**：保持默认即可（需要保护私有目录时补充 `pathGuard.readDeny` / `writeDeny`）。
- **云主机或多服务宿主机**：建议将 `networkGuard.enabled` 设为 `true`，拦截对 `localhost`、云厂商 Metadata（`169.254.169.254`）与私网 IP 的 SSRF 请求（含重定向重检）；当网页请求经显式代理发出时，网络守卫会自动跳过本机 DNS 解析（兼容代理 fake-IP），同时继续拦截非 HTTP(S) 协议、`localhost`/`*.localhost`、云元数据与字面私网 IP。
- **边界提醒**：`security.json` 仅约束主智能体与**内置**子智能体；外部 Coding Agent 进程不经过此守卫。完整拦截清单与策略模板见 [安全指南](./security.md)。

### 4.3 工作区个性与扩展（`workspace/`）

- **`workspace/SOUL.md`**：定义助手的身份定位、语气与默认语言（初始化生成精简中文模板，未修改时自动跳过注入，不浪费上下文；系统默认跟随用户语言回复）。
- **`workspace/AGENTS.md`**：写你自己的跨项目研发守则与红线要求（初始化生成精简中文模板，未修改时自动跳过；内置 Playbook 会随版本自动提供）。
- **`workspace/MEMORY.md`**：由你手工维护的跨工位共享背景与团队术语（初始化生成精简中文模板，未修改时自动跳过注入与索引）；每个工位的自动长期记忆则位于 `workspace/desk-<名称>/memory/`。
- **`workspace/skills/`（与 `~/.agents/skills/`）**：存放可复用工作流技能，同名有效技能以工作区优先；外部编辑后发送 `/reload` 生效（详见 [Skills 指南](./skills.md)）。
- **`workspace/sub-agents/*.md`**：开箱即内置两个无 shell 只读角色（`scout` 与 `web-scout`，可通过同名文件覆写或 `enabled: false` 关闭）；运行 `pipiclaw subagents list` / `pipiclaw subagents init` 可探测本机已安装的外部 Coding CLI（`claude-code`、`codex-cli`、`cursor-cli`、`antigravity-cli`、`pi-cli`）并在显式确认后安装角色模板。**注意**：派发外部进程时，Pipiclaw 会自动过滤继承自守护进程的模型供应商 API Key 与 `DINGTALK_*` 环境变量（并在触发过滤时提示）；若某外部角色确实需要特定变量，请在对应角色文件的 `env:` 字段显式声明（详见 [智能体委派](./sub-agents.md)）。

---

## 5. 修改后如何生效与自检排障

### 配置变更生效速查表

| 修改内容 | 生效方式 | 补充说明 |
|---|---|---|
| `channel.json → webapi.keys`（含 `pipiclaw webapi key add/remove`） | **即时热生效** | 下一次 API 请求自动重载，无需重启 |
| `workspace/sub-agents/*.md` | **实时发现** | 下次委派或 `/subagents roles` 直接生效（更新系统提示角色目录发 `/reload`） |
| `tools.json → tools.tasks.enabled` | **后台车道即时生效**；聊天工具列表发 **`/reload`** | 任务车道与定时任务触发每次巡检自动感知变化 |
| `auth.json`、`models.json` | 发送 **`/reload`** | 刷新凭据与模型目录；新模型通过 `/model` 选用 |
| `tools.json`（网页工具、搜索源） | 发送 **`/reload`** | 重建当前会话工具集 |
| `settings.json`（`fallbackModel`、`subagentModel`、`memoryMaintenance`、`delegation.notices`） | 发送 **`/reload`** | 后台记忆调度与新创建会话也会自动重新读取 |
| `workspace/SOUL.md`、`AGENTS.md`、`skills/` | 发送 **`/reload`** 或 **`/new`** | 刷新系统提示词与技能目录 |
| `settings.json`（`model`、`defaultThinkingLevel`） | **新会话生效** | 不改变已有会话当前状态；已有会话用 `/model`、`/thinking` 切换或发 `/new` |
| `security.json` | 会话工具发 **`/reload`**；**推荐重启服务** | `/reload` 会刷新当前会话的读写/命令/网页工具守卫；定时事件监控与 Web API 审计首次加载后缓存，重启可一次性全量同步 |
| `channel.json`（`dingtalk.*`、`webapi.enabled/socket/tcp/tls`） | **必须重启服务**（`pipiclaw restart`） | 涉及监听端口、TLS 证书与长连接重建 |
| `settings.json → logging.*` 与全部进程环境变量 | **必须重启服务** | 仅在进程启动阶段读取与装配 |

### 3 步快速自检

改完配置若发现没按预期工作，按顺序跑这三步即可快速定位：

1. **查模型与凭据解析**：执行 `pipiclaw auth status`，确认目标供应商显示 `yes` 且无 `models.json` 报错；若看到 `stored (key did not resolve)`，检查 `auth.json` 中的 `"$ENV_VAR"` 是否已导出或 `"!command"` 能否正常输出。
2. **查启动告警与守护状态**：执行 `pipiclaw start` / `pipiclaw status`（或查看 `state/logs/runtime.jsonl` / `daemon.log`），`settings.json`、`tools.json`、`security.json` 的未知字段、非法枚举与迁移提示会在后台启动输出与聊天 `/reload` 回复中直接展示。
3. **查会话实时状态**：在钉钉或终端发送 `/status`（查看当前实际模型、思考档位与是否处于备用回退冷却）、`/model`（查看当前可用模型列表）与 `/subagents roles`（检查角色就绪状态）。

---

## 相关文档

- 逐字段完整字典、默认值与校验规则：[配置字段参考](./configuration-reference.md)
- 新手从零端到端跑通教程：[快速上手指南](./quickstart.md)
- 常驻托管、日志排障与备份迁移：[部署与运维指南](./deployment-and-operations.md)
- 安全守卫拦截清单与权限模板：[安全指南](./security.md)
- 上游 Pi SDK 升级与兼容说明：[升级与兼容说明](./migrations/README.md)
