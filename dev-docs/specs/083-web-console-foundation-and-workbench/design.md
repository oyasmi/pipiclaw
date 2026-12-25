# 083 · Web Console 底座、双主渠道配置与核心交互工作台

| 字段 | 内容 |
| --- | --- |
| 状态 | 草案（待评审拍板后启动实施） |
| 日期与基线 | `2026-12-25`，基线 `9de12b42`（`0.9.8-beta.3`，紧接 Spec 082 双端口落地） |
| 前置基础 | `src/webapi/`（OpenAI Responses HTTP/WS/SSE、Keys Store、ConversationStreamHub）、`src/desk/`、`src/agent/`、`src/security/path-guard.ts` |
| 协同后续 | [Spec 084 · Web Console 后台编排、多路审阅与工位资产中心](../084-web-console-orchestration-and-review/design.md) |
| 范围 | 将 Pipiclaw 正式演进为**钉钉 + Web Console（`channels.web`）双主渠道并存**架构：三段式渠道配置、浏览器 `HttpOnly` 签名 Cookie 鉴权、打通 `WebApiTransport.sendMedia` 与安全文件/Markdown Serve、`/v1/console/*` 核心后端 API、以及基于 `React + Vite + TypeScript + Tailwind CSS + shadcn/ui` 的 Codex 级核心聊天与工位工作台 |

---

## 1. 背景、战略定位与核心决策

### 1.1 为什么从“钉钉主 + 极简审阅台”转向“完整 Web Console 双主渠道”

自项目启动以来，钉钉一直承担 Pipiclaw 的主力人机交互界面，`pipiclaw tui` 定位为本机轻量伴侣，`webapi` 服务于 SDK 与脚本。但随着 080/081 反应式编排与 082 入站触发器/MCP 落地，钉钉渠道的物理瓶颈已经成为制约个人生产力的最大天花板：

1. **交互带宽受限**：1,500 字回复硬截断、单聊过程卡 1KB/帧硬上限、无多线程侧边栏、无法自然切换 Desk 或同时盯多个会话，也难以流畅展示代码/长工具流/多图交付；
2. **个人上手门槛过高**：仅想使用 Pipiclaw 的个人用户仍需先注册钉钉企业内部应用、配置 Stream 回调与白名单，才能获得完整日常体验。

因此，Pipiclaw 的渠道定位正式升级为**双主渠道并存**：

- **Web Console（`channels.web`）**：当前与钉钉并行、稳定后**首推的主力桌面工作台**，对标 Codex App / DeepSeek Harness（`dsh`）Web 界面的高信息密度体验，原生承载 Pipiclaw 的全部能力（会话、Desk 工位、实时工具过程、忙时 Steer/Stop、图文双向交付、后台任务与资产管理）；
- **钉钉（`channels.dingtalk`）**：保留为可独立开关的主力移动异步渠道，与 Web Console 共享同一个工位（Desk）、同一份长期记忆与同一套后台任务车道，专注随时随地移动收发与汇报；
- **Web API（`channels.webapi`）**：底层统一编程与接入层，默认开启本地 Unix Socket（继续服务小而精的 `pipiclaw tui` 与本机脚本），开启 TCP 后同时为 OpenAI SDK、入站触发器与 Web Console 提供服务。

### 1.2 已拍板的关键设计约束

| 决策项 | 结论 |
| --- | --- |
| **三段式渠道配置** | `config.jsonc` 的 `channels` 下并列 `dingtalk`、`webapi`、`web` 三段，各自独立开关；`webapi` 默认开本地 socket，`dingtalk` 与 `web` 默认关闭；`channels.web` 复用 `channels.webapi` 的监听地址与 TLS |
| **前端技术栈** | 独立 `web/` 工作区：**React 19 + Vite + TypeScript + Tailwind CSS + shadcn/ui**（零外部 CDN，全本地打包为纯静态资产 `dist/web/`） |
| **Markdown 渲染分工** | ① **聊天气泡与快速预览**：Web Console 内置轻量 Markdown 渲染器（`marked` + `DOMPurify` + 代码高亮）；② **独立 `.md` 文档与长报告**：后端提供受鉴权与 `pathGuard` 保护的原生 `.md` 路径 HTTP Serve 端点，支持新标签直开供 `pipiview`（扩展可选 HTTP 域名权限后）出版级渲染，无插件时前端内置轻量渲染兜底 |
| **配置修改边界** | **本期不做全局配置可视化编辑**（`model` provider / `channels` / `security` / `tools.mcp` 等 `config.jsonc`/`models.json`/`auth.json` 编辑器留待远期）；仅保留聊天高频运行态切换（当前会话模型与思考档位切换，与 `/model`、`/thinking` 对等） |
| **分期拆解** | **Spec 083（本期）**：底座、鉴权、媒体/文件 Serve、核心会话与工位 API、Codex 风格核心聊天与工位工作台；**Spec 084（下期）**：后台任务车道全景、托管 Worktree Git Diff、`optimize` 实验曲线、委派/作业监控与工位资产中心 |

### 1.3 明确非目标

- 不在运行时引入第三个 `Transport` 实现或第二套消息队列（`channels.web` 挂载于 `WebApiTransport`/`WebApiServer`，会话复用 `webapi:conv_*`）；
- 不引入重型前端微服务/插件动态加载框架（借鉴 `dsh` 的布局几何、Cookie 鉴权、未读状态与纯展示层纪律，拒绝照搬 Cordis 动态模块加载器与几十个前端子包）；
- 不改变 `pipiclaw tui` 的“小而精伴侣客户端”定位，不破坏任何既有 `/v1/responses`、`/v1/conversations`、WebSocket 与 `/v1/triggers/*` 契约；
- 不做在线代码编辑器、不做浏览器内嵌 PTY 终端、不做多租户团队账号系统。

---

## 2. 总体架构与模块边界

### 2.1 架构分层与 DAG 合规性

Pipiclaw 维持严格的 12 层 DAG（`scripts/check-architecture.mjs`，`0/0/0` 基线、单文件 ≤ 900 行）。Web Console 的后端与前端边界如下：

