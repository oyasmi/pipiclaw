# 077：钉钉群主动发言与真实 `@` 成员

| 字段 | 内容 |
| --- | --- |
| 状态 | 已实施 |
| 日期 | 2026-12-10 |
| 前置 | [061 渠道层与 Web API](../061-channel-plane/design.md)、[064 任务车道](../064-task-lane/design.md)、[065 个人交付聚焦](../065-personal-delivery-focus/design.md)、[069 Prompt 体系与渐进加载](../069-prompt-cache-and-playbooks/design.md)、[070 工具人体工学与供给边界](../070-tool-ergonomics-and-exposure/design.md) |
| 范围 | 为 Pipiclaw 增加统一、简洁的群聊主动发言与真实 `@` 成员能力，覆盖钉钉私聊、钉钉群聊、终端 TUI、定时事件与长程任务（TaskLane）全入口 |

---

## 1. 要解决的问题

Pipiclaw 当前在钉钉群聊中只能被动响应消息（在原群内回复），且无法真正 `@` 指定成员。实际高频协作场景包括：

1. **群内代为通知并 `@` 成员**：在同时有 Pipiclaw 和同事（如张三）的群里说“帮我跟张三说，我的发布已经到预发了，可以进行联调”，需要 Pipiclaw 发出的消息能触发钉钉真实的 `@张三` 高亮与提醒。
2. **跨入口主动去群里说话**：在钉钉私聊、终端 `pipiclaw tui`、定时事件或后台长程任务（TaskLane）中，主动向某个已知群发消息（`@` 或不 `@` 成员），例如发布/巡检/长程任务完成后主动去研发群播报并 `@` 负责人。

### 1.1 当前源码与钉钉 API 瓶颈

| 现象 | 当前源码事实 | 根因 |
| --- | --- | --- |
| 群里回复无法真正 `@` 某人 | `src/dingtalk/api.ts:49-58` 统一走 `POST /v1.0/robot/groupMessages/send`；`src/dingtalk/cards.ts:290-297` 仅传 `imGroupOpenDeliverModel: { robotCode }` | 钉钉 `groupMessages/send` 服务端接口**不支持**真正的 `atUserIds` 提醒（正文写 `@张三` 仅作普通字符）；AI 卡片接口支持 `atUserIds`，但当前未传入 |
| 无法使用 `sessionWebhook` 发原生 `@` 消息 | `src/dingtalk/inbound.ts:18-42` 未读取 Stream 帧中的 `sessionWebhook` / `sessionWebhookExpiredTime` | 钉钉群聊入站帧自带临时的 `sessionWebhook`（原生支持 `at.atUserIds`），但未被捕获和持久化 |
| 模型无法跨入口主动向群发言 | `src/tools/send-media.ts` 等工具在构建期写死当前 `channelId`；`src/runtime/bootstrap.ts:442` 仅按当前频道自己的 transport 注入能力 | 没有面向模型的群发工具，也没有将钉钉群发能力跨传输提供给私聊、TUI、定时事件和长程任务 |

### 1.2 为什么选择群聊方案而非主动单聊

相比让机器人绕过群聊直接私聊第三方同事，群聊方案天然契合 Pipiclaw 的个人助手定位（Spec 065）：
- **上下文透明**：主人自己在群里，发出什么、对方怎么回复一目了然；
- **零权限扩张与回信闭环问题**：无需放宽 `allowFrom`，不存在“未授权第三方私聊回复机器人该怎么接管”的安全与交互难题；
- **零通讯录 API 依赖**：成员 `userId`（钉钉 `staffId`）可由用户提前告知或记入工位记忆 / `MEMORY.md`，无需向企业管理员申请通讯录搜索权限。

---

## 2. 设计原则、目标与非目标

### 核心原则：架构简单和美

> **按构造保证简洁与安全，不为边缘小风险堆砌配置矩阵、状态机或额外工具。**

- **零新配置字段**：与 `send_media` 同构，不往 `channel.json` / `tools.json` / `settings.json` 增加开关或白名单配置。只要进程启用了支持群发的传输（当前即 `dingtalk.enabled: true`），能力即自动就绪；未启用时不注册工具、零 Schema 开销。
- **单一端口、单一工具**：Layer 3 只抽象一个极简端口 `GroupMessenger`，Layer 8 只注册一个工具 `send_group_message`（不拆出 `list_groups` 工具，目标群可由 `workspace/CHANNELS.md` 获知，也可由工具的 `RecoverableToolError` 单步回传已知群清单）。
- **构造即边界**：只能发往本地已记录的已知群（未知群 ID 天然拒单）；不暴露 `atAll` 参数（从 Schema 层消除误触 `@所有人`）；子代理和无状态一次性 Web API 请求由现有白名单天然隔离。

