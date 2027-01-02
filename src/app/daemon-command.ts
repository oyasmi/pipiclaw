/**
 * Built-in daemon lifecycle CLI (`pipiclaw start|stop|restart|status`): lightweight background
 * process control over the runtime's own `state/daemon.lock`, `SIGTERM` graceful shutdown, and
 * `state/logs/daemon.log`. Keeps foreground `pipiclaw` / `pipiclaw run` unchanged for process
 * supervisors (`systemd`, `pm2`, `supervisor`).
 */
import { type ChildProcess, spawn } from "node:child_process";
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readSync, renameSync, statSync } from "node:fs";
import { hostname as osHostname } from "node:os";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_APP_HOME_DIR, daemonLockPath, daemonLogPath, runtimeLogPath, webapiSocketPath } from "../paths.js";
import { type FileLockSnapshot, inspectFileLock, reclaimStaleFileLock } from "../shared/file-lock.js";
import { formatElapsedZh } from "../shared/format.js";
import {
	isProcessAlive,
	isProcessIdAlive,
	isProcessZombie,
	isValidSignalPid,
	readProcessCommand,
	readProcessStartTicks,
	readProcessStartTime,
	sameProcessStartTime,
} from "../shared/host-process.js";
import { formatLocalTime, parseLocalTime } from "../shared/local-time.js";
import { errorMessage } from "../shared/text-utils.js";
import { isPlainObject } from "../shared/type-guards.js";
import {
	BootstrapExitError,
	type BootstrapIO,
	type BootstrapPaths,
	bootstrapAppHome,
	DEFAULT_BOOTSTRAP_PATHS,
	printBootstrapSummary,
	readChannelSummary,
} from "./home.js";

/** Internal env flag telling `bootstrap()` to report startup readiness over Node IPC once. */
export const DAEMON_START_IPC_ENV = "PIPICLAW_DAEMON_START_IPC";
export const DAEMON_READY_IPC_TYPE = "pipiclaw:daemon:ready";

export type DaemonRuntimeMode = "daemon" | "embedded";

export interface DaemonReadyMessage {
	type: typeof DAEMON_READY_IPC_TYPE;
	pid: number;
	transports: string[];
	warnings?: string[];
}

export type DaemonAction = "start" | "stop" | "restart" | "status";

export type ParsedDaemonArgs =
	| { kind: "action"; action: DaemonAction; force: boolean }
	| { kind: "help"; action: DaemonAction }
	| { kind: "error"; action: DaemonAction; message: string };

export type DaemonInspection =
	| { state: "stopped" }
	| { state: "running"; holder: FileLockSnapshot }
	| { state: "embedded"; holder: FileLockSnapshot }
	| { state: "stale"; holder: FileLockSnapshot; reason: "dead" | "zombie" | "pid_reused" }
	| { state: "foreign_host"; holder: FileLockSnapshot }
	| {
			state: "unknown_holder";
			holder: FileLockSnapshot | undefined;
			reason: "corrupt" | "unverified_process" | "init_pid";
	  };

export interface DaemonProcessProbe {
	hostname: () => string;
	isAlive: (pid: number) => boolean;
	isPidAlive?: (pid: number) => boolean;
	isZombie: (pid: number) => Promise<boolean>;
	readStartTime: (pid: number) => Promise<string | undefined>;
	readStartTicks?: (pid: number) => Promise<string | undefined>;
	readCommand: (pid: number) => Promise<string | undefined>;
	signal: (pid: number, sig: NodeJS.Signals) => void;
}

export interface DaemonCommandOptions {
	paths?: BootstrapPaths;
	io?: BootstrapIO;
	probe?: DaemonProcessProbe;
	/** Entrypoint JS passed to `node <entryPath> run` (defaults to this package's `dist/main.js`). */
	entryPath?: string;
	/** Custom spawner for tests; returns the spawned child process. */
	spawnDaemon?: (params: { entryPath: string; logFd: number; env: NodeJS.ProcessEnv }) => ChildProcess;
	startTimeoutMs?: number;
	stopGraceMs?: number;
	stopForceGraceMs?: number;
	stopKillWaitMs?: number;
	pollIntervalMs?: number;
	waitingHintMs?: number;
}

