import { afterEach, expect, it, vi } from "vitest";
import type { ChannelIndex } from "../src/channel/channel-index.js";
import type { ChannelStore } from "../src/channel/store.js";
import * as log from "../src/log.js";
import { createBusyHandlers } from "../src/runtime/ingress-busy.js";
import type { IngressDeps } from "../src/runtime/ingress-deps.js";
import { createShutdown } from "../src/runtime/shutdown.js";
import { createFakeRunner } from "./support/fake-runner.js";

vi.mock("../src/usage/ledger.js", () => ({ getUsageLedger: () => ({ flush: async () => {} }) }));
vi.mock("../src/security/logger.js", () => ({ flushSecurityLogs: async () => {} }));
afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

it("bounds hung aborts and all shutdown phases, retaining the lock while noncancellable writers remain", async () => {
	vi.useFakeTimers();
	const warn = vi.spyOn(log, "logWarn").mockImplementation(() => {});
	vi.spyOn(log, "flushLogging").mockResolvedValue();
	for (const mode of ["turn", "storage", "credentials", "late-disposal", "task-scan", "transport-stop", "clean"]) {
		let end!: () => void;
		const pending = new Promise<void>((resolve) => {
			end = resolve;
		});
		let rejectAbort!: (error: Error) => void;
		const abort = new Promise<void>((_resolve, reject) => {
			rejectAbort = reject;
		});
		const runner = createFakeRunner({ abort: () => abort, retireForRecovery: vi.fn() });
		const activeTasks = new Set<Promise<void>>();
		if (mode === "turn") {
			runner.beginTurn("held");
			activeTasks.add(pending);
		}
		const release = vi.fn(async () => {});
		const stop = () => {};
		const shutdown = createShutdown({
			taskLane: { stop, drained: () => (mode === "task-scan" ? pending : Promise.resolve()) },
			getDurableDispatch: () => undefined,
			memoryMaintenanceScheduler: { stop },
			deskRuntime: { stop },
			runs: { stop },
			jobs: { stop },
			ingress: { stop },
			transports: {
				stopAcceptingAll: async () => {},
				stopAll: async () => {
					if (mode === "transport-stop") throw new Error("close failed");
				},
			},
			store: {
				close: () => {
					if (mode === "late-disposal") activeTasks.add(pending);
					return mode === "storage" ? pending : Promise.resolve();
				},
			} as unknown as ChannelStore,
			channelIndex: { close: async () => {} } as unknown as ChannelIndex,
			channelRunners: new Map([["channel", runner]]),
			activeTasks,
			flushCredentials: () => (mode === "credentials" ? pending : Promise.resolve()),
			markShuttingDown: stop,
			releaseDaemonLock: release,
		});
		let done = false;
		const result = shutdown().then(() => {
			done = true;
		});
		await vi.advanceTimersByTimeAsync(90_000);
		expect(done, mode).toBe(true);
		await result;
		expect(release).toHaveBeenCalledTimes(mode === "clean" ? 1 : 0);
		if (mode === "turn") expect(runner.retireForRecovery).toHaveBeenCalledOnce();
		const warnings = warn.mock.calls.length;
		if (mode === "turn") rejectAbort(new Error("late abort"));
		else void abort.catch(() => {});
		end();
		await vi.advanceTimersByTimeAsync(0);
		expect(warn.mock.calls).toHaveLength(warnings);
	}
});

it("registers B after replacing stopped A and prevents A's late cleanup from removing B's watchdog", async () => {
	vi.useFakeTimers();
	const a = createFakeRunner();
	const b = createFakeRunner({ retireForRecovery: vi.fn() });
	const channel = "dingtalk:dm:1";
	const runners = new Map([[channel, a]]);
	const watchdogs: IngressDeps["stopWatchdogs"] = new Map();
	const reset = vi.fn(() => 0);
	let shutdown = false;
	const handlers = createBusyHandlers(
		{
			options: { stopForceEndGraceMs: 500 },
			channelRunners: runners,
			stopWatchdogs: watchdogs,
			getRunner: () => runners.get(channel),
			isShuttingDown: () => shutdown,
			getDurableDispatch: () => undefined,
			pushTo: vi.fn(async () => true),
		} as unknown as IngressDeps,
		{ clearPending: () => 0, reset },
	);
	a.beginTurn("A");
	await handlers.handleStop(channel);
	await vi.advanceTimersByTimeAsync(100);
	runners.set(channel, b);
	b.beginTurn("B");
	await handlers.handleStop(channel);
	const registration = watchdogs.get(channel);
	expect(registration?.runner).toBe(b);
	await vi.advanceTimersByTimeAsync(150);
	expect(watchdogs.get(channel)).toBe(registration);
	await vi.advanceTimersByTimeAsync(350);
	expect(b.retireForRecovery).toHaveBeenCalledOnce();
	expect(reset).toHaveBeenCalledOnce();
	expect(runners.has(channel)).toBe(false);
	runners.set(channel, a);
	a.endTurn();
	a.beginTurn("next");
	await handlers.handleStop(channel);
	shutdown = true;
	await vi.advanceTimersByTimeAsync(500);
	expect(reset).toHaveBeenCalledOnce();
});
