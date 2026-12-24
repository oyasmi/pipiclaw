import { basename, dirname } from "node:path";
import { securityLogPath } from "../paths.js";
import { createJsonlAppender, type JsonlAppender } from "../shared/jsonl-appender.js";
import { formatLocalTime } from "../shared/local-time.js";
import type { SecurityConfig, SecurityLogEvent } from "./types.js";

const AUDIT_WRITE_TIMEOUT_MS = 1_000;
const SECURITY_LOG_MAX_SIZE_BYTES = 10 * 1024 * 1024;
const SECURITY_LOG_MAX_ROTATIONS = 5;
const appenders = new Map<string, JsonlAppender>();

/**
 * Resolve the default security audit log path under `<appHomeDir>/state/logs/security.jsonl`.
 * When `appHomeDir` is omitted (e.g. isolated unit fixtures), infer the app home when given a
 * standard `<appHomeDir>/workspace` directory, otherwise stay inside the caller-supplied root.
 */
export function resolveDefaultSecurityLogPath(workspaceDir: string, appHomeDir?: string): string {
	const explicitHome = appHomeDir?.trim();
	const baseDir = explicitHome || (basename(workspaceDir) === "workspace" ? dirname(workspaceDir) : workspaceDir);
	return securityLogPath(baseDir);
}

function getLogPath(workspaceDir: string, config: SecurityConfig, appHomeDir?: string): string {
	return config.audit.logFile?.trim()
		? config.audit.logFile.trim()
		: resolveDefaultSecurityLogPath(workspaceDir, appHomeDir);
}

function getAppender(path: string): JsonlAppender {
	let appender = appenders.get(path);
	if (!appender) {
		appender = createJsonlAppender({
			path,
			maxSizeBytes: SECURITY_LOG_MAX_SIZE_BYTES,
			maxRotations: SECURITY_LOG_MAX_ROTATIONS,
			maxPendingRecords: 4_000,
			maxPendingBytes: 16 * 1024 * 1024,
		});
		appenders.set(path, appender);
	}
	return appender;
}

/** Persist a blocked operation without synchronously stalling the Node event loop. */
export async function logSecurityEvent(
	workspaceDir: string,
	config: SecurityConfig,
	event: SecurityLogEvent,
	appHomeDir?: string,
): Promise<void> {
	// external-agent records a permitted action, not a blocked one: it must not
	// disappear just because the operator only wants blocked-action logging.
	if (!config.audit.logBlocked && event.type !== "external-agent" && event.type !== "webapi-request") return;
	const logPath = getLogPath(workspaceDir, config, appHomeDir);
	if (event.type === "external-agent") {
		// External agents bypass command-guard. Their complete dispatch record is therefore a
		// security gate, not best-effort observability: do not return until it is on disk, and let
		// capacity/permission/I/O failures reject the dispatch before a child can be spawned.
		await getAppender(logPath).appendStrict({ date: formatLocalTime(), ...event });
		return;
	}

	let timer: NodeJS.Timeout | undefined;
	try {
		await Promise.race([
			getAppender(logPath).append({ date: formatLocalTime(), ...event }),
			new Promise<void>((resolve) => {
				timer = setTimeout(resolve, AUDIT_WRITE_TIMEOUT_MS);
				timer.unref?.();
			}),
		]);
	} finally {
		if (timer) clearTimeout(timer);
	}
}

export async function flushSecurityLogs(): Promise<void> {
	await Promise.allSettled([...appenders.values()].map((appender) => appender.flush()));
}
