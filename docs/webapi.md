# Web API

> **适合谁**：想从脚本、其他服务或自己的客户端里使用 Pipiclaw 的开发者和部署者。
> **前置阅读**：[配置指南](./configuration.md)（`config.jsonc`）、[安全模型](./security.md)。
> **读完你会得到**：如何打开 Web API、如何鉴权、每个端点和字段的取舍、与 OpenAI Responses 规范的映射，以及能直接运行的 Python / JS 示例。

Web API 连接自己的个人助手，供终端、脚本和实际客户端使用。它提供 OpenAI Responses-shaped 的已实现子集，不承诺完整实现或持续追齐上游协议。新增能力应说明真实客户端的需要、现有子集为何不足及维护成本。

Web API 与钉钉并列为 Pipiclaw 的**两大主力渠道**。它的形状是 **OpenAI Responses API**：用官方 `openai` SDK（Python、JS 等）就能连上，一次请求生成一个 Response。支持客户端重放历史、用 `previous_response_id` 接续响应，以及用 `conversation` 维护服务端会话。显式会话是一个频道，绑定工位并使用其记忆、任务和文件；不带会话标识的请求使用独立内存会话。

轻量终端控制台（`pipiclaw tui`）本身也是这个 API 的官方客户端，直接通过同一本机 socket 通信，保持小而精的定位。

## 默认配置与开关

首次初始化 `~/.pipiclaw/config.jsonc` 时，`channels.webapi` 段**默认仅开启本机 Unix Socket**（`tcp: null`，不占用 TCP 端口，也不自动生成密钥）：

```jsonc
{
  "$schema": "./state/config.schema.json",
  "channels": {
    "dingtalk": { "enabled": false, "...": "..." },
    "webapi": {
      "enabled": true,
      "socket": true,
      "tcp": null
    },
    "web": {
      "enabled": false
    }
  }
}
```

| 字段 | 初始模板值 | 说明 |
|---|---|---|
| `enabled` | `true` | 关闭时不加载任何 Web API 代码，也不监听 |
| `socket` | `true` | 在 `state/webapi/api.sock` 上监听本机 unix socket，权限 `0600`，目录 `0700`。**走 socket 不需要 key**：能打开这个文件的就是运行 daemon 的系统用户 |
| `tcp` | `null` | `"host:port"`（如 `"127.0.0.1:8787"`，IPv6 写 `"[::1]:8787"`），设为 `null` 或 `""` 关闭 TCP 监听。开启 TCP 后每个请求都必须带 key |
| `tls` | 省略（`null`） | `{ "cert": "/abs/cert.pem", "key": "/abs/key.pem" }` 或 `null`。可选。不配置时 TCP 是明文 HTTP（bearer key 明文过网络）：只适合本机回环、前置反向代理终止 TLS 或可信内网 |

> Bearer 访问密钥哈希独立存放在 `state/webapi/keys.json`（权限 `0600`），通过 `pipiclaw webapi key add|list|remove` 管理并在线热生效，绝不改写 `config.jsonc`。

至少要开一个监听（`socket` 或 `tcp`），否则拒绝启动。所有启动问题都会逐项列出并以非 0 退出，不会带着半截配置运行。

### key

```bash
pipiclaw webapi key add ci                          # 默认授权 default 工位；生成 key 只显示一次，只保存 SHA-256
pipiclaw webapi key add ops --desk default --desk lab
pipiclaw webapi key add web --all-desks             # 授权全部工位（可在 Web Console 创建和切换任意工位）
pipiclaw webapi key list
pipiclaw webapi key remove ci
```

