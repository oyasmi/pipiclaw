# 快速上手指南（Quick Start）

> **适合谁**：第一次安装 Pipiclaw，希望在几分钟内顺畅跑通对话验证，并接入两大主力渠道（钉钉手机端、OpenAI Responses Web API）与外部 Coding Agent 的开发者。
> **读完你会得到**：一套开箱即用的个人 AI 研发助手——用轻量终端控制台 60 秒跑通验证、启用本机 Responses API、按需接入手机钉钉随时交办，且避开所有新手常见配置坑。

Pipiclaw 的两大主力渠道是**钉钉**（随时随地异步交办）与 **OpenAI Responses 兼容 Web API**（脚本、服务与自有客户端集成）；同时内置基于本机 Web API Socket 的轻量终端控制台 `pipiclaw tui`（小而精，适合开箱验证、本机/SSH 巡检与 `--print` 单次调用）。整套上手流程采用**渐进解锁**设计：**不需要先去钉钉建应用**，装好就能用终端控制台跑通并验证模型链路，再按需接入常驻 API、钉钉或外部 Coding Agent。

```mermaid
flowchart LR
    S1["1. 安装并配好模型<br/>(60 秒)"] --> S2["2. 终端控制台首轮验证<br/>(pipiclaw tui)"]
    S2 --> S3["3. 常驻服务与 Responses API<br/>(主力集成渠道)"]
    S3 --> S4["4. 接入手机钉钉<br/>(主力 IM 渠道 · 免公网 IP)"]
    S3 --> S5["5. 挂载 Claude/Codex 等<br/>(按需解锁)"]
```

<details>
<summary>💡 <b>不想手敲命令？复制这段话发给你本机的 Claude Code / Codex / Cursor，让它替你装好</b></summary>

```text
请帮我安装并初始化 Pipiclaw：

1. 检查 Node.js >= 22.19.0，不满足就停止并说明。
2. 执行 npm install -g @oyasmi/pipiclaw；权限失败时不要自行 sudo。
3. 运行一次 `pipiclaw auth status` 初始化 ~/.pipiclaw/（默认仅启用本机 Web API Unix Socket，不自动开 TCP 端口或签发密钥）。
4. 询问我要使用环境变量 API Key、自定义网关（写入 ~/.pipiclaw/models.json，内附示例），还是由我自己运行 `pipiclaw auth login` 登录订阅账号；不要编造缺失值。
5. 如果我要接入钉钉，逐项收集 clientId、clientSecret、我自己的钉钉 staffId（写入 allowFrom 白名单，防止全员驱动工具）以及可选的 cardTemplateId，写入 config.jsonc 的 channels.dingtalk 段并将 enabled 设为 true。
6. 配置完成后先询问是否启动。终端对话用 `pipiclaw tui --cwd .`；后台常驻服务用 `pipiclaw start`（或前台 `pipiclaw run`，默认仅开启本机 Web API Unix Socket；如需 HTTP 接口再显式配置 `channels.webapi.tcp` 并运行 `pipiclaw webapi key add`）。可用 `pipiclaw doctor` 一键体检。
7. 如实列出做过的操作、修改的文件、验证结果和仍缺少的信息，不要假装成功。
```

</details>

---

## 第 1 步：检查环境并安装（1 分钟）

Pipiclaw 运行在 **Linux / macOS**（Windows 请使用 **WSL2**），要求 **Node.js `>= 22.19.0`**：

```bash
node -v
# 确认输出 >= v22.19.0（若版本偏低，可用 nvm install 22 && nvm use 22 升级）

npm install -g @oyasmi/pipiclaw
pipiclaw --version
```

> [!TIP]
> 如果全局安装提示目录无写权限（`EACCES`），不建议直接 `sudo`，推荐使用 `nvm` / `fnm` / `volta` 管理用户态 Node.js，或配置用户级全局目录（`npm config set prefix ~/.npm-global` 并将 `~/.npm-global/bin` 加入 `PATH`）。

---

## 第 2 步：配置一个可用模型（三选一）

