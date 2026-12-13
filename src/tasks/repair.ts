import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { applyPatch, createTwoFilesPatch } from "diff";
import type { Executor } from "../executor.js";
import { shellEscape } from "../shared/os.js";
import { RecoverableToolError } from "../shared/recoverable-error.js";
import { isPlainObject } from "../shared/type-guards.js";

export interface RepairInput {
	source: string;
	tests: string[];
}

export interface RepairPlan extends RepairInput {
	baseHead: string;
	/** Digest of the retry evidence or final result, committed with step_end. */
	proof?: string;
}

const sourcePath = /^src\/(?:[\w-]+\/)*[\w.-]+\.[cm]?[jt]s$/;
const testPath = /^test\/(?:[\w-]+\/)*[\w.-]+\.test\.[cm]?[jt]s$/;

export function parseRepairInput(value: unknown): RepairInput {
	if (
		!isPlainObject(value) ||
		typeof value.source !== "string" ||
		!sourcePath.test(value.source) ||
		/\.(test|spec)\./.test(value.source) ||
		!Array.isArray(value.tests) ||
		value.tests.length < 1 ||
		value.tests.length > 8 ||
		!value.tests.every((t) => typeof t === "string" && testPath.test(t))
	) {
		throw new Error("Use a single JS/TS source under src/ and 1–8 Vitest files under test/.");
	}
	return { source: value.source, tests: [...new Set<string>(value.tests)].sort() };
}

export function parseRepairPlan(value: unknown): RepairPlan {
	if (
		!isPlainObject(value) ||
		typeof value.baseHead !== "string" ||
		!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value.baseHead)
	)
		throw new Error("Invalid repair revision.");
	return {
		...parseRepairInput(value),
		baseHead: value.baseHead,
		...(typeof value.proof === "string" ? { proof: value.proof } : {}),
	};
}

export function digest(bytes: string | Buffer): string {
	return createHash("sha256").update(bytes).digest("hex");
}

export function repairId(plan: RepairPlan): string {
	return `repair-${digest(JSON.stringify([plan.baseHead, plan.source, plan.tests])).slice(0, 24)}`;
}

async function git(executor: Executor, cwd: string, args: string[], signal?: AbortSignal) {
	const result = await executor.exec(`git ${args.map(shellEscape).join(" ")}`, {
		cwd,
		timeout: 10,
		signal,
		maxCaptureBytes: 64 * 1024,
	});
	if (result.code !== 0 || result.stdoutTruncated || result.stdout.includes("\0") || result.stdout.includes("\uFFFD"))
		throw new Error("Git input unavailable, binary or too large.");
	return result.stdout;
}

export async function pinRepair(
	executor: Executor,
	cwd: string,
	input: RepairInput,
	signal?: AbortSignal,
): Promise<RepairPlan> {
	if ((await git(executor, cwd, ["rev-parse", "--show-prefix"], signal)).trim())
		throw new Error("Repair requires the desk cwd to be the Git root.");
	const baseHead = (await git(executor, cwd, ["rev-parse", "--verify", "HEAD^{commit}"], signal)).trim();
	return parseRepairPlan({ ...input, baseHead });
}

export interface RepairFiles {
	source: string;
	tests: Record<string, string>;
}

export async function readRepairFiles(
	executor: Executor,
	cwd: string,
	plan: RepairPlan,
	signal: AbortSignal,
): Promise<RepairFiles> {
	const read = async (path: string) => {
		const mode = await git(executor, cwd, ["ls-tree", plan.baseHead, "--", path], signal);
		if (!/^100(644|755) blob /.test(mode)) throw new Error("Repair inputs must be regular tracked files.");
		return git(executor, cwd, ["cat-file", "blob", `${plan.baseHead}:${path}`], signal);
	};
	const source = await read(plan.source);
	const tests: Record<string, string> = {};
	for (const test of plan.tests) tests[test] = await read(test);
	if (Buffer.byteLength(source + Object.values(tests).join("")) > 48000)
		throw new Error("Repair inputs exceed 48 KB.");
	return { source, tests };
}

/** The proposer has no filesystem API. The host alone chooses the destination and constructs the patch. */
export function repairCandidate(text: string, plan: RepairPlan, files: RepairFiles, current: string) {
	const response: unknown = JSON.parse(
		text
			.trim()
			.replace(/^```(?:json)?\s*/, "")
			.replace(/\s*```$/, ""),
	);
	if (
		!isPlainObject(response) ||
		!Array.isArray(response.edits) ||
		Object.keys(response).length !== 1 ||
		response.edits.length > 20
	)
		throw new Error("Invalid edit set.");
	let source = current;
	for (const edit of response.edits) {
		if (
			!isPlainObject(edit) ||
			Object.keys(edit).length !== 2 ||
			typeof edit.oldText !== "string" ||
			typeof edit.newText !== "string" ||
			!edit.oldText ||
			!source.includes(edit.oldText) ||
			source.indexOf(edit.oldText) !== source.lastIndexOf(edit.oldText)
		)
			throw new Error("An edit is ambiguous or out of scope.");
		const { oldText, newText } = edit;
		source = source.replace(oldText, () => newText);
		if (Buffer.byteLength(source) > 64000 || source.includes("\0")) throw new Error("Invalid candidate.");
	}
	if (source === current || source === files.source) return undefined;
	const patch = createTwoFilesPatch(`a/${plan.source}`, `b/${plan.source}`, files.source, source, "", "", {
		context: 3,
	});
	if (applyPatch(files.source, patch) !== source) throw new Error("Patch does not reproduce the candidate.");
	return { source, patch };
}

export async function verifyRepairProof(dir: string, plan: RepairPlan): Promise<void> {
	try {
		const bytes = await readFile(join(dir, "result.json"));
		if (digest(bytes) !== plan.proof) throw new Error();
		const report = JSON.parse(bytes.toString());
		if (
			report.baseHead !== plan.baseHead ||
			report.source !== plan.source ||
			JSON.stringify(report.tests) !== JSON.stringify(plan.tests) ||
			(report.outcome !== "clean" &&
				(report.outcome !== "passed" || report.patchHash !== digest(await readFile(join(dir, "candidate.patch")))))
		)
			throw new Error();
	} catch {
		throw new RecoverableToolError(
			"Repair evidence changed or missing. Discard this result and run a fresh check on a new revision.",
		);
	}
}
