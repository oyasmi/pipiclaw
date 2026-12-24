import {
	closeSync,
	createWriteStream,
	existsSync,
	constants as fsConstants,
	mkdirSync,
	openSync,
	type WriteStream,
} from "node:fs";
import { dirname, join as joinPath, delimiter as PATH_DELIMITER } from "node:path";
import { spawn } from "child_process";
import * as log from "./log.js";
import { shellEscape } from "./shared/os.js";

/**
 * The `bash` tool's schema says "Bash command" and models write bash-only syntax (`[[ ]]`, arrays,
 * `set -o pipefail`, process substitution). `/bin/sh` is `dash` on many hosts, so those fail with a
 * confusing error on the model's first try. Resolve a real `bash` once at load and run commands
 * through it; only fall back to `/bin/sh` when no `bash` exists, and say so. POSIX `shellEscape`
 * quoting is still correct for bash, and the command guard inspects the command text either way.
 */
function resolveShell(): { path: string; isBash: boolean } {
	const candidates = ["/bin/bash", "/usr/bin/bash", "/usr/local/bin/bash"];
	for (const dir of (process.env.PATH ?? "").split(PATH_DELIMITER)) {
		if (dir) candidates.push(joinPath(dir, "bash"));
	}
	for (const candidate of candidates) {
		if (existsSync(candidate)) {
			return { path: candidate, isBash: true };
		}
	}
	return { path: "/bin/sh", isBash: false };
}

const RESOLVED_SHELL = resolveShell();
if (!RESOLVED_SHELL.isBash) {
	log.logWarn(
		"runtime.executor.no_bash",
		"No bash binary on this host; the bash tool runs commands via POSIX /bin/sh",
	);
}

/** True when the executor found a real `bash`; `bash.ts` uses this to keep its description honest. */
export const EXECUTOR_SHELL_IS_BASH = RESOLVED_SHELL.isBash;

/**
 * Default in-memory capture cap for a command's stdout/stderr, in bytes.
 * This is `Executor`'s own bound for *command output* — file content never goes through it (see
 * `src/file-store.ts`). A caller that needs a different bound (e.g. `grep`) can override it with
 * `ExecOptions.maxCaptureBytes`.
 */
const MAX_CAPTURE_BYTES = 10 * 1024 * 1024;

/**
 * Create an executor that runs commands on the host machine.
 */
export function createExecutor(): Executor {
	return new HostExecutor();
}

/**
 * Thrown instead of a plain `Error` when a command is cut short by timeout or abort. Kept
 * deliberately short (no stdout/stderr in the message) because the caught `Error.message` is what
 * a pi SDK tool-call rejection puts, verbatim and untruncated, into the model's context —
 * `stdout`/`stderr` are still here for a caller (`bash.ts`) that wants to show a truncated tail
 * instead of losing the partial output outright.
 */
export class CommandTerminatedError extends Error {
	readonly stdout: string;
	readonly stderr: string;
	readonly reason: "timeout" | "aborted";
	readonly timeoutSeconds?: number;
	/** True when the in-memory `stdout`/`stderr` here is only the head of a larger stream. */
	readonly captureTruncated: boolean;

	constructor(
		reason: "timeout" | "aborted",
		stdout: string,
		stderr: string,
		timeoutSeconds?: number,
		captureTruncated = false,
	) {
		super(reason === "timeout" ? `Command timed out after ${timeoutSeconds} seconds` : "Command aborted");
		this.name = "CommandTerminatedError";
		this.reason = reason;
		this.stdout = stdout;
		this.stderr = stderr;
		this.timeoutSeconds = timeoutSeconds;
		this.captureTruncated = captureTruncated;
	}
}

export interface ManagedSpawnOptions {
	cwd?: string;
	env?: Record<string, string>;
	/** Absolute path where stdout & stderr are appended directly (mode 0600, SIGPIPE-safe across daemon restarts). */
	spillFile: string;
	/** Atomic exit-code file written by the wrapper shell on natural exit (for cold restart adoption). */
	exitFile: string;
}

export interface ManagedProcess {
	readonly pid: number;
	/** Equal to `pid` on POSIX when `detached: true` created a new session/process group. */
	readonly pgid: number;
	/** Resolves immediately when the child exits in this process lifetime. */
	readonly exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
	/** Terminate the process group (SIGTERM -> graceMs -> SIGKILL). Idempotent. */
	terminate(graceMs?: number): Promise<"terminated" | "already-gone">;
	/** Detach the handle from the Node event loop (`child.unref()`). */
	unref(): void;
}

export interface Executor {
	/**
	 * Execute a bash command
	 */
	exec(command: string, options?: ExecOptions): Promise<ExecResult>;
	/**
	 * Spawn a detached process whose stdout/stderr write directly to `spillFile` (no pipe, so the
	 * child survives daemon restarts without SIGPIPE) while exposing an in-process exit promise
	 * and direct process-group termination for sub-10ms hot-path settlement.
	 */
	spawnManaged?(command: string, options: ManagedSpawnOptions): Promise<ManagedProcess>;
}

