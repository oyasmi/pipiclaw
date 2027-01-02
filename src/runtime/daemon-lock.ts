/**
 * Single-runtime lock acquisition for `state/daemon.lock`.
 *
 * Records host PID, runtime mode, CLI version, OS `lstart`, and (on Linux) monotonic `/proc/<pid>/stat`
 * `starttime` ticks so NTP / WSL2 wall-clock drift never misclassifies a live daemon as a recycled PID.
 */
import { existsSync } from "node:fs";
import { hostname as osHostname } from "node:os";
import { type DaemonRuntimeMode, looksLikePipiclawCommand } from "../app/daemon-command.js";
import { readCliVersion } from "../app/home.js";
import { StartupRefusal } from "../desk/startup-error.js";
import { daemonLockPath } from "../paths.js";
import { acquireFileLock, type FileLockHandle, inspectFileLock, reclaimStaleFileLock } from "../shared/file-lock.js";
import {
	isProcessZombie,
	isValidSignalPid,
	readProcessCommand,
	readProcessStartTicks,
	readProcessStartTime,
	sameProcessStartTime,
} from "../shared/host-process.js";

export type DaemonLockAttempt =
	| { kind: "acquired"; handle: FileLockHandle }
	| { kind: "held"; holder: string; mode?: string; reclaimGuardPath?: string };

export async function tryAcquireDaemonLock(
	appHomeDir: string,
	mode: DaemonRuntimeMode = "daemon",
): Promise<DaemonLockAttempt> {
	const lockPath = daemonLockPath(appHomeDir);
	const [startTime, startTicks] = await Promise.all([
		readProcessStartTime(process.pid),
		readProcessStartTicks(process.pid),
	]);
	const meta: Record<string, string> = {
		mode,
		version: readCliVersion(),
		...(startTime ? { startTime } : {}),
		...(startTicks ? { startTicks } : {}),
	};
	let result = await acquireFileLock(lockPath, { meta });
	if (result.kind === "held" && result.heldBy?.hostname === osHostname() && isValidSignalPid(result.heldBy.pid)) {
		// Detect zombie or OS-recycled PID on this host and reclaim once. Never auto-reclaim PID 1.
		const held = result.heldBy;
		const zombie = await isProcessZombie(held.pid);
		let recycled = false;
		if (!zombie) {
			if (held.meta?.startTicks) {
				const curTicks = await readProcessStartTicks(held.pid);
				recycled = curTicks !== undefined && curTicks !== held.meta.startTicks;
			} else if (held.meta?.startTime) {
				const curStart = await readProcessStartTime(held.pid);
				if (curStart !== undefined && !sameProcessStartTime(held.meta.startTime, curStart)) {
					// On platforms without monotonic `startTicks` (e.g. macOS), sleep/wake or NTP
					// steps can shift `ps lstart` past 5s on a live daemon; confirm command identity
					// before classifying the PID as recycled.
					const cmd = await readProcessCommand(held.pid);
					recycled = cmd !== undefined && looksLikePipiclawCommand(cmd) === undefined;
				}
			}
		}
		if (zombie || recycled) {
			const snap = await inspectFileLock(lockPath);
			if (
				snap.exists &&
				snap.content &&
				snap.content.pid === held.pid &&
				snap.content.acquiredAt === held.acquiredAt
			) {
				if (await reclaimStaleFileLock(lockPath, snap.content.token)) {
					result = await acquireFileLock(lockPath, { meta });
				}
			}
		}
	}
	if (result.kind === "acquired") return result;
	const holderMode = result.heldBy?.meta?.mode;
	const modeLabel = holderMode === "embedded" ? "交互式终端 pipiclaw tui，" : "";
	const guardPath = `${lockPath}.reclaim`;
	return {
		kind: "held",
		holder: result.heldBy
			? `${modeLabel}pid ${result.heldBy.pid}（主机 ${result.heldBy.hostname}，启动于 ${result.heldBy.acquiredAt}）`
			: "另一个进程",
		...(holderMode ? { mode: holderMode } : {}),
		...(existsSync(guardPath) ? { reclaimGuardPath: guardPath } : {}),
	};
}

export async function acquireDaemonLock(appHomeDir: string): Promise<FileLockHandle> {
	const result = await tryAcquireDaemonLock(appHomeDir, "daemon");
	if (result.kind === "acquired") return result.handle;
	const guardHint = result.reclaimGuardPath
		? `\n检测到残留锁回收保护文件 ${result.reclaimGuardPath}；若确认无 Pipiclaw 进程运行，请手动删除该文件后重试。`
		: "";
	if (result.mode === "embedded") {
		throw new StartupRefusal(
			`目录 ${appHomeDir} 已被另一个 Pipiclaw 进程占用（${result.holder}）。\n请先退出该交互式终端会话，再启动后台服务（不要对内嵌终端使用 \`pipiclaw stop\`）。${guardHint}`,
		);
	}
	throw new StartupRefusal(
		`目录 ${appHomeDir} 已被另一个 Pipiclaw 进程占用（${result.holder}）。\n如需与正在运行的服务对话，请直接执行 \`pipiclaw tui\`；如需重启服务，请先停止原进程（\`pipiclaw stop\`，若确认无进程运行可删除锁文件 ${daemonLockPath(appHomeDir)}）。${guardHint}`,
	);
}
