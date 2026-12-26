import { type ChildProcess, spawn as nodeSpawn } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import * as log from "../../log.js";
import { logSecurityEvent } from "../../security/logger.js";
import type { SecurityConfig } from "../../security/types.js";
import {
	killProcessGroup,
	probeCliVersion,
	readProcessStartTicks,
	readProcessStartTime,
	reapProcessGroup,
} from "../../shared/host-process.js";
import { splitShellWords } from "../../shared/shell-words.js";
import { errorMessage } from "../../shared/text-utils.js";
import { createEmptyUsageTotals } from "../../usage/totals.js";
import type { RunMutates, SettleInput, SubAgentThinkingLevel } from "../run-record.js";
import type { SubAgentRunManager } from "../runs.js";
import type { WorkspaceBaseline } from "../workspace-summary.js";
import { getExternalHarness } from "./registry.js";
import { finalizeExternalRun } from "./settlement.js";

/**
 * Env vars pipiclaw's own credentials tend to live in — dropped by default from an external
 * process's environment. A target repo's `CLAUDE.md`/prompt can steer an external agent's actions
 * (it is a separate, untrusted host process, not sandboxed by pipiclaw's own guards), so it should
 * not inherit pipiclaw's own LLM provider keys or DingTalk credentials just because it inherits
 * the daemon's shell. A role can add any of these back explicitly via
 * `env:`.
 *
 * An explicit name list, not a suffix pattern: a `_API_KEY`/`_SECRET`/`_TOKEN`/
 * `_PASSWORD` suffix regex both over-blocks (a role that shells out to `gh`/`npm` loses
 * `GITHUB_TOKEN`/`NPM_TOKEN` with zero explanation) and under-blocks (`AWS_SECRET_ACCESS_KEY`,
 * `GOOGLE_APPLICATION_CREDENTIALS`, `SSH_AUTH_SOCK` do not match the suffix at all). This list is
 * therefore deliberately narrow: the daemon's own credentials plus known CLI routing and
 * authentication overrides. It is a courtesy against
 * accidental inheritance, not a security boundary — the real boundary is the role's own command,
 * CLI sandbox, and host account (AGENTS.md).
 */
export const SENSITIVE_ENV_VAR_NAMES: ReadonlySet<string> = new Set([
	"ANTHROPIC_API_KEY",
	"ANTHROPIC_AUTH_TOKEN",
	"ANTHROPIC_OAUTH_TOKEN",
	"OPENAI_API_KEY",
	"GOOGLE_API_KEY",
	"GEMINI_API_KEY",
	"GOOGLE_CLOUD_API_KEY",
	"AZURE_OPENAI_API_KEY",
	"MISTRAL_API_KEY",
	"GROQ_API_KEY",
	"CEREBRAS_API_KEY",
	"DEEPSEEK_API_KEY",
	"XAI_API_KEY",
	"OPENROUTER_API_KEY",
	"TOGETHER_API_KEY",
	"FIREWORKS_API_KEY",
	"MOONSHOT_API_KEY",
	"MINIMAX_API_KEY",
	"MINIMAX_CN_API_KEY",
	"KIMI_API_KEY",
	"ZAI_API_KEY",
	"ZAI_CODING_CN_API_KEY",
	"ANT_LING_API_KEY",
	"BASETEN_API_KEY",
	"META_API_KEY",
	"QWEN_TOKEN_PLAN_API_KEY",
	"QWEN_TOKEN_PLAN_CN_API_KEY",
	"QWEN_TOKEN_PLAN_TEAM_API_KEY",
	"QWEN_TOKEN_PLAN_TEAM_CN_API_KEY",
	"QWEN_TOKEN_PLAN_INDIVIDUAL_API_KEY",
	"QWEN_TOKEN_PLAN_INDIVIDUAL_CN_API_KEY",
	"XIAOMI_API_KEY",
	"XIAOMI_TOKEN_PLAN_CN_API_KEY",
	"XIAOMI_TOKEN_PLAN_AMS_API_KEY",
	"XIAOMI_TOKEN_PLAN_SGP_API_KEY",
	"AWS_BEARER_TOKEN_BEDROCK",
	"COPILOT_GITHUB_TOKEN",
	"HF_TOKEN",
	"RADIUS_API_KEY",
	"TYPESAFE_API_KEY",
	"NVIDIA_API_KEY",
	"OPENCODE_API_KEY",
	"CLOUDFLARE_API_KEY",
	"AI_GATEWAY_API_KEY",
	"CLAUDE_CODE_OAUTH_TOKEN",
	"CLAUDE_CODE_OAUTH_REFRESH_TOKEN",
	"CLAUDE_CODE_OAUTH_SCOPES",
	"CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR",
	"CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR",
	"ANTHROPIC_BASE_URL",
	"ANTHROPIC_CUSTOM_HEADERS",
	"CLAUDE_CODE_USE_BEDROCK",
	"CLAUDE_CODE_USE_VERTEX",
	"CLAUDE_CODE_USE_FOUNDRY",
]);
const NESTING_ENV_VAR_NAMES = new Set(["CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT"]);

