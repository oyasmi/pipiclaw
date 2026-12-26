import { describe, expect, it } from "vitest";
import { handleSessionEvent, type SessionEventHandlerContext } from "../src/agent/session/session-events.js";
import { renderDeskTurnContext } from "../src/agent/turn/turn-context.js";
import { formatUserMessage } from "../src/agent/turn/turn-input.js";
import { TurnOutput } from "../src/agent/turn/turn-output.js";
import { assembleTurnPrompt, type TurnPromptParts } from "../src/agent/turn/turn-prompt.js";
import { createEmptyRunState } from "../src/agent/types.js";
import type { TurnEvent } from "../src/channel/channel-context.js";
import type { DeskConversation } from "../src/desk/types.js";
import type { UsageLedger } from "../src/usage/ledger.js";

function parts(overrides: Partial<TurnPromptParts> = {}): TurnPromptParts {
	return {
		clippedInput: "ship it",
		userMessage: "[2026-08-28 10:00] [Tester]: ship it",
		preserveRawInput: false,
		channelCapsule: "<runtime_turn_context>\nChannel directory: /w/dingtalk:dm:1\n</runtime_turn_context>",
		durableMemoryBootstrap: "",
		taskDigest: "",
		...overrides,
	};
}

describe("assembleTurnPrompt", () => {
	it("orders runtime context ahead of the user message, least turn-specific block first", () => {
		const { text } = assembleTurnPrompt(
			parts({
				durableMemoryBootstrap: "<memory_bootstrap>B</memory_bootstrap>",
				taskDigest: "<task_agenda>D</task_agenda>",
			}),
		);

		expect(text).toContain("<user_message>\n[2026-08-28 10:00] [Tester]: ship it\n</user_message>");
		const positions = [
			text.indexOf("<memory_bootstrap>"),
			text.indexOf("<task_agenda>"),
			text.indexOf("<runtime_turn_context>"),
			text.indexOf("<user_message>"),
		];
		expect(positions.every((position) => position >= 0)).toBe(true);
		expect(positions).toEqual([...positions].sort((a, b) => a - b));
	});

	describe("preserveRawInput", () => {
		it("forwards a parameterized command byte-for-byte and drops runtime context", () => {
			const { text, stats } = assembleTurnPrompt(
				parts({
					clippedInput: "/compact keep decisions",
					preserveRawInput: true,
					durableMemoryBootstrap: "memory",
					taskDigest: "agenda",
				}),
			);
			expect(text).toBe("/compact keep decisions");
			expect(stats.userMessageChars).toBe("/compact keep decisions".length);
			expect(stats.channelCapsuleUnits).toBeGreaterThan(0);
		});
	});
});