const DAEMON_LOG_MAX_BYTES = 10 * 1024 * 1024;
const FAILURE_LOG_TAIL_BYTES = 4096;
const FAILURE_LOG_TAIL_LINES = 30;
const DEFAULT_START_TIMEOUT_MS = 30_000;
/** Must exceed `SHUTDOWN_TOTAL_MS` (90s) in `src/runtime/shutdown.ts` so stop/restart never abort OAuth/memory drains. */
const DEFAULT_STOP_GRACE_MS = 95_000;
const DEFAULT_STOP_FORCE_GRACE_MS = 5_000;
const DEFAULT_STOP_KILL_WAIT_MS = 3_000;
const DEFAULT_POLL_INTERVAL_MS = 100;
const DEFAULT_WAITING_HINT_MS = 3_000;
const WAITING_HINT_REPEAT_MS = 15_000;
const LOCK_RELEASE_SETTLE_MS = 500;

const DEFAULT_PROBE: DaemonProcessProbe = {
	hostname: osHostname,
	isAlive: isProcessAlive,
	isPidAlive: isProcessIdAlive,
	isZombie: isProcessZombie,
	readStartTime: readProcessStartTime,
	readStartTicks: readProcessStartTicks,
	readCommand: readProcessCommand,
	signal: (pid, sig) => {
		process.kill(pid, sig);
	},
};

export function isDaemonCommand(command: string | undefined): command is DaemonAction {
	return command === "start" || command === "stop" || command === "restart" || command === "status";
}

export function parseDaemonArgs(argv: string[]): ParsedDaemonArgs {
	const action = argv[2];
	if (!isDaemonCommand(action)) {
		return { kind: "error", action: "status", message: `未知子命令：${action ?? "空"}` };
	}
	const rest = argv.slice(3);
	let force = false;
	for (const arg of rest) {
		if (arg === "--help" || arg === "-h") return { kind: "help", action };
		if ((action === "stop" || action === "restart") && (arg === "--force" || arg === "-f")) {
			force = true;
			continue;
		}
		return { kind: "error", action, message: `未知参数：${arg}` };
	}
	return { kind: "action", action, force };
}

function printHelp(action: DaemonAction, appName: string, io: BootstrapIO): void {
	const lines: Record<DaemonAction, string[]> = {
		start: [
			`用法：${appName} start`,
			"",
			"在后台启动 Pipiclaw 常驻服务（日志写入 state/logs/daemon.log），并等待就绪确认后返回。",
			`如需前台运行（例如交给 systemd / pm2 托管），请使用 \`${appName} run\`。`,
		],
		stop: [
			`用法：${appName} stop [--force]`,
			"",
			"向当前目录对应的后台常驻服务发送 SIGTERM 并等待优雅退出。",
			"  --force, -f   若短时优雅退出未完成，则发送 SIGKILL 强制终止",
		],
		restart: [
			`用法：${appName} restart [--force]`,
			"",
			"依次停止当前后台常驻服务（等待完全退出释放锁）并重新在后台启动。",
			"  --force, -f   停止阶段若短时优雅退出未完成，则发送 SIGKILL 强制终止",
		],
		status: [
			`用法：${appName} status`,
			"",
			"查看当前目录对应的 Pipiclaw 常驻服务运行状态、PID、启动时间与日志路径。",
		],
	};
	for (const line of lines[action]) io.log(line);
}

function fail(io: BootstrapIO, message: string): never {
	io.error(message);
	throw new BootstrapExitError(1);
}

export function looksLikePipiclawCommand(
	cmd: string | undefined,
	entryPath = defaultEntryPath(),
): "daemon" | "embedded" | undefined {
	if (!cmd) return undefined;
	const matchesBinary = /(?:^|[\s/])pipiclaw(?:[\s/]|$)/i.test(cmd) || cmd.includes(entryPath);
	if (!matchesBinary) return undefined;
	return /(?:^|\s)tui(?:\s|$)/.test(cmd) ? "embedded" : "daemon";
}

async function processStartMatches(
	holder: FileLockSnapshot,
	probe: DaemonProcessProbe,
): Promise<"matched" | "ticks_mismatched" | "time_mismatched" | "unverified"> {
	const recordedTicks = holder.meta?.startTicks;
	if (recordedTicks && probe.readStartTicks) {
		const currentTicks = await probe.readStartTicks(holder.pid);
		if (currentTicks !== undefined) return currentTicks === recordedTicks ? "matched" : "ticks_mismatched";
	}
	const recordedStart = holder.meta?.startTime;
	if (recordedStart) {
		const currentStart = await probe.readStartTime(holder.pid);
		if (currentStart !== undefined)
			return sameProcessStartTime(recordedStart, currentStart) ? "matched" : "time_mismatched";
	}
	return "unverified";
}

