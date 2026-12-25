import type { Executor } from "../executor.js";
import { shellEscape } from "../shared/os.js";
import { KILL_CONFIRMED_GONE, killJob } from "./kill.js";
import type { JobRecord, JobStatus } from "./record.js";

/** Resolve a job's terminal status/exit code, honoring any pending cancel or timeout intent. */
export function resolvePendingTerminal(
	record: JobRecord,
	fallbackStatus: JobStatus,
	fallbackExitCode: number | undefined,
): { status: JobStatus; exitCode: number | undefined } {
	const pending = record.pendingKill;
	record.pendingKill = undefined;
	if (pending === "cancelled") return { status: "cancelled", exitCode: undefined };
	if (pending === "failed") return { status: "failed", exitCode: 124 };
	return { status: fallbackStatus, exitCode: fallbackExitCode };
}

/** Interpret one cold-path probe token and advance pending kills or wall-clock timeouts. */
export async function applyColdProbe(params: {
	executor: Executor;
	record: JobRecord;
	out: string;
	signal?: AbortSignal;
	finish: (record: JobRecord, status: JobStatus, signal?: AbortSignal) => Promise<void>;
	persist: (record: JobRecord) => Promise<void>;
}): Promise<void> {
	const { executor, record, out, signal, finish, persist } = params;
	if (record.status !== "running") return;
	if (out.startsWith("EXIT:")) {
		const rawCode = out.slice("EXIT:".length).trim();
		if (/^-?\d+$/.test(rawCode)) {
			const code = Number.parseInt(rawCode, 10);
			const t = resolvePendingTerminal(record, code === 0 ? "completed" : "failed", code);
			record.exitCode = t.exitCode;
			await finish(record, t.status, signal);
			return;
		}
	} else if (out === "GONE" || out === "DIFFERENT") {
		const t = resolvePendingTerminal(record, "lost", undefined);
		record.exitCode = t.exitCode;
		await finish(record, t.status, signal);
		return;
	}

	if (record.pendingKill) {
		const outcome = await killJob(executor, record, signal);
		if (record.status === "running" && KILL_CONFIRMED_GONE.has(outcome)) {
			const t = resolvePendingTerminal(record, "lost", undefined);
			record.exitCode = t.exitCode;
			await finish(record, t.status, signal);
		}
		return;
	}

	if (Date.now() - record.startedAt > record.timeoutSeconds * 1000) {
		const outcome = await killJob(executor, record, signal);
		if (record.status !== "running") return;
		if (KILL_CONFIRMED_GONE.has(outcome)) {
			const t = resolvePendingTerminal(record, "failed", 124);
			record.exitCode = t.exitCode;
			await finish(record, t.status, signal);
		} else if (!record.pendingKill) {
			record.pendingKill = "failed";
			await persist(record).catch(() => undefined);
		}
	}
}

export async function probeJobs(
	executor: Executor,
	records: JobRecord[],
	signal?: AbortSignal,
): Promise<Map<string, string>> {
	const states = new Map<string, string>();
	if (records.length === 0) {
		return states;
	}
	const script = records
		.map((record) => {
			const id = shellEscape(record.id);
			const exitFile = shellEscape(record.exitFile);
			// Liveness: when the job's start time was captured, require the pid to still report
			// that exact `ps -o lstart=` — a recycled pid then reads as GONE, not ALIVE, so the
			// manager never mistakes an unrelated process for the job. Older records without a
			// captured start time fall back to a bare `kill -0`, the best they can do.
			// `-s`, not `-f`: an existing-but-empty `.exit` file (a torn write) must not count as
			// a finished job. The writer renames a fully-written temp file into place, so `-s`
			// here only ever sees the settled value.
			//
			// Identity liveness is three-state: with a captured start time, `ps` reporting the
			// *same* lstart is ALIVE, a *different* one is DIFFERENT (pid recycled — our process
			// is gone), and `ps` returning nothing while `kill -0` still says alive is UNKNOWN
			// (do not conclude anything — a later probe retries). Legacy records have only
			// `kill -0`: ALIVE / GONE.
			const liveness = record.pidStartedAt
				? `__pc_st="$(LC_ALL=C ps -o stat= -p ${record.pid} 2>/dev/null | tr -d ' ')"; ` +
					`case "$__pc_st" in Z*) printf '%s GONE\\n' ${id};; *) ` +
					`__pc_cur="$(LC_ALL=C TZ=UTC ps -o lstart= -p ${record.pid} 2>/dev/null | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')"; ` +
					`if [ -z "$__pc_cur" ]; then ` +
					`if kill -0 ${record.pid} 2>/dev/null; then printf '%s UNKNOWN\\n' ${id}; else printf '%s GONE\\n' ${id}; fi; ` +
					`elif [ "$__pc_cur" = ${shellEscape(record.pidStartedAt)} ]; then printf '%s ALIVE\\n' ${id}; ` +
					`else printf '%s DIFFERENT\\n' ${id}; fi;; esac`
				: `__pc_st="$(LC_ALL=C ps -o stat= -p ${record.pid} 2>/dev/null | tr -d ' ')"; ` +
					`case "$__pc_st" in Z*) printf '%s GONE\\n' ${id};; *) ` +
					`if kill -0 ${record.pid} 2>/dev/null; then printf '%s ALIVE\\n' ${id}; else printf '%s GONE\\n' ${id}; fi;; esac`;
			return `if [ -s ${exitFile} ]; then printf '%s EXIT:%s\\n' ${id} "$(cat ${exitFile})"; else ${liveness}; fi`;
		})
		.join("\n");
	const probe = await executor.exec(script, { signal });
	for (const line of probe.stdout.split("\n")) {
		const separator = line.indexOf(" ");
		if (separator <= 0) continue;
		states.set(line.slice(0, separator), line.slice(separator + 1).trim());
	}
	return states;
}

export async function probeProcessPgid(executor: Executor, pid: number): Promise<number | undefined> {
	const probed = await executor
		.exec(`LC_ALL=C ps -o pgid= -p ${pid} 2>/dev/null | tr -d ' '`, {})
		.catch(() => undefined);
	const raw = probed?.stdout.trim();
	return raw && /^\d+$/.test(raw) ? Number.parseInt(raw, 10) : undefined;
}
