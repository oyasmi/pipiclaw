import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
	DAEMON_READY_IPC_TYPE,
	type DaemonProcessProbe,
	inspectDaemon,
	parseDaemonArgs,
	runDaemonCommand,
} from "../src/app/daemon-command.js";
import {
	BootstrapExitError,
	type BootstrapIO,
	type BootstrapPaths,
	printStartupReadySummary,
} from "../src/app/home.js";
import { daemonLockPath, daemonLogPath, webapiSocketPath } from "../src/paths.js";
import { useTempDirs } from "./helpers/fixtures.js";

const createTempDir = useTempDirs("pipiclaw-daemon-cmd-");

function createPaths(): BootstrapPaths {
	const appHomeDir = createTempDir();
	return {
		appName: "pipiclaw",
		appHomeDir,
		workspaceDir: join(appHomeDir, "workspace"),
		configPath: join(appHomeDir, "config.jsonc"),
		authConfigPath: join(appHomeDir, "auth.json"),
		modelsConfigPath: join(appHomeDir, "models.json"),
		eventHistoryPath: join(appHomeDir, "state", "events", "history.jsonl"),
	};
}

function createIO() {
	return { log: vi.fn(), error: vi.fn() } satisfies BootstrapIO;
}

function writeLock(appHomeDir: string, payload: unknown): string {
	const path = daemonLockPath(appHomeDir);
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, typeof payload === "string" ? payload : JSON.stringify(payload), "utf-8");
	return path;
}

function makeProbe(overrides: Partial<DaemonProcessProbe> = {}): DaemonProcessProbe {
	return {
		hostname: () => "local-host",
		isAlive: () => true,
		isZombie: async () => false,
		readStartTime: async () => "Fri Dec  4 09:00:00 2026",
		readCommand: async () => undefined,
		signal: vi.fn(),
		...overrides,
	};
}

class FakeChild extends EventEmitter {
	pid = 43210;
	connected = true;
	disconnected = false;
	unreffed = false;
	disconnect() {
		this.connected = false;
		this.disconnected = true;
	}
	unref() {
		this.unreffed = true;
	}
}