### 目标

1. **三层自动路由与诚实降级**：
   - 需要 `@` 人时：**有效 `sessionWebhook` → AI 卡片一次性投放（`createAndDeliver` + `atUserIds`）→ 降级普通群消息（`groupMessages/send`）**；
   - 不需要 `@` 人时：直接走普通群消息（`groupMessages/send`），永不过期；
   - 发生降级时，允许消息发出，但工具回执必须诚实标记未能触发真实 `@` 提醒，避免误导模型和用户。
2. **全入口统一可用**：钉钉私聊、钉钉群聊、连上 daemon 的终端 `pipiclaw tui`、定时事件（text event）与长程任务（TaskLane）均可使用同一个 `send_group_message` 工具。
3. **不干扰当前回合卡片与历史一致性**：一次性群卡片完全独立于 `CardController` 的回合流式卡状态机；跨群发出的消息同步归档到目标群的 `log.jsonl`（若目标群已绑定工位）。
4. **严格遵守分层 DAG**：通过 `npm run arch`、不引入循环依赖或架构例外。

### 非目标

| 不做 | 理由 |
| --- | --- |
| 主动向第三方用户发起机器人单聊（DM） | 风险与回信闭环复杂度高，已确定收敛至群聊协作 |
| 接入钉钉企业通讯录搜索 API（人名自动查 `userId`） | 依赖企业管理员审批且存在重名歧义；`userId` 由用户通过对话或记忆提供 |
| 在工具 Schema 中暴露 `atAll`（`@所有人`） | 先隐藏，避免误触大群通知 |
| 新增 `outboundGroup` 配置段、群白名单、每小时频控器或独立审计文件 | 保持配置面与运行时极简；现有 `allowFrom`、已知群边界和结构化运行日志已足够清晰 |
| 引入额外的老式群自定义 Webhook 机器人 | 保持单一企业内部机器人身份，避免群内出现双机器人头像 |
| 在普通聊天回复文本中做隐式 `@` 语法解析 | 易误触发且与预先创建的流式等待卡冲突（卡片 `atUserIds` 只能在建卡时指定）；显式工具更干净可控 |

---

## 3. 总体架构与数据流

```mermaid
flowchart LR
  subgraph Entry["全入口调用方（共享 runnerPaths）"]
    DM["钉钉私聊"]
    GRP["钉钉群聊"]
    TUI["终端 TUI (Web API 会话)"]
    EVT["定时事件唤醒"]
    TASK["长程任务 (TaskLane)"]
  end

  Entry -->|"send_group_message"| TOOL["Layer 8: tools/send-group-message.ts\n校验参数 · 默认当前群 · 未知群列清单拒单"]
  TOOL -->|"GroupMessenger"| PORT["Layer 12: runtime/bootstrap.ts\n按 targetChannelId 路由至 Transport\n归档 log.jsonl + 结构化日志"]
  PORT -->|"Transport.sendGroupMessage"| DT["Layer 11: dingtalk/transport.ts -> bot.ts"]

  DT -->|"无 mentions"| P3["路径 3: /v1.0/robot/groupMessages/send\n(普通群消息, 无过期限制)"]
  DT -->|"有 mentions"| P1{"路径 1: sessionWebhook\n未过期?"}
  P1 -->|"是 → POST sendBySession\n(at.atUserIds + errcode===0)"| OK1["送达: session_webhook\nmentionsDelivered: true"]
  P1 -->|"否 / 失败"| P2{"路径 2: 已配 cardTemplateId?"}
  P2 -->|"是 → POST createAndDeliver\n(imGroupOpenDeliverModel.atUserIds + finalize)"| OK2["送达: card\nmentionsDelivered: true"]
  P2 -->|"否 / 失败"| P3F["降级 → 路径 3: groupMessages/send\n(正文保留可读 @name)"]
  P3F --> OK3["送达: plain_fallback\nmentionsDelivered: false"]
```

### 分层归属（符合 `AGENTS.md` DAG）