/** Pure read-only inspection of `state/daemon.lock` and its recorded host process. */
export async function inspectDaemon(
	appHomeDir: string,
	probe: DaemonProcessProbe = DEFAULT_PROBE,
): Promise<DaemonInspection> {
	const lock = await inspectFileLock(daemonLockPath(appHomeDir));
	if (!lock.exists) return { state: "stopped" };
	if (!lock.content) return { state: "unknown_holder", holder: undefined, reason: "corrupt" };

	const holder = lock.content;
	if (holder.hostname !== probe.hostname()) {
		return { state: "foreign_host", holder };
	}
	if (holder.pid === 1) {
		const alive = (probe.isPidAlive ?? isProcessIdAlive)(1);
		return alive
			? { state: "unknown_holder", holder, reason: "init_pid" }
			: { state: "stale", holder, reason: "dead" };
	}
	if (!isValidSignalPid(holder.pid) || !probe.isAlive(holder.pid)) {
		return { state: "stale", holder, reason: "dead" };
	}
	if (await probe.isZombie(holder.pid)) {
		return { state: "stale", holder, reason: "zombie" };
	}

	const startMatch = await processStartMatches(holder, probe);
	if (startMatch === "ticks_mismatched") {
		return { state: "stale", holder, reason: "pid_reused" };
	}

	if (startMatch === "time_mismatched") {
		// Without monotonic Linux `startTicks` (e.g. macOS sleep/wake or NTP wall-clock step),
		// `ps lstart` can drift >5s on a live daemon; confirm command identity before treating
		// the PID as reused.
		const cmd = await probe.readCommand(holder.pid);
		if (cmd === undefined) {
			return { state: "unknown_holder", holder, reason: "unverified_process" };
		}
		const guessed = looksLikePipiclawCommand(cmd);
		if (guessed === undefined) {
			return { state: "stale", holder, reason: "pid_reused" };
		}
		if (holder.meta?.mode === "embedded") return { state: "embedded", holder };
		if (holder.meta?.mode === "daemon") return { state: "running", holder };
		return guessed === "embedded" ? { state: "embedded", holder } : { state: "running", holder };
	}

	if (startMatch === "unverified") {
		const cmd = await probe.readCommand(holder.pid);
		if (cmd === undefined) {
			return { state: "unknown_holder", holder, reason: "unverified_process" };
		}
		const guessed = looksLikePipiclawCommand(cmd);
		if (guessed === undefined) {
			return holder.meta?.mode === "daemon" || holder.meta?.mode === "embedded"
				? { state: "stale", holder, reason: "pid_reused" }
				: { state: "unknown_holder", holder, reason: "unverified_process" };
		}
		if (holder.meta?.mode === "embedded") return { state: "embedded", holder };
		if (holder.meta?.mode === "daemon") return { state: "running", holder };
		return guessed === "embedded" ? { state: "embedded", holder } : { state: "running", holder };
	}

	if (holder.meta?.mode === "embedded") return { state: "embedded", holder };
	if (holder.meta?.mode === "daemon") return { state: "running", holder };

	// Lock written without `meta.mode` (e.g. a daemon started before this upgrade): verify command line.
	const guessed = looksLikePipiclawCommand(await probe.readCommand(holder.pid));
	if (guessed === "embedded") return { state: "embedded", holder };
	if (guessed === "daemon") return { state: "running", holder };
	return { state: "unknown_holder", holder, reason: "unverified_process" };
}

function formatStartedAt(iso: string): { display: string; elapsed?: string } {
	const ms = parseLocalTime(iso);
	if (ms === undefined) return { display: iso };
	return {
		display: formatLocalTime(new Date(ms)),
		elapsed: formatElapsedZh(Math.max(0, Date.now() - ms)),
	};
}

function formatTransportsList(transports: readonly string[]): string {
	const labels: string[] = [];
	if (transports.includes("webapi")) labels.push("Web API");
	if (transports.includes("dingtalk")) labels.push("钉钉");
	for (const name of transports) {
		if (name !== "webapi" && name !== "dingtalk") labels.push(name);
	}
	return labels.join("、") || "无";
}

function summarizeConfiguredTransports(paths: BootstrapPaths) {
	const channels = readChannelSummary(paths.configPath);
	const parts: string[] = [];
	const webapi = channels?.webapi;
	if (webapi) {
		const listeners: string[] = [];
		if (webapi.tcp) listeners.push(`TCP ${webapi.tcp}${webapi.tls ? " (TLS)" : ""}`);
		const socketPresent = webapi.socket && existsSync(webapiSocketPath(paths.appHomeDir));
		if (webapi.tcp && socketPresent) listeners.push("本机 Socket");
		if (!webapi.tcp && webapi.socket) listeners.push(socketPresent ? "本机 Socket 就绪" : "本机 Socket");
		parts.push(listeners.length ? `Web API（${listeners.join(" + ")}）` : "Web API");
		if (webapi.consoleEnabled) {
			parts.push(webapi.baseUrl ? `Web Console（${webapi.baseUrl}/）` : "Web Console");
		}
	}
	if (channels?.dingTalkEnabled) parts.push("钉钉");
	return {
		label: parts.length ? parts.join("、") : undefined,
		socket: webapi?.socket,
		consoleUrl: webapi?.consoleEnabled ? webapi.baseUrl : undefined,
	};
}

