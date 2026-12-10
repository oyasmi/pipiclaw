import { describe, expect, it, vi } from "vitest";
import { planTurnRecovery } from "../src/agent/turn/turn-recovery.js";
import type { GroupMessenger } from "../src/channel/transport.js";
import { withToolDetails } from "../src/tools/contract/details.js";
import { describeToolCall } from "../src/tools/contract/presentation.js";
import { createSendGroupMessageTool } from "../src/tools/send-group-message.js";

function makeTool(channelId: string, messenger: GroupMessenger) {
	return withToolDetails(createSendGroupMessageTool({ channelId, groupMessenger: messenger }), "send_group_message");
}

describe("send_group_message tool", () => {
	it("defaults to the current group, deduplicates mentions, and includes [SILENT] hint when targeting the same group", async () => {
		const send = vi.fn(async () => ({ ok: true, delivery: "session_webhook" as const, mentionsDelivered: true }));
		const tool = makeTool("dingtalk:group:cid_1", {
			listGroups: () => [{ channelId: "dingtalk:group:cid_1", name: "研发联调群" }],
			send,
		});

		const result = await tool.execute("call-1", {
			text: "预发已就绪",
			mentions: [{ userId: "staff_zs", name: "张三" }, { userId: "staff_zs", name: "重复" }, { userId: "  " }],
		});

		expect(send).toHaveBeenCalledWith("dingtalk:group:cid_1", {
			text: "预发已就绪",
			mentions: [{ userId: "staff_zs", name: "张三" }],
		});
		const text = (result.content[0] as { text: string }).text;
		expect(text).toContain("研发联调群");
		expect(text).toContain("session_webhook");
		expect(text).toContain("@张三");
		expect(text).toContain("[SILENT]");
	});

	it("rejects missing or unknown group channelId with a RecoverableToolError listing known groups", async () => {
		const send = vi.fn();
		const tool = makeTool("dingtalk:dm:owner", {
			listGroups: () => [
				{ channelId: "dingtalk:group:cid_a", name: "研发联调群" },
				{ channelId: "dingtalk:group:cid_b", name: "发布通知群" },
			],
			send,
		});

		const missing = await tool.execute("call-2", { text: "hi" });
		expect(missing.details).toEqual({ kind: "send_group_message", recoverable: true });
		const missingText = (missing.content[0] as { text: string }).text;
		expect(missingText).toContain("dingtalk:group:cid_a (研发联调群)");
		expect(missingText).toContain("dingtalk:group:cid_b (发布通知群)");
		expect(send).not.toHaveBeenCalled();

		const emptyMessengerTool = makeTool("dingtalk:dm:owner", { listGroups: () => [], send });
		const noneKnown = await emptyMessengerTool.execute("call-3", { text: "hi" });
		expect(noneKnown.details).toEqual({ kind: "send_group_message", recoverable: true });
		expect((noneKnown.content[0] as { text: string }).text).toContain("No DingTalk group is known yet");
	});

	it("reports plain_fallback honestly when real @mentions could not be triggered", async () => {
		const tool = makeTool("dingtalk:dm:owner", {
			listGroups: () => [{ channelId: "dingtalk:group:cid_a", name: "研发联调群" }],
			send: async () => ({ ok: true, delivery: "plain_fallback", mentionsDelivered: false }),
		});

		const result = await tool.execute("call-4", {
			channelId: "dingtalk:group:cid_a",
			text: "可以联调了",
			mentions: [{ userId: "staff_zs", name: "张三" }],
		});
		const text = (result.content[0] as { text: string }).text;
		expect(text).toContain("without real @ notification");
		expect(text).not.toContain("[SILENT]");
	});

	it("renders concise Chinese progress labels and plans crash recovery for interrupted calls", () => {
		expect(describeToolCall("send_group_message", { text: "hi" })).toBe("发送群消息");
		expect(describeToolCall("send_group_message", { mentions: [{ userId: "u1", name: "张三" }] })).toBe(
			"发送群消息 · @张三",
		);
		expect(
			describeToolCall("send_group_message", {
				mentions: [
					{ userId: "u1", name: "张三" },
					{ userId: "u2", name: "李四" },
					{ userId: "u3", name: "王五" },
				],
			}),
		).toBe("发送群消息 · @张三、李四 等 3 人");

		const plan = planTurnRecovery([
			{
				type: "message",
				id: "m1",
				parentId: null,
				timestamp: new Date().toISOString(),
				message: {
					role: "assistant",
					content: [{ type: "toolCall", id: "tc1", name: "send_group_message", arguments: { text: "hi" } }],
					api: "openai-completions",
					provider: "mock",
					model: "mock",
					usage: {
						input: 0,
						output: 0,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 0,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					stopReason: "toolUse",
					timestamp: Date.now(),
				},
			},
		]);
		expect(plan).toEqual({
			kind: "append-tool-results",
			calls: [{ id: "tc1", name: "send_group_message", entryIndex: 0 }],
		});
	});
});
