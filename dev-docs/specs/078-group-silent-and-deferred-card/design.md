# 078：群聊延迟建卡与被 `@` 后的语义静默

| 字段 | 内容 |
| --- | --- |
| 状态 | 已实施 |
| 日期 | 2026-12-10 |
| 前置 | [061 渠道层与 Web API](../061-channel-plane/design.md)、[069 Prompt 体系与渐进加载](../069-prompt-cache-and-playbooks/design.md)、[077 钉钉群主动发言与真实 `@` 成员](../077-group-outbound-and-mentions/design.md) |
| 范围 | 将钉钉群聊改为“延迟建卡”（快速建卡仅保留给单聊），并在入站提取群聊引用/多 `@` 信号交由模型通过 `[SILENT]` 协议决定是否回复，实现无需回复时的真正零输出静默 |

---

## 1. 要解决的问题

在群聊协作场景中（尤其是配合 Spec 077 机器人主动在群里发通知之后），常出现一类高频误触发：

1. 机器人在群里发出了一条发布/告警/联调通知；
2. 群成员（在 `allowFrom` 白名单内的主人或授权成员）**引用这条机器人通知**跟群里其他同事讨论（例如 `@张三 你看一下这个 502` 或 `这个我一会儿查完再同步大家`）；
3. 钉钉客户端在引用机器人消息时会自动带上 `@机器人`，触发 Stream 回调进入正常人类回合。

### 1.1 当前源码中的三处卡点

| 卡点 | 当前源码事实 | 后果 |
| --- | --- | --- |
| **群聊开局抢跑建卡** | `src/dingtalk/delivery.ts:102` 在 `ChannelDeliveryController` 构造时，只要 `progressStyle !== "none"` 就立即异步发送“正在处理…”等待卡；钉钉 AI 卡片一经发出无法撤回删除（`src/dingtalk/cards.ts:185`） | 即使模型随后回复 `[SILENT]`，群里也已经发出了一张卡片并被收尾成“已处理，无需答复。”，留下尴尬的废卡片，无法做到真正不回复 |
| **静默思考仍会触发建卡** | `src/agent/session/session-events.ts:333-336` 在 `message_end` 无条件对每段 `thinking` 调用 `ctx.emit({ type: "reasoning" })`，早于 `turn_end` 的 `[SILENT]` 判定 | 使用带思考能力的模型（`thinkingLevel !== "off"`）时，即便延迟了等待卡，模型决定沉默前的思考也会抢先触发进度卡创建，随后仍留下“已处理，无需答复。”废卡片 |
| **缺少群聊触发上下文与静默授权** | `src/dingtalk/inbound.ts` 未提取 `chatbotUserId` / `atUsers` / `isReplyMsg`；引用机器人卡片时若 `repliedMsg.content` 为空，引用事实完全丢失；`<runtime_turn_context>` 未向模型传达群聊可 `[SILENT]` 静默的语义 | 模型不知道这是“因引用机器人消息而自动触发的群聊回调”还是“直接呼叫自己”，也不知道同时 `@` 了哪些其他同事，因此几乎总会礼貌性回复一段话打断群聊 |

---

## 2. 设计原则、目标与非目标

### 核心原则：架构简单和美

- **零新配置项**：不往 `channel.json` / `settings.json` 新增群聊建卡开关或关键词过滤规则。单聊快速建卡、群聊延迟建卡作为清晰、固定的默认产品行为。
- **复用现有 `[SILENT]` 协议与 `<runtime_turn_context>`**：不引入第二套静默协议，不向常驻系统提示词增加正文（`RUNTIME_PROSE_TARGET_UNITS = 350` 保持不变，KV Prompt Cache 零破坏）。
- **语义判断交给模型（路线 A）**：不写脆弱的硬编码丢弃规则（避免误杀“@张三 先让 @pipiclaw 帮我们拉一下日志”这类合法指令），而是把真实平台信号清晰交给模型判断。

