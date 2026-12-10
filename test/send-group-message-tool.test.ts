import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { planTurnRecovery } from "../src/agent/turn/turn-recovery.js";
import type { GroupMessenger } from "../src/channel/transport.js";
import { createFileStore } from "../src/file-store.js";
import { scopeGroupMessenger } from "../src/runtime/transports.js";
import { withToolDetails } from "../src/tools/contract/details.js";
import { describeToolCall } from "../src/tools/contract/presentation.js";
import { createSendGroupMessageTool } from "../src/tools/send-group-message.js";
import { createSendMediaTool } from "../src/tools/send-media.js";
import { useTempDirs } from "./helpers/fixtures.js";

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

		// Reject @ALL broadcast bypass and encrypted DingTalk IDs.
		const atAll = await tool.execute("call-all", { text: "通知", mentions: [{ userId: "@ALL" }] });
		expect(atAll.details).toEqual({ kind: "send_group_message", recoverable: true });
		expect((atAll.content[0] as { text: string }).text).toContain("@all");
		const encrypted = await tool.execute("call-enc", { text: "通知", mentions: [{ userId: "$:LWCP_v1:$abc" }] });
		expect(encrypted.details).toEqual({ kind: "send_group_message", recoverable: true });

		// Task sessions targeting their originating group must NOT receive a `[SILENT]` instruction.
		const taskTool = withToolDetails(
			createSendGroupMessageTool({
				channelId: "dingtalk:group:cid_1",
				isTaskSession: true,
				groupMessenger: {
					listGroups: () => [{ channelId: "dingtalk:group:cid_1", name: "研发联调群" }],
					send,
				},
			}),
			"send_group_message",
		);
		const taskRes = await taskTool.execute("call-task", { text: "任务阶段结果" });
		expect((taskRes.content[0] as { text: string }).text).not.toContain("[SILENT]");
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

describe("send_media cross-group delivery", () => {
	const makeTempDir = useTempDirs("pipiclaw-send-media-");

	it("allows sending attachments from TUI/DM to a known group and rejects missing/unknown group targets cleanly", async () => {
		const dir = makeTempDir();
		const reportPath = join(dir, "report.pdf");
		writeFileSync(reportPath, Buffer.from("%PDF-1.4 test"));

		const groupSendMedia = vi.fn(async () => ({ ok: true }));
		const messenger: GroupMessenger = {
			listGroups: () => [{ channelId: "dingtalk:group:cid_dev", name: "研发联调群" }],
			send: vi.fn(async () => ({ ok: true })),
			sendMedia: groupSendMedia,
		};
		const tuiTool = withToolDetails(
			createSendMediaTool(createFileStore(), {
				channelId: "webapi:conv_1",
				groupMessenger: messenger,
				securityContext: { agentWorkspaceDir: dir, cwd: dir },
			}),
			"send_media",
		);

		// Omitting channelId on a non-media channel (TUI) lists known groups.
		const missingTarget = await tuiTool.execute("m1", { path: "report.pdf" });
		expect(missingTarget.details).toEqual({ kind: "send_media", recoverable: true });
		expect((missingTarget.content[0] as { text: string }).text).toContain("dingtalk:group:cid_dev (研发联调群)");
		expect(groupSendMedia).not.toHaveBeenCalled();

		// Passing a known group channelId uploads and delivers to that group.
		const delivered = await tuiTool.execute("m2", { path: "report.pdf", channelId: "dingtalk:group:cid_dev" });
		expect(groupSendMedia).toHaveBeenCalledWith(
			"dingtalk:group:cid_dev",
			expect.objectContaining({ fileName: "report.pdf", kind: "file" }),
		);
		expect((delivered.content[0] as { text: string }).text).toContain('group "研发联调群"');

		// Passing an unknown channelId rejects with known groups.
		const unknown = await tuiTool.execute("m3", { path: "report.pdf", channelId: "dingtalk:group:cid_fake" });
		expect(unknown.details).toEqual({ kind: "send_media", recoverable: true });
		expect((unknown.content[0] as { text: string }).text).toContain("Unknown group channel");

		// Desk-scoped GroupMessenger hides and refuses groups outside allowed desks.
		const scoped = scopeGroupMessenger(
			{
				listGroups: () => [
					{ channelId: "dingtalk:group:cid_lab", name: "实验群" },
					{ channelId: "dingtalk:group:cid_prod", name: "生产群" },
				],
				send: vi.fn(async () => ({ ok: true })),
				sendMedia: groupSendMedia,
			},
			(id) => id === "dingtalk:group:cid_lab",
		);
		expect(scoped.listGroups().map((g) => g.channelId)).toEqual(["dingtalk:group:cid_lab"]);
		expect(await scoped.send("dingtalk:group:cid_prod", { text: "nope" })).toMatchObject({ ok: false });
		expect(
			await scoped.sendMedia!("dingtalk:group:cid_prod", {
				data: Buffer.from("x"),
				fileName: "a.txt",
				kind: "file",
			}),
		).toMatchObject({ ok: false });
	});
});