```mermaid
flowchart TB
    Browser["浏览器 Web Console (React + Vite + Tailwind + shadcn/ui)<br/>dist/web/ 静态资产"]

    subgraph Server ["L11 src/webapi/ (复用现有 Fastify TCP/TLS 监听器)"]
        Static["console/static-web.ts<br/>GET / & /assets/* (仅 channels.web.enabled)"]
        Auth["console/auth-cookie.ts<br/>HttpOnly 签名 Session Cookie + Bearer 共存"]
        RespAPI["现有 OpenAI Responses / WS / SSE / Triggers<br/>(100% 零破坏兼容)"]
        ConsoleAPI["console/routes/*.ts<br/>/v1/console/* (Auth / Desks / Convs / Runtime / Media / Raw Files / SSE)"]
        MediaStore["console/media-store.ts<br/>state/webapi/media/ 持久化附件"]
        Port["console/port.ts<br/>WebConsolePort 窄接口 (L11 不依赖 L12)"]
    end

    subgraph Runtime ["L12 src/runtime/"]
        PortImpl["console-port.ts<br/>实现 WebConsolePort"]
        Core["DeskRuntime · ChannelRunners · ChannelIndex · Settings · Usage · TaskLane · Jobs · Runs · MCP"]
    end

    Browser <-->|"同源 HTTP / WS / SSE / Cookie"| Static
    Browser <-->|"同源 WS (/v1/responses) + SSE (/v1/console/events)"| RespAPI
    Browser <-->|"同源 REST + Cookie"| ConsoleAPI
    ConsoleAPI --> Auth
    ConsoleAPI --> MediaStore
    ConsoleAPI --> Port
    Port -.->|"L12 注入"| PortImpl
    PortImpl --> Core
```

**关键边界不变量**：
1. **L11 `src/webapi/` 绝不导入 `src/runtime/`**：所有跨运行时状态（`DeskRuntime`、活跃 `ChannelRunner`、`UsageLedger`、`TaskControl` 等）一律经 L11 定义的 `WebConsolePort` 接口由 L12 `src/runtime/console-port.ts` 注入（与 Spec 082 `TriggerIngressPort` 模式完全一致）。
2. **`web/` 前端工程与 `src/` 完全物理隔离**：前端源码与依赖位于独立目录 `web/`（独立 `web/package.json`），不参与根目录 `src/` 的 DAG/Knip 检查，也不引入任何 Node 运行期前端依赖；`npm run build:web` 输出纯静态产物至 `dist/web/`（随根目录 `package.json` 的 `"files": ["dist", ...]` 自动打入发布包）。
3. **热点文件严守 900 行红线**：`src/webapi/service.ts`（812 行）与 `src/runtime/bootstrap.ts`（~872 行）不再承载大段新增逻辑；所有 Console 逻辑落入 `src/webapi/console/*.ts` 与 `src/runtime/console-port.ts`。

---

## 3. 三段式渠道配置与启动守卫（`channels.web`）

### 3.1 `config.jsonc` 配置形态

在 `src/config/schema.ts` 的 `ChannelsConfigSchema` 中新增 `web` 分段，与 `dingtalk`、`webapi` 三足鼎立：

```jsonc
{
  "$schema": "./state/config.schema.json",
  "channels": {
    "dingtalk": {
      "enabled": false,
      "clientId": "your-dingtalk-client-id",
      "clientSecret": "your-dingtalk-client-secret",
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

**Schema 定义（`WebChannelSchema`）**：
- `enabled: boolean`（默认模板为 `false`，解析缺省为 `false`）；
- `additionalProperties: false`；**不新增任何数值调优旋钮**（Cookie 有效期、静态缓存策略、上传上限等全为代码常量）。

### 3.2 联合配置校验（Fail-Fast）与 `pipiclaw doctor`

在 `src/channel/config.ts`、`src/runtime/transports.ts` 与 `src/runtime/doctor.ts` 中执行统一联合校验：

1. **前置依赖**：当 `channels.web.enabled === true` 时：
   - 若 `channels.webapi.enabled !== true`：启动直接拒绝（`StartupRefusal`），提示：`开启 channels.web 必须同时启用 channels.webapi`；
   - 若 `channels.webapi.tcp` 未配置（为 `null` 或空）：启动直接拒绝，提示：`开启 channels.web 需要为 channels.webapi.tcp 配置监听地址（例如 "127.0.0.1:8787"），浏览器无法直接连接 Unix Socket`；
   - 若 `channels.web.enabled === false`（或省略）：**零静态路由注册、零 Cookie 密钥初始化、零 `send_media` 行为改变**。
2. **仅开 Web Console 无需钉钉**：`dingtalk.enabled: false` + `webapi.enabled: true` + `web.enabled: true` 是完全合法、开箱即用的主流部署组合。
3. **静态构建产物缺失保护**：`channels.web.enabled === true` 且 `dist/web/index.html` 不存在（例如源码开发态未构建前端）时，启动拒绝或给出清晰指引（`请先运行 npm run build:web 构建 Web Console 静态资源`），不静默返回 404 白屏。
4. **`pipiclaw doctor` 离线体检**：
   - 检查 `channels.web` 启用状态与 `channels.webapi.tcp` 的联合合法性；
   - 检查 `dist/web/index.html` 是否存在；
   - 若 `channels.web.enabled === true` 且 `state/webapi/keys.json` 尚无密钥，给出 `warn` 并提示 `运行 pipiclaw webapi key add web 签发浏览器登录密钥`；
   - 若 `webapi.tcp` 监听非回环地址且未启用 TLS，保留并强调非 TLS 环境下浏览器 Cookie 无法设置 `Secure` 的风险告警。
5. **启动就绪横幅**：当 `channels.web.enabled === true` 时，启动日志与 `pipiclaw start` / `pipiclaw status` 直接打印访问 URL（如 `http://127.0.0.1:8787/` 或 `https://.../`）。

---

## 4. 浏览器会话鉴权与安全边界（借鉴 `dsh` `browser-auth.ts`）

### 4.1 为什么必须引入 `HttpOnly` 签名会话 Cookie

