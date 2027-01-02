<div align="center">

# Pipiclaw

**Web 工作台 × 钉钉双渠道驱动的全天候个人 AI 研发助手**

桌面在 **Web 工作台**审阅代码、把控全局，出门在**钉钉**随时交办跟进——让它记住你的项目约定，统筹大模型、外部 MCP 工具与 Coding Agent 在后台持续推进，带着验证证据向你交付。

<p>
  <strong>简体中文</strong> · <a href="https://github.com/oyasmi/pipiclaw/blob/master/README.en.md">English</a> · <a href="https://github.com/oyasmi/pipiclaw/blob/master/docs/README.md">完整文档</a>
</p>

<p>
  <a href="https://www.npmjs.com/package/@oyasmi/pipiclaw"><img src="https://img.shields.io/npm/v/@oyasmi/pipiclaw?color=2563eb&label=npm" alt="npm version"></a>
  <a href="https://github.com/oyasmi/pipiclaw/actions/workflows/ci.yml"><img src="https://github.com/oyasmi/pipiclaw/actions/workflows/ci.yml/badge.svg?branch=master" alt="CI status"></a>
  <img src="https://img.shields.io/badge/node-%3E%3D24.16.0-16a34a" alt="Node.js >= 24.16.0">
  <img src="https://img.shields.io/badge/platform-Linux%20%7C%20macOS%20%7C%20WSL2-64748b" alt="Platform">
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-AGPL--3.0-ea580c" alt="License: AGPL v3"></a>
</p>