### 目标

1. **群聊全量延迟建卡，单聊保留快速建卡**：
   - 单聊（`dingtalk:dm:*`）：完全保持现有行为——回合开始立刻异步建“正在处理…”等待卡，给单聊用户零延迟反馈。
   - 群聊（`dingtalk:group:*`）：回合开始**不发等待卡**；仅在真正产生需要展示的中间进度（如工具调用、非静默思考且未立即结束）时才首次建卡；快速纯文本回复直接发单条普通消息（`*_then_plain_final` 模式下省去多余卡片）。
2. **思考模型下依然真正零输出静默**：
   - `session-events.ts` 在一条不含工具调用的助手消息最终落为静默（空文本或 `[SILENT]`）时，仍写服务端思考日志，但**不向 `ChannelContext` 发射 `reasoning` 事件**。
   - 配合群聊延迟建卡，模型选择 `[SILENT]` 时对钉钉侧**零 HTTP 请求、零消息、零废卡片**。
3. **完整的群聊入站信号与精准上下文提示**：
   - 识别群聊中“引用了机器人自己的消息”（`repliedMsg.senderId === chatbotUserId`），即使钉钉在引用卡片时省略 `repliedMsg.content` 也能保留 `[引用消息（机器人自己）：<非文本或卡片消息>]`；
   - 识别同一消息中除机器人外同时 `@` 的其他群成员（`atUsers` 排除 `chatbotUserId`）；
   - 通过传输中立的 `GroupTurnContext` 将信号与极简 `[SILENT]` 指导注入该轮 `<runtime_turn_context>`（仅群聊人类回合生效，单聊/TUI/任务/唤醒零额外 Token）。

### 非目标

| 不做 | 理由 |
| --- | --- |
| 在 `inbound.ts` 用硬规则直接丢弃“引用机器人 + `@` 他人”的消息 | 路线 A 交由模型语义判断，避免误杀同时提到同事和助手的真实指令 |
| 改变 `allowFrom` 准入机制 | 白名单外成员在群里 `@` 或引用机器人仍直接在入站被静默忽略，零成本、最安全 |
| 修改单聊（DM）的快速等待卡行为 | 单聊不存在群内噪音问题，保留即时“正在处理…”视觉反馈 |
| 新增配置项控制延迟建卡或群聊静默 | 保持配置面极简，避免“产品行为微调变配置地狱” |
| 过滤或屏蔽群聊静默回合的 `log.jsonl` 入站归档 | 保留入站讨论记录在冷存储中，方便后续 `session_search` 追溯群内讨论结论 |

---

## 3. 总体架构与时序

```mermaid
sequenceDiagram
    participant U as 群成员(白名单内)
    participant IN as dingtalk/inbound.ts
    participant RUN as TurnPipeline + SessionHost
    participant SE as session-events.ts
    participant DEL as dingtalk/delivery.ts (群聊延迟建卡)
    participant DT as DingTalk API

    U->>IN: 引用机器人通知 + "@张三 你看下这个报错"
    IN->>IN: allowFrom 放行；提取 quotedBot=true,<br/>otherMentionedUserIds=["staff_zs"]
    IN->>RUN: InboundMessage(text + groupContext)
    RUN->>DEL: openTurn(turn, { quiet: false })
    Note over DEL: isGroup=true → hasWaitingCard=false<br/>不发“正在处理…”等待卡
    RUN->>RUN: 组装 <runtime_turn_context> 含 GroupChat 信号与 [SILENT] 指导

    alt 模型判断：群友借通知讨论，无需回复
        RUN->>SE: message_end (thinking + "[SILENT]", hasToolCalls=false)
        Note over SE: 静默消息：记 logThinking，抑制 emit(reasoning)
        RUN->>SE: turn_end → outcome = { kind: "silent" }
        SE->>DEL: finish({ kind: "silent" })
        DEL->>DEL: finalizeExistingCard → 无活跃卡片，直接跳过
        Note over DT: 零 HTTP 请求 · 群里零消息、零废卡片
    else 模型判断：正在呼叫自己干活（调用工具）
        RUN->>SE: tool.start / 非静默 reasoning
        SE->>DEL: emit(tool.start) → remember() → 宏任务首次建进度卡
        DEL->>DT: createAndDeliver + streaming 进度更新
        RUN->>SE: turn_end → emit(answer)
        DEL->>DT: sendPlain(最终答案) + 进度卡收成一行摘要
    else 模型判断：无需工具，直接简短回复
        RUN->>SE: message_end(reasoning) + turn_end(answer)
        Note over DEL: 微任务 answer 立即取消 reasoning 宏任务定时
        DEL->>DT: sendPlain(最终答案) — 仅 1 条干净消息，无多余卡片
    end
```