浏览器打开 Web Console 面临四类无法携带自定义 `Authorization: Bearer` 头的原生请求：
1. 首次 `GET /` 与 `/assets/*` 页面加载；
2. 原生 `new WebSocket("ws(s)://.../v1/responses")` 握手；
3. 原生 `new EventSource("/v1/console/events")` 与 `/v1/conversations/:id/events`；
4. 聊天气泡 `<img src="/v1/console/media/...">` 及新标签直开 `/v1/console/desks/:desk/raw/cwd/docs/report.md`。

因此绝不在 URL Query 中传递 `pk_…`（避免泄漏至浏览器历史、代理日志与 Referer），而是实现**与现有 Bearer Key 严格绑定、可瞬时吊销的 Authority-Scoped `HttpOnly` Cookie**（`src/webapi/console/auth-cookie.ts`）。

### 4.2 签名 Cookie 协议与即时吊销机制

1. **持久化签名密钥**：首次启用 `channels.web` 时，在 `state/webapi/web-session.secret`（权限 `0600`，原子写）生成 32 字节随机密钥；daemon 重启后保持会话不掉线。
2. **Authority 隔离命名**：参照 `dsh` `browser-auth.ts`，Cookie 名称按当前请求 `Host` + 协议派生：`pipiclaw_web_<sha256(authority).slice(0,12)>`，防止同一主机不同端口实例互相覆盖 Cookie。
3. **Payload 与签名**：
   - Payload（JSON → Base64URL）：`{ v: 1, keyName: string, keyHashPrefix: string, authority: string, issuedAt: number, expiresAt: number }`（有效期默认 **30 天**，`keyHashPrefix` 为该 Key SHA-256 的前 16 hex 字符）；
   - 签名：`HMAC-SHA256(secret, body)`，格式 `v1.<body>.<sig>`，校验使用 `timingSafeEqual`；
   - 属性：`Path=/; HttpOnly; SameSite=Strict; Max-Age=2592000`，**仅当当前 TCP 监听器自身配置了 `config.tls` 时才附加 `Secure`**（绝不信任未验证的 `X-Forwarded-Proto`）。
4. **即时吊销不变量**：每次请求用 Cookie 恢复 `Principal` 时，按 `keyName` 从实时重载的 `resolveKeys()` 查找对应 `WebApiKey`，并核验 `key.sha256.startsWith(payload.keyHashPrefix)`：
   - 一旦部署者运行 `pipiclaw webapi key remove <name>` 或轮换该 Key，**所有已签发浏览器 Cookie 在下一次请求立刻失效（401）**，无需额外黑名单库！
   - 若该 Key 的 `desks` 白名单被修改，新权限立即实时生效。

### 4.3 鉴权路由与全栈防线

| 端点 | 方法 | 鉴权 | 行为 |
| --- | --- | --- | --- |
| `/v1/console/auth/login` | `POST` | 公开（带登录速率限制：每 IP 每分钟 ≤ 15 次） | 请求体 `{ key: "pk_..." }`；复用 `authenticate()` 校验，通过后 `Set-Cookie` 并返回 `{ principal: { name, desks }, expiresAt }`；失败返回 401（统一文案，不区分 Key 是否存在）；响应头含 `Cache-Control: no-store` |
| `/v1/console/auth/logout` | `POST` | 公开 | 下发 `Max-Age=0` 清空当前 authority Cookie，`Cache-Control: no-store` |
| `/v1/console/auth/session` | `GET` | 公开探针 | 返回 `{ authenticated: false }` 或 `{ authenticated: true, principal: { name, desks }, version, capabilities: { dingtalkEnabled, webEnabled } }`，`Cache-Control: no-store` |

**`WebApiServer` `onRequest` 鉴权升级规则**：
- **本地 Unix Socket**：保持原样，直接赋予 `LOCAL_PRINCIPAL`；
- **TCP 监听**：
  1. 若 `channels.web.enabled === true` 且为静态资源路径（`GET/HEAD /`、`/assets/*`、`/favicon.*`、SPA 客户端路由如 `/c/*`、`/tasks*`、`/desk/*` 等非 `/v1/` 路径）：直接放行静态 SPA 壳（零用户数据）；
  2. `POST /v1/triggers/*`：保持 Spec 082 既有路由级鉴权；
  3. `/v1/console/auth/*`：交由上述鉴权路由；
  4. 其余所有 `/v1/*`（含 `/v1/responses` HTTP/WS、`/v1/conversations/*`、`/v1/console/*`）：**优先校验 `Authorization: Bearer`，若无则（当 `channels.web.enabled === true` 时）校验已签名 Browser Session Cookie**；两者均无效则返回 401；
  5. **CSRF 防护**：当请求通过 **Cookie** 鉴权且为状态修改方法（非 `GET`/`HEAD`/`OPTIONS`）或 WebSocket Upgrade 时，强制校验 `Origin`（若存在）与 `Host` 同源，且 `Sec-Fetch-Site`（若浏览器发送）为 `same-origin` 或 `none`，否则拒绝返回 `403`（Bearer Header 请求不受此限，保持外部脚本/CORS 兼容）。

---

## 5. 出站媒体闭环（`send_media`）与安全文件 / Markdown Serve

### 5.1 打通 `WebApiTransport.sendMedia`

当前 `src/webapi/transport.ts` 将 `sendsMedia` 硬编码为 `false`，导致 Web API 会话无法像钉钉一样交付 Playwright 截图、图表或导出报告。Spec 083 将其彻底打通：

