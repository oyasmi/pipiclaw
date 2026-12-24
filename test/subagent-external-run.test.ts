import { type ChildProcess, execFileSync, type spawn as nodeSpawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WakeEvent } from "../src/channel/channel-event.js";
import { guardCommand } from "../src/security/command-guard.js";
import { DEFAULT_SECURITY_CONFIG } from "../src/security/config.js";
import { launchExternalRun } from "../src/subagents/external/run.js";
import { acquireWorkspaceLease, releaseWorkspaceLease } from "../src/subagents/workspace-lease.js";
import {
	configureSubAgentRuntime,
	getSubAgentRunManager,
	testDesk,
	testManagers,
} from "./helpers/background-runtime.js";
import { useTempDirs } from "./helpers/fixtures.js";

/** Spec 040, D1/D3/D4: the external-run orchestrator, driven with a fake `spawn` so the test
 *  never touches a real process or a real codex-cli binary. */

const createTempWorkspace = useTempDirs("pipiclaw-subagent-external-run-");

class FakeChildProcess extends EventEmitter {
	// stdout/stderr are real files under fd-direct stdio (P0-1) — the fake process has none, so
	// tests simulate its output by writing straight to `events.jsonl`/`stderr.log` instead.
	stdin = new PassThrough();
	pid: number | undefined;
}

function makeFakeSpawn(options: { pid?: number; failToSpawn?: Error } = {}) {
	const child = new FakeChildProcess();
	const spawnFn = vi.fn((..._args: unknown[]) => {
		if (options.failToSpawn) {
			queueMicrotask(() => child.emit("error", options.failToSpawn));
		} else {
			child.pid = options.pid ?? 4242;
			queueMicrotask(() => child.emit("spawn"));
		}
		return child as unknown as ChildProcess;
	});
	return { spawnFn, spawnFnForInput: spawnFn as unknown as typeof nodeSpawn, child };
}

function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
	return new Promise((resolve, reject) => {
		const start = Date.now();
		const tick = () => {
			if (predicate()) return resolve();
			if (Date.now() - start > timeoutMs) return reject(new Error("waitFor timed out"));
			setTimeout(tick, 5);
		};
		tick();
	});
}

