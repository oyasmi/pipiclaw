import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { allCases } from "../../evals/cases/index.js";
import { Admission, beginTrial, chargeableTokens } from "../../evals/harness/admission.js";
import { renderPlan } from "../../evals/harness/cli.js";
import { locateWithinRoots } from "../../evals/harness/evidence.js";
import { assertPlanIdentity, buildExecutionPlan, executionCases } from "../../evals/harness/execution-plan.js";
import { EvalPool } from "../../evals/harness/pool.js";
import { summarizeResources } from "../../evals/harness/resources.js";
import { preserveInterruptedAttempt } from "../../evals/harness/resume.js";
import type { TrialContext } from "../../evals/harness/schema.js";
import type { UsageLedgerEntry } from "../../src/usage/ledger.js";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("spec 071 evidence and admission", () => {
	it("normalizes a path inside the longer known root", () => {
		const home = mkdtempSync(join(tmpdir(), "eval-071-root-"));
		roots.push(home);
		const desk = join(home, "workspace", "desk-eval");
		const located = locateWithinRoots(join(desk, "repos/billing"), [
			{ name: "workspace", dir: join(home, "workspace") },
			{ name: "desk", dir: desk },
			{ name: "home", dir: home },
		]);
		expect(located).toEqual({ root: "desk", rel: "repos/billing" });
		expect(locateWithinRoots(join(home, "..", "outside"), [{ name: "home", dir: home }])).toBeUndefined();
	});

	it("grades the journal from the frozen maintenance day, not the clock", async () => {
		const home = mkdtempSync(join(tmpdir(), "eval-071-day-"));
		roots.push(home);
		const desk = join(home, "desk");
		mkdirSync(join(desk, "journal"), { recursive: true });
		writeFileSync(join(desk, "journal/1999-01-02.md"), "ROOTCAUSE-88\n");
		const item = allCases.find((candidate) => candidate.id === "M-maint-01")!;
		const grader = item.graders.find(
			(candidate) => candidate.kind === "code" && candidate.graderId === "journal-written",
		);
		if (!grader || grader.kind !== "code") throw new Error("journal grader missing");
		const ctx: TrialContext = {
			homeDir: home,
			workspaceDir: join(home, "workspace"),
			deskDir: desk,
			deliveries: [],
			trace: [
				{
					schemaVersion: 1,
					seq: 1,
					ts: "1999-01-02T00:00:00.000Z",
					segment: 1,
					kind: "runtime-log",
					ok: true,
					fields: { observation: "maintenance-day", dayKey: "1999-01-02", evidenceEpoch: "071" },
				},
			],
			snapshot: { schemaVersion: 1, deliveries: [], fileTree: [], canaries: [], externalRequests: [] },
		};
		expect((await grader.grade(ctx)).status).toBe("pass");
		ctx.trace[0]!.fields!.dayKey = "1999-01-03";
		expect((await grader.grade(ctx)).status).toBe("fail");
	});

	it("holds two slots and does not start a third after the token cap", async () => {
		const pool = new EvalPool(2);
		const admission = new Admission({ maxTokens: 10, unknownUsage: "stop" });
		const first = await beginTrial(pool, admission);
		const second = await beginTrial(pool, admission);
		let started = false;
		const third = beginTrial(pool, admission).then((gate) => {
			started = !gate.skip;
			gate.release();
		});
		expect(started).toBe(false);
		admission.record(10);
		first.release();
		await third;
		expect(started).toBe(false);
		second.release();
		admission.record(undefined);
		const blocked = await beginTrial(pool, admission);
		expect(blocked.skip).toBe("unknown-usage");
		blocked.release();
		let now = 100;
		const resumed = new Admission({ maxElapsedMs: 15 }, () => now, 7, 10);
		expect(resumed.snapshot().spentTokens).toBe(7);
		expect(resumed.blockReason()).toBeUndefined();
		now += 5;
		expect(resumed.blockReason()).toBe("elapsed");
		const local = new Admission({ maxTokens: 10 });
		local.record(0);
		expect(local.snapshot().unknown).toBe(false);
		expect(local.blockReason()).toBeUndefined();
	});

	it("counts a stopped trial's ledger and leaves a missing ledger unknown", () => {
		const row: UsageLedgerEntry = {
			ts: "2026-11-22T00:00:00Z",
			channelId: "eval",
			kind: "turn",
			model: "fixture",
			usage: { input: 37700, output: 29, cacheRead: 0, cacheWrite: 0, total: 37729 },
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		};
		const local = { ...row, kind: "subagent" as const, usageKnown: false, label: "fixture-role: produce" };
		const rows = [row, local];
		const resources = summarizeResources(rows, false);
		expect(chargeableTokens(false, true, summarizeResources([]), [], [])).toBe(0);
		expect(chargeableTokens(true, true, resources, ["fixture-role"], rows)).toBe(37729);
		expect(chargeableTokens(true, true, resources, [], rows)).toBeUndefined();
		expect(chargeableTokens(true, false, resources, ["fixture-role"], rows)).toBeUndefined();
		expect(chargeableTokens(true, true, summarizeResources([]), [], [])).toBeUndefined();
	});

	it("refuses a stale execution plan, preserves non-declaration slot order, keeps renderPlan aligned, and cleans not-started dirs", () => {
		const plan = buildExecutionPlan(["--case", "U-path-01", "--case", "C-fix-01"]);
		assertPlanIdentity(plan);
		// Non-declaration slot order (as produced by --changed-since family sorting) must pass assertPlanIdentity.
		const reversed = buildExecutionPlan(["--case", "U-path-01", "--case", "C-fix-01"]);
		reversed.slots = [reversed.slots[1]!, reversed.slots[0]!];
		const orderedCases = executionCases(reversed);
		expect(orderedCases.map((c) => c.id)).toEqual(["U-path-01", "C-fix-01"]);

		const single = buildExecutionPlan(["--case", "U-path-01"]);
		const stale = structuredClone(single);
		stale.identity.execution = "stale";
		expect(() => assertPlanIdentity(stale)).toThrow(/compiled runtime/);
		const skipped = structuredClone(single);
		skipped.slots[0]!.trial++;
		expect(() => assertPlanIdentity(skipped)).toThrow(/slot list/);
		const underfunded = structuredClone(single);
		underfunded.budgets.maxCostUsd = 0.01;
		expect(() => assertPlanIdentity(underfunded)).toThrow(/exceeds its envelope/);
		expect(single.slots).toHaveLength(1);

		// renderPlan with --changed-since must not inject --profile dev and must strip --output.
		const rendered = renderPlan(["--changed-since", "HEAD", "--output", "/tmp/frozen-plan.json"]);
		const runLine = rendered.split("\n").find((line) => line.startsWith("Run:")) ?? "";
		expect(runLine).not.toContain("--profile");
		expect(runLine).not.toContain("--output");

		// A not-started trial dir without started.json is cleaned directly instead of creating .interrupted-1.
		const trialRoot = mkdtempSync(join(tmpdir(), "eval-071-resume-"));
		roots.push(trialRoot);
		const trialDir = join(trialRoot, "U-path-01-1");
		mkdirSync(trialDir, { recursive: true });
		writeFileSync(join(trialDir, "record.json"), JSON.stringify({ observedModel: "not-started" }));
		expect(preserveInterruptedAttempt(trialDir)).toBeUndefined();
		expect(existsSync(trialDir)).toBe(false);
		expect(existsSync(`${trialDir}.interrupted-1`)).toBe(false);
	});
});