function assertActionableHolder(
	inspection: Extract<DaemonInspection, { state: "embedded" | "foreign_host" | "unknown_holder" }>,
	paths: BootstrapPaths,
	action: "start" | "stop" | "restart",
	io: BootstrapIO,
): never {
	const lockPath = daemonLockPath(paths.appHomeDir);
	if (inspection.state === "embedded") {
		const advice =
			action === "start"
				? `请先退出该终端会话，再执行 \`${paths.appName} start\`。`
				: `请直接退出该终端会话，不要使用 \`${paths.appName} stop\` / \`restart\`。`;
		fail(
			io,
			`目录 ${paths.appHomeDir} 当前由交互式终端（${paths.appName} tui，PID ${inspection.holder.pid}）内嵌运行占用，并非独立后台服务。${advice}`,
		);
	}
	if (inspection.state === "foreign_host") {
		fail(
			io,
			`目录 ${paths.appHomeDir} 当前由另一台主机 ${inspection.holder.hostname} 的进程（PID ${inspection.holder.pid}）持有，无法在本机执行 ${action}。`,
		);
	}
	if (inspection.reason === "init_pid") {
		fail(
			io,
			`目录 ${paths.appHomeDir} 当前由容器主进程（PID 1）持有，请通过容器运行时（如 docker stop / restart）管理生命周期，不要执行 \`${paths.appName} ${action}\`。`,
		);
	}
	if (inspection.reason === "corrupt") {
		fail(io, `锁文件 ${lockPath} 内容损坏且无法解析，已拒绝操作。请确认无运行中的 Pipiclaw 进程后手动检查该文件。`);
	}
	fail(
		io,
		`无法确认锁文件 ${lockPath} 记录的进程（PID ${inspection.holder?.pid ?? "未知"}）是否为 Pipiclaw 后台服务，已拒绝操作。请手动核实该进程。`,
	);
}

function isDaemonReadyMessage(value: unknown): value is DaemonReadyMessage {
	if (!isPlainObject(value)) return false;
	if (
		value.type !== DAEMON_READY_IPC_TYPE ||
		typeof value.pid !== "number" ||
		!Array.isArray(value.transports) ||
		!value.transports.every((item) => typeof item === "string")
	) {
		return false;
	}
	if (value.warnings !== undefined) {
		if (!Array.isArray(value.warnings) || !value.warnings.every((item) => typeof item === "string")) {
			return false;
		}
	}
	return true;
}

function rotateLogIfOversized(logPath: string): void {
	try {
		if (existsSync(logPath) && statSync(logPath).size >= DAEMON_LOG_MAX_BYTES) {
			renameSync(logPath, `${logPath}.1`);
		}
	} catch {
		// Best effort: never block daemon start over log rotation.
	}
}

function readNewLogExcerpt(logPath: string, offsetBefore: number): string {
	try {
		const size = statSync(logPath).size;
		if (size <= offsetBefore) return "";
		const start = Math.max(offsetBefore, size - FAILURE_LOG_TAIL_BYTES);
		const length = size - start;
		const buf = Buffer.alloc(length);
		const fd = openSync(logPath, "r");
		try {
			readSync(fd, buf, 0, length, start);
		} finally {
			closeSync(fd);
		}
		let text = buf.toString("utf-8");
		// Drop a potentially mid-character / mid-line prefix when we jumped past `offsetBefore`.
		if (start > offsetBefore) {
			const firstNewline = text.indexOf("\n");
			if (firstNewline >= 0) text = text.slice(firstNewline + 1);
		}
		const lines = text.split(/\r?\n/).filter((line) => line.trim().length > 0);
		return lines.slice(-FAILURE_LOG_TAIL_LINES).join("\n").trim();
	} catch {
		return "";
	}
}