1. **开启门控**：`WebApiTransport` 仅在 `webEnabled === true` 时将 `sendsMedia` 设为 `true`（嵌入式 `pipiclaw tui` 无 `channels.web`，保持 `false` 零变化）。
2. **媒体存储（`src/webapi/console/media-store.ts`）**：
   - 存放目录：`state/webapi/media/`（权限 `0700`），索引记录 `state/webapi/media/index.jsonl`（进程启动加载，支持按容量/数量自动修剪，默认上限 **500 个文件 / 512 MiB**，优先淘汰最旧文件）；
   - `sendMedia(channelId, media)`：
     - 解析 `conversationId` 与归属 `owner`；
     - 校验源文件可读且体积 ≤ 20 MiB，计算 SHA-256，原子复制到 `state/webapi/media/<mediaId><ext>`（`mediaId = med_<24hex>`）；
     - 写入索引元数据 `{ id, conversationId, owner, fileName, kind: "image" | "file", mimeType, bytes, sha256, createdAt, relativeSourcePath? }`；
     - **流式/历史呈现（双兼容设计）**：
       - 若当前会话有活跃 `LiveResponse`，调用 `live.addAttachment(meta)` 在当前 Response 上登记结构化附件，同时追加一条标准 `ResponseOutputMessage`（`phase: "commentary"`，文本为可读摘要 `[附件: <fileName>]` 并附带 `pipiclaw_attachment` 扩展元数据于持久化快照），并通过 `ConversationStreamHub` 实时推送；
       - 若在回合外发出（如后台任务通过该频道交付），经 `store.persistCompletedResponse` 幂等落盘为独立完成响应并推送；
       - **对既有 OpenAI SDK 客户端**：只看到标准 `message` 项，100% 兼容不报错；**对 Web Console**：识别附件元数据，图片直接内联渲染并支持点击 Lightbox 放大，文件渲染为结构化交付卡片（含大小、下载按钮；若为 `.md` 额外显示「预览 / 在 PipiView 打开」）。
3. **媒体访问端点**：
   - `GET /v1/console/media/:mediaId`（可选 `?download=1` 触发 `Content-Disposition: attachment`）；
   - 严格校验 `canAccess(principal, meta.owner)`（越权统一返 404）；
   - 响应头强制：`X-Content-Type-Options: nosniff`、`Content-Security-Policy: default-src 'none'; sandbox`、`Cache-Control: private, max-age=86400, immutable`；对 `.svg`/`.html` 强制降级为 `text/plain` 或 `attachment`，杜绝同源 XSS。

### 5.2 工作区原始文件 / Markdown Serve 端点（为 `pipiview` 铺路）

为满足“Web Console 不必重造重型文档站，独立 `.md` 文件可直接由浏览器/PipiView 渲染”的核心诉求，设计路径语义友好的只读文件端点：

```text
GET /v1/console/desks/:desk/raw/:scope/*
```

- **`:scope` 仅允许两值**：
  - `cwd`：以该工位当前有效工作目录（`desk.cwd`，未设则为 `deskDir`）为根解析后续路径；
  - `desk`：以该工位状态目录（`workspace/desk-<desk>/`）为根解析后续路径（用于打开 `memory/*.md`、`journal/*.md`、`tasks/*.md`、`work/<taskId>/*.md`、`inbox/mcp/*`）。
- **为什么采用路径后缀型 URL（而非 `?path=...`）**：
  1. URL 天然以 `.md` 结尾（如 `/v1/console/desks/default/raw/cwd/dev-docs/architecture.md`），浏览器标签标题、另存为文件名、以及未来 `pipiview` 扩展可选 HTTP 域授权后的后缀匹配均开箱成立；
  2. Markdown 文档内的相对路径链接（`./diagram.png`、`../README.md`）经浏览器原生相对路径解析后，**自动落到同一端点并携带同一 `HttpOnly` Session Cookie**，图文与交叉引用天然连通！
- **严格安全四重护栏**：
  1. 校验 `principal` 对 `:desk` 具备访问权（`allowedDesks`），否则返回 403/404；
  2. 路径解码后拒绝空字节、`..` 越界，执行 `realpath` 确认位于对应 `scope` 根内；
  3. **强制调用 Pipiclaw 唯一读策略权威 `validateReadPath`（`src/security/path-guard.ts`）**：`~/.ssh`、`config.jsonc`、`auth.json`、`models.json`、`state/` 等敏感路径永远无法经此接口读出（拒绝并写入 `security.jsonl` 审计日志）；
  4. **防同源 XSS 响应头**：
     - `.md` / `.markdown`：`Content-Type: text/markdown; charset=utf-8`；
     - `.json` / `.jsonc` / `.jsonl` / `.yaml` / `.yml` / `.toml` / 源码 / `.txt` / `.log` / `.csv`：`Content-Type: text/plain; charset=utf-8`；
     - 光栅图片（`.png`/`.jpg`/`.webp`/`.gif`/`.bmp`）：对应 `image/*`；
     - **`.html` / `.htm` / `.svg` / `.xhtml`**：默认返回 `text/plain; charset=utf-8`（加 `?download=1` 触发下载），**绝不作为同源可执行文档渲染**；
     - 全部响应强制携带 `X-Content-Type-Options: nosniff` 与 `Content-Security-Policy: default-src 'none'; sandbox`（`sandbox` 对非脚本资源无害，彻底封死任何同源脚本执行可能），单文件体积上限 10 MiB。

---

## 6. 核心 `/v1/console/*` 后端 API 契约与 `WebConsolePort`

所有新增控制台 API 均归属 `webapi`，挂载于 `/v1/console/*` 独立前缀下，不修改任何现有 `/v1/responses`、`/v1/conversations` 字段与语义。

### 6.1 端点清单（Spec 083 核心集）