export interface ExecOptions {
	timeout?: number;
	signal?: AbortSignal;
	stdin?: string;
	/** Directory to run the command in. Defaults to the daemon's own working directory. */
	cwd?: string;
	/** Extra environment variables merged onto `process.env` for this command. */
	env?: Record<string, string>;
	/** Override the default 10MB in-memory capture cap for this call (spec 044, D6.2). */
	maxCaptureBytes?: number;
	/**
	 * When set, every stdout/stderr byte is also streamed to this path as it arrives, independent
	 * of `maxCaptureBytes` -- so a caller (e.g. `bash`) can offer a genuinely complete "full output"
	 * file even for a command whose captured `ExecResult.stdout`/`stderr` was truncated (spec 044,
	 * D6.3). Best-effort: a stream failure is swallowed, since the capped in-memory result is still
	 * returned either way. Interleaves stdout and stderr in arrival order.
	 */
	spillTo?: string;
}

export interface ExecResult {
	stdout: string;
	stderr: string;
	code: number;
	/** True when `stdout` was cut at the capture cap and does not hold the command's full output. */
	stdoutTruncated?: boolean;
	/** True when `stderr` was cut at the capture cap and does not hold the command's full output. */
	stderrTruncated?: boolean;
}

/** Accumulates raw chunks up to a byte cap without re-copying already-capped data on every event. */
class CappedByteAccumulator {
	private readonly chunks: Buffer[] = [];
	private bytes = 0;
	private capped = false;

	constructor(private readonly maxBytes: number) {}

	push(chunk: Buffer): void {
		if (this.capped) return;
		const room = this.maxBytes - this.bytes;
		if (chunk.length <= room) {
			this.chunks.push(chunk);
			this.bytes += chunk.length;
			if (this.bytes >= this.maxBytes) {
				this.capped = true;
			}
			return;
		}
		if (room > 0) {
			this.chunks.push(chunk.subarray(0, room));
			this.bytes += room;
		}
		this.capped = true;
	}

	get truncated(): boolean {
		return this.capped;
	}

	/** Decode once, at close, rather than per-chunk -- see D6.1: per-chunk `toString()` can split a
	 * multi-byte UTF-8 sequence across chunk boundaries and mint U+FFFD in the middle of valid text. */
	toText(): string {
		return Buffer.concat(this.chunks).toString("utf-8");
	}
}

class HostExecutor implements Executor {
	async exec(command: string, options?: ExecOptions): Promise<ExecResult> {
		return new Promise((resolve, reject) => {
			const child = (() => {
				try {
					return spawn(RESOLVED_SHELL.path, ["-c", command], {
						detached: true,
						stdio: ["pipe", "pipe", "pipe"],
						...(options?.cwd ? { cwd: options.cwd } : {}),
						...(options?.env ? { env: { ...process.env, ...options.env } } : {}),
					});
				} catch (err) {
					reject(err instanceof Error ? err : new Error(String(err)));
					return null;
				}
			})();

			if (!child) {
				return;
			}

			const maxCaptureBytes = options?.maxCaptureBytes ?? MAX_CAPTURE_BYTES;
			const stdoutAcc = new CappedByteAccumulator(maxCaptureBytes);
			const stderrAcc = new CappedByteAccumulator(maxCaptureBytes);
			let timedOut = false;
			let settled = false;

			let spillStream: WriteStream | undefined;
			let spillFailed = false;
			if (options?.spillTo) {
				try {
					spillStream = createWriteStream(options.spillTo, { mode: 0o600 });
					spillStream.on("error", () => {
						spillFailed = true;
					});
				} catch {
					spillFailed = true;
				}
			}
			const spill = (chunk: Buffer) => {
				if (spillStream && !spillFailed) {
					spillStream.write(chunk);
				}
			};

			// Waits for the spill file to actually finish flushing to disk before settling the promise
			// -- `spillStream.end()` alone only *starts* the flush, so a caller that reads the spill
			// path immediately after `exec()` resolves could otherwise race an incomplete write.
			const finalize = (action: () => void) => {
				if (timeoutHandle) clearTimeout(timeoutHandle);
				if (options?.signal) {
					options.signal.removeEventListener("abort", onAbort);
				}
				if (!spillStream) {
					action();
					return;
				}
				const stream = spillStream;
				let settledSpill = false;
				const done = () => {
					if (settledSpill) return;
					settledSpill = true;
					action();
				};
				stream.once("error", done);
				stream.end(done);
			};

			const rejectOnce = (err: Error) => {
				if (settled) return;
				settled = true;
				finalize(() => reject(err));
			};

			const resolveOnce = (result: ExecResult) => {
				if (settled) return;
				settled = true;
				finalize(() => resolve(result));
			};

			const timeoutHandle =
				options?.timeout && options.timeout > 0
					? setTimeout(() => {
							timedOut = true;
							killProcessTree(child.pid!);
						}, options.timeout * 1000)
					: undefined;

			const onAbort = () => {
				if (child.pid) killProcessTree(child.pid);
			};

			if (options?.signal) {
				if (options.signal.aborted) {
					onAbort();
				} else {
					options.signal.addEventListener("abort", onAbort, { once: true });
				}
			}

			// Capped-and-discard rather than "append then re-slice to the cap every chunk": the latter
			// re-copies up to MAX_CAPTURE_BYTES on every single data event once a command is already
			// at the cap, which for a high-output command is many GB of memcpy that blocks the event
			// loop for the whole daemon.
			child.stdout?.on("data", (data: Buffer) => {
				stdoutAcc.push(data);
				spill(data);
			});

			child.stderr?.on("data", (data: Buffer) => {
				stderrAcc.push(data);
				spill(data);
			});

			child.on("error", (err) => {
				rejectOnce(err instanceof Error ? err : new Error(String(err)));
			});

			child.on("close", (code) => {
				const stdout = stdoutAcc.toText();
				const stderr = stderrAcc.toText();

				const captureTruncated = stdoutAcc.truncated || stderrAcc.truncated;

				if (options?.signal?.aborted) {
					rejectOnce(new CommandTerminatedError("aborted", stdout, stderr, undefined, captureTruncated));
					return;
				}

				if (timedOut) {
					rejectOnce(new CommandTerminatedError("timeout", stdout, stderr, options?.timeout, captureTruncated));
					return;
				}

				resolveOnce({
					stdout,
					stderr,
					code: code ?? 0,
					...(stdoutAcc.truncated ? { stdoutTruncated: true } : {}),
					...(stderrAcc.truncated ? { stderrTruncated: true } : {}),
				});
			});

			if (options?.stdin !== undefined) {
				child.stdin?.on("error", (err) => {
					if ((err as NodeJS.ErrnoException).code === "EPIPE") return;
					rejectOnce(err instanceof Error ? err : new Error(String(err)));
				});
				child.stdin?.end(options.stdin);
			} else {
				child.stdin?.end();
			}
		});
	}

