# 快速上手指南（Quick Start）

> **适合谁**：第一次安装 Pipiclaw，希望在几分钟内顺畅跑通 **Web 工作台**，并按需接入**钉钉手机端**、外部 Coding Agent 与 MCP 工具的开发者。
> **读完你会得到**：一套开箱即用的个人 AI 研发助手——免配钉钉、本机免密钥直接打开浏览器 Web 工作台开始实战，再按需免公网 IP 接通手机钉钉，且避开所有新手常见配置坑。

Pipiclaw 的两大主力渠道是 **Web 工作台**（桌面浏览器高带宽控制塔：多线程对话、任务 30 秒决策、托管 Worktree Diff 审阅、实验曲线与工位资产中心）和 **钉钉**（免公网 IP，随时随地手机交办与异步汇报）。两者可以**单独启用任一个，也可以双端同源协同**。整套上手流程采用**渐进解锁**设计：**不需要先去钉钉建应用**，装好配完模型即可打开 Web 工作台体验完整功能，再按需接入钉钉、外部 Coding Agent 或 MCP 服务。

```mermaid
flowchart LR
    S1["1. 安装并配好模型<br/>(1 分钟)"] --> S2["2. 打开 Web 工作台<br/>(本机免密钥 · 零门槛)"]
    S2 --> S3["3. 按需接入手机钉钉<br/>(免公网 IP · 双端同源)"]
    S2 --> S4["4. 挂载 Coding Agent & MCP<br/>(按需解锁)"]
    S3 --> S5["5. 24 小时后台常驻<br/>(start / pm2 / systemd)"]
```

<details>
<summary>💡 <b>不想手敲命令？复制这段话发给你本机的 Claude Code / Codex / Cursor，让它替你装好</b></summary>

```text
请帮我安装并初始化 Pipiclaw：

1. 检查 Node.js >= 24.16.0，不满足就停止并说明。
2. 执行 npm install -g @oyasmi/pipiclaw；权限失败时不要自行 sudo。
3. 运行一次 `pipiclaw auth status` 初始化 ~/.pipiclaw/。
4. 询问我要使用环境变量 API Key、自定义网关（写入 ~/.pipiclaw/models.json，内附示例），还是由我自己运行 `pipiclaw auth login` 登录订阅账号；不要编造缺失值。
5. 询问我要启用哪些渠道：
   - 桌面 Web 工作台（新初始化默认已配置 `channels.webapi.tcp: "127.0.0.1:8787"` 且 `channels.web.enabled: true`，本机直连 127.0.0.1 免密钥；如需局域网/远程或经反向代理访问，再用 `pipiclaw webapi key add web --desk default` 签发密钥到 `state/webapi/keys.json`）。
   - 开启钉钉：逐项收集 clientId、clientSecret、我自己的钉钉 staffId（写入 allowFrom 白名单，防止全员驱动工具）以及可选的 cardTemplateId，写入 config.jsonc 的 channels.dingtalk 段并将 enabled 设为 true。
6. 配置完成后先询问是否启动：后台常驻服务用 `pipiclaw start`（前台调试用 `pipiclaw run`），并用 `pipiclaw doctor` 一键体检。
7. 如实列出做过的操作、修改的文件、访问地址、验证结果和仍缺少的信息，不要假装成功。
```

</details>

---

## 第 1 步：检查环境并安装（1 分钟）

Pipiclaw 运行在 **Linux / macOS >= 13.5**（Windows 请使用 **WSL2**），要求 **Node.js `>= 24.16.0`**（推荐最新 24.x 安全补丁版）。发布包已内置预构建好的 Web 工作台静态资源，无需额外安装前端构建依赖：

```bash
node -v
# 确认输出 >= v24.16.0（若版本偏低，可用 nvm install 24 && nvm use 24 升级）

npm install -g @oyasmi/pipiclaw
pipiclaw --version
```

> [!TIP]
> 如果全局安装提示目录无写权限（`EACCES`），不建议直接 `sudo`，推荐使用 `nvm` / `fnm` / `volta` 管理用户态 Node.js，或配置用户级全局目录（`npm config set prefix ~/.npm-global` 并将 `~/.npm-global/bin` 加入 `PATH`）。