| 层 | 模块 | 职责 | 依赖方向 |
| --- | --- | --- | --- |
| 2 | `src/playbooks/outbound-group.md` | 按需加载的使用手册（`requires-tools: send_group_message`） | 层 0–1 |
| 3 | `src/channel/transport.ts` | 定义传输中立端口 `GroupMention` / `GroupMessenger` 与 `Transport` 可选能力 | 层 0–1, desk |
| 3 | `src/tools/contract/{details,presentation}.ts` | `ToolDetailsKind` 新增 `"send_group_message"` 与中文一行进度描述 | 层 0–1 |
| 8 | `src/tools/send-group-message.ts`, `registry.ts`, `index.ts` | 薄工具适配器：Schema、校验、调用 `GroupMessenger`、生成紧凑回执 | 层 0–7 |
| 9 | `src/agent/{types,channel-runner,session/session-host,turn/turn-recovery}.ts` | 透传 `groupMessenger` 至工具集；崩溃恢复禁止盲目重发 | 层 0–8 |
| 11 | `src/dingtalk/{api,cards,conversation-meta,inbound,bot,transport}.ts` | 捕获/持久化 `sessionWebhook`、实现三层群发送路由与已知群枚举 | 层 0–10 |
| 12 | `src/runtime/bootstrap.ts` | 从 `TransportRegistry` 聚合 `GroupMessenger` 注入 `runnerPaths`，串联归档与日志 | 装配根 |

---

## 4. 详细设计决策

### D1. 传输中立契约（`src/channel/transport.ts`）

与现有 `SendMedia` / `MediaSendResult` 完全对称，在 `src/channel/transport.ts` 新增：

```ts
export interface GroupMention {
	/** 平台侧用户唯一 ID（钉钉为 staffId / userId）。 */
	userId: string;
	/** 可选展示名（如 "张三"），用于卡片 @ 显示、降级文本与可读回执。 */
	name?: string;
}

export interface GroupMessageRequest {
	text: string;
	title?: string;
	mentions?: readonly GroupMention[];
}

export type GroupMessageDelivery = "session_webhook" | "card" | "plain" | "plain_fallback";

export interface GroupMessageResult {
	ok: boolean;
	/** 实际采用的投递方式，供模型和日志准确感知是否发生降级。 */
	delivery?: GroupMessageDelivery;
	/** 当请求了 mentions 时，是否通过支持真实 @ 提醒的通道送达；未请求 mentions 时恒为 true。 */
	mentionsDelivered?: boolean;
	/** 面向模型的失败说明与下一步建议。 */
	error?: string;
}

export interface KnownGroupChannel {
	channelId: string;
	name?: string;
}

/** 注入到工具层的单一聚合端口：同时负责发消息与列出已知群。 */
export interface GroupMessenger {
	send(channelId: string, message: GroupMessageRequest): Promise<GroupMessageResult>;
	listGroups(): KnownGroupChannel[];
}
```

在 `Transport` 接口上仅增加两个**可选**方法（`WebApiTransport` 无需改动任何代码）：

```ts
sendGroupMessage?(channelId: string, message: GroupMessageRequest): Promise<GroupMessageResult>;
listGroupChannels?(): string[];
```

---

### D2. 钉钉 `sessionWebhook` 捕获与持久化（`inbound.ts` & `conversation-meta.ts`）

1. **扩展 `ConversationMeta`**（`src/dingtalk/api.ts`）：
   ```ts
   export interface ConversationMeta {
   	conversationId: string;
   	conversationType: string;
   	senderId: string;
   	sessionWebhook?: string;
   	sessionWebhookExpiredTime?: number;
   }
   ```
2. **入站捕获**（`src/dingtalk/inbound.ts`）：
   - `DingTalkIncomingMessage` 增加可选字段 `sessionWebhook?: string`、`sessionWebhookExpiredTime?: number`。
   - 仅在通过 `allowFrom` 鉴权之后更新元数据（未授权消息仍直接丢弃，不触碰本地状态）。
   - 若新入站帧包含非空 `sessionWebhook`，更新 `sessionWebhook` 与对应的 `sessionWebhookExpiredTime`；若某帧缺失该字段，保留旧记录中已有值，避免覆盖失效。
3. **持久化与安全卫生**（`src/dingtalk/conversation-meta.ts`）：
   - `parseMeta` / `sameMeta` 兼容读取和比对这两个可选字段；已有旧版 `conversations.json`（无此两字段）直接兼容读取，无需迁移。
   - 新增 `listGroupChannelIds(): string[]`，遍历已加载的 `entries` 返回所有 `meta.conversationType === "2"` 的 `channelId`。
   - **权限与脱敏**：`sessionWebhook` URL 含临时会话令牌，写入 `conversations.json` 时将文件权限收紧为 `0o600`（在 `writeFileAtomicallySync` 支持可选 `mode` 或写后 `chmodSync`），且**所有日志与错误信息严禁打印 `sessionWebhook` 原文**。