### 分层归属（严格遵守 `AGENTS.md` DAG）

| 层 | 文件 | 改动职责 |
| --- | --- | --- |
| 3 | `src/channel/ingress.ts`, `channel-event.ts`, `transport.ts` | 定义传输中立的 `GroupTurnContext` 并作为可选字段挂在 `InboundMessage` / `HumanEvent` / `TurnInfo` |
| 9 | `src/agent/session/session-events.ts` | 抽取 `isSilentFinalText`；不含工具调用且最终静默的助手消息不发射 `reasoning` 事件 |
| 9 | `src/agent/turn/turn-context.ts`, `turn-pipeline.ts` | `renderDeskTurnContext` 接收可选 `groupContext`，仅在群聊回合输出 `GroupChat:` 行 |
| 11 | `src/dingtalk/inbound-media.ts`, `inbound.ts` | 提取 `chatbotUserId` / `isReplyMsg` / `atUsers`；支持引用机器人卡片占位与 `groupContext` 构建 |
| 11 | `src/dingtalk/delivery.ts` | 群聊默认 `hasWaitingCard = false`（延迟建卡）；`sendFinal` 仅在确实预建了等待卡时才覆写等待卡 |
| 12 | `src/runtime/ingress.ts`, `turn-run.ts` | 透传 `groupContext`（`InboundMessage → HumanEvent → TurnInfo`） |

---

## 4. 详细设计决策

### D1. 群聊延迟建卡（`src/dingtalk/delivery.ts`）

1. **区分单聊与群聊**：
   - 在 `ChannelDeliveryController` 构造函数中引入 `parseDingTalkChannelId`（同属 Layer 11 `src/dingtalk/channel-ids.ts`，零跨层依赖）：
     ```ts
     const isGroup = parseDingTalkChannelId(turn.channelId)?.kind === "group";
     this.hasWaitingCard = this.progressStyle !== "none" && !isGroup;
     if (this.hasWaitingCard) this.bumpRevision(true);
     ```
   - **单聊（`!isGroup`）**：`hasWaitingCard = (this.progressStyle !== "none")`，行为与现有一字不差。
   - **群聊（`isGroup`）**：`hasWaitingCard = false`，构造时不调用 `bumpRevision(true)`，不向钉钉发送“正在处理…”等待卡。
2. **修正 `sendFinal` 覆写等待卡条件（`src/dingtalk/delivery.ts:301`）**：
   - 原逻辑：
     ```ts
     if (this.progressStyle !== "none" && !this.hasRecordedProgress()) {
     ```
   - 改为：
     ```ts
     if (this.hasWaitingCard && !this.hasRecordedProgress()) {
     ```
   - 效果对比（`*_then_plain_final` 模式下）：
     - 单聊无进度：已有等待卡 → 把答案直接写进等待卡（不变）；
     - 群聊无进度：未建等待卡 → 直接 `sendPlain` 发一条干净的普通/Markdown 回复（1 次请求，不平白建一张新卡）；
     - 群聊有进度（跑了工具、已建进度卡）：走 `else` 先 `sendPlain` 发答案，再 `finalizeExistingCard` 将进度卡收成一行摘要；
     - `final_card_only` 模式：`deliverAnswer` 仍走 `replaceWithFinal`（不变）。
