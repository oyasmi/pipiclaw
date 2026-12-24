import { execFile } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { isProcessAlive } from "../../../src/shared/host-process.js";
import { cleanupE2ETestHome, createDeterministicHome } from "../../support/setup.js";

const execFileAsync = promisify(execFile);
const MAIN_BIN = fileURLToPath(new URL("../../../dist/main.js", import.meta.url));

async function runCli(homeDir: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
	try {
		const { stdout, stderr } = await execFileAsync(process.execPath, [MAIN_BIN, ...args], {
			env: { ...process.env, PIPICLAW_HOME: homeDir },
			timeout: 30_000,
		});
		return { code: 0, stdout, stderr };
	} catch (error) {
		const err = error as { code?: number; stdout?: string; stderr?: string };
		return {
			code: typeof err.code === "number" ? err.code : 1,
			stdout: err.stdout ?? "",
			stderr: err.stderr ?? "",
		};
	}
}

it("manages a real detached daemon through start, status, restart, and graceful stop", async () => {
	// New cross-module risk: `pipiclaw start|stop|restart|status` spans `main.ts` -> `daemon-command.ts`
	// -> detached child `bootstrap()` -> `state/daemon.lock` metadata & IPC readiness -> `shutdown.ts`.
	// Mutation check (2026-12-04): removing the IPC ready send in `bootstrap.ts` causes `start` to
	// fail on timeout; skipping lock release wait in `stop` makes `restart` hit daemon.lock conflict.
	const home = createDeterministicHome({ mockBaseUrl: "http://127.0.0.1:1/v1" });
	// Offline local-socket-only config: zero network calls across the entire test lifetime.
	const channelPath = join(home.homeDir, "channel.json");
	writeFileSync(
		channelPath,
		JSON.stringify(
			{
				dingtalk: {
					enabled: false,
					clientId: "your-dingtalk-client-id",
					clientSecret: "your-dingtalk-client-secret",
					robotCode: "",
					cardTemplateId: "",
					allowFrom: ["your-dingtalk-staff-id"],
				},
				webapi: { enabled: true, socket: true, tcp: null, keys: [] },
			},
			null,
			2,
		),
	);
	const lockPath = join(home.homeDir, "state", "daemon.lock");
	const logPath = join(home.homeDir, "state", "logs", "daemon.log");
	const sockPath = join(home.homeDir, "state", "webapi", "api.sock");
	let lastPid: number | undefined;
	try {
		// Seed a harmless unknown key in tools.json so `start` proves config diagnostics flow over IPC.
		writeFileSync(join(home.homeDir, "tools.json"), JSON.stringify({ unknownDiagnosticKey: true }), "utf-8");

		// 1. Fresh home starts detached and becomes ready with lock metadata + socket + daemon.log.
		const started = await runCli(home.homeDir, ["start"]);
		expect(started.code, started.stderr).toBe(0);
		expect(started.stdout).toContain("unknownDiagnosticKey");
		expect(existsSync(lockPath)).toBe(true);
		expect(existsSync(logPath)).toBe(true);
		expect(existsSync(sockPath)).toBe(true);
		const firstLock = JSON.parse(readFileSync(lockPath, "utf-8")) as {
			pid: number;
			meta?: { mode?: string; startTime?: string };
		};
		lastPid = firstLock.pid;
		expect(firstLock.meta?.mode).toBe("daemon");
		expect(firstLock.meta?.startTime).toBeTruthy();
		expect(isProcessAlive(firstLock.pid)).toBe(true);

		// 2. Idempotent start keeps the same PID; status reports the live PID.
		const secondStart = await runCli(home.homeDir, ["start"]);
		expect(secondStart.code).toBe(0);
		expect(JSON.parse(readFileSync(lockPath, "utf-8")).pid).toBe(firstLock.pid);

		const status = await runCli(home.homeDir, ["status"]);
		expect(status.code).toBe(0);
		expect(status.stdout).toContain(String(firstLock.pid));

		// 3. Restart waits for the first process to exit and brings up a distinct live PID.
		const restarted = await runCli(home.homeDir, ["restart"]);
		expect(restarted.code, restarted.stderr).toBe(0);
		const secondLock = JSON.parse(readFileSync(lockPath, "utf-8")) as { pid: number };
		lastPid = secondLock.pid;
		expect(secondLock.pid).not.toBe(firstLock.pid);
		expect(isProcessAlive(firstLock.pid)).toBe(false);
		expect(isProcessAlive(secondLock.pid)).toBe(true);

		// 4. Stop sends SIGTERM, waits for clean shutdown, and removes daemon.lock.
		const stopped = await runCli(home.homeDir, ["stop"]);
		expect(stopped.code, stopped.stderr).toBe(0);
		expect(isProcessAlive(secondLock.pid)).toBe(false);
		expect(existsSync(lockPath)).toBe(false);
		lastPid = undefined;

		// 5. Invalid config exits 1 promptly and surfaces the failure reason instead of hanging.
		const cfg = JSON.parse(readFileSync(channelPath, "utf-8")) as {
			dingtalk: { enabled: boolean; clientId: string; clientSecret: string; allowFrom: string[] };
		};
		cfg.dingtalk.enabled = true;
		writeFileSync(channelPath, JSON.stringify(cfg, null, 2));
		const failedStart = await runCli(home.homeDir, ["start"]);
		expect(failedStart.code).toBe(1);
		expect(failedStart.stderr).toContain("daemon.log");
		expect(existsSync(lockPath)).toBe(false);
	} finally {
		if (lastPid && isProcessAlive(lastPid)) {
			try {
				process.kill(lastPid, "SIGKILL");
			} catch {}
		}
		cleanupE2ETestHome(home.homeDir);
	}
});
