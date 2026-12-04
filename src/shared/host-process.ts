import { execFile } from "node:child_process";
import { promisify } from "node:util";

/**
 * Stateless host-process operations shared by background jobs and external delegation runs
 * (spec 040, D1): a liveness probe and a process-group kill. Nothing here is job- or run-specific
 * — both callers bring their own persisted pid and decide what "gone" means for their own state
 * machine. `jobs/manager.ts` still probes through its shell `Executor` (its jobs are shell
 * children); this is for callers that spawn argv-direct, detached children of their own (D3/D4).
 */

const execFileAsync = promisify(execFile);

export function isValidSignalPid(pid: unknown): pid is number {
	return typeof pid === "number" && Number.isSafeInteger(pid) && pid > 1;
}

/**
 * A live pid's start time, as `ps` reports it — the only OS-verifiable way to tell a still-running
 * process apart from an unrelated one that later reused the same pid (spec 040, D10.3). `undefined`
 * when the pid is gone or `ps` itself is unavailable; callers must treat that as "cannot verify",
 * never as proof either way.
 */
export async function readProcessStartTime(pid: number): Promise<string | undefined> {
	if (!isValidSignalPid(pid)) return undefined;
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

const CLI_VERSION_PROBE_TIMEOUT_MS = 1_000;
const CLI_VERSION_MAX_CHARS = 200;
const CLI_VERSION_CACHE_TTL_MS = 10 * 60_000;
const cliVersionCache = new Map<string, { value: string | undefined; at: number }>();

/**
 * Best-effort `<executable> --version`, so a run persists which build of the target CLI it ran
 * against (spec 042 D12) — the other half of `parserVersion`'s "adapter drift vs. agent failure"
 * diagnosis. `undefined` on any failure or timeout; this must never block or fail a dispatch over
 * a CLI that does not support `--version`, is slow to start, or fails outright.
 */
export async function probeCliVersion(executable: string, env?: NodeJS.ProcessEnv): Promise<string | undefined> {
	// A CLI's version changes only when someone upgrades it, while a busy channel dispatches the
	// same executable many times an hour — re-spawning `<cli> --version` (a cold Node start for
	// claude/codex) per dispatch bought nothing. A short TTL keeps an upgrade visible soon after.
	const cached = cliVersionCache.get(executable);
	if (cached && Date.now() - cached.at < CLI_VERSION_CACHE_TTL_MS) return cached.value;
	let value: string | undefined;
	try {
		const { stdout } = await execFileAsync(executable, ["--version"], { timeout: CLI_VERSION_PROBE_TIMEOUT_MS, env });
		value = stdout.trim().split("\n")[0]?.slice(0, CLI_VERSION_MAX_CHARS) || undefined;
	} catch {
		value = undefined;
	}
	// Only a real answer is cached: a timeout on a cold start should not hide the version for the TTL.
	if (value) cliVersionCache.set(executable, { value, at: Date.now() });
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
export async function reapProcessGroup(pid: number): Promise<void> {
	if (!isValidSignalPid(pid) || !isProcessGroupAlive(pid)) return;
	await killProcessGroup(pid, REAP_GRACE_MS);
}
