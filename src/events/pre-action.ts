/**
 * Shared deterministic `preAction` command runner for scheduled events (`watcher.ts`) and
 * inbound HTTP triggers (`trigger.ts`).
 */
import type { ExecResult, Executor } from "../executor.js";
import { guardCommand } from "../security/command-guard.js";
import type { SecurityConfig } from "../security/types.js";
import { errorMessage } from "../shared/text-utils.js";
import type { EventAction } from "./types.js";

export type EventPreActionOutcome =
	| { ok: true; stdout: string; exitCode: number; durationMs: number; timeoutMs: number }
	| {
			ok: false;
			kind: "guard_blocked" | "exit_blocked" | "failed";
			reason: string;
			exitCode?: number;
			durationMs: number;
			timeoutMs: number;
	  };

export async function runEventPreAction(input: {
	action: EventAction;
	executor: Executor;
	commandGuardConfig?: SecurityConfig["commandGuard"];
	cwd?: string;
	env?: Record<string, string>;
	defaultTimeoutMs: number;
	maxTimeoutMs?: number;
	onStart?: (timeoutMs: number) => void;
}): Promise<EventPreActionOutcome> {
	const rawTimeout = input.action.timeout ?? input.defaultTimeoutMs;
	const timeoutMs = input.maxTimeoutMs !== undefined ? Math.min(rawTimeout, input.maxTimeoutMs) : rawTimeout;
	const startedAt = Date.now();

	if (input.commandGuardConfig?.enabled) {
		const guard = guardCommand(input.action.command, input.commandGuardConfig);
		if (!guard.allowed) {
			return {
				ok: false,
				kind: "guard_blocked",
				reason: `guard: ${guard.reason ?? "blocked"}`,
				durationMs: Date.now() - startedAt,
				timeoutMs,
			};
		}
	}

	input.onStart?.(timeoutMs);
	const timeoutSeconds = Math.max(1, Math.ceil(timeoutMs / 1_000));
	let execResult: ExecResult;
	try {
		execResult = await input.executor.exec(input.action.command, {
			timeout: timeoutSeconds,
			...(input.cwd ? { cwd: input.cwd } : {}),
			...(input.env ? { env: input.env } : {}),
		});
	} catch (error) {
		return {
			ok: false,
			kind: "failed",
			reason: errorMessage(error),
			durationMs: Date.now() - startedAt,
			timeoutMs,
		};
	}

	const durationMs = Date.now() - startedAt;
	if (execResult.code !== 0) {
		return {
			ok: false,
			kind: "exit_blocked",
			reason: `exit ${execResult.code}`,
			exitCode: execResult.code,
			durationMs,
			timeoutMs,
		};
	}

	return {
		ok: true,
		stdout: execResult.stdout,
		exitCode: execResult.code,
		durationMs,
		timeoutMs,
	};
}