其实你现在直接敲 `pipiclaw tui`，程序也会自动初始化 `~/.pipiclaw/` 并弹出交互式模型登录引导。你也可以根据手头拥有的账号，从下面三种方式中**任选最顺手的一种**提前配好：

### 方式 A：交互式登录订阅账号或填写官方 API Key（最省心）

如果你有 **Claude Pro/Max**、**ChatGPT Plus/Pro（Codex）**、**GitHub Copilot**、**OpenRouter** 等订阅或官方 API Key：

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
   ```json
   {
     "providers": {
       "my-gateway": {
         "baseUrl": "https://gateway.example.com/v1",
         "api": "openai-completions",
         "apiKey": "$MY_GATEWAY_API_KEY",
         "models": [
           { "id": "my-chat-model" },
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

如果你习惯用环境变量管理内置供应商密钥（无需改写任何 JSON，会自动从当前可用模型中选取主力模型）：

```bash
export ANTHROPIC_API_KEY=sk-ant-...
# 或 OPENAI_API_KEY / GEMINI_API_KEY / DEEPSEEK_API_KEY / OPENROUTER_API_KEY 等
```

> [!NOTE]
> **服务器访问海外模型与网页需要走代理？**
> 只需设置 `export PIPICLAW_PROXY=http://127.0.0.1:7890`——它会同时代理大模型接口与内置网页工具，且日后接入钉钉时不会干扰钉钉国内直连。详见[配置指南：让大模型与网页工具走代理](./configuration.md#31-让大模型与网页工具走代理pipiclaw_proxy)。

---

## 第 3 步：用轻量终端控制台跑通首轮验证（3 分钟）

`pipiclaw tui` 是构建在本机 Responses API Socket 之上的轻量终端控制台，最适合用于初次安装验证、本机/SSH 快速巡检和 `--print` 单次调用。先用一行命令确认大模型链路已经彻底打通：

```bash
pipiclaw tui --print "只回复一句话：Pipiclaw 已就绪！"
```

看到回复后，进入你手头的任意一个代码仓库，用 `--here` 一键打开该仓库专属工位（或用 `--cwd .` 让默认的 `default` 工位直接指向当前目录）：

```bash
cd /path/to/your-project
pipiclaw tui --here
```

> **工位（Desk）与工作目录怎么理解？**
> 每个工位拥有独立的记忆、任务和绑定的项目目录：
> - 想为当前仓库建独立记忆与任务空间：直接用 `pipiclaw tui --here`（已有同目录工位会自动复用，没有则自动按目录名创建）；
> - 想让手机钉钉默认连接的 `default` 工位也操作这个仓库：用 `pipiclaw tui --cwd .`（或在聊天里发 `/desk cwd /项目绝对路径`）。只需设一次即持久生效！

进入对话界面后，推荐依次试一下这 **4 个小动作**，立刻体会它和普通命令行工具的区别：

1. **秒级查状态（不耗 Token）**：输入 `/status` 回车，查看当前生效的模型、思考档位与上下文占用；输入 `/help` 查看所有控制命令。
2. **读代码干真活**：发送 `帮我看一下当前项目的目录结构，用三句话总结核心入口在哪`。你会看到它实时展示工具调用进度并给出结论。
3. **中途实时纠偏（Steer）**：让它做一件稍微耗时的事（比如 `检查项目里最近 5 次 git 提交分别改了什么`），**趁它还在执行工具、没回复完时**，直接输入一句：`只用看最近 2 次就行，用表格输出` 并回车——它不会傻等跑完，而是在下一步立刻按你的新指示转向！
4. **跨会话记忆**：告诉它一句你的个人规矩，比如 `记住：在这个项目里跑测试一律用 npm test，不要直接调 jest`。退出终端（连按两次 `Ctrl-C` 或输入 `/exit`）再重进，或者发 `/memory list` 查看长期记忆。

---

## 第 4 步：启动后台常驻服务与本机 Web API（2 分钟）

在终端体验顺畅后，直接运行不带参数的 `pipiclaw` 即可启动**后台常驻服务（Daemon）**：

