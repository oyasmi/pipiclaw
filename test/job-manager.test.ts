import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WakeEvent } from "../src/channel/channel-event.js";
import {
	createExecutor,
	type ExecOptions,
	type ExecResult,
	type Executor,
	type ManagedProcess,
	type ManagedSpawnOptions,
} from "../src/executor.js";
import { createFileStore } from "../src/file-store.js";
import { isJobGarbageCollectible } from "../src/jobs/completion.js";
import { jobArtifacts } from "../src/jobs/launch.js";
import { DeskJobManager, FINISHED_JOB_RETENTION_MS, MAX_RUNNING_JOBS } from "../src/jobs/manager.js";
import { createJobRuntime } from "../src/jobs/runtime.js";
import * as log from "../src/log.js";
import { DurableDispatchService } from "../src/runtime/durable-dispatch.js";
import { isProcessAlive } from "../src/shared/host-process.js";
import { createUsage } from "../src/tasks/budget.js";
import { renderTaskDocument } from "../src/tasks/contract.js";
import { readTaskLog, resetTaskLogAppenders } from "../src/tasks/loop-log.js";
import { createBashTool } from "../src/tools/bash.js";
import { createJobTool } from "../src/tools/job.js";
import { useTempDirs } from "./helpers/fixtures.js";

const managers = new Set<DeskJobManager>();
const fakeSpillFiles = new Set<string>();
const makeTempDeskDir = useTempDirs("pipiclaw-job-desk-");

function managedJobManager(...args: ConstructorParameters<typeof DeskJobManager>): DeskJobManager {
	const manager = new DeskJobManager(...args);
	managers.add(manager);
	return manager;
}

const tempColdStateDir = useTempDirs("pipiclaw-job-cold-");

/** Persist a job on a throwaway manager and restore it onto a fresh manager so it enters the cold adoption path. */
async function createColdJobManager(
	target: ConstructorParameters<typeof DeskJobManager>[0],
	executor: FakeJobExecutor,
	jobs: Array<{
		command: string;
		label: string;
		timeoutSeconds: number;
		options: Parameters<DeskJobManager["start"]>[3];
	}>,
	managerOptions?: ConstructorParameters<typeof DeskJobManager>[2],
) {
	const normalized = typeof managerOptions === "number" ? { sweepIntervalMs: managerOptions } : (managerOptions ?? {});
	const stateDir = normalized.stateDir ?? tempColdStateDir();
	const seed = new DeskJobManager(target, executor, { stateDir, sweepIntervalMs: 3_600_000 });
	const started = [];
	for (const j of jobs) {
		started.push(await seed.start(j.command, j.label, j.timeoutSeconds, j.options));
	}
	seed.stop();
	const manager = managedJobManager(target, executor, { ...normalized, stateDir });
	await manager.restore();
	return { manager, jobs: started, stateDir };
}

afterEach(async () => {
	for (const manager of managers) manager.stop();
	managers.clear();
	await resetTaskLogAppenders();
	for (const path of fakeSpillFiles) {
		for (const artifact of Object.values(jobArtifacts(path))) rmSync(artifact, { force: true });
	}
	fakeSpillFiles.clear();
});

/**
 * A command-aware fake executor. Real jobs are managed by shelling out; this fake recognizes the
 * command shapes the manager emits (launch / probe / kill / read output) and returns scripted
 * results, letting us drive job lifecycle deterministically without spawning processes.
 */
class FakeJobExecutor implements Executor {
	/** Per-job probe token: ALIVE | GONE | DIFFERENT | UNKNOWN | EXIT:<n>. */
	public probeResult = "ALIVE";
	/** Simulates a probe that cannot spawn at all (EAGAIN/EMFILE/ENOMEM under load). */
	public probeThrows = false;
	/** When true, the launch emits `PGID`/`LSTART`, as the real `setsid` branch does. */
	public emitIdentity = false;
	/** Make every `kill`-shaped command reject, as an executor that cannot spawn would. */
	public killThrows = false;
	/** Token the kill script "prints": TERMINATED | GONE | UNCONFIRMED | IDENTITY_MISMATCH. */
	public killResult = "TERMINATED";
	/** Delay each `kill`-shaped command's resolution, to open a concurrency window in tests. */
	public killDelayMs = 0;
	/** Fail the launch handshake (inner shell could not start — e.g. read-only spill dir). */
	public handshakeFails = false;
	/** Reject the launch after the detached child + metadata file already exist (abort race). */
	public abortMidLaunch = false;
	public output = "job output here";
	public readonly commands: string[] = [];
	public readonly execOptions: Array<ExecOptions | undefined> = [];
	/** The AbortSignal each `kill`-shaped command was invoked with — asserted to never be aborted
	 *  on the persist-failure rollback / interrupted-launch paths. */
	public readonly killSignals: Array<AbortSignal | undefined> = [];
	private nextPid = 1000;

	async spawnManaged(command: string, options: ManagedSpawnOptions): Promise<ManagedProcess> {
		this.commands.push(command);
		this.execOptions.push({ cwd: options.cwd });
		fakeSpillFiles.add(options.spillFile);
		if (this.handshakeFails) {
			throw new Error("cannot create spill: Read-only file system");
		}
		writeFileSync(options.spillFile, this.output);
		const pid = this.nextPid++;
		let resolveExited!: (value: { code: number | null; signal: NodeJS.Signals | null }) => void;
		const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
			resolveExited = resolve;
		});
		return {
			pid,
			pgid: pid,
			exited,
			unref: () => {},
			terminate: async () => {
				this.killSignals.push(undefined);
				if (this.killThrows) throw new Error("spawn /bin/sh EAGAIN");
				if (this.killDelayMs) await new Promise((resolve) => setTimeout(resolve, this.killDelayMs));
				if (this.killResult === "UNCONFIRMED") {
					throw new Error("termination unconfirmed");
				}
				resolveExited({ code: null, signal: "SIGTERM" });
				return this.killResult === "GONE" ? "already-gone" : "terminated";
			},
		};
	}

	async exec(command: string, options?: ExecOptions): Promise<ExecResult> {
		this.commands.push(command);
		this.execOptions.push(options);
		const spillMatch = command.match(/> '([^']*)' 2>&1/);
		if (spillMatch) fakeSpillFiles.add(spillMatch[1]);
		if (command.includes("command -v setsid")) {
			// `readOutput` reads the spill straight off disk via `FileStore`, so put `this.output`
			// at the spill path the real launch names (extracted from the command string).
			if (spillMatch) writeFileSync(spillMatch[1], this.output);
			const pid = this.nextPid++;
			const meta = `MODE setsid\nPID ${pid}\n${this.emitIdentity ? `PGID ${pid}\nLSTART Mon Jan  1 00:00:00 2024\n` : ""}`;
			if (this.handshakeFails) {
				return {
					code: 1,
					stdout: "HANDSHAKE failed\nsh: 1: cannot create spill: Read-only file system\n",
					stderr: "",
				};
			}
			if (this.abortMidLaunch) {
				// The wrapper writes its metadata file before the handshake; model that, then reject.
				if (spillMatch) writeFileSync(`${spillMatch[1]}.meta`, meta);
				throw new Error("Command aborted");
			}
			return { code: 0, stdout: meta, stderr: "" };
		}
		if (command.includes("printf '%s ALIVE")) {
			if (this.probeThrows) throw new Error("spawn /bin/sh EAGAIN");
			const ids = Array.from(command.matchAll(/printf '%s ALIVE\\n' '([^']*)'/g)).map((match) => match[1]);
			return { code: 0, stdout: `${ids.map((id) => `${id} ${this.probeResult}`).join("\n")}\n`, stderr: "" };
		}
		if (command.includes("kill -TERM") || command.startsWith("kill ")) {
			this.killSignals.push(options?.signal);
			if (this.killThrows) throw new Error("spawn /bin/sh EAGAIN");
			if (this.killDelayMs) await new Promise((resolve) => setTimeout(resolve, this.killDelayMs));
			return { code: 0, stdout: `${this.killResult}\n`, stderr: "" };
		}
		return { code: 0, stdout: "", stderr: "" };
	}
}

