import { randomBytes } from "node:crypto";
import { mkdir, open, readdir, stat, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { Type } from "typebox";
import { getDeskLogsDir } from "../desk/paths.js";
import { CommandTerminatedError, EXECUTOR_SHELL_IS_BASH, type Executor } from "../executor.js";
import type { DeskJobManager } from "../jobs/manager.js";
import { formatBlockMessage, GuardBlockedError } from "../security/block-message.js";
import { guardCommand } from "../security/command-guard.js";
import { DEFAULT_SECURITY_CONFIG } from "../security/config.js";
import { logSecurityEvent } from "../security/logger.js";
import type { SecurityConfig, SecurityRuntimeContext } from "../security/types.js";
import { RecoverableToolError } from "../shared/recoverable-error.js";
import { clipText } from "../shared/text-utils.js";
import { formatSize, type TruncationResult, truncateTail } from "./truncate.js";

/**
 * Default wall-clock timeout for foreground bash commands. When a `jobManager` is available in a
 * persistent session, a command still running past this threshold is promoted to a background job
 * rather than killed.
 */
export const DEFAULT_BASH_TIMEOUT_SECONDS = 120;

/**
 * Default wall-clock limit for `async: true` background jobs (and promoted foreground jobs) so
 * monitoring loops and long builds are not killed prematurely at 5 minutes.
 */
export const DEFAULT_ASYNC_JOB_TIMEOUT_SECONDS = 3600;
const MAX_ASYNC_JOB_TIMEOUT_SECONDS = 86_400;

export const BASH_MAX_OUTPUT_BYTES = 30 * 1024;
export const BASH_MAX_OUTPUT_LINES = 1000;

const outputLimits = { maxBytes: BASH_MAX_OUTPUT_BYTES, maxLines: BASH_MAX_OUTPUT_LINES };

export function formatFullOutputHint(path: string): string {
	return `Full output: ${path} — use grep on this path to locate errors, or read with offset/limit.`;
}

/** Spill files kept per desk before the oldest are pruned on the next tool build. */
const BASH_LOG_RETENTION = 40;
/** Bytes read back from the spill file when the in-memory capture was truncated. */
const TAIL_FROM_SPILL_BYTES = BASH_MAX_OUTPUT_BYTES * 4;

function getSpillFilePath(deskDir: string | undefined): string {
	const id = randomBytes(8).toString("hex");
	const dir = deskDir ? getDeskLogsDir(deskDir) : tmpdir();
	return join(dir, `pipiclaw-bash-${id}.log`);
}

/** Best-effort: keep the desk's `logs/` dir from growing without bound. */
async function pruneBashLogs(deskDir: string): Promise<void> {
	const dir = getDeskLogsDir(deskDir);
	let names: string[];
	try {
		names = (await readdir(dir)).filter((n) => n.startsWith("pipiclaw-bash-") && n.endsWith(".log"));
	} catch {
		return;
	}
	if (names.length <= BASH_LOG_RETENTION) return;
	const withMtime = await Promise.all(
		names.map(async (n) => ({ n, m: (await stat(join(dir, n)).catch(() => null))?.mtimeMs ?? 0 })),
	);
	withMtime.sort((a, b) => b.m - a.m);
	await Promise.all(withMtime.slice(BASH_LOG_RETENTION).map(({ n }) => unlink(join(dir, n)).catch(() => undefined)));
}

/** Read the last `maxBytes` of a file as UTF-8 text (used when the in-memory capture is only a head). */
async function readFileTail(path: string, maxBytes: number): Promise<string> {
	const size = (await stat(path)).size;
	const start = Math.max(0, size - maxBytes);
	const fh = await open(path, "r");
	try {
		const buf = Buffer.alloc(size - start);
		await fh.read(buf, 0, buf.length, start);
		return buf.toString("utf-8");
	} finally {
		await fh.close();
	}
}

const bashSchema = Type.Object({
	command: Type.String({ description: "Bash command to execute" }),
	timeout: Type.Optional(
		Type.Integer({
			minimum: 1,
			maximum: MAX_ASYNC_JOB_TIMEOUT_SECONDS,
			description: `Seconds before timeout (fg: ${DEFAULT_BASH_TIMEOUT_SECONDS}s then promotes to bg; async: ${DEFAULT_ASYNC_JOB_TIMEOUT_SECONDS}s).`,
		}),
	),
	async: Type.Optional(
		Type.Boolean({
			description: `Run in background (default ${DEFAULT_ASYNC_JOB_TIMEOUT_SECONDS}s); returns jobId and wakes on exit. Ideal for builds/monitors.`,
		}),
	),
	notify: Type.Optional(
		Type.Boolean({
			description: "Wake session on async exit (default true).",
		}),
	),
});

/** Schema for sessions without background execution: drop async fields the context cannot honor. */
const bashSchemaNoJobs = Type.Omit(bashSchema, ["async", "notify"]);

interface BashToolDetails {
	truncation?: TruncationResult;
	fullOutputPath?: string;
	/** Always set on the synchronous path, including 0 — the task governor reads it. */
	exitCode?: number;
	/** Whether the command wrote anything to stdout/stderr. */
	producedOutput?: boolean;
	/** Set instead of `exitCode` when the command was cut short by timeout or abort. */
	timedOut?: boolean;
}

export interface BashToolOptions {
	defaultTimeoutSeconds?: number;
	securityConfig?: SecurityConfig;
	securityContext?: SecurityRuntimeContext;
	channelId?: string;
	deskDir?: string;
	jobManager?: DeskJobManager;
	boundTaskId?: string;
}

function formatCommandBlockMessage(command: string, category?: string, reason?: string, matchedText?: string): string {
	const details = [];
	if (reason) details.push({ label: "Reason", value: reason });
	details.push(matchedText ? { label: "Matched", value: matchedText } : { label: "Command", value: command });
	return `${formatBlockMessage("Command", category, details)}\nIf this operation is genuinely needed, explain the intent to the user so they can adjust security.commandGuard in config.jsonc.`;
}

export function createBashTool(executor: Executor, options: BashToolOptions = {}): AgentTool<typeof bashSchema> {
	const securityConfig = options.securityConfig ?? DEFAULT_SECURITY_CONFIG;
	const securityContext = options.securityContext ?? {
		agentWorkspaceDir: process.cwd(),
		cwd: process.cwd(),
	};
	if (options.deskDir) {
		void pruneBashLogs(options.deskDir);
	}

	return {
		name: "bash",
		label: "bash",
		description: `Run a ${EXECUTOR_SHELL_IS_BASH ? "bash" : "POSIX sh"} command in cwd. Prefer read/edit/write/grep/glob for files. Output past ${BASH_MAX_OUTPUT_LINES} lines or ${BASH_MAX_OUTPUT_BYTES / 1024}KB spills to a file.`,
		parameters: (options.jobManager ? bashSchema : bashSchemaNoJobs) as typeof bashSchema,
		execute: async (
			_toolCallId: string,
			{
				command,
				timeout,
				async: runAsync,
				notify,
			}: { command: string; timeout?: number; async?: boolean; notify?: boolean },
			signal?: AbortSignal,
		) => {
			if (securityConfig.enabled && securityConfig.commandGuard.enabled) {
				const guardResult = guardCommand(command, securityConfig.commandGuard);
				if (!guardResult.allowed) {
					await logSecurityEvent(
						securityContext.agentWorkspaceDir,
						securityConfig,
						{
							type: "command",
							tool: "bash",
							channelId: options.channelId,
							command,
							category: guardResult.category,
							rule: guardResult.rule,
							reason: guardResult.reason,
							matchedText: guardResult.matchedText,
						},
						securityContext.appHomeDir,
					);
					throw new GuardBlockedError(
						formatCommandBlockMessage(command, guardResult.category, guardResult.reason, guardResult.matchedText),
						{ guard: "command", category: guardResult.category, target: command },
					);
				}
			}

			const effectiveTaskId = options.boundTaskId;
			const jobLabel = clipText(command, 60, { collapseWhitespace: true });

			if (runAsync) {
				if (effectiveTaskId && notify === false) {
					throw new RecoverableToolError(
						"Task-owned jobs must notify their task when they finish. Keep notify=true (the default); only use notify=false for fire-and-forget work outside a task.",
					);
				}
				if (!options.jobManager) {
					throw new RecoverableToolError(
						"This context does not support background execution (async=true requires a persistent chat or task session). Run the command in the foreground without async.",
					);
				}
				if (!options.channelId)
					throw new Error(
						"Background execution has no delivery channel; run without async and have the deployer restore this context.",
					);
				const asyncTimeout = timeout ?? DEFAULT_ASYNC_JOB_TIMEOUT_SECONDS;
				const willNotify = notify ?? true;
				const job = await options.jobManager.start(command, jobLabel, asyncTimeout, {
					channelId: options.channelId,
					...(options.securityContext?.cwd ? { cwd: options.securityContext.cwd } : {}),
					signal,
					notify: willNotify,
					...(effectiveTaskId ? { taskId: effectiveTaskId } : {}),
				});
				return {
					content: [
						{
							type: "text",
							text:
								`Background job ${job.id} started: ${jobLabel}\n` +
								(willNotify
									? effectiveTaskId
										? "Complete any independent work, then end the step when only waiting remains. Completion wakes this task with the exit code and output; do not poll or schedule a check-in."
										: "Complete any independent work, then end the turn when only waiting remains. Completion wakes this channel with the exit code and output; do not poll or schedule a check-in."
									: "It runs off-turn and will NOT wake you when it finishes; check it with the job tool (op:output/list)."),
						},
					],
					details: { async: { state: "running", jobId: job.id } },
				};
			}

			const effectiveTimeout = timeout ?? options.defaultTimeoutSeconds ?? DEFAULT_BASH_TIMEOUT_SECONDS;

			const buildOutputText = async (
				stdout: string,
				stderr: string,
				spillPath: string,
				captureTruncated: boolean,
				unlinkUnusedSpill = true,
			): Promise<{ text: string; details: BashToolDetails; keepSpill: boolean }> => {
				const fullOutputHint = formatFullOutputHint(spillPath);
				let output = "";
				if (stdout) output += stdout;
				if (stderr) {
					if (output) output += "\n";
					output += stderr;
				}

				if (captureTruncated) {
					let tailSource = output;
					let hasFullTail = false;
					try {
						tailSource = await readFileTail(spillPath, TAIL_FROM_SPILL_BYTES);
						hasFullTail = true;
					} catch {
						// Spill unreadable: fall back to the capped head's tail; still bounded.
					}
					const tailTrunc = truncateTail(tailSource, outputLimits);
					const shownBytes = Buffer.byteLength(tailTrunc.content, "utf-8");
					const text =
						`${tailTrunc.content || "(no output)"}\n\n` +
						`[Output capture was cut off; showing the last ${formatSize(shownBytes)} of ${hasFullTail ? "the full output" : "the captured output"}. ${fullOutputHint}]`;
					return {
						text,
						details: { truncation: tailTrunc, fullOutputPath: spillPath, producedOutput: true },
						keepSpill: true,
					};
				}

				const truncation = truncateTail(output, outputLimits);
				let text = truncation.content || "(no output)";
				let details: BashToolDetails | undefined;
				let keepSpill = false;

				if (truncation.truncated) {
					keepSpill = true;
					details = { truncation, fullOutputPath: spillPath };

					const startLine = truncation.totalLines - truncation.outputLines + 1;
					const endLine = truncation.totalLines;

					if (truncation.lastLinePartial) {
						const lastLineSize = formatSize(Buffer.byteLength(output.split("\n").pop() || "", "utf-8"));
						text += `\n\n[Showing last ${formatSize(truncation.outputBytes)} of line ${endLine} (line is ${lastLineSize}). ${fullOutputHint}]`;
					} else if (truncation.truncatedBy === "lines") {
						text += `\n\n[Showing lines ${startLine}-${endLine} of ${truncation.totalLines}. ${fullOutputHint}]`;
					} else {
						text += `\n\n[Showing lines ${startLine}-${endLine} of ${truncation.totalLines} (${formatSize(BASH_MAX_OUTPUT_BYTES)} limit). ${fullOutputHint}]`;
					}
				} else if (unlinkUnusedSpill) {
					await unlink(spillPath).catch(() => undefined);
				}

				return { text, details: { ...details, producedOutput: output.trim().length > 0 }, keepSpill };
			};

			// Foreground hot path with seamless promoteOnTimeout when both the bash executor and
			// jobManager support managed detached spawn.
			let promotionCapacityFull = false;
			if (options.jobManager && options.channelId && executor.spawnManaged) {
				const attached = await options.jobManager.startAttached(command, jobLabel, {
					channelId: options.channelId,
					...(options.securityContext?.cwd ? { cwd: options.securityContext.cwd } : {}),
				});
				if (!attached) {
					promotionCapacityFull = true;
				} else {
					try {
						type RaceOutcome =
							| { kind: "exited"; code: number | null; signal: NodeJS.Signals | null }
							| { kind: "timeout" }
							| { kind: "aborted" };
						let timer: ReturnType<typeof setTimeout> | undefined;
						let onAbort: (() => void) | undefined;
						const outcome = await new Promise<RaceOutcome>((resolve) => {
							let settled = false;
							const settle = (value: RaceOutcome) => {
								if (settled) return;
								settled = true;
								if (timer) clearTimeout(timer);
								if (onAbort) signal?.removeEventListener("abort", onAbort);
								resolve(value);
							};
							if (signal?.aborted) {
								settle({ kind: "aborted" });
								return;
							}
							onAbort = () => settle({ kind: "aborted" });
							signal?.addEventListener("abort", onAbort, { once: true });
							timer = setTimeout(() => settle({ kind: "timeout" }), effectiveTimeout * 1000);
							timer.unref?.();
							void attached.exited.then((res) => settle({ kind: "exited", ...res }));
						});

						if (outcome.kind === "aborted") {
							await attached.terminate(300).catch(() => undefined);
							const out = await attached.readOutput(TAIL_FROM_SPILL_BYTES);
							const keepSpill = out.truncated || truncateTail(out.text, outputLimits).truncated;
							const finalSpillPath = (await attached.discard(keepSpill)) ?? attached.spillFile;
							const built = await buildOutputText(out.text, "", finalSpillPath, out.truncated, false);
							return {
								content: [
									{
										type: "text",
										text: `${built.text}\n\n[Command aborted; partial output above. The command was stopped (e.g. by /stop or a run cancellation); partial output above.]`,
									},
								],
								details: { ...built.details, timedOut: true },
							};
						}

						if (outcome.kind === "timeout") {
							const out = await attached.readOutput(TAIL_FROM_SPILL_BYTES);
							const promoted = await attached.detach({
								timeoutSeconds: DEFAULT_ASYNC_JOB_TIMEOUT_SECONDS,
								notify: true,
								...(effectiveTaskId ? { taskId: effectiveTaskId } : {}),
								consumedBytes: out.totalBytes,
							});
							const trunc = truncateTail(out.text, outputLimits);
							const preview = trunc.content.trim() ? `${trunc.content}\n\n` : "";
							return {
								content: [
									{
										type: "text",
										text:
											`${preview}[Still running after ${effectiveTimeout}s; promoted to background job ${promoted.id}. ` +
											(effectiveTaskId
												? "Finish independent work and end the step — completion will wake this task with new output. Use job op=cancel if no longer needed.]"
												: "Finish independent work and end the turn — completion will wake this session with new output. Use job op=cancel if no longer needed.]"),
									},
								],
								details: {
									async: { state: "running", jobId: promoted.id, promoted: true },
									fullOutputPath: attached.spillFile,
								},
							};
						}

						const out = await attached.readOutput(TAIL_FROM_SPILL_BYTES);
						const keepSpill = out.truncated || truncateTail(out.text, outputLimits).truncated;
						const finalSpillPath = (await attached.discard(keepSpill)) ?? attached.spillFile;
						const built = await buildOutputText(out.text, "", finalSpillPath, out.truncated, false);
						const exitCode = outcome.code ?? (outcome.signal ? 128 : 0);
						let outputText = built.text;
						if (exitCode !== 0) {
							outputText += `\n\nExit code: ${exitCode}`;
						}
						return {
							content: [{ type: "text", text: outputText }],
							details: { ...built.details, exitCode },
						};
					} finally {
						// Idempotent guard: release reserved slot if an unexpected error bypassed detach/discard.
						await attached.discard(false).catch(() => undefined);
					}
				}
			}

			const spillPath = getSpillFilePath(options.deskDir);
			if (options.deskDir) {
				await mkdir(getDeskLogsDir(options.deskDir), { recursive: true }).catch(() => undefined);
			}
			try {
				const result = await executor.exec(command, {
					...(options.securityContext?.cwd ? { cwd: options.securityContext.cwd } : {}),
					timeout: effectiveTimeout,
					signal,
					spillTo: spillPath,
				});
				const built = await buildOutputText(
					result.stdout,
					result.stderr,
					spillPath,
					result.stdoutTruncated === true || result.stderrTruncated === true,
				);
				let outputText = built.text;

				if (result.code !== 0) {
					outputText += `\n\nExit code: ${result.code}`;
				}
				const details: BashToolDetails = { ...built.details, exitCode: result.code };

				return { content: [{ type: "text", text: outputText }], details };
			} catch (error) {
				if (!(error instanceof CommandTerminatedError)) {
					throw error;
				}
				const built = await buildOutputText(error.stdout, error.stderr, spillPath, error.captureTruncated);
				const nextStep =
					error.reason === "timeout"
						? promotionCapacityFull
							? `Background promotion was skipped because all job slots are currently occupied, so the foreground command timed out at ${error.timeoutSeconds}s. Wait for an existing job to finish (or cancel one with job op=cancel), or retry with a larger \`timeout\`.`
							: `Retry with a larger \`timeout\` (currently ${error.timeoutSeconds}s)${options.jobManager ? " or pass `async: true` to get a completion wake" : " or split the command into shorter steps"}.`
						: "The command was stopped (e.g. by /stop or a run cancellation); partial output above.";
				const outputText = `${built.text}\n\n[${error.message}; partial output above. ${nextStep}]`;
				const details: BashToolDetails = { ...built.details, timedOut: true };
				return { content: [{ type: "text", text: outputText }], details };
			}
		},
	};
}