| 分组 | 端点 | 职责与语义 |
| --- | --- | --- |
| **鉴权与元信息** | `POST /v1/console/auth/login` · `POST /logout` · `GET /session` | Cookie 登录/登出、当前身份与渠道能力探测 |
| | `GET /v1/console/commands` | 返回 `BUILT_IN_COMMANDS` + `SESSION_COMMANDS` 元数据（供前端 `/` 命令面板与自动补全单源驱动，永不漂移） |
| **工位（Desks）** | `GET /v1/console/desks` | 列出当前 Principal 有权访问的全部工位（`name`、`cwd`、`archived`、`availability`、绑定会话数、活跃任务数、运行中作业/委派数） |
| | `POST /v1/console/desks` | 新建工位 `{ name, cwd? }`（复用 `DeskRuntime.create`，校验 `allowedDesks`） |
| | `PATCH /v1/console/desks/:desk/cwd` | 设置或重置工作目录 `{ cwd: string \| null }`（复用 `DeskRuntime.cwd` 忙态与写租约检查） |
| | `POST /v1/console/desks/:desk/archive` · `POST /unarchive` | 归档或恢复工位（`default` 不可归档） |
| **会话（Threads）** | `GET /v1/console/conversations` | 列出当前 Principal 可见的全部会话（支持 `?desk=&q=&limit=`），每项含 `id`、`title`（优先 `metadata.title`，次取首条用户消息摘要）、`desk`、`pinned`、`createdAt`、`updatedAt`、`turnPhase`（实时忙闲）、`unread`（结合服务端阅读态）、`lastPreview` |
| | `PATCH /v1/console/conversations/:id` | 更新展示元信息 `{ title?, pinned? }`（存入 `ConversationRecord.metadata`，纯展示层，绝不污染模型上下文） |
| | `POST /v1/console/conversations/:id/read` | 更新未读状态 `{ action: "read" \| "unread", throughResponseId? }`（持久化在 `state/webapi/read-state.json`，借鉴 `dsh` `SessionReadState`） |
| | `POST /v1/console/conversations/:id/bind-desk` | 将会话换绑到目标工位 `{ desk }`（复用 `DeskRuntime.bind`，忙时返回 409） |
| | `POST /v1/console/conversations/:id/new-session` | 开启新会话（复用 `/new` 逻辑：边界记忆反思 + 新建 session 文件 + 退役旧 runner） |
| | `POST /v1/console/conversations/:id/compact` | 手动压缩上下文 `{ instructions? }`（空闲时执行，忙时返 409） |
| | `POST /v1/console/conversations/:id/reload` | 触发会话资源热重载（Skills / `config.jsonc` / `tools.mcp` / `models.json` / `auth.json`），返回结构化诊断告警列表 |
| **模型与运行态** | `GET /v1/console/models` | 返回可用模型目录（`provider/id`、显示名、`reasoning`、`vision`、`contextWindow`）、全局默认模型/思考档位 |
| | `GET /v1/console/conversations/:id/runtime` | 返回当前会话的实时运行快照（当前模型、思考档位、fallback 冷却状态、`TurnPhase`、上下文占用与缓存统计、当前工位后台活动速览计数） |
| | `POST /v1/console/conversations/:id/runtime` | 切换模型与/或思考档位 `{ model?, thinking?, setDefault? }`（空闲时执行；`setDefault: true` 复用现有保注释原位写入 `config.jsonc`） |
| **可观测与文件** | `GET /v1/console/conversations/:id/context` | 结构化 `/context detail` 数据（系统提示词各分段单位数、工具 Schema 总单位与清单、Skills 清单、上一回合动态上下文、缓存命中率） |
| | `GET /v1/console/usage` | 结构化 `/usage` 数据（`?desk=&channelId=&mode=default\|7d\|month`，按类型/模型/频道分解） |
| | `GET /v1/console/media/:mediaId` | 下载/展示 `send_media` 附件 |
| | `GET /v1/console/desks/:desk/raw/:scope/*` | 受 `pathGuard` 保护的工作区/工位原始文件与 Markdown Serve |
| **全局实时事件流** | `GET /v1/console/events` | 控制台级轻量 SSE（每 25s 心跳）：推送 `conversation.updated`（标题/忙闲/新回复/未读）、`desk.updated`（创建/绑定/cwd/归档）、`runtime.notice`（供左侧栏与顶部状态栏零轮询实时刷新；Spec 084 在此同一流上扩展 `task.*`/`run.*`/`job.*`） |

### 6.2 `WebConsolePort` 窄端口设计（`src/webapi/console/port.ts`）

L11 定义契约，L12 `src/runtime/console-port.ts` 实现，确保零跨层违规：

```ts
export interface WebConsolePort {
  listDesks(allowedDesks?: readonly string[]): Promise<ConsoleDeskSummary[]>;
  createDesk(name: string, cwd?: string): Promise<CreateDeskOutcome>;
  setDeskCwd(desk: string, cwd: string | null): Promise<SetDeskCwdOutcome>;
  archiveDesk(desk: string): Promise<ArchiveDeskOutcome>;
  unarchiveDesk(desk: string): Promise<UnarchiveDeskOutcome>;
  resolveChannelDesk(channelId: string): { desk: string; deskDir: string; cwd: string } | undefined;
  bindChannelDesk(channelId: string, desk: string): Promise<BindDeskOutcome>;
  getConversationRuntime(channelId: string): Promise<ConsoleRuntimeSnapshot>;
  getConversationContext(channelId: string): Promise<ConsoleContextReport>;
  listAvailableModels(): Promise<ConsoleModelsCatalog>;
  updateConversationRuntime(
    channelId: string,
    patch: { model?: string; thinking?: string; setDefault?: boolean },
  ): Promise<ConsoleRuntimeSnapshot>;
  startNewSession(channelId: string): Promise<{ sessionId: string }>;
  compactSession(channelId: string, instructions?: string): Promise<{ summary?: string; tokensBefore?: number }>;
  reloadSession(channelId: string): Promise<{ warnings: string[] }>;
  getUsage(query: { desk?: string; channelId?: string; mode: "default" | "7d" | "month" }): Promise<ConsoleUsageReport>;
  resolveDeskPaths(desk: string): { deskDir: string; cwd: string; workspaceDir: string; appHomeDir: string } | undefined;
  getSecurityConfig(): SecurityConfig;
  getCapabilities(): { dingtalkEnabled: boolean; webEnabled: boolean };
  subscribeConsoleEvents(listener: (event: ConsoleGlobalEvent) => void): () => void;
}
```

**会话重用不变量**：`getConversationRuntime` / `listDesks` 等读方法坚持**只读零副作用**（对尚未活跃的会话绝不强行构造 `AgentRunner`，返回磁盘/默认配置投影即可）；仅当用户显式切换模型、查看 `/context` 或发送消息时才按需激活 `AgentRunner`。

---

## 7. 前端工程架构与视觉交互规范（`web/`）

### 7.1 工程结构与零 CDN 打包