describe("DeskJobManager", () => {
	it("binds jobs to their application's executor and stops polling without cancelling them", async () => {
		vi.useFakeTimers();
		const firstExecutor = new FakeJobExecutor();
		const secondExecutor = new FakeJobExecutor();
		const first = createJobRuntime(firstExecutor, { sweepIntervalMs: 10 });
		const second = createJobRuntime(secondExecutor, { sweepIntervalMs: 10 });
		try {
			const job = await first.get("dingtalk:dm:1").start("sleep 100", "first", 300, { channelId: "dingtalk:dm:1" });
			expect(second.get("dingtalk:dm:1").listRunning()).toEqual([]);
			expect(secondExecutor.commands).toEqual([]);
			first.stop();
			const commands = firstExecutor.commands.length;
			await vi.advanceTimersByTimeAsync(100);
			expect(firstExecutor.commands).toHaveLength(commands);
			expect(
				first
					.get("dingtalk:dm:1")
					.listRunning()
					.map((record) => record.id),
			).toEqual([job.id]);
		} finally {
			first.stop();
			second.stop();
			vi.useRealTimers();
		}
		const deskDir = makeTempDeskDir();
		const { manager: deskScoped } = await createColdJobManager({ desk: "news", deskDir }, firstExecutor, [
			{ command: "sleep 10", label: "default-cwd", timeoutSeconds: 300, options: { channelId: "dingtalk:dm:1" } },
			{
				command: "sleep 10",
				label: "override-cwd",
				timeoutSeconds: 300,
				options: { channelId: "dingtalk:dm:1", cwd: "/desk/custom" },
			},
		]);
		expect(
			firstExecutor.execOptions
				.filter((o): o is ExecOptions & { cwd: string } => Boolean(o?.cwd))
				.slice(-2)
				.map((o) => o.cwd),
		).toEqual([deskDir, "/desk/custom"]);
		const beforeList = firstExecutor.commands.length;
		await deskScoped.list();
		// Mutation check (P1-4): per-job serial probing spawned N shells instead of 1 batched probe.
		expect(firstExecutor.commands.length - beforeList).toBe(1);
	});

	it("sweeps and reaps a finished job even when nobody polls it", async () => {
		const executor = new FakeJobExecutor();
		// Tiny sweep interval so the background sweeper fires within the test window.
		const { manager } = await createColdJobManager(
			{ desk: "news" },
			executor,
			[{ command: "true", label: "quick", timeoutSeconds: 300, options: { channelId: "dingtalk:dm:1" } }],
			5,
		);
		expect(manager.runningCount()).toBe(1);
		executor.probeResult = "EXIT:0"; // the job has finished on its own

		// No list/poll/cancel call — rely purely on the internal sweeper to reconcile state.
		await new Promise((resolve) => setTimeout(resolve, 40));
		expect(manager.runningCount()).toBe(0);
		// The same completion must also wake an already-waiting poll without advancing its
		// three-second fallback. Events are duplicate hints, never trusted exit codes.
		let changed!: (name?: string) => void;
		const close = vi.fn();
		const watchedExecutor = new FakeJobExecutor();
		const {
			manager: watched,
			jobs: [job],
		} = await createColdJobManager(
			{ desk: "news" },
			watchedExecutor,
			[{ command: "true", label: "watch", timeoutSeconds: 300, options: { channelId: "dingtalk:dm:1" } }],
			{
				sweepIntervalMs: 3_600_000,
				fileStore: Object.assign(createFileStore(), {
					watchDirectory: (_path: string, onChange: (name?: string) => void) => {
						changed = onChange;
						return { close };
					},
				}),
			},
		);
		await watched.list();
		vi.useFakeTimers();
		try {
			const result = watched.poll([job.id]);
			await vi.advanceTimersByTimeAsync(0);
			watchedExecutor.probeResult = "EXIT:invalid";
			changed("unregistered.exit");
			changed();
			await vi.advanceTimersByTimeAsync(0);
			expect(watched.runningCount()).toBe(1);
			watchedExecutor.probeResult = "EXIT:0";
			changed();
			changed();
			await vi.advanceTimersByTimeAsync(0);
			await vi.waitFor(async () => expect((await result)[0].status).toBe("completed"));
			expect(close).toHaveBeenCalledTimes(1);
		} finally {
			watched.stop();
			vi.useRealTimers();
		}
	});

	it("survives a probe that cannot spawn instead of taking the process down", async () => {
		// The sweeper is timer-driven, so nothing above it can catch: an unhandled rejection here
		// exits the daemon, and one job's bad tick would take every channel with it.
		const executor = new FakeJobExecutor();
		const { manager } = await createColdJobManager(
			{ desk: "news" },
			executor,
			[{ command: "sleep 100", label: "wait", timeoutSeconds: 300, options: { channelId: "dingtalk:dm:1" } }],
			5,
		);
		const warnSpy = vi.spyOn(log, "logWarn").mockImplementation(() => undefined);
		const rejections: unknown[] = [];
		const onRejection = (reason: unknown): void => {
			rejections.push(reason);
		};
		process.on("unhandledRejection", onRejection);
		try {
			executor.probeThrows = true;
			await new Promise((resolve) => setTimeout(resolve, 40));
			expect(rejections).toEqual([]);
			expect(warnSpy).toHaveBeenCalledWith(
				"job.sweep.failed",
				expect.any(String),
				expect.objectContaining({ reason: expect.stringContaining("EAGAIN") }),
			);

			// One failed tick must not wedge the sweeper: the next one still reconciles.
			executor.probeThrows = false;
			executor.probeResult = "EXIT:0";
			await new Promise((resolve) => setTimeout(resolve, 40));
			expect(manager.runningCount()).toBe(0);
		} finally {
			process.off("unhandledRejection", onRejection);
			warnSpy.mockRestore();
		}
	});

	it("removes a finished job at retention expiry without another job starting", async () => {
		vi.useFakeTimers();
		try {
			const executor = new FakeJobExecutor();
			// Keep the running-job sweeper beyond the retention window: after list() finishes the
			// job it stops, so only the independent GC timeout can remove this record.
			const {
				manager,
				jobs: [job],
			} = await createColdJobManager(
				{ desk: "news" },
				executor,
				[{ command: "true", label: "quick", timeoutSeconds: 300, options: { channelId: "dingtalk:dm:1" } }],
				FINISHED_JOB_RETENTION_MS + 1,
			);
			executor.probeResult = "EXIT:0";
			await manager.list();
			const spillFile = (await manager.readOutput(job.id))!.spillFile;
			writeFileSync(spillFile, "retained output");
			expect((await manager.list()).map((snapshot) => snapshot.id)).toContain(job.id);

			await vi.advanceTimersByTimeAsync(25 * 60 * 60_000);
			expect((await manager.list()).map((snapshot) => snapshot.id)).toContain(job.id);
			expect((await manager.readOutput(job.id))?.text).toContain("retained output");
			await vi.advanceTimersByTimeAsync(7 * 24 * 60 * 60_000 - 25 * 60 * 60_000 - 1);
			expect((await manager.list()).map((snapshot) => snapshot.id)).toContain(job.id);
			await vi.advanceTimersByTimeAsync(1);
			expect((await manager.list()).map((snapshot) => snapshot.id)).not.toContain(job.id);
			vi.useRealTimers();
			await vi.waitFor(() => expect(existsSync(spillFile)).toBe(false));
		} finally {
			vi.useRealTimers();
		}
	});

	it("records a task-bound job on the task and tells the lane — no completion wake — once (spec 064, D19)", async () => {
		const deskDir = mkdtempSync(join(tmpdir(), "job-task-"));
		mkdirSync(join(deskDir, "tasks"), { recursive: true });
		writeFileSync(
			join(deskDir, "tasks", "T.md"),
			renderTaskDocument(
				{ state: "waiting", waiting: { kind: "work", since: "2026-10-28T10:00:00+08:00" }, usage: createUsage() },
				"# T\n",
			),
		);
		const told: boolean[] = [];
		const wakes: unknown[] = [];
		const executor = new FakeJobExecutor();
		const {
			manager,
			jobs: [job],
		} = await createColdJobManager(
			{ desk: "news", deskDir },
			executor,
			[
				{
					command: "make",
					label: "build",
					timeoutSeconds: 300,
					options: { taskId: "T", channelId: "dingtalk:dm:1" },
				},
			],
			{
				dispatch: async (event) => {
					wakes.push(event);
					return true;
				},
				onTaskInput: async (desk, taskId) => {
					told.push((await readTaskLog(deskDir, taskId, { kinds: ["settle"] })).length === 1 && desk === "news");
				},
			},
		);
		expect(job.timeoutSeconds).toBe(300);

		writeFileSync((await manager.readOutput(job.id))!.spillFile, "compiling\nBUILD_OK\n");
		executor.probeResult = "EXIT:0";
		await manager.list();
		await manager.list();

		const records = await readTaskLog(deskDir, "T", { kinds: ["dispatch", "settle"] });
		expect(records.map((record) => record.kind)).toEqual(["dispatch", "settle"]);
		// The output tail travels with the settlement: a task step's brief replaces the wake that carried it.
		expect(records[1]).toMatchObject({ ref: job.id, status: "completed", exitCode: 0, tail: "compiling\nBUILD_OK" });
		// The lane is told after the result is in the log, so the step it starts already finds it (INV-6).
		await vi.waitFor(() => expect(told).toEqual([true]));
		expect(wakes).toEqual([]);
		await resetTaskLogAppenders();
		manager.stop();
	});

	it("caps the number of concurrent running jobs", async () => {
		const executor = new FakeJobExecutor();
		const manager = managedJobManager({ desk: "news" }, executor);
		for (let i = 0; i < MAX_RUNNING_JOBS; i++) {
			await manager.start("sleep 100", `job${i}`, 300, { channelId: "dingtalk:dm:1" });
		}
		await expect(manager.start("sleep 100", "one too many", 300, { channelId: "dingtalk:dm:1" })).rejects.toThrow(
			/Too many background jobs/,
		);
	});

	it("marks a job completed, failed, or lost according to what the probe reports", async () => {
		for (const { probeResult, expectedStatus, expectedExitCode } of [
			{ probeResult: "EXIT:0", expectedStatus: "completed", expectedExitCode: 0 },
			{ probeResult: "EXIT:2", expectedStatus: "failed", expectedExitCode: 2 },
			{ probeResult: "GONE", expectedStatus: "lost", expectedExitCode: undefined },
		]) {
			const executor = new FakeJobExecutor();
			const {
				manager,
				jobs: [job],
			} = await createColdJobManager({ desk: "news" }, executor, [
				{ command: "cmd", label: "job", timeoutSeconds: 300, options: { channelId: "dingtalk:dm:1" } },
			]);
			executor.probeResult = probeResult;

			const [snapshot] = await manager.list();
			expect(snapshot.id, probeResult).toBe(job.id);
			expect(snapshot.status, probeResult).toBe(expectedStatus);
			if (expectedExitCode !== undefined) expect(snapshot.exitCode, probeResult).toBe(expectedExitCode);
		}
	});

	it("kills and fails a job that overruns its timeout", async () => {
		const executor = new FakeJobExecutor();
		const { manager } = await createColdJobManager({ desk: "news" }, executor, [
			{ command: "sleep 100", label: "slow", timeoutSeconds: 0, options: { channelId: "dingtalk:dm:1" } },
		]);
		executor.probeResult = "ALIVE";
		await new Promise((resolve) => setTimeout(resolve, 5)); // ensure elapsed > 0

		const [snapshot] = await manager.list();
		expect(snapshot.status).toBe("failed");
		expect(snapshot.exitCode).toBe(124);
		expect(executor.commands.some((c) => c.includes("kill -TERM"))).toBe(true);
	});

	it("keeps a timed-out job running until its kill is confirmed", async () => {
		const executor = new FakeJobExecutor();
		executor.killResult = "UNCONFIRMED";
		const { manager } = await createColdJobManager({ desk: "news" }, executor, [
			{ command: "sleep 100", label: "slow", timeoutSeconds: 0, options: { channelId: "dingtalk:dm:1" } },
		]);
		executor.probeResult = "ALIVE";
		await new Promise((resolve) => setTimeout(resolve, 5));

		// Kill could not be confirmed -> stays running, not falsely `failed`.
		expect((await manager.list())[0].status).toBe("running");

		executor.killResult = "TERMINATED";
		const [snapshot] = await manager.list();
		expect(snapshot.status).toBe("failed");
		expect(snapshot.exitCode).toBe(124);
	});

	it("cancels a running job and reports outcomes for unknown/finished ids", async () => {
		const executor = new FakeJobExecutor();
		const manager = managedJobManager({ desk: "news" }, executor);
		const running = await manager.start("sleep 100", "run", 300, { channelId: "dingtalk:dm:1" });
		const done = await manager.start("true", "done", 300, { channelId: "dingtalk:dm:1" });
		executor.probeResult = "ALIVE"; // running stays alive on refresh

		const outcomes = await manager.cancel([running.id, done.id, "nope"]);
		expect(outcomes.find((o) => o.id === running.id)?.status).toBe("cancelled");
		expect(outcomes.find((o) => o.id === "nope")?.status).toBe("not_found");
		// `done` was probed ALIVE here too, so it is still running and gets cancelled; the important
		// contract is that a genuinely unknown id reports not_found and a live one is cancelled.
		expect(outcomes).toHaveLength(3);
	});

	it("keeps a job running when cancel's kill cannot be confirmed, then settles once it is", async () => {
		const executor = new FakeJobExecutor();
		executor.probeResult = "ALIVE";
		executor.killResult = "UNCONFIRMED";
		const {
			manager,
			jobs: [job],
		} = await createColdJobManager({ desk: "news" }, executor, [
			{ command: "sleep 100", label: "stubborn", timeoutSeconds: 300, options: { channelId: "dingtalk:dm:1" } },
		]);

		// Unconfirmed kill -> reported as still running, not a false `cancelled`.
		expect((await manager.cancel([job.id]))[0]?.status).toBe("running");
		expect(manager.runningCount()).toBe(1);

		// The pending cancel is retried on the next refresh; once the process is gone it settles.
		executor.killResult = "TERMINATED";
		expect((await manager.list())[0]?.status).toBe("cancelled");
		expect(manager.runningCount()).toBe(0);
	});

	it("a pending cancel settles as cancelled when a later probe shows the process gone", async () => {
		for (const goneToken of ["GONE", "DIFFERENT"]) {
			const executor = new FakeJobExecutor();
			executor.emitIdentity = true;
			executor.probeResult = "ALIVE";
			executor.killResult = "UNCONFIRMED";
			const {
				manager,
				jobs: [job],
			} = await createColdJobManager({ desk: "news" }, executor, [
				{ command: "sleep 100", label: "stubborn", timeoutSeconds: 300, options: { channelId: "dingtalk:dm:1" } },
			]);
			expect((await manager.cancel([job.id]))[0]?.status).toBe("running");

			// Next probe: the process vanished on its own. Honor the pending cancel intent, not `lost`.
			executor.probeResult = goneToken;
			const [snapshot] = await manager.list();
			expect(snapshot.status, goneToken).toBe("cancelled");
			expect(snapshot.exitCode, goneToken).toBeUndefined();
		}
	});

	it("a pending timeout kill settles as failed/124 when a later probe shows the process gone", async () => {
		for (const goneToken of ["GONE", "DIFFERENT"]) {
			const executor = new FakeJobExecutor();
			executor.emitIdentity = true;
			executor.probeResult = "ALIVE";
			executor.killResult = "UNCONFIRMED";
			const { manager } = await createColdJobManager({ desk: "news" }, executor, [
				{ command: "sleep 100", label: "slow", timeoutSeconds: 0, options: { channelId: "dingtalk:dm:1" } },
			]);
			await new Promise((resolve) => setTimeout(resolve, 5));
			expect((await manager.list())[0]?.status).toBe("running"); // kill unconfirmed -> pending

			executor.probeResult = goneToken;
			const [snapshot] = await manager.list();
			expect(snapshot.status, goneToken).toBe("failed");
			expect(snapshot.exitCode, goneToken).toBe(124);
		}
	});

	it("cancel does not downgrade an existing timeout intent (failed/124 wins)", async () => {
		const executor = new FakeJobExecutor();
		executor.emitIdentity = true;
		executor.probeResult = "ALIVE";
		executor.killResult = "UNCONFIRMED";
		const {
			manager,
			jobs: [job],
		} = await createColdJobManager({ desk: "news" }, executor, [
			{ command: "sleep 100", label: "slow", timeoutSeconds: 0, options: { channelId: "dingtalk:dm:1" } },
		]);
		await new Promise((resolve) => setTimeout(resolve, 5));
		await manager.list(); // timeout kill unconfirmed -> pendingKill = "failed"

		// Now the model also cancels it; the kill is still unconfirmed.
		expect((await manager.cancel([job.id]))[0]?.status).toBe("running"); // stays running
		// ...and the pending intent must remain the timeout's, not be clobbered to cancelled.
		executor.killResult = "TERMINATED";
		const [snapshot] = await manager.list();
		expect(snapshot.status).toBe("failed");
		expect(snapshot.exitCode).toBe(124);
	});

	it("cancel confirming a timeout-pending job settles as failed/124, not cancelled", async () => {
		const executor = new FakeJobExecutor();
		executor.emitIdentity = true;
		executor.probeResult = "ALIVE";
		executor.killResult = "UNCONFIRMED";
		const {
			manager,
			jobs: [job],
		} = await createColdJobManager({ desk: "news" }, executor, [
			{ command: "sleep 100", label: "slow", timeoutSeconds: 0, options: { channelId: "dingtalk:dm:1" } },
		]);
		await new Promise((resolve) => setTimeout(resolve, 5));
		await manager.list(); // pendingKill = "failed"

		// This cancel's own kill confirms the process is gone.
		executor.killResult = "TERMINATED";
		const [outcome] = await manager.cancel([job.id]);
		expect(outcome.status).toBe("failed");
		const [snapshot] = await manager.list();
		expect(snapshot.status).toBe("failed");
		expect(snapshot.exitCode).toBe(124);
	});

	it("a pending cancel/timeout is honored over a real EXIT:n the process wrote first", async () => {
		for (const { pending, exit, expected } of [
			{ pending: "cancel" as const, exit: "EXIT:0", expected: { status: "cancelled", exitCode: undefined } },
			{ pending: "cancel" as const, exit: "EXIT:1", expected: { status: "cancelled", exitCode: undefined } },
			{ pending: "timeout" as const, exit: "EXIT:0", expected: { status: "failed", exitCode: 124 } },
			{ pending: "timeout" as const, exit: "EXIT:1", expected: { status: "failed", exitCode: 124 } },
		]) {
			const executor = new FakeJobExecutor();
			executor.probeResult = "ALIVE";
			executor.killResult = "UNCONFIRMED";
			const {
				manager,
				jobs: [job],
			} = await createColdJobManager({ desk: "news" }, executor, [
				{
					command: "cmd",
					label: "job",
					timeoutSeconds: pending === "timeout" ? 0 : 300,
					options: { channelId: "dingtalk:dm:1" },
				},
			]);
			if (pending === "cancel") {
				expect((await manager.cancel([job.id]))[0]?.status).toBe("running");
			} else {
				await new Promise((resolve) => setTimeout(resolve, 5));
				await manager.list(); // records pendingKill = "failed"
			}

			executor.probeResult = exit; // the process actually exited with this code
			const [snapshot] = await manager.list();
			expect(snapshot.status, `${pending}/${exit}`).toBe(expected.status);
			expect(snapshot.exitCode, `${pending}/${exit}`).toBe(expected.exitCode);
		}
	});

	it("serializes reconcile: concurrent list/sweep of one job produce exactly one legal terminal", async () => {
		// (a) delayed confirming kill overlaps several reconcile paths.
		{
			const executor = new FakeJobExecutor();
			executor.probeResult = "ALIVE";
			executor.killResult = "UNCONFIRMED";
			const {
				manager,
				jobs: [job],
			} = await createColdJobManager(
				{ desk: "news" },
				executor,
				[{ command: "sleep 100", label: "racy", timeoutSeconds: 300, options: { channelId: "dingtalk:dm:1" } }],
				5,
			);
			expect((await manager.cancel([job.id]))[0]?.status).toBe("running"); // pendingKill = cancelled

			executor.killResult = "TERMINATED";
			executor.killDelayMs = 40;
			const wake = new Promise((resolve) => setTimeout(resolve, 120)); // let the sweeper tick too
			await Promise.all([manager.list(), manager.list(), manager.list(), wake]);

			const [snapshot] = await manager.list();
			expect(["cancelled", "completed", "failed", "lost"]).toContain(snapshot.status);
			expect(snapshot.status).toBe("cancelled"); // the pending intent, applied exactly once
			expect(manager.runningCount()).toBe(0);
		}

		// (b) synchronous GONE branch: without the per-job slot both reconciles would `finish` — the
		// second reading a cleared pendingKill and flipping `cancelled` -> `lost`.
		{
			const executor = new FakeJobExecutor();
			executor.emitIdentity = true;
			executor.probeResult = "ALIVE";
			executor.killResult = "UNCONFIRMED";
			const {
				manager,
				jobs: [job],
			} = await createColdJobManager({ desk: "news" }, executor, [
				{ command: "sleep 100", label: "racy2", timeoutSeconds: 300, options: { channelId: "dingtalk:dm:1" } },
			]);
			expect((await manager.cancel([job.id]))[0]?.status).toBe("running");

			executor.probeResult = "GONE";
			await Promise.all([manager.list(), manager.list(), manager.list()]);
			expect((await manager.list())[0]?.status).toBe("cancelled");
		}
	});

	it("poll returns immediately for an already-finished job or an already-aborted signal", async () => {
		const executor = new FakeJobExecutor();
		const {
			manager,
			jobs: [finished, running],
		} = await createColdJobManager({ desk: "news" }, executor, [
			{ command: "true", label: "quick", timeoutSeconds: 300, options: { channelId: "dingtalk:dm:1" } },
			{ command: "sleep 100", label: "run", timeoutSeconds: 300, options: { channelId: "dingtalk:dm:1" } },
		]);
		executor.probeResult = "EXIT:0";
		expect((await manager.poll([finished.id]))[0].status).toBe("completed");
		const snapshots = await manager.poll([running.id], AbortSignal.abort());
		expect(snapshots[0].status).toBe("completed");
	});
});

