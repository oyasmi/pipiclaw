import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseScheduledEventContent } from "../src/events/parse.js";
import { createExecutor } from "../src/executor.js";
import { type RepairPlan, repairCandidate } from "../src/tasks/repair.js";
import { parseRepairCheck } from "../src/tasks/repair-check.js";
import { runRepairAttempt } from "../src/tasks/repair-run.js";

const test = "test/page.test.ts";
const plan: RepairPlan = { baseHead: "a".repeat(40), source: "src/page.ts", tests: [test] };
const files = { source: "export const f = n => n+1;\n", tests: { [test]: "" } };
function report(error?: string) {
	const passed = error === undefined;
	return JSON.stringify({
		success: passed,
		numTotalTests: 1,
		numPassedTests: Number(passed),
		numFailedTests: Number(!passed),
		testResults: [
			{
				name: `/project/${test}`,
				assertionResults: [{ fullName: "page", status: passed ? "passed" : "failed", failureMessages: [error] }],
			},
		],
	});
}
describe("repair evidence", () => {
	it("rejects out-of-scope paths, commands, attempts to change tests and ambiguous edits", () => {
		const parse = (repair: object) =>
			parseScheduledEventContent(
				JSON.stringify({ type: "periodic", schedule: "0 1 * * *", channelId: "test", task: { repair } }),
				"test.json",
			);
		for (const invalid of [
			{ source: "../src/page.ts" },
			{ source: test },
			{ tests: [] },
			{ tests: ["/tmp/test.test.ts"] },
			{ command: "true" },
		])
			expect(() => parse({ source: plan.source, tests: [test], ...invalid })).toThrow();
		for (const edit of [
			{ oldText: "n+1", newText: "n", path: test },
			{ oldText: "n", newText: "n+1" },
		])
			expect(() => repairCandidate(JSON.stringify({ edits: [edit] }), plan, files, files.source)).toThrow();
	});
	it("requires complete positive evidence and separates assertion failures from runner failures", () => {
		const parse = (input: string, code = 0) => parseRepairCheck(input, code, [test], files.source, "vitest");
		expect(parse(report()).status).toBe("pass");
		expect(parse(report("AssertionError: wrong"), 1).status).toBe("fail");
		expect(() => parse(report("Error: timeout"), 1)).toThrow();
		expect(() => parse(report(), 1)).toThrow();
		expect(() => parse(report().replace(test, "test/another.test.ts"))).toThrow();
		expect(() => parse(report().replace('"passed"', '"skipped"'))).toThrow();
		expect(() => parse(report().replace('"numTotalTests":1', '"numTotalTests":0'))).toThrow();
	});
	it("records unavailable validation without spending on a fix or writing a patch", async () => {
		const dir = mkdtempSync(join(tmpdir(), "repair-test-"));
		let calls = 0;
		try {
			const result = await runRepairAttempt({
				plan,
				dir,
				cwd: dir,
				attempt: 1,
				executor: createExecutor(),
				signal: AbortSignal.timeout(10000),
				usage: {},
				allowRetry: () => true,
				propose: async () => {
					calls++;
					return "";
				},
			});
			expect(calls).toBe(0);
			expect(result.outcome).toBe("unknown");
			expect(JSON.parse(readFileSync(join(dir, "result.json"), "utf8"))).toMatchObject({
				outcome: "unknown",
				baseHead: plan.baseHead,
			});
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