---

## 第 2 步：配置一个可用模型

**想直接在浏览器里配置？** 先运行 `pipiclaw auth status` 初始化目录，跳到第 3 步打开工作台。没有模型时点击「添加模型供应商」，也可以从「设置 → 模型供应商」进入。选择官方供应商并输入 API Key，或在「自定义供应商」中填写网关地址、协议、密钥与模型 ID。保存后点「选择默认模型」，选中模型并保存，再开始聊天。已有订阅需要 OAuth 登录时用方式 A。

根据手头拥有的账号，从下面三种方式中**任选最顺手的一种**（首次运行 `pipiclaw auth` 命令会自动初始化 `~/.pipiclaw/`）：

### 方式 A：交互式登录订阅账号或填写官方 API Key（最省心）

如果你有 **Claude Pro/Max**、**ChatGPT Plus/Pro（Codex）**、**GitHub Copilot**、**OpenRouter** 等订阅，或内置 40+ 供应商的官方 API Key：

```bash
pipiclaw auth login
```

- 按上下键或序号选择**认证方式**（订阅 OAuth 或 API Key）与**供应商**。
- 登录成功后，命令行会直接让你**一键选择默认模型**并保注释写入 `~/.pipiclaw/config.jsonc`；若已有默认模型且登录了第二个不同供应商，还会主动引导一键设为 `model.fallback`（自动故障备源）。
- **SSH 无头服务器提示**：如果运行在没有浏览器的远程服务器上，加上 `--device-code` 即可在本地电脑/手机浏览器输入验证码完成授权：
  ```bash
  pipiclaw auth login --device-code
  ```

### 方式 B：接入中转网关 / 自定义接口 / 本地 Ollama

> 💡 **国内官方服务提示**：DeepSeek、Kimi For Coding、Moonshot、MiniMax、Qwen Token Plan、Z.AI 等已内置在 Pipiclaw 中，直接用方式 A（`pipiclaw auth login`）或方式 C（导出 `DEEPSEEK_API_KEY`、`KIMI_API_KEY` 等环境变量）即可接入，无需手写 `models.json`。

如果你使用 **OneAPI / NewAPI / LiteLLM 等 OpenAI 兼容中转网关**、企业内部网关或本地 **Ollama**：

1. 先初始化一次配置目录（若尚未运行过）：
   ```bash
   pipiclaw auth status
   ```

2. 编辑 `~/.pipiclaw/models.json`，在 `providers` 下填入你的网关信息（其他 OpenAI 兼容接口只需改 `baseUrl`、`apiKey` 和 `models`）：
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
       }
     }
   }
   ```
   *(注：`apiKey` 引用环境变量时**必须带 `$` 前缀**，如 `"$MY_GATEWAY_API_KEY"` 并在终端 `export MY_GATEWAY_API_KEY=sk-...`；也可以直接填写真实 `sk-...` 字面量，文件权限会自动收紧为仅当前用户可读的 `0600`。)*

3. 编辑 `~/.pipiclaw/config.jsonc`，补充 `model` 段把刚配好的模型设为默认模型：
   ```jsonc
   {
     "model": {
       "default": "my-gateway/my-chat-model",
       "thinking": "medium"
     }
   }
   ```

### 方式 C：直接用环境变量（零文件编辑）

如果你习惯用环境变量管理内置供应商密钥（无需改写任何模型 JSON，会自动从当前可用模型中选取主力模型）：

```bash
export ANTHROPIC_API_KEY=sk-ant-...
# 或 OPENAI_API_KEY / GEMINI_API_KEY / DEEPSEEK_API_KEY / OPENROUTER_API_KEY 等
pipiclaw auth status   # 初始化 ~/.pipiclaw/ 并核对已识别凭据
```

> [!NOTE]
> **服务器访问海外模型与网页需要走代理？**
> 只需设置 `export PIPICLAW_PROXY=http://127.0.0.1:7890`——它会同时代理大模型接口与内置网页工具，且日后接入钉钉时不会干扰钉钉国内直连。详见[配置指南：让大模型与网页工具走代理](./configuration.md#31-让大模型与网页工具走代理pipiclaw_proxy)。