describe("DeskJobManager persistence and completion wakes (spec 031, D6)", () => {
	const tempDir = useTempDirs("pipiclaw-jobs-");

	function collectingDispatch(): { events: WakeEvent[]; dispatch: (event: WakeEvent) => boolean } {
		const events: WakeEvent[] = [];
		return {
			events,
			dispatch: (event: WakeEvent) => {
				events.push(event);
				return true;
			},
		};
	}

	it("creates the spill file with mode 0600", async () => {
		const dir = tempDir();
		const spillFile = join(dir, "secret.log");
		const exitFile = `${spillFile}.exit`;
		const handle = await createExecutor().spawnManaged("echo secret", { spillFile, exitFile });
		try {
			await handle.exited;
			expect(statSync(spillFile).mode & 0o777).toBe(0o600);
		} finally {
			await handle.terminate(100).catch(() => undefined);
		}
	});

	it("persists a record on start and reloads it into a fresh manager", async () => {
		// The restart goes through the runtime's scan of per-desk record directories (spec 058, D6):
		// a record under another desk's name, or one the scan skipped, would be orphaned.
		const jobsStateDir = tempDir();
		const stateDir = join(jobsStateDir, "news");
		const executor = new FakeJobExecutor();
		const job = await managedJobManager({ desk: "news" }, executor, { stateDir }).start(
			"sleep 100",
			"long build",
			300,
			{ channelId: "dingtalk:dm:1" },
		);

		expect(readdirSync(stateDir)).toEqual([`${job.id}.json`]);
		expect(statSync(join(stateDir, `${job.id}.json`)).mode & 0o777).toBe(0o600);

		// A restarted daemon re-adopts the still-running process, so it counts against the
		// concurrency cap again instead of leaking a slot to an orphan.
		const runtime = createJobRuntime(executor, { jobsStateDir });
		executor.probeResult = "ALIVE";
		expect(await runtime.restore()).toBe(1);
		const restarted = runtime.get("news");
		expect(restarted.runningCount()).toBe(1);
		expect((await restarted.list()).find((snapshot) => snapshot.id === job.id)).toMatchObject({
			status: "running",
			label: "long build",
		});
	});

	it("wakes the channel once when a job finishes, carrying its exit code and output", async () => {
		const { events, dispatch } = collectingDispatch();
		const executor = new FakeJobExecutor();
		executor.output = "build succeeded";
		const {
			manager,
			jobs: [job],
		} = await createColdJobManager(
			{ desk: "news" },
			executor,
			[{ command: "make", label: "build", timeoutSeconds: 300, options: { channelId: "dingtalk:dm:1" } }],
			{ stateDir: tempDir(), dispatch },
		);

		executor.probeResult = "EXIT:0";
		await manager.list();
		await manager.list(); // a second reconcile must not announce again

		expect(events).toHaveLength(1);
		expect(events[0]?.text).toContain(`[JOB:${job.id}]`);
		expect(events[0]?.text).toContain("completed");
		expect(events[0]?.text).toContain("exit 0");
		expect(events[0]?.text).toContain("build succeeded");
		// The wake goes to the starting channel and carries the job's desk (spec 058, D7).
		expect(events[0]).toMatchObject({
			channelId: "dingtalk:dm:1",
			desk: "news",
			dispatchId: `job:news:${job.id}:done`,
		});
	});

	it("announces a job that finished while the daemon was down", async () => {
		const stateDir = tempDir();
		const executor = new FakeJobExecutor();
		await managedJobManager({ desk: "news" }, executor, { stateDir }).start("make", "build", 300, {
			channelId: "dingtalk:dm:1",
		});

		const { events, dispatch } = collectingDispatch();
		const restarted = managedJobManager({ desk: "news" }, executor, { stateDir, dispatch });
		executor.probeResult = "EXIT:1";
		await restarted.restore();

		expect(events).toHaveLength(1);
		expect(events[0]?.text).toContain("failed");
		expect(events[0]?.text).toContain("exit 1");
	});

	it("never wakes for suppressed jobs: notify:false, explicit cancels, and unbound channels", async () => {
		const { events, dispatch } = collectingDispatch();
		const executor = new FakeJobExecutor();
		const {
			manager,
			jobs: [quiet],
		} = await createColdJobManager(
			{ desk: "news" },
			executor,
			[
				{
					command: "sleep 100",
					label: "quiet",
					timeoutSeconds: 300,
					options: { channelId: "dingtalk:dm:1", notify: false },
				},
			],
			{ stateDir: tempDir(), dispatch },
		);
		executor.probeResult = "EXIT:0";
		await manager.list();
		expect(events).toHaveLength(0);

		const cancelled = await manager.start("sleep 100", "doomed", 300, { channelId: "dingtalk:dm:1" });
		executor.probeResult = "ALIVE";
		await manager.cancel([cancelled.id]);
		expect(events).toHaveLength(0);
		expect(quiet.id).not.toBe(cancelled.id);

		// A later reconcile must not resurrect a suppressed wake.
		await manager.list();
		expect(events).toHaveLength(0);

		// The starting channel was rebound to another desk: the job still settles, and its wake is
		// dropped for good rather than delivered to the wrong desk.
		const { manager: moved } = await createColdJobManager(
			{ desk: "news" },
			executor,
			[{ command: "make", label: "build", timeoutSeconds: 300, options: { channelId: "dingtalk:dm:1" } }],
			{ stateDir: tempDir(), dispatch, isBoundTo: () => false },
		);
		executor.probeResult = "EXIT:0";
		await moved.list();
		await moved.list();
		expect(events).toHaveLength(0);
		expect((await moved.list())[0]?.status).toBe("completed");
		moved.stop();
	});

	it("poll returns the terminal snapshot of a job that finishes mid-poll and hands off its wake once without suppressing it", async () => {
		for (const ids of [undefined, "explicit"] as const) {
			const { events, dispatch } = collectingDispatch();
			const executor = new FakeJobExecutor();
			executor.output = "poll result body";
			const {
				manager,
				jobs: [job],
			} = await createColdJobManager(
				{ desk: "news" },
				executor,
				[{ command: "make", label: "build", timeoutSeconds: 300, options: { channelId: "dingtalk:dm:1" } }],
				{ stateDir: tempDir(), dispatch },
			);
			executor.probeResult = "EXIT:0"; // finishes on the first refresh inside poll

			const snapshot = await manager.poll(ids === "explicit" ? [job.id] : undefined);

			expect(snapshot.map((s) => s.id)).toEqual([job.id]);
			expect(snapshot[0]?.status).toBe("completed");
			expect(snapshot[0]?.exitCode).toBe(0);
			expect((await manager.readOutput(job.id))?.text).toContain("poll result body");
			// Cold observation hands off the durable wake once (without advancing modelCursor or
			// letting a mere waiter suppress it); a later reconcile must not emit a duplicate wake.
			expect(events).toHaveLength(1);
			await manager.list();
			expect(events).toHaveLength(1);
		}
	});

	it("quarantines a corrupt record instead of failing restore, and enforces MAX_RUNNING_JOBS under concurrent starts", async () => {
		const stateDir = tempDir();
		writeFileSync(join(stateDir, "broken.json"), "{not json");
		const restored = await managedJobManager({ desk: "news" }, new FakeJobExecutor(), { stateDir }).restore();

		expect(restored).toBe(0);
		expect(existsSync(join(stateDir, "broken.json"))).toBe(false);
		expect(existsSync(join(stateDir, "broken.json.corrupt"))).toBe(true);

		const slowExecutor: Executor = {
			exec: async () => ({ code: 0, stdout: "", stderr: "" }),
			spawnManaged: async () => {
				await new Promise((resolve) => setTimeout(resolve, 20));
				return {
					pid: 12345,
					pgid: 12345,
					exited: new Promise(() => {}),
					unref: () => {},
					terminate: async () => "terminated",
				};
			},
		};
		const concurrent = managedJobManager({ desk: "news" }, slowExecutor);
		const results = await Promise.allSettled(
			Array.from({ length: MAX_RUNNING_JOBS + 2 }, (_, i) =>
				concurrent.start(`echo ${i} # trailing comment`, `j${i}`, 60, { channelId: "dingtalk:dm:1" }),
			),
		);
		expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(MAX_RUNNING_JOBS);
		expect(results.filter((r) => r.status === "rejected")).toHaveLength(2);
	});

	// T1: a job whose record cannot be written is unrecoverable after a restart (orphan process,
	// leaked slot, unreachable output), so it must not be reported as started.
	it("creates no job and terminates the process when the required first persist fails (even with aborted caller signal)", async () => {
		const fileAsParent = join(tempDir(), "occupied");
		writeFileSync(fileAsParent, "x"); // stateDir's parent is a file -> mkdir/rename inside it throws
		const executor = new FakeJobExecutor();
		const manager = managedJobManager({ desk: "news" }, executor, { stateDir: join(fileAsParent, "jobs") });

		await expect(manager.start("sleep 100", "doomed", 300, { channelId: "dingtalk:dm:1" })).rejects.toThrow(
			/its process was terminated\. No job was created/,
		);
		expect(manager.runningCount()).toBe(0);
		expect((await manager.list()).length).toBe(0);
		// The process we just launched was killed rather than left running with no record.
		expect(executor.killSignals.length).toBe(1);
		expect(executor.killSignals.every((s) => s === undefined)).toBe(true);
	});

	// T1: when rollback kill cannot even be submitted, the record stays tracked in memory so the
	// sweeper keeps retrying instead of losing an untracked orphan.
	it("keeps the record and reports 'unconfirmed' when rollback kill cannot be submitted", async () => {
		const fileAsParent = join(tempDir(), "occupied2");
		writeFileSync(fileAsParent, "x");
		const executor = new FakeJobExecutor();
		executor.killThrows = true;
		const manager = managedJobManager({ desk: "news" }, executor, { stateDir: join(fileAsParent, "jobs") });

		await expect(manager.start("sleep 100", "doomed", 300, { channelId: "dingtalk:dm:1" })).rejects.toThrow(
			/could not be confirmed terminated/,
		);

		expect(manager.runningCount()).toBe(1); // left tracked in memory, not an untracked orphan
		// The rollback kill was attempted, and never with the caller's aborted signal.
		expect(executor.killSignals.length).toBeGreaterThan(0);
		expect(executor.killSignals.every((s) => s === undefined)).toBe(true);
	});
});