4. **有效期判定常量**：
   - `SESSION_WEBHOOK_SAFETY_MARGIN_MS = 60_000`（提前 60 秒视为过期）。
   - 判定逻辑：`Boolean(meta.sessionWebhook)` 且 `(meta.sessionWebhookExpiredTime === undefined || Date.now() < meta.sessionWebhookExpiredTime - SESSION_WEBHOOK_SAFETY_MARGIN_MS)`。

---

### D3. 钉钉三层发送与自动降级路由（`api.ts`、`cards.ts`、`bot.ts`）

#### 路径总表

| 请求条件 | 尝试顺序 | 成功返回 |
| --- | --- | --- |
| `mentions` 为空 | 路径 3（`groupMessages/send`） | `{ ok: true, delivery: "plain", mentionsDelivered: true }` |
| `mentions` 非空 | 路径 1（`sessionWebhook`）→ 路径 2（AI 卡片）→ 路径 3（降级普通消息） | 路径 1：`{ ok: true, delivery: "session_webhook", mentionsDelivered: true }`<br>路径 2：`{ ok: true, delivery: "card", mentionsDelivered: true }`<br>路径 3：`{ ok: true, delivery: "plain_fallback", mentionsDelivered: false }` |

全部可用路径均失败时返回 `{ ok: false, error: "..." }`。

#### 路径 1：`sendViaSessionWebhook`（`src/dingtalk/api.ts`）

- **请求**：`POST ${sessionWebhook}`，`Content-Type: application/json`，复用现有 `http`（15s 超时），**不带** `x-acs-dingtalk-access-token`。
- **正文 `@` 文本规范化**（避免群里出现 `@张三 @张三` 重复或 Markdown 不高亮）：
  - 对每个 `mention`（已按 `userId` 去重）：
    - 若正文已包含 `@${mention.userId}`，保持不动；
    - 否则若 `mention.name` 非空且正文包含 `@${mention.name}`，将正文中的 `@${mention.name}` 替换为 `@${mention.userId}`（钉钉客户端渲染时会自动将其展示为蓝字高亮 `@张三`）；
    - 否则将该 `@${mention.userId}` 加入前缀列表，统一拼在正文开头（`"@u1 @u2\n" + text` 或 `"@u1 @u2 " + text`）。
- **Payload**：沿用 `bot.ts` 的 Markdown 判定规则（或调用方传入 `title` 时优先 Markdown）：
  - Markdown：`{ msgtype: "markdown", markdown: { title, text: formattedText }, at: { atUserIds, isAtAll: false } }`
  - 纯文本：`{ msgtype: "text", text: { content: formattedText }, at: { atUserIds, isAtAll: false } }`
- **业务错误校验（关键坑点）**：钉钉 `oapi` 接口在 session 过期或参数错误时仍可能返回 HTTP 200，必须检查响应体：`errcode === 0`（或无 `errcode` 字段且 HTTP 2xx）才判成功；否则记 `warn` 日志（不含 webhook URL）并返回 `false`，触发自动降级至路径 2。

#### 路径 2：一次性群卡片投放 `sendGroupCard`（`src/dingtalk/cards.ts`）

- **前置条件**：`Boolean(config.cardTemplateId)` 且能获取有效 `accessToken`。
- **与回合进度卡严格隔离（核心不变量）**：
  - `sendGroupCard` 使用独立 `outTrackId`（如 `gcard_${Date.now()}_${random}`），**绝不读写 `CardController` 的 `activeCards`、`cardGenerations` 或 `cardCreationInFlight`**。
  - 这样在群聊回合内调用 `send_group_message` 时，绝对不会冲掉或关闭当前回合正在流式更新的进度卡。
- **卡片正文 `@` 渲染**：
  - 钉钉卡片 Markdown 的 `@` 语法为 `<a atId="${escapeHtmlAttr(userId)}">${escapeHtmlText(displayName)}</a>`（`displayName = mention.name?.trim() || mention.userId`）。
  - 同路径 1 做智能替换：若正文含 `@${mention.name}`（或 `@${mention.userId}`），原地替换为 `<a atId="...">...</a>`；否则统一拼在正文开头。
- **投放请求**：`POST ${DINGTALK_API}/v1.0/card/instances/createAndDeliver`：
  ```json
  {
    "cardTemplateId": "<config.cardTemplateId>",
    "outTrackId": "gcard_...",
    "openSpaceId": "dtv1.card//IM_GROUP.<conversationId>",
    "cardData": {
      "cardParamMap": {
        "<cardTemplateKey>": "<cardMarkdownText>",
        "sys_full_json_obj": "{\"config\":{\"autoLayout\":true}}"
      }
    },
    "callbackType": "STREAM",
    "imGroupOpenSpaceModel": { "supportForward": true },
    "imGroupOpenDeliverModel": {
      "robotCode": "<robotCode>",
      "atUserIds": { "<userId>": "<displayName>" }
    },
    "userIdType": 1
  }
  ```