```bash
pipiclaw
```

你会看到清晰的中文启动看板：
- 本机 **Web API 已默认启用（仅本机 Unix Socket）**：不占用 TCP 端口，也不自动生成未请求的密钥。
- 此时打开**第二个终端窗口**：
  - 敲 `pipiclaw tui`：它会自动通过本机 Socket 连上刚才启动的常驻服务（不再重复起新进程），与后台共享同一个工位、记忆与长程任务！
  - 如需用 `curl` 或 HTTP SDK 调用：先在 `~/.pipiclaw/config.jsonc` 的 `channels.webapi` 段将 `tcp` 设为 `"127.0.0.1:8787"` 并重启 `pipiclaw`，再执行 `pipiclaw webapi key add dev` 创建一把密钥（写入 `state/webapi/keys.json`，**新增密钥无需重启服务立即生效**）：

```bash
curl http://127.0.0.1:8787/v1/responses \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer pk_替换成你的密钥" \
  -d '{
    "model": "pipiclaw",
    "store": false,
    "input": "你好！请列出你当前所在的工作目录。"
  }'
```

它兼容官方 **OpenAI Responses SDK**（Python / Node.js 改一行 `base_url="http://127.0.0.1:8787/v1"` 就能调，详见 [Web API 手册](./webapi.md)）。

---

## 第 5 步：免公网 IP 接入钉钉（5 分钟，手机随时派活）

想在地铁上、会议室里用手机随时给家里的开发机或云主机派活？Pipiclaw 使用钉钉官方 **Stream 长连接模式**——**不需要买域名、不需要公网 IP、不需要配内网穿透**，机器能上网就能连！

### 5.1 在钉钉开放平台创建机器人（避坑清单）

