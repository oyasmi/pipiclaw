import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { getActiveSessionRefPath } from "../../../src/channel/active-session-store.js";
import { createDeterministicHarness, type DeterministicHarness, reply } from "../../support/runtime-harness.js";

describe("E2E deterministic: concurrency & boundaries", () => {
	let harness: DeterministicHarness;
	afterEach(async () => {
		await harness.shutdown();
	});

	it("A4: messages that arrive mid-turn are serialized, not interleaved, and all answered", async () => {
		// Catches the per-channel queue starting a second model turn before its current turn ends.
		// Mutation: finalizing every card twice fails the ordered delivery-count assertion.
		harness = await createDeterministicHarness();
		harness.model.script.route({
			name: "turn",
			when: (r) => r.isMainTurn,
			respond: [reply.text("ans-1"), reply.text("ans-2"), reply.text("ans-3")],
		});
		const gate = harness.model.script.hold({ when: (r) => r.isMainTurn && r.lastUserText.includes("MSG_ONE") });

		try {
			await harness.sendUserMessageNoWait("MSG_ONE");
			await gate.arrived;
			await harness.sendUserMessageNoWait("MSG_TWO");
			await harness.sendUserMessageNoWait("MSG_THREE");

			// While turn 1 is held at the provider, no later turn may have started.
			expect(harness.mainTurnRequests()).toHaveLength(1);
		} finally {
			gate.release();
		}
		await harness.waitForIdle();

		// All three turns ran, in arrival order, one at a time.
		const order = harness.mainTurnRequests().map((r) => r.lastUserText.match(/MSG_\w+/)?.[0]);
		expect(order).toEqual(["MSG_ONE", "MSG_TWO", "MSG_THREE"]);
		const final = harness.deliveries.filter((d) => d.method === "sendPlain");
		expect(final.map((d) => d.text?.match(/ans-\d+/)?.[0])).toEqual(["ans-1", "ans-2", "ans-3"]);
	});

	it("A7: /new is an atomic boundary — the next turn's request carries no prior history", async () => {
		// Catches a fresh session binding to the old persisted transcript after repeated idle /new.
		harness = await createDeterministicHarness();
		harness.model.script.route({
			name: "turn",
			when: (r) => r.isMainTurn,
			respond: Array.from({ length: 4 }, (_, i) => reply.text(`r${i}`)),
		});

		await harness.sendUserMessage("请记住暗号 MARKER_ALPHA_7788");
		expect(JSON.stringify(harness.lastMainTurnRequest()?.messages)).toContain("MARKER_ALPHA_7788");

		await harness.sendUserMessage("/new");
		await harness.sendUserMessage("/new"); // consecutive /new must not wedge

		await harness.sendUserMessage("现在说点别的");
		const afterNew = JSON.stringify(harness.lastMainTurnRequest()?.messages);
		expect(afterNew).not.toContain("MARKER_ALPHA_7788");
	});

	it("a held channel does not block another channel or leak its history into it", async () => {
		// Catches a process-wide turn queue or session cache reused across channel ids.
		// Mutation check: sharing the transport's channel queue across ids blocks the peer request.
		// Both channels share one desk (spec 058, D1): parallel turns and separate contexts must hold
		// even though their memory, tasks and files are shared.
		const otherChannel = "dingtalk:dm:isolated_peer";
		harness = await createDeterministicHarness({ extraChannels: [{ channelId: otherChannel }] });
		harness.model.script.route({
			name: "turn",
			when: (r) => r.isMainTurn,
			respond: [reply.text("ok")],
			repeat: true,
		});
		const held = harness.model.script.hold({ when: (r) => r.lastUserText.includes("CHANNEL_A_ONLY") });
		const peer = harness.model.script.hold({ when: (r) => r.lastUserText.includes("CHANNEL_B_ONLY") });
		try {
			await harness.sendUserMessageNoWait("CHANNEL_A_ONLY");
			await held.arrived;
			await harness.sendUserMessageNoWait("CHANNEL_B_ONLY", { channelId: otherChannel });
			const request = await peer.arrived;
			expect(JSON.stringify(request.messages)).not.toContain("CHANNEL_A_ONLY");
			peer.release();
			// A text-only reply completes via plain message; channel A must still be awaiting its model.
			await harness.waitForDelivery(
				"the peer channel's final reply",
				(d) => d.channelId === otherChannel && d.method === "sendPlain",
			);
			expect(harness.runtime.ingress.isRunning(harness.channelId)).toBe(true);
			expect(
				harness.deliveries.filter((d) => d.channelId === harness.channelId && d.method === "sendPlain"),
			).toHaveLength(0);
		} finally {
			held.release();
			peer.release();
		}
		await harness.waitForIdle();
		const transcript = readFileSync(join(harness.deskDir, "conversations", "dm-2", "context.jsonl"), "utf8");
		expect(transcript).toContain("CHANNEL_B_ONLY");
		expect(transcript).not.toContain("CHANNEL_A_ONLY");
	});

	it("/new during a held turn discards the old queue and persists a clean session across restart", async () => {
		// Catches /new resetting the runner but keeping queued closures from the retired session.
		// Mutation check: making DingTalkBot.resetChannelQueue a no-op admits STALE_QUEUED.
		harness = await createDeterministicHarness();
		harness.model.script.route({
			name: "turn",
			when: (r) => r.isMainTurn,
			respond: [reply.text("ok")],
			repeat: true,
		});
		const gate = harness.model.script.hold({ when: (r) => r.lastUserText.includes("RETIRED_TURN") });
		await harness.sendUserMessageNoWait("RETIRED_TURN");
		await gate.arrived;
		await harness.sendUserMessageNoWait("STALE_QUEUED");
		try {
			await harness.sendUserMessageNoWait("/new");
		} finally {
			gate.release();
		}
		await harness.waitForIdle();
		const ref = JSON.parse(readFileSync(getActiveSessionRefPath(harness.conversationDir), "utf8"));
		await harness.restart();
		await harness.sendUserMessage("FRESH_TURN");
		const latest = harness.lastMainTurnRequest();
		expect(latest?.lastUserText).toContain("FRESH_TURN");
		expect(JSON.stringify(latest?.messages)).not.toMatch(/RETIRED_TURN|STALE_QUEUED/);
		expect(harness.mainTurnRequests().some((r) => r.lastUserText.includes("STALE_QUEUED"))).toBe(false);
		const persisted = readFileSync(join(harness.conversationDir, ref.file), "utf8");
		expect(persisted).toContain("FRESH_TURN");
		expect(persisted).not.toMatch(/RETIRED_TURN|STALE_QUEUED/);
	});
	it("A24: independent bash calls in one batch run concurrently through the full stack", async () => {
		// Catches a batch-wide `executionMode: "sequential"` (bash) serializing every call of the
		// batch. The reader blocks on a FIFO until the writer opens it, so only concurrent execution
		// hands `READY` across. Mutation check (2026-12-16, verified red): re-adding
		// `executionMode: "sequential"` to bash times both commands out and leaves `got.txt` empty.
		harness = await createDeterministicHarness();
		harness.model.script.route({
			name: "parallel-bash",
			when: (r) => r.isMainTurn && r.lastUserText.includes("PARALLEL_BASH"),
			respond: [
				reply.toolCall("bash", { command: "mkfifo batch.fifo" }),
				reply.steps(
					{ toolCall: { name: "bash", args: { command: "cat batch.fifo > got.txt", timeout: 5 } } },
					{ toolCall: { name: "bash", args: { command: "echo READY > batch.fifo", timeout: 5 } } },
				),
				reply.text("完成。"),
			],
		});
		await harness.sendUserMessage("PARALLEL_BASH");
		expect(readFileSync(join(harness.deskDir, "got.txt"), "utf8")).toBe("READY\n");
	});

	it("A6: /steer joins the running turn; /followup runs as the next turn", async () => {
		// Mutation check: route /steer through handleBusyMessage's followUp branch instead
		// of queueSteer and STEER_MARKER stops appearing inside the first turn.
		harness = await createDeterministicHarness();
		harness.model.script.route({
			name: "turn",
			when: (r) => r.isMainTurn && !r.lastUserText.includes("FOLLOWUP_MARKER"),
			respond: [reply.text("turn1 continues")],
			repeat: true,
		});
		harness.model.script.route({
			name: "followup-turn",
			when: (r) => r.isMainTurn && r.lastUserText.includes("FOLLOWUP_MARKER"),
			respond: [reply.text("handled the follow-up")],
		});
		const gate = harness.model.script.hold({ when: (r) => r.isMainTurn && r.lastUserText.includes("ORIGINAL_TASK") });

		await harness.sendUserMessageNoWait("开始 ORIGINAL_TASK");
		await gate.arrived;

		await harness.sendUserMessageNoWait("/steer 补充要求 STEER_MARKER");
		await harness.sendUserMessageNoWait("/followup 之后再看 FOLLOWUP_MARKER");

		gate.release();
		await harness.waitForIdle();

		const steerLandedInTurn1 = harness.mainTurnRequests().some((r) => r.lastUserText.includes("STEER_MARKER"));
		expect(steerLandedInTurn1).toBe(true);
		expect(harness.model.requests.some((r) => r.matchedRoute === "followup-turn")).toBe(true);
		expect(harness.deliveries.some((d) => (d.text ?? "").includes("handled the follow-up"))).toBe(true);
	});
});
