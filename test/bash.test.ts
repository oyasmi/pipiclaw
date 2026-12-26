import { existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CommandTerminatedError, createExecutor } from "../src/executor.js";
import { DeskJobManager } from "../src/jobs/manager.js";
import { DEFAULT_SECURITY_CONFIG } from "../src/security/config.js";
import { RecoverableToolError } from "../src/shared/recoverable-error.js";
import {
	BASH_MAX_OUTPUT_LINES,
	createBashTool,
	DEFAULT_ASYNC_JOB_TIMEOUT_SECONDS,
	DEFAULT_BASH_TIMEOUT_SECONDS,
} from "../src/tools/bash.js";
import { createJobTool } from "../src/tools/job.js";
import { useTempDirs } from "./helpers/fixtures.js";
import { RecordingExecutor } from "./helpers/recording-executor.js";

const tempDir = useTempDirs("pipiclaw-bash-chan-");

// The spill file is now written by the executor itself as output streams in (`ExecOptions.spillTo`,
// spec 044 D6.3), and bash.ts deletes it via `unlink` when it turns out not to be needed. The test
// observes the `unlink` call instead of a `cat > file` command or a direct `writeFile`.
const unlinkMock = vi.hoisted(() => vi.fn(async (_path?: unknown) => {}));
vi.mock("node:fs/promises", async (importOriginal) => ({
	...(await importOriginal<typeof import("node:fs/promises")>()),
	unlink: unlinkMock,
}));

const SPILL_PATH_PATTERN = /^\/tmp\/pipiclaw-bash-[0-9a-f]+\.log$/;

