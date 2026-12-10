import { spawn } from "node:child_process";
import { describe, expect, it } from "vitest";
import {
	isProcessAlive,
	isProcessGroupAlive,
	isProcessIdAlive,
	isProcessZombie,
	isValidSignalPid,
	killProcessGroup,
	parsePsElapsedCpuMs,
	readProcessStartTicks,
	reapProcessGroup,
	sameProcessStartTime,
	sampleProcessGroupCpuMs,
} from "../src/shared/host-process.js";

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

describe.skipIf(process.platform !== "linux")("host-process (Linux process-group kill)", () => {
	it("killProcessGroup on an already-gone group is a harmless no-op", async () => {
		const child = spawn("true", [], { detached: true });
		await new Promise((resolve) => child.once("exit", resolve));
		await sleep(10);
		await expect(killProcessGroup(child.pid!, 10)).resolves.toBeUndefined();
	});

	// Spec 042, D8: the normal-exit cleanup path should not pay killProcessGroup's grace period on
	// every single run — reapProcessGroup must return immediately (no signal, no wait) when the
	// group is already empty, which is the common case.
	it("reapProcessGroup on an already-empty group returns immediately, without waiting out a grace period", async () => {
		const child = spawn("true", [], { detached: true });
		await new Promise((resolve) => child.once("exit", resolve));
		await sleep(10);
		expect(isProcessGroupAlive(child.pid!)).toBe(false);

		const start = Date.now();
		await reapProcessGroup(child.pid!);
		// killProcessGroup's own grace defaults to 5s; a well-under-that elapsed time proves this
		// path never entered the TERM-then-wait-then-KILL sequence at all.
		expect(Date.now() - start).toBeLessThan(1_000);
	});

	// The rare branch: a descendant outlived its already-exited leader. reapProcessGroup must still
	// terminate it — it degrades to killProcessGroup's own sequence, just off the common hot path.
	// This is also the leader-only liveness regression: the group, not the leader, is probed and killed.
	it("reapProcessGroup terminates a lingering descendant when the group is not actually empty", async () => {
		const leader = spawn("/bin/sh", ["-c", "sleep 2 & exit 0"], { detached: true });
		const pgid = leader.pid!;
		await new Promise((resolve) => leader.once("exit", resolve));
		await sleep(30);
		expect(isProcessGroupAlive(pgid)).toBe(true);
		expect(await sampleProcessGroupCpuMs(pgid)).toBeGreaterThanOrEqual(0);

		await reapProcessGroup(pgid); // resolves only after its own 300ms grace on this branch
		await sleep(30);
		expect(isProcessGroupAlive(pgid)).toBe(false);
	}, 10_000);
});

it("converts Linux and macOS ps CPU times to milliseconds, keeping fractions, and guards invalid signal pids", async () => {
	expect(parsePsElapsedCpuMs("02:15.05")).toBe(135_050);
	expect(parsePsElapsedCpuMs("01:02:03")).toBe(3_723_000);
	expect(parsePsElapsedCpuMs("2-03:04:05.67")).toBe(183_845_670);
	expect(parsePsElapsedCpuMs("02:60")).toBeUndefined();
	for (const bad of [0, 1, -1, -42, Number.NaN, 1.5]) {
		expect(isValidSignalPid(bad)).toBe(false);
		expect(isProcessAlive(bad)).toBe(false);
		expect(isProcessGroupAlive(bad)).toBe(false);
		expect(await isProcessZombie(bad)).toBe(false);
		expect(await sampleProcessGroupCpuMs(bad)).toBeUndefined();
		await expect(killProcessGroup(bad, 1)).resolves.toBeUndefined();
	}
	// Read-only liveness supports container PID 1 while rejecting non-positive/non-integer PIDs.
	expect(isProcessIdAlive(process.pid)).toBe(true);
	expect(isProcessIdAlive(0)).toBe(false);
	expect(isProcessIdAlive(-1)).toBe(false);
	// Small lstart wall-clock drift (NTP/WSL2 btime shift) must not falsely signal PID reuse.
	expect(sameProcessStartTime("Fri Dec  4 09:00:00 2026", "Fri Dec  4 09:00:02 2026")).toBe(true);
	expect(sameProcessStartTime("Fri Dec  4 09:00:00 2026", "Fri Dec  4 09:05:00 2026")).toBe(false);
	if (process.platform === "linux") {
		expect(await readProcessStartTicks(process.pid)).toMatch(/^\d+$/);
	}
});