- 本机直连回环地址（TCP 来源为 `127.0.0.1` / `::1`，`Host` 为回环地址，不含反向代理转发头 `X-Forwarded-For`/`Forwarded`/`X-Real-IP`，且非跨站浏览器请求）且未携带 `Authorization`/会话 Cookie 时，**自动跳过密钥校验并以 `local` 身份直接放行**（全工位可用，与本机 Socket 一致）；显式携带密钥或 Cookie 时仍按该密钥身份与工位权限校验，无效或已吊销凭据仍返回 `401`。
- key 形如 `pk_…`（256 位随机），用于局域网/远程、反向代理后访问或按工位隔离权限，请求头 `Authorization: Bearer pk_…`。
- `desks` 限定这把 key 能使用哪些工位（省略 `--desk` 时默认 `default`；传入 `--all-desks` 或 `--desk '*'` 时记录为 `["*"]` 表示全部工位，允许创建与切换任意工位）：限定工位时，新会话默认用第一个，访问或创建未授权工位会被拒绝（`desk_not_allowed`）。
- 一把 key 创建的会话和 Response，别的 key 看不到（返回 404）；本机 socket 视为 `local`，能看到全部；因此 TCP key 不能取名 `local`。
- 新增或删除 key 后，正在运行的 daemon **会自动加载生效，无需重启**。

## 连接

SDK 的 `baseURL` 设为 `http://127.0.0.1:8787/v1`（TCP），模型名固定写 `"pipiclaw"`。底层模型用 `/model` 命令切换，不是请求参数。

### Python

```python
from openai import OpenAI

client = OpenAI(base_url="http://127.0.0.1:8787/v1", api_key="pk_…")

# 1. 一次临时请求，一个答案（不持久化快照）
response = client.responses.create(model="pipiclaw", store=False, input="你好")
print(response.status, response.output_text)

# 2. 会话保留历史；工具调用以 mcp_call item 出现
conversation = client.conversations.create()
response = client.responses.create(model="pipiclaw", conversation=conversation.id, input="列出当前目录")
for item in response.output:
    print(item.type, getattr(item, "name", ""), getattr(item, "status", ""))

# 3. 流式事件
for event in client.responses.create(model="pipiclaw", conversation=conversation.id, input="再说一遍", stream=True):
    print(event.sequence_number, event.type)

# 4. 长任务用 background + stream；连接断了可以从最后看到的事件之后续流
stream = client.responses.create(
    model="pipiclaw", conversation=conversation.id, input="继续", background=True, stream=True
)
seen = response_id = None
for event in stream:
    seen = event.sequence_number
    if event.type == "response.created":
        response_id = event.response.id
    if seen >= 3:
        break  # 连接断开，工作继续
for event in client.responses.retrieve(response_id, stream=True, starting_after=seen):
    print(event.type)
print(client.responses.retrieve(response_id).status)

# 5. 会话里的内容，从旧到新
for item in client.conversations.items.list(conversation.id, order="asc", limit=5):
    print(item.type, getattr(item, "role", ""))
```

WebSocket 与 steering（回合进行中改变方向）：

```python
with client.responses.connect() as connection:
    connection.response.create(model="pipiclaw", input="开始一个长任务")
    running = None
    for event in connection:
        if event.type == "response.created" and running is None:
            running = event.response.id
            connection.send({"type": "response.steer", "previous_response_id": running, "input": "改成只回答一句话"})
        if event.type == "response.completed":
            print(event.response.output_text)
            break
```

被 steer 的 Response 以 `response.incomplete`（`incomplete_details.reason: "steered"`）结束，后续事件属于新的 Response，它的 `previous_response_id` 指向原来的那个。

### 浏览器前端（TCP）

浏览器可以直接通过 HTTP 调用 TCP 入口，包括 `stream: true` 的 SSE 流。服务端允许任意来源（`Access-Control-Allow-Origin: *`），支持无需 key 的 `OPTIONS` 预检，并允许预检请求中声明的请求头，包括 `Authorization`、`Content-Type` 和 SDK 自带的请求头。实际 API 请求仍必须携带 bearer key。

```js
const response = await fetch("http://127.0.0.1:8787/v1/responses", {
  method: "POST",
  credentials: "omit",
  headers: {
    Authorization: "Bearer pk_…",
    "Content-Type": "application/json",
  },
  body: JSON.stringify({ model: "pipiclaw", store: false, input: "你好" }),
});
const result = await response.json();
```

