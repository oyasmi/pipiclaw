import { afterEach, describe, expect, it, vi } from "vitest";
import { handleSessionEvent, type SessionEventHandlerContext } from "../src/agent/session/session-events.js";
import { TurnOutput } from "../src/agent/turn/turn-output.js";
import { type AgentRunner, createEmptyRunState, type TurnStatus } from "../src/agent/types.js";
import type { TurnEvent } from "../src/channel/channel-context.js";
import type { WakeEvent } from "../src/channel/channel-event.js";
import type { WakeInjectionItem } from "../src/channel/dispatch-port.js";
import { DurableDispatchService } from "../src/runtime/durable-dispatch.js";
import { canAbsorbWake, isCoalescableWake, mergeCompletionWakes } from "../src/runtime/wake-coalescing.js";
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
	const injected: Array<{ text: string; items: readonly WakeInjectionItem[]; dispatchIds: readonly string[] }> = [];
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
		injectWake: vi.fn(async (text: string, items: readonly WakeInjectionItem[]) => {
			injected.push({ text, items, dispatchIds: items.map((item) => item.dispatchId) });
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

	it("atomically claims a pending or queued wake for tool pickup, keeps it durable until confirmed, and releases cleanly on failure", async () => {
		const stateDir = tempDir();
		const queuedToChannel: WakeEvent[] = [];
		const { runner, status, injected } = makeFakeRunner({ phase: "streaming" });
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
			onClaimed: (channelId, dispatchId) => injector.dropBufferedId(channelId, dispatchId),
			onStop: () => injector.stop(),
		});
		injector = new WakeInjector({
			getRunner: () => runner,
			isBoundTo: () => true,
			claim: (ids) => dispatch.claimForInjection(ids),
			requeue: (id) => dispatch.requeueImmediate(id),
			debounceMs: 40,
		});

		// Pending wake buffered in WakeInjector: tool pickup claims it atomically before flush.
		const wake = jobWake("dingtalk:dm:1", "consumed1", "done");
		await dispatch.dispatch(wake);
		const claimed = await dispatch.claimForToolPickup(wake.dispatchId!, "dingtalk:dm:1");
		expect(claimed.status).toBe("claimed");
		// A second concurrent claim sees already_claimed, and debounce flush does NOT inject it.
		expect((await dispatch.claimForToolPickup(wake.dispatchId!, "dingtalk:dm:1")).status).toBe("already_claimed");
		await new Promise((resolve) => setTimeout(resolve, 70));
		expect(injected).toHaveLength(0);

		// Releasing an unconfirmed claim puts the durable record back and delivers it when idle.
		status.phase = "idle";
		if (claimed.status === "claimed") {
			await dispatch.releaseToolPickup(wake.dispatchId!, "requeue", claimed.token);
		}
		await vi.waitFor(() => expect(queuedToChannel.some((e) => e.dispatchId === wake.dispatchId)).toBe(true));

		// Queued wake in ChannelQueue: claiming marks it absorbed so a stale markStarted skips it.
		const claimedQueued = await dispatch.claimForToolPickup(wake.dispatchId!, "dingtalk:dm:1");
		expect(claimedQueued.status).toBe("claimed");
		expect(await dispatch.markStarted(wake.dispatchId!)).toBe(false);
		if (claimedQueued.status === "claimed") {
			// A wrong/stale token cannot complete or release the active claim.
			await dispatch.completeToolPickup(wake.dispatchId!, Symbol("stale"));
			expect((await dispatch.claimForToolPickup(wake.dispatchId!, "dingtalk:dm:1")).status).toBe("already_claimed");
			await dispatch.completeToolPickup(wake.dispatchId!, claimedQueued.token);
		}
		expect((await dispatch.claimForToolPickup(wake.dispatchId!, "dingtalk:dm:1")).status).toBe("not_found");

		dispatch.stop();
	});

	it("drains unclaimed wakes without decrementing deliveries when runner goes idle before flush", async () => {
		const drained: string[] = [];
		const requeued: string[] = [];
		const injector = new WakeInjector({
			getRunner: () => undefined,
			isBoundTo: () => true,
			claim: async () => [],
			requeue: async (id) => {
				requeued.push(id);
			},
			drain: (id) => {
				drained.push(id);
			},
			debounceMs: 10,
		});
		// Seed a buffer directly via an idle-transition path: tryBuffer rejects when runner is undefined,
		// so temporarily expose a streaming runner for buffering, then go idle before flush runs.
		let streaming = true;
		const switchingInjector = new WakeInjector({
			getRunner: () =>
				streaming
					? ({
							conversation: { desk: "default" },
							generation: 1,
							injectWake: async () => true,
							getTurnStatus: () => ({ phase: "streaming", stopRequested: false }),
							isCompacting: () => false,
						} as never)
					: undefined,
			isBoundTo: () => true,
			claim: async () => [],
			requeue: async (id) => {
				requeued.push(id);
			},
			drain: (id) => {
				drained.push(id);
			},
			debounceMs: 20,
		});
		const wake = jobWake("dingtalk:dm:1", "unclaimed1", "done");
		expect(switchingInjector.tryBuffer(wake)).toBe(true);
		streaming = false;
		await switchingInjector.flush("dingtalk:dm:1");
		expect(drained).toEqual([wake.dispatchId!]);
		expect(requeued).toEqual([]);
		injector.stop();
		switchingInjector.stop();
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

describe("completion-wake coalescing", () => {
	const makeEvent = (overrides: Partial<WakeEvent>): WakeEvent => ({
		source: "wake",
		channelId: "dingtalk:dm:1",
		producer: "SUBAGENT",
		text: "[SUBAGENT:run_a] finished",
		ts: "1",
		desk: "lab",
		...overrides,
	});

	it("merges only chat-level run/job completion wakes from the same desk", () => {
		expect(isCoalescableWake(makeEvent({ dispatchId: "subagent:dingtalk:dm:1:run_a:done" }))).toBe(true);
		expect(isCoalescableWake(makeEvent({ dispatchId: "job:dingtalk:dm:1:job_1:done" }))).toBe(true);
		expect(isCoalescableWake(makeEvent({ dispatchId: "event:dingtalk:dm:1:x" }))).toBe(false);
		expect(isCoalescableWake(makeEvent({}))).toBe(false);
		const primary = makeEvent({ dispatchId: "subagent:lab:run_a:done" });
		expect(canAbsorbWake(primary, makeEvent({ dispatchId: "job:lab:job_1:done", desk: "lab" }))).toBe(true);
		expect(canAbsorbWake(primary, makeEvent({ dispatchId: "job:e2e:job_1:done", desk: "e2e" }))).toBe(false);
	});

	it("keeps the primary wake's own text first and orders completion before an earlier update", () => {
		const primary = makeEvent({ dispatchId: "subagent:dingtalk:dm:1:run_a:done", text: "[SUBAGENT:run_a] A" });
		const merged = mergeCompletionWakes(primary, [makeEvent({ text: "[SUBAGENT:run_b] B" })]);
		expect(merged.text.startsWith("[SUBAGENT:run_a] A")).toBe(true);
		expect(merged.text).toContain("[SUBAGENT:run_b] B");
		expect(merged.dispatchId).toBe(primary.dispatchId);
		expect(mergeCompletionWakes(primary, [])).toBe(primary);

		const update = makeEvent({
			dispatchId: "subagent:lab:run_a:update:1",
			text:
				'[SUBAGENT_UPDATE:run_a] Running sub-agent "coder" reported mid-run (#1):\n' +
				"Found missing migration in schema.sql\n" +
				'To steer or reply while it is still running, call subagent_run op=follow_up with runId="run_a". If no action is needed right now, reply with exactly [SILENT].',
		});
		const done = makeEvent({
			dispatchId: "subagent:lab:run_a:done",
			text: '[SUBAGENT:run_a] Delegation "fix" -> coder finished: completed.',
		});
		const other = makeEvent({
			dispatchId: "subagent:lab:run_b:done",
			text: '[SUBAGENT:run_b] Delegation "verify" -> checker finished: completed.',
		});
		const ordered = mergeCompletionWakes(update, [done, other]);
		expect(ordered.text.indexOf("[SUBAGENT:run_a]")).toBeLessThan(ordered.text.indexOf("Found missing migration"));
		expect(ordered.text).toContain("Found missing migration in schema.sql");
		expect(ordered.text).toContain("final settled status is above");
		expect(ordered.text).not.toContain("while it is still running");
		expect(ordered.text).toContain("[SUBAGENT:run_b]");
	});
});