**[为什么用它](#为什么用-pipiclaw) · [真实体验](#真实工作流体验) · [快速开始](#快速开始) · [核心能力](#核心能力) · [常用命令](#常用命令) · [常见问题](#常见问题) · [文档导航](#文档导航)**

</div>

---

## 为什么用 Pipiclaw

你手头可能已经有 **Claude Code**、**Codex CLI**、**Cursor** 或各类大模型订阅，但日常研发依然有三个明显的断层：

1. **出门活就停，回桌面又看不清全貌**：命令行工具绑死在终端里，人一离开就失去节奏；而只靠手机聊天框，面对多分支改动、实验指标和后台长任务又受限于纯文本带宽，很难快速审阅拍板。
2. **多工具来回倒手**：查日志用一个模型、写代码开 Claude Code、做 Review 切去 Codex、操作浏览器或工单系统又得手动衔接，上下文全靠人肉复制粘贴。
3. **每次重头交代背景**：新开一个会话，项目的目录约定、发布禁忌、个人偏好又要重新说一遍。

**Pipiclaw 把这些碎片收拢成一个真正属于你的全天候个人助手**：它常驻在你的开发机或服务器上，以 **Web 工作台**（浏览器高带宽桌面控制塔：多线程对话、30 秒任务决策、托管 Worktree 代码差异审阅、实验曲线与工位资产中心）和 **钉钉**（免公网 IP，随时随地手机交办与异步汇报）为两大主力渠道。**你可以只开 Web 工作台零门槛上手，也可以只用钉钉，或者双端同时在线、同源共享同一份记忆、任务与执行器。**

| 对比维度 | 普通聊天机器人 | 单个终端 Coding CLI | **Pipiclaw** |
|---|---|---|---|
| **触达与审阅带宽** | 手机可聊，但碰不到本机代码与工具 | 能改代码，但必须守在终端窗口前 | **Web 工作台高密度审阅 + 钉钉随时随地交办，双端同源** |
| **长耗时后台推进** | 单轮问答为主，超时即断 | 占用当前窗口，关掉或断网即停 | **独立后台任务通道 + 前台超时无损转后台，重启自动恢复** |
| **多工具与生态协同** | 单一模型孤立回答 | 各跑各的 CLI，手动搬运上下文 | **统一编排内置模型、外部 MCP 工具与 Claude / Codex / Cursor / Antigravity / Pi** |
| **跨会话长期记忆** | 换个窗口就忘，或靠脆弱关键词检索 | 仅限静态规则文件 | **自动沉淀长期记忆 + 按天工作日记 + 全文检索，可视可忘** |
| **失控接管能力** | 只能干等生成结束 | 在电脑前按 `Ctrl-C` | **Web 工作台一键接管，或钉钉随时 `/stop`、`/steer`、暂停任务与强杀进程** |

---

## 真实工作流体验

下面是 **Web 工作台 + 钉钉双渠道无缝接力** 的典型一幕：

```text
09:15  [地铁上 · 钉钉私聊]
你 ──▶ "把用户导出接口改成流式响应、补齐大文件单测，在独立分支上改完后让 codex-review 独立审查再发我。"

09:16  [后台建单推进 · 不占聊天]
助手 ─▶ 建立后台长程任务，拆解工作项，在隔离 Git Worktree 中拉起本机 claude-main 编码并跑测试。
       （与此同时，你依然可以在同一个钉钉窗口里正常问它别的线上问题，互不阻塞。）

09:32  [中途随时微调]
你 ──▶ "/tasks msg export-stream 记得兼容带 BOM 的 CSV 导出"（立即注入执行中的任务）

09:50  [回到工位 · 打开浏览器 Web 工作台]
助手 ─▶ claude-main 测试通过 → 自动拉起只读 codex-review 核查改动并给出 VERDICT: PASS。
你 ──▶ 在 Web 工作台「任务」顶部的待处理区一眼看到汇报，点开双栏 Side-by-Side Git Diff 审阅全部改动，
       确认无误后一键复制宿主机 git merge 命令合入主分支，全程不额外消耗模型 Token。
```

除此之外，你还可以用它做：

- **🖥️ 桌面高带宽审阅，手机零摩擦遥控**：在 Web 工作台同时盯多个对话线程、查看 `optimize` 实验优化曲线、追踪子代理实时日志、管理记忆与触发器；出门后无缝切回钉钉收回报、回提问、改方向。
- **⏰ 定时巡检 + 外部 Webhook 触发**：既能用 Cron + 本地脚本做**零 Token 前置过滤**的每日巡检（没变化不花一分钱），也能通过入站触发器接住 GitHub / CI / 监控告警，自动建单深入排查并推达通知。
- **🔀 把每份订阅与 MCP 工具用在刀刃上**：日常快问快答用高性价比模型；重型攻坚交给 `claude-*` / `codex-*` / `cursor-*` / `agy-*` / `pi-*`；再按需挂载 Playwright、Linear、GitHub、数据库等外部 MCP 服务，一站式调度。
- **🗂️ 多项目干净隔离**：默认所有入口共享 `default` 工位；需要把公司项目、个人副业或专项实验分开时，在 Web 工作台侧栏一键新建「工位」（或发 `/desk new`），各自拥有独立记忆、任务、事件与代码目录。

---

## 快速开始

按顺序只需几分钟：**安装并打开 Web 工作台（免配钉钉、本机免密钥）→ 按需接入钉钉（免公网 IP）→ 挂载外部 Coding Agent 与 MCP 工具 → 24 小时后台常驻**。（需要国内模型网关复制模板与钉钉后台逐项避坑清单？详见 **[快速上手指南（docs/quickstart.md）](https://github.com/oyasmi/pipiclaw/blob/master/docs/quickstart.md)**。）

<details>
<summary>💡 <b>偷懒捷径：复制这段话给你本机的 Claude Code / Codex / Cursor，让它帮你装好</b></summary>

```text
请帮我安装并初始化 Pipiclaw：

1. 检查 Node.js >= 24.16.0，不满足就停止并说明。
2. 执行 npm install -g @oyasmi/pipiclaw；权限失败时不要自行 sudo。
3. 运行一次 pipiclaw auth status 初始化 ~/.pipiclaw/。
4. 询问我要使用环境变量 API key、自定义 provider（写入 ~/.pipiclaw/models.json，内附示例），还是由我自己运行 pipiclaw auth login 登录订阅账号；不要编造缺失值。
5. 询问我要启用哪些渠道：
   - 桌面 Web 工作台（新初始化已默认开启本机回环 `channels.webapi.tcp: "127.0.0.1:8787"` 与 `channels.web.enabled: true`，本机直连 127.0.0.1 免密钥；如需远程或反向代理访问，再用 `pipiclaw webapi key add web --all-desks` 签发密钥到 `state/webapi/keys.json`）。
   - 开启钉钉：逐项收集 clientId、clientSecret、我自己的钉钉 staffId（写入 allowFrom 白名单）和可选的 cardTemplateId，写入 channels.dingtalk 段并将 enabled 设为 true。
6. 配置完成后先询问是否启动：用 pipiclaw start 后台启动（或前台 pipiclaw run），并用 pipiclaw doctor 做一次只读体检。
7. 如实列出做过的操作、修改的文件、访问地址、验证结果和仍缺少的信息，不要假装成功。
```

</details>

### 第 1 步：安装并打开 Web 工作台（免配钉钉，本机免密钥）

环境要求：**Node.js `>= 24.16.0`**（推荐最新 24.x 安全补丁版），支持 **Linux / macOS >= 13.5**（Windows 请使用 **WSL2**）。发布包已内置预构建好的 Web 工作台静态资源，无需额外前端依赖。

```bash
npm install -g @oyasmi/pipiclaw
```

配置模型并启动服务（全新初始化的 `~/.pipiclaw/config.jsonc` **默认已开启**本机回环 Web 工作台 `channels.webapi.tcp: "127.0.0.1:8787"` 与 `channels.web.enabled: true`，`autoTitle` 默认 `true`，无需手工改配置即可开箱使用）：

```bash
# 方式 A（最省心）：在交互式终端直接启动——首次运行若未配置模型会自动引导登录并直接输出访问地址
pipiclaw start

# 方式 B：提前通过交互式登录或环境变量配置模型后再启动
pipiclaw auth login              # 内置 40+ 供应商，支持订阅 OAuth 与官方 API Key
# 或：export ANTHROPIC_API_KEY=sk-ant-...
pipiclaw start                   # 后台启动并打印 http://127.0.0.1:8787/ 访问地址（前台调试用 pipiclaw run）
pipiclaw status                  # 查看运行状态、已启用渠道与日志路径
```

默认的 `~/.pipiclaw/config.jsonc` 中 Web 工作台已就绪（如需更改端口或关闭，按需修改即可）：

```jsonc
{
  "$schema": "./state/config.schema.json",
  "channels": {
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

打开浏览器访问 **`http://127.0.0.1:8787/`**，即可直接进入 **Pipiclaw Web 工作台** 开始对话、切换工位与管理后台工作！

- **本机直连零门槛**：在本机直接访问 `127.0.0.1` / `localhost` / `[::1]` 自动以本机身份直通工作台，**无需配置密钥**。
- **局域网 / 远程 / 反向代理访问**：将 `tcp` 改为对应地址（建议配 `tls` 或前置 HTTPS 反向代理），执行 `pipiclaw webapi key add web --all-desks`（仅授权默认工位可省略 `--all-desks`）签发密钥，在浏览器解锁页输入即可换取同源 `HttpOnly` 签名会话 Cookie；删除密钥后浏览器会话立即失效。
- **自定义模型网关 / 本地 Ollama**：直接参考自动生成的 `~/.pipiclaw/models.json` 内置 `_examples` 样例，或查看[配置指南](https://github.com/oyasmi/pipiclaw/blob/master/docs/configuration.md)。

### 第 2 步：按需接入钉钉（免公网 IP，双端同源）

得益于钉钉 **Stream 模式**，你的电脑或内网服务器只要能上网就能直连钉钉，无需公网 IP、域名或内网穿透：

1. 打开[钉钉开放平台](https://open-dev.dingtalk.com/)，创建一个**企业内部应用**，获取 **`Client ID`** 和 **`Client Secret`**。
2. 在应用中添加**机器人**能力，消息接收模式选择 **Stream 模式**并发布。
3. *（推荐）* 创建一个 AI Card 卡片模板并记录 **`Card Template ID`**，即可在私聊耗时任务时自动获得流畅的实时进度卡（如需桌面端宽屏展示，可参考[宽屏卡片配置文档](https://open.dingtalk.com/document/development/configure-widescreen-cards)，Pipiclaw 默认已开启 `autoLayout`）。

在 `~/.pipiclaw/config.jsonc` 中启用 `channels.dingtalk`（与 Web 工作台并行工作，共享全部工位记忆与后台任务；如果只想单用钉钉，把 `web.enabled` 设为 `false` 即可）：

```jsonc
{
  "$schema": "./state/config.schema.json",
  "channels": {
    "dingtalk": {
      "enabled": true,
      "clientId": "填入你的 Client ID",
      "clientSecret": "填入你的 Client Secret",
      "cardTemplateId": "填入卡片模板 ID（可先留空）",
      "allowFrom": ["填入你的钉钉 staffId"] // 支持 // 注释备注成员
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

- `clientId` 与 `clientSecret` 为必填项，`robotCode` 留空自动复用 `clientId`。
- 个人部署建议在 `allowFrom` 中填入自己的钉钉 `staffId`；如需按群放行特定团队群，可将群原生 `conversationId` 填入 `allowFromGroup`（`[]` 不放行，仅在确需向应用可见全员开放时显式设 `["*"]`）。

重启使渠道配置生效：

```bash
pipiclaw restart
```

现在打开手机或桌面钉钉，**直接私聊机器人**或拉入群聊后 **@它**，即可与桌面 Web 工作台无缝联动！

### 第 3 步：接入外部 Coding Agent 与 MCP 工具（可选）

#### 1. 侦察角色与外部 Coding Agent

新安装默认自带两个只读无 Shell 的内置侦察角色（`scout` 查本地代码与日志、`web-scout` 联网查官方文档），零配置即可委派。如果本机已安装并登录了 `claude`、`codex`、Cursor 的 `agent`、Antigravity 的 `agy` 或 `pi`，一条命令即可探测并按确认启用：

```bash
pipiclaw subagents list                          # 查看当前角色与本机探测到的外部 CLI 模板
pipiclaw subagents init                          # 核对权限后交互式勾选启用外部角色
# 或直接按名安装：pipiclaw subagents init claude-main codex-main codex-review
```

*(内置 14 份外部角色模板，涵盖 `claude-*`、`codex-*`、`cursor-*`、`agy-*`、`pi-*`、`glm-*` 与只读审查档 `codex-review` / `pi-review`，无需重启即可生效，详见[委派示例说明](https://github.com/oyasmi/pipiclaw/blob/master/examples/sub-agents/README.md)。)*

#### 2. 挂载外部 MCP 服务（`tools.mcp`）

如需连接 Playwright 浏览器、Linear、GitHub、数据库等外部工具，在 `~/.pipiclaw/config.jsonc` 中添加 `tools.mcp.servers`（支持本地 `stdio` 与远程 Streamable `http`，未配置时零开销）：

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

改完后在对话中发送 `/reload`（或在 Web 工作台的 **Skills & MCP** 视图点击热重载）即可生效，随时查看各服务实时状态灯。

> [!IMPORTANT]
> **权限提醒**：外部 Coding Agent 与外部 MCP 服务是独立进程/服务，**不经过 Pipiclaw 内置的命令与路径守卫**（除只读审查档外，外部写模板默认开启 CLI 自动执行参数）。启用前请了解[安全指南](https://github.com/oyasmi/pipiclaw/blob/master/docs/security.md)与[智能体委派边界](https://github.com/oyasmi/pipiclaw/blob/master/docs/sub-agents.md)。

### 第 4 步：托管为 24 小时后台服务（推荐）

内置守护命令满足日常本机后台运行，不再需要手工 `nohup` / `kill`：

```bash
pipiclaw start      # 后台启动（日志写入 ~/.pipiclaw/state/logs/daemon.log）
pipiclaw status     # 查看 PID、运行时长、Web 工作台/钉钉状态与日志路径
pipiclaw doctor     # 一站式只读体检（配置、模型、代理、渠道、安全边界与外部 CLI）
pipiclaw restart    # 优雅退出释放锁后重新启动
pipiclaw stop       # 优雅停止（超时未退可加 --force）
```

如需崩溃自动拉起与开机自启，建议在常开开发机、Mac mini 或云主机上用 `systemd`（Linux）、`launchd`（macOS）或 `pm2` 托管前台命令 `pipiclaw`（`pipiclaw run`）：

```bash
pm2 start pipiclaw --name pipiclaw && pm2 save
```

完整的 Linux `systemd`、macOS `launchd` 服务配置、环境变量隔离与排障方法见[部署与运维指南](https://github.com/oyasmi/pipiclaw/blob/master/docs/deployment-and-operations.md)。

---

## 核心能力

### 🖥️ 1. Web 工作台：高带宽桌面控制塔（零额外模型消耗）

内置自托管三栏响应式桌面工作台（零外部 CDN，支持浅色 / 深色 / 跟随系统主题），把对话与所有后台执行真相汇集在一处，查看与操控全程直连本地运行时、**不消耗任何模型 Token**：

- **多线程对话与工位管理**：侧栏支持多对话切换、置顶、重命名、全文检索与未读提醒；自由筛选与新建工位、配置代码目录；输入框左下角直切模型与思考档位、支持 `/` 命令补全、可折叠工具执行摘要、忙时插话纠偏（Steer）/ 排队 / 停止，以及拖拽上传图文与原生图片 Lightbox / 文件交付卡片。
- **长程任务 30 秒决策与只读代码审阅**：顶部自动置顶 **「需要处理」** 事项（行内直接回复任务提问、预算耗尽一键 `+10 步` / `+$2` 恢复、冻结任务一键接管到当前会话、卡顿直达日志）；结构化工作项与执行时间线带 `VERDICT` 徽标；内置严格只读的 **托管 Worktree Git Diff 审阅器**（Unified / Side-by-Side 双视图 + 一键复制宿主机 `git diff` / `git merge` 命令，绝不擅自改写主分支），以及交互式 **`optimize` 实验曲线**（点击任意 `kept` 节点直看当轮 Diff）与 **`compete` 多路候选横向对比**。
- **委派/作业监控与工位资产中心**：实时追踪运行中的子代理与后台作业（卡顿提醒、只读增量日志、运行中内置子代理实时插话、一键强杀与「带入对话继续跟进」）；集中管理 **记忆与日记**（分类浏览、观察期概览、一键彻底遗忘、按日阅读日记）、**事件与触发器**（定时任务与脱敏 Webhook `curl` 调试片段及历史时间轴）、**Skills & MCP**（`SKILL.md` 预览、MCP 状态灯与热重载）。
- **右侧多标签检视区**：支持同时停靠最多 8 个检视页签（Markdown / 工作区文件预览、Git Diff、实时运行日志、上下文与用量统计），独立 `.md` 文档支持一键新标签安全打开原文件。

### 📱 2. 钉钉移动渠道：免公网 IP 的全天候异步入口

- **随时随地收发与过程可视**：通过钉钉 Stream 长连接免域名直连，与 Web 工作台共享同一工位记忆与后台任务；收到消息立即贴 `🤔` 表情确认，单聊耗时操作按需弹出 AI Card 实时过程卡，生成的报告、图表、截图与压缩包直接以原生图片或附件送达手机。
- **忙时不干等，群聊不刷屏**：回复进行中直接发消息默认中途纠偏（`/steer`），或用 `/followup` 排队下一件事；群聊默认静默免弹过程卡，支持语义静默、主动群内发言并真实 `@` 成员、跨群投递文件附件，以及按群放行白名单（`allowFromGroup`）。

### 🛤️ 3. 后台长程任务、精进模式与事件/触发器

- **独立后台任务与四种模式**：复杂项目在专属后台通道跨小时推进、重启自动恢复，与聊天互不阻塞。除常规的 **标准任务**（`standard`）外，还内置 **指标优化**（`optimize`：独立 Git Worktree + 不可变边界校验 + 原子保留/回滚试验记录）、**多路择优**（`compete`）与 **持续演进**（`evolve`），全程受步数、花费、超时与连续报错自动熔断保护。
- **反应式异步推进**：前台耗时命令超时（默认 120s）自动无损晋升为后台作业继续执行；后台作业与委派结束后自动步间唤醒主助手，无需人工盯守或轮询。
- **定时事件 + 入站 Webhook 触发器**：既支持单次提醒、Cron 周期巡检与**零 Token 本地脚本前置过滤**（`preAction`），也支持通过入站触发器（`POST /v1/triggers/{desk}/{name}`，支持 HMAC-SHA256 验签、去重与冷却）接住 GitHub / CI / 监控告警，自动发起排查或后台任务。

### 🤝 4. 多智能体协同委派与轻量 MCP 工具生态

- **内外兼修的协作梯队**：主助手负责理解意图、维护上下文与最终验收；内置只读角色（`scout` / `web-scout`）开箱即用，支持 `fork` 继承近期上下文、中途回报、运行中纠偏与续聊；重型编码、测试与异构模型审查委派给本机 **Claude Code / Codex CLI / Cursor CLI / Antigravity CLI / Pi CLI**。
- **托管 Worktree 隔离与可靠恢复**：并行写任务自动分配独立 Git Worktree 并配合读写租约防踩踏；外部执行器支持多轮会话续接（`follow_up`）以及服务重启后的自动接管对账。
- **零缓存击穿的轻量 MCP 客户端**：挂载任意 `stdio` 或 Streamable HTTP MCP 服务时采用全进程懒连接池与按需发现代理机制——未配置时零开销，挂载再多外部工具也不会撑爆工具定义或击穿模型提示词缓存。

### 🧠 5. 透明、克制、可全文检索的分层记忆

- **长期记忆 + 工作日记 + SQLite FTS5 全文检索**：重要的项目规范与个人偏好按条落盘到 `memory/*.md`（写入前核验源锚点），新会话自动加载；阶段性进展归入按天 **工作日记**（`journal/`）；每个工位自动维护增量 **SQLite FTS5** 派生索引，秒级回溯跨会话历史对话、记忆、日记与归档任务。
- **观察期与彻底遗忘**：后台自动沉淀的新知先进入 30 天观察期；过时或错误条目可在 Web 工作台一键遗忘，或发送 `/memory forget <名称>` 物理删除并加入永久忽略名单，绝不在后续整理中死灰复生。

### 🛡️ 6. 随时一秒接管，数据 100% 归你

- **不经过大模型的硬控制面**：Web 工作台所有控制操作及 `/stop`、`/tasks`、`/subagents`、`/mcp`、`/status`、`/usage` 等斜杠命令均由本地运行时直接处理——**即使模型接口宕机或回复卡住**，也能瞬间查状态、停任务、强杀进程。
- **纯文本本地存储与务实安全守卫**：全部配置、记忆、任务说明、工作日记与花费账单都是 `~/.pipiclaw/` 下的纯文本文件，随时可读、可改、可用 Git 备份；内置「默认放行 + 极简高危黑名单」命令守卫、敏感路径守卫与可选 SSRF 网络守卫。

### 一张图看懂日常协作结构

```mermaid
flowchart LR
    subgraph Entry["双主渠道（可单开，也可双端同源协同）"]
        WEB["🖥️ Web 工作台<br/>（桌面浏览器控制塔）"]
        DT["📱 钉钉私聊 / 群聊<br/>（免公网 IP 移动入口）"]
    end

    subgraph Assistant["你的 Pipiclaw 助手"]
        CMD["⚡ 秒级可视化操控 & 斜杠命令<br/>（零模型消耗接管）"]
        CHAT["💬 多线程对话与智能路由"]
        TASK["🛤️ 后台长程任务 · 定时巡检 · 入站触发器"]
    end

    subgraph Desk["工位（Desk：默认 default / 按项目新建）"]
        MEM["🧠 长期记忆 · 工作日记 · 全文检索 · 项目目录"]
    end

    subgraph Workers["工具、MCP 与外部执行器"]
        LOCAL["🔍 内置工具与活体子智能体"]
        CLI["🛠️ Claude Code · Codex · Cursor · Antigravity · Pi"]
        MCP["🧩 外部 MCP 服务<br/>（Playwright · Linear · GitHub ...）"]
    end

    WEB & DT --> CMD & CHAT
    CHAT & TASK <--> Desk
    CHAT & TASK --> LOCAL & CLI & MCP
```

| 日常概念 | 一句话理解 |
|---|---|
| **双主渠道** | **Web 工作台**（桌面高带宽对话、审阅与控制塔）与 **钉钉**（随时随地手机交办与异步汇报），共享同一运行实例与状态。 |
| **频道（Channel）** | 你和助手说话的具体会话窗口（一个 Web 对话线程、一个钉钉私聊或群聊），各自对话上下文独立。 |
| **工位（Desk）** | 一套独立的工作空间（含长期记忆、日记、任务、事件与代码目录）。默认共用 `default` 工位；需要项目隔离时新建切换即可。 |
| **任务（Task）** | 交办给后台持续推进的复杂项目（支持标准、指标优化、多路择优、持续演进），不阻塞聊天，可在 Web 工作台可视化审阅与拍板。 |
| **事件与触发器** | 按时间自动唤醒的闹钟/Cron 巡检器，以及供外部 Webhook 调用的入站触发器，支持零 Token 脚本前置过滤。 |
| **委派与 MCP** | 助手调用的帮手与外部能力——包括内置子智能体、本机 Coding Agent CLI，以及按需发现的外部 MCP 工具服务。 |

---

## 常用命令

在 **Web 工作台**中，切换模型/思考档位、管理工位、审阅任务/Diff/委派/记忆/事件/MCP 均可直接点击界面完成；同时在 **Web 工作台**与 **钉钉**聊天框中都支持 `/` 斜杠命令（发 `/help` 看总表，发 `/help <命令名>` 看具体示例）：

### ⚡ 随时可用（由本地运行时秒回，即使助手忙碌或模型卡住也立即生效）

| 命令 | 你什么时候会用到它 |
|---|---|
| `/help [命令名]` | 查看命令总表或某个命令的具体示例（如 `/help tasks`） |
| `/status` | 一眼看清运行状态、当前模型、上下文占用、任务概况与运行中的后台活动 |
| `/stop` | 立即叫停当前正在生成的聊天回复（不影响后台长程任务与已派发委派） |
| `/steer <补充内容>` | 助手正在干活时，不等它停下就中途微调方向（忙时直接发普通消息默认即此效果） |
| `/followup <下一件事>` | 助手正忙时，把下一条请求排好队，等当前回复完整结束后再执行 |
| `/tasks [show\|msg\|adopt\|pause\|resume\|cancel...]` | 查看后台任务进度、向任务传话（`msg`）、接管汇报、暂停、追加预算恢复或取消任务 |
| `/subagents [list\|show\|output\|cancel\|roles]` | 查看正在跑的 Claude / Codex 等委派任务、看实时输出，或用 `cancel` 直接强行终止 |
| `/events <list\|show\|delete\|history>` | 查看已设定的定时提醒、周期巡检与入站触发器，检查历史或删除事件 |
| `/mcp [list\|show <名称>]` | 只读查看已配置的 MCP 服务连接状态、已发现工具数与环境变量提示 |
| `/desk [list\|new\|cwd\|bind\|archive\|unarchive]` | 查看工位列表、新建工位、设置工作目录或归档/恢复工位（`bind` 及修改 `cwd` 需空闲时执行） |
| `/usage [7d\|month]` | 查看当前工位与全局的 Token 消耗和账单花费明细 |
| `/context [detail]` | 查看发给大模型的系统提示词、工具开销与当前上下文缓存命中情况 |
| `/skills [list\|show <名称>]` | 查看已加载的可复用技能清单与正文 |
| `/new` | 清空当前聊天上下文，开启一段全新对话（长期记忆仍保留） |

### 🛋️ 空闲时可用（等当前这一轮回复结束后使用）

| 命令 | 你什么时候会用到它 |
|---|---|
| `/memory [status\|list\|show\|journal\|forget]` | 查看助手记住的规则、翻看某天的工作日记，或用 `forget` 彻底删除并屏蔽某条记忆 |
| `/model [模型名或关键词] [--default]` | 查看或按名称/子串切换模型（加 `--default` 保注释写入 `config.jsonc`） |
| `/thinking [low\|medium\|high\|cycle...] [--default]` | 调整模型的思考推理深度（加 `--default` 保注释写入 `config.jsonc`） |
| `/compact [保留重点说明]` | 当对话变长时手动压缩上下文，可顺带叮嘱“保留某某结论” |
| `/session` | 查看当前对话的消息轮数、工具次数与累计用量 |
| `/reload` | 修改技能、`config.jsonc`（含 MCP 增量重连）或角色文件后，免重启热加载并回显诊断 |

---

## 数据存在哪、怎么改配置

Pipiclaw 的所有配置与数据都集中存放在 `~/.pipiclaw/`（可通过环境变量 `PIPICLAW_HOME` 改到任意路径），换机器或备份只需复制这一个目录：

```text
~/.pipiclaw/
├── config.jsonc      # 统一主配置（模型、Web 工作台/钉钉渠道、MCP/联网/任务开关、安全守卫、日志；支持注释与离线 $schema 自动补全）
├── auth.json         # 模型登录凭据（通常由 pipiclaw auth login 自动维护）
├── models.json       # 自定义模型接口（OpenAI 兼容网关、本地 Ollama 等，按需编辑）
├── state/            # 运行状态（含远程访问密钥哈希、离线 config.schema.json、日志、媒体与用量）
└── workspace/        # 你的个人化资产：
    ├── SOUL.md       # 定制助手的性格、语气与回复习惯
    ├── AGENTS.md     # 跨项目通用的工作守则与红线要求
    ├── skills/       # 你沉淀的可复用工作流技能（同时支持读取 ~/.agents/skills/）
    ├── sub-agents/   # 启用的外部 Coding Agent 角色文件（默认自带内置 scout / web-scout）
    └── desk-default/ # 默认工位的长期记忆 (memory/)、工作日记 (journal/)、任务 (tasks/) 与事件 (events/)
```

细节随查随改，详见 **[配置指南与速查](https://github.com/oyasmi/pipiclaw/blob/master/docs/configuration.md)**。

---

## 常见问题

<details>
<summary><b>1. 必须配置钉钉才能使用吗？只用 Web 工作台可以吗？</b></summary>

**完全可以只用 Web 工作台。** 启用 `channels.web` 并配好模型后，在浏览器打开 `http://127.0.0.1:8787/` 即可体验完整的多线程对话、长程任务、Worktree Diff 审阅、委派监控与工位资产管理；日后随时再开启钉钉，两边会自动共享同一个工位与全部任务。
</details>

<details>
<summary><b>2. 接入钉钉或远程打开 Web 工作台需要公网 IP 吗？怎么保证安全？</b></summary>

- **钉钉**：采用官方 Stream 长连接模式，**不需要公网 IP、域名或内网穿透**，机器能上网即可直连。
- **Web 工作台**：默认监听本机 `127.0.0.1`，本机直连免密钥；若需局域网、公网或经反向代理远程访问，先用 `pipiclaw webapi key add web --all-desks` 签发高熵密钥并配置 TLS 或前置 HTTPS 反向代理，登录页解锁后换取同源 `HttpOnly; SameSite=Strict` 签名 Cookie，删除密钥后浏览器会话立即可被吊销。
</details>

<details>
<summary><b>3. 我把笔记本电脑合上盖子，它还能继续跑后台任务吗？</b></summary>

Pipiclaw 运行在你自己的机器上：如果笔记本合盖休眠，进程会随之暂停（唤醒后自动重连并恢复未完任务）。如果你想**24 小时全天候在手机和浏览器上随时使唤它**，建议部署在常开的台式开发机、Mac mini、家用服务器或云主机上。
</details>

<details>
<summary><b>4. 调用 Claude Code / Codex / Cursor 或外部 MCP 服务会额外收费吗？安全边界是什么？</b></summary>

Pipiclaw 本身不收取任何中转费用，直接调用你本机已安装并登录的 CLI 或你自行配置的 MCP 服务。
**安全边界请注意**：Pipiclaw 面向个人开发者（及小范围信任协作）自托管，不是多租户隔离平台。外部 Coding Agent 与外部 MCP 服务运行在当前系统账号权限下，**不经过 Pipiclaw 内置命令与路径守卫**；建议在专门的工作目录或独立系统账号下运行。详见[安全指南](https://github.com/oyasmi/pipiclaw/blob/master/docs/security.md)。
</details>

<details>
<summary><b>5. 联网搜索如何调整？如何升级版本？</b></summary>

- **联网搜索（默认已开启）**：默认使用免 API Key 的 DuckDuckGo；导出 `PARALLEL_API_KEY`、`EXA_API_KEY`、`TAVILY_API_KEY` 或 `JINA_API_KEY` 会自动升级并保留 DuckDuckGo 备源，也可在 `~/.pipiclaw/config.jsonc` 的 `tools.web` 段切换自建 SearXNG、设独立代理或设为 `enabled: false` 关闭。
- **版本升级**：执行 `npm install -g @oyasmi/pipiclaw@latest` 后运行 `pipiclaw restart` 即可，`~/.pipiclaw/` 下的所有配置、记忆与任务记录均完好保留。
</details>

---

## 文档导航

完整的用户手册位于 **[文档中心（docs/README.md）](https://github.com/oyasmi/pipiclaw/blob/master/docs/README.md)**，按场景即查即用：

| 你想做什么 | 对应指南 |
|---|---|
| ⚡ 从零安装、配模型（含国内网关）与钉钉避坑 | [快速上手指南（Quick Start）](https://github.com/oyasmi/pipiclaw/blob/master/docs/quickstart.md) |
| 🖥️ 掌握 Web 工作台操作、远程密钥鉴权与 SDK / 触发器接入 | [Web 工作台与接口手册](https://github.com/oyasmi/pipiclaw/blob/master/docs/webapi.md) |
| 💬 玩转私聊、群聊、AI Card、工位切换与斜杠命令 | [交互与命令](https://github.com/oyasmi/pipiclaw/blob/master/docs/interaction-and-commands.md) |
| ⚙️ 配置自定义模型、中转网关、网络代理、联网搜索与 MCP | [配置指南](https://github.com/oyasmi/pipiclaw/blob/master/docs/configuration.md) · [配置字段参考](https://github.com/oyasmi/pipiclaw/blob/master/docs/configuration-reference.md) |
| 🤝 接入与定制 Claude Code / Codex / Cursor / Antigravity / Pi | [智能体委派指南](https://github.com/oyasmi/pipiclaw/blob/master/docs/sub-agents.md) · [角色示例库](https://github.com/oyasmi/pipiclaw/blob/master/examples/sub-agents/README.md) |
| 📋 用好后台长程任务、指标优化、Cron 巡检与入站触发器 | [事件与任务](https://github.com/oyasmi/pipiclaw/blob/master/docs/events-and-tasks.md) |
| 🧠 管理长期记忆、工作日记、观察期与彻底遗忘 | [记忆管理](https://github.com/oyasmi/pipiclaw/blob/master/docs/memory.md) |
| 🧩 编写可复用 Skills 与了解内置工具及 MCP 能力边界 | [Skills 指南](https://github.com/oyasmi/pipiclaw/blob/master/docs/skills.md) · [内置工具总览](https://github.com/oyasmi/pipiclaw/blob/master/docs/tools.md) |
| 💡 进阶实践：如何真正把 AI 助手从“扳手”用成“车床” | [使用杠杆（Leverage）](https://github.com/oyasmi/pipiclaw/blob/master/docs/leverage/README.md) |
| 🚀 24 小时后台托管、备份迁移、权限守卫与故障排查 | [部署与运维](https://github.com/oyasmi/pipiclaw/blob/master/docs/deployment-and-operations.md) · [安全指南](https://github.com/oyasmi/pipiclaw/blob/master/docs/security.md) · [并发与容量](https://github.com/oyasmi/pipiclaw/blob/master/docs/scaling-and-concurrency.md) |

---

## 从源码构建与参与贡献

如果你想从源码本地构建（含 Web 工作台前端）、调试或参与项目开发：

```bash
git clone https://github.com/oyasmi/pipiclaw.git
cd pipiclaw
npm install && npm --prefix web install
npm run build && npm run build:web && npm run check && npm run test:web
```

源码架构、工程规范、行为评测和设计记录见[项目开发文档](https://github.com/oyasmi/pipiclaw/blob/master/dev-docs/README.md)。欢迎提交 Issue 与 Pull Request！

---

## 许可证

本项目基于 [GNU Affero General Public License v3.0 (AGPL-3.0)](./LICENSE) 开源。
