import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { Executor } from "../executor.js";
import { shellEscape } from "../shared/os.js";
import { isPlainObject } from "../shared/type-guards.js";
import { digest, type RepairFiles, type RepairPlan } from "./repair.js";

export interface RepairCheck {
	status: "pass" | "fail";
	runner: string;
	exitCode: number;
	/** Full test names including their file. Even a green run cannot silently drop a test. */
	inventory: string[];
	failures: string[];
	sourceHash: string;
}

export function parseRepairCheck(
	stdout: string,
	code: number,
	tests: string[],
	source: string,
	runner: string,
): RepairCheck {
	const parsed: unknown = JSON.parse(stdout);
	const invalid = new Error("Incomplete or inconsistent Vitest report.");
	if (!isPlainObject(parsed) || !Array.isArray(parsed.testResults) || parsed.testResults.length !== tests.length)
		throw invalid;
	const expected = new Set(tests.map((p) => `/project/${p}`));
	const inventory: string[] = [];
	const failures: string[] = [];
	for (const suite of parsed.testResults) {
		if (
			!isPlainObject(suite) ||
			typeof suite.name !== "string" ||
			!expected.delete(suite.name) ||
			!Array.isArray(suite.assertionResults) ||
			!suite.assertionResults.length
		)
			throw invalid;
		for (const result of suite.assertionResults) {
			if (!isPlainObject(result) || typeof result.fullName !== "string") throw invalid;
			const key = `${suite.name}#${result.fullName}`;
			inventory.push(key);
			if (result.status === "passed") continue;
			const error = Array.isArray(result.failureMessages) ? result.failureMessages[0] : undefined;
			// A loader error, skipped test or timeout is not evidence of a reproducible assertion.
			if (result.status !== "failed" || typeof error !== "string" || !/^AssertionError\b/.test(error)) throw invalid;
			failures.push(`${key} ${error.split("\n    at ")[0]!.slice(0, 600)}`);
		}
	}
	const pass = failures.length === 0;
	if (
		parsed.success !== pass ||
		code !== (pass ? 0 : 1) ||
		parsed.numTotalTests !== inventory.length ||
		parsed.numFailedTests !== failures.length ||
		parsed.numPassedTests !== inventory.length - failures.length
	)
		throw invalid;
	return {
		runner,
		exitCode: code,
		status: pass ? "pass" : "fail",
		inventory: inventory.sort(),
		failures: failures.sort(),
		sourceHash: digest(source),
	};
}

// Keep reporter output separate from the worker's console. Only this parent writes stdout.
const runVitest = `
const {spawnSync}=require("node:child_process");
const run=spawnSync(process.execPath, ["node_modules/vitest/vitest.mjs","run","--no-cache","--reporter=json","--outputFile=/tmp/report.json","--maxWorkers=1",...process.argv.slice(1)], {stdio:["ignore",2,2]});
process.stdout.write(require("node:fs").readFileSync("/tmp/report.json"));
process.exitCode=run.status??2;
`;

/** A fresh minimal, read-only projection for each run. Never fall back to executing model output on the host. */
export async function checkRepair(
	executor: Executor,
	cwd: string,
	plan: RepairPlan,
	files: RepairFiles,
	signal: AbortSignal,
): Promise<RepairCheck> {
	const modules = await realpath(join(cwd, "node_modules"));
	if (process.platform !== "linux" || basename(modules) !== "node_modules")
		throw new Error("Repair requires Linux, bubblewrap and local Vitest.");
	const dir = await mkdtemp(join(tmpdir(), "pipiclaw-repair-"));
	try {
		for (const path of ["node_modules", ".vitest"]) await mkdir(join(dir, path));
		await writeFile(join(dir, "package.json"), '{"type":"module"}');
		for (const [path, body] of Object.entries({ ...files.tests, [plan.source]: files.source })) {
			await mkdir(dirname(join(dir, path)), { recursive: true });
			await writeFile(join(dir, path), body);
		}
		const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
		const { version } = JSON.parse(await readFile(join(modules, "vitest/package.json"), "utf8"));
		if (typeof version !== "string") throw new Error("Missing Vitest version.");
		const runner = `node=${process.version} vitest=${version} TZ=${tz}`;
		const args = [
			["/usr/bin/bwrap", "--die-with-parent", "--unshare-all", "--clearenv"],
			["--ro-bind", "/usr/lib", "/usr/lib"],
			["--symlink", "usr/lib", "/lib"],
			["--ro-bind-try", "/usr/lib64", "/usr/lib64"],
			["--symlink", "usr/lib64", "/lib64"],
			["--ro-bind", process.execPath, "/bin/node"],
			["--dev", "/dev"],
			["--proc", "/proc"],
			["--tmpfs", "/tmp"],
			["--setenv", "HOME", "/tmp"],
			["--setenv", "PATH", "/bin"],
			["--setenv", "TZ", tz],
			["--ro-bind", dir, "/project"],
			["--tmpfs", "/project/.vitest"],
			["--ro-bind", modules, "/project/node_modules"],
			["--chdir", "/project"],
			["/bin/node", "-e", runVitest, ...plan.tests],
		].flat();
		const result = await executor.exec(args.map(shellEscape).join(" "), {
			cwd,
			timeout: 60,
			signal,
			maxCaptureBytes: 512 * 1024,
		});
		if (result.stdoutTruncated || !result.stdout)
			throw new Error("Sandbox or test runner unavailable. Check bubblewrap and local Vitest.");
		return parseRepairCheck(result.stdout, result.code, plan.tests, files.source, runner);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}