- **立即收尾（Finalize）**：
  - 针对 AI 流式卡片模板，`createAndDeliver` 成功后紧接一次 `PUT ${DINGTALK_API}/v1.0/card/streaming`（`isFull: true, isFinalize: true, isError: false, finished: true, append: false, content: cardMarkdownText`）将其置为完成态。
  - **幂等防重原则**：一旦 `createAndDeliver` 返回成功，卡片就已经落到群里并触发了 `@`；即使紧随的 finalize 偶发网络失败，也只记 `warn` 日志并**判定路径 2 成功**，绝不再降级到路径 3 导致群里发两遍重复消息。

#### 路径 3：普通群消息与诚实降级（`src/dingtalk/bot.ts`）

- 复用 `sendRobotMessage`（`POST /v1.0/robot/groupMessages/send`），与现有 `sendPlain` 完全一致。
- 当作为 `mentions` 降级路径（`plain_fallback`）执行时：
  - 正文保留人类可读的 `@name`（若正文未含 `@name` 且提供了 `name`，则在开头补 `@${name} `；绝不把难看的裸 `staffId` 拼进普通群消息，除非调用方未提供 `name`）。
  - 记录 `log.logWarn("dingtalk.group_message.mention_fallback", ...)`，并返回 `{ ok: true, delivery: "plain_fallback", mentionsDelivered: false }`。

---

### D4. 工具契约与人体工学（`src/tools/send-group-message.ts`）

#### Schema 设计（极简单形态，不暴露 `atAll`）

```ts
const mentionSchema = Type.Object({
	userId: Type.String({ description: "Recipient's platform user ID (DingTalk staffId/userId)." }),
	name: Type.Optional(Type.String({ description: "Display name for the mentioned user (e.g. 张三)." })),
});

const sendGroupMessageSchema = Type.Object({
	text: Type.String({ description: "Message content to post in the group (plain text or Markdown)." }),
	channelId: Type.Optional(
		Type.String({
			description:
				"Target group channel ID (e.g. dingtalk:group:cid...). Omit to send to the current channel when chatting inside a group.",
		}),
	),
	mentions: Type.Optional(
		Type.Array(mentionSchema, {
			description: "Group members to @mention with real notification. Omit for a normal group message.",
		}),
	),
	title: Type.Optional(Type.String({ description: "Optional short preview title for Markdown messages." })),
});
```

#### 参数校验与单步自恢复（`RecoverableToolError`）

1. **正文校验**：
   - `text.trim()` 为空 → `RecoverableToolError("Message text cannot be empty. Provide the text to send and retry.")`。
   - 超长保护（常量 `MAX_GROUP_MESSAGE_CHARS = 4_000`）→ `RecoverableToolError` 提示精简正文后再发（防止误把整份大日志灌进群里或超出钉钉卡片/消息体限制）。
2. **目标群解析**：
   - `targetChannelId = params.channelId?.trim() || options.channelId`。
   - 查询 `knownGroups = options.groupMessenger.listGroups()`：
     - 若 `targetChannelId` 不在 `knownGroups` 中：
       - 若 `knownGroups.length === 0` → `RecoverableToolError("No DingTalk group is known yet. Ask the user to @mention the bot once in the target group so Pipiclaw can record it.")`。
       - 若 `knownGroups.length > 0` → `RecoverableToolError` 直接列出所有已知群（每行 `- <channelId> (<name>)`），提示模型选用正确的 `channelId` 重试（或在目标群不明确时询问用户）。
3. **`mentions` 规范化**：
   - 过滤空 `userId`，按 `userId` 去重（保留首次出现的 `name`）。
   - 上限 `MAX_GROUP_MENTIONS = 20`（超出报 `RecoverableToolError`）。

#### 返回给模型的紧凑回执（`content`）

- 正常送达（含 `@` 或不含 `@`）：
  - `Sent message to group "研发联调群" (dingtalk:group:cid...) via session_webhook (@张三).`
  - 若 `targetChannelId === options.channelId`（即就在当前群发送），追加一句温和提示：`This message was already posted to the current group; reply with [SILENT] if no extra chat reply is needed.`（避免群里发完 `@张三` 后紧接着又重复回一遍相同内容）。
- 发生降级（`delivery === "plain_fallback"`，`mentionsDelivered === false`）：
  - `Sent message to group "研发联调群" (dingtalk:group:cid...) as a plain group message, but real @mentions (@张三) could not be triggered because both session webhook and card delivery failed. Let the user know the message was posted without real @ notification.`
