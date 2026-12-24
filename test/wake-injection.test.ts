import { afterEach, describe, expect, it, vi } from "vitest";
import { handleSessionEvent, type SessionEventHandlerContext } from "../src/agent/session/session-events.js";
import { TurnOutput } from "../src/agent/turn/turn-output.js";
import { type AgentRunner, createEmptyRunState, type TurnStatus } from "../src/agent/types.js";
import type { TurnEvent } from "../src/channel/channel-context.js";
import type { WakeEvent } from "../src/channel/channel-event.js";
import { DurableDispatchService } from "../src/runtime/durable-dispatch.js";
import { WakeInjector } from "../src/runtime/wake-injection.js";
import type { UsageLedger } from "../src/usage/ledger.js";
import { useTempDirs } from "./helpers/fixtures.js";

function jobWake(channelId: string, id: string, text: string, desk = "default"): WakeEvent {
	return {
		source: "wake",
		channelId,
		desk,
		producer: "JOB",
		text: `[JOB:${id}] ${text}`,
		ts: String(Date.now()),
		dispatchId: `job:${desk}:${id}:done`,
		presentation: "awaited",
	};
}

function makeFakeRunner(options: {
	desk?: string;
	phase?: TurnStatus["phase"];
	stopRequested?: boolean;
	compacting?: boolean;
	injectResult?: boolean;
}) {
	const injected: Array<{ text: string; dispatchIds: readonly string[] }> = [];
	const status: TurnStatus = {
		phase: options.phase ?? "streaming",
		stopRequested: options.stopRequested ?? false,
	};
	const runner = {
		conversation: {
			desk: options.desk ?? "default",
			deskDir: "/tmp/desk-default",
			cwd: "/tmp/desk-default",
			channelId: "dingtalk:dm:1",
			conversation: "dm-1",
			conversationDir: "/tmp/desk-default/conversations/dm-1",
		},
		getTurnStatus: () => ({ ...status }),
		isCompacting: () => options.compacting ?? false,
		injectWake: vi.fn(async (text: string, dispatchIds: readonly string[]) => {
			injected.push({ text, dispatchIds });
			return options.injectResult ?? true;
		}),
	} as unknown as AgentRunner;
	return { runner, status, injected };
}