3. **静默与取消路径零远端调用**：
   - `silence()` → `finalizeExistingCard`：由于 `CardController.activeCards.has(channelId)` 为 `false`，直接返回 `false`，**零 HTTP 请求**。
   - `close()` / `discardCard()`：同理，未建过卡时零远端请求；若中途因调用工具建了进度卡，则正常收尾为“已处理，无需答复。”或“处理已结束。”。
4. **快速思考 + 直接答复不闪卡（微任务取消宏任务）**：
   - `remember()` 通过 `setTimeout(..., 0)` 宏任务合并首帧；若模型输出 `reasoning` 后无工具调用、紧接着在 `turn_end` 发射 `answer`，`sendFinal` 会在同一事件循环的微任务链中置 `this.ending = true` 并 `clearTimeout(this.timer)`，彻底避免为 1ms 的思考凭空多建一张进度卡。

---

### D2. 静默回合抑制思考事件外发（`src/agent/session/session-events.ts`）

抽取纯函数：
```ts
function isSilentFinalText(text: string): boolean {
	const trimmed = text.trim();
	return !trimmed || trimmed === "[SILENT]" || trimmed.startsWith("[SILENT]");
}
```

在 `isMessageEndEvent` 中（`src/agent/session/session-events.ts:333-336`）：
```ts
const suppressReasoning =
	!hasToolCalls &&
	(assistantMsg.stopReason === "error" || assistantMsg.stopReason === "aborted" || isSilentFinalText(text));
for (const thinking of thinkingParts) {
	log.logThinking(logCtx, thinking);
	if (!suppressReasoning) {
		ctx.emit({ type: "reasoning", text: thinking });
	}
}
```

并在 `isTurnEndEvent` 中复用 `isSilentFinalText(finalText)` 判定 `outcome = { kind: "silent" }`。

- **为什么必须做这一步**：任何开启思考的模型在决定回复 `[SILENT]` 前都会输出一段 thinking；若不抑制，该 `reasoning` 事件会在 `turn_end` 之前到达 `delivery.ts`，触发 `remember()` 建出一张进度卡，破坏零卡片静默保证。
- **保留可观测性**：`log.logThinking(logCtx, thinking)` 照常写入服务端日志，排查“为什么模型决定沉默”时有据可查。

---

### D3. 传输中立的群聊触发上下文（Layer 3）

在 `src/channel/ingress.ts` 定义并导出（由 `channel-event.ts`、`transport.ts` 复用）：

```ts
/** Group-chat trigger metadata carried from a transport to the model's per-turn context (spec 078). */
export interface GroupTurnContext {
	/** True when the message replied to / quoted a message sent by this bot. */
	quotedBot?: boolean;
	/** Platform user IDs of other group members also @mentioned in this message (excluding the bot). */
	otherMentionedUserIds?: readonly string[];
	/** Total count of other @mentioned members (when the platform omits staffId for some entries). */
	otherMentionCount?: number;
}
```

在三个同构契约类型上各加一个可选字段 `groupContext?: GroupTurnContext`：
- `InboundMessage`（`src/channel/ingress.ts`）
- `HumanEvent`（`src/channel/channel-event.ts`）
- `TurnInfo`（`src/channel/transport.ts`）

并在 `src/runtime/ingress.ts`（构造 `HumanEvent`）与 `src/runtime/turn-run.ts`（`turnInfoOf`）各透传 1 行。单聊、Web API / TUI、后台唤醒与任务步骤均为 `undefined`。

---

### D4. 钉钉入站信号提取与引用卡片兜底（`inbound-media.ts` & `inbound.ts`）