---

## 第 3 步：启动并打开桌面 Web 工作台（1 分钟，本机免密钥）

### 3.1 开箱默认已开启 `channels.web`

全新初始化生成的 `~/.pipiclaw/config.jsonc` **默认已配置好本机回环 Web 工作台**（`channels.webapi.tcp: "127.0.0.1:8787"`、`channels.web.enabled: true`，`autoTitle` 默认 `true`；Web 工作台复用 `channels.webapi` 的 TCP/TLS 监听），因此本机使用无需手工修改配置（如需换端口、开启远程监听或关闭，再编辑该文件即可）：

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

### 3.2 启动常驻服务并打开浏览器

```bash
pipiclaw start    # 交互式终端首次运行若未配模型会自动引导登录，并直接打印 http://127.0.0.1:8787/ 访问地址（前台调试可用 pipiclaw run）
pipiclaw status   # 查看 PID、运行时长、已启用渠道与日志路径
```

在浏览器打开 **`http://127.0.0.1:8787/`**，即可直接进入 **Pipiclaw Web 工作台**！

- **本机直连零门槛**：在本机浏览器直接访问 `127.0.0.1` / `localhost` / `[::1]`（不经反向代理转发）会自动以本机身份直通工作台，**无需配置密钥**，全部工位直接可用。
- **远程 / 局域网 / 反向代理访问**：若服务跑在远程云主机或局域网服务器上，可先通过 SSH 端口转发（`ssh -L 8787:127.0.0.1:8787 user@server`）安全直连；若需配置非回环监听或前置 HTTPS 反向代理，运行 `pipiclaw webapi key add web --desk default` 签发 `pk_…` 密钥（热生效无需重启），在浏览器解锁页输入即可换取同源 `HttpOnly` 签名会话 Cookie（详见 [Web 工作台与接口手册](./webapi.md)）。

需要远程管理全局配置时才使用 `--all-desks`。这类密钥可配置在宿主机执行的 MCP 命令，请仅交给可信的实例管理者。

### 3.3 进工作台后推荐立刻体验的 4 个动作

1. **绑定代码仓库目录**：在左侧栏工位下拉菜单中选择 `default` → **「配置工作目录…」**，填入你常用的项目绝对路径（或点 **「新建工位…」** 为某个项目建独立记忆与任务空间）。只需设一次即持久生效，后续接入钉钉时也会共用同一个工位目录！
2. **读代码并随时切换模型**：在输入框左下角可以随时切换模型与思考档位，发一句 `帮我看一下当前项目的目录结构，用三句话总结核心入口在哪`；点已折叠的执行摘要即可展开查看完整工具调用与思考过程。
3. **中途实时纠偏（Steer）**：让它执行一件稍微耗时的检查（如 `检查项目里最近 5 次 git 提交分别改了什么`），**趁它还没回复完时**直接再发一句 `只用看最近 2 次就行，用表格输出`——它不会傻等跑完，而是立刻按你的新指示转向！
4. **跨会话记忆与资产总览**：发一句 `记住：在这个项目里跑测试一律用 npm test，不要直接调 jest`，再切到左栏的 **「记忆与日记」** 视图，就能立刻看到落盘的长期记忆条目（支持随时检索、预览原文或一键永久遗忘）。

---

## 第 4 步：按需免公网 IP 接入钉钉（5 分钟，手机随时派活）

想在地铁上、会议室里用手机随时给开发机或云主机派活，并和桌面 Web 工作台共享同一份记忆与后台任务？Pipiclaw 使用钉钉官方 **Stream 长连接模式**——**不需要买域名、不需要公网 IP、不需要配内网穿透**，机器能上网就能连！

### 4.1 在钉钉开放平台创建机器人（避坑清单）