describe("DeskJobManager process identity and group termination (T2-T4)", () => {
	const tempDir = useTempDirs("pipiclaw-jobs-id-");

	function writeRecord(stateDir: string, overrides: Record<string, unknown>): string {
		const id = "job0001";
		const record = {
			id,
			channelId: "dingtalk:dm:1",
			label: "l",
			command: "c",
			status: "running",
			startedAt: Date.now(),
			durationMs: 0,
			pid: 4242,
			spillFile: join(stateDir, "s.log"),
			exitFile: join(stateDir, "s.log.exit"),
			timeoutSeconds: 300,
			contract: { notify: false },
			...overrides,
		};
		writeFileSync(join(stateDir, `${id}.json`), JSON.stringify(record));
		return id;
	}

	it("group-kills and identity-checks a setsid-led job (pgid === pid, start time captured)", async () => {
		const stateDir = tempDir();
		const id = writeRecord(stateDir, { pid: 4242, pgid: 4242, pidStartedAt: "Mon Jan  1 00:00:00 2024" });
		const executor = new FakeJobExecutor();
		const manager = managedJobManager({ desk: "news" }, executor, { stateDir });
		await manager.restore();

		await manager.cancel([id]);
		const killCmd = executor.commands.find((c) => c.includes("kill -TERM"));
		expect(killCmd).toContain('kill -TERM "-4242"'); // negative target = whole process group
		expect(killCmd).toContain("ps -o lstart= -p 4242"); // identity gate before signalling
		expect(killCmd).toContain("IDENTITY_MISMATCH"); // a recycled pid is reported, never signalled
	});

	it("uses a plain pid kill when process metadata could not be captured", async () => {
		const stateDir = tempDir();
		const id = writeRecord(stateDir, {});
		const executor = new FakeJobExecutor();
		executor.probeResult = "ALIVE";
		const manager = managedJobManager({ desk: "news" }, executor, { stateDir });
		await manager.restore();

		await manager.cancel([id]);
		const killCmd = executor.commands.find((c) => c.includes("kill -TERM"));
		expect(killCmd).toContain("kill -TERM 4242");
		expect(killCmd).not.toContain("-4242"); // no negative-PGID kill without proof pgid === pid
		expect(killCmd).not.toContain("lstart"); // no identity gate available
	});

	it("does not use a negative-PGID kill when pgid differs from pid", async () => {
		const stateDir = tempDir();
		const id = writeRecord(stateDir, { pid: 4242, pgid: 999, pidStartedAt: "Mon Jan  1 00:00:00 2024" });
		const executor = new FakeJobExecutor();
		const manager = managedJobManager({ desk: "news" }, executor, { stateDir });
		await manager.restore();

		await manager.cancel([id]);
		const killCmd = executor.commands.find((c) => c.includes("kill -TERM"));
		expect(killCmd).toContain("kill -TERM 4242");
		expect(killCmd).not.toContain("-4242");
	});

	it("identity probe is three-state: SAME/UNKNOWN keep running, only DIFFERENT/GONE is lost", async () => {
		const executor = new FakeJobExecutor();
		executor.emitIdentity = true;
		const { manager } = await createColdJobManager({ desk: "news" }, executor, [
			{ command: "cmd", label: "job", timeoutSeconds: 300, options: { channelId: "dingtalk:dm:1" } },
		]);

		executor.probeResult = "ALIVE"; // identity holds
		expect((await manager.list())[0].status).toBe("running");

		executor.probeResult = "UNKNOWN"; // ps temporarily unavailable -> must NOT terminalize
		expect((await manager.list())[0].status).toBe("running");

		executor.probeResult = "DIFFERENT"; // pid now belongs to an unrelated process -> ours is gone
		expect((await manager.list())[0].status).toBe("lost");
	});

	it("a job whose probe never resolves identity still times out on the wall clock", async () => {
		const executor = new FakeJobExecutor();
		executor.emitIdentity = true;
		executor.probeResult = "UNKNOWN";
		const manager = managedJobManager({ desk: "news" }, executor);
		await manager.start("cmd", "job", 0, { channelId: "dingtalk:dm:1" }); // 0s budget
		await new Promise((resolve) => setTimeout(resolve, 5));

		const [snapshot] = await manager.list();
		expect(snapshot.status).toBe("failed");
		expect(snapshot.exitCode).toBe(124);
	});

	// Real processes, Linux only: the platform gating convention used by host-process.test.ts.
	describe.skipIf(process.platform !== "linux")("with a real executor", () => {
		it("cancel terminates the whole process group, not just the leader", async () => {
			const dir = tempDir();
			const marker = join(dir, "child.pid");
			const manager = managedJobManager({ desk: "news" }, createExecutor(), { stateDir: dir });
			// The job leader backgrounds a long sleep (a child of its own group) and then waits.
			const job = await manager.start(`sleep 30 & echo $! > ${marker}; wait`, "grouped", 300, {
				channelId: "dingtalk:dm:1",
			});
			expect(job.status).toBe("running");

			await vi.waitFor(() => expect(existsSync(marker)).toBe(true));
			const childPid = Number.parseInt(readFileSync(marker, "utf-8").trim(), 10);
			expect(isProcessAlive(childPid)).toBe(true);

			const [outcome] = await manager.cancel([job.id]);
			expect(outcome.status).toBe("cancelled");
			await vi.waitFor(() => expect(isProcessAlive(childPid)).toBe(false));
		}, 15_000);

		it("rejects a real launch whose spill file cannot be created (read-only tmp)", async () => {
			const stateDir = tempDir();
			const roDir = join(tempDir(), "readonly");
			mkdirSync(roDir);
			const manager = managedJobManager({ desk: "news" }, createExecutor(), { stateDir });
			chmodSync(roDir, 0o500); // no write: the inner `sh -c ... > spill` redirection fails
			const previousTmp = process.env.TMPDIR;
			process.env.TMPDIR = roDir; // jobSpillPath() resolves under os.tmpdir()
			try {
				await expect(manager.start("echo hi", "no-spill", 300, { channelId: "dingtalk:dm:1" })).rejects.toThrow(
					/Failed to start background job/,
				);
				expect(manager.runningCount()).toBe(0);
			} finally {
				if (previousTmp === undefined) delete process.env.TMPDIR;
				else process.env.TMPDIR = previousTmp;
				chmodSync(roDir, 0o700);
			}
		}, 15_000);

		it("captures pgid === pid and an identity start time at launch", async () => {
			// `ps` right after fork can rarely miss the process even with the launch's retry; a couple
			// of attempts keeps this from flaking under full-suite load without weakening the check.
			let record: { pid: number; pgid?: number; pidStartedAt?: string } | undefined;
			for (let attempt = 0; attempt < 3 && !record?.pidStartedAt; attempt++) {
				const dir = tempDir();
				const manager = managedJobManager({ desk: "news" }, createExecutor(), { stateDir: dir });
				const job = await manager.start("sleep 5", "identity", 300, { channelId: "dingtalk:dm:1" });
				record = JSON.parse(readFileSync(join(dir, `${job.id}.json`), "utf-8"));
				await manager.cancel([job.id]);
			}
			expect(record?.pgid).toBe(record?.pid); // setsid made the job its own group leader
			expect(typeof record?.pidStartedAt).toBe("string");
			expect((record?.pidStartedAt ?? "").length).toBeGreaterThan(0);
		}, 20_000);
	});

	it("keeps a job running on an empty or non-numeric exit file instead of failing it (T4)", async () => {
		const executor = new FakeJobExecutor();
		const { manager } = await createColdJobManager({ desk: "news" }, executor, [
			{ command: "cmd", label: "job", timeoutSeconds: 300, options: { channelId: "dingtalk:dm:1" } },
		]);

		executor.probeResult = "EXIT:"; // .exit present but not yet written
		expect((await manager.list())[0].status).toBe("running");
		executor.probeResult = "EXIT:not-a-number";
		expect((await manager.list())[0].status).toBe("running");

		executor.probeResult = "EXIT:0"; // settled value on a later probe
		const [snapshot] = await manager.list();
		expect(snapshot.status).toBe("completed");
		expect(snapshot.exitCode).toBe(0);
	});
});