- 全部路径失败（`ok === false`）：
  - 抛出 `RecoverableToolError` 并附带具体原因与下一步建议。

#### Contract 同步

- `src/tools/contract/details.ts`：`ToolDetailsKind` 新增 `"send_group_message"`。
- `src/tools/contract/presentation.ts`：`DESCRIBERS` 新增 `send_group_message`，展示紧凑中文进度行（例如有 mentions 时 `发送群消息 · @张三` 或 `发送群消息 · @张三、李四 等 3 人`，无 mentions 时 `发送群消息`）。

---

### D5. 全入口供给边界与运行时装配（`src/runtime/bootstrap.ts`）

#### 跨传输聚合注入（一次装配，全入口覆盖）

在 `src/runtime/bootstrap.ts` 构造一个进程级共享的 `groupMessenger`（当且仅当 `transports.all()` 中至少有一个 transport 实现了 `sendGroupMessage`）：

```ts
const groupCapableTransports = transports.all().filter((t) => t.sendGroupMessage !== undefined);
const groupMessenger: GroupMessenger | undefined =
	groupCapableTransports.length > 0
		? {
				listGroups: () =>
					groupCapableTransports.flatMap((t) =>
						(t.listGroupChannels?.() ?? []).map((id) => {
							const name = channelIndex.nameOf(id);
							return name ? { channelId: id, name } : { channelId: id };
						}),
					),
				send: async (targetChannelId, message) => {
					const transport = transports.forChannel(targetChannelId);
					if (!transport?.sendGroupMessage) {
						return { ok: false, error: `No enabled transport can send group messages to ${targetChannelId}.` };
					}
					const result = await transport.sendGroupMessage(targetChannelId, message);
					if (result.ok) {
						await archiveBotResponse(targetChannelId, message.text);
						log.logEvent("info", "runtime.group_message.sent", "Group message sent", {
							ctx: { channelId: targetChannelId },
							fields: {
								delivery: result.delivery,
								mentionCount: message.mentions?.length ?? 0,
								mentionsDelivered: result.mentionsDelivered ?? true,
							},
						});
					}
					return result;
				},
			}
		: undefined;
```

将该 `groupMessenger` 放入 `runnerPaths(...)`（与 `sendMedia` 并列），经 `RunnerFactoryPaths` → `ChannelRunner` → `SessionHost` → `ToolBuildContext` 注册进 `TOOL_REGISTRY`。

#### 全入口可用性矩阵（无需任何额外分支）

| 入口 | 是否走 `runnerPaths` | `send_group_message` 是否可用 | 说明 |
| --- | --- | --- | --- |
| 钉钉群聊 | ✅（`getRunner`） | ✅ | 省略 `channelId` 默认发当前群；传其他群 ID 可跨群发 |
| 钉钉私聊 | ✅（`getRunner`） | ✅ | 传目标群 `channelId` 主动去群里说话（不传时拒单并列出已知群） |
| 终端 `pipiclaw tui`（连 daemon 且钉钉开启） | ✅（Web API 持久会话走 `getRunner`） | ✅ | 在终端写完代码可直接让助手去钉钉群 `@` 同事 |
| 定时事件（text event） | ✅（经 `DurableDispatch` 回到频道 `getRunner`） | ✅ | 定时巡检/提醒到点可主动去群里播报并 `@` 负责人 |
| 长程任务（`TaskLane`） | ✅（`createTaskRunner` 复用 `...runnerPaths(...)`） | ✅ | 任务执行或完成时可直接往目标群播报并 `@` 负责人 |
| 子代理（`subagent` / `subagent_inline`） | 受 `SUBAGENT_TOOL_NAMES` 白名单过滤 | ❌ | 避免子代理越权对外发群消息，统一由主代理/TaskLead 决定是否发群 |
| 无状态一次性 Web API 请求（`profile: request`） | 受 `REQUEST_SCOPED_TOOL_NAMES` 过滤 | ❌ | 无持久会话上下文，保持只读/本地工具边界 |
| 无 daemon 的嵌入式 TUI（未启用钉钉） | `groupCapableTransports` 为空 | ❌ | 工具不注册，零 Prompt/Schema 成本 |

#### 归档一致性细节

- `archiveBotResponse(targetChannelId, text)` 底层调用 `store.logBotResponse`，而 `store` 的 `resolveArchiveDir` 只对已绑定工位的频道返回路径，未绑定的已知群自动安全跳过，**绝不创建游离目录或隐式绑定**。

---

### D6. 崩溃恢复保护（`src/agent/turn/turn-recovery.ts`）