1. 登录 **[钉钉开放平台后台](https://open-dev.dingtalk.com/)**（若你没有企业组织，钉钉支持个人免费创建一个测试企业/团队，1 分钟即可开通）。
2. 进入 **应用开发 → 企业内部开发 → 钉钉应用 → 创建应用**，填个名字（比如 `我的研发助手`）。
3. 在左侧菜单点 **凭证与基础信息**，复制保存 **`Client ID` (AppKey)** 和 **`Client Secret` (AppSecret)**。
4. 在左侧菜单点 **添加应用能力 → 添加「机器人」**：
   - 完善机器人图标与简介；
   - ⚠️ **关键一步**：将 **消息接收模式** 切换为 **`Stream 模式`**（千万不要选 HTTP 模式）并保存。
5. ⚠️ **新手最容易漏掉的一步**：点击左侧 **版本管理与发布 → 创建新版本 → 保存并直接发布**（如果没发布版本，在钉钉客户端里是搜不到机器人的，或者发消息没有任何反应）。

> **可选加分项（单聊实时过程卡片与宽屏显示）**：默认无需任何卡片模板即可使用“收到消息附 `🤔思考中` 表情 + 普通 Markdown 清晰答复”。若希望单聊处理多步工具或长思考时按需弹出实时滚动过程卡（并在群主动发言 `sessionWebhook` 过期时用卡片承载真实 `@`），可在[钉钉卡片平台](https://open-dev.dingtalk.com/fe/card)新建一个 AI 卡片模板，放置一个绑定变量名为 `content` 的 Markdown 文本组件并发布，复制模板 ID 填入下方 `cardTemplateId`；若希望桌面端宽屏展示，还需按[钉钉宽屏卡片配置文档](https://open.dingtalk.com/document/development/configure-widescreen-cards)为该模板补充宽屏配置（Pipiclaw 默认传入 `autoLayout: true`）。想先跑通完全可以留空 `""`！

### 4.2 在 `config.jsonc` 中启用钉钉

如果已打开工作台，在「设置 → 钉钉」填写 Client ID 和 Client Secret，点「验证应用凭据」。添加允许使用的人员或群聊，启用并保存，执行 `pipiclaw restart` 后在钉钉发送 `/status`。凭据有效仅说明能取得令牌，仍需确认机器人发布和 Stream 接收。允许的人员可在任意群使用，允许群聊会向该群所有成员开放。

也可编辑 `~/.pipiclaw/config.jsonc`，将 `channels.dingtalk.enabled` 改为 `true`，填入真实的 `clientId`、`clientSecret` 和你的 `staffId`（与 Web 工作台并行启用；如果只想单用钉钉，把 `channels.web.enabled` 设为 `false` 即可）：

```jsonc
{
  "$schema": "./state/config.schema.json",
  "channels": {
    "dingtalk": {
      "enabled": true,
      "clientId": "dingxxxxxxxxxxxx",
      "clientSecret": "你的真实ClientSecret",
      "cardTemplateId": "",
      "allowFrom": ["你的钉钉staffId"] // 支持 // 注释备注姓名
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

- **强烈建议个人部署在 `allowFrom` 中填入自己的钉钉 `staffId`**（不是姓名或手机号，可在钉钉管理后台通讯录成员详情页查看，或先发消息查看日志中的 `senderId`）。被放行的发送者可驱动具备文件与命令工具能力的助手；如需放行特定团队群内所有成员，可将群原生 `conversationId` 填入 `allowFromGroup`（`[]` 表示不放行，只有确需向应用可见范围内全员开放时才显式将 `allowFrom` 设为 `["*"]`；两项同时为空或填写空白项如 `[""]` 均会拒绝启动）。

### 4.3 重启服务并在手机钉钉开聊

```bash
pipiclaw restart
```

打开手机或桌面钉钉，顶部搜索框直接搜你的**机器人名称**发起私聊（或把它拉进研发群 **@它**）：
- 先发一句 `/status` —— 秒回状态报告即代表全链路打通！
- 现在你在钉钉交代的后台任务、记住的偏好和委派出的子代理，都会与桌面 **Web 工作台** 实时同步。

---

## 第 5 步：解锁进阶装备（按需选用）

到这里你已经完成了全部核心上手！接下来可以按需解锁完整能力：

### 🤝 1. 开箱内置侦察角色 & 一键挂载外部 Coding Agent
Pipiclaw 默认自带两个只读无 shell 侦察角色（`scout` 查本地代码/日志、`web-scout` 查联网官方文档），零配置即可直接委派。如果本机已安装并登录了 `claude`、`codex`、Cursor `agent`、Antigravity `agy` 或 `pi`，一条命令即可探测并按确认启用（**免重启热生效**）：

```bash
pipiclaw subagents list                          # 查看当前角色与本机已探测到的外部 CLI 模板
pipiclaw subagents init                          # 核对权限后交互式勾选启用外部角色
# 或直接指定模板名：pipiclaw subagents init claude-main codex-main codex-review
```

在 Web 工作台或钉钉发一句 `/subagents roles`，看到状态可用后就能直接委派：
> *"把导出模块重构为流式处理并补齐单测，在独立分支上交给 claude-main 完成，跑通测试后再让 codex-review 独立审查一遍 diff 把结论发我。"*

任务完成后，在 Web 工作台 **「任务」** 视图里即可零模型消耗审阅托管 Worktree 的 Side-by-Side Git Diff 与 `VERDICT` 结论。

> [!IMPORTANT]
> 外部 Coding Agent 作为独立本机 CLI 进程运行，不经过 Pipiclaw 内置命令与路径守卫（除只读的 `codex-review` / `pi-review` 外，示例模板默认开启自动执行参数）。详情请阅读[智能体委派指南](./sub-agents.md)。

### 🧩 2. 挂载外部 MCP 工具服务（`tools.mcp`）
如需连接 Playwright 无头浏览器、Linear、GitHub 或数据库等外部 MCP 服务，在 `~/.pipiclaw/config.jsonc` 中添加 `tools.mcp.servers`（支持 `stdio` 与 Streamable `http`，未配置时零开销）：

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
        }
      }
    }
  }
}
```

保存后发 `/reload`（或在 Web 工作台 **「Skills & MCP」** 视图点热重载）即刻生效并可查看实时状态灯。

### 🌐 3. 联网搜索与网页抓取（默认开箱可用）
`web_search` 与 `web_fetch` **默认已开启**（免 API Key 使用 DuckDuckGo）。导出 `PARALLEL_API_KEY`、`EXA_API_KEY`、`TAVILY_API_KEY` 或 `JINA_API_KEY` 会自动升级到对应搜索源并保留 DuckDuckGo 备源；如需换自建 SearXNG、单独设代理（或 `"direct"` 直连）或关闭联网，编辑 `~/.pipiclaw/config.jsonc` 的 `tools.web` 段后发送 `/reload` 即刻生效。

### 🛡️ 4. 后台常驻运维与体检
```bash
pipiclaw start    # 后台启动并等待就绪确认（日志写入 ~/.pipiclaw/state/logs/daemon.log）
pipiclaw status   # 查看 PID、运行时间、Web 工作台/钉钉状态与日志路径
pipiclaw doctor   # 一站式只读体检（配置、模型、代理、渠道、安全边界、MCP 与外部 CLI）
pipiclaw restart  # 优雅重启
pipiclaw stop     # 优雅停止
```

需要开机自启与崩溃自动拉起（7×24 生产服务器或 Mac mini）时，可使用 Linux `systemd`、macOS `launchd` 或 `pm2 start pipiclaw --name pipiclaw && pm2 save` 托管前台 `pipiclaw run`，详见[部署与运维指南](./deployment-and-operations.md)。*(注：若在纯 SSH 终端临时巡检，也可随时运行内置轻量命令行客户端 `pipiclaw tui`。)*

---

## 新手常见问题速查（FAQ）

<details>
<summary><b>Q1：开启 Web 工作台后启动时报 <code>127.0.0.1:8787</code> 端口已被占用怎么办？</b></summary>

说明本机已有其他程序占用了 `8787` 端口。打开 `~/.pipiclaw/config.jsonc` 的 `channels.webapi` 段，把 `"tcp": "127.0.0.1:8787"` 改为其他空闲端口（例如 `"127.0.0.1:18787"`）后重启 `pipiclaw restart`，浏览器改访问新端口即可。
</details>

<details>
<summary><b>Q2：为什么我在对话里问项目代码，助手却说当前目录是空的？</b></summary>

每个工位（Desk）默认工作目录是 `~/.pipiclaw/workspace/desk-default/`。有两种方式绑定你的项目仓库（设一次即持久生效，Web 工作台与钉钉共享）：
- **在 Web 工作台**：点击左侧栏工位下拉菜单 → **「配置工作目录…」**，填入项目绝对路径；
- **在聊天框**：直接发送 `/desk cwd /你的项目绝对路径`。

如果同时推进多个互不相干的代码仓库，在 Web 工作台侧栏点击 **「新建工位…」**（或发 `/desk new <新工位名> <项目绝对路径>`）即可为每个仓库建立独立工位。
</details>

<details>
<summary><b>Q3：钉钉里给机器人发消息没有反应，怎么排查？</b></summary>

按顺序检查这三项，99% 能立刻定位：
1. **看日志或先跑 `pipiclaw doctor`**：发消息时 `~/.pipiclaw/state/logs/runtime.jsonl` 有没有记录 `agent.turn.started`？如果完全没动静，回钉钉开放平台检查机器人是否选了 **Stream 模式**、且在 **版本管理与发布** 中点击了**发布**。
2. **看白名单 `allowFrom` / `allowFromGroup`**：检查 `~/.pipiclaw/config.jsonc` 中 `channels.dingtalk.allowFrom` 是否填了你真实的钉钉 `staffId`（填姓名或手机号无效），或群聊是否已将该群的原生 `conversationId` 加入 `allowFromGroup`（可在日志 `dingtalk.message.unauthorized` 中直接看到 `senderId` 与群聊 `conversationId`）。
3. **看卡片模板 ID**：如果填了 `cardTemplateId` 却报错，先把它改为空字符串 `""` 重启测试普通消息，确认对话跑通后再核对卡片模板变量名是否为 `content`。
</details>

<details>
<summary><b>Q4：远程打开 Web 工作台提示需要输入密钥，怎么创建或重置？</b></summary>

本机直连 `http://127.0.0.1:8787/` 免密钥；当从局域网、公网或经反向代理访问 Web 工作台时，需要一把 `pk_…` 登录密钥（磁盘仅在 `state/webapi/keys.json` 保存 SHA-256 哈希，不存明文）：
```bash
pipiclaw webapi key add web --all-desks            # 签发全工位登录密钥（仅授权 default 可省略 --all-desks）
# 如需重置或吊销（在线热生效，已登录浏览器会话在下一次请求立即失效）：
pipiclaw webapi key remove web && pipiclaw webapi key add web --all-desks
```
</details>

---

## 下一步去哪看？

- 🖥️ **[Web 工作台与接口手册](./webapi.md)**：深入了解 Web 工作台六大视图、任务 30 秒决策、Worktree Diff 审阅、远程鉴权与 SDK/触发器集成。
- 📘 **[交互与命令手册](./interaction-and-commands.md)**：掌握 `/steer`、`/followup`、`/stop`、`/desk`、`/tasks`、`/mcp` 等全套控场技巧。
- ⚙️ **[配置指南与速查](./configuration.md)**：一页搞懂 `~/.pipiclaw/` 下 3 个配置文件各自管什么与修改生效方式。
- 🛤️ **[事件与长程任务](./events-and-tasks.md)**：让助手在后台跨小时推进复杂工程、指标优化，或配置 Cron 巡检与入站 Webhook 触发器。
- 💡 **[使用杠杆（Leverage）](./leverage/README.md)**：进阶实战心法——如何把日常研发真正从“手拧扳手”升级为“自动车床”。