```text
web/
├── package.json              # 独立前端依赖：react 19, vite 6, tailwindcss 4, @radix-ui/* (shadcn/ui), lucide-react, marked, dompurify, shiki (按需轻语言集)
├── tsconfig.json
├── vite.config.ts            # build.outDir = "../dist/web", base = "/", dev proxy -> http://127.0.0.1:8787
├── components.json           # shadcn/ui 规范配置（New York 风格，中性灰调，CSS 变量驱动）
└── src/
    ├── main.tsx              # 挂载入口 + 主题初始化（防首屏闪烁）
    ├── styles/
    │   ├── tokens.css        # 语义色板、圆角梯尺、Hairline、字号（浅/深双主题，借鉴 dsh + pipiview 排版）
    │   └── markdown.css      # 聊天气泡与预览面板排版样式
    ├── lib/
    │   ├── api-client.ts     # 类型化 fetch 封装（统一 401 -> 登录态回退、错误处理）
    │   ├── ws-client.ts      # 单一持久 WebSocket 管理器（response.create/steer/cancel + conversation.subscribe + 指数退避重连 + 游标补齐）
    │   ├── sse-client.ts     # 全局 /v1/console/events SSE 订阅
    │   ├── markdown.ts       # marked + DOMPurify 渲染器（含代码块复制、工作区文件路径链接识别）
    │   └── utils.ts          # cn() 等纯函数
    ├── store/                # 轻量 React 外部 Store（useSyncExternalStore / Zustand）：与传输层解耦，绝不把大流式文本塞入全局列表重渲染
    │   ├── auth-store.ts
    │   ├── layout-store.ts   # 三栏宽/折展/右侧面板 Tab 状态，持久化 localStorage
    │   ├── workspace-store.ts# Desks、Conversations 列表与未读状态
    │   └── chat-store.ts     # 当前会话消息树、流式 delta 增量合并、挂起 steer、草稿保留
    ├── components/
    │   ├── ui/               # shadcn/ui 标准原语（Button, Dialog, DropdownMenu, Command, Popover, Tabs, Tooltip, ScrollArea, Badge, Resizable, Sonner/Toast 等）
    │   ├── layout/           # ThreeColumnFrame, LeftSidebar, TopBar, RightInspector
    │   ├── auth/             # LoginUnlockView
    │   ├── desk/             # DeskSwitcher, CreateDeskDialog, DeskCwdDialog
    │   ├── chat/             # MessageTimeline, AssistantTurnView, ReasoningBlock, ToolCallGroup, AttachmentCards, Composer, SlashCommandMenu
    │   └── inspector/        # DocumentPreviewTab, ContextUsageTab, BackgroundSummaryStrip
    └── App.tsx
```

**构建与开发流**：
- 根 `package.json` 新增 `build:web`（`npm --prefix web run build`），`build` 在构建后端的同时支持独立或联合构建 `dist/web/`（CI 与发布脚本均包含 `build:web`）；
- 本地开发时 `npm --prefix web run dev` 启 Vite HMR（5173 端口），`/v1/*` HTTP/SSE/WS 全部代理至本地 `pipiclaw`（`127.0.0.1:8787`），秒级热更新；
- 生产环境 **0 外部 CDN 请求**（字体使用系统高清中英无衬线/等宽栈，图标全部打包自 `lucide-react`），离线局域网开箱秒开。

### 7.2 视觉几何与设计纪律（融合 `dsh` + Codex + `shadcn/ui`）

1. **三栏自适应骨架（借鉴 `dsh` `ui-layout`）**：
   - **左栏（Sidebar）**：宽度 264–420px 可拖拽（默认 280px），持久化于 `localStorage`，`⌘/Ctrl+B` 一键折叠；`<768px` 自动切换为平滑 Drawer；
   - **中栏（Main Stage）**：核心对话区，始终保护 **≥ 400px** 最小可读宽度，内容区居中最大阅读宽（约 820px），保持呼吸感；
   - **右栏（Right Inspector）**：默认折叠（0px，零干扰），打开时默认占 42% 视口宽（可拖拽 300px–70%），支持一键全屏；`<768px` 自动全屏抽屉覆盖；
   - **全局导航槽预留**：左侧栏顶部/底部保留清晰的视图切换位（Spec 083 默认「对话」，Spec 084 无缝挂入「任务」「委派与作业」「记忆」「事件与触发器」「Skills & MCP」），无需推翻布局重构。
2. **几何与层次原则（借鉴 `dsh` `ui-radius.md` & `dsh-client-ui-ux`）**：
   - 统一圆角尺度（`rounded-sm` 6px 徽章/小按钮、`rounded-md` 8px 标准控件与行项、`rounded-lg` 12px 卡片/代码块、`rounded-xl` 16px Composer 与弹窗），同心嵌套内圆角协调递减；
   - Chrome 与界面文案克制使用 **字重 ≤ 500**，靠灰阶明度（Foreground / Muted）与间距建立信息层级，避免视觉噪音；
   - 主题支持 **浅色（Paper 暖白中性灰）/ 深色（低对比护眼炭灰）/ 跟随系统** 三态切换，全部走语义 CSS 变量；
   - 反馈分寿命：瞬时成功/失败走根级 `Toast`（`sonner`），面板加载失败原地展示紧凑重试提示（绝不清空已展示数据）。

### 7.3 核心交互流细节（全面覆盖并超越钉钉能力）

1. **左侧栏：Desk 与会话线程管理**
   - 顶部 **Desk 选择器**：一眼看到当前过滤的 Desk（或「全部工位」）、工作目录路径与活跃任务数徽标；支持弹窗新建 Desk、修改/重置 `cwd`、归档/恢复；
   - **新建会话按钮（`⌘/Ctrl+N`）**：在当前选中 Desk 下即时创建会话并聚焦输入框；
   - **会话列表**：按最近活跃排序，置顶会话固定顶部；实时展示三态指示——**运行中脉冲点**（`TurnPhase !== "idle"`）、**未读蓝点**（后台唤醒或另一端消息抵达）、**异常红点**；支持快捷搜索过滤、重命名、置顶、删除（忙时删除给出清晰提示，与 `DELETE /v1/conversations/:id` 409 一致）。