1. **扩展入站载荷类型**：
   - `InboundMessagePayload`（`src/dingtalk/inbound-media.ts`）与 `DingTalkIncomingMessage`（`src/dingtalk/inbound.ts`）补充：
     ```ts
     chatbotUserId?: string;
     isReplyMsg?: boolean;
     atUsers?: Array<{ dingtalkId?: string; staffId?: string }>;
     ```
2. **识别引用了机器人消息（`quotedBot`）**：
   - 定位 `replied = data.text?.repliedMsg ?? data.repliedMsg`。
   - 判定：`quotedBot = Boolean(replied?.senderId && data.chatbotUserId && replied.senderId === data.chatbotUserId)`。
   - **引用前缀增强（`inbound-media.ts`）**：
     - 当 `quotedBot === true` 时：
       - 若 `extractQuotedSummary(replied)` 有文本内容 → `[引用消息（机器人自己）：<内容>]`；
       - 若 `extractQuotedSummary(replied)` 为空（典型场景：用户引用了机器人发出的 AI 卡片或互动卡片，钉钉回调省略 `content.text`）→ `[引用消息（机器人自己）：<非文本或卡片消息>]`！
     - 当 `quotedBot === false` 时：保持现有逻辑（`[引用消息（张三，userId=staff_zs）：<内容>]` 或 `[引用消息：<内容>]`）。
3. **提取同时 `@` 的其他群成员（`inbound.ts`）**：
   - 仅在群聊（`conversationType === "2"`）时构造 `groupContext`：
     - 遍历 `data.atUsers`（若为数组）：排除 `entry.dingtalkId === data.chatbotUserId`（机器人自己），并按 `entry.staffId?.trim() || entry.dingtalkId?.trim()` 去重；
     - `otherMentionCount = otherEntries.length`；
     - `otherMentionedUserIds = otherEntries.map(e => e.staffId?.trim()).filter(Boolean)`；
     - 构造 `groupContext: GroupTurnContext`（即使全空也传 `{}`，以明确标识“这是一条群聊人类消息”）。
   - 在现有 `runtime.dingtalk.message_received` 日志中附加 `quotedBot` 与 `otherMentionCount`（仅当为真/大于 0 时），便于排障。

---

### D5. `<runtime_turn_context>` 中的群聊静默指导（`turn-context.ts` & `turn-pipeline.ts`）

在 `src/agent/turn/turn-context.ts` 的 `renderDeskTurnContext` 中增加可选参数 `groupContext?: GroupTurnContext`：

- `groupContext === undefined`（单聊 / TUI / 唤醒 / 任务）：**输出与现有一字不差**。
- `groupContext !== undefined`（群聊人类消息）：在 `Channel:` 行之后按 `(quotedBot, otherMentionCount > 0)` 四象限追加**精确对应当前信号先验的一行 `GroupChat:`**（其中 `<others>` 在存在 `otherMentionedUserIds` 时渲染为 `userId=xxx, ...`，否则为 `<N> member(s)`）：

| 信号组合 | 倾向先验 | 渲染的 `GroupChat:` 行 |
| --- | --- | --- |
| **`quotedBot` 且同时 `@` 其他真人**（最强非指令信号） | **默认静默**，除非正文明确要求助手回答或操作 | `GroupChat: Triggered in a group chat by quoting your message while also @mentioning others (<others>). Quoting your message automatically @mentions you in DingTalk, so this is very likely directed at the other mentioned teammate(s) rather than you — default to replying with exactly [SILENT] without calling tools unless the message explicitly asks you to answer or act.` |
| **`quotedBot` 但未 `@` 其他真人**（通常在追问助手） | **默认正常回复**，仅在明显是面向群友的注记/自言自语时静默 | `GroupChat: Triggered in a group chat by quoting your message (no other teammates @mentioned). Quoting your message automatically @mentions you in DingTalk; because no one else is @mentioned, this is usually directed at you — respond normally unless it is clearly just a side note/acknowledgement for teammates, in which case reply with exactly [SILENT] without calling tools.` |
| **非引用机器人，但同时 `@` 其他真人** | **中性语义判断** | `GroupChat: You were @mentioned in a group chat alongside others (<others>). Respond normally if addressed to you; if it is clearly teammates discussing among themselves rather than asking you to answer or act, reply with exactly [SILENT] without calling tools.` |
| **普通群聊直接 `@` 机器人** | **默认正常回复** | `GroupChat: You were @mentioned in a group chat. Respond normally when addressed; if it is clearly not asking you to answer or act, reply with exactly [SILENT] without calling tools.` |