function defaultEntryPath(): string {
	return fileURLToPath(new URL("../main.js", import.meta.url));
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

async function isSameLiveProcess(holder: FileLockSnapshot, probe: DaemonProcessProbe): Promise<boolean> {
	if (!isValidSignalPid(holder.pid) || !probe.isAlive(holder.pid)) return false;
	if (await probe.isZombie(holder.pid)) return false;
	const startMatch = await processStartMatches(holder, probe);
	if (startMatch === "matched") return true;
	if (startMatch === "ticks_mismatched") return false;
	return looksLikePipiclawCommand(await probe.readCommand(holder.pid)) !== undefined;
}

async function waitUntilProcessExits(
	holder: FileLockSnapshot,
	probe: DaemonProcessProbe,
	timeoutMs: number,
	pollIntervalMs: number,
	onWaiting?: () => void,
	waitingHintMs = DEFAULT_WAITING_HINT_MS,
): Promise<boolean> {
	const startedAt = Date.now();
	const deadline = startedAt + timeoutMs;
	let nextHintAt = startedAt + waitingHintMs;
	for (;;) {
		if (!(await isSameLiveProcess(holder, probe))) return true;
		const now = Date.now();
		if (now >= deadline) return false;
		if (onWaiting && now >= nextHintAt) {
			onWaiting();
			nextHintAt = now + WAITING_HINT_REPEAT_MS;
		}
		await sleep(Math.min(pollIntervalMs, deadline - now));
	}
}

function failIfReclaimGuardStranded(lockPath: string, io: BootstrapIO): void {
	const guardPath = `${lockPath}.reclaim`;
	if (existsSync(guardPath)) {
		fail(
			io,
			`无法自动回收残留锁：检测到锁回收保护文件 ${guardPath}。请确认无运行中的 Pipiclaw 进程后，手动删除该文件再重试。`,
		);
	}
}

function tightenFileMode(path: string, mode: number): void {
	try {
		if ((statSync(path).mode & 0o077) !== 0) chmodSync(path, mode);
	} catch {
		// Best effort.
	}
}

async function waitForLockClearOrReclaim(
	lockPath: string,
	expectedToken: string,
	pollIntervalMs: number,
): Promise<void> {
	const deadline = Date.now() + LOCK_RELEASE_SETTLE_MS;
	for (;;) {
		const snap = await inspectFileLock(lockPath);
		if (!snap.exists || snap.content?.token !== expectedToken) return;
		if (Date.now() >= deadline) {
			await reclaimStaleFileLock(lockPath, expectedToken).catch(() => false);
			return;
		}
		await sleep(Math.min(pollIntervalMs, deadline - Date.now()));
	}
}

async function runStart(paths: BootstrapPaths, io: BootstrapIO, options: DaemonCommandOptions): Promise<void> {
	const probe = options.probe ?? DEFAULT_PROBE;
	const lockPath = daemonLockPath(paths.appHomeDir);
	const inspection = await inspectDaemon(paths.appHomeDir, probe);

	if (inspection.state === "running") {
		const started = formatStartedAt(inspection.holder.acquiredAt);
		io.log(
			`Pipiclaw 服务已在运行（PID ${inspection.holder.pid}，启动于 ${started.display}${started.elapsed ? `，已运行 ${started.elapsed}` : ""}）。`,
		);
		return;
	}
	if (
		inspection.state === "embedded" ||
		inspection.state === "foreign_host" ||
		inspection.state === "unknown_holder"
	) {
		assertActionableHolder(inspection, paths, "start", io);
	}
	if (inspection.state === "stale") {
		const cleaned = await reclaimStaleFileLock(lockPath, inspection.holder.token).catch(() => false);
		if (!cleaned) failIfReclaimGuardStranded(lockPath, io);
	}

	// Bootstrap app home in the parent process before creating `state/logs/daemon.log` so
	// first-run summary and interactive model onboarding appear directly on the user's terminal.
	const boot = bootstrapAppHome(paths);
	printBootstrapSummary(boot, io, paths);
	if (io === console && process.stdin.isTTY === true && process.stderr.isTTY === true && !options.spawnDaemon) {
		const { ensureModelOnboarding } = await import("./auth-command.js");
		await ensureModelOnboarding({ paths, io, interactive: true });
	}

	const logPath = daemonLogPath(paths.appHomeDir);
	mkdirSync(dirname(logPath), { recursive: true, mode: 0o700 });
	rotateLogIfOversized(logPath);
	const offsetBefore = existsSync(logPath) ? statSync(logPath).size : 0;

	const entryPath = options.entryPath ?? defaultEntryPath();
	const env: NodeJS.ProcessEnv = {
		...process.env,
		[DAEMON_START_IPC_ENV]: "1",
		...(paths.appHomeDir !== DEFAULT_APP_HOME_DIR || process.env.PIPICLAW_HOME !== undefined
			? { PIPICLAW_HOME: paths.appHomeDir }
			: {}),
	};

	const logFd = openSync(logPath, "a", 0o600);
	tightenFileMode(logPath, 0o600);
	let child: ChildProcess;
	try {
		child = options.spawnDaemon
			? options.spawnDaemon({ entryPath, logFd, env })
			: spawn(process.execPath, [entryPath, "run"], {
					detached: true,
					stdio: ["ignore", logFd, logFd, "ipc"],
					env,
				});
	} finally {
		closeSync(logFd);
	}

	const startTimeoutMs = options.startTimeoutMs ?? DEFAULT_START_TIMEOUT_MS;
	const outcome = await new Promise<
		| { kind: "ready"; msg: DaemonReadyMessage }
		| { kind: "exit"; code: number | null; signal: NodeJS.Signals | null }
		| { kind: "error"; error: Error }
		| { kind: "timeout" }
	>((resolve) => {
		let settled = false;
		const finish = (
			result:
				| { kind: "ready"; msg: DaemonReadyMessage }
				| { kind: "exit"; code: number | null; signal: NodeJS.Signals | null }
				| { kind: "error"; error: Error }
				| { kind: "timeout" },
		) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			child.off("message", onMessage);
			child.off("exit", onExit);
			child.off("error", onError);
			resolve(result);
		};

		const onMessage = (message: unknown) => {
			if (isDaemonReadyMessage(message)) finish({ kind: "ready", msg: message });
		};
		const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
			finish({ kind: "exit", code, signal });
		};
		const onError = (error: Error) => {
			finish({ kind: "error", error });
		};

		const timer = setTimeout(() => finish({ kind: "timeout" }), startTimeoutMs);
		child.on("message", onMessage);
		child.once("exit", onExit);
		child.once("error", onError);
	});

	const detachChildIpc = () => {
		// Retain a no-op error listener so any late IPC disconnect error never becomes uncaught.
		child.on("error", () => {});
		try {
			if (child.connected) child.disconnect();
		} catch {
			// Best effort: child may have already disconnected on its side.
		}
		child.unref();
	};

	if (outcome.kind === "ready") {
		detachChildIpc();
		io.log(`✅ Pipiclaw 服务已在后台启动（PID ${outcome.msg.pid}）`);
		const transports = summarizeConfiguredTransports(paths);
		io.log(`  - 渠道：${transports.label ?? formatTransportsList(outcome.msg.transports)}`);
		if (transports.consoleUrl && outcome.msg.transports.includes("webapi")) {
			io.log(`  - Web 工作台：${transports.consoleUrl}/`);
		}
		io.log(`  - 配置目录：${paths.appHomeDir}`);
		io.log(`  - 标准日志：${logPath}`);
		io.log(`  - 运行日志：${runtimeLogPath(paths.appHomeDir)}`);
		if (transports.socket && outcome.msg.transports.includes("webapi")) io.log(`  - 立即对话：${paths.appName} tui`);
		for (const warning of outcome.msg.warnings ?? []) {
			io.log(`  - ⚠️ ${warning}`);
		}
		return;
	}

	if (outcome.kind === "error") {
		fail(io, `❌ 无法拉起 Pipiclaw 后台进程：${errorMessage(outcome.error)}`);
	}

	if (outcome.kind === "exit") {
		const excerpt = readNewLogExcerpt(logPath, offsetBefore);
		const reason = outcome.code !== null ? `退出码 ${outcome.code}` : `信号 ${outcome.signal ?? "未知"}`;
		io.error(`❌ Pipiclaw 服务启动失败（${reason}）。`);
		if (excerpt) {
			io.error("");
			io.error(excerpt);
			io.error("");
		}
		io.error(`完整日志：${logPath}`);
		throw new BootstrapExitError(1);
	}

	detachChildIpc();
	fail(
		io,
		`⚠️ 等待 Pipiclaw 服务就绪超时（PID ${child.pid ?? "未知"}，已等待 ${Math.round(startTimeoutMs / 1000)} 秒）。服务可能仍在启动，请执行 \`${paths.appName} status\` 确认或查看日志：${logPath}`,
	);
}