	async spawnManaged(command: string, options: ManagedSpawnOptions): Promise<ManagedProcess> {
		mkdirSync(dirname(options.spillFile), { recursive: true });
		const fd = openSync(options.spillFile, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_APPEND, 0o600);
		const exitTmp = `${options.exitFile}.tmp`;
		// Subshell around user command (newline-delimited so trailing `#` comments cannot swallow `)`)
		// writes an atomic exit file on natural exit for cold restart adoption while propagating `$__pc_rc`.
		const wrapped =
			`(\n${command}\n)\n` +
			`__pc_rc=$?; printf '%s\\n' "$__pc_rc" > ${shellEscape(exitTmp)} && mv -f ${shellEscape(exitTmp)} ${shellEscape(options.exitFile)}; exit "$__pc_rc"`;

		let child: ReturnType<typeof spawn>;
		try {
			child = spawn(RESOLVED_SHELL.path, ["-c", wrapped], {
				detached: true,
				stdio: ["ignore", fd, fd],
				...(options.cwd ? { cwd: options.cwd } : {}),
				...(options.env ? { env: { ...process.env, ...options.env } } : {}),
			});
		} finally {
			closeSync(fd);
		}

		let settledExit = false;
		const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
			child.once("exit", (code, signal) => {
				settledExit = true;
				resolve({ code, signal });
			});
			child.once("error", () => {
				settledExit = true;
				resolve({ code: null, signal: null });
			});
		});

		await new Promise<void>((resolve, reject) => {
			child.once("spawn", resolve);
			child.once("error", reject);
		});

		const pid = child.pid;
		if (pid === undefined || !Number.isFinite(pid) || pid <= 0) {
			throw new Error("Managed spawn returned no valid PID");
		}
		// Never hold the daemon's event loop open for detached background jobs.
		child.unref();

		const signalGroup = (sig: NodeJS.Signals): boolean => {
			try {
				process.kill(-pid, sig);
				return true;
			} catch (err) {
				if ((err as NodeJS.ErrnoException).code === "ESRCH") {
					try {
						process.kill(pid, sig);
						return true;
					} catch {
						return false;
					}
				}
				return false;
			}
		};

		const groupAlive = (): boolean => {
			try {
				process.kill(-pid, 0);
				return true;
			} catch {
				return false;
			}
		};

		const waitMs = (ms: number) =>
			new Promise<void>((resolve) => {
				const timer = setTimeout(resolve, ms);
				timer.unref?.();
			});

		return {
			pid,
			pgid: pid,
			exited,
			unref: () => {
				child.unref();
			},
			terminate: async (graceMs = 300) => {
				if (settledExit && !groupAlive()) return "already-gone";
				const sentTerm = signalGroup("SIGTERM");
				if (!sentTerm && settledExit && !groupAlive()) return "already-gone";
				await Promise.race([exited, waitMs(graceMs)]);
				if (settledExit && !groupAlive()) return "terminated";
				signalGroup("SIGKILL");
				await Promise.race([exited, waitMs(500)]);
				return "terminated";
			},
		};
	}
}

function killProcessTree(pid: number): void {
	try {
		process.kill(-pid, "SIGKILL");
	} catch {
		try {
			process.kill(pid, "SIGKILL");
		} catch {
			// Process already dead
		}
	}
}
