import { afterEach, describe, expect, it, vi } from "vitest";
import { WORK_CARD_GRACE_MS } from "../../../src/dingtalk/delivery.js";
import { createDeterministicHarness, type DeterministicHarness, reply } from "../../support/runtime-harness.js";

describe("E2E deterministic: progress, reactions & silent turns", () => {
	let harness: DeterministicHarness;
	afterEach(async () => {
		await harness.shutdown();
	});

	it("awaited completion wakes create no progress cards or reactions while waiting, whether they answer or stay silent", async () => {
		// Regression: awaited job/subagent wakes used to prime a card, then clear it on [SILENT].
		// Mutation check: opening background turns with quiet: false allows progress card creation
		// and makes this case fail.
		harness = await createDeterministicHarness();
		for (const [marker, answer] of [
			["SILENT_WAKE", "[SILENT]"],
			["RESULT_WAKE", "result"],
		]) {
			harness.model.script.route({
				name: marker,
				when: (r) => r.isMainTurn && r.lastUserText.includes(marker),
				respond: [reply.text(answer)],
			});
			const gate = harness.model.script.hold({
				when: (r) => r.isMainTurn && r.lastUserText.includes(marker),
			});
			const before = harness.deliveries.length;
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
			const wake = harness.sendWake(marker, { presentation: "awaited" });
			try {
				await gate.arrived;
				expect(harness.deliveries.slice(before).filter((d) => d.method !== "discardCard")).toHaveLength(0);
			} finally {
				vi.useRealTimers();
				gate.release();
				await wake;
			}
			const visible = harness.deliveries.slice(before).filter((d) => d.method !== "discardCard");
			expect(visible.map((d) => d.method)).toEqual(answer === "[SILENT]" ? [] : ["sendPlain"]);
		}
	});

	it("A8: human turns ack with emoji reactions instead of waiting cards, open DM progress cards lazily on tools, and leave silent turns card-free", async () => {
		// Regression: eager DM waiting cards leaked ghost cards on quick/silent turns and mixed
		// ack feedback with progress display. Now inbound messages ack via `addReaction`/`clearReaction`,
		// fast or silent turns open zero cards, and DM tool turns open a card only after WORK_CARD_GRACE_MS.
		// Mutation check (verified): suppressing `addReaction` in `src/dingtalk/inbound.ts` fails the
		// pre-release reaction assertion (`expected [] to deeply equal ['addReaction']`).
		harness = await createDeterministicHarness();
		const inbound = (
			harness.bot as unknown as {
				inbound: { onStreamMessage: (data: Record<string, unknown>) => Promise<void> };
			}
		).inbound;
		const dmInbound = (msgId: string, content: string) =>
			inbound.onStreamMessage({
				msgId,
				senderStaffId: "e2e_user",
				senderNick: "E2E Tester",
				conversationId: "cid_dm_e2e",
				conversationType: "1",
				msgtype: "text",
				text: { content },
			});

		harness.model.script.route({
			name: "answer",
			when: (r) => r.isMainTurn && r.lastUserText.includes("ANSWER_ME"),
			respond: [reply.text("这是给用户的正式答复。")],
			repeat: true,
		});
		harness.model.script.route({
			name: "silent-msg",
			when: (r) => r.isMainTurn && r.lastUserText.includes("随便说点什么"),
			respond: [reply.text("[SILENT]")],
			repeat: true,
		});
		harness.model.script.route({
			name: "tool-turn",
			when: (r) => r.isMainTurn && r.lastUserText.includes("RUN_TOOL"),
			respond: [reply.toolCall("bash", { command: "echo hi" }), reply.text("工具执行完成。")],
		});
		harness.model.script.route({
			name: "silent-wake",
			when: (r) => r.isMainTurn && r.lastUserText.includes("JOB:x"),
			respond: [reply.text("[SILENT]")],
			repeat: true,
		});

		// 1. Fast DM answer: immediate reaction ack before provider responds, zero cards, plain answer + recall.
		const gate = harness.model.script.hold({
			when: (r) => r.isMainTurn && r.lastUserText.includes("ANSWER_ME"),
		});
		let before = harness.deliveries.length;
		const sending = dmInbound("dm-fast-1", "ANSWER_ME 请回复");
		try {
			await gate.arrived;
			expect(harness.deliveries.slice(before).map((d) => d.method)).toEqual(["addReaction"]);
		} finally {
			gate.release();
			await sending;
			await harness.waitForIdle();
		}
		expect(harness.deliveries.slice(before).map((d) => d.method)).toEqual([
			"addReaction",
			"sendPlain",
			"discardCard",
			"clearReaction",
		]);

		// 2. Silent DM turn: reaction attaches and recalls with zero cards and zero plain messages.
		before = harness.deliveries.length;
		await dmInbound("dm-silent-1", "随便说点什么");
		await harness.waitForIdle();
		expect(harness.deliveries.slice(before).map((d) => d.method)).toEqual([
			"addReaction",
			"discardCard",
			"clearReaction",
		]);

		// 3. DM tool turn held past WORK_CARD_GRACE_MS opens a lazy progress card, answers plainly, folds card, recalls reaction.
		const toolSecondCallGate = harness.model.script.hold({
			when: (r) => r.isMainTurn && r.lastUserText.includes("RUN_TOOL") && r.messages.some((m) => m.role === "tool"),
		});
		before = harness.deliveries.length;
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
		const toolSending = dmInbound("dm-tool-1", "RUN_TOOL");
		try {
			await toolSecondCallGate.arrived;
			expect(harness.deliveries.slice(before).some((d) => d.method === "replaceCard")).toBe(false);
			await vi.advanceTimersByTimeAsync(WORK_CARD_GRACE_MS);
			expect(harness.deliveries.slice(before).some((d) => d.method === "replaceCard")).toBe(true);
		} finally {
			vi.useRealTimers();
			toolSecondCallGate.release();
			await toolSending;
			await harness.waitForIdle();
		}
		const toolMethods = harness.deliveries.slice(before).map((d) => d.method);
		expect(toolMethods[0]).toBe("addReaction");
		expect(toolMethods).toContain("replaceCard");
		expect(toolMethods).toContain("sendPlain");
		expect(toolMethods).toContain("finalizeExistingCard");
		expect(toolMethods.at(-1)).toBe("clearReaction");

		// 4. Background wake that ends [SILENT] -> zero cards, zero reactions, zero messages.
		before = harness.deliveries.length;
		await harness.sendWake("[JOB:x] 后台检查完成。", { presentation: "background" as never });
		expect(harness.deliveries.slice(before).filter((d) => d.method !== "discardCard")).toEqual([]);
	});
});