async function runStop(
	paths: BootstrapPaths,
	io: BootstrapIO,
	force: boolean,
	options: DaemonCommandOptions,
): Promise<void> {
	const probe = options.probe ?? DEFAULT_PROBE;
	const lockPath = daemonLockPath(paths.appHomeDir);
	const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
	const waitingHintMs = options.waitingHintMs ?? DEFAULT_WAITING_HINT_MS;
	const inspection = await inspectDaemon(paths.appHomeDir, probe);

	if (inspection.state === "stopped") {
		io.log("Pipiclaw 服务未运行。");
		return;
	}
	if (inspection.state === "stale") {
		const cleaned = await reclaimStaleFileLock(lockPath, inspection.holder.token).catch(() => false);
		if (!cleaned) failIfReclaimGuardStranded(lockPath, io);
		io.log(
			cleaned
				? `Pipiclaw 服务未运行（已清理残留锁文件，原 PID ${inspection.holder.pid}）。`
				: "Pipiclaw 服务未运行。",
		);
		return;
	}
	if (
		inspection.state === "embedded" ||
		inspection.state === "foreign_host" ||
		inspection.state === "unknown_holder"
	) {
		assertActionableHolder(inspection, paths, "stop", io);
	}

	const holder = inspection.holder;
	if (!(await isSameLiveProcess(holder, probe))) {
		await reclaimStaleFileLock(lockPath, holder.token).catch(() => false);
		io.log(`Pipiclaw 服务已退出（PID ${holder.pid}）。`);
		return;
	}

	try {
		probe.signal(holder.pid, "SIGTERM");
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ESRCH") {
			await waitForLockClearOrReclaim(lockPath, holder.token, pollIntervalMs);
			io.log(`✅ Pipiclaw 服务已停止（PID ${holder.pid}）。`);
			return;
		}
		if (code === "EPERM") {
			fail(io, `无权限向进程 PID ${holder.pid} 发送终止信号，请使用启动该服务的系统账号执行停止操作。`);
		}
		fail(io, `向进程 PID ${holder.pid} 发送 SIGTERM 失败：${errorMessage(error)}`);
	}

	const graceMs = force
		? (options.stopForceGraceMs ?? DEFAULT_STOP_FORCE_GRACE_MS)
		: (options.stopGraceMs ?? DEFAULT_STOP_GRACE_MS);

	let exited = await waitUntilProcessExits(
		holder,
		probe,
		graceMs,
		pollIntervalMs,
		() => io.log(`正在等待 Pipiclaw 服务优雅退出（PID ${holder.pid}）...`),
		waitingHintMs,
	);

	if (!exited && force) {
		if (await isSameLiveProcess(holder, probe)) {
			io.log(`优雅退出超时，正在强制终止（SIGKILL，PID ${holder.pid}）...`);
			try {
				probe.signal(holder.pid, "SIGKILL");
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ESRCH") {
					fail(io, `向进程 PID ${holder.pid} 发送 SIGKILL 失败：${errorMessage(error)}`);
				}
			}
			exited = await waitUntilProcessExits(
				holder,
				probe,
				options.stopKillWaitMs ?? DEFAULT_STOP_KILL_WAIT_MS,
				pollIntervalMs,
			);
		} else {
			exited = true;
		}
	}

	if (!exited) {
		const hint = force
			? `进程 PID ${holder.pid} 在 SIGKILL 后仍未退出，请手动检查系统进程状态。`
			: `等待 Pipiclaw 服务优雅退出超时（PID ${holder.pid}，已等待 ${Math.round(graceMs / 1000)} 秒）。服务可能仍在收尾；可稍后执行 \`${paths.appName} status\` 确认，或执行 \`${paths.appName} stop --force\` 强制终止。`;
		fail(io, hint);
	}

	await waitForLockClearOrReclaim(lockPath, holder.token, pollIntervalMs);
	io.log(`✅ Pipiclaw 服务已停止（PID ${holder.pid}）。`);
}