鉴权使用显式 bearer key，不使用 Cookie；前端不要设置 `credentials: "include"`。成功、错误及 SSE 响应都带 CORS 头，前端也能读取限流响应的 `Retry-After`。预检机制见 [Fetch 标准](https://fetch.spec.whatwg.org/#http-cors-protocol)。

### 内置 Web Console 工作台（`channels.web`）

若希望直接在浏览器使用 Pipiclaw 的完整桌面控制塔（包含 **对话、长程任务与 30 秒决策区、只读托管 Worktree Git Diff、`optimize` 实验曲线与 `compete` 多路对比、子代理委派与后台作业实时监控、记忆与日记、定时事件与入站触发器、Skills & MCP 状态板**，以及支持最多 8 个页签的右侧多标签检视 Dock），只需启用 `channels.web` 并复用 `channels.webapi.tcp`：

```jsonc
{
  "channels": {
    "webapi": { "enabled": true, "socket": true, "tcp": "127.0.0.1:8787" },
    "web": { "enabled": true }
  }
}
```

1. **本机直连免密钥**：在本机浏览器直接打开 `http://127.0.0.1:8787/`（或 `localhost:8787` / `[::1]:8787`）时，自动跳过密钥解锁并以 `local` 身份直达工作台（全工位可用；首次源码构建需先运行 `npm run build:web` 生成 `dist/web-ui/`）；
2. **远程 / 反向代理访问**：从局域网、公网或反向代理访问时，先运行 `pipiclaw webapi key add web --all-desks`（或省略 `--all-desks` 仅授权 `default` 工位）签发 `pk_…` 密钥，在登录页输入密钥即可换取同源 `HttpOnly; SameSite=Strict` 签名会话 Cookie（`Secure` 仅在配置 `channels.webapi.tls` 时附加；删除或轮换该密钥后，所有已签发浏览器会话在下一次请求立即 401 失效）；
3. **媒体与工作区原文件**：启用 `channels.web` 后 `send_media` 自动在 Web 会话生效，图片内联渲染并支持 Lightbox，文件可下载；工作区、任务契约、记忆、日记与委派产物经 `GET /v1/console/desks/:desk/raw/:scope/*`（`scope` 为 `cwd` 或 `desk`）提供，严格过 `pathGuard` 与 `CSP: default-src 'none'; sandbox` 防护，保留 `.md` 路径后缀与相对链接解析（支持内置预览与新标签直开供 `pipiview` 等浏览器 Markdown 扩展接管）；
4. **零模型消耗后台编排与审阅**：
   - **长程任务**：按注意力优先级置顶 **30 秒决策区**（行内回复 `task_ask`、预算暂停一键 `+10 步`/`+$2`/自定义恢复、冻结任务一键接管到当前 Web 会话并排空 `.delivery/`、卡顿告警直达日志），支持 `loop-log` 分页时间线、`VERDICT` 徽标、纯 SVG `optimize` 实验曲线（点击 `kept` 节点直看该轮提交 Diff）、`compete` 多路候选卡片对比，以及严格只读的托管 Worktree Git Diff（Unified / Side-by-Side 切换 + 复制宿主机 `git diff`/`git merge`/`git cherry-pick` 命令，不自动修改仓库）；
   - **委派与后台作业**：实时展示运行中与历史 Runs/Jobs，支持内部子代理运行中 Steer、一键取消、只读增量日志流（查看作业输出**绝不**推进 `modelCursor` 或吞掉完成唤醒）以及「带入对话继续跟进」；
   - **工位资产中心**：长期记忆健康统计与 Tombstone 遗忘、按日日记阅读、定时事件与脱敏入站 Trigger 面板（仅展示 `secretEnv` 变量名与脱敏 `curl` 片段，绝不暴露环境变量明文）及历史时间轴、Skills 来源/诊断预览，以及零网络建连的 MCP 实时状态灯与热重载；
5. **控制台扩展路由（`/v1/console/*`）**：提供 `/auth/{login,logout,session}`、`/commands`、`/desks`、`/conversations`、`/models`、`/conversations/:id/{runtime,context,bind-desk,new-session,compact,reload,read}`、`/usage`、`/media/:mediaId`、`/desks/:desk/raw/:scope/*`、`/desks/:desk/tasks*`（列表/详情/日志/Diff/`message`/`pause`/`resume`/`adopt`/`cancel`）、`/desks/:desk/runs*`、`/desks/:desk/jobs*`、`/desks/:desk/{memory,journal,events}*`、`/skills*`、`/mcp`（及 `/mcp/reload`）与 `/events`（复用单条 250ms 防抖全局 SSE），同源专用，不改变任何既有 `/v1/responses` 与 `/v1/conversations` 协议。

**工作台常用操作**

- 在左栏「对话」右侧新建对话，点「最近对话」旁的放大镜可按标题、工位或最近消息筛选。左栏工位选择器用来筛选，顶栏的工位按钮用于更改当前对话的绑定。
- 在输入框左下角切换模型和思考档位，输入 `/` 查看命令。点已折叠的执行摘要可以查看过程和工具输出。
- 在「任务」的「需要处理」分组里查看待办。宽屏下，选中任务的问题和回复框显示在详情顶部，其他任务仍可在列表直接回复。窄屏下，点标题进入详情，点「任务列表」返回。
- 点文档卡片在右侧预览，点路径可切换目录并输入其他相对路径。左栏底部的主题按钮切换深浅色，旁边的菜单可恢复跟随系统。

### JavaScript（走本机 socket，不需要 key）

```js
import { connect } from "node:net";
import OpenAI from "openai";
import { ResponsesWS } from "openai/resources/responses/ws";
import { Agent, fetch } from "undici";

const socketPath = `${process.env.HOME}/.pipiclaw/state/webapi/api.sock`;
const client = new OpenAI({
  apiKey: "local", // socket 上不检查，SDK 要求有一个值
  baseURL: "http://localhost/v1",
  fetch, // 必须用 npm 的 undici fetch：Node 内置的 fetch 不接受它的 dispatcher
  fetchOptions: { dispatcher: new Agent({ connect: { socketPath } }) },
});

const response = await client.responses.create({ model: "pipiclaw", store: false, input: "你好" });
console.log(response.status, response.output_text);

const ws = new ResponsesWS(client, { createConnection: () => connect(socketPath) });
ws.on("event", (event) => console.log(event.type));
ws.on("response.completed", () => ws.close());
ws.send({ type: "response.create", model: "pipiclaw", store: false, input: "你好" });
```

> `Node 的内置 fetch` 与 npm 的 `undici` 是两份实现，把后者的 `Agent` 交给前者会报 `invalid onRequestStart method`。

## 端点

| 端点 | 支持范围 |
|---|---|
| `POST /v1/responses` | 同步、`stream: true`、`background: true`、`background` + `stream` |
| `GET /v1/responses/{id}` | 读取；`stream=true&starting_after=N` 续流，只对以 `background: true, stream: true` 创建、且结束后 5 分钟内的 Response 有效 |
| `POST /v1/responses/{id}/cancel` | 只能取消 `background: true` 的 Response；重复调用是幂等的 |
| `GET /v1/responses/{id}/input_items` | `after`、`limit`（1–100）、`order` |
| `GET /v1/responses`（WebSocket 升级） | `response.create`、`response.steer`、`response.cancel`、`conversation.subscribe`、`conversation.unsubscribe`，支持 `stream_id` |
| `POST /v1/conversations`、`GET/POST /v1/conversations/{id}` | 创建（仅 `metadata`）、读取、改 `metadata` |
| `GET /v1/conversations/{id}/items` | `after`、`limit`、`order` |
| `GET /v1/conversations/{id}/events` | 会话级实时事件 SSE 流（可选 `after=<response_id_or_item_id>` 游标补发，每 25 秒心跳），实时推送该会话的后台唤醒流与主动通知 |
| `DELETE /v1/conversations/{id}` | 结束这个会话：解除它的工位绑定（工位不再为它做记忆维护、中断修复和任务投递），删除它的 Response 记录；工位里的会话目录作为历史保留。会话有排队或进行中的 Response 时返回 409（`conversation_busy`），先取消或等它结束。之后它的 id 和 Response id 都返回 404 |
| `POST /v1/triggers/{desk}/{name}` | 触发指定工位下 `events/{name}.json` 定义的入站事件触发器（`type: "trigger"`）；支持本机 Socket 免签直通、TCP Bearer Key（校验 `desks` 授权）或 raw-body `HMAC-SHA256` 验签，单次载荷上限 256 KiB |
| `GET /v1/models`、`GET /v1/models/{id}` | 只有 `pipiclaw` |

其他路径和方法（删除 Response、会话 item 的增删改、`/files` 等）返回 404。不再使用的会话请用 `DELETE` 结束：每个会话都是一个绑定到工位的频道，不删除就会一直留在绑定表里。

### 入站事件触发器端点（`POST /v1/triggers/{desk}/{name}`）

- **鉴权分流**：本机 Unix Socket 请求自动以 `local` 身份免签直通（可触发本机任一 `webapi` 或 `hmac-sha256` 触发器）；TCP 请求依据目标事件文件中的 `trigger.auth` 分流校验：
  - `auth: "webapi"`（默认）：要求 `Authorization: Bearer pk_…` 且该密钥被授权访问目标 `{desk}`；
  - `auth: "hmac-sha256"`：基于原始 HTTP 请求体字节与环境变量 `trigger.secretEnv` 做常量时间 HMAC-SHA256 比对（默认校验头 `x-hub-signature-256`，支持 `sha256=<hex>` 或裸 `<hex>`；未设置环境变量时 fail-closed 拒绝）。
- **响应状态码**：`202`（`status: "accepted"` 已入队/派发任务，或 `status: "filtered"` 被 `preAction` 零模型消耗静默过滤）、`200`（`status: "duplicate"` 命中去重窗口，或 `status: "cooldown"` 命中冷却期）、`401`/`403`（鉴权失败或无工位权限）、`404`（触发器不存在或工位未激活）、`413`（请求体超 256 KiB）、`429`（TCP 触发限流）。触发器定义与 `preAction` 过滤写法见 [事件与任务](./events-and-tasks.md)。

## 上下文管理

每个会话选择一种主要方式，客户端不需要 Pipiclaw 专用参数：

| 方式 | 本轮请求 | 行为 |
|---|---|---|
| 客户端管理历史 | 历史消息 + 本轮消息，不传两种标识 | 本次 input 是完整上下文，不自动继承其他请求 |
| 响应链 | previous_response_id + 本轮输入 | 接续指定已保存响应，支持从旧响应分支 |
| 服务端会话 | conversation + 本轮输入 | 服务端维护历史，同会话请求排队 |

```python
# 通用客户端：历史由客户端保存，角色无需过滤。
response = client.responses.create(
    model="pipiclaw", store=False, instructions="请用中文回答。",
    input=[
        {"role": "user", "content": "我正在修改登录模块。"},
        {"role": "assistant", "content": "需要排查哪个问题？"},
        {"role": "user", "content": "继续排查重定向。"},
    ],
)

# 响应链：保存不等于自动接续，第二轮显式引用第一轮。
first = client.responses.create(model="pipiclaw", input="检查登录模块。")
second = client.responses.create(model="pipiclaw", previous_response_id=first.id, input="接着检查重定向。")

# 服务端会话：只提交本轮输入，保存并复用 conversation.id。
conversation = client.conversations.create()
response = client.responses.create(model="pipiclaw", conversation=conversation.id, input="检查登录模块。")
```

`store` 默认 true，控制响应资源的保存、检索和后续引用；不负责自动关联请求。独立请求的 Response.conversation 为 null。`store=False` 的独立请求不保存聊天会话或响应快照，不自动提炼回放历史，结束后 retrieve/接链返回 404；它仍会执行明确要求的工具操作，审计和用量独立记录。脚本、健康检查或定时轮询这类不需要事后检索或接链的一次性请求，请显式传入 `store: false`，避免在 `state/webapi/standalone.jsonl` 中持续累积快照并增加启动内存占用。

显式 conversation 中只含 user 消息的 input（字符串或 message 数组都一样）是一个普通频道回合：带工位上下文和首轮记忆，识别斜杠命令，附件保存到工位，`instructions` 只叠加在本次生成上；含 assistant/system/developer 的 input 才作为上下文导入。显式 conversation 即使使用 store:false 也会保存会话 items，响应资源仍不可检索。background:true 要求 store:true。instructions 仅作用于当前生成及工具迭代，接链时不会继承，下一轮需要时再次传入。不要同时发送两种会话标识；显式会话中重复发送完整历史会将它们再次追加。

新的独立请求使用 key 的第一个授权工位（本机 socket 使用 default）；响应链接续原响应的工位并重新检查授权，保留文件、命令、搜索等工具及守卫；持久任务、事件、委派、后台 shell 和 WebSocket steering 需要显式 conversation。普通前台工具的文件修改不因 store:false 而回滚。无会话标识的字符串按模型输入处理，原生斜杠命令使用显式会话；TUI 已处理这一点。

## 请求字段

Pipiclaw 只接受它真能做到的参数；会改变行为的参数**按名字拒绝**，不会悄悄忽略。

| 字段 | 处理 |
|---|---|
| `model` | 必须是 `"pipiclaw"` |
| `input` | 字符串，或 user/assistant/system/developer 的 message 数组；用户支持 input_text/input_image/input_file，其余角色支持文本，assistant 可回放 output_text 和 phase |
| `conversation` | 会话 id 或 `{ "id" }` |
| `previous_response_id` | 不能和 `conversation` 同用；指向调用方可访问、已保存并结束的 Response，支持分支。指向会话里的 Response 时，上下文按那一轮结束时的会话重建（会话里命令的回复接续它之前的那一轮）；那段会话已不在服务端时返回 400，改用 `conversation` 或在 `input` 里重放历史 |
| 都没传 | 以本次 input 独立生成，不创建持久会话；Response.conversation 为 null |
| `stream`、`background`、`stream_options` | 支持；WebSocket 上不能出现 |
| `metadata`、`store` | 支持；store 默认 true，false 不保存可检索的响应资源；显式会话仍保存 items |
| `user`、`safety_identifier`、`prompt_cache_key`、`service_tier` | 接受并忽略（只是提示） |
| `instructions` | 支持字符串，仅作用于本次生成；不修改工作区根目录 AGENTS.md |
| `tools`、`tool_choice`、`parallel_tool_calls`、`max_tool_calls`、`prompt`、`text`、`reasoning`、`temperature`、`top_p`、`top_logprobs`、`max_output_tokens`、`truncation`、`context_management`、`include`、`moderation`、`access_programs`、`prompt_cache_options`、`prompt_cache_retention` | 不传或 `null` 可以，其他值拒绝：由 Pipiclaw 的 agent 配置决定 |
| 其他字段 | 拒绝（`unknown_parameter`） |

`input` 可包含历史 assistant 消息、system/developer 指令，以及 Pipiclaw 自己输出的 reasoning 摘要和 mcp_call。历史工具记录作为观察信息提供给模型，不会执行。客户端工具闭环（function_call_output）、item_reference 和加密 reasoning 等当前不支持，明确返回 400。

**图片和文件**只接受请求里带的数据：`input_image` 的 `image_url` 必须是 `data:…;base64,…`（≤10 MiB，最多 10 张），`input_file` 用 `file_data` 加 `filename`（≤10 MiB）；一个请求里所有附件解码后合计不超过 20 MiB，超出返回 400（`input_too_large`），其余的放到下一条消息里。`file_id` 和 http(s) 地址会被拒绝——前者需要 Files API，后者会让服务端替调用方去抓取任意地址。base64 在解码前先按长度估算，过大直接拒绝。文本里图片和文件的位置会被写成 `[图片N]`、`[文件N]`，和钉钉一致。作为上下文导入的 input（独立请求、响应链、含其他角色的会话 input）里，文件以 UTF-8 文本内联；PDF、Office 文档等二进制文件返回 400（`param` 指向该 `file_data`），请放在只含 user 消息的 conversation 里发送，文件会保存到工位供工具读取。

## 回合怎么变成 Response

- **忙碌时**同一会话的新请求状态是 `queued`，按到达顺序作为**独立回合**执行，开始时变为 `in_progress`；流式请求依次收到 `response.created`（queued）、`response.queued`、`response.in_progress`。队列满返回 429。
- **斜杠命令**（`/status`、`/tasks`、`/desk …`、`/new`、`/model`…）与钉钉的规则相同，回复是该 Response 的一条 `final_answer` 消息。文本形式的 `/stop`、`/steer`、`/followup` 返回 400：改用取消、`response.steer`，或直接再发一条消息。
- **工具调用**是 `mcp_call` item（`server_label: "pipiclaw"`，`arguments` 为 JSON 字符串，`output` 截断到 4000 字符）。选 `mcp_call` 是因为 `function_call` 表示"客户端执行"，语义不对；代价是这些工具并不是真的 MCP 工具。模型的推理是 `reasoning` item，回合中的说明是 `phase: "commentary"` 的消息，最终答案是 `phase: "final_answer"` 的消息，`output_text` 是所有最终答案的拼接。Pipiclaw 的扩展字段：`mcp_call` 失败时若有面向用户的措辞（守卫拒绝等）带 `pipiclaw_failure`——没有它的失败是模型自己会修正的观察，不必展示；运行时写的说明消息带 `pipiclaw_level`（`error` / `warning` / `notice`）。
- **增量流式输出**：`stream: true` 与 WebSocket 会实时推送文本增量（`response.output_text.delta`）与推理摘要增量（`response.reasoning_summary_text.delta`），并在消息段结束时发送 `done`。
- **usage**：`input_tokens` 含缓存读写，`cached_tokens` 是缓存命中；`reasoning_tokens` 恒为 0。
- **没有请求方的 Response 与实时推送**：任务汇报、定时事件、委派或后台作业完成的唤醒，会在所属会话里出现一个 `input_items` 为空的 Response。对于作业/委派完成唤醒（`awaited`），客户端既可用 `GET /v1/conversations/{id}/items?order=asc&after=<cursor>` 拉取，也可通过 `GET /v1/conversations/{id}/events`（SSE）或 WebSocket 发送 `{ "type": "conversation.subscribe", "conversation": "conv_..." }` 实时接收其 `mcp_call` 工具调用、文本增量与完成事件（与本连接自己发起的 `response.create` 自动去重）。**实时订阅与 `after` 游标回放遵循同一终态规则**：`completed` 对应 `response.completed`、`failed` 对应 `error` + `response.failed`、`incomplete` 对应 `response.incomplete`（保留 `incomplete_details`），`cancelled` 与非终态跳过；`push()` 仅在持久化首次提交成功时广播已提交快照（重复 `deliveryId` 幂等不重播，落盘失败不广播）。后台唤醒回合若整个回合都静默（`[SILENT]`）则不产生 Response、也不推送任何事件。会话 items 对游标客户端是追加序列：存在排队或进行中的 Response 时，排在它之后的 Response 的 items 要等它结束才出现，所以已读到的游标之前不会再插入新 item。
- **取消**：`background: true` 的 Response 用 `POST …/cancel`；同步或流式请求，**断开连接就是取消**。取消只作用于这一个 Response：排队中的直接移出队列，正在执行的只停止它自己的回合；同一会话里其他请求排队的 Response 照常执行（这一点与文本 `/stop` 不同，钉钉的 `/stop` 会清空该频道的聊天队列，后台任务仍继续运行）。对 background + stream 的 Response 取消时，流在已发出的事件之后直接结束，不发终态事件——结果看 cancel 的返回值或再 `GET` 一次。WebSocket 连接关闭时，它上面排队和进行中的 Response 都被取消。
- **steering 只在 WebSocket 上**（规范如此）。目标必须是本连接上创建、正在 `in_progress` 的 Response，失败时回 `response.steer.failed`，`error.code` 是 `response_not_found`、`response_not_active`、`response_already_completed`、`invalid_input` 或 `too_many_pending_steers`（每个 Response 最多 4 个未生效的 steer）。内部后台唤醒（`JOB`/`SUBAGENT`）与人工 `response.steer` 严格分离：内部唤醒不会触发 `steer.applied` 或拆出新的 Response，人工 steer 按精确 `ref` 匹配拆分；未能在当前回合生效且未被取消的人工 steer 会自动转交下一回合。这是对规范的扩展：官方 OpenAI 对会话绑定的 Response 不支持 steering，Pipiclaw 支持。
- **重启**：进行中的 Response 在重启后标为 `failed`（"服务重启，回合被中断"），**不会自动重跑**，因为它的工具可能已经产生了副作用。

## WebSocket

`GET /v1/responses` 升级为 WebSocket，客户端事件支持 `response.create`（字段同 HTTP，但不能带 `stream`、`stream_options`、`background`）、`response.steer`、`response.cancel`，以及可选的会话级实时订阅 `conversation.subscribe` / `conversation.unsubscribe`（回复 `conversation.subscribed` / `conversation.unsubscribed`，不发送时既有连接行为完全不变）。

- `stream_id`（1–64 个字母数字、`-`、`_`）把一条连接分成多个通道：同一通道内的 Response 先进先出，不同通道并行；服务端事件带同样的 `stream_id`。
- 每条连接最多 16 个进行中的 Response（多的排队）、32 个已受理未开始的请求且合计不超过 64 MiB（超出返回 `websocket_backlog_full`）、32 条命名通道、60 分钟（到点发 `websocket_connection_limit_reached` 后关闭，客户端重连即可）。
- 错误用规范的包络：`{ "type": "error", "status", "error": { "type", "code", "message", "param" }, "stream_id"? }`。

## 错误

HTTP 错误体是 `{ "error": { "message", "type", "param", "code" } }`，状态码决定官方 SDK 抛出的错误类：

| 状态码 | 场景 |
|---|---|
| 400 | 参数错误（`unknown_parameter`、`unsupported_parameter`、`unsupported_value`、`invalid_value`、`missing_required_parameter` 等），`param` 指向字段 |
| 401 | 缺少或无效的 key（`invalid_api_key`） |
| 403 | `Host` 不对，或工位不在 key 的 `desks` 内 |
| 404 | 资源不存在或不属于这把 key |
| 409 | 删除仍有排队或进行中 Response 的会话（`conversation_busy`） |
| 413 | 请求体超过约 30.7 MiB（20 MiB 附件的 base64 加 4 MiB 余量） |
| 429 | 限流或队列满，带 `Retry-After` |
| 500 / 503 | 内部错误 / 正在关机（关机时先拒绝新请求，已在执行的 Response 在宽限期内照常完成并送达，之后才断开连接） |

`message` 是英文，并说明下一步该怎么做。

## 安全

- **一把 key 的权限等于宿主机上的 shell 权限**（agent 有 `bash`，受[安全模型](./security.md)的路径和命令守卫约束）。给它的人要和给 shell 的人一样可信。本机 socket 的访问范围等于运行 daemon 的系统用户。
- 因此 key 的 `desks` 是**作用范围，不是隔离边界**：它决定这把 key 的会话绑到哪些工位、`/desk bind` 能去哪里，但 agent 的 `bash` 和文件工具仍能读写宿主机上运行账号可达的一切，包括其他工位。需要真正隔离的调用方，应运行在单独的系统账号和 app home 下。非 loopback 地址不配 TLS 时，daemon 每次启动都会在日志里给出警告。
- 首次初始化仅监听本机 socket（不开启 TCP）。显式配置 `tcp` 为回环地址（如 `127.0.0.1:8787`）时外部机器无法直连；非 loopback 且不配 `tls` 时是明文 HTTP，key 会明文过网络——只在 TLS 由前置反向代理终止、或可信内网中这样用。
- 允许带 `Origin` 头的请求（包括 WebSocket 升级）；HTTP 支持任意来源的 CORS，允许浏览器前端直接调用。loopback TCP 仍校验 `Host`，防 DNS rebinding。
- `OPTIONS` 预检无需 key，不访问业务数据；实际请求在读请求体**之前**鉴权，失败直接 401。key 只存 SHA-256，比较是常量时间的。
- 限制：附件合计 20 MiB、请求体约 30.7 MiB、单个请求 30 秒内接收完、最多 64 个连接、TCP 上每把 key 每分钟 300 次。
- 限流按 key 计数，在鉴权之后、读请求体之前生效；不按来源 IP，因为在反向代理后面所有请求都来自代理的地址。没带有效 key 的请求直接 401，不计入限流，所以暴露到公网时请在反向代理上按来源 IP 限流（例如 nginx `limit_req`）。
- 审计：每个请求（主体、方法、路径、会话、状态码）和每次鉴权失败（来源、原因）都写进安全审计日志；日志里没有 key、请求体或输出。

## 已知限制

- 不支持客户端工具（`function_call_output`）、结构化输出、Files API、加密 reasoning 回放。
- 显式会话及 store:true 的响应一直保留，没有保留期和清理；独立 store:false 请求仅在运行时内存中保留到清理窗口结束。
- 一个会话同一时刻只有一个回合在跑；同一个会话的并发请求排队，不并行。
- 重启不接续进行中的回合，也不重放已断开的非 background 流。
