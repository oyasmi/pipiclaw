import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createDeterministicHarness, type DeterministicHarness, reply } from "../../support/runtime-harness.js";

describe("E2E deterministic: proactive group messaging and @mentions (spec 077)", () => {
	let harness: DeterministicHarness;
	afterEach(async () => {
		await harness.shutdown();
	});

	it("discovers a DingTalk group via real inbound, posts cross-channel @mentions from DM, archives to target group log.jsonl, and exposes send_group_message to TaskLane", async () => {
		// Regression: spec 077 proactive group messaging across DM, group, TUI, events, and TaskLane.
		// Mutation checks:
		// 1. Omit `groupMessenger` from `runnerPaths` in `src/runtime/bootstrap.ts` -> `send_group_message` is missing
		//    from both DM and TaskLane provider tool lists and no `sendGroupMessage` delivery is captured.
		// 2. Remove `archiveBotResponse` in `createGroupMessenger` (`src/runtime/transports.ts`) -> target group's
		//    `log.jsonl` does not record the cross-channel outbound message.
		harness = await createDeterministicHarness({ services: true });
		const groupChannelId = "dingtalk:group:cid_release_sync";

		// 1. Register the group through the real DingTalk inbound path (auto-binds to default desk,
		//    persists conversations.json + CHANNELS.md).
		harness.model.script.route({
			name: "group-init",
			when: (r) => r.isMainTurn && r.lastUserText.includes("GROUP_INIT"),
			respond: [reply.text("群已就绪")],
		});
		const inbound = (
			harness.bot as unknown as {
				inbound: { onStreamMessage: (data: Record<string, unknown>) => Promise<void> };
			}
		).inbound;
		await inbound.onStreamMessage({
			msgId: "group-init-1",
			senderStaffId: "e2e_user",
			senderNick: "E2E Tester",
			conversationId: "cid_release_sync",
			conversationType: "2",
			conversationTitle: "研发联调群",
			sessionWebhook: "https://oapi.dingtalk.com/robot/sendBySession?session=e2e_tok",
			sessionWebhookExpiredTime: Date.now() + 3_600_000,
			msgtype: "text",
			text: { content: "GROUP_INIT" },
		});
		await harness.bot.whenDelivered((d) => d.channelId === groupChannelId && d.text?.includes("群已就绪") === true);
		// Group reply automatically @mentions the asker, and prompt includes the group speaker's userId.
		const groupInitReq = harness.model.requests.find((r) => r.matchedRoute === "group-init");
		expect(groupInitReq?.lastUserText).toContain("[E2E Tester (userId=e2e_user)]:");
		const groupInitReply = harness.deliveries.find(
			(d) => d.channelId === groupChannelId && d.method === "sendPlain" && d.text?.includes("群已就绪") === true,
		);
		expect(groupInitReply?.mentions).toEqual([{ userId: "e2e_user", name: "E2E Tester" }]);

		// 2. From DM, ask the assistant to notify Zhang San in the group via send_group_message.
		harness.model.script.route({
			name: "dm-notify-group",
			when: (r) => r.isMainTurn && r.lastUserText.includes("NOTIFY_ZHANGSAN"),
			respond: [
				reply.toolCall("send_group_message", {
					channelId: groupChannelId,
					text: "预发已部署完成，可以联调了",
					mentions: [{ userId: "staff_zhangsan", name: "张三" }],
				}),
				reply.text("已通知张三"),
			],
		});
		await harness.sendUserMessage("NOTIFY_ZHANGSAN");

		const dmReq = harness.model.requests.find((r) => r.matchedRoute === "dm-notify-group");
		expect(dmReq?.tools).toContain("send_group_message");

		const groupDelivery = harness.deliveries.find(
			(d) => d.method === "sendGroupMessage" && d.channelId === groupChannelId,
		);
		expect(groupDelivery).toMatchObject({
			method: "sendGroupMessage",
			channelId: groupChannelId,
			text: "预发已部署完成，可以联调了",
			mentions: [{ userId: "staff_zhangsan", name: "张三" }],
			delivery: "session_webhook",
		});

		// Target group's archive log.jsonl (auto-bound to default desk) records the cross-channel outbound message.
		const defaultConvsDir = join(harness.workspaceDir, "desk-default", "conversations");
		const groupConvDir = readdirSync(defaultConvsDir).find((name) => name.startsWith("group-"));
		expect(groupConvDir).toBeDefined();
		const groupLogPath = join(defaultConvsDir, groupConvDir!, "log.jsonl");
		expect(existsSync(groupLogPath)).toBe(true);
		expect(readFileSync(groupLogPath, "utf-8")).toContain("预发已部署完成，可以联调了");

		// 3. TaskLane step also receives `send_group_message` and can proactively post to the group.
		const taskId = "notify-group-task";
		harness.model.script.route({
			name: "chat-create-task",
			when: (r) => r.isMainTurn && r.lastUserText.includes("START_GROUP_TASK"),
			respond: [
				reply.toolCall("task_create", {
					id: taskId,
					title: "Notify group",
					goal: "Post release ready notice to group",
					dod: "- [x] Group notified",
				}),
				reply.text("已创建后台任务"),
			],
		});
		harness.model.script.route({
			name: "task-notify-group",
			when: (r) => r.isMainTurn && r.lastUserText.includes(`[TASK_STEP:${taskId} #1]`),
			respond: [
				reply.toolCall("send_group_message", {
					channelId: groupChannelId,
					text: "后台任务已完成，通知群内知晓",
					mentions: [{ userId: "staff_zhangsan", name: "张三" }],
				}),
				reply.toolCall("task_close", {
					id: taskId,
					outcome: "complete",
					note: "已通知研发联调群",
				}),
				reply.text("Done"),
			],
		});
		await harness.sendUserMessage("START_GROUP_TASK");
		await harness.runtime.taskLane.runOnce();
		await harness.bot.whenDelivered(
			(d) =>
				d.method === "sendGroupMessage" &&
				d.channelId === groupChannelId &&
				d.text === "后台任务已完成，通知群内知晓",
		);
		const taskReq = harness.model.requests.find((r) => r.matchedRoute === "task-notify-group");
		expect(taskReq?.tools).toContain("send_group_message");

		// 4. Spec 078: group message quoting the bot while @mentioning another teammate carries the
		//    default-silent prior into `<runtime_turn_context>`; replying `[SILENT]` leaves zero
		//    cards and zero messages in the group.
		//    Mutation check: revert `hasWaitingCard` deferral in `src/dingtalk/delivery.ts` ->
		//    `groupSideDeliveries` records a waiting `replaceCard` and `finalizeExistingCard`.
		const deliveriesBeforeSilent = harness.deliveries.length;
		harness.model.script.route({
			name: "group-side-discussion-silent",
			when: (r) => r.isMainTurn && r.lastUserText.includes("SIDE_DISCUSSION_CHECK"),
			respond: [reply.text("[SILENT]")],
		});
		await inbound.onStreamMessage({
			msgId: "group-silent-1",
			senderStaffId: "e2e_user",
			senderNick: "E2E Tester",
			conversationId: "cid_release_sync",
			conversationType: "2",
			conversationTitle: "研发联调群",
			chatbotUserId: "$:LWCP_v1:$bot_id",
			atUsers: [{ dingtalkId: "$:LWCP_v1:$bot_id" }, { dingtalkId: "$:LWCP_v1:$zs", staffId: "staff_zhangsan" }],
			text: {
				content: "@张三 SIDE_DISCUSSION_CHECK 你看下这个告警",
				repliedMsg: { senderId: "$:LWCP_v1:$bot_id", content: { text: "预发已部署完成，可以联调了" } },
			},
		});
		// Wait deterministically for the group silent turn to settle by sending a marker on DM
		// or waiting until `discardCard` fires for the group turn.
		await harness.bot.whenDelivered(
			(d) =>
				d.channelId === groupChannelId &&
				d.method === "discardCard" &&
				harness.deliveries.indexOf(d) >= deliveriesBeforeSilent,
		);
		const silentReq = harness.model.requests.find((r) => r.matchedRoute === "group-side-discussion-silent");
		expect(silentReq?.lastUserText).toContain("[引用消息（机器人自己）：预发已部署完成，可以联调了]");
		expect(silentReq?.lastUserText).toContain("userId=staff_zhangsan");
		expect(silentReq?.lastUserText).toContain("default to replying with exactly [SILENT]");

		const groupSideDeliveries = harness.deliveries
			.slice(deliveriesBeforeSilent)
			.filter((d) => d.channelId === groupChannelId && d.method !== "discardCard");
		expect(groupSideDeliveries).toEqual([]);
	});
});