2. **中栏顶部：高信噪比运行状态条**
   - 会话标题（单击可重命名）+ **绑定 Desk 徽标**（点击可切换绑定工位，忙时置灰并 tooltip 说明）；
   - **模型 & 思考档位选择胶囊**：下拉直接切模型（支持搜索筛选、显示 provider/contextWindow/看图能力）与思考档位（`off`–`max`），附「设为全局默认」勾选框；
   - **上下文占用胶囊**：迷你进度条 + 百分比（如 `34% · 缓存 88%`），点击在右侧展开详细 `/context` 与 `/usage` 面板；
   - **快捷操作菜单**：新建会话（`/new`）、压缩上下文（`/compact`）、热重载（`/reload`）、右侧栏开关。
3. **中栏对话流：清晰、克制、零闪烁**
   - **流式增量渲染**：单 WebSocket 连接监听当前会话；流式 delta 仅更新末尾活跃气泡（采用局部订阅，绝不触发历史消息整表重绘）；
   - **Thinking（推理过程）**：运行中实时流式展开紧凑滚动预览，完成后自动折叠为一行「已思考（用时）」可随时点开；
   - **Tool Calls（工具调用组）**：连续工具调用合并为紧凑时间轴卡片，每条复用 `describeToolCall` 风格的中文语义摘要（如 `读取 src/webapi/server.ts`、`调用 MCP playwright/browser_navigate`），显示 `⏳/✓/✕` 与耗时，点击展开参数与截断输出；`RecoverableToolError` 静默折叠或低调标注，不喧宾夺主；
   - **回合尾部交付附件卡片（借鉴 `dsh` `ui-deliverables`）**：
     - 图片附件直接渲染高清缩略图（点击 Lightbox 放大 + 下载）；
     - `.md` 附件或文本中提及的合法工作区 `.md` 文件路径卡片，提供双操作：**主点击在右侧轻量预览**，**次按钮「在 PipiView / 新标签打开原文件」**（直链 `/v1/console/desks/:desk/raw/...`）；
   - **后台主动唤醒与跨端同步**：后台作业完成、子代理回流、定时/入站 Trigger 触发或长程任务汇报通过 `ConversationStreamHub` 实时无缝追加到对应会话，同时若不在当前会话则点亮左侧栏未读圆点。
4. **底部 Composer：Codex 级输入体验**
   - 自适应多行文本框，支持草稿按会话自动暂存（切会话不丢输入）；
   - **多模态拖拽与粘贴**：支持拖放或 `Ctrl/Cmd+V` 粘贴多张图片与文件（≤ 10 张 / 20 MiB 客户端前置校验），发送前缩略图预览与单张移除；
   - **`/` 斜杠命令面板**：行首输入 `/` 自动弹出 `shadcn/ui Command` 浮层（数据源来自 `GET /v1/console/commands`），支持拼音/子串模糊过滤与回车补全/执行，完整保留老用户的斜杠命令肌肉记忆；
   - **忙时交互（对齐 080/081 语义）**：回合流式运行期间输入框**永不禁用**——发送按钮默认变为 **「插话引导（Steer）」**（可下拉切为「排入下一轮 Follow-up」），右侧配醒目 **「停止当前回合（Stop）」** 按钮（tooltip 明确提示“仅停当前聊天，不终止后台任务或外部委派”）。
5. **右侧检视面板（Spec 083 基础三件套）**
   - **文档预览页签**：展示当前选中的 `.md`/文本文件轻量预览 + 顶部「新标签直开原文件（供 PipiView 接管）」与「复制路径」按钮；
   - **上下文与用量页签**：展示 `/context detail` 分段柱状条、Prompt KV Cache 命中率、工具 Schema 预算条（`units / 3,000`）与 `/usage` 费用统计；
   - **后台活动速览**：展示当前工位活跃任务/委派/作业计数（Spec 084 点击直接进入深度面板）。

---

## 8. 回答七问与核心不变量

| 架构七问 | Spec 083 设计回答 |
| --- | --- |
| **1. 真相存在哪里？** | 会话与响应在 `state/webapi/conversations/`；Desk 与绑定在 `workspace/desk-bindings.json` 与 `desk.json`；附件在 `state/webapi/media/`；未读游标在 `state/webapi/read-state.json`；Cookie 签名密钥在 `state/webapi/web-session.secret`；UI 布局与主题偏好仅在浏览器 `localStorage` |
| **2. 重启后如何继续？** | Cookie 密钥持久化，重启后浏览器免重新登录；`WebApiStore` 启动恢复历史并标记中断响应；前端 WS 断线指数退避重连并用 `after` 游标补齐消息，SSE 自动刷新 baseline |
| **3. 并发时谁拥有写入权？** | 仍由 `ChannelQueue` 串行化单频道回合、`DeskRuntime` 串行化绑定/cwd 修改、`WebApiStore.writes` 串行化 JSONL 落盘；只读 Console 端点零写操作 |
| **4. 失败时如何停止？** | 登录限流（15 次/分/IP）；未配置 `webapi.tcp` 或缺 `dist/web/` 启动直接 fail-fast 拒绝；WS 慢消费超 32 MiB 断连保护；文件/媒体读写严格超时与体积上限 |
| **5. 花费如何受控？** | 所有左侧栏列表、`/status`、`/context`、`/usage`、文档 Serve、未读状态、模型列表均 **0 模型调用**；顶部栏实时展示上下文占比与今日花费 |
| **6. 行动凭什么被证明？** | 附件经 SHA-256 落盘；工具调用展示真实 `tool.start`/`tool.end` 事件与摘要；只读接口可由确定性 E2E 证明 0 provider 请求 |
| **7. 用户如何撤销或修复？** | 随时一键退出登录或 `pipiclaw webapi key remove` 即时吊销所有浏览器会话；随时关闭 `channels.web.enabled: false` 退回纯 API/钉钉；`pipiclaw doctor` 一键诊断配置与构建产物 |

### 关键不变量（INV）

