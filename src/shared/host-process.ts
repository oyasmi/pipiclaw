import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { promisify } from "node:util";

/**
 * Stateless host-process operations shared by background jobs and external delegation runs
 *: a liveness probe and a process-group kill. Nothing here is job- or run-specific
 * — both callers bring their own persisted pid and decide what "gone" means for their own state
 * machine. `jobs/manager.ts` still probes through its shell `Executor` (its jobs are shell
 * children); this is for callers that spawn argv-direct, detached children of their own.
 */

const execFileAsync = promisify(execFile);

export function isValidSignalPid(pid: unknown): pid is number {
	return typeof pid === "number" && Number.isSafeInteger(pid) && pid > 1;
}

/** True for any valid positive OS PID, including container PID 1 (read-only probes only). */
export function isPositivePid(pid: unknown): pid is number {
	return typeof pid === "number" && Number.isSafeInteger(pid) && pid >= 1;
}

/**
 * Read-only liveness check for any positive PID (including container PID 1). Never use this as a
 * guard before sending destructive signals — use {@link isValidSignalPid} / {@link isProcessAlive}.
 */
export function isProcessIdAlive(pid: number): boolean {
	if (!isPositivePid(pid)) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

/**
 * Linux `/proc/<pid>/stat` field 22 (`starttime`, clock ticks since boot): strictly monotonic and
 * immune to NTP / WSL2 wall-clock `btime` drift that can shift `ps -o lstart=` by seconds.
 * Returns `undefined` off Linux or when `/proc/<pid>/stat` is unreadable.
 */
export async function readProcessStartTicks(pid: number): Promise<string | undefined> {
	if (process.platform !== "linux" || !isPositivePid(pid)) return undefined;
	try {
		const raw = await readFile(`/proc/${pid}/stat`, "utf8");
		const endOfComm = raw.lastIndexOf(")");
		if (endOfComm < 0) return undefined;
		const fields = raw
			.slice(endOfComm + 1)
			.trim()
			.split(/\s+/);
		// Field 3 (state) is index 0 after `)`; field 22 (starttime) is index 19.
		const ticks = fields[19];
		return ticks && /^\d+$/.test(ticks) ? ticks : undefined;
	} catch {
		return undefined;
	}
}

const LSTART_DRIFT_TOLERANCE_MS = 5_000;

function parseUtcLstartMs(value: string): number | undefined {
	const trimmed = value.trim();
	if (!trimmed) return undefined;
	const ms = Date.parse(`${trimmed} UTC`);
	return Number.isFinite(ms) ? ms : undefined;
}

/**
 * Compare two `ps -o lstart=` (UTC) timestamps, tolerating small wall-clock / `btime` drift
 * (NTP steps, VM clock sync) without false-positiving a live process as a recycled PID.
 */
export function sameProcessStartTime(
	recorded: string,
	current: string,
	toleranceMs = LSTART_DRIFT_TOLERANCE_MS,
): boolean {
	if (recorded === current) return true;
	const a = parseUtcLstartMs(recorded);
	const b = parseUtcLstartMs(current);
	if (a === undefined || b === undefined) return false;
	return Math.abs(a - b) <= toleranceMs;
}

/**
 * A live pid's start time, as `ps` reports it — the only OS-verifiable way to tell a still-running
 * process apart from an unrelated one that later reused the same pid (spec 040, D10.3). `undefined`
 * when the pid is gone or `ps` itself is unavailable; callers must treat that as "cannot verify",
 * never as proof either way.
 */
export async function readProcessStartTime(pid: number): Promise<string | undefined> {
	if (!isPositivePid(pid)) return undefined;
	try {
		const { stdout } = await execFileAsync("ps", ["-p", String(pid), "-o", "lstart="], {
			timeout: 1_000,
			env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
		});
		const value = stdout.trim();
		return value || undefined;
	} catch {
		return undefined;
	}
}

export async function isProcessZombie(pid: number): Promise<boolean> {
	if (!isValidSignalPid(pid)) return false;
	try {
		const { stdout } = await execFileAsync("ps", ["-p", String(pid), "-o", "stat="], {
			timeout: 1_000,
			env: { ...process.env, LC_ALL: "C" },
		});
		return stdout.trim().startsWith("Z");
	} catch {
		return false;
	}
}

/** Full command line (`ps -o args=`) for `pid`, or `undefined` when unavailable. */
export async function readProcessCommand(pid: number): Promise<string | undefined> {
	if (!isValidSignalPid(pid)) return undefined;
	try {
		const { stdout } = await execFileAsync("ps", ["-p", String(pid), "-o", "args="], {
			timeout: 1_000,
			env: { ...process.env, LC_ALL: "C" },
		});
		const value = stdout.trim();
		return value || undefined;
	} catch {
		return undefined;
	}
}

/** `ps time` on Linux and macOS: [[dd-]hh:]mm:ss[.cc]. */
export function parsePsElapsedCpuMs(time: string): number | undefined {
	const match = /^(?:(?:(\d+)-)?(\d+):)?(\d+):([0-5]\d)(?:\.(\d+))?$/.exec(time);
	if (!match) return undefined;
	const [, days = "0", hours = "0", minutes, seconds, fraction = "0"] = match;
	const ms =
		((Number(days) * 24 + Number(hours)) * 3600 + Number(minutes) * 60 + Number(seconds)) * 1000 +
		Number(`0.${fraction}`) * 1000;
	return Number.isFinite(ms) ? Math.round(ms) : undefined;
}

export async function sampleProcessGroupCpuMs(pgid: number): Promise<number | undefined> {
	if (!isValidSignalPid(pgid)) return undefined;
	try {
		const { stdout } = await execFileAsync("ps", ["axS", "-o", "pgid=,time="], {
			timeout: 1_000,
			env: { ...process.env, LC_ALL: "C" },
		});
		let total: number | undefined;
		for (const line of stdout.split("\n")) {
			const [group, time] = line.trim().split(/\s+/);
			if (Number(group) !== pgid) continue;
			const ms = time === undefined ? undefined : parsePsElapsedCpuMs(time);
			if (ms === undefined) return undefined;
			total = (total ?? 0) + ms;
		}
		return total;
	} catch {
		return undefined;
	}
}

const CLI_VERSION_PROBE_TIMEOUT_MS = 4_000;
const CLI_VERSION_MAX_CHARS = 200;
const CLI_VERSION_CACHE_TTL_MS = 10 * 60_000;
const CLI_VERSION_NEGATIVE_CACHE_TTL_MS = 60_000;
const cliVersionCache = new Map<string, { value: string | undefined; at: number }>();

/**
 * Best-effort `<executable> --version`, so a run persists which build of the target CLI it ran
 * against — the other half of `parserVersion`'s "adapter drift vs. agent failure" diagnosis.
 * `undefined` on any failure or timeout; runs asynchronously and never blocks or fails a dispatch.
 */
export async function probeCliVersion(executable: string, env?: NodeJS.ProcessEnv): Promise<string | undefined> {
	// A CLI's version changes only when upgraded, while a busy channel dispatches the same binary
	// repeatedly. Cache successes for 10 min and failures for 60 s so slow/unsupported wrappers do
	// not spawn failing probes on every dispatch, keyed by executable + PATH to keep env overrides
	// isolated.
	const cacheKey = `${executable}\0${env?.PATH ?? ""}`;
	const cached = cliVersionCache.get(cacheKey);
	if (cached) {
		const ttl = cached.value !== undefined ? CLI_VERSION_CACHE_TTL_MS : CLI_VERSION_NEGATIVE_CACHE_TTL_MS;
		if (Date.now() - cached.at < ttl) return cached.value;
	}
	let value: string | undefined;
	try {
		const { stdout } = await execFileAsync(executable, ["--version"], { timeout: CLI_VERSION_PROBE_TIMEOUT_MS, env });
		value = stdout.trim().split("\n")[0]?.slice(0, CLI_VERSION_MAX_CHARS) || undefined;
	} catch {
		value = undefined;
	}
	cliVersionCache.set(cacheKey, { value, at: Date.now() });
	return value;
}

/** True if `pid` names a live process this user can at least see, without sending a real signal. */
export function isProcessAlive(pid: number): boolean {
	if (!isValidSignalPid(pid)) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		// EPERM: the process exists but belongs to someone else — still alive from our view.
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

/** True if any process in `pid`'s process group is still alive — probes the *group* (`-pid`), not
 *  just the leader, so a leader that already exited while a lingering descendant (e.g. a shell
 *  that forked and returned) is still running is correctly reported as "still something there". */
export function isProcessGroupAlive(pid: number): boolean {
	if (!isValidSignalPid(pid)) return false;
	try {
		process.kill(-pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

/** A zombie cannot write. A failed host probe remains unknown, never evidence of a safe group. */
export async function processGroupQuiescent(pid: number): Promise<boolean> {
	if (!isValidSignalPid(pid)) return true;
	if (!isProcessGroupAlive(pid)) return true;
	try {
		const { stdout } = await execFileAsync("ps", ["-eo", "pgid=,stat="], { timeout: 1_000 });
		return !stdout.split("\n").some((line) => {
			const [group, state] = line.trim().split(/\s+/);
			return Number(group) === pid && !state?.startsWith("Z");
		});
	} catch {
		return false;
	}
}

/**
 * Spec 042 D8: cancel/timeout grace before SIGKILL — long enough for a coding agent CLI to flush
 * its protocol terminal event and buffered output before being force-killed (300ms was rarely
 * enough for that, which is why D1's "keep parsed output on cancel/timeout" fix had little to
 * actually keep). Not used on the normal-exit path below, so it costs nothing on the common case.
 */
const KILL_GRACE_MS = 5_000;
/** Grace for `reapProcessGroup`'s rare non-empty branch — a lingering descendant outliving its
 *  already-exited leader is not the hot path a normal exit takes, so this stays short. */
const REAP_GRACE_MS = 300;

/**
 * SIGTERM the process group, then unconditionally SIGKILL it after `graceMs`. `detached: true` at
 * spawn time makes the child its own process-group leader, so `-pid` reaches it and everything it
 * spawned. The SIGKILL is not gated on a liveness probe first: a dead group simply makes it a
 * harmless ESRCH, caught below — probing first would only add a syscall on the already-rare path
 * where this function is used to actually terminate something (cancel/timeout, not a normal exit).
 */
export async function killProcessGroup(pid: number, graceMs = KILL_GRACE_MS): Promise<void> {
	if (!isValidSignalPid(pid)) return;
	try {
		process.kill(-pid, "SIGTERM");
	} catch {
		return; // Already gone.
	}
	await new Promise((resolve) => setTimeout(resolve, graceMs));
	try {
		process.kill(-pid, "SIGKILL");
	} catch {
		// Already gone.
	}
}

/**
 * Spec 042 D8: cleanup after a *normal* exit, as opposed to `killProcessGroup`'s explicit
 * cancel/timeout termination. The common case — nothing left in the group — returns immediately
 * with no signal and no wait, so a normal settlement no longer pays `killProcessGroup`'s grace
 * period on every single run. The rare case — a descendant outlived its already-exited leader —
 * still needs terminating, so it falls through to the same TERM-then-KILL sequence, just off the
 * hot path and with a short grace since a genuinely finished CLI has nothing left to flush.
 */
export async function reapProcessGroup(pid: number, graceMs = REAP_GRACE_MS): Promise<void> {
	if (!isValidSignalPid(pid) || !isProcessGroupAlive(pid)) return;
	await killProcessGroup(pid, graceMs);
}