describe("daemon CLI", () => {
	it("parses valid verbs/flags and rejects unsupported flag combinations", () => {
		expect(parseDaemonArgs(["node", "pipiclaw", "start"])).toEqual({ kind: "action", action: "start", force: false });
		expect(parseDaemonArgs(["node", "pipiclaw", "stop", "--force"])).toEqual({
			kind: "action",
			action: "stop",
			force: true,
		});
		expect(parseDaemonArgs(["node", "pipiclaw", "restart", "-f"])).toEqual({
			kind: "action",
			action: "restart",
			force: true,
		});
		expect(parseDaemonArgs(["node", "pipiclaw", "status", "--help"])).toEqual({ kind: "help", action: "status" });
		// --force is meaningless for start/status and must not be silently ignored.
		expect(parseDaemonArgs(["node", "pipiclaw", "start", "--force"])).toMatchObject({
			kind: "error",
			action: "start",
		});
		expect(parseDaemonArgs(["node", "pipiclaw", "status", "--bogus"])).toMatchObject({
			kind: "error",
			action: "status",
		});
	});

	it("classifies daemon.lock safety boundaries: pid reuse, zombie, embedded TUI, foreign host, and legacy locks", async () => {
		const paths = createPaths();
		expect(await inspectDaemon(paths.appHomeDir, makeProbe())).toEqual({ state: "stopped" });

		// OS reused the PID for another process (lstart differs and command is not pipiclaw): must be stale, never running.
		writeLock(paths.appHomeDir, {
			pid: 2001,
			hostname: "local-host",
			acquiredAt: "2026-12-04T08:00:00.000Z",
			token: "tok-reused",
			meta: { mode: "daemon", startTime: "Fri Dec  4 08:00:00 2026" },
		});
		expect(
			await inspectDaemon(
				paths.appHomeDir,
				makeProbe({
					readStartTime: async () => "Fri Dec  4 09:30:00 2026",
					readCommand: async () => "/usr/bin/other-service --port 8080",
				}),
			),
		).toMatchObject({ state: "stale", reason: "pid_reused" });

		// macOS sleep/wake or NTP wall-clock drift (>5s, no Linux startTicks) must NOT classify a live
		// pipiclaw process as stale/pid_reused, and unreadable command lines must fail closed.
		expect(
			await inspectDaemon(
				paths.appHomeDir,
				makeProbe({
					readStartTime: async () => "Fri Dec  4 09:30:00 2026",
					readCommand: async () => "node /opt/homebrew/bin/pipiclaw run",
				}),
			),
		).toMatchObject({ state: "running" });
		expect(
			await inspectDaemon(
				paths.appHomeDir,
				makeProbe({
					readStartTime: async () => "Fri Dec  4 09:30:00 2026",
					readCommand: async () => undefined,
				}),
			),
		).toMatchObject({ state: "unknown_holder", reason: "unverified_process" });

		// Small lstart NTP/WSL2 clock drift (<=5s) must keep a live daemon running, and monotonic startTicks wins.
		expect(
			await inspectDaemon(paths.appHomeDir, makeProbe({ readStartTime: async () => "Fri Dec  4 08:00:03 2026" })),
		).toMatchObject({ state: "running" });
		writeLock(paths.appHomeDir, {
			pid: 2001,
			hostname: "local-host",
			acquiredAt: "2026-12-04T08:00:00.000Z",
			token: "tok-ticks",
			meta: { mode: "daemon", startTime: "Fri Dec  4 08:00:00 2026", startTicks: "123456" },
		});
		expect(
			await inspectDaemon(
				paths.appHomeDir,
				makeProbe({
					readStartTime: async () => "Fri Dec  4 09:30:00 2026",
					readStartTicks: async () => "123456",
				}),
			),
		).toMatchObject({ state: "running" });

		// Container PID 1 must never be misclassified as stale/dead or reclaimed.
		writeLock(paths.appHomeDir, {
			pid: 1,
			hostname: "local-host",
			acquiredAt: "2026-12-04T08:00:00.000Z",
			token: "tok-pid1",
			meta: { mode: "daemon", startTime: "Fri Dec  4 08:00:00 2026" },
		});
		expect(
			await inspectDaemon(paths.appHomeDir, makeProbe({ isAlive: () => false, isPidAlive: () => true })),
		).toMatchObject({ state: "unknown_holder", reason: "init_pid" });

		// Zombie process: must be stale.
		writeLock(paths.appHomeDir, {
			pid: 2001,
			hostname: "local-host",
			acquiredAt: "2026-12-04T08:00:00.000Z",
			token: "tok-reused",
			meta: { mode: "daemon", startTime: "Fri Dec  4 08:00:00 2026" },
		});
		expect(await inspectDaemon(paths.appHomeDir, makeProbe({ isZombie: async () => true }))).toMatchObject({
			state: "stale",
			reason: "zombie",
		});

		// Embedded TUI holding the lock: must be distinct from standalone daemon.
		writeLock(paths.appHomeDir, {
			pid: 2002,
			hostname: "local-host",
			acquiredAt: "2026-12-04T09:00:00.000Z",
			token: "tok-tui",
			meta: { mode: "embedded", startTime: "Fri Dec  4 09:00:00 2026" },
		});
		expect(await inspectDaemon(paths.appHomeDir, makeProbe())).toMatchObject({ state: "embedded" });

		// Different host holding the lock: must refuse local signaling.
		writeLock(paths.appHomeDir, {
			pid: 2003,
			hostname: "other-host",
			acquiredAt: "2026-12-04T09:00:00.000Z",
			token: "tok-remote",
			meta: { mode: "daemon" },
		});
		expect(await inspectDaemon(paths.appHomeDir, makeProbe())).toMatchObject({ state: "foreign_host" });

		// Lock without `meta.mode` falls back to command-line check and refuses unrelated processes.
		writeLock(paths.appHomeDir, {
			pid: 2004,
			hostname: "local-host",
			acquiredAt: "2026-12-04T09:00:00.000Z",
			token: "tok-legacy",
		});
		expect(
			await inspectDaemon(
				paths.appHomeDir,
				makeProbe({ readCommand: async () => "node /usr/local/bin/pipiclaw run" }),
			),
		).toMatchObject({ state: "running" });
		expect(
			await inspectDaemon(
				paths.appHomeDir,
				makeProbe({ readCommand: async () => "node /usr/local/bin/pipiclaw tui" }),
			),
		).toMatchObject({ state: "embedded" });
		expect(
			await inspectDaemon(paths.appHomeDir, makeProbe({ readCommand: async () => "/usr/bin/python3 app.py" })),
		).toMatchObject({ state: "unknown_holder", reason: "unverified_process" });
		// An unrelated Node service whose entrypoint happens to be dist/main.js must not match Pipiclaw.
		expect(
			await inspectDaemon(
				paths.appHomeDir,
				makeProbe({ readCommand: async () => "node /srv/other-app/dist/main.js" }),
			),
		).toMatchObject({ state: "unknown_holder", reason: "unverified_process" });
	});

	it("enforces stop safety, graceful wait timeout, --force SIGKILL escalation, and stale lock cleanup", async () => {
		const paths = createPaths();
		const signal = vi.fn();

		// Embedded TUI lock: `stop` must refuse and never signal.
		writeLock(paths.appHomeDir, {
			pid: 3001,
			hostname: "local-host",
			acquiredAt: "2026-12-04T09:00:00.000Z",
			token: "tok-embedded",
			meta: { mode: "embedded", startTime: "Fri Dec  4 09:00:00 2026" },
		});
		await expect(
			runDaemonCommand(["node", "pipiclaw", "stop"], { paths, io: createIO(), probe: makeProbe({ signal }) }),
		).rejects.toMatchObject({ code: 1 });
		expect(signal).not.toHaveBeenCalled();

		// Running daemon that ignores SIGTERM: normal `stop` fails without SIGKILL; `--force` escalates to SIGKILL.
		let alive = true;
		const lockPath = writeLock(paths.appHomeDir, {
			pid: 3002,
			hostname: "local-host",
			acquiredAt: "2026-12-04T09:00:00.000Z",
			token: "tok-stuck",
			meta: { mode: "daemon", startTime: "Fri Dec  4 09:00:00 2026" },
		});
		const stuckSignal = vi.fn((_pid: number, sig: NodeJS.Signals) => {
			if (sig === "SIGKILL") alive = false;
		});
		const stuckProbe = makeProbe({ isAlive: () => alive, signal: stuckSignal });

		await expect(
			runDaemonCommand(["node", "pipiclaw", "stop"], {
				paths,
				io: createIO(),
				probe: stuckProbe,
				stopGraceMs: 40,
				pollIntervalMs: 10,
				waitingHintMs: 15,
			}),
		).rejects.toBeInstanceOf(BootstrapExitError);
		expect(stuckSignal).toHaveBeenCalledWith(3002, "SIGTERM");
		expect(stuckSignal).not.toHaveBeenCalledWith(3002, "SIGKILL");
		expect(existsSync(lockPath)).toBe(true);

		await runDaemonCommand(["node", "pipiclaw", "stop", "--force"], {
			paths,
			io: createIO(),
			probe: stuckProbe,
			stopForceGraceMs: 30,
			stopKillWaitMs: 200,
			pollIntervalMs: 10,
			waitingHintMs: 100,
		});
		expect(stuckSignal).toHaveBeenCalledWith(3002, "SIGKILL");
		// After SIGKILL, the lingering lock with the same token is safely reclaimed.
		expect(existsSync(lockPath)).toBe(false);

		// Lock with startTime where start ticks/time AND command line are all unverified:
		// must fail closed to `unknown_holder` and `stop --force` must refuse to signal.
		const unverifiedSignal = vi.fn();
		writeLock(paths.appHomeDir, {
			pid: 3004,
			hostname: "local-host",
			acquiredAt: "2026-12-04T09:00:00.000Z",
			token: "tok-unverified",
			meta: { mode: "daemon", startTime: "Fri Dec  4 09:00:00 2026" },
		});
		const unverifiedProbe = makeProbe({
			readStartTicks: async () => undefined,
			readStartTime: async () => undefined,
			readCommand: async () => undefined,
			signal: unverifiedSignal,
		});
		expect(await inspectDaemon(paths.appHomeDir, unverifiedProbe)).toMatchObject({
			state: "unknown_holder",
			reason: "unverified_process",
		});
		await expect(
			runDaemonCommand(["node", "pipiclaw", "stop", "--force"], {
				paths,
				io: createIO(),
				probe: unverifiedProbe,
			}),
		).rejects.toMatchObject({ code: 1 });
		expect(unverifiedSignal).not.toHaveBeenCalled();

		// Stranded `.reclaim` guard blocks stale lock cleanup and must fail loudly naming the guard file.
		const deadLockPath = writeLock(paths.appHomeDir, {
			pid: 3003,
			hostname: "local-host",
			acquiredAt: "2026-12-04T09:00:00.000Z",
			token: "tok-dead",
			meta: { mode: "daemon", startTime: "Fri Dec  4 09:00:00 2026" },
		});
		writeFileSync(`${deadLockPath}.reclaim`, "", "utf-8");
		const reclaimIo = createIO();
		await expect(
			runDaemonCommand(["node", "pipiclaw", "stop"], {
				paths,
				io: reclaimIo,
				probe: makeProbe({ isAlive: () => false }),
			}),
		).rejects.toMatchObject({ code: 1 });
		expect(reclaimIo.error.mock.calls.flat().join("\n")).toContain(".reclaim");
	});

	it("handles start idempotency, ready detachment, and surfaces only new daemon.log lines on startup failure", async () => {
		const paths = createPaths();
		const logPath = daemonLogPath(paths.appHomeDir);
		mkdirSync(dirname(logPath), { recursive: true });
		writeFileSync(logPath, "OLD_LOG_LINE_SHOULD_NOT_APPEAR\n", "utf-8");

		// Startup failure: child writes to daemon.log and exits 1 before sending ready.
		const failIo = createIO();
		await expect(
			runDaemonCommand(["node", "pipiclaw", "start"], {
				paths,
				io: failIo,
				probe: makeProbe(),
				spawnDaemon: () => {
					const child = new FakeChild();
					writeFileSync(logPath, "OLD_LOG_LINE_SHOULD_NOT_APPEAR\nCONFIG_PLACEHOLDER_ERROR\n", "utf-8");
					queueMicrotask(() => child.emit("exit", 1, null));
					return child as unknown as ChildProcess;
				},
			}),
		).rejects.toMatchObject({ code: 1 });
		const errText = failIo.error.mock.calls.flat().join("\n");
		expect(errText).toContain("CONFIG_PLACEHOLDER_ERROR");
		expect(errText).not.toContain("OLD_LOG_LINE_SHOULD_NOT_APPEAR");

		// Successful startup: child sends ready IPC, parent detaches IPC and unrefs child.
		writeFileSync(
			paths.configPath,
			JSON.stringify({
				channels: {
					webapi: { enabled: true, socket: false, tcp: "0.0.0.0:8787", tls: null },
					web: { enabled: true },
				},
			}),
			"utf-8",
		);
		// A leftover socket path must not override an explicitly disabled listener.
		const socketPath = webapiSocketPath(paths.appHomeDir);
		mkdirSync(dirname(socketPath), { recursive: true });
		writeFileSync(socketPath, "");
		let spawnedChild: FakeChild | undefined;
		const okIo = createIO();
		await runDaemonCommand(["node", "pipiclaw", "start"], {
			paths,
			io: okIo,
			probe: makeProbe(),
			spawnDaemon: () => {
				spawnedChild = new FakeChild();
				queueMicrotask(() =>
					spawnedChild?.emit("message", {
						type: DAEMON_READY_IPC_TYPE,
						pid: 43210,
						transports: ["webapi"],
						warnings: ["尚未检测到可用模型凭据"],
					}),
				);
				return spawnedChild as unknown as ChildProcess;
			},
		});
		expect(spawnedChild?.disconnected).toBe(true);
		expect(spawnedChild?.unreffed).toBe(true);
		const startOut = okIo.log.mock.calls.flat().join("\n");
		expect(startOut).toContain("43210");
		expect(startOut).toContain("Web API（TCP 0.0.0.0:8787");
		expect(startOut).toContain("Web Console（http://0.0.0.0:8787/）");
		expect(startOut).not.toContain("127.0.0.1:8787");
		expect(startOut).toContain("尚未检测到可用模型凭据");
		expect(startOut).not.toMatch(/Socket|pipiclaw tui/);

		const foreground = createIO();
		printStartupReadySummary(foreground, paths, ["webapi"]);
		const foregroundOut = foreground.log.mock.calls.flat().join("\n");
		expect(foregroundOut).toContain("http://0.0.0.0:8787/v1");
		expect(foregroundOut).not.toMatch(/Socket|pipiclaw tui/);

		// The socket defaults to enabled when omitted.
		const webapi = { enabled: true, tcp: "[::]:8787", tls: { cert: "/cert.pem", key: "/key.pem" } };
		writeFileSync(paths.configPath, JSON.stringify({ channels: { webapi, web: { enabled: true } } }));
		const local = createIO();
		printStartupReadySummary(local, paths, ["webapi"]);
		const localOut = local.log.mock.calls.flat().join("\n");
		expect(localOut).toContain("https://[::]:8787/v1");
		expect(localOut).toContain("Socket");
		expect(localOut).toContain("pipiclaw tui");

		// Already running: idempotent exit 0 without spawning a second daemon.
		writeLock(paths.appHomeDir, {
			pid: 43210,
			hostname: "local-host",
			acquiredAt: "2026-12-04T09:00:00.000Z",
			token: "tok-live",
			meta: { mode: "daemon", startTime: "Fri Dec  4 09:00:00 2026" },
		});
		const spawnAgain = vi.fn();
		await runDaemonCommand(["node", "pipiclaw", "start"], {
			paths,
			io: createIO(),
			probe: makeProbe(),
			spawnDaemon: spawnAgain,
		});
		expect(spawnAgain).not.toHaveBeenCalled();
	});
});