- **INV-1（既有协议零回归）**：未开启 `channels.web` 时，OpenAI Responses HTTP/WS/SSE、Triggers 与 `pipiclaw tui` 行为 100% 不变；开启后所有既有 `/v1/responses` 与 `/v1/conversations` 契约仍 100% 兼容。
- **INV-2（配置联合守卫）**：`channels.web.enabled: true` 必须伴随 `channels.webapi.enabled: true` 且 `channels.webapi.tcp` 非空，否则启动明确拒绝。
- **INV-3（Key 吊销即 Cookie 失效）**：`pipiclaw webapi key remove` 后，由该 Key 签发的 `HttpOnly` Cookie 在下一次请求立即返回 401。
- **INV-4（防 CSRF 与同源 XSS）**：Cookie 写操作与 WS 强制同源校验；所有 `/media/*` 与 `/raw/*` 强制过 `pathGuard` / `owner` 校验并附 `X-Content-Type-Options: nosniff` + `CSP: default-src 'none'; sandbox`，绝不以可执行 HTML/SVG 同源输出。
- **INV-5（纯展示层与零副作用读）**：UI 重命名/置顶/未读状态绝不污染模型上下文或记忆；只读 Console 接口绝不提前唤醒 `AgentRunner` 或消耗模型 Token。
- **INV-6（零 CDN 与 0/0/0 架构纪律）**：`dist/web/` 100% 离线零外部网络请求；`npm run arch` 保持 `0/0/0`、所有 `src/` 文件 ≤ 900 行、`schemas/config.schema.json` 同步无漂移。

---

## 9. 分层改动地图

| 层 / 目录 | 文件 | 类型 | 职责 |
| --- | --- | --- | --- |
| L3/L4 配置 | `src/channel/config.ts`, `src/config/schema.ts`, `schemas/config.schema.json` | 修改 | 增加 `channels.web` 段与三段式联合校验 |
| L11 Console 底座 | `src/webapi/console/port.ts`, `auth-cookie.ts`, `read-state.ts`, `media-store.ts`, `files.ts`, `static-web.ts`, `events-hub.ts` | **新增** | `WebConsolePort`、签名 Cookie、未读阅读态、媒体存储、受控文件/Markdown Serve、静态托管、全局 SSE |
| L11 Console 路由 | `src/webapi/console/routes-auth.ts`, `routes-desks.ts`, `routes-conversations.ts`, `routes-runtime.ts`, `routes-files.ts` | **新增** | `/v1/console/*` 全套核心路由注册 |
| L11 WebAPI 接入 | `src/webapi/server.ts`, `transport.ts`, `store.ts`, `response-record.ts`, `response-state.ts` | 修改 | 挂载 Cookie 鉴权与 Console/Static 插件、`WebApiStore.listConversations`、`sendMedia` 附件流转 |
| L12 运行时装配 | `src/runtime/console-port.ts`（新增）, `src/runtime/transports.ts`, `bootstrap.ts`, `doctor.ts` | 新增/修改 | 实现 `WebConsolePort`、联合校验、启动 URL 输出、`doctor` 体检 |
| 前端 SPA | `web/*`（React + Vite + TS + Tailwind + shadcn/ui）→ `dist/web/` | **新增** | 登录解锁、三栏 Codex 主工作台、Desk/会话/模型/媒体/预览/上下文 |
| 脚本与文档 | `package.json`, `dev-docs/architecture.md`, `docs/webapi.md`, `docs/configuration*.md`, `docs/interaction-and-commands.md` | 修改 | `build:web` 脚本与双主渠道用户/架构文档 |

---

## 10. 验证与验收计划

1. **后端单测与路由测试**：
   - `test/web-channel-config.test.ts`：`channels.web` 联合校验（缺失 `webapi` / 缺 `tcp` 拒绝；无钉钉纯 Web 启动通过；`doctor` 告警）；
   - `test/webapi-console-auth.test.ts`：签名 Cookie 签发/验签/过期/跨 authority 隔离/**删除 Key 后 Cookie 即时 401**/CSRF 跨源写拒绝；
   - `test/webapi-console-files.test.ts`：`media-store` 越权 404 + 淘汰清理；`/raw/:scope/*` 路径穿越拒绝、`pathGuard` 拒绝 `config.jsonc`/`~/.ssh`、`.md` 返回 `text/markdown` + `sandbox` CSP、`.html`/`.svg` 强制降级不执行。
2. **后端确定性 E2E（`test/e2e/deterministic/web-console-core.test.ts`）**：
   - 真实 TCP Fastify 启动 `channels.web: { enabled: true }` + Mock Provider：
     - 用 `pk_…` 调 `/login` 拿 Cookie → 仅凭 Cookie 走完：创建 Desk → 创建会话 → 绑定 Desk → WS 发消息收流式回复 → 忙时 WS `response.steer` 改向 → 助手调 `send_media` 返回截图并经 `/v1/console/media/:id` 读取精确字节 → 读 `/raw/cwd/README.md` 与 `allowedDesks` 跨 Key 隔离验证 → 验证只读接口 0 provider 请求；
     - 独立校验：撤销 Key 后原 Cookie 立即 401；记录变异检查（移除 CSRF 或 `keyHashPrefix` 校验断言即红）。
3. **前端单测与无头浏览器 E2E**：
   - 前端组件测试（Vitest + jsdom）：消息时间轴增量更新、`/` 命令补全、忙时 Steer/Stop 状态切换、Markdown XSS 清洗（`DOMPurify` 剥离 `<script>`/`onerror`）；
   - Playwright 无头 Chromium E2E（对接真实 `pipiclaw` + Mock Provider）：完整走通登录页解锁 → 新建 Desk 与会话 → 发送消息流式渲染与折叠工具组 → 拖拽图片发送 → 接收 `send_media` 截图与 `.md` 附件右侧预览 + 核验「新标签打开原文件」URL → 切换深浅主题与折叠侧边栏 → 零外部网络请求（拦截并断言 0 个非 localhost 外部请求）与零 Console Error。
4. **全量门禁**：`npm run build:web && npm run check && npm run test:e2e`。