1. 登录 **[钉钉开放平台后台](https://open-dev.dingtalk.com/)**（若你没有企业组织，钉钉支持个人免费创建一个测试企业/团队，1 分钟即可开通）。
2. 进入 **应用开发 → 企业内部开发 → 钉钉应用 → 创建应用**，填个名字（比如 `我的研发助手`）。
3. 在左侧菜单点 **凭证与基础信息**，复制保存 **`Client ID` (AppKey)** 和 **`Client Secret` (AppSecret)**。
4. 在左侧菜单点 **添加应用能力 → 添加「机器人」**：
   - 完善机器人图标与简介；
   - ⚠️ **关键一步**：将 **消息接收模式** 切换为 **`Stream 模式`**（千万不要选 HTTP 模式）并保存。
5. ⚠️ **新手最容易漏掉的一步**：点击左侧 **版本管理与发布 → 创建新版本 → 保存并直接发布**（如果没发布版本，在钉钉客户端里是搜不到机器人的，或者发消息没有任何反应）。

> **可选加分项（单聊实时过程卡片与宽屏显示）**：默认无需任何卡片模板即可使用“收到消息附 `🤔思考中` 表情 + 普通 Markdown 清晰答复”。若希望单聊处理多步工具或长思考时按需弹出实时滚动过程卡（并在群主动发言 `sessionWebhook` 过期时用卡片承载真实 `@`），可在[钉钉卡片平台](https://open-dev.dingtalk.com/fe/card)新建一个 AI 卡片模板，放置一个绑定变量名为 `content` 的 Markdown 文本组件并发布，复制模板 ID 填入下方 `cardTemplateId`；若希望桌面端宽屏展示，还需按[钉钉宽屏卡片配置文档](https://open.dingtalk.com/document/development/configure-widescreen-cards)为该模板补充宽屏配置（Pipiclaw 默认传入 `autoLayout: true`）。想先跑通完全可以留空 `""`！

### 5.2 开启 `config.jsonc` 中的钉钉开关

编辑 `~/.pipiclaw/config.jsonc`，修改 `channels.dingtalk` 段里的 4 处（`enabled` 改为 `true`，填入真实的 `clientId`、`clientSecret`，并把 `allowFrom` 中的占位值替换为你自己的钉钉 `staffId`）：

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
      "tcp": null
    }
  }
}
```

- **强烈建议个人部署在 `allowFrom` 中填入自己的钉钉 `staffId`**（不是姓名或手机号，可在钉钉管理后台通讯录成员详情页查看，或先发消息查看日志中的 `senderId`）。被放行的发送者可驱动具备文件与命令工具能力的助手；如需放行特定团队群内所有成员，可将群原生 `conversationId` 填入 `allowFromGroup`（`[]` 表示不放行，只有确需向应用可见范围内全员开放时才显式将 `allowFrom` 设为 `["*"]`；两项同时为空或填写空白项如 `[""]` 均会拒绝启动）。

### 5.3 重启服务并在手机钉钉开聊

按 `Ctrl-C` 停掉刚才前台跑的 `pipiclaw`，重新启动：

```bash
pipiclaw
```

看到终端日志出现 `Connected and listening` 后：
- 打开手机或桌面钉钉，顶部搜索框直接搜你的**机器人名称**发起私聊（或把它拉进研发群 **@它**）；
- 先发一句 `/status` —— 秒回状态卡片即代表全链路打通！

---

## 第 6 步：解锁进阶装备（按需选用）

到这里你已经完成了全部核心上手！接下来可以根据日常习惯，花 1–2 分钟解锁它的完全体能力：

### 🤝 1. 开箱内置侦察角色 & 一键挂载外部 Coding Agent
Pipiclaw 默认自带两个只读无 shell 侦察角色（`scout` 查本地代码/日志、`web-scout` 查联网官方文档），零配置即可直接委派。如果你机器上已经装好并登录了 `claude`、`codex`、Cursor `agent`、Antigravity `agy` 或 `pi`，直接运行内置命令探测并按确认安装外部模板即可**免重启热生效**：

```bash
pipiclaw subagents list                          # 查看当前角色与本机已探测到的外部 CLI 模板
pipiclaw subagents init                          # 核对权限后交互式勾选启用外部角色
# 或直接指定模板名：pipiclaw subagents init claude-main codex-main codex-review
```

在钉钉或终端发一句 `/subagents roles`，看到状态可用后，就能直接交办重活了：
> *"把导出模块重构为流式处理并补齐单测，交给 claude-main 完成，跑通测试后再让 codex-review 独立审查一遍 diff 把结论发我。"*

> [!IMPORTANT]
> 外部 Coding Agent 作为独立本机 CLI 进程运行，不经过 Pipiclaw 内置命令与路径守卫（除只读的 `codex-review` / `pi-review` 外，示例模板默认开启自动执行参数）。详情请阅读[智能体委派指南](./sub-agents.md)。

### 🌐 2. 联网搜索与网页抓取（默认开箱可用）
`web_search` 与 `web_fetch` **默认已开启**（免 API Key 使用 DuckDuckGo）。如果你导出了 `PARALLEL_API_KEY`、`TAVILY_API_KEY` 或 `JINA_API_KEY`，Pipiclaw 会自动升级到对应搜索源并把 DuckDuckGo 设为故障备源；如需换自建 SearXNG、单独设代理（或 `"direct"` 直连）或关闭联网，编辑 `~/.pipiclaw/config.jsonc` 的 `tools.web` 段后在聊天框发送 `/reload` 即刻生效。

### 🛡️ 3. 后台常驻运行与启停管理
不想每次关终端窗口就断连？可以直接用内置命令在后台启停（日志写入 `~/.pipiclaw/state/logs/daemon.log`）：

```bash
pipiclaw start    # 后台启动并等待就绪确认
pipiclaw status   # 查看 PID、运行时间与日志路径
pipiclaw doctor   # 一站式只读体检（配置、模型、代理、渠道、权限与锁）
pipiclaw restart  # 优雅重启
pipiclaw stop     # 优雅停止
```

需要开机自启与崩溃自动拉起（7×24 生产服务器）时，可使用 `pm2 start pipiclaw --name pipiclaw && pm2 save` 或 `systemd` 托管前台 `pipiclaw run`，详见[部署与运维指南](./deployment-and-operations.md)。

---

## 新手常见问题速查（FAQ）

<details>
<summary><b>Q1：开启 `webapi.tcp` 后启动时报 <code>127.0.0.1:8787</code> 端口已被占用怎么办？</b></summary>

说明你本机有其他程序（例如 Cloudflare Wrangler 等）占用了 `8787` 端口。打开 `~/.pipiclaw/config.jsonc` 的 `channels.webapi` 段：
- 想换个端口：把 `"tcp": "127.0.0.1:8787"` 改成 `"127.0.0.1:18787"`；
- 只用钉钉和 `pipiclaw tui`、不需要 HTTP 接口：保持默认 `"tcp": null` 即可（`pipiclaw tui` 走本机 Unix Socket，不受关闭 TCP 影响）。
</details>

<details>
<summary><b>Q2：为什么我在代码目录里发消息，助手却说当前目录是空的？</b></summary>

每个工位（Desk）默认工作目录是 `~/.pipiclaw/workspace/desk-default/`。只需在聊天框发送：
```text
/desk cwd /你的项目绝对路径
```
或者从终端进入项目目录执行一次 `pipiclaw tui --cwd .`，该工位就会持久记住这个代码仓库路径（钉钉端和终端共享该工位目录）。如果你同时推进多个互不相干的代码仓库，直接在各个仓库目录下执行 `pipiclaw tui --here`（或在聊天里用 `/desk new <新工位名> <项目绝对路径>`）即可为每个仓库建立独立工位。
</details>

<details>
<summary><b>Q3：钉钉里给机器人发消息没有反应，怎么排查？</b></summary>

按顺序检查这三项，99% 能立刻定位：
1. **看终端日志**：发消息时 `pipiclaw` 终端有没有打印 `agent.turn.started`？如果完全没动静，回钉钉开放平台检查机器人是否选了 **Stream 模式**、且在 **版本管理与发布** 中点击了**发布**。
2. **看白名单 `allowFrom` / `allowFromGroup`**：检查 `~/.pipiclaw/config.jsonc` 中 `channels.dingtalk.allowFrom` 是否填了你真实的钉钉 `staffId`（填姓名或手机号无效），或群聊是否已将该群的原生 `conversationId` 加入 `allowFromGroup`（可在 `pipiclaw` 日志 `dingtalk.message.unauthorized` 中直接看到 `senderId` 与群聊 `conversationId`）。
3. **看卡片模板 ID**：如果填了 `cardTemplateId` 却报错，先把它改为空字符串 `""` 重启测试普通消息，确认对话跑通后再核对卡片模板变量名是否为 `content`。
</details>

<details>
<summary><b>Q4：如何创建或重置 Web API Key？</b></summary>

出于安全设计，首次初始化不自动生成密钥，且磁盘永不保存明文（只存 SHA-256 于 `state/webapi/keys.json`）。需要 HTTP 调用时，在 `config.jsonc` 开启 `channels.webapi.tcp`（如 `"127.0.0.1:8787"`）并执行：
```bash
pipiclaw webapi key add dev
# 如需重置已有密钥（运行中服务自动热加载，无需重启）：
pipiclaw webapi key remove dev && pipiclaw webapi key add dev
```
</details>

---

## 下一步去哪看？

- 📘 **[交互与命令手册](./interaction-and-commands.md)**：掌握 `/steer`、`/followup`、`/stop`、`/desk`、`/tasks` 等全套丝滑控场技巧。
- ⚙️ **[配置速查手册](./configuration.md)**：一页搞懂 `~/.pipiclaw/` 下 3 个配置文件各自管什么。
- 🛤️ **[事件与长程任务](./events-and-tasks.md)**：让助手在后台跨小时推进复杂工程，或设置零 Token 消耗的 Cron 定时巡检。
- 💡 **[使用杠杆（Leverage）](./leverage/README.md)**：进阶实战心法——如何把日常研发真正从“手拧扳手”升级为“自动车床”。