describe("WakeInjector and mid-turn durable dispatch semantics", () => {
	const tempDir = useTempDirs("pipiclaw-wake-inject-");
	afterEach(() => {
		vi.useRealTimers();
	});

	it("coalesces concurrent busy-channel completion wakes over the debounce window into a single steer injection", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const debounceMs = 25;
		const stateDir = tempDir();
		const queuedToChannel: WakeEvent[] = [];
		const { runner, injected } = makeFakeRunner({ phase: "streaming" });
		let injector!: WakeInjector;
		const dispatch = new DurableDispatchService({
			stateDir,
			bot: {
				enqueueEvent: (event) => {
					queuedToChannel.push(event);
					return true;
				},
			},
			tryInject: (event) => injector.tryBuffer(event),
			onCancelChannel: (channelId) => injector.clearChannel(channelId),
			onStop: () => injector.stop(),
		});
		injector = new WakeInjector({
			getRunner: () => runner,
			isBoundTo: () => true,
			claim: (ids) => dispatch.claimForInjection(ids),
			requeue: (id) => dispatch.requeueImmediate(id),
			debounceMs,
		});

		await Promise.all([
			dispatch.dispatch(jobWake("dingtalk:dm:1", "j1", "alpha done")),
			dispatch.dispatch(jobWake("dingtalk:dm:1", "j2", "beta done")),
			dispatch.dispatch(jobWake("dingtalk:dm:1", "j3", "gamma done")),
		]);

		// Nothing bypassed into the serialized channel queue while streaming.
		expect(queuedToChannel).toHaveLength(0);
		// Let the debounce window expire after all three independent disk writes and admissions finish.
		await vi.advanceTimersByTimeAsync(debounceMs);
		await vi.waitFor(() => expect(injected).toHaveLength(1));
		expect([...injected[0].dispatchIds].sort()).toEqual([
			"job:default:j1:done",
			"job:default:j2:done",
			"job:default:j3:done",
		]);
		expect(injected[0].text).toContain("alpha done");
		expect(injected[0].text).toContain("beta done");
		expect(injected[0].text).toContain("gamma done");

		dispatch.stop();
	});

	it("falls back immediately to ChannelQueue on idle channel, periodic EVENT, or rejected injection without 30s backoff", async () => {
		const stateDir = tempDir();
		const queuedToChannel: WakeEvent[] = [];
		const { runner, status } = makeFakeRunner({ phase: "streaming", injectResult: false });
		let injector!: WakeInjector;
		const dispatch = new DurableDispatchService({
			stateDir,
			bot: {
				enqueueEvent: (event) => {
					queuedToChannel.push(event);
					return true;
				},
			},
			tryInject: (event) => injector.tryBuffer(event),
			onCancelChannel: (channelId) => injector.clearChannel(channelId),
			onStop: () => injector.stop(),
		});
		injector = new WakeInjector({
			getRunner: () => runner,
			isBoundTo: () => true,
			claim: (ids) => dispatch.claimForInjection(ids),
			requeue: (id) => dispatch.requeueImmediate(id),
			debounceMs: 15,
		});

		// Periodic EVENT never injects mid-turn; goes straight to ChannelQueue.
		await dispatch.dispatch({
			source: "wake",
			channelId: "dingtalk:dm:1",
			desk: "default",
			producer: "EVENT",
			text: "[EVENT:daily.json] check status",
			ts: String(Date.now()),
			dispatchId: "event:default:daily.json:1",
		});
		expect(queuedToChannel).toHaveLength(1);
		expect(queuedToChannel[0].producer).toBe("EVENT");

		// When injectWake returns false (turn closed right before steer), requeueImmediate delivers
		// into the now-idle ChannelQueue immediately with zero retry backoff.
		const wake = jobWake("dingtalk:dm:1", "race1", "raced result");
		await dispatch.dispatch(wake);
		status.phase = "idle";
		await vi.waitFor(() => expect(queuedToChannel.some((e) => e.dispatchId === wake.dispatchId)).toBe(true));

		dispatch.stop();
	});

	it("cancels a pending wake when output is consumed inline before the debounce flush", async () => {
		const stateDir = tempDir();
		const { runner, injected } = makeFakeRunner({ phase: "streaming" });
		let injector!: WakeInjector;
		const dispatch = new DurableDispatchService({
			stateDir,
			bot: { enqueueEvent: () => true },
			tryInject: (event) => injector.tryBuffer(event),
			onStop: () => injector.stop(),
		});
		injector = new WakeInjector({
			getRunner: () => runner,
			isBoundTo: () => true,
			claim: (ids) => dispatch.claimForInjection(ids),
			requeue: (id) => dispatch.requeueImmediate(id),
			debounceMs: 40,
		});

		const wake = jobWake("dingtalk:dm:1", "consumed1", "done");
		await dispatch.dispatch(wake);
		expect(await dispatch.cancelIfPending(wake.dispatchId)).toBe(true);
		await new Promise((resolve) => setTimeout(resolve, 70));
		expect(injected).toHaveLength(0);

		dispatch.stop();
	});
});

describe("turn_end queue-awareness prevents locking answer ahead of queued steer/wake", () => {
	it("emits commentary instead of final answer when hasQueuedMessages() is true, then emits final answer once drained", async () => {
		const events: TurnEvent[] = [];
		const ctx = new TurnOutput({ emit: (e) => events.push(e), finish: async () => {} }, "dingtalk:dm:1");
		let queued = true;
		const runState = createEmptyRunState();
		const handlerCtx: SessionEventHandlerContext = {
			ctx,
			logCtx: { channelId: "dingtalk:dm:1", userName: "Owner" },
			queue: { enqueue: async (fn) => await fn() },
			pendingTools: new Map(),
			store: null,
			runState,
			memoryLifecycle: { noteCompletedAssistantTurn: () => {} } as never,
			ledger: { record: () => {} } as unknown as UsageLedger,
			hasQueuedMessages: () => queued,
		};

		await handleSessionEvent(
			{
				type: "turn_end",
				message: { role: "assistant", content: [{ type: "text", text: "阶段汇报" }], stopReason: "stop" },
				toolResults: [],
			},
			handlerCtx,
		);
		expect(events).toEqual([{ type: "commentary", text: "阶段汇报" }]);
		expect(runState.answerEmitted).toBe(false);
		expect(runState.finalOutcome.kind).toBe("none");

		queued = false;
		await handleSessionEvent(
			{
				type: "turn_end",
				message: { role: "assistant", content: [{ type: "text", text: "最终答复" }], stopReason: "stop" },
				toolResults: [],
			},
			handlerCtx,
		);
		expect(events).toEqual([
			{ type: "commentary", text: "阶段汇报" },
			{ type: "answer", text: "最终答复" },
		]);
		expect(runState.answerEmitted).toBe(true);
		expect(runState.finalOutcome).toEqual({ kind: "final", text: "最终答复" });
	});
});
