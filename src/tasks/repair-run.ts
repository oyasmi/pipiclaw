import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Executor } from "../executor.js";
import { writeFileAtomically } from "../shared/atomic-file.js";
import { errorMessage } from "../shared/text-utils.js";
import { digest, pinRepair, type RepairFiles, type RepairPlan, readRepairFiles, repairCandidate } from "./repair.js";
import { checkRepair, type RepairCheck } from "./repair-check.js";

export interface RepairProposal {
	plan: RepairPlan;
	files: RepairFiles;
	failures: string[];
	attempt: number;
}

export interface RepairUsage {
	tokens?: number;
	usd?: number;
	estimated?: boolean;
	model?: string;
}

export interface RepairRun {
	plan: RepairPlan;
	dir: string;
	cwd: string;
	executor: Executor;
	attempt: number;
	signal: AbortSignal;
	propose: (input: RepairProposal) => Promise<string>;
	/** The lane supplies usage as soon as a request settles, including invalid model output. */
	usage: RepairUsage;
	allowRetry: () => boolean;
}

interface Attempt {
	startedAt: string;
	elapsedMs: number;
	requested: boolean;
	baseHead: string;
	source: string;
	tests: string[];
	testHash?: string;
	attempt: number;
	baseline?: RepairCheck;
	repeat?: RepairCheck;
	check?: RepairCheck;
	patchHash?: string;
	previousHash?: string;
	usage: RepairUsage;
	outcome: "unknown" | "clean" | "passed" | "rejected" | "retry" | "exhausted" | "unchanged" | "stale";
	reason?: string;
}

export interface RepairDecision {
	outcome: Attempt["outcome"];
	proof: string;
	note: string;
}

const describe: Record<Attempt["outcome"], string> = {
	clean: "基线测试通过，无需修复",
	passed: "候选补丁通过全部指定测试",
	rejected: "候选格式无效或超出范围，未保留补丁",
	unchanged: "未取得新的修复进展，已停止尝试",
	unknown: "无法确认测试或执行结果，已停止尝试",
	stale: "源码版本已变化，已丢弃本轮结果",
	exhausted: "指定测试仍未通过，已停止尝试",
	retry: "候选仍有断言失败，将根据新证据再试一次",
};

async function evaluate(run: RepairRun, record: Attempt): Promise<Attempt["outcome"]> {
	const { plan, executor, cwd, signal, attempt, dir } = run;
	const current = async () => (await pinRepair(executor, cwd, plan, signal)).baseHead === plan.baseHead;
	if (!(await current())) return "stale";
	const files = await readRepairFiles(executor, cwd, plan, signal);
	record.testHash = digest(JSON.stringify(files.tests));
	let source = files.source;
	let failures: string[];
	if (attempt === 1) {
		const first = await checkRepair(executor, cwd, plan, files, signal);
		record.baseline = first;
		if (first.status === "pass") return (await current()) ? "clean" : "stale";
		record.repeat = await checkRepair(executor, cwd, plan, files, signal);
		if (JSON.stringify(record.repeat) !== JSON.stringify(first))
			throw new Error("Baseline failures did not reproduce.");
		failures = first.failures;
	} else {
		const bytes = await readFile(join(dir, "attempt-1.json"));
		if (attempt !== 2 || digest(bytes) !== plan.proof) throw new Error("Missing rework evidence.");
		record.previousHash = plan.proof;
		const previous: Attempt = JSON.parse(bytes.toString());
		source = await readFile(join(dir, "attempt-1.txt"), "utf8");
		if (
			previous.outcome !== "retry" ||
			previous.check?.sourceHash !== digest(source) ||
			previous.testHash !== record.testHash ||
			!previous.baseline
		)
			throw new Error("Rework inputs changed.");
		record.baseline = previous.baseline;
		failures = previous.check.failures;
	}
	signal.throwIfAborted();
	if (!(await current())) return "stale";
	// Keep unrelated tests out of the prompt. The verifier still runs the entire pinned inventory.
	const visible = plan.tests.filter((path) => failures.some((f) => f.startsWith(`/project/${path}#`)));
	if (!visible.length) throw new Error("Missing failure attribution.");
	const selected = attempt === 1 ? visible.slice(0, 1) : visible;
	const tests = Object.fromEntries(selected.map((path) => [path, files.tests[path]!]));
	const examples = failures.filter((f) => selected.some((path) => f.startsWith(`/project/${path}#`)));
	record.requested = true;
	const text = await run.propose({ plan, files: { tests, source }, failures: examples, attempt });
	signal.throwIfAborted();
	let candidate: ReturnType<typeof repairCandidate>;
	try {
		candidate = repairCandidate(text, plan, files, source);
	} catch {
		return "rejected";
	}
	if (!candidate) return "unchanged";
	const check = await checkRepair(executor, cwd, plan, { ...files, source: candidate.source }, signal);
	record.check = check;
	if (check.runner !== record.baseline.runner) throw new Error("Test environment changed.");
	if (JSON.stringify(check.inventory) !== JSON.stringify(record.baseline.inventory))
		throw new Error("Test inventory changed.");
	if (!(await current())) return "stale";
	record.patchHash = digest(candidate.patch);
	if (check.status === "pass") {
		await writeFileAtomically(join(dir, "candidate.patch"), candidate.patch);
		return "passed";
	}
	if (JSON.stringify(check.failures) === JSON.stringify(failures)) return "unchanged";
	if (attempt !== 1 || !run.allowRetry()) return "exhausted";
	await writeFileAtomically(join(dir, "attempt-1.txt"), candidate.source);
	return "retry";
}

export async function runRepairAttempt(run: RepairRun): Promise<RepairDecision> {
	const { dir, plan, attempt } = run;
	const started = Date.now();
	const record: Attempt = {
		startedAt: new Date(started).toISOString(),
		elapsedMs: 0,
		requested: false,
		baseHead: plan.baseHead,
		source: plan.source,
		tests: plan.tests,
		attempt,
		usage: run.usage,
		outcome: "unknown",
	};
	try {
		record.outcome = await evaluate(run, record);
	} catch (error) {
		record.reason = errorMessage(error).slice(0, 500);
	}
	record.elapsedMs = Date.now() - started;
	const bytes = `${JSON.stringify(record, null, 2)}\n`;
	await writeFileAtomically(join(dir, `attempt-${attempt}.json`), bytes);
	if (record.outcome !== "retry") await writeFileAtomically(join(dir, "result.json"), bytes);
	return { outcome: record.outcome, proof: digest(bytes), note: describe[record.outcome] };
}