describe("bash tool", () => {
	beforeEach(() => {
		unlinkMock.mockClear();
	});

	it("applies default and caller-provided deadlines and discards the spill for empty output", async () => {
		const executor = new RecordingExecutor(async () => ({ code: 0, stdout: "", stderr: "" }));
		await createBashTool(executor).execute("default", { command: "true" });
		const tool = createBashTool(executor, { defaultTimeoutSeconds: 45 });

		const result = await tool.execute("call", { command: "true" });

		expect(executor.calls.map((call) => [call.command, call.options?.timeout])).toEqual([
			["true", DEFAULT_BASH_TIMEOUT_SECONDS],
			["true", 45],
		]);
		expect(result).toEqual({
			content: [{ type: "text", text: "(no output)" }],
			// A clean run that returned nothing: recorded, but not an effect (see effect-ledger).
			details: { exitCode: 0, producedOutput: false },
		});
		// Output was tiny and never truncated -- the spill file (insurance, not a promised artifact)
		// gets cleaned up rather than left as tmp clutter.
		const spill = executor.calls[1].options?.spillTo;
		expect(spill).toMatch(SPILL_PATH_PATTERN);
		expect(unlinkMock).toHaveBeenCalledWith(spill);
	});

	it("requires a job manager for async runs, and starts a background job when one is available", async () => {
		const plainExecutor = new RecordingExecutor(async () => ({ code: 0, stdout: "", stderr: "" }));
		const bare = createBashTool(plainExecutor);

		await expect(bare.execute("call", { command: "sleep 100", async: true })).rejects.toThrow(
			/does not support background execution/,
		);

		const executor = new RecordingExecutor(async () => ({ code: 0, stdout: "", stderr: "" }));
		executor.spawnManaged = async (command, options) => {
			executor.calls.push({ command, options: { cwd: options.cwd } });
			const isSync = command === "pwd";
			return {
				pid: isSync ? 4243 : 4242,
				pgid: isSync ? 4243 : 4242,
				exited: isSync ? Promise.resolve({ code: 0, signal: null }) : new Promise(() => {}),
				unref: () => {},
				terminate: async () => "terminated",
			};
		};
		const deskDir = tempDir();
		const jobManager = new DeskJobManager({ desk: "news", deskDir }, executor);
		const tool = createBashTool(executor, {
			jobManager,
			channelId: "dingtalk:dm:1",
			securityContext: { agentWorkspaceDir: deskDir, cwd: "/desk/custom-cwd" },
		});

		const result = await tool.execute("call", { command: "npm install", async: true });
		expect(executor.calls[0]?.options?.cwd).toBe("/desk/custom-cwd");
		await tool.execute("sync-call", { command: "pwd" });
		expect(executor.calls[1]?.options?.cwd).toBe("/desk/custom-cwd");

		const text = result.content[0].type === "text" ? result.content[0].text : "";
		expect(text).toContain("Background job");
		expect(text).toContain("npm install");
		expect(result.details).toMatchObject({ async: { state: "running" } });
		expect(jobManager.runningCount()).toBe(1);
		// A model-fixable cancel with no target must leave the running job alone.
		const jobTool = createJobTool({ jobManager, channelId: "dingtalk:dm:1" });
		await expect(jobTool.execute("cancel", { op: "cancel" })).rejects.toBeInstanceOf(RecoverableToolError);
		expect(jobManager.runningCount()).toBe(1);
		jobManager.stop();
	});

	it("preserves timeout semantics in async mode and refuses task jobs without a completion wake", async () => {
		const executor = new RecordingExecutor(async () => ({ code: 0, stdout: "", stderr: "" }));
		const manager = new DeskJobManager({ desk: "news" }, executor);
		const start = vi.spyOn(manager, "start").mockResolvedValue({
			id: "job_probe",
			channelId: "dingtalk:dm:1",
			label: "check",
			command: "npm test",
			timeoutSeconds: 300,
			status: "running",
			startedAt: 0,
			durationMs: 0,
		});
		const chat = createBashTool(executor, { jobManager: manager, channelId: "dingtalk:dm:1" });
		await chat.execute("default", { command: "npm test", async: true });
		expect(start.mock.calls[0]?.[2]).toBe(DEFAULT_ASYNC_JOB_TIMEOUT_SECONDS);
		// A job started in chat binds to no task, and there is no parameter that could say otherwise (INV-8).
		expect(start.mock.calls[0]?.[3]).not.toHaveProperty("taskId");
		const inTask = createBashTool(executor, { jobManager: manager, channelId: "dingtalk:dm:1", boundTaskId: "T" });
		await inTask.execute("long", { command: "npm test", async: true, timeout: 1800 });
		expect(start.mock.calls[1]?.[2]).toBe(1800);
		expect(start.mock.calls[1]?.[3]).toMatchObject({ taskId: "T", notify: true });
		await expect(inTask.execute("silent", { command: "npm test", async: true, notify: false })).rejects.toThrow(
			/notify=true/,
		);
		expect(start).toHaveBeenCalledTimes(2);
	});

	it("reports a non-zero exit code as a normal result instead of throwing", async () => {
		const executor = new RecordingExecutor(async () => ({ code: 7, stdout: "partial", stderr: "boom" }));
		const tool = createBashTool(executor);

		const result = await tool.execute("call", { command: "false" });

		expect(result.content[0]).toMatchObject({ type: "text", text: "partial\nboom\n\nExit code: 7" });
		expect(result.details).toMatchObject({ exitCode: 7 });
	});

	it("spills long output to a temp file the executor itself streams to, and keeps it when truncated", async () => {
		const output = "x".repeat(35 * 1024);
		const executor = new RecordingExecutor(async () => ({ code: 0, stdout: output, stderr: "" }));
		const tool = createBashTool(executor);

		const result = await tool.execute("call", { command: "printf ..." });
		const details = result.details as { fullOutputPath?: string; truncation?: { truncated?: boolean } };

		expect(details.truncation?.truncated).toBe(true);
		expect(details.fullOutputPath).toMatch(/^\/tmp\/pipiclaw-bash-[0-9a-f]+\.log$/);
		expect(result.content[0]).toMatchObject({
			type: "text",
			text: expect.stringMatching(/Full output: .*use grep.*read with offset\/limit/),
		});
		// One exec call: the executor streams the spill file itself as output arrives -- no second
		// process and no separate write step for bash.ts to drive.
		expect(executor.calls).toHaveLength(1);
		expect(executor.calls[0].options?.spillTo).toBe(details.fullOutputPath);
		// Truncated: the spill file is the one artifact that actually matters here, so it is kept.
		expect(unlinkMock).not.toHaveBeenCalled();
	});

	// Fix plan §2.2: a timeout/abort must come back as a normal (non-throwing) tool result that
	// goes through the same spill+truncate path as any other output, with an actionable next step
	// -- not a rejection whose message the pi SDK would put verbatim into the model's context.
	it("returns a normal result with the partial output and a retry hint when the command times out", async () => {
		const executor = new RecordingExecutor(async () => {
			throw new CommandTerminatedError("timeout", "partial stdout", "partial stderr", 5);
		});
		const tool = createBashTool(executor);

		const result = await tool.execute("call", { command: "sleep 100" });
		const details = result.details as { timedOut?: boolean; exitCode?: number };

		expect(details.timedOut).toBe(true);
		expect(details.exitCode).toBeUndefined();
		expect(result.content[0]).toMatchObject({
			type: "text",
			text: expect.stringContaining("partial stdout"),
		});
		expect(result.content[0]).toMatchObject({
			type: "text",
			text: expect.stringContaining("timed out after 5 seconds"),
		});
		expect(result.content[0]).toMatchObject({
			type: "text",
			text: expect.stringContaining("split the command"),
		});

		// The same timeout path still spills when the partial output alone exceeds the limits.
		const largeOutput = Array.from({ length: BASH_MAX_OUTPUT_LINES + 15 }, (_, index) => `line ${index + 1}`).join(
			"\n",
		);
		const spillingExecutor = new RecordingExecutor(async () => {
			throw new CommandTerminatedError("timeout", largeOutput, "", 5);
		});
		const spilled = await createBashTool(spillingExecutor).execute("call", { command: "sleep 100" });
		const spilledDetails = spilled.details as { fullOutputPath?: string; timedOut?: boolean };

		expect(spilledDetails.timedOut).toBe(true);
		expect(spilledDetails.fullOutputPath).toMatch(/^\/tmp\/pipiclaw-bash-[0-9a-f]+\.log$/);
	});
});