将 `send_group_message` 加入 `toolGuidance` 中与 `send_media` 相同的分支：

```ts
if (toolName === "send_media" || toolName === "send_group_message") {
	return "查询目标系统或向用户确认对方是否已经收到，不要自动再发一次。";
}
```

确保进程若恰好在发群消息途中重启，恢复后的会话不会盲目重发一遍导致群里刷屏。

---

### D7. 按需加载运行手册（`src/playbooks/outbound-group.md`）

遵循 Spec 069 的常驻提示词预算控制（不往固定 System Prompt 塞长篇使用说明），新增只读 Playbook：
- 路径：`src/playbooks/outbound-group.md`
- Frontmatter：`name: outbound-group`、`requires-tools: send_group_message`、`order: 31`（紧跟 `outbound-media.md` 的 `order: 30`）
- 内容精炼覆盖四点：
  1. **定位目标群**：当前已在群聊中可省略 `channelId`；跨群或在私聊/TUI/任务中，优先查 `workspace/CHANNELS.md` 或根据工具拒单列出的已知群列表确认 `channelId`；目标群不明确时先向用户确认，不乱猜。
  2. **真实 `@` 成员**：将用户提供的成员 `userId`（`staffId`）与姓名填入 `mentions`；不要只把 `@名字` 写在 `text` 里而不填 `mentions`。
  3. **避免本群重复刷屏**：在当前群调用 `send_group_message` 发出目标消息后，如无额外补充，本轮直接回复 `[SILENT]`。
  4. **诚实汇报与任务防重**：遇到 `plain_fallback`（未能触发真实 `@`）必须如实告知用户；在长程任务步骤中发送前先查 `task_log`，发送后记录目标群与回执，避免恢复重发。
- 在 `src/playbooks/runtime-orientation.md` 中与 `outbound-media.md` 并列增加一句索引入口。

---

## 5. 关键不变量清单

| 编号 | 不变量 | 保证位置 |
| --- | --- | --- |
| **INV-1** | `sendGroupCard` 绝不读写 `CardController` 的 `activeCards` / `cardGenerations`，不干扰当前回合进度卡 | `src/dingtalk/cards.ts` |
| **INV-2** | `sessionWebhook` 必须校验 `errcode === 0`（不单看 HTTP 200），失败时无声降级到下一层 | `src/dingtalk/api.ts` |
| **INV-3** | `createAndDeliver` 成功后即使 `finalize` 失败也不再降级到 `plain`，保证群内不重复发两条 | `src/dingtalk/cards.ts` / `bot.ts` |
| **INV-4** | `plain_fallback` 必返回 `mentionsDelivered: false`，且正文不裸露未提供展示名之外的 `staffId` 拼接乱码 | `src/dingtalk/bot.ts` / `tools/send-group-message.ts` |
| **INV-5** | `sessionWebhook` URL 仅持久化在 `0o600` 的 `conversations.json`，绝不出现在任何日志或模型可见文本中 | `src/dingtalk/conversation-meta.ts` / `api.ts` |
| **INV-6** | 未授权入站消息（被 `allowFrom` 拦截）不写入或刷新 `conversations.json` 与 `sessionWebhook` | `src/dingtalk/inbound.ts` |
| **INV-7** | 未启用钉钉传输时 `send_group_message` 不注册且 `outbound-group.md` 不进入目录，零 Schema / Prompt 成本 | `src/runtime/bootstrap.ts` / `tools/registry.ts` / `playbooks/catalog.ts` |

---

## 6. 改动文件清单与验证计划

### 6.1 涉及文件地图