describe("group silent turn context and reasoning suppression (spec 078)", () => {
	const conversation: DeskConversation = {
		desk: "default",
		deskDir: "/w/desk-default",
		cwd: "/w/desk-default",
		channelId: "dingtalk:group:cid_1",
		conversation: "group-1",
		conversationDir: "/w/desk-default/conversations/group-1",
	};

	it("renders quadrant-specific GroupChat priors in <runtime_turn_context> while leaving non-group turns untouched", () => {
		const dmCapsule = renderDeskTurnContext(conversation, "私聊「Owner」", "/w");
		expect(dmCapsule).not.toContain("GroupChat:");

		const strongSilent = renderDeskTurnContext(conversation, "群「研发」", "/w", {
			quotedBot: true,
			otherMentionedUserIds: ["staff_zs"],
			otherMentionCount: 1,
		});
		expect(strongSilent).toContain("userId=staff_zs");
		expect(strongSilent).toContain("default to replying with exactly [SILENT] without calling tools");

		const quoteOnly = renderDeskTurnContext(conversation, "群「研发」", "/w", { quotedBot: true });
		expect(quoteOnly).toContain("usually directed at you");
		expect(quoteOnly).toContain("[SILENT]");

		const othersOnly = renderDeskTurnContext(conversation, "群「研发」", "/w", { otherMentionCount: 2 });
		expect(othersOnly).toContain("2 members");
		expect(othersOnly).toContain("[SILENT]");

		const plainGroup = renderDeskTurnContext(conversation, "群「研发」", "/w", {});
		expect(plainGroup).toContain("You were @mentioned in a group chat.");

		const fixedNow = new Date("2026-12-10T16:30:00+08:00");
		expect(formatUserMessage("看下日志", "张三", fixedNow)).toMatch(/\[张三\]: 看下日志$/);
		expect(formatUserMessage("看下日志", "张三", fixedNow, "staff_zs")).toMatch(
			/\[张三 \(userId=staff_zs\)\]: 看下日志$/,
		);
	});

	it("suppresses reasoning emission for tool-free [SILENT] messages while preserving reasoning for normal answers", () => {
		const runMessageEnd = (content: unknown[]) => {
			const events: TurnEvent[] = [];
			const ctx = new TurnOutput({ emit: (e) => events.push(e), finish: async () => {} }, conversation.channelId);
			const handlerCtx: SessionEventHandlerContext = {
				ctx,
				logCtx: { channelId: conversation.channelId, userName: "Owner" },
				queue: { enqueue: async (fn) => await fn() },
				pendingTools: new Map(),
				store: null,
				runState: createEmptyRunState(),
				memoryLifecycle: { noteCompletedAssistantTurn: () => {} } as never,
				ledger: { record: () => {} } as unknown as UsageLedger,
			};
			handleSessionEvent(
				{
					type: "message_end",
					message: { role: "assistant", content, stopReason: "stop" },
				} as never,
				handlerCtx,
			);
			return events;
		};

		const silentEvents = runMessageEnd([
			{ type: "thinking", thinking: "teammates are talking to each other, stay silent" },
			{ type: "text", text: "[SILENT]" },
		]);
		expect(silentEvents.some((e) => e.type === "reasoning")).toBe(false);

		const normalEvents = runMessageEnd([
			{ type: "thinking", thinking: "user asked me to check logs" },
			{ type: "text", text: "好的，我来查一下。" },
		]);
		expect(normalEvents.some((e) => e.type === "reasoning")).toBe(true);
	});

	it("holds back [SILENT] (note) streaming deltas and flushes only if text diverges past a standalone silent note", () => {
		const runStream = (chunks: string[], finalText: string) => {
			const events: TurnEvent[] = [];
			const ctx = new TurnOutput({ emit: (e) => events.push(e), finish: async () => {} }, conversation.channelId);
			const handlerCtx: SessionEventHandlerContext = {
				ctx,
				logCtx: { channelId: conversation.channelId, userName: "Owner" },
				queue: { enqueue: async (fn) => await fn() },
				pendingTools: new Map(),
				store: null,
				runState: createEmptyRunState(),
				memoryLifecycle: { noteCompletedAssistantTurn: () => {} } as never,
				ledger: { record: () => {} } as unknown as UsageLedger,
			};
			handleSessionEvent({ type: "message_start", message: { role: "assistant" } } as never, handlerCtx);
			for (const delta of chunks) {
				handleSessionEvent(
					{
						type: "message_update",
						message: { role: "assistant", content: [] },
						assistantMessageEvent: { type: "text_delta", delta },
					} as never,
					handlerCtx,
				);
			}
			handleSessionEvent(
				{
					type: "message_end",
					message: { role: "assistant", content: [{ type: "text", text: finalText }], stopReason: "stop" },
				} as never,
				handlerCtx,
			);
			return events.filter((e) => e.type === "text.delta").map((e) => e.delta);
		};

		expect(runStream(["[SILENT]", " (", "已在回复中说明", ")"], "[SILENT] (已在回复中说明)")).toEqual([]);
		expect(
			runStream(["[SILENT]", " (", "note", ")", " actually reply"], "[SILENT] (note) actually reply").join(""),
		).toBe("[SILENT] (note) actually reply");
	});
});
