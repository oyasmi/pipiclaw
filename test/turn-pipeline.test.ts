import { Agent, type AgentMessage } from "@earendil-works/pi-agent-core";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { ChannelRunner } from "../src/agent/channel-runner.js";
import type { SessionHost } from "../src/agent/session/session-host.js";
import { TurnPipeline } from "../src/agent/turn/turn-pipeline.js";
import { TurnStateMachine } from "../src/agent/turn/turn-state.js";
import { createEmptyRunState } from "../src/agent/types.js";
import type { DeskConversation } from "../src/desk/types.js";
import type { TaskSessionContext } from "../src/tasks/control.js";

describe("task steering at the final submission boundary", () => {
	it("fences stale preparations and submits current runtime inputs without an asynchronous extension window", async () => {
		// Spec 067 regression: AgentSession.steer awaits input handlers after our final scope
		// check. A frozen/stopped step could then receive an obsolete input. Domain lane fakes
		// and the held-provider e2e do not exercise this adapter boundary.
		// Mutation (2026-11-04): restore AgentSession.steer for scoped messages; the
		// current-input assertion fails because the async handler invalidates its scope.
		let allowed = true;
		let seq = 1;
		let retired = false;
		let entered!: () => void;
		let release!: () => void;
		let reached = Promise.resolve();
		let gate = Promise.resolve();
		const block = () => {
			reached = new Promise((resolve) => {
				entered = resolve;
			});
			gate = new Promise((resolve) => {
				release = resolve;
			});
		};
		const agent = new Agent({
			streamFn: () => {
				throw new Error("This test must never call a provider");
			},
		});
		const submitted: Array<{ current: boolean; message: AgentMessage }> = [];
		const original = agent.steer.bind(agent);
		vi.spyOn(agent, "steer").mockImplementation((message) => {
			submitted.push({ current: allowed && seq === 1 && !retired, message });
			original(message);
		});
		const interactiveSteer = vi.fn(async () => {
			await Promise.resolve();
			allowed = false;
			agent.steer({ role: "user", content: "obsolete", timestamp: 1 });
		});
		const session = { agent, steer: interactiveSteer } as unknown as AgentSession;
		const turnState = new TurnStateMachine();
		turnState.begin("task");
		turnState.setPhase(turnState.current(), "preparing");
		const pipeline = new TurnPipeline({
			profile: { kind: "task", sessionPath: "/tmp/task.jsonl", session: { seq: () => seq } as TaskSessionContext },
			conversation: { channelId: "test:1", deskDir: "/tmp" } as DeskConversation,
			workspaceDir: "/tmp",
			host: {
				session,
				ensureSessionReady: async () => {},
				runPrompt: async (operation: () => Promise<unknown>) => {
					entered();
					await gate;
					return operation();
				},
			} as unknown as SessionHost,
			models: {} as never,
			turnState,
			isRetired: () => retired,
			getRunState: createEmptyRunState,
		});
		for (const invalidate of [
			() => {
				allowed = false;
			},
			() => {
				seq = 2;
			},
			() => {
				retired = true;
			},
		]) {
			allowed = true;
			seq = 1;
			retired = false;
			block();
			const pending = pipeline.queueBusyMessage("result", undefined, undefined, {
				seq: 1,
				isCurrent: () => allowed,
			});
			await reached;
			invalidate();
			release();
			await expect(pending).resolves.toBe("stale");
		}
		expect(submitted).toHaveLength(0);
		allowed = true;
		seq = 1;
		retired = false;
		block();
		const current = pipeline.queueBusyMessage("result", undefined, undefined, { seq: 1, isCurrent: () => allowed });
		await reached;
		release();
		await expect(current).resolves.toBe("queued");
		expect(submitted).toHaveLength(1);
		expect(submitted[0].current).toBe(true);
		expect(interactiveSteer).not.toHaveBeenCalled();
	});

	it("preserves unapplied human steers when purging unconsumed internal wakes at turn end, and drops all on /stop", () => {
		const agent = new Agent({
			streamFn: () => {
				throw new Error("no provider call");
			},
		});
		const runState = createEmptyRunState();
		const turnState = new TurnStateMachine();
		turnState.begin("turn");
		turnState.setPhase(turnState.current(), "streaming");

		const wake1 = { role: "user", content: [{ type: "text", text: "[JOB:1] done" }], timestamp: 1 } as AgentMessage;
		const human1 = { role: "user", content: [{ type: "text", text: "steer 1" }], timestamp: 2 } as AgentMessage;
		const wake2 = { role: "user", content: [{ type: "text", text: "[JOB:2] done" }], timestamp: 3 } as AgentMessage;
		const human2 = { role: "user", content: [{ type: "text", text: "steer 2" }], timestamp: 4 } as AgentMessage;
		const handoff2 = vi.fn();

		agent.steer(wake1);
		agent.steer(human1);
		agent.steer(wake2);
		agent.steer(human2);
		runState.injectedWakeItems.push({ dispatchId: "job:1:done" }, { dispatchId: "job:2:done" });
		runState.queuedHumanSteers.push(
			{ message: human1, ref: "s1" },
			{ message: human2, ref: "s2", onUnapplied: handoff2 },
		);
		// Suppose human1 was consumed mid-turn, while wake1, wake2, and human2 were still sitting in steeringQueue.
		runState.consumedHumanSteerMessages.add(human1);

		const fakeRunner = Object.create(ChannelRunner.prototype) as ChannelRunner;
		Object.assign(fakeRunner as unknown as Record<string, unknown>, {
			runState,
			turnState,
			retired: false,
			host: { sessionInitialized: true, session: { agent } },
		});

		const settled = fakeRunner.takeInjectedWakeSettlement();
		expect(settled.consumed).toEqual([]);
		expect(settled.unconsumed.map((w) => w.dispatchId)).toEqual(["job:1:done", "job:2:done"]);
		// Steering queue was purged of unconsumed wakes; human2's handoff callback was returned intact!
		expect(agent.hasQueuedMessages()).toBe(false);
		expect(settled.unappliedHumanSteers).toEqual([handoff2]);

		// Without an onUnapplied callback, an unapplied human steer is re-enqueued on agent.steeringQueue
		// while the unconsumed internal wake is still removed.
		const wake3 = { role: "user", content: [{ type: "text", text: "[JOB:3] done" }], timestamp: 5 } as AgentMessage;
		const human3 = { role: "user", content: [{ type: "text", text: "steer 3" }], timestamp: 6 } as AgentMessage;
		agent.steer(wake3);
		agent.steer(human3);
		runState.injectedWakeItems.push({ dispatchId: "job:3:done" });
		runState.queuedHumanSteers.push({ message: human3 });
		const settled2 = fakeRunner.takeInjectedWakeSettlement();
		expect(settled2.unconsumed.map((w) => w.dispatchId)).toEqual(["job:3:done"]);
		expect(agent.peekQueuedMessages()).toEqual([human3]);

		// On /stop (stopRequested === true), unapplied human steers are NOT handed off or re-enqueued.
		turnState.requestStop();
		const human4 = { role: "user", content: [{ type: "text", text: "steer 4" }], timestamp: 7 } as AgentMessage;
		const handoff4 = vi.fn();
		agent.steer(human4);
		runState.queuedHumanSteers.push({ message: human4, onUnapplied: handoff4 });
		const settledStop = fakeRunner.takeInjectedWakeSettlement();
		expect(agent.hasQueuedMessages()).toBe(false);
		expect(settledStop.unappliedHumanSteers).toEqual([]);
	});
});