| 层 | 文件 | 改动内容 |
| --- | --- | --- |
| 0 | `src/shared/atomic-file.ts` | `writeFileAtomicallySync` 增加可选 `{ mode?: number }`，支持 `0o600` 原子写入 |
| 2 | `src/playbooks/outbound-group.md`（新增） | 群发言与 `@` 成员运行手册（`requires-tools: send_group_message`, `order: 31`） |
| 2 | `src/playbooks/runtime-orientation.md` | 并列补充 `outbound-group.md` 导览链接 |
| 3 | `src/channel/transport.ts` | 新增 `GroupMention` / `GroupMessageRequest` / `GroupMessageResult` / `GroupMessenger` 与 `Transport` 可选方法 |
| 3 | `src/tools/contract/details.ts` | `ToolDetailsKind` 新增 `"send_group_message"` |
| 3 | `src/tools/contract/presentation.ts` | `DESCRIBERS` 新增 `send_group_message` 进度描述 |
| 8 | `src/tools/send-group-message.ts`（新增） | `createSendGroupMessageTool` 薄适配器 |
| 8 | `src/tools/registry.ts`, `src/tools/index.ts` | `ToolBuildContext` 增加 `groupMessenger?`，在 `TOOL_REGISTRY` 注册 `send_group_message` |
| 9 | `src/agent/types.ts`, `channel-runner.ts`, `session/session-host.ts` | 透传 `groupMessenger` |
| 9 | `src/agent/turn/turn-recovery.ts` | 崩溃恢复指导涵盖 `send_group_message` |
| 11 | `src/dingtalk/api.ts` | 扩展 `ConversationMeta`，新增 `sendViaSessionWebhook` 与 `@` 正文格式化辅助 |
| 11 | `src/dingtalk/conversation-meta.ts` | 持久化可选 `sessionWebhook` / `sessionWebhookExpiredTime`（`0o600`），新增 `listGroupChannelIds()` |
| 11 | `src/dingtalk/inbound.ts` | 鉴权后捕获并合并保存 `sessionWebhook` 与 `sessionWebhookExpiredTime` |
| 11 | `src/dingtalk/cards.ts` | 新增无状态一次性群卡片方法 `sendGroupCard`（`atUserIds` + `<a atId>` + finalize） |
| 11 | `src/dingtalk/bot.ts`, `transport.ts` | 实现三层自动路由 `sendGroupMessage` 与 `listGroupChannels` |
| 12 | `src/runtime/bootstrap.ts` | 从 `TransportRegistry` 聚合 `groupMessenger` 注入 `runnerPaths` 并串联归档与日志 |
| 文档 | `docs/tools.md`, `dev-docs/architecture.md` | 实施完成后同步工具表与能力说明 |

### 6.2 验证与测试计划

遵循 `AGENTS.md` 测试分层规则：

1. **单元测试**：
   - `dingtalk` 发送路由单测（新增或扩展现有 dingtalk 测试）：
     - 无 `mentions` 直达 `groupMessages/send`（`delivery: "plain"`）；
     - 有 `mentions` + 有效 `sessionWebhook` 走 `sendBySession`（校验 `at.atUserIds`、正文 `@name → @userId` 去重替换、HTTP 200 + `errcode !== 0` 触发降级）；
     - `sessionWebhook` 过期或失败时走 AI 卡片 `createAndDeliver`（校验 `imGroupOpenDeliverModel.atUserIds`、`<a atId>` 正文、紧接 finalize、且不干扰同频道 `activeCards`；校验 `createAndDeliver` 成功但 finalize 失败时不重发普通消息）；
     - `sessionWebhook` 与卡片均失败（或无 `cardTemplateId`）时降级 `groupMessages/send`（`delivery: "plain_fallback"`, `mentionsDelivered: false`，正文保留可读 `@name`）。
   - `conversation-meta` 单测：兼容读写 `sessionWebhook` / `sessionWebhookExpiredTime`、`listGroupChannelIds` 仅返回群频道、旧格式文件无损加载。
   - `tools/send-group-message` 单测：群内省略 `channelId` 默认当前群、私聊/TUI 省略或传错 `channelId` 返回带已知群列表的 `RecoverableToolError`、`mentions` 去重与空值清洗、超长正文拦截、`plain_fallback` 诚实提示文案。
2. **确定性 E2E（`test/e2e/deterministic/`）**：
   - 覆盖真实全链路：`inbound` 群消息捕获 `sessionWebhook` → 私聊或 TUI 回合调用 `send_group_message` 跨群 `@` 成员 → 验证发出的底层请求与目标群 `log.jsonl` 归档；以及 TaskLane 步骤调用 `send_group_message` 跨群发言；同时确认子代理拿不到该工具（扩展 `subagent-chain.test.ts` 的禁用工具断言）。
3. **工程门禁**：
   - `npx biome check <改动文件>`、`npm run typecheck`、`npm run arch`、`npm run playbooks:measure`、定向 unit + e2e。
4. **真实钉钉手工冒烟（上线前 3 分钟核验）**：
   - ① 群里刚 `@` 机器人后发消息 `@张三` → 确认走 `sessionWebhook`，张三手机端收到真实 `@` 高亮与提醒；
   - ② 人工令本地 `sessionWebhookExpiredTime` 过期后从私聊或 `pipiclaw tui` 让助手去群里 `@张三` → 确认自动切 AI 卡片并收到真实 `@` 提醒，且卡片处于完成态；
   - ③ 临时清空 `cardTemplateId` 且过期 `sessionWebhook` → 确认降级发出普通群消息，且助手明确回复“已发出但未触发真实 @ 提醒”。