这样既保留了路线 A 的语义准确度（例如 `@张三 先让 @pipiclaw 帮我们查日志` 仍能正确响应），又把“引用机器人 + `@` 他人 → 高概率不需回复；引用机器人 + 未 `@` 他人 → 高概率需回复”的强先验直接交到模型面前，使判断更快、误判率更低。

#### 为什么放在 `<runtime_turn_context>` 而非系统提示词？
1. **常驻 System Prompt 零增长**：`RUNTIME_PROSE_TARGET_UNITS`（350u）和 `RUNTIME_PROMPT_TARGET_UNITS`（700u）均不受影响；
2. **保护 KV Prompt Cache**：同工位下不同频道（单聊、群聊、TUI）继续共享完全一致的 System Prompt 前缀；
3. **按象限精准按需注入**：每轮只带命中的那 1 行，不把四套规则全灌进上下文；
4. **与用户冷存储解耦**：`log.jsonl` 记录纯净用户消息，不混入运行时提示语。

---

## 5. 关键不变量清单

| 编号 | 不变量 | 保证位置 |
| --- | --- | --- |
| **INV-1** | 单聊（`dingtalk:dm:*`）在 `progressStyle !== "none"` 时仍立即发送等待卡，不受本 Spec 影响 | `src/dingtalk/delivery.ts` |
| **INV-2** | 群聊（`dingtalk:group:*`）回合启动时永不发送“正在处理…”等待卡 | `src/dingtalk/delivery.ts` |
| **INV-3** | 群聊回合以 `[SILENT]` 结束且未调用工具（无论是否带 `thinking`），对钉钉侧产生 **0 次远端 API 调用**（零消息、零卡片） | `src/agent/session/session-events.ts` + `src/dingtalk/delivery.ts` |
| **INV-4** | 群聊快速纯文本回复（`*_then_plain_final` 模式、无工具调用）直接走 `sendPlain`，不额外创建卡片 | `src/dingtalk/delivery.ts` |
| **INV-5** | 群聊引用机器人发出的卡片/非文本消息（即使 `repliedMsg.content` 为空）仍准确标记 `quotedBot: true` 与引用前缀 | `src/dingtalk/inbound-media.ts` + `inbound.ts` |
| **INV-6** | 单聊、TUI、后台唤醒与任务步骤的 `<runtime_turn_context>` 字节级不变；常驻 System Prompt 零新增字数 | `src/agent/turn/turn-context.ts` |

---

## 6. 改动文件清单与验证计划

### 6.1 涉及文件地图