/** Filters an external process's inherited env, returning the keys it actually dropped so the
 *  caller can surface them in `invocationWarnings` instead of dropping credentials silently. */
function filterSensitiveEnv(env: NodeJS.ProcessEnv): { filtered: NodeJS.ProcessEnv; dropped: string[] } {
	const filtered: NodeJS.ProcessEnv = {};
	const dropped: string[] = [];
	for (const [key, value] of Object.entries(env)) {
		if (NESTING_ENV_VAR_NAMES.has(key)) continue;
		if (SENSITIVE_ENV_VAR_NAMES.has(key) || key.startsWith("DINGTALK_")) {
			dropped.push(key);
			continue;
		}
		filtered[key] = value;
	}
	return { filtered, dropped };
}

/** Only set when at least one credential was actually present and dropped, avoiding noise for
 *  roles whose environment did not contain any filtered keys. */
function mergeInvocationWarnings(warnings: string[] | undefined, droppedEnvVars: string[]): string[] | undefined {
	if (droppedEnvVars.length === 0) return warnings;
	const envWarning = `已移除继承的环境变量 ${droppedEnvVars.join(", ")}。如该角色需要，请在角色的 env: 中显式配置。`;
	return warnings ? [...warnings, envWarning] : [envWarning];
}

/** Close one of the parent-side descriptors without masking the launch error that triggered cleanup. */
function closeFd(fd: number | undefined): void {
	if (fd === undefined) return;
	try {
		closeSync(fd);
	} catch {
		// The child owns duplicated descriptors now; a parent-side close failure must not skip run
		// settlement or lease release.
	}
}

/**
 * External-run orchestrator: one prompt, one short-lived, argv-direct, detached process.
 * Launch order matters: admission and the workspace lease are owned by the caller (`dispatch.ts`,
 * shared with internal runs); this module owns everything from persisting launch intent onward —
 * spawn, pid persistence, stdin delivery, output capture, and settlement.
 *
 * stdout/stderr are opened as real files and handed to the child directly via `stdio`: the child
 * writes its own output, so it survives the daemon disappearing mid-run instead of writing into a
 * pipe nobody is reading. Restart recovery (`SubAgentRunManager.restore()` / `sweep()`) reads the
 * same files back once the process is confirmed gone.
 */

export interface LaunchExternalRunInput {
	runManager: SubAgentRunManager;
	runId: string;
	channelId: string;
	/** Where a task-bound run logs its dispatch and settlement (spec 052, D4). */
	deskDir?: string;
	label: string;
	agent: string;
	source: "predefined" | "inline";
	harness: string;
	/** The role's raw `command` frontmatter — tokenized here, never handed to a shell (D4). */
	command: string;
	shell?: boolean;
	env?: Record<string, string>;
	externalModelRef?: string;
	thinkingLevel?: SubAgentThinkingLevel;
	maxWallTimeSec: number;
	/** The role's system-prompt body (the role file's markdown). */
	systemPrompt: string;
	task: string;
	workingDirectory: string;
	artifactDir: string;
	purpose: "work" | "verify";
	taskId?: string;
	taskDigest?: string;
	/** The Work Items id this run was dispatched for (spec 052, D4). */
	item?: string;
	leaseKey?: string;
	/** Invoked immediately after `runManager.register()` transfers workspace-lease ownership. */
	onRegistered?: () => void;
	resumeSessionId?: string;
	/** The role's own `mutates` declaration, carried through to the dispatch audit event (D8.1). */
	mutates?: RunMutates;
	/** A write run's dispatch-time dirty-path snapshot (see `workspace-summary.ts`). */
	workspaceBaseline?: WorkspaceBaseline;
	/** A write run's dispatch-time HEAD SHA, for commit detection in non-worktree checkouts (spec 075, D5). */
	workspaceBaseHead?: string;
	/** Spec 042 D7: fingerprint of the role's `command`/`externalModelRef`/`shell`, persisted so a
	 *  later `follow_up` can detect a hot-edited role before resuming under it. */
	roleFingerprint?: string;
	/** App home / workspace used to resolve the audit trail (`<appHomeDir>/state/logs/security.jsonl`
	 *  by default) — every external dispatch writes an `external-agent` audit event since external
	 *  processes never pass through command-guard and this is the only record of what actually ran. */
	workspaceDir: string;
	appHomeDir?: string;
	securityConfig: SecurityConfig;
	/** Test seam: inject a fake `child_process.spawn`. */
	spawnFn?: typeof nodeSpawn;
	/** Test seam: delay or replace the post-spawn process identity probe. The pid is persisted before
	 * this probe starts, so a daemon restart cannot mistake a live child for an intent-only run. */
	readProcessStartTimeFn?: typeof readProcessStartTime;
	/** Test seam: replace the Linux `/proc/<pid>/stat` monotonic start-ticks probe. */
	readProcessStartTicksFn?: typeof readProcessStartTicks;
	/** Test seam: delay or replace the best-effort CLI version probe. */
	probeCliVersionFn?: typeof probeCliVersion;
}