async function runRestart(
	paths: BootstrapPaths,
	io: BootstrapIO,
	force: boolean,
	options: DaemonCommandOptions,
): Promise<void> {
	const probe = options.probe ?? DEFAULT_PROBE;
	const inspection = await inspectDaemon(paths.appHomeDir, probe);
	if (
		inspection.state === "embedded" ||
		inspection.state === "foreign_host" ||
		inspection.state === "unknown_holder"
	) {
		assertActionableHolder(inspection, paths, "restart", io);
	}
	if (inspection.state === "running" || inspection.state === "stale") {
		await runStop(paths, io, force, options);
	}
	await runStart(paths, io, options);
}

async function runStatus(paths: BootstrapPaths, io: BootstrapIO, options: DaemonCommandOptions): Promise<void> {
	const probe = options.probe ?? DEFAULT_PROBE;
	const inspection = await inspectDaemon(paths.appHomeDir, probe);
	const lockPath = daemonLockPath(paths.appHomeDir);

	if (inspection.state === "running") {
		const started = formatStartedAt(inspection.holder.acquiredAt);
		const transports = summarizeConfiguredTransports(paths);
		io.log("Pipiclaw 服务：运行中");
		io.log(`  - PID：${inspection.holder.pid}`);
		if (inspection.holder.meta?.version) io.log(`  - 版本：${inspection.holder.meta.version}`);
		io.log(`  - 启动时间：${started.display}${started.elapsed ? `（已运行 ${started.elapsed}）` : ""}`);
		io.log(`  - 配置目录：${paths.appHomeDir}`);
		if (transports.label) io.log(`  - 渠道：${transports.label}`);
		if (transports.consoleUrl) io.log(`  - Web 工作台：${transports.consoleUrl}/`);
		io.log(`  - 标准日志：${daemonLogPath(paths.appHomeDir)}`);
		io.log(`  - 运行日志：${runtimeLogPath(paths.appHomeDir)}`);
		return;
	}

	if (inspection.state === "stopped") {
		io.log("Pipiclaw 服务：未运行");
		io.log(`  - 配置目录：${paths.appHomeDir}`);
		io.log(`  - 启动命令：${paths.appName} start（后台）或 ${paths.appName} run（前台）`);
		return;
	}

	if (inspection.state === "embedded") {
		const started = formatStartedAt(inspection.holder.acquiredAt);
		io.log(`Pipiclaw 服务：未运行独立后台服务（当前由交互式终端 ${paths.appName} tui 内嵌运行）`);
		io.log(`  - PID：${inspection.holder.pid}`);
		if (inspection.holder.meta?.version) io.log(`  - 版本：${inspection.holder.meta.version}`);
		io.log(`  - 启动时间：${started.display}${started.elapsed ? `（已运行 ${started.elapsed}）` : ""}`);
		io.log(`  - 配置目录：${paths.appHomeDir}`);
		return;
	}

	if (inspection.state === "stale") {
		const reasonLabel =
			inspection.reason === "pid_reused"
				? "原进程已退出，PID 已被其他进程复用"
				: inspection.reason === "zombie"
					? "原进程已处于僵尸状态"
					: "原进程已退出";
		io.log("Pipiclaw 服务：未运行（检测到残留锁文件）");
		io.log(`  - 原 PID：${inspection.holder.pid}（${reasonLabel}）`);
		io.log(`  - 锁文件：${lockPath}`);
		const guardPath = `${lockPath}.reclaim`;
		if (existsSync(guardPath)) {
			io.log(`  - 回收保护文件：${guardPath}（确认无进程运行后需手动删除）`);
		} else {
			io.log(`  - 下一步：直接执行 \`${paths.appName} start\`（会自动回收）或 \`${paths.appName} stop\` 清理`);
		}
		return;
	}

	if (inspection.state === "foreign_host") {
		const started = formatStartedAt(inspection.holder.acquiredAt);
		io.log("Pipiclaw 服务：由其他主机持有锁");
		io.log(`  - 主机：${inspection.holder.hostname}（PID ${inspection.holder.pid}）`);
		io.log(`  - 启动时间：${started.display}${started.elapsed ? `（已运行 ${started.elapsed}）` : ""}`);
		io.log(`  - 锁文件：${lockPath}`);
		return;
	}

	if (inspection.reason === "init_pid") {
		io.log("Pipiclaw 服务：由容器主进程运行中（PID 1）");
		if (inspection.holder?.meta?.version) io.log(`  - 版本：${inspection.holder.meta.version}`);
		if (inspection.holder) {
			const started = formatStartedAt(inspection.holder.acquiredAt);
			io.log(`  - 启动时间：${started.display}${started.elapsed ? `（已运行 ${started.elapsed}）` : ""}`);
		}
		io.log(`  - 配置目录：${paths.appHomeDir}`);
		io.log("  - 提示：请通过容器运行时管理该进程的停止与重启");
		return;
	}

	io.log("Pipiclaw 服务：锁状态异常（无法确认持锁进程）");
	if (inspection.holder) io.log(`  - 记录 PID：${inspection.holder.pid}`);
	io.log(`  - 锁文件：${lockPath}`);
}

export async function runDaemonCommand(argv: string[], options: DaemonCommandOptions = {}): Promise<void> {
	const paths = options.paths ?? DEFAULT_BOOTSTRAP_PATHS;
	const io = options.io ?? console;
	const parsed = parseDaemonArgs(argv);

	if (parsed.kind === "help") {
		printHelp(parsed.action, paths.appName, io);
		return;
	}
	if (parsed.kind === "error") {
		io.error(parsed.message);
		io.error(`运行 \`${paths.appName} ${parsed.action} --help\` 查看用法。`);
		throw new BootstrapExitError(1);
	}

	if (parsed.action === "start") return runStart(paths, io, options);
	if (parsed.action === "stop") return runStop(paths, io, parsed.force, options);
	if (parsed.action === "restart") return runRestart(paths, io, parsed.force, options);
	return runStatus(paths, io, options);
}
