import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getBindingsPath, getDeskDir } from "../../../src/desk/paths.js";
import type { InboundMessages } from "../../../src/dingtalk/inbound.js";
import type { DurableDispatchRecord } from "../../../src/runtime/durable-dispatch.js";
import { createTaskDocument } from "../../../src/tasks/create.js";
import { readTaskLog } from "../../../src/tasks/loop-log.js";
import { readStoredTask } from "../../../src/tasks/store.js";
import { createDeterministicHarness, type DeterministicHarness, reply } from "../../support/runtime-harness.js";
import { waitFor } from "../helpers/wait.js";

/** desks, bindings and what an unbound channel may and may not do. */
describe("E2E deterministic: desks and bindings", () => {
	let harness: DeterministicHarness;
	afterEach(async () => {
		vi.restoreAllMocks();
		await harness.shutdown();
	});

	it("DESK-4: first contact shares default, persists across restart and preserves explicit bindings", async () => {
		// Catches missing human-ingress auto-binding, accidental per-channel assistants, lost
		// concurrent binding writes, and startup silently replacing an assistant whose data is gone.
		// Mutation checks (2026-10-23): removing ensureDefaultBinding makes first-contact requests
		// stay at zero; letting initialization recreate a bound default fails the final refusal.
		harness = await createDeterministicHarness();
		harness.model.script.route({
			name: "chat",
			when: (r) => r.isMainTurn,
			respond: [reply.text("ok")],
			repeat: true,
		});
		const channels = ["dingtalk:group:cidNEW/shared+AA==", "dingtalk:group:cidSECOND+AA==", "dingtalk:dm:new_user"];
		const defaultDir = getDeskDir(harness.workspaceDir, "default");
		const desksBefore = readdirSync(harness.workspaceDir)
			.filter((name) => name.startsWith("desk-"))
			.sort();
		// Historical background work cannot attach a channel: only a real message may do that.
		await harness.sendWake("orphan wake", { channelId: "dingtalk:dm:orphan", desk: "default" });
		expect(harness.runtime.desks.boundDesk("dingtalk:dm:orphan")).toBeUndefined();
		expect(harness.modelRequestCount()).toBe(0);
		const inbound = harness.bot as unknown as {
			inbound: InboundMessages;
		};

		// Real ingress, including authorization: disallowed senders and untrusted groups must create no binding.
		const config = inbound.inbound as unknown as {
			deps: { config: { allowFrom?: string[]; allowFromGroup?: string[] } };
		};
		config.deps.config.allowFrom = ["allowed"];
		config.deps.config.allowFromGroup = ["cidTRUSTED+AA=="];
		await inbound.inbound.onStreamMessage({ senderStaffId: "denied", text: { content: "hello" } });
		await inbound.inbound.onStreamMessage({
			senderStaffId: "denied",
			conversationType: "2",
			conversationId: "cidUNTRUSTED+AA==",
			text: { content: "hello untrusted group" },
		});
		expect(harness.runtime.desks.boundDesk("dingtalk:dm:denied")).toBeUndefined();
		expect(harness.runtime.desks.boundDesk("dingtalk:group:cidUNTRUSTED+AA==")).toBeUndefined();
		expect(harness.modelRequestCount()).toBe(0);
		await Promise.all([
			...channels.map((channelId) =>
				inbound.inbound.onStreamMessage({
					senderStaffId: "allowed",
					conversationType: channelId.startsWith("dingtalk:group:") ? "2" : "1",
					conversationId: channelId.slice("dingtalk:group:".length),
					text: { content: channelId },
				}),
			),
			inbound.inbound.onStreamMessage({
				senderStaffId: "denied",
				conversationType: "2",
				conversationId: "cidTRUSTED+AA==",
				text: { content: "dingtalk:group:cidTRUSTED+AA==" },
			}),
		]);
		await harness.waitForIdle();
		const actual = [channels[0], channels[1], "dingtalk:group:cidTRUSTED+AA==", "dingtalk:dm:allowed"];
		expect(harness.mainTurnRequests()).toHaveLength(4);
		const bindings = JSON.parse(readFileSync(getBindingsPath(harness.workspaceDir), "utf8")).bindings;
		for (const channelId of actual) expect(bindings[channelId].desk).toBe("default");
		expect(bindings[harness.channelId].desk).toBe("e2e");
		expect(
			readdirSync(harness.workspaceDir)
				.filter((name) => name.startsWith("desk-"))
				.sort(),
		).toEqual(desksBefore);
		const record = JSON.parse(readFileSync(join(defaultDir, "desk.json"), "utf8"));
		expect(new Set(Object.values(record.conversations).map((value) => (value as { dir: string }).dir)).size).toBe(
			actual.length,
		);
		for (const channelId of actual) expect(existsSync(join(harness.workspaceDir, channelId))).toBe(false);

		await harness.restart();
		await harness.sendUserMessage("AFTER_RESTART", { channelId: channels[0] });
		expect(JSON.parse(readFileSync(join(defaultDir, "desk.json"), "utf8"))).toEqual(record);
		expect(harness.mainTurnRequests()).toHaveLength(actual.length + 1);
		await harness.runtime.shutdown("manual");
		rmSync(defaultDir, { recursive: true });
		await harness.restart();
		const before = harness.modelRequestCount();
		await harness.sendUserMessage("do not recreate", {
			channelId: channels[0],
		});
		expect(harness.modelRequestCount()).toBe(before);
		expect(existsSync(defaultDir)).toBe(false);
	});

	it("DESK-3: rebinding keeps old desk tasks progressing in background, holds outbound deliveries/drops stale wakes (INV-5), and flushes on rebind", async () => {
		// Catches:
		// 1) INV-5 cross-desk leaks: a stale wake of the old desk answered in the new desk's session, or
		//    the old desk's `task_report` / receipt pushed into a channel currently bound to `lab`;
		// 2) Single-DM background starvation: rebinding the sole DingTalk channel away
		//    from `e2e` deactivating `e2e` and freezing `weekly-digest` mid-flight instead of finishing
		//    its background work and holding `.delivery/` until rebound.
		// Mutation checks (2026-11-17):
		// - Removing `isBoundTo` from `canDeliverToChannel`/`sendFromDesk` leaks `DIGEST_READY` into
		//   `harness.channelId` while bound to `lab` -> RED.
		// - Deactivating `previous` unconditionally in `DeskRuntime.bindNow` stops step 2 from running
		//   while bound to `lab` -> RED.
		harness = await createDeterministicHarness();
		const taskId = "weekly-digest";
		await createTaskDocument({
			deskDir: harness.deskDir,
			id: taskId,
			input: { title: "Weekly digest", goal: "Send the digest", dod: "- [x] digest sent" },
			channel: harness.channelId,
		});
		harness.model.script.route({
			name: "chat",
			when: (r) => r.isMainTurn && r.lastUserText.includes("IN_LAB"),
			respond: [reply.text("在 lab 里。")],
		});
		harness.model.script.route({
			name: "step",
			when: (r) => r.isMainTurn && r.lastUserText.includes(`[TASK_STEP:${taskId} #2]`),
			respond: [
				reply.toolCall("task_report", { text: "DIGEST_READY" }),
				reply.toolCall("task_close", { id: taskId, outcome: "complete", note: "DIGEST_READY" }),
				reply.text("done"),
			],
		});

		harness.model.script.route({
			name: "before-rebind",
			when: (r) => r.isMainTurn && r.lastUserText.includes(`[TASK_STEP:${taskId} #1]`),
			respond: [
				reply.toolCall("read", { path: join(harness.deskDir, "tasks", `${taskId}.md`) }),
				reply.text("current step finished"),
			],
		});
		const running = harness.model.script.hold({ when: (r) => r.lastUserText.includes(`[TASK_STEP:${taskId} #1]`) });
		await harness.runtime.taskLane.runOnce();
		await running.arrived;
		await harness.sendUserMessage("/desk new lab");
		await harness.sendUserMessage("/desk bind lab");
		expect(JSON.parse(readFileSync(getBindingsPath(harness.workspaceDir), "utf8")).bindings).toMatchObject({
			[harness.channelId]: { desk: "lab" },
		});

		running.release();
		await waitFor(
			"step 2 to finish in background while unbound",
			() => harness.mainTurnRequests().some((r) => r.matchedRoute === "step"),
			{ intervalMs: 25 },
		);
		await harness.runtime.taskLane.drained();

		// A completion wake the old desk produced before the rebind, still on the durable outbox: dropped (INV-5).
		const dispatchId = `subagent:${harness.desk}:run_stale:done`;
		const dispatchDir = join(harness.homeDir, "state", "dispatch");
		mkdirSync(dispatchDir, { recursive: true });
		const wake = {
			source: "wake" as const,
			channelId: harness.channelId,
			ts: "1",
			producer: "SUBAGENT",
			text: "[SUBAGENT:run_stale] finished: STALE_RESULT",
			dispatchId,
			desk: harness.desk,
		};
		const record: DurableDispatchRecord = {
			version: 1,
			id: dispatchId,
			event: wake,
			status: "queued",
			deliveries: 1,
			createdAt: new Date().toISOString(),
			leaseExpiresAt: new Date(Date.now() + 900_000).toISOString(),
		};
		const recordPath = join(dispatchDir, `${encodeURIComponent(dispatchId)}.json`);
		writeFileSync(recordPath, JSON.stringify(record));
		const before = harness.modelRequestCount();
		expect(harness.enqueueWake(wake.text, wake)).toBe(true);
		await harness.waitForIdle();
		await harness.runtime.taskLane.runOnce();
		await harness.waitForIdle();
		expect(harness.modelRequestCount()).toBe(before);
		expect(existsSync(recordPath)).toBe(false);

		// INV-5: while bound to `lab`, `DIGEST_READY` stays held in `e2e/tasks/.delivery/` and never leaks into `lab`.
		expect(harness.deliveries.some((d) => d.text?.includes("DIGEST_READY") === true)).toBe(false);
		expect(existsSync(join(harness.deskDir, "tasks", `${taskId}.md`))).toBe(true);

		// The channel's next turn runs in its conversation in `lab`, not in the old desk.
		await harness.sendUserMessage("IN_LAB 你在哪个 desk");
		const labConversation = join(getDeskDir(harness.workspaceDir, "lab"), "conversations", "dm-1");
		const labSession = readdirSync(labConversation).find((name) => name.endsWith(".jsonl") && name !== "log.jsonl");
		expect(labSession && readFileSync(join(labConversation, labSession), "utf8")).toContain("IN_LAB");
		expect(readFileSync(join(harness.conversationDir, "context.jsonl"), "utf8")).not.toContain("IN_LAB");

		// Bound back to `e2e`, the held report and completion receipt flush immediately and the task archives.
		await harness.sendUserMessage("/desk bind e2e");
		await harness.runtime.taskLane.runOnce();
		await waitFor(
			"held report and archive after rebinding",
			() =>
				harness.deliveries.some((d) => d.text?.includes("DIGEST_READY") === true) &&
				existsSync(join(harness.deskDir, "tasks", "archive", `${taskId}.md`)),
		);
		expect(JSON.stringify(harness.mainTurnRequests().map((r) => r.lastUserText))).not.toContain("STALE_RESULT");

		// Idle `lab` desk can now be archived cleanly via `/desk archive lab`.
		await harness.sendUserMessage("/desk archive lab");
		const labRecord = JSON.parse(readFileSync(join(getDeskDir(harness.workspaceDir, "lab"), "desk.json"), "utf8"));
		expect(typeof labRecord.archivedAt).toBe("string");
	});

	it("ADOPT-1: a second channel adopts a task and receives the report the unbound owner was holding", async () => {
		// Catches `/tasks adopt` leaving the report channel and `tasks/.delivery/` on the old channel.
		// DESK-3 only flushes when that same channel binds back. Mutation check (2026-12-02): skipping
		// `redirectTaskDeliveries` keeps DIGEST_FOR_ADOPTER off the peer and still addressed to the owner.
		const peer = "dingtalk:dm:e2e_peer";
		const taskId = "adopt-digest";
		harness = await createDeterministicHarness({ extraChannels: [{ channelId: peer }] });
		await createTaskDocument({
			deskDir: harness.deskDir,
			id: taskId,
			input: { title: "Adopt digest", goal: "Report once", dod: "- [x] reported" },
			channel: harness.channelId,
		});
		const stepOf = (n: number) => (request: { isMainTurn: boolean; lastUserText: string }) =>
			request.isMainTurn && request.lastUserText.includes(`[TASK_STEP:${taskId} #${n}]`);
		harness.model.script.route({
			name: "step-1",
			when: stepOf(1),
			respond: [reply.toolCall("task_report", { text: "DIGEST_FOR_ADOPTER" }), reply.text("step 1 finished")],
		});
		harness.model.script.route({
			name: "step-2",
			when: stepOf(2),
			respond: [reply.toolCall("task_wait", { until: "+30m" }), reply.text("step 2 finished after adopt")],
		});
		const step1 = harness.model.script.hold({ when: stepOf(1) });
		const step2 = harness.model.script.hold({ when: stepOf(2) });
		await harness.runtime.taskLane.runOnce();
		await step1.arrived;

		await harness.sendUserMessage("/desk new lab");
		await harness.sendUserMessage("/desk bind lab");
		expect(harness.runtime.desks.boundDesk(harness.channelId)).toBe("lab");
		expect(harness.runtime.desks.boundDesk(peer)).toBe("e2e");

		step1.release();
		await step2.arrived;
		const deliveryDir = join(harness.deskDir, "tasks", ".delivery");
		await waitFor(
			"report held for the unbound owner",
			() =>
				existsSync(deliveryDir) &&
				readdirSync(deliveryDir).some((name) =>
					readFileSync(join(deliveryDir, name), "utf8").includes("DIGEST_FOR_ADOPTER"),
				),
			{ intervalMs: 25 },
		);
		expect(harness.deliveries.some((delivery) => delivery.text?.includes("DIGEST_FOR_ADOPTER") === true)).toBe(false);

		const requestsBeforeAdopt = harness.modelRequestCount();
		await harness.sendUserMessage(`/tasks adopt ${taskId}`, { channelId: peer });
		expect(harness.modelRequestCount()).toBe(requestsBeforeAdopt);
		expect((await readStoredTask(harness.deskDir, taskId))?.fields.channel).toBe(peer);
		const digestDeliveries = harness.deliveries.filter(
			(delivery) => delivery.text?.includes("DIGEST_FOR_ADOPTER") === true,
		);
		expect(digestDeliveries.map((delivery) => delivery.channelId)).toEqual([peer]);
		expect(
			!existsSync(deliveryDir) ||
				readdirSync(deliveryDir).every(
					(name) => !readFileSync(join(deliveryDir, name), "utf8").includes("DIGEST_FOR_ADOPTER"),
				),
		).toBe(true);

		step2.release();
		await waitFor(
			"in-flight step to finish after adopt",
			async () =>
				(await readTaskLog(harness.deskDir, taskId)).some(
					(record) => record.kind === "step_end" && record.seq === 2 && record.result === "ok",
				),
			{ intervalMs: 25 },
		);

		await harness.sendUserMessage("/desk bind e2e");
		await harness.runtime.taskLane.runOnce();
		await harness.waitForIdle();
		expect(harness.deliveries.filter((delivery) => delivery.text?.includes("DIGEST_FOR_ADOPTER") === true)).toEqual(
			digestDeliveries,
		);
	});
});