describe("bash tool spill location and tail (batch 2.2 / 2.3, real executor)", () => {
	it("writes the full-output spill under <deskDir>/logs/ so the model can read it back", async () => {
		// Mutation check: revert getSpillFilePath to always use tmpdir() and fullOutputPath is /tmp/...
		const deskDir = tempDir();
		const tool = createBashTool(createExecutor(), { deskDir });

		// >50KB across many lines -> tail truncation, but well under the 10MB capture cap.
		const result = await tool.execute("call", {
			command: `awk 'BEGIN{for(i=1;i<=4000;i++) printf "row %d ${"y".repeat(40)}\\n", i}'`,
		});
		const details = result.details as { fullOutputPath?: string };

		expect(details.fullOutputPath).toBeDefined();
		expect(details.fullOutputPath?.startsWith(`${join(deskDir, "logs")}/`)).toBe(true);
		expect(existsSync(details.fullOutputPath as string)).toBe(true);
		expect(readFileSync(details.fullOutputPath as string, "utf-8")).toContain("row 4000");
	});

	it("shows the true tail of an over-capture command, not its middle", async () => {
		// The executor's in-memory capture stops at 10MB; the naive path would tail *that head* and
		// label it the end. Mutation check: drop the `captureTruncated` branch in buildOutputText
		// and the assertion for "row 900000" fails (you get numbers near the 10MB mark instead).
		const deskDir = tempDir();
		const tool = createBashTool(createExecutor(), { deskDir });

		const result = await tool.execute("call", {
			command: `awk 'BEGIN{for(i=1;i<=300000;i++) print "row " i " padding-padding-padding-padding-padding-padding"}'`,
		});
		const text = result.content[0].type === "text" ? result.content[0].text : "";

		expect(text).toContain("row 300000"); // the actual last line
		expect(text).toContain("capture was cut off");
		expect(text).not.toMatch(/Showing lines \d+-\d+ of \d+/); // no fabricated total line count
	}, 30000);

	it("B3: unifies concurrency slots across start and startAttached, and bounds foreground spill logs without deleting active/recoverable job logs", async () => {
		const deskDir = tempDir();
		const logsDir = join(deskDir, "logs");
		mkdirSync(logsDir, { recursive: true });
		const executor = createExecutor();
		const jobManager = new DeskJobManager({ desk: "b3", deskDir }, executor, {
			spillDir: logsDir,
			maxRunningJobs: 2,
		});
		try {
			const runningIds: string[] = [];
			const job = await jobManager.start("sleep 30", "bg-0", 60, {
				channelId: "dingtalk:dm:1",
				notify: false,
			});
			runningIds.push(job.id);
			expect(jobManager.runningCount()).toBe(1);

			// Two concurrent startAttached calls share the single remaining slot synchronously before await!
			const [a1, a2] = await Promise.all([
				jobManager.startAttached("sleep 30", "fg-1", { channelId: "dingtalk:dm:1" }),
				jobManager.startAttached("sleep 30", "fg-2", { channelId: "dingtalk:dm:1" }),
			]);
			const admitted = [a1, a2].filter((h) => h !== undefined);
			expect(admitted).toHaveLength(1);
			// While the 1 attached slot is held, another background start must be refused.
			await expect(
				jobManager.start("echo overflow", "bg-overflow", 60, { channelId: "dingtalk:dm:1", notify: false }),
			).rejects.toThrow(/Too many background jobs/);

			// Discarding the attached handle releases its slot once so a subsequent startAttached succeeds.
			await admitted[0]!.terminate(300);
			await admitted[0]!.discard(false);
			const a3 = await jobManager.startAttached("echo ok", "fg-3", { channelId: "dingtalk:dm:1" });
			expect(a3).toBeDefined();
			await a3!.exited;
			await a3!.discard(false);

			// Foreground spilled output via attached path renames to `pipiclaw-bash-*.log` (readable at returned path)
			// and is pruned by foreground retention WITHOUT touching active or recoverable `pipiclaw-job-*.log` files.
			const activeJobSpill = join(logsDir, `pipiclaw-job-${runningIds[0]}.log`);
			const recoverableJobSpill = join(logsDir, "pipiclaw-job-recoverable99.log");
			writeFileSync(recoverableJobSpill, "recoverable job output\n");

			// Seed 44 older foreground bash spill logs (mtime in the past).
			for (let i = 0; i < 44; i++) {
				const oldFile = join(logsDir, `pipiclaw-bash-old${String(i).padStart(2, "0")}.log`);
				writeFileSync(oldFile, `old ${i}\n`);
				const t = new Date(Date.now() - (50 - i) * 60_000);
				utimesSync(oldFile, t, t);
			}

			unlinkMock.mockClear();
			const tool = createBashTool(executor, { deskDir, jobManager, channelId: "dingtalk:dm:1" });
			// `test/bash.test.ts` mocks `fs/promises.unlink`; assert exact pruning targets:
			// only the 4 oldest `pipiclaw-bash-old00..03.log` files are unlinked, NEVER `pipiclaw-job-*`.
			await vi.waitFor(() => {
				const unlinked = unlinkMock.mock.calls.map((args) => String(args[0]));
				expect(unlinked.filter((p) => p.includes("pipiclaw-bash-old"))).toHaveLength(4);
			});
			const unlinkedPaths = unlinkMock.mock.calls.map((args) => String(args[0]));
			expect(unlinkedPaths.some((p) => p.includes("pipiclaw-job-"))).toBe(false);
			expect(unlinkedPaths.some((p) => p.endsWith("pipiclaw-bash-old00.log"))).toBe(true);
			expect(unlinkedPaths.some((p) => p.endsWith("pipiclaw-bash-old43.log"))).toBe(false);
			// Active and recoverable job logs MUST remain intact!
			expect(existsSync(activeJobSpill)).toBe(true);
			expect(existsSync(recoverableJobSpill)).toBe(true);

			// Run a large foreground command through the attached path -> kept spill file is `pipiclaw-bash-*` and readable.
			const large = await tool.execute("big-fg", {
				command: `awk 'BEGIN{for(i=1;i<=3000;i++) printf "fg-line %d ${"z".repeat(30)}\\n", i}'`,
			});
			const details = large.details as { fullOutputPath?: string };
			expect(details.fullOutputPath).toBeDefined();
			expect(details.fullOutputPath).toMatch(/pipiclaw-bash-[0-9a-f]+\.log$/);
			expect(existsSync(details.fullOutputPath!)).toBe(true);
			expect(readFileSync(details.fullOutputPath!, "utf-8")).toContain("fg-line 3000");

			await jobManager.cancel(runningIds);
		} finally {
			jobManager.stop();
		}
	}, 20_000);

	it("blocks dangerous commands before invoking the executor", async () => {
		const workspaceDir = tempDir();
		const executor = new RecordingExecutor();
		const tool = createBashTool(executor, {
			securityConfig: DEFAULT_SECURITY_CONFIG,
			securityContext: { agentWorkspaceDir: workspaceDir, homeDir: workspaceDir, cwd: workspaceDir },
		});
		await expect(tool.execute("call", { command: "rm -rf /" })).rejects.toThrow("Command blocked");
		await expect(tool.execute("call", { command: "echo ok > /dev/tcp/1.2.3.4/80" })).rejects.toThrow(
			"Command blocked",
		);
		expect(executor.calls).toEqual([]);
	});
});