| 层 | 文件 | 改动内容 |
| --- | --- | --- |
| 3 | `src/channel/ingress.ts` | 定义 `GroupTurnContext`，`InboundMessage` 增加 `groupContext?` |
| 3 | `src/channel/channel-event.ts` | `HumanEvent` 增加 `groupContext?` |
| 3 | `src/channel/transport.ts` | `TurnInfo` 增加 `groupContext?` |
| 9 | `src/agent/session/session-events.ts` | 抽取 `isSilentFinalText`；静默/错误/中止且无工具调用的助手消息抑制 `emit("reasoning")` |
| 9 | `src/agent/turn/turn-context.ts` | `renderDeskTurnContext` 支持可选 `groupContext` 并渲染 `GroupChat:` 行 |
| 9 | `src/agent/turn/turn-pipeline.ts` | 将 `turn.groupContext` 传入 `gatherTurnContext` → `renderDeskTurnContext` |
| 11 | `src/dingtalk/inbound-media.ts` | 识别 `chatbotUserId` / `isReplyMsg` / `quotedBot`；支持引用机器人消息标识与无正文卡片占位 |
| 11 | `src/dingtalk/inbound.ts` | 提取 `chatbotUserId` / `isReplyMsg` / `atUsers`，群聊构造 `groupContext` 并记入接收日志 |
| 11 | `src/dingtalk/delivery.ts` | 群聊 `hasWaitingCard = false`（延迟建卡）；`sendFinal` 仅在 `hasWaitingCard` 为真时覆写等待卡 |
| 12 | `src/runtime/ingress.ts`, `turn-run.ts` | 透传 `groupContext` |
| 文档 | `dev-docs/architecture.md` | 实施后同步“投递层”群聊延迟建卡说明 |

### 6.2 验证与测试计划

1. **单元测试**：
   - `test/dingtalk-delivery.test.ts`（扩展）：
     - 群聊（`dingtalk:group:...`）在 `full_progress_then_plain_final` 下：回合开始不发等待卡；直接 `[SILENT]` 收尾时 `replaceCard` / `finalizeCard` / `finalizeExistingCard` / `sendPlain` 全部 0 调用；无工具直接答复走 `sendPlain`（0 卡片）；调用工具后才首次建进度卡，最终 `sendPlain` + 进度卡收尾。
     - 单聊（`dingtalk:dm:...`）仍保持回合开始即发等待卡（回归守护）。
   - `test/inbound-media.test.ts`（扩展）：
     - `repliedMsg.senderId === chatbotUserId` 时标记 `（机器人自己）`；引用机器人非文本/空 content 卡片时保留 `[引用消息（机器人自己）：<非文本或卡片消息>]`。
   - `test/dingtalk.test.ts`（扩展）：
     - 群聊入站解析 `chatbotUserId` + `atUsers` 排除机器人自身并产出 `groupContext`（`quotedBot`、`otherMentionedUserIds`、`otherMentionCount`）；单聊不产 `groupContext`。
   - `test/turn-prompt.test.ts`（扩展）或 `session-events` 单测：
     - 验证带 `thinking` + `[SILENT]`（无工具调用）的 `message_end` 不发射 `reasoning` 事件；
     - 验证 `renderDeskTurnContext` 在无 `groupContext`（单聊不变）及四象限 `groupContext` 组合下分别产出对应先验的 `GroupChat:` 行。
2. **确定性 E2E（`test/e2e/deterministic/`）**：
   - 扩展 `group-outbound.test.ts`（或增加一个聚焦用例）：模拟群里引用机器人消息并同时 `@` 他人的真实入站帧 → 验证发给 mock provider 的请求体包含 `GroupChat:` 信号与 `[引用消息（机器人自己）` → mock provider 返回带 `thinking` 的 `[SILENT]` → 验证该回合对钉钉 **0 次卡片/消息投递**（mutation check：恢复 `delivery.ts` 群聊抢跑建卡或恢复 `session-events.ts` 静默发射 `reasoning`，断言立即失败）。
3. **工程门禁**：
   - `npx biome check`、`npm run typecheck`、`npm run arch`、`npm run deadcode`、定向 unit + e2e。
4. **真实钉钉手工冒烟**：
   - ① 在群里引用机器人发的通知，发一句 `@张三 你帮我看下这个` → 群里无等待卡、无“已处理，无需答复。”、无回复（彻底静默）；
   - ② 在群里引用同一条通知，发一句 `帮我把刚才这个报错的日志查一下` → 正常开始调用工具、弹出进度卡并回复；
   - ③ 切回单聊发一句普通问题 → 依然第一时间弹出“正在处理…”等待卡（单聊体验不变）。