describe("DeskJobManager managed launch failure and abort cleanup", () => {
	const tempDir = useTempDirs("pipiclaw-jobs-hs-");

	it("rejects and creates no job when spawnManaged fails", async () => {
		const executor = new FakeJobExecutor();
		executor.handshakeFails = true;
		const manager = managedJobManager({ desk: "news" }, executor, { stateDir: tempDir() });

		await expect(manager.start("sleep 100", "doomed", 300, { channelId: "dingtalk:dm:1" })).rejects.toThrow(
			/Failed to start background job/,
		);
		expect(manager.runningCount()).toBe(0);
		expect((await manager.list()).length).toBe(0);
	});

	it("does not spawn a job when the caller signal is already aborted", async () => {
		const executor = new FakeJobExecutor();
		const manager = managedJobManager({ desk: "news" }, executor, { stateDir: tempDir() });

		await expect(
			manager.start("sleep 100", "raced", 300, { channelId: "dingtalk:dm:1", signal: AbortSignal.abort() }),
		).rejects.toThrow(/aborted.*No job was created/s);
		expect(manager.runningCount()).toBe(0);
		expect(executor.commands).toHaveLength(0);
	});
});

describe.skipIf(process.platform !== "linux")(
	"DeskJobManager hot path, cursor delta, promoteOnTimeout, steer interrupt",
	() => {
		const tempDir = useTempDirs("pipiclaw-jobs-hot-");

		it("settles hot-path spawnManaged jobs without probeJobs, preserves cursor until confirmed, and lets owner claim pending wake once", async () => {
			const stateDir = tempDir();
			const dispatchDir = join(stateDir, "dispatch");
			const spillDir = join(stateDir, "logs");
			const baseExecutor = createExecutor();
			const execSpy = vi.spyOn(baseExecutor, "exec");
			const queuedEvents: WakeEvent[] = [];
			const buffered: WakeEvent[] = [];
			const durable = new DurableDispatchService({
				stateDir: dispatchDir,
				bot: {
					enqueueEvent: (event) => {
						queuedEvents.push(event);
						return true;
					},
				},
				// Simulate a busy channel buffering the wake before debounce flush.
				tryInject: (event) => {
					buffered.push(event);
					return true;
				},
			});
			const manager = managedJobManager({ desk: "hot" }, baseExecutor, {
				stateDir,
				spillDir,
				sweepIntervalMs: 3_600_000,
				dispatch: (event) => durable.dispatch(event),
				dispatchPickup: durable,
			});

			const job = await manager.start("echo LINE_ONE\nsleep 0.15\necho LINE_TWO", "multi-line monitor", 60, {
				channelId: "dingtalk:dm:1",
			});
			const jobTool = createJobTool({ jobManager: manager, channelId: "dingtalk:dm:1" });

			// Wait briefly for LINE_ONE then do a non-blocking incremental read.
			await vi.waitFor(async () => {
				const out = await manager.readOutput(job.id);
				expect(out?.text).toContain("LINE_ONE");
			});
			const firstRead = await jobTool.execute("r1", { op: "output", ids: [job.id] });
			const firstText = firstRead.content[0].type === "text" ? firstRead.content[0].text : "";
			expect(firstText).toContain("LINE_ONE");

			// Second immediate non-blocking read must not repeat LINE_ONE.
			const secondRead = await jobTool.execute("r2", { op: "output", ids: [job.id] });
			const secondText = secondRead.content[0].type === "text" ? secondRead.content[0].text : "";
			expect(secondText).not.toContain("LINE_ONE");

			// Wait for hot-path exit settlement without sweep or probeJobs shell fork.
			await vi.waitFor(() => expect(buffered).toHaveLength(1));
			expect(execSpy).not.toHaveBeenCalled();
			expect(buffered[0].text).toContain("LINE_TWO");
			expect(buffered[0].text).not.toContain("Command:");
			expect(buffered[0].deliveryMeta).toMatchObject({
				kind: "job_completion",
				desk: "hot",
				jobId: job.id,
				complete: true,
			});

			// Because announce() did not advance modelCursor before delivery confirmation, the owner's
			// op=output pickup still receives LINE_TWO and atomically claims+completes the pending wake!
			const thirdRead = await jobTool.execute("r3", { op: "output", ids: [job.id] });
			const thirdText = thirdRead.content[0].type === "text" ? thirdRead.content[0].text : "";
			expect(thirdText).toContain("LINE_TWO");
			// After owner picked up and committed, injection claim finds nothing left to deliver.
			expect(await durable.claimForInjection([buffered[0].dispatchId!])).toEqual([]);
			expect(queuedEvents).toEqual([]);
			// A subsequent read after confirmed completion rightly sees no new output.
			const fourthRead = await jobTool.execute("r4", { op: "output", ids: [job.id] });
			const fourthText = fourthRead.content[0].type === "text" ? fourthRead.content[0].text : "";
			expect(fourthText).toContain("(no new output)");
			durable.stop();
		}, 15_000);

		it("isolates cross-channel, chat-vs-task, zero-output, budget-omitted, and failed-pickup ownership", async () => {
			const stateDir = tempDir();
			const dispatchDir = join(stateDir, "dispatch");
			const spillDir = join(stateDir, "logs");
			const deskDir = makeTempDeskDir();
			mkdirSync(join(deskDir, "tasks"), { recursive: true });
			writeFileSync(
				join(deskDir, "tasks", "T1.md"),
				renderTaskDocument(
					{
						state: "waiting",
						waiting: { kind: "work", since: "2026-10-28T10:00:00+08:00" },
						usage: createUsage(),
					},
					"# T1\n",
				),
			);
			const queuedEvents: WakeEvent[] = [];
			const durable = new DurableDispatchService({
				stateDir: dispatchDir,
				bot: {
					enqueueEvent: (event) => {
						queuedEvents.push(event);
						return true;
					},
				},
			});
			const taskInputs: Array<{ desk: string; taskId: string }> = [];
			const manager = managedJobManager({ desk: "hot", deskDir }, createExecutor(), {
				stateDir,
				spillDir,
				sweepIntervalMs: 3_600_000,
				dispatch: (event) => durable.dispatch(event),
				dispatchPickup: durable,
				onTaskInput: (desk, taskId) => {
					taskInputs.push({ desk, taskId });
				},
			});

			// 1. Cross-channel waiter B waiting on A's job gets a read-only snapshot and NEVER steals A's wake.
			const jobA = await manager.start("sleep 0.1; echo ONLY_FOR_A", "job-a", 60, {
				channelId: "dingtalk:dm:A",
			});
			const toolB = createJobTool({ jobManager: manager, channelId: "dingtalk:dm:B" });
			const readB = await toolB.execute("b1", { op: "output", ids: [jobA.id], wait: true, timeout: 10 });
			const textB = readB.content[0].type === "text" ? readB.content[0].text : "";
			expect(textB).toContain("read-only snapshot");
			expect(textB).toContain("ONLY_FOR_A");
			await vi.waitFor(() =>
				expect(queuedEvents.some((e) => e.dispatchId === `job:hot:${jobA.id}:done`)).toBe(true),
			);
			// Channel A's cursor stayed at 0; Channel A can still claim the queued wake and get ONLY_FOR_A!
			const toolA = createJobTool({ jobManager: manager, channelId: "dingtalk:dm:A" });
			const readA = await toolA.execute("a1", { op: "output", ids: [jobA.id] });
			expect(readA.content[0].type === "text" ? readA.content[0].text : "").toContain("ONLY_FOR_A");
			expect(await durable.markStarted(`job:hot:${jobA.id}:done`)).toBe(false);

			// 2. Chat channel sharing T1's report channelId reading T1's task job gets read-only snapshot;
			//    task settle log does NOT get `inline: true`, and T2 on same channel cannot claim T1's job.
			const jobT1 = await manager.start("sleep 0.08; echo TASK_ONE_OUT", "task-job", 60, {
				channelId: "dingtalk:dm:A",
				taskId: "T1",
			});
			const chatReadTask = await toolA.execute("c1", { op: "output", ids: [jobT1.id], wait: true, timeout: 10 });
			expect(chatReadTask.content[0].type === "text" ? chatReadTask.content[0].text : "").toContain(
				"read-only snapshot",
			);
			const toolT2 = createJobTool({ jobManager: manager, channelId: "dingtalk:dm:A", taskId: "T2" });
			const readT2 = await toolT2.execute("t2", { op: "output", ids: [jobT1.id] });
			expect(readT2.content[0].type === "text" ? readT2.content[0].text : "").toContain("read-only snapshot");
			const settles = await readTaskLog(deskDir, "T1", { kinds: ["settle"] });
			expect(settles).toHaveLength(1);
			expect(settles[0].kind === "settle" && settles[0].inline).toBeFalsy();
			expect(taskInputs).toContainEqual({ desk: "hot", taskId: "T1" });

			// 3. Task-bound job whose task is gone never falls back to a chat wake.
			const jobGoneTask = await manager.start("echo ORPHAN_TASK_OUT", "gone-task", 60, {
				channelId: "dingtalk:dm:A",
				taskId: "GONE_TASK",
			});
			await vi.waitFor(async () => {
				const list = await manager.list();
				expect(list.find((j) => j.id === jobGoneTask.id)?.status).toBe("completed");
			});
			expect(queuedEvents.some((e) => e.dispatchId === `job:hot:${jobGoneTask.id}:done`)).toBe(false);

			// 4. Truly zero-output terminal job picked up by owner completes its dispatch.
			const jobZero = await manager.start("true", "zero-out", 60, { channelId: "dingtalk:dm:A" });
			await vi.waitFor(() =>
				expect(queuedEvents.some((e) => e.dispatchId === `job:hot:${jobZero.id}:done`)).toBe(true),
			);
			const readZero = await toolA.execute("z1", { op: "output", ids: [jobZero.id] });
			const textZero = readZero.content[0].type === "text" ? readZero.content[0].text : "";
			expect(textZero).toContain("completed");
			expect(textZero).toContain("(no output)");
			expect(await durable.claimForToolPickup(`job:hot:${jobZero.id}:done`, "dingtalk:dm:A")).toEqual({
				status: "not_found",
			});

			// 5. Multi-job budget omission: 4 x 35KB jobs exhaust the 96KB OUTPUT_TOTAL_BUDGET; the 5th is omitted and NOT claimed.
			const bigIds = await Promise.all(
				[0, 1, 2, 3].map(async (idx) => {
					const ch = String.fromCharCode(65 + idx);
					const big = await manager.start(`head -c 36000 /dev/zero | tr '\\0' '${ch}'`, `big${idx}`, 60, {
						channelId: "dingtalk:dm:A",
					});
					return big.id;
				}),
			);
			const small5 = await manager.start("echo SMALL_FIVE", "small5", 60, { channelId: "dingtalk:dm:A" });
			await vi.waitFor(
				() => {
					const ids = new Set(queuedEvents.map((e) => e.dispatchId));
					for (const id of bigIds) expect(ids.has(`job:hot:${id}:done`)).toBe(true);
					expect(ids.has(`job:hot:${small5.id}:done`)).toBe(true);
				},
				{ interval: 5 },
			);
			const multiRead = await toolA.execute("m1", { op: "output", ids: [...bigIds, small5.id] });
			const multiText = multiRead.content[0].type === "text" ? multiRead.content[0].text : "";
			expect(multiText).toContain("output omitted to stay within budget");
			// small5 was omitted due to budget, so its dispatch MUST remain claimable and unread!
			const smallRead = await toolA.execute("m2", { op: "output", ids: [small5.id] });
			expect(smallRead.content[0].type === "text" ? smallRead.content[0].text : "").toContain("SMALL_FIVE");

			// 6. Claim followed by failure (unconfirmed receipt) releases the dispatch cleanly.
			const jobFail = await manager.start("echo RETRY_ME_AFTER_FAIL", "fail-pickup", 60, {
				channelId: "dingtalk:dm:A",
			});
			await vi.waitFor(() =>
				expect(queuedEvents.some((e) => e.dispatchId === `job:hot:${jobFail.id}:done`)).toBe(true),
			);
			const registered: import("../src/channel/dispatch-port.js").ToolPickupReceipt[] = [];
			const toolTracked = createJobTool({
				jobManager: manager,
				channelId: "dingtalk:dm:A",
				registerJobPickup: (receipt) => registered.push(receipt),
			});
			await toolTracked.execute("f1", { op: "output", ids: [jobFail.id] });
			expect(registered).toHaveLength(1);
			// While registered and unconfirmed, another claim sees already_claimed.
			expect(await durable.claimForToolPickup(`job:hot:${jobFail.id}:done`, "dingtalk:dm:A")).toEqual({
				status: "already_claimed",
			});
			// Simulating tool/turn failure releases it so the owner can still read RETRY_ME_AFTER_FAIL!
			await registered[0].release("requeue");
			const recovered = await toolA.execute("f2", { op: "output", ids: [jobFail.id] });
			expect(recovered.content[0].type === "text" ? recovered.content[0].text : "").toContain("RETRY_ME_AFTER_FAIL");

			durable.stop();
		}, 20_000);

		it("promotes timed-out foreground bash to background without killing it and wakes on natural exit", async () => {
			const stateDir = tempDir();
			const spillDir = join(stateDir, "logs");
			const wakes: WakeEvent[] = [];
			const manager = managedJobManager({ desk: "hot" }, createExecutor(), {
				stateDir,
				spillDir,
				sweepIntervalMs: 3_600_000,
				dispatch: (event) => {
					wakes.push(event);
					return "delivered";
				},
			});
			const releaseFlag = join(stateDir, "release-promote.flag");
			const bashTool = createBashTool(createExecutor(), {
				jobManager: manager,
				channelId: "dingtalk:dm:1",
				deskDir: stateDir,
				defaultTimeoutSeconds: 0.1,
			});

			const result = await bashTool.execute("fg", {
				command: `printf 'BEFORE_%s\\n' PROMOTE; while [ ! -f ${JSON.stringify(releaseFlag)} ]; do sleep 0.02; done; printf 'AFTER_%s\\n' PROMOTE`,
			});
			const text = result.content[0].type === "text" ? result.content[0].text : "";
			expect(text).toContain("promoted to background job");
			expect(text).toContain("BEFORE_PROMOTE");
			expect(manager.runningCount()).toBe(1);

			writeFileSync(releaseFlag, "");
			await vi.waitFor(() => expect(wakes).toHaveLength(1), { interval: 10, timeout: 5_000 });
			expect(wakes[0].text).toContain("AFTER_PROMOTE");
			expect(wakes[0].text).not.toContain("BEFORE_PROMOTE");
			// Wait for `reconcileQueue` persistence of `notified = true` to finish before tempDir cleanup.
			expect((await manager.list()).every((j) => j.status === "completed")).toBe(true);
		}, 15_000);

		it("interrupts job op=output wait=true on user steer without cancelling the running job", async () => {
			const stateDir = tempDir();
			const manager = managedJobManager({ desk: "hot" }, createExecutor(), {
				stateDir,
				spillDir: join(stateDir, "logs"),
				sweepIntervalMs: 3_600_000,
			});
			const job = await manager.start("sleep 10", "long-wait", 60, { channelId: "dingtalk:dm:1" });
			let fireSteer: (() => void) | undefined;
			const jobTool = createJobTool({
				jobManager: manager,
				channelId: "dingtalk:dm:1",
				onUserSteer: (listener) => {
					fireSteer = listener;
					return () => {
						fireSteer = undefined;
					};
				},
			});

			const startedAt = Date.now();
			const waitPromise = jobTool.execute("w1", { op: "output", ids: [job.id], wait: true, timeout: 30 });
			await vi.waitFor(() => expect(fireSteer).toBeDefined());
			fireSteer!();
			const waitResult = await waitPromise;
			const elapsed = Date.now() - startedAt;
			expect(elapsed).toBeLessThan(2_000);
			const waitText = waitResult.content[0].type === "text" ? waitResult.content[0].text : "";
			expect(waitText).toContain("interrupted by user steer");
			expect(manager.runningCount()).toBe(1);

			await manager.cancel([job.id]);
		}, 15_000);

		it("survives manager stop (simulated daemon exit without SIGPIPE) and cold-restores completion", async () => {
			const stateDir = tempDir();
			const spillDir = join(stateDir, "logs");
			const first = new DeskJobManager({ desk: "hot" }, createExecutor(), {
				stateDir,
				spillDir,
				sweepIntervalMs: 3_600_000,
			});
			const job = await first.start("sleep 0.25; echo SURVIVED_RESTART", "survive", 60, {
				channelId: "dingtalk:dm:1",
			});
			first.stop();

			// Wait for detached child to finish writing spillFile and .exit after first manager stopped.
			await new Promise((resolve) => setTimeout(resolve, 450));
			const wakes: WakeEvent[] = [];
			const second = managedJobManager({ desk: "hot" }, createExecutor(), {
				stateDir,
				spillDir,
				sweepIntervalMs: 3_600_000,
				dispatch: (event) => {
					wakes.push(event);
					return "delivered";
				},
			});
			await second.restore();
			expect(wakes).toHaveLength(1);
			expect(wakes[0].text).toContain("SURVIVED_RESTART");
			expect((await second.list()).find((j) => j.id === job.id)?.status).toBe("completed");
		}, 15_000);

		it("does not spin infinitely when list() runs concurrently while a cold job completion is dispatching", async () => {
			const stateDir = tempDir();
			const executor = new FakeJobExecutor();
			let releaseDispatch!: () => void;
			let dispatchCalls = 0;
			let dispatchEntered!: () => void;
			const entered = new Promise<void>((resolve) => {
				dispatchEntered = resolve;
			});
			const {
				manager,
				jobs: [job],
			} = await createColdJobManager(
				{ desk: "hot" },
				executor,
				[{ command: "echo hi", label: "race-job", timeoutSeconds: 60, options: { channelId: "dingtalk:dm:1" } }],
				{
					stateDir,
					sweepIntervalMs: 3_600_000,
					dispatch: async () => {
						dispatchCalls++;
						dispatchEntered();
						await new Promise<void>((resolve) => {
							releaseDispatch = resolve;
						});
						return "delivered" as const;
					},
				},
			);
			executor.probeResult = "EXIT:0";

			const firstList = manager.list();
			await entered;
			// While `firstList` holds the job's reconcile lock inside `commitCompletion` (with `job.id`
			// in `pendingCompletion`), a second `list()` snapshots `pendingCompletion` and queues behind it.
			const secondList = manager.list();
			releaseDispatch();

			const [snap1, snap2] = await Promise.all([firstList, secondList]);
			expect(snap1.find((j) => j.id === job.id)?.status).toBe("completed");
			expect(snap2.find((j) => j.id === job.id)?.status).toBe("completed");
			expect(dispatchCalls).toBe(1);
		});

		it("excludes unlogged terminal task-bound jobs from garbage collection eligibility", () => {
			expect(
				isJobGarbageCollectible(
					{
						id: "job_unlogged",
						command: "echo hi",
						label: "unlogged",
						channelId: "dingtalk:dm:1",
						status: "completed",
						startedAt: 1,
						finishedAt: 2,
						spillFile: "/tmp/spill",
						timeoutSeconds: 60,
						contract: { taskId: "task-1", notify: false },
						notified: false,
						taskLogged: false,
					} as never,
					true,
				),
			).toBe(false);
		});
	},
);