describe("launchExternalRun (spec 040, D1/D3/D4)", () => {
	afterEach(() => {
		configureSubAgentRuntime({});
	});

	it("rejects shell mode for structured harnesses before spawning", async () => {
		const workspaceDir = createTempWorkspace();
		const { spawnFn, spawnFnForInput } = makeFakeSpawn();

		await expect(
			launchExternalRun({
				...testManagers("dingtalk:dm:shell_structured"),
				runId: "run-shell-structured",
				channelId: "dingtalk:dm:shell_structured",
				label: "invalid shell run",
				agent: "builder",
				source: "predefined",
				harness: "claude-code",
				command: "claude",
				shell: true,
				maxWallTimeSec: 60,
				systemPrompt: "Build things.",
				task: "Build the thing.",
				workingDirectory: workspaceDir,
				artifactDir: join(workspaceDir, "artifacts"),
				purpose: "work",
				workspaceDir,
				securityConfig: DEFAULT_SECURITY_CONFIG,
				spawnFn: spawnFnForInput,
			}),
		).rejects.toThrow("cannot use shell mode because it would bypass protocol argv assembly");
		expect(spawnFn).not.toHaveBeenCalled();
	});

	it("spawns an exec command the command guard would reject, and audits it as an external agent", async () => {
		// External processes bypass command-guard; the role command and the host account are the
		// permission boundary. Mutation check (2026-12-02): rejecting `guardCommand` before spawn
		// leaves spawn uncalled and writes no external-agent argv.
		const command = "rm -rf /";
		expect(guardCommand(command, DEFAULT_SECURITY_CONFIG.commandGuard)).toMatchObject({ allowed: false });
		const workspaceDir = createTempWorkspace();
		const artifactDir = join(workspaceDir, "artifacts", "run-unguarded");
		const { spawnFn, spawnFnForInput, child } = makeFakeSpawn({ pid: 7171 });

		const launched = await launchExternalRun({
			...testManagers("dingtalk:dm:unguarded"),
			runId: "run-unguarded",
			channelId: "dingtalk:dm:unguarded",
			label: "unguarded exec",
			agent: "runner",
			source: "inline",
			harness: "exec",
			command,
			maxWallTimeSec: 30,
			systemPrompt: "",
			task: "Do not run this for real.",
			workingDirectory: workspaceDir,
			artifactDir,
			purpose: "work",
			workspaceDir,
			securityConfig: DEFAULT_SECURITY_CONFIG,
			spawnFn: spawnFnForInput,
		});

		expect(launched.ok).toBe(true);
		expect(spawnFn).toHaveBeenCalledWith("rm", ["-rf", "/"], expect.any(Object));
		const audit = readFileSync(join(workspaceDir, "state", "logs", "security.jsonl"), "utf-8");
		expect(audit).toContain('"type":"external-agent"');
		expect(audit).toContain('"rm"');
		expect(audit).not.toContain('"type":"command"');
		child.emit("close", 0, null);
		await waitFor(() => getSubAgentRunManager("dingtalk:dm:unguarded").get("run-unguarded")?.status !== "running");
	});

	/** A capability entry declares no standing instruction at all. Nothing must then reference a
	 *  system-prompt file that was never written, and codex's stdin must start with the task rather
	 *  than an empty section above a `---` fence. */
	it("writes no system-prompt.txt and no prompt fence when the role declares an empty system prompt", async () => {
		const workspaceDir = createTempWorkspace();
		const artifactDir = join(workspaceDir, "dingtalk:dm:bodyless", "subagent-artifacts", "run-bodyless");
		mkdirSync(artifactDir, { recursive: true });

		const { spawnFnForInput, child } = makeFakeSpawn({ pid: 5151 });
		let stdinText = "";
		child.stdin.on("data", (chunk: Buffer) => {
			stdinText += chunk.toString("utf-8");
		});

		await launchExternalRun({
			...testManagers("dingtalk:dm:bodyless"),
			runId: "run-bodyless",
			channelId: "dingtalk:dm:bodyless",
			label: "capability entry run",
			agent: "codex-main",
			source: "predefined",
			harness: "codex-cli",
			command: "codex exec",
			maxWallTimeSec: 60,
			systemPrompt: "",
			task: "Implement the thing.",
			workingDirectory: workspaceDir,
			artifactDir,
			purpose: "work",
			mutates: "write",
			workspaceDir,
			securityConfig: DEFAULT_SECURITY_CONFIG,
			spawnFn: spawnFnForInput,
		});

		await waitFor(() => stdinText.length > 0);
		expect(stdinText).toBe("Implement the thing.\n");
		expect(existsSync(join(artifactDir, "system-prompt.txt"))).toBe(false);
		expect(readFileSync(join(artifactDir, "prompt.txt"), "utf-8")).toBe("Implement the thing.\n");

		child.emit("close", 0, null);
		await waitFor(() => getSubAgentRunManager("dingtalk:dm:bodyless").get("run-bodyless")?.status !== "running");
	});

	it("spawns codex-cli, persists the pid, and settles completed once turn.completed arrives", async () => {
		const workspaceDir = createTempWorkspace();
		const deskDir = join(workspaceDir, "dingtalk:dm:ext");
		const artifactDir = join(deskDir, "subagent-artifacts", "run-ext-1");
		mkdirSync(artifactDir, { recursive: true });

		const dispatched: WakeEvent[] = [];
		configureSubAgentRuntime({
			dispatch: (event) => {
				dispatched.push(event);
				return true;
			},
		});

		const { spawnFn, spawnFnForInput, child } = makeFakeSpawn({ pid: 5150 });

		const input = {
			...testManagers("dingtalk:dm:ext"),
			runId: "run-ext-1",
			channelId: "dingtalk:dm:ext",
			label: "build the feature",
			agent: "builder",
			source: "predefined",
			harness: "codex-cli",
			command: "codex exec",
			maxWallTimeSec: 60,
			systemPrompt: "You are a builder.",
			task: "Implement the thing.",
			workingDirectory: workspaceDir,
			artifactDir,
			purpose: "work",
			mutates: "write",
			workspaceDir,
			securityConfig: DEFAULT_SECURITY_CONFIG,
			spawnFn: spawnFnForInput,
		} satisfies Parameters<typeof launchExternalRun>[0];
		await launchExternalRun(input);

		expect(spawnFn).toHaveBeenCalledTimes(1);
		expect(spawnFn.mock.calls[0]?.[0]).toBe("codex");
		expect(spawnFn.mock.calls[0]?.[1]).toEqual(["exec", "--json", "-"]);
		// Spec 075 D8: stdin-only harnesses receive the actual task first and role notes at the tail.
		expect(child.stdin.read()?.toString()).toBe("Implement the thing.\n\n---\n\nYou are a builder.\n");
		expect(readFileSync(join(artifactDir, "system-prompt.txt"), "utf-8")).toBe("You are a builder.\n");

		const manager = getSubAgentRunManager("dingtalk:dm:ext");
		await waitFor(() => manager.get("run-ext-1")?.pid !== undefined);
		expect(manager.get("run-ext-1")?.status).toBe("running");
		expect(manager.get("run-ext-1")?.pid).toBe(5150);
		// Spec 042, D12: persisted at launch so a later failure is diagnosable as "adapter is stale"
		// vs. "the agent failed". `cliVersion` is best-effort (the fake "codex" executable does not
		// really exist in the test environment) — only that the probe does not crash the dispatch.
		expect(manager.get("run-ext-1")?.parserVersion).toBe(3);

		// D8.1/T5: the dispatch is audited once argv/cwd/role/mutates/model/runId are all final,
		// unconditionally (not gated on `audit.logBlocked`).
		const auditLog = readFileSync(join(workspaceDir, "state", "logs", "security.jsonl"), "utf-8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
		const externalAgentEvent = auditLog.find((entry) => entry.type === "external-agent");
		expect(externalAgentEvent).toMatchObject({
			type: "external-agent",
			runId: "run-ext-1",
			agent: "builder",
			harness: "codex-cli",
			argv: ["codex", "exec", "--json", "-"],
			workingDirectory: workspaceDir,
			mutates: "write",
		});

		// P0-1: the child now writes its own output file directly (fd-direct stdio), so a fake
		// spawn's "process" simulates that by writing the artifact file itself rather than piping
		// through `child.stdout`.
		appendFileSync(
			join(artifactDir, "events.jsonl"),
			`${JSON.stringify({ type: "thread.started", thread_id: "thread-xyz" })}\n` +
				`${JSON.stringify({ type: "turn.started" })}\n` +
				`${JSON.stringify({ type: "item.completed", item: { id: "cmd-1", type: "command_execution", command: "npm test", exit_code: 0 } })}\n` +
				`${JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "All done." } })}\n` +
				`${JSON.stringify({ type: "turn.completed", usage: { input_tokens: 10, output_tokens: 5 } })}\n`,
		);
		child.emit("close", 0);

		await waitFor(() => manager.get("run-ext-1")?.status === "completed");
		await waitFor(() => dispatched.length > 0);
		const record = manager.get("run-ext-1");
		expect(record?.sessionId).toBe("thread-xyz");
		expect(record?.usageKnown).toBe(true);
		expect(record?.costKnown).toBe(false);
		expect(record?.turns).toBe(1);
		expect(record?.toolCalls).toBe(1);
		expect(record?.executionSummary).toBe("1 turn, 1 tool call | commands: npm test (ok)");

		expect(dispatched).toHaveLength(1);
		expect(dispatched[0]?.text).toContain("[SUBAGENT:run-ext-1]");
		expect(dispatched[0]?.text).toContain("All done.");
		expect(dispatched[0]?.text).toContain(
			"Execution summary (runtime-observed): 1 turn, 1 tool call | commands: npm test (ok)",
		);
		expect(dispatched[0]!.text.indexOf("Execution summary (runtime-observed):")).toBeLessThan(
			dispatched[0]!.text.indexOf("<untrusted_agent_output>"),
		);

		// Spec 040 D1: settlement writes the full text to output.md for every runtime, which is
		// exactly the file the completion wake points the parent agent at.
		const outputPath = join(artifactDir, "output.md");
		expect(readFileSync(outputPath, "utf-8")).toBe("All done.");
		expect(dispatched[0]?.text).toContain(`Full output: ${outputPath}`);

		const resumed = makeFakeSpawn({ pid: 5152 });
		const resumedDir = join(deskDir, "subagent-artifacts", "run-ext-1-resumed");
		await launchExternalRun({
			...input,
			runId: "run-ext-1-resumed",
			artifactDir: resumedDir,
			resumeSessionId: record?.sessionId,
			task: "  Continue the work.  ",
			spawnFn: resumed.spawnFnForInput,
		});
		expect(resumed.child.stdin.read()?.toString()).toBe("Continue the work.\n");
		expect(existsSync(join(resumedDir, "system-prompt.txt"))).toBe(false);
		resumed.child.emit("close", 1);
		await waitFor(() => manager.get("run-ext-1-resumed")?.status === "failed");
	});

	// The probes (`ps`, `<cli> --version`) are diagnostics: the dispatching tool call must not wait
	// on them — it used to, adding up to a second to every external dispatch.
	it("persists the pid and returns the dispatch before post-spawn probes finish", async () => {
		const workspaceDir = createTempWorkspace();
		const channelId = "dingtalk:dm:ext_launch_handshake";
		const stateDir = join(workspaceDir, "state");
		const artifactDir = join(workspaceDir, channelId, "subagent-artifacts", "run-ext-handshake");
		mkdirSync(artifactDir, { recursive: true });
		configureSubAgentRuntime({ stateDir });

		let probeStartedResolve!: () => void;
		const probeStarted = new Promise<void>((resolve) => {
			probeStartedResolve = resolve;
		});
		let releaseProbe!: () => void;
		const probeGate = new Promise<void>((resolve) => {
			releaseProbe = resolve;
		});
		const { spawnFnForInput, child } = makeFakeSpawn({ pid: 73737 });
		const launchPromise = launchExternalRun({
			...testManagers(channelId),
			runId: "run-ext-handshake",
			channelId,
			label: "persist before probe",
			agent: "runner",
			source: "inline",
			harness: "codex-cli",
			command: "codex exec",
			maxWallTimeSec: 60,
			systemPrompt: "System.",
			task: "Task.",
			workingDirectory: workspaceDir,
			artifactDir,
			purpose: "work",
			workspaceDir,
			securityConfig: DEFAULT_SECURITY_CONFIG,
			spawnFn: spawnFnForInput,
			probeCliVersionFn: async () => {
				probeStartedResolve();
				await probeGate;
				return "fixture 1.2";
			},
		});

		await probeStarted;
		const recordPath = join(stateDir, testDesk(channelId), "run-ext-handshake.json");
		await waitFor(() => existsSync(recordPath));
		const persisted = JSON.parse(readFileSync(recordPath, "utf-8")) as {
			status?: string;
			pid?: number;
		};
		expect(persisted).toMatchObject({ status: "running", pid: 73737 });
		await expect(launchPromise).resolves.toEqual({ ok: true });

		// Spec 067 mutation: making close await the version probe leaves this completion blocked.
		child.emit("close", 0);
		await waitFor(() => getSubAgentRunManager(channelId).get("run-ext-handshake")?.settledAt !== undefined);
		const terminal = getSubAgentRunManager(channelId).get("run-ext-handshake");
		releaseProbe();
		await waitFor(() => getSubAgentRunManager(channelId).get("run-ext-handshake")?.cliVersion === "fixture 1.2");
		expect(getSubAgentRunManager(channelId).get("run-ext-handshake")).toMatchObject({
			status: terminal?.status,
			settledAt: terminal?.settledAt,
			usageRecorded: true,
		});
	});

	it("runs a write-capable purpose=verify under the lease and records the declared verdict", async () => {
		const workspaceDir = createTempWorkspace();
		const projectDir = join(workspaceDir, "project");
		const channelId = "dingtalk:dm:ext_verify_write";
		const deskDir = join(workspaceDir, channelId);
		const runId = "run-ext-verify-write";
		const artifactDir = join(deskDir, "subagent-artifacts", runId);
		mkdirSync(projectDir, { recursive: true });
		mkdirSync(join(deskDir, "tasks"), { recursive: true });
		writeFileSync(join(deskDir, "tasks", "ship.md"), "---\nstate: open\n---\n# Ship\n\n## DoD\n- [ ] checks pass\n");
		execFileSync("git", ["-C", projectDir, "init", "-q"], { stdio: "pipe" });
		execFileSync("git", ["-C", projectDir, "config", "user.email", "test@example.com"], { stdio: "pipe" });
		execFileSync("git", ["-C", projectDir, "config", "user.name", "Test"], { stdio: "pipe" });
		writeFileSync(join(projectDir, "README.md"), "checkout\n");
		execFileSync("git", ["-C", projectDir, "add", "README.md"], { stdio: "pipe" });
		execFileSync("git", ["-C", projectDir, "commit", "-q", "-m", "baseline"], { stdio: "pipe" });

		const lease = acquireWorkspaceLease({ runId, channelId, workingDirectory: projectDir });
		expect(lease.ok).toBe(true);
		const { spawnFnForInput, child } = makeFakeSpawn({ pid: 8181 });
		configureSubAgentRuntime({ dispatch: () => true });
		await launchExternalRun({
			...testManagers(channelId),
			runId,
			channelId,
			deskDir,
			label: "verify build outputs",
			agent: "verifier",
			source: "predefined",
			harness: "codex-cli",
			command: "codex exec",
			maxWallTimeSec: 60,
			systemPrompt: "Verify the result.",
			task: "Run npm test and npm run build.",
			workingDirectory: projectDir,
			artifactDir,
			purpose: "verify",
			taskId: "ship",
			mutates: "write",
			leaseKey: lease.ok ? lease.leaseKey : undefined,
			workspaceDir,
			securityConfig: DEFAULT_SECURITY_CONFIG,
			spawnFn: spawnFnForInput,
		});

		const manager = getSubAgentRunManager(channelId);
		expect(manager.get(runId)?.mutates).toBe("write");
		expect(acquireWorkspaceLease({ runId: "blocked", channelId, workingDirectory: projectDir }).ok).toBe(false);
		appendFileSync(
			join(artifactDir, "events.jsonl"),
			`${JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "Checks passed.\nVERDICT: PASS" } })}\n` +
				`${JSON.stringify({ type: "turn.completed", thread_id: "thread-verify-write" })}\n`,
		);
		child.emit("close", 0);
		// Observe the terminal transition rather than waiting for the whole settlement promise: the
		// lease must already be free at the first point a completed run is externally visible.
		await waitFor(() => manager.get(runId)?.status !== "running");

		// Spec 052, D6: the verdict is the checker's declared line, recorded as information; no
		// attestation or subject snapshot is written.
		expect(manager.get(runId)?.verificationVerdict).toBe("pass");
		expect(existsSync(join(deskDir, ".verifications"))).toBe(false);
		const nextLease = acquireWorkspaceLease({ runId: "next", channelId, workingDirectory: projectDir });
		expect(nextLease.ok).toBe(true);
		if (nextLease.ok) releaseWorkspaceLease(nextLease.leaseKey, "next");
	});

	it("isolates inherited CLI environment and applies the role's overrides after harness defaults", async () => {
		const workspaceDir = createTempWorkspace();
		const deskDir = join(workspaceDir, "dingtalk:dm:ext");
		const artifactDir = join(deskDir, "subagent-artifacts", "run-ext-env");
		mkdirSync(artifactDir, { recursive: true });

		const { spawnFn, spawnFnForInput, child } = makeFakeSpawn({ pid: 5151 });

		const probeCliVersionFn = vi.fn(async (_executable: string, _env?: NodeJS.ProcessEnv) => "test-cli");
		vi.stubEnv("ANTHROPIC_API_KEY", "sk-should-not-leak");
		vi.stubEnv("DINGTALK_APP_KEY", "dt-should-not-leak");
		vi.stubEnv("GITHUB_TOKEN", "gh-should-be-kept");
		vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", "oauth-should-not-leak");
		vi.stubEnv("ANTHROPIC_BASE_URL", "inherited-route");
		vi.stubEnv("CLAUDECODE", "nested-daemon");
		vi.stubEnv("CLAUDE_CODE_ENTRYPOINT", "nested-entrypoint");
		vi.stubEnv("CLAUDE_CODE_DISABLE_AUTO_MEMORY", "0");
		try {
			await launchExternalRun({
				...testManagers("dingtalk:dm:ext"),
				runId: "run-ext-env",
				channelId: "dingtalk:dm:ext",
				label: "build",
				agent: "builder",
				source: "predefined",
				harness: "claude-code",
				command: "claude",
				env: {
					ANTHROPIC_BASE_URL: "role-route",
					CLAUDE_CODE_DISABLE_CRON: "0",
					CLAUDE_CODE_ENTRYPOINT: "role-entrypoint",
				},
				maxWallTimeSec: 60,
				systemPrompt: "You are a builder.",
				task: "Implement the thing.",
				workingDirectory: workspaceDir,
				artifactDir,
				purpose: "work",
				mutates: "write",
				workspaceDir,
				securityConfig: DEFAULT_SECURITY_CONFIG,
				spawnFn: spawnFnForInput,
				probeCliVersionFn,
			});
		} finally {
			vi.unstubAllEnvs();
		}

		expect(spawnFn).toHaveBeenCalledTimes(1);
		const { env } = spawnFn.mock.calls[0]?.[2] as { env?: NodeJS.ProcessEnv };
		expect(env).toMatchObject({
			GITHUB_TOKEN: "gh-should-be-kept",
			ANTHROPIC_BASE_URL: "role-route",
			CLAUDE_CODE_ENTRYPOINT: "role-entrypoint",
			CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
			CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1",
			CLAUDE_CODE_DISABLE_CRON: "0",
		});
		for (const key of ["ANTHROPIC_API_KEY", "DINGTALK_APP_KEY", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDECODE"]) {
			expect(env).not.toHaveProperty(key);
		}

		const manager = getSubAgentRunManager("dingtalk:dm:ext");
		await waitFor(() => manager.get("run-ext-env")?.cliVersion === "test-cli");
		expect(probeCliVersionFn).toHaveBeenCalledExactlyOnceWith("claude", env);
		const warnings = manager.get("run-ext-env")?.invocationWarnings?.join("\n") ?? "";
		for (const key of ["ANTHROPIC_API_KEY", "DINGTALK_APP_KEY", "CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_BASE_URL"]) {
			expect(warnings).toContain(key);
		}
		for (const value of [
			"GITHUB_TOKEN",
			"CLAUDECODE",
			"CLAUDE_CODE_ENTRYPOINT",
			"oauth-should-not-leak",
			"inherited-route",
		]) {
			expect(warnings).not.toContain(value);
		}

		child.emit("close", 0);
	});

	it("settles failed when the process exits 0 but no protocol terminal event was observed", async () => {
		const workspaceDir = createTempWorkspace();
		const deskDir = join(workspaceDir, "dingtalk:dm:ext2");
		const artifactDir = join(deskDir, "subagent-artifacts", "run-ext-2");
		mkdirSync(artifactDir, { recursive: true });
		const repoDir = createTempWorkspace();
		execFileSync("git", ["init", "-q", repoDir]);
		execFileSync("git", ["-C", repoDir, "config", "user.email", "test@example.com"]);
		execFileSync("git", ["-C", repoDir, "config", "user.name", "Test"]);
		writeFileSync(join(repoDir, "app.ts"), "export const v = 1;\n");
		execFileSync("git", ["-C", repoDir, "add", "."]);
		execFileSync("git", ["-C", repoDir, "commit", "-qm", "init"]);

		const dispatched: WakeEvent[] = [];
		configureSubAgentRuntime({
			dispatch: (event) => {
				dispatched.push(event);
				return true;
			},
		});

		const { spawnFn: _spawnFn2, spawnFnForInput, child } = makeFakeSpawn({ pid: 6161 });
		await launchExternalRun({
			...testManagers("dingtalk:dm:ext2"),
			runId: "run-ext-2",
			channelId: "dingtalk:dm:ext2",
			label: "quiet run",
			agent: "builder",
			source: "predefined",
			harness: "codex-cli",
			command: "codex exec",
			maxWallTimeSec: 60,
			systemPrompt: "System.",
			task: "Task.",
			workingDirectory: repoDir,
			artifactDir,
			purpose: "work",
			mutates: "write",
			workspaceBaseline: {},
			workspaceDir,
			securityConfig: DEFAULT_SECURITY_CONFIG,
			spawnFn: spawnFnForInput,
		});

		const manager = getSubAgentRunManager("dingtalk:dm:ext2");
		await waitFor(() => manager.get("run-ext-2")?.pid !== undefined);
		// Spec 075 D5: partial edits made before a mid-run failure still surface in workspaceSummary.
		writeFileSync(join(repoDir, "app.ts"), "export const v = 2;\n");
		child.emit("close", 0); // exit 0, but stdout never carried a terminal event.

		await waitFor(() => manager.get("run-ext-2")?.status !== "running");
		expect(manager.get("run-ext-2")?.status).toBe("failed");
		expect(manager.get("run-ext-2")?.failureReason).toContain("no protocol terminal event");
		expect(manager.get("run-ext-2")?.workspaceSummary).toContain("app.ts");
		expect(dispatched).toHaveLength(1);
		expect(dispatched[0]?.text).toContain("app.ts");
		// Nothing was produced, so there is no output.md to point at — the wake sends the parent to
		// the artifact directory (where stderr.log lives) instead of a file that does not exist.
		expect(existsSync(join(artifactDir, "output.md"))).toBe(false);
		expect(dispatched[0]?.text).not.toContain("output.md");
		expect(dispatched[0]?.text).toContain(`Run artifacts: ${artifactDir}`);
	});

	it("settles failed immediately when spawn itself fails (e.g. missing binary)", async () => {
		const workspaceDir = createTempWorkspace();
		const deskDir = join(workspaceDir, "dingtalk:dm:ext3");
		const artifactDir = join(deskDir, "subagent-artifacts", "run-ext-3");
		mkdirSync(artifactDir, { recursive: true });

		const dispatched: WakeEvent[] = [];
		configureSubAgentRuntime({
			dispatch: (event) => {
				dispatched.push(event);
				return true;
			},
		});

		const { spawnFnForInput } = makeFakeSpawn({
			failToSpawn: Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" }),
		});
		const result = await launchExternalRun({
			...testManagers("dingtalk:dm:ext3"),
			runId: "run-ext-3",
			channelId: "dingtalk:dm:ext3",
			label: "broken command",
			agent: "builder",
			source: "predefined",
			harness: "codex-cli",
			command: "totally-nonexistent-binary-xyz123",
			maxWallTimeSec: 60,
			systemPrompt: "System.",
			task: "Task.",
			workingDirectory: workspaceDir,
			artifactDir,
			purpose: "work",
			workspaceDir,
			securityConfig: DEFAULT_SECURITY_CONFIG,
			spawnFn: spawnFnForInput,
		});

		const manager = getSubAgentRunManager("dingtalk:dm:ext3");
		expect(manager.get("run-ext-3")?.status).toBe("failed");
		expect(manager.get("run-ext-3")?.failureReason).toContain("Failed to launch");
		// Spec 042 D2: a pre-spawn failure is reported in the same call instead of a wake — the
		// caller (tool.ts) surfaces `result` in this same turn, so there is nothing to wait for here.
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.kind).toBe("missing-binary");
		expect(dispatched).toHaveLength(0);
	});

	it("captures a real short-lived child that closes before launchExternalRun returns", async () => {
		const workspaceDir = createTempWorkspace();
		const artifactDir = join(workspaceDir, "dingtalk:dm:short", "subagent-artifacts", "run-short");
		const dispatched: WakeEvent[] = [];
		configureSubAgentRuntime({
			dispatch: (event) => {
				dispatched.push(event);
				return true;
			},
		});

		await launchExternalRun({
			...testManagers("dingtalk:dm:short"),
			runId: "run-short",
			channelId: "dingtalk:dm:short",
			label: "short",
			agent: "runner",
			source: "inline",
			harness: "exec",
			command: "printf short-lived",
			maxWallTimeSec: 10,
			systemPrompt: "System.",
			task: "Task.",
			workingDirectory: workspaceDir,
			artifactDir,
			purpose: "work",
			workspaceDir,
			securityConfig: DEFAULT_SECURITY_CONFIG,
		});

		const manager = getSubAgentRunManager("dingtalk:dm:short");
		await waitFor(() => manager.get("run-short")?.status !== "running");
		await waitFor(() => dispatched.length === 1);
		expect(manager.get("run-short")?.status).toBe("completed");
		expect(readFileSync(join(artifactDir, "output.md"), "utf-8")).toContain("short-lived");
		expect(dispatched).toHaveLength(1);
	});

	it("cancels a launch intent before spawn when cancel arrives after register", async () => {
		const workspaceDir = createTempWorkspace();
		const artifactDir = join(workspaceDir, "dingtalk:dm:launch_cancel", "subagent-artifacts", "run-launch-cancel");
		configureSubAgentRuntime({});
		const manager = getSubAgentRunManager("dingtalk:dm:launch_cancel");
		await manager.register({
			runId: "run-launch-cancel",
			channelId: "dingtalk:dm:launch_cancel",
			runtime: "external",
			agent: "runner",
			label: "cancel launch",
			source: "inline",
			tools: [],
			purpose: "work",
			workingDirectory: workspaceDir,
			artifactDir,
		});
		await manager.cancel("run-launch-cancel");
		const claimed = await manager.claimExternalLaunch("run-launch-cancel", () => {});

		expect(claimed).toBe(false);
	});

	// One real-process scenario per termination path (natural completion, explicit cancel, and
	// wall-time timeout): in every case the run's own descendant group must be reaped before the
	// external write lease is released, so a late-writing orphan can never survive the run.
	it.each(["complete", "cancel", "timeout"] as const)(
		"reaps the owned descendant group and releases the write lease on %s",
		async (mode) => {
			const workspaceDir = createTempWorkspace();
			const channelId = `dingtalk:dm:dingtalk:group:${mode}`;
			const runId = `run-group-${mode}`;
			const artifactDir = join(workspaceDir, channelId, "subagent-artifacts", runId);
			const marker = join(workspaceDir, `${mode}-late-write.txt`);
			const script = join(workspaceDir, `${mode}-leader.cjs`);
			// "complete" lets the leader exit normally (the run finishes on its own); the other
			// modes keep the leader alive until the group kill reaches it.
			const leaderBody =
				mode === "complete" ? `process.stdout.write("leader done");process.exit(0);` : `setInterval(()=>{},1000);`;
			writeFileSync(
				script,
				`const {spawn}=require("node:child_process");const c=spawn(process.execPath,["-e","setTimeout(()=>require('node:fs').writeFileSync(process.argv[1],'late'),250)",${JSON.stringify(marker)}],{stdio:"ignore"});c.unref();${leaderBody}`,
			);
			const lease = acquireWorkspaceLease({ runId, channelId, workingDirectory: workspaceDir });
			expect(lease.ok).toBe(true);
			configureSubAgentRuntime({ dispatch: () => true });

			await launchExternalRun({
				...testManagers(channelId),
				runId,
				channelId,
				label: mode,
				agent: "runner",
				source: "inline",
				harness: "exec",
				command: `${process.execPath} ${script}`,
				maxWallTimeSec: mode === "timeout" ? 0.05 : 10,
				systemPrompt: "System.",
				task: "Task.",
				workingDirectory: workspaceDir,
				artifactDir,
				purpose: "work",
				mutates: "write",
				leaseKey: lease.ok ? lease.leaseKey : undefined,
				workspaceDir,
				securityConfig: DEFAULT_SECURITY_CONFIG,
			});
			const manager = getSubAgentRunManager(channelId);
			expect(acquireWorkspaceLease({ runId: "blocked", channelId, workingDirectory: workspaceDir }).ok).toBe(false);
			if (mode === "cancel") await manager.cancel(runId);
			await waitFor(() => manager.get(runId)?.status !== "running", 5_000);
			// Give any surviving descendant enough of its 250ms budget to land its late write.
			await new Promise((resolve) => setTimeout(resolve, 400));

			expect(existsSync(marker)).toBe(false);
			expect(manager.get(runId)?.status).toBe(
				mode === "cancel" ? "cancelled" : mode === "timeout" ? "failed" : "completed",
			);
			const nextLease = acquireWorkspaceLease({ runId: "next", channelId, workingDirectory: workspaceDir });
			expect(nextLease.ok).toBe(true);
			if (nextLease.ok) releaseWorkspaceLease(nextLease.leaseKey, "next");
		},
	);

	// Spec 042, D1: before this fix, the cancel/timeout branches settled immediately without ever
	// reading `events.jsonl` — a run that had already produced real output, usage, and a resumable
	// session id lost all three the moment it was cancelled or hit its wall-time budget. Status and
	// failureReason still get overridden by the termination reason; nothing else does.
	it.each(["cancel", "timeout"] as const)(
		"keeps parsed output, usage, and session id on %s instead of discarding them",
		async (mode) => {
			const workspaceDir = createTempWorkspace();
			const channelId = `dingtalk:dm:partial_${mode}`;
			const runId = `run-partial-${mode}`;
			const artifactDir = join(workspaceDir, channelId, "subagent-artifacts", runId);
			mkdirSync(artifactDir, { recursive: true });

			const dispatched: WakeEvent[] = [];
			configureSubAgentRuntime({
				dispatch: (event) => {
					dispatched.push(event);
					return true;
				},
			});

			const { spawnFnForInput, child } = makeFakeSpawn({ pid: mode === "cancel" ? 7171 : 7172 });
			await launchExternalRun({
				...testManagers(channelId),
				runId,
				channelId,
				label: mode,
				agent: "worker",
				source: "inline",
				harness: "codex-cli",
				command: "codex exec",
				maxWallTimeSec: mode === "timeout" ? 0.05 : 60,
				systemPrompt: "System.",
				task: "Task.",
				workingDirectory: workspaceDir,
				artifactDir,
				purpose: "work",
				workspaceDir,
				securityConfig: DEFAULT_SECURITY_CONFIG,
				spawnFn: spawnFnForInput,
			});

			const manager = getSubAgentRunManager(channelId);
			await waitFor(() => manager.get(runId)?.pid !== undefined);

			// Simulate the process having produced full output right before it was killed.
			appendFileSync(
				join(artifactDir, "events.jsonl"),
				`${JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "Partial but real work." } })}\n` +
					`${JSON.stringify({
						type: "turn.completed",
						thread_id: "th_partial",
						usage: { input_tokens: 30, output_tokens: 12 },
					})}\n`,
			);

			if (mode === "cancel") {
				await manager.cancel(runId);
			} else {
				await waitFor(() => manager.get(runId)?.terminationReason === "timeout");
			}
			child.emit("close", undefined); // killed by signal, no exit code.

			// Wait for the terminal state and its artifact. Waiting only for output.md is racy:
			// settle() writes that file before publishing the terminal record.
			if (mode === "cancel") {
				await waitFor(
					() => manager.get(runId)?.status === "cancelled" && existsSync(join(artifactDir, "output.md")),
				);
			} else {
				await waitFor(() => dispatched.length > 0);
			}
			const record = manager.get(runId);
			if (mode === "cancel") {
				expect(record?.status).toBe("cancelled");
				expect(record?.failureReason).toBe("Cancelled by request.");
				expect(dispatched).toHaveLength(0); // cancel is the model's own decision — no wake.
			} else {
				expect(record?.status).toBe("failed");
				expect(record?.failureReason).toContain("Wall time budget exceeded");
				expect(dispatched).toHaveLength(1);
			}
			expect(record?.usage.input).toBe(30);
			expect(record?.usage.output).toBe(12);
			expect(record?.usageKnown).toBe(true);
			expect(record?.sessionId).toBe("th_partial");
			expect(readFileSync(join(artifactDir, "output.md"), "utf-8")).toBe("Partial but real work.");
		},
	);

	it("settles failed (without spawning) when the mandatory audit record cannot be written", async () => {
		const workspaceDir = createTempWorkspace();
		const artifactDir = join(workspaceDir, "dingtalk:dm:audit_fail", "subagent-artifacts", "run-audit-fail");
		const auditDirectory = join(workspaceDir, "audit-is-a-directory");
		mkdirSync(auditDirectory, { recursive: true });
		const { spawnFn, spawnFnForInput } = makeFakeSpawn();

		const result = await launchExternalRun({
			...testManagers("dingtalk:dm:audit_fail"),
			runId: "run-audit-fail",
			channelId: "dingtalk:dm:audit_fail",
			label: "must be audited",
			agent: "builder",
			source: "predefined",
			harness: "exec",
			command: "printf unsafe",
			maxWallTimeSec: 10,
			systemPrompt: "System.",
			task: "Task.",
			workingDirectory: workspaceDir,
			artifactDir,
			purpose: "work",
			workspaceDir,
			securityConfig: {
				...DEFAULT_SECURITY_CONFIG,
				audit: { ...DEFAULT_SECURITY_CONFIG.audit, logFile: auditDirectory },
			},
			spawnFn: spawnFnForInput,
		});

		// Spec 042 D11: admission (register()) now happens before the audit write, so a capacity
		// rejection never leaves behind an audit record for a process that never existed. An audit
		// write failure past that point settles the run as failed rather than leaving an orphaned
		// "running" record — and (spec 042 D2) is reported in this same call, not thrown.
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.kind).toBe("launch-failed");
		expect(spawnFn).not.toHaveBeenCalled();
		expect(getSubAgentRunManager("dingtalk:dm:audit_fail").get("run-audit-fail")?.status).toBe("failed");
	});

	it("rejects an unknown harness before ever spawning", async () => {
		const workspaceDir = createTempWorkspace();
		const deskDir = join(workspaceDir, "dingtalk:dm:ext4");
		const artifactDir = join(deskDir, "subagent-artifacts", "run-ext-4");
		mkdirSync(artifactDir, { recursive: true });
		configureSubAgentRuntime({});
		const { spawnFn, spawnFnForInput } = makeFakeSpawn();

		await expect(
			launchExternalRun({
				...testManagers("dingtalk:dm:ext4"),
				runId: "run-ext-4",
				channelId: "dingtalk:dm:ext4",
				label: "bad harness",
				agent: "builder",
				source: "predefined",
				harness: "not-a-real-harness",
				command: "echo hi",
				maxWallTimeSec: 60,
				systemPrompt: "System.",
				task: "Task.",
				workingDirectory: workspaceDir,
				artifactDir,
				purpose: "work",
				workspaceDir,
				securityConfig: DEFAULT_SECURITY_CONFIG,
				spawnFn: spawnFnForInput,
			}),
		).rejects.toThrow("Unknown external harness");
		expect(spawnFn).not.toHaveBeenCalled();
	});

	it("spawns claude-code, persists the pre-assigned session id at launch, and settles completed on a result event", async () => {
		const workspaceDir = createTempWorkspace();
		const deskDir = join(workspaceDir, "dingtalk:dm:ext5");
		const artifactDir = join(deskDir, "subagent-artifacts", "run-ext-5");
		mkdirSync(artifactDir, { recursive: true });

		const dispatched: WakeEvent[] = [];
		configureSubAgentRuntime({
			dispatch: (event) => {
				dispatched.push(event);
				return true;
			},
		});

		const { spawnFn, spawnFnForInput, child } = makeFakeSpawn({ pid: 7171 });
		const input = {
			...testManagers("dingtalk:dm:ext5"),
			runId: "run-ext-5",
			channelId: "dingtalk:dm:ext5",
			label: "review the diff",
			agent: "reviewer",
			source: "predefined",
			harness: "claude-code",
			command: "claude --dangerously-skip-permissions",
			maxWallTimeSec: 60,
			systemPrompt: "You are a reviewer.",
			task: "Review the change.",
			workingDirectory: workspaceDir,
			artifactDir,
			purpose: "work",
			workspaceDir,
			securityConfig: DEFAULT_SECURITY_CONFIG,
			spawnFn: spawnFnForInput,
		} satisfies Parameters<typeof launchExternalRun>[0];
		await launchExternalRun(input);

		expect(spawnFn.mock.calls[0]?.[0]).toBe("claude");
		const args = spawnFn.mock.calls[0]?.[1] as string[];
		const flag = "--append-system-prompt-file";
		expect(args).toContain(flag);
		const originalRole = readFileSync(args[args.indexOf(flag) + 1]!, "utf-8");
		expect(originalRole).toBe("You are a reviewer.\n");
		expect(child.stdin.read()?.toString()).toBe("Review the change.\n");
		expect(args).toContain("--session-id");
		const sessionIdIndex = args.indexOf("--session-id") + 1;
		const presetSessionId = args[sessionIdIndex];
		expect(presetSessionId).toBeTruthy();

		const manager = getSubAgentRunManager("dingtalk:dm:ext5");
		// The pre-assigned session id is persisted at launch, before any output (D4's improvement):
		// resume must not depend on a successful `result` event ever arriving.
		await waitFor(() => manager.get("run-ext-5")?.sessionId !== undefined);
		expect(manager.get("run-ext-5")?.sessionId).toBe(presetSessionId);

		appendFileSync(
			join(artifactDir, "events.jsonl"),
			`${JSON.stringify({
				type: "result",
				is_error: false,
				result: "Looks good.",
				session_id: presetSessionId,
				total_cost_usd: 0.01,
			})}\n`,
		);
		child.emit("close", 0);

		await waitFor(() => manager.get("run-ext-5")?.status === "completed");
		await waitFor(() => dispatched.length > 0);
		expect(manager.get("run-ext-5")?.costKnown).toBe(true);
		expect(dispatched).toHaveLength(1);
		expect(dispatched[0]?.text).toContain("Looks good.");

		const resumed = makeFakeSpawn({ pid: 7172 });
		const resumedDir = join(deskDir, "subagent-artifacts", "run-ext-5-resumed");
		await launchExternalRun({
			...input,
			runId: "run-ext-5-resumed",
			artifactDir: resumedDir,
			resumeSessionId: presetSessionId,
			task: "  Continue the review.  ",
			spawnFn: resumed.spawnFnForInput,
		});
		const resumedArgs = resumed.spawnFn.mock.calls[0]?.[1] as string[];
		expect(resumedArgs).toContain("--resume");
		expect(resumedArgs).toContain(flag);
		const resumedRolePath = resumedArgs[resumedArgs.indexOf(flag) + 1]!;
		expect(resumedRolePath).toBe(join(resumedDir, "system-prompt.txt"));
		expect(readFileSync(resumedRolePath, "utf-8")).toBe(originalRole);
		expect(resumed.child.stdin.read()?.toString()).toBe("Continue the review.\n");
		resumed.child.emit("close", 1);
		await waitFor(() => manager.get("run-ext-5-resumed")?.status === "failed");

		// Spec 068 D4/D8: antigravity-cli follow-up persists expectedResumeSessionId at launch,
		// rejects a mismatched conversation_id on exit 0 without leaving a bogus sessionId,
		// preserves a matched init sessionId across an empty-id ERROR result, and saves the
		// denied_actions notice into output.md on completed runs.
		const agyMismatchDir = join(deskDir, "subagent-artifacts", "run-agy-mismatch");
		mkdirSync(agyMismatchDir, { recursive: true });
		const { spawnFnForInput: spawnMismatch, child: childMismatch } = makeFakeSpawn({ pid: 7181 });
		await launchExternalRun({
			...testManagers("dingtalk:dm:ext5"),
			runId: "run-agy-mismatch",
			channelId: "dingtalk:dm:ext5",
			label: "agy follow-up mismatch",
			agent: "agy-main",
			source: "predefined",
			harness: "antigravity-cli",
			command: "agy --dangerously-skip-permissions",
			maxWallTimeSec: 60,
			systemPrompt: "You are a builder.",
			task: "Continue.",
			workingDirectory: workspaceDir,
			artifactDir: agyMismatchDir,
			purpose: "work",
			resumeSessionId: "conv-expected-1",
			workspaceDir,
			securityConfig: DEFAULT_SECURITY_CONFIG,
			spawnFn: spawnMismatch,
		});
		expect(childMismatch.stdin.read()?.toString()).toBe("Continue.\n");
		expect(existsSync(join(agyMismatchDir, "system-prompt.txt"))).toBe(false);
		await waitFor(() => manager.get("run-agy-mismatch")?.pid !== undefined);
		expect(manager.get("run-agy-mismatch")?.expectedResumeSessionId).toBe("conv-expected-1");
		expect(manager.get("run-agy-mismatch")?.sessionId).toBeUndefined();

		appendFileSync(
			join(agyMismatchDir, "events.jsonl"),
			`${JSON.stringify({ event: "init", conversation_id: "conv-other-2", init: {} })}\n` +
				`${JSON.stringify({
					event: "result",
					conversation_id: "conv-other-2",
					result: { conversation_id: "conv-other-2", status: "SUCCESS", response: "Wrong session reply." },
				})}\n`,
		);
		childMismatch.emit("close", 0);
		await waitFor(() => manager.get("run-agy-mismatch")?.status === "failed");
		expect(manager.get("run-agy-mismatch")?.sessionId).toBeUndefined();
		expect(manager.get("run-agy-mismatch")?.failureReason).toContain("conv-expected-1");

		const agyDeniedDir = join(deskDir, "subagent-artifacts", "run-agy-denied");
		mkdirSync(agyDeniedDir, { recursive: true });
		const { spawnFnForInput: spawnDenied, child: childDenied } = makeFakeSpawn({ pid: 7182 });
		await launchExternalRun({
			...testManagers("dingtalk:dm:ext5"),
			runId: "run-agy-denied",
			channelId: "dingtalk:dm:ext5",
			label: "agy follow-up denied notice",
			agent: "agy-main",
			source: "predefined",
			harness: "antigravity-cli",
			command: "agy --mode accept-edits",
			maxWallTimeSec: 60,
			systemPrompt: "",
			task: "Verify.",
			workingDirectory: workspaceDir,
			artifactDir: agyDeniedDir,
			purpose: "verify",
			resumeSessionId: "conv-expected-1",
			workspaceDir,
			securityConfig: DEFAULT_SECURITY_CONFIG,
			spawnFn: spawnDenied,
		});
		await waitFor(() => manager.get("run-agy-denied")?.pid !== undefined);
		appendFileSync(
			join(agyDeniedDir, "events.jsonl"),
			`${JSON.stringify({ event: "init", conversation_id: "conv-expected-1", init: {} })}\n` +
				`${JSON.stringify({
					event: "result",
					conversation_id: "conv-expected-1",
					result: {
						conversation_id: "conv-expected-1",
						status: "SUCCESS",
						response: "Checked via read_file.\nVERDICT: PASS",
						denied_actions: ["run_command: npm test"],
					},
				})}\n`,
		);
		childDenied.emit("close", 0);
		await waitFor(() => manager.get("run-agy-denied")?.status === "completed");
		expect(manager.get("run-agy-denied")?.sessionId).toBe("conv-expected-1");
		expect(manager.get("run-agy-denied")?.verificationVerdict).toBe("pass");
		const savedDeniedOutput = readFileSync(join(agyDeniedDir, "output.md"), "utf-8");
		expect(savedDeniedOutput).toContain("[antigravity-cli permission notice]");
		expect(savedDeniedOutput).toContain("run_command: npm test");
		expect(savedDeniedOutput.endsWith("VERDICT: PASS")).toBe(true);
	});

	it("spawns pi-cli with --append-system-prompt on initial and follow-up runs and enforces resumed session verification", async () => {
		const workspaceDir = createTempWorkspace();
		const deskDir = join(workspaceDir, "dingtalk:dm:ext_pi");
		const artifactDir = join(deskDir, "subagent-artifacts", "run-pi-1");
		mkdirSync(artifactDir, { recursive: true });
		configureSubAgentRuntime({});

		const { spawnFn, spawnFnForInput, child } = makeFakeSpawn({ pid: 7191 });
		const baseInput = {
			...testManagers("dingtalk:dm:ext_pi"),
			runId: "run-pi-1",
			channelId: "dingtalk:dm:ext_pi",
			label: "implement with pi",
			agent: "pi-main",
			source: "predefined" as const,
			harness: "pi-cli",
			command: "pi",
			externalModelRef: "anthropic/claude-sonnet-4-6",
			thinkingLevel: "high" as const,
			maxWallTimeSec: 60,
			systemPrompt: "Follow repository conventions.",
			task: "Implement feature.",
			workingDirectory: workspaceDir,
			artifactDir,
			purpose: "work" as const,
			workspaceDir,
			securityConfig: DEFAULT_SECURITY_CONFIG,
			spawnFn: spawnFnForInput,
		};
		await launchExternalRun(baseInput);

		const args = spawnFn.mock.calls[0]?.[1] as string[];
		expect(spawnFn.mock.calls[0]?.[0]).toBe("pi");
		expect(args).toEqual([
			"--mode",
			"json",
			"--model",
			"anthropic/claude-sonnet-4-6",
			"--thinking",
			"high",
			"--append-system-prompt",
			join(artifactDir, "system-prompt.txt"),
		]);
		expect(readFileSync(join(artifactDir, "system-prompt.txt"), "utf-8")).toBe("Follow repository conventions.\n");
		expect(child.stdin.read()?.toString()).toBe("Implement feature.\n");

		const manager = getSubAgentRunManager("dingtalk:dm:ext_pi");
		appendFileSync(
			join(artifactDir, "events.jsonl"),
			`${[
				JSON.stringify({
					type: "session",
					version: 3,
					id: "019a-pi-session-1",
					timestamp: "2026-12-19T00:00:00.000Z",
					cwd: workspaceDir,
				}),
				JSON.stringify({ type: "message_end", message: { role: "user", content: "Implement feature." } }),
				JSON.stringify({
					type: "message_end",
					message: {
						role: "assistant",
						content: [{ type: "text", text: "Implemented." }],
						stopReason: "stop",
						usage: {
							input: 100,
							output: 25,
							cacheRead: 0,
							cacheWrite: 0,
							totalTokens: 125,
							cost: { input: 0.001, output: 0.001, cacheRead: 0, cacheWrite: 0, total: 0.002 },
						},
					},
				}),
				JSON.stringify({ type: "agent_settled", aborted: false }),
			].join("\n")}\n`,
		);
		child.emit("close", 0);

		await waitFor(() => manager.get("run-pi-1")?.status === "completed");
		expect(manager.get("run-pi-1")?.sessionId).toBe("019a-pi-session-1");
		expect(manager.get("run-pi-1")?.usageKnown).toBe(true);
		expect(manager.get("run-pi-1")?.costKnown).toBe(true);

		// Follow-up passes --session AND keeps --append-system-prompt so pi preserves its addendum section.
		const resumedDir = join(deskDir, "subagent-artifacts", "run-pi-2");
		mkdirSync(resumedDir, { recursive: true });
		const resumed = makeFakeSpawn({ pid: 7192 });
		await launchExternalRun({
			...baseInput,
			runId: "run-pi-2",
			artifactDir: resumedDir,
			resumeSessionId: "019a-pi-session-1",
			task: "Add a test.",
			spawnFn: resumed.spawnFnForInput,
		});
		const resumedArgs = resumed.spawnFn.mock.calls[0]?.[1] as string[];
		expect(resumedArgs).toContain("--session");
		expect(resumedArgs[resumedArgs.indexOf("--session") + 1]).toBe("019a-pi-session-1");
		expect(resumedArgs).toContain("--append-system-prompt");
		expect(resumedArgs[resumedArgs.indexOf("--append-system-prompt") + 1]).toBe(
			join(resumedDir, "system-prompt.txt"),
		);
		expect(resumed.child.stdin.read()?.toString()).toBe("Add a test.\n");
		await waitFor(() => manager.get("run-pi-2")?.expectedResumeSessionId === "019a-pi-session-1");

		// Mismatched session header on exit 0 must fail settlement rather than accepting the wrong session.
		appendFileSync(
			join(resumedDir, "events.jsonl"),
			`${[
				JSON.stringify({
					type: "session",
					version: 3,
					id: "019a-pi-session-wrong",
					timestamp: "2026-12-19T00:00:01.000Z",
					cwd: workspaceDir,
				}),
				JSON.stringify({
					type: "message_end",
					message: { role: "assistant", content: [{ type: "text", text: "Wrong session." }], stopReason: "stop" },
				}),
				JSON.stringify({ type: "agent_settled", aborted: false }),
			].join("\n")}\n`,
		);
		resumed.child.emit("close", 0);
		await waitFor(() => manager.get("run-pi-2")?.status === "failed");
		expect(manager.get("run-pi-2")?.sessionId).toBeUndefined();
		expect(manager.get("run-pi-2")?.failureKind).toBe("resume_rejected");

		// A role running with --no-session persists `resumable: false` and strips the ephemeral sessionId.
		const ephemeralDir = join(deskDir, "subagent-artifacts", "run-pi-nosess");
		mkdirSync(ephemeralDir, { recursive: true });
		const ephemeral = makeFakeSpawn({ pid: 7193 });
		await launchExternalRun({
			...baseInput,
			runId: "run-pi-nosess",
			command: "pi --no-session",
			artifactDir: ephemeralDir,
			spawnFn: ephemeral.spawnFnForInput,
		});
		await waitFor(() => manager.get("run-pi-nosess")?.pid === 7193);
		expect(manager.get("run-pi-nosess")?.resumable).toBe(false);
		appendFileSync(
			join(ephemeralDir, "events.jsonl"),
			`${[
				JSON.stringify({
					type: "session",
					version: 3,
					id: "019a-ephemeral-id",
					timestamp: "2026-12-19T00:00:02.000Z",
					cwd: workspaceDir,
				}),
				JSON.stringify({ type: "message_end", message: { role: "user", content: "hi" } }),
				JSON.stringify({
					type: "message_end",
					message: { role: "assistant", content: [{ type: "text", text: "ephemeral ok" }], stopReason: "stop" },
				}),
				JSON.stringify({ type: "agent_settled", aborted: false }),
			].join("\n")}\n`,
		);
		ephemeral.child.emit("close", 0);
		await waitFor(() => manager.get("run-pi-nosess")?.status === "completed");
		expect(manager.get("run-pi-nosess")?.sessionId).toBeUndefined();
	});
});