/**
 * Spec 042 D2: a pre-run failure (file open, spawn, or a cancel that lands before the process
 * exists) used to settle the run and return `void`, leaving the caller no way to tell the model
 * anything went wrong in this same turn — it would see "[Dispatched] ... running" and then, for
 * two of the three cases, never be woken at all. `missing-binary` (spawn `ENOENT`/`EACCES`) needs
 * a human to install the CLI or fix `command`, so callers should surface it as a plain `Error`
 * (AGENTS.md's "can the model resolve this alone?" test says no); the other two are model-fixable
 * (retry the dispatch, or accept that a race cancelled it) and should be a `RecoverableToolError`.
 */
export type ExternalLaunchResult =
	| { ok: true }
	| { ok: false; kind: "missing-binary" | "launch-failed" | "cancelled"; reason: string };

function classifySpawnError(error: Error): "missing-binary" | "launch-failed" {
	const code = (error as NodeJS.ErrnoException).code;
	return code === "ENOENT" || code === "EACCES" ? "missing-binary" : "launch-failed";
}

/** Launches an external run. Resolves once the process is confirmed spawned (or fails fast if it
 *  never starts, spec 042 D2); the wait-for-exit-and-settle work continues in the background
 *  afterward. */
export async function launchExternalRun(input: LaunchExternalRunInput): Promise<ExternalLaunchResult> {
	const harness = getExternalHarness(input.harness);
	if (!harness) {
		throw new Error(`Unknown external harness "${input.harness}".`);
	}
	if (input.shell && harness.requiresProtocolTerminal) {
		throw new Error(
			`External harness "${harness.id}" cannot use shell mode because it would bypass protocol argv assembly. Use a wrapper script as command, or use harness: exec.`,
		);
	}

	// `dispatch.ts` creates the artifact dir for both fresh and `follow_up` runs; ensure it here too.
	await mkdir(input.artifactDir, { recursive: true });
	const promptFile = join(input.artifactDir, "prompt.txt");
	const isResume = Boolean(input.resumeSessionId);
	const task = `${input.task.trim()}\n`;
	// A resumed transcript already contains the first stdin message. A dedicated system
	// prompt flag still needs the role instructions on every invocation.
	// Spec 075, D8: for stdin-only harnesses, lead with the actual task and append any role notes
	// at the tail so the external CLI reads the real problem first.
	const systemPrompt = harness.acceptsSystemPromptFlag || !isResume ? input.systemPrompt.trim() : "";
	const systemPromptFile = systemPrompt ? join(input.artifactDir, "system-prompt.txt") : undefined;
	const stdinContent = systemPrompt && !harness.acceptsSystemPromptFlag ? `${task}\n---\n\n${systemPrompt}\n` : task;
	await writeFile(promptFile, task, "utf-8");
	if (systemPromptFile) await writeFile(systemPromptFile, `${systemPrompt}\n`, "utf-8");

	const argv = input.shell ? [] : splitShellWords(input.command);
	const invocation = input.shell
		? { executable: "/bin/sh", args: ["-lc", input.command], resumable: false }
		: harness.buildInvocation({
				argv,
				model: input.externalModelRef,
				thinkingLevel: input.thinkingLevel,
				artifactDir: input.artifactDir,
				promptFile,
				systemPromptFile,
				resumeSessionId: input.resumeSessionId,
			});
	const spawnedArgv = [invocation.executable, ...invocation.args];

	// Spec 042 D11: admission (inside register(), including the concurrency-limit checks) happens
	// *before* the audit write, not after — previously a run rejected for being over the per-desk
	// or host-wide cap still left behind an `external-agent` audit record claiming a process that
	// never existed. `external-agent` records what was *executed* (D8.1), so the record must not
	// precede the point where this run is actually admitted to run.
	const runManager = input.runManager;
	await runManager.register({
		runId: input.runId,
		channelId: input.channelId,
		runtime: "external",
		harness: harness.id,
		agent: input.agent,
		label: input.label,
		source: input.source,
		tools: [],
		model: input.externalModelRef,
		purpose: input.purpose,
		taskId: input.taskId,
		taskDigest: input.taskDigest,
		item: input.item,
		workingDirectory: input.workingDirectory,
		artifactDir: input.artifactDir,
		deskDir: input.deskDir,
		leaseKey: input.leaseKey,
		mutates: input.mutates,
		workspaceBaseline: input.workspaceBaseline,
		workspaceBaseHead: input.workspaceBaseHead,
	});
	input.onRegistered?.();

	// The final executable/argv/cwd/capability record must be durable before a process can exist.
	// `external-agent` uses the strict appender path and rejects on queue or I/O failure; a failure
	// here settles the run instead of leaving it an orphaned "running" record (spec 042 D2) — the
	// same reasoning as every other pre-spawn failure below: this is a real fault requiring human
	// attention (disk full, permissions), not something a retry would fix on its own.
	try {
		await logSecurityEvent(
			input.workspaceDir,
			input.securityConfig,
			{
				type: "external-agent",
				tool: "subagent",
				channelId: input.channelId,
				runId: input.runId,
				agent: input.agent,
				harness: harness.id,
				argv: spawnedArgv,
				workingDirectory: input.workingDirectory,
				mutates: input.mutates ?? "read",
				model: input.externalModelRef,
			},
			input.appHomeDir,
		);
	} catch (error) {
		const reason = `Failed to write the mandatory dispatch audit record: ${errorMessage(error)}`;
		await runManager.settle(input.runId, failedSettleInput(reason), { announce: false });
		return { ok: false, kind: "launch-failed", reason };
	}

	let cancelledBeforeSpawn = false;
	const launchClaimed = await runManager.claimExternalLaunch(input.runId, () => {
		cancelledBeforeSpawn = true;
	});
	if (!launchClaimed) {
		const reason = "Cancelled before the external process was spawned.";
		await runManager.settle(input.runId, { ...failedSettleInput(reason), status: "cancelled" }, { announce: false });
		return { ok: false, kind: "cancelled", reason };
	}

	const eventsPath = join(input.artifactDir, "events.jsonl");
	const stderrPath = join(input.artifactDir, "stderr.log");
	let eventsFd: number | undefined;
	let stderrFd: number | undefined;
	try {
		eventsFd = openSync(eventsPath, "a", 0o600);
		stderrFd = openSync(stderrPath, "a", 0o600);
	} catch (error) {
		closeFd(eventsFd);
		closeFd(stderrFd);
		const reason = `Failed to open output files: ${errorMessage(error)}`;
		// Spec 042 D2: `announce: false` — this failure happened inside the same tool call that is
		// still on the stack; the caller reports it directly instead of waking the channel for a
		// result it can hand back right now.
		await runManager.settle(input.runId, failedSettleInput(reason), { announce: false });
		return { ok: false, kind: "launch-failed", reason };
	}

	const envFilterResult = filterSensitiveEnv(process.env);
	const env = { ...envFilterResult.filtered, ...invocation.defaultEnv, ...input.env };
	const spawnFn = input.spawnFn ?? nodeSpawn;
	let child: ChildProcess;
	try {
		child = spawnFn(invocation.executable, invocation.args, {
			detached: true,
			cwd: input.workingDirectory,
			env,
			// stdout/stderr point straight at the artifact files (P0-1): the child writes them
			// itself, so they land on disk even if this daemon disappears before it exits.
			stdio: ["pipe", eventsFd, stderrFd],
		});
	} catch (error) {
		closeFd(eventsFd);
		closeFd(stderrFd);
		const reason = `Failed to launch: ${errorMessage(error)}`;
		await runManager.settle(input.runId, failedSettleInput(reason), { announce: false });
		return {
			ok: false,
			kind: classifySpawnError(error instanceof Error ? error : new Error(String(error))),
			reason,
		};
	}
	// The child has its own duped copy of both fds now; ours would otherwise leak across the
	// lifetime of a long-running daemon dispatching many external runs.
	closeFd(eventsFd);
	closeFd(stderrFd);

	const spawnFailure = await new Promise<Error | undefined>((resolve) => {
		child.once("error", (error) => resolve(error));
		child.once("spawn", () => resolve(undefined));
	});
	if (spawnFailure || !child.pid) {
		const reason = `Failed to launch: ${spawnFailure ? errorMessage(spawnFailure) : "no pid"}`;
		await runManager.settle(input.runId, failedSettleInput(reason), { announce: false });
		return {
			ok: false,
			kind: spawnFailure ? classifySpawnError(spawnFailure) : "launch-failed",
			reason,
		};
	}

	const pid = child.pid;
	const processStartedAt = Date.now();
	// Attached immediately, before any further `await`: a very fast process (e.g. `exec` running
	// `printf`) can exit and fire "close" before a listener registered after an async gap ever
	// gets attached — `EventEmitter` does not replay missed events, so that gap would hang this
	// run in `running` forever.
	let childClosed = false;
	const closePromise = new Promise<number | undefined>((resolve) => {
		child.once("close", (code) => {
			childClosed = true;
			resolve(code ?? undefined);
		});
	});
	const deadlineAt = processStartedAt + input.maxWallTimeSec * 1000;
	// Persist the pid and every recovery input immediately after the spawn handshake. In particular,
	// do not wait for `ps` or `<cli> --version`: either probe can be slow while the child is already
	// writing the checkout. The probe results are useful diagnostics, not the launch safety gate.
	try {
		await runManager.setLaunched(input.runId, {
			pid,
			argv: spawnedArgv,
			deadlineAt,
			sessionId: invocation.resumable ? invocation.presetSessionId : undefined,
			resumable: invocation.resumable ? undefined : false,
			expectedResumeSessionId: harness.verifiesResumeSession ? input.resumeSessionId : undefined,
			// Spec 042 D1: persisted so a restart reconciliation has the same inputs the live watcher
			// below would — without these, a run that finishes after the daemon disappears would settle
			// with an inaccurate timeout message and an unestimatable duration.
			maxWallTimeSec: input.maxWallTimeSec,
			processStartedAt,
			deskDir: input.deskDir,
			invocationWarnings: mergeInvocationWarnings(invocation.warnings, envFilterResult.dropped),
			// Spec 042 D12: distinguishes "the target CLI's schema drifted" from "the agent failed".
			parserVersion: harness.parserVersion,
			roleFingerprint: input.roleFingerprint,
		});
	} catch (error) {
		// The child already exists, but its pid could not be made durable. Stop it before
		// releasing the lease; otherwise a write verifier could continue mutating the checkout
		// after the caller has observed a launch failure and another writer has entered.
		await killProcessGroup(pid).catch(() => undefined);
		await closePromise;
		const reason = `Failed to persist external launch state: ${errorMessage(error)}`;
		await runManager.settle(input.runId, failedSettleInput(reason), { announce: false }).catch((settleError) => {
			log.logWarn("subagent.settle.failed", "External run settlement after launch-persistence failure failed", {
				reason: errorMessage(settleError),
				fields: { runId: input.runId },
			});
		});
		throw error;
	}

	// From this point on cancellation has a real process-group handle. Install it before the
	// best-effort probes and before the pre-spawn cancellation branch, so a cancel cannot release
	// the verifier's lease while this child is still able to write.
	runManager.registerCancelHandle(input.runId, () => {
		void killProcessGroup(pid);
	});
	if (child.stdin) {
		child.stdin.on("error", () => {}); // EPIPE if the process already exited; harmless.
		child.stdin.end(stdinContent);
	}
	const wallClockTimer = setTimeout(() => {
		if (childClosed) return;
		void runManager.markTerminationReason(input.runId, "timeout").then(() => killProcessGroup(pid));
	}, input.maxWallTimeSec * 1000);
	wallClockTimer.unref?.();

	if (cancelledBeforeSpawn) {
		clearTimeout(wallClockTimer);
		// Do not release the write lease until the spawned child group has received its terminal
		// signal and emitted close. The placeholder cancellation handle can race the spawn
		// confirmation; settling first would admit another writer while this verifier was still able
		// to write.
		await killProcessGroup(pid);
		await closePromise;
		const reason = "Cancelled while the external process was spawning.";
		await runManager.settle(input.runId, { ...failedSettleInput(reason), status: "cancelled" }, { announce: false });
		return { ok: false, kind: "cancelled", reason };
	}

	// OS-verifiable identity probes: Linux prefers monotonic `/proc/<pid>/stat` ticks (immune to NTP
	// drift and fork-free) alongside `ps lstart` for cross-platform parity. Both run best-effort
	// alongside the CLI-version probe so slow probes never delay launch persistence.
	const probes: Array<() => Promise<{ pidStartedAt?: string; pidStartTicks?: string; cliVersion?: string }>> = [
		async () => ({
			pidStartedAt: await (input.readProcessStartTimeFn ?? readProcessStartTime)(pid),
			pidStartTicks: await (input.readProcessStartTicksFn ?? readProcessStartTicks)(pid),
		}),
		async () => ({ cliVersion: await (input.probeCliVersionFn ?? probeCliVersion)(invocation.executable, env) }),
	];
	for (const probe of probes) {
		void Promise.resolve()
			.then(probe)
			.then((info) => runManager.updateLaunchMetadata(input.runId, info, { pid, processStartedAt }))
			.catch((error) =>
				log.logWarn("subagent.launch_probes.failed", "Launch probe failed", {
					reason: errorMessage(error),
					fields: { runId: input.runId },
				}),
			);
	}

	// Optional diagnostics never gate process cleanup or terminal publication.
	void closePromise.then(async (exitCode) => {
		clearTimeout(wallClockTimer);
		if (runManager.isStopped()) return;
		log.logInfoEvent("subagent.process.observed", "External process completion observed", {
			fields: { runId: input.runId, taskId: input.taskId, observer: "live" },
		});
		// Spec 042 D8: this fires on every exit (normal, cancelled, or timed out) as a backup reap —
		// a cancel/timeout already killed the group via its own call site above. The common case
		// (nothing left) returns immediately with no signal and no wait; only a genuinely lingering
		// descendant (the leader exited before it did) pays the TERM-then-KILL sequence.
		await reapProcessGroup(pid);

		log.logEvent("debug", "subagent.finalizer.started", "External run finalizer started", {
			fields: { runId: input.runId, taskId: input.taskId, observer: "live", deskDir: input.deskDir },
		});
		const durationMs = Date.now() - processStartedAt;
		const launchedRecord = runManager.get(input.runId);
		const terminationReason = launchedRecord?.terminationReason;
		// Spec 042 D1: parse whatever the process actually wrote *before* applying a cancel/timeout
		// override, instead of returning early on those two reasons. A run killed for wall-time budget
		// or cancelled by request may still have produced useful output, usage, and a resumable session
		// id — `finalizeExternalRun` keeps all of that; only `status` and `failureReason` get overridden
		// by `terminationReason` (P1-1).
		await finalizeExternalRun(
			{
				harnessId: harness.id,
				purpose: input.purpose,
				workingDirectory: input.workingDirectory,
				artifactDir: input.artifactDir,
				exitCode,
				durationMs,
				terminationReason,
				maxWallTimeSec: input.maxWallTimeSec,
				mutates: input.mutates,
				workspaceBaseline: input.workspaceBaseline,
				workspaceBaseHead: input.workspaceBaseHead,
				expectedResumeSessionId: launchedRecord?.expectedResumeSessionId,
				resumable: launchedRecord?.resumable,
			},
			(settleInput, options) => runManager.settle(input.runId, settleInput, options),
			{ announce: terminationReason !== "cancelled" },
		).catch((error) => {
			log.logWarn("subagent.settle.failed", "External run settlement failed", {
				reason: errorMessage(error),
				fields: { runId: input.runId },
			});
		});
	});
	// The narrow window between the pre-spawn placeholder handle (claimExternalLaunch) and the
	// real one just above: a cancel arriving there durably marked `terminationReason` (P1-1) but
	// had no live process to kill yet. Act on it now.
	if (runManager.get(input.runId)?.terminationReason === "cancelled") {
		void killProcessGroup(pid);
	}

	// The dispatching tool call does not wait for the probes: the pid is already durable and the
	// cancel handle installed, so they are diagnostics only.
	return { ok: true };

	function failedSettleInput(reason: string): SettleInput {
		return {
			status: "failed",
			failureReason: reason,
			usage: createEmptyUsageTotals(),
			usageKnown: false,
			costKnown: false,
			turns: 0,
			toolCalls: 0,
			durationMs: 0,
			outputText: "",
		};
	}
}
