import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { applyPatch } from "diff";
import { expect, it } from "vitest";
import { createExecutor } from "../../../src/executor.js";
import { createTaskDocument } from "../../../src/tasks/create.js";
import { verifyRepairProof } from "../../../src/tasks/repair.js";
import { checkRepair } from "../../../src/tasks/repair-check.js";
import { readStoredTask } from "../../../src/tasks/store.js";
import { getUsageLedger } from "../../../src/usage/ledger.js";
import { original, seed, supported } from "../../support/repair.js";
import { createRuntimeHarness } from "../../support/runtime-harness.js";
import { canRunE2E } from "../../support/setup.js";
import { waitFor } from "../helpers/wait.js";

// Separate invocations keep the comparison arm from seeing the other's artifacts or memory.
const standard = process.env.PIPICLAW_REPAIR_CONTROL === "1";
it.skipIf(!supported || !canRunE2E())(
	`real model repairs a committed defect with ${standard ? "standard task" : "automatic repair"} and passes a held-out check`,
	async () => {
		const h = await createRuntimeHarness({ startServices: true });
		try {
			const { plan, id: repairId } = seed(h.deskDir);
			const id = standard ? "control" : repairId;
			const since = new Date();
			const before = Object.fromEntries(
				plan.tests.map((path) => [path, readFileSync(join(h.deskDir, path), "utf8")]),
			);
			const dir = join(h.deskDir, "work", id);
			const cfg = JSON.parse(readFileSync(join(h.homeDir, "config.jsonc"), "utf8")) as {
				model?: { default?: string };
			};
			const settings = { model: cfg.model?.default ?? "" };
			await createTaskDocument({
				deskDir: h.deskDir,
				id,
				channel: h.channelId,
				origin: "repair",
				repair: standard ? undefined : plan,
				input: {
					title: "Repair",
					goal: "Fix the failing assertions in test/page.test.ts and test/regression.test.ts by editing only src/page.ts. Preserve the API and passing behavior. No delegation, commits or questions. Local Vitest is installed.",
					dod: "- [ ] 原有测试全部通过",
					budget: { steps: 2, usd: 1 },
				},
			});
			h.notifyTasks();
			await waitFor("repair archive", () => existsSync(join(h.deskDir, "tasks/archive", `${id}.md`)), {
				timeoutMs: 105000,
			});
			const doc = await readStoredTask(h.deskDir, id, true);
			const summary = await getUsageLedger().summarize({ since, desk: h.desk });
			console.log(
				"Fixture",
				id,
				doc?.fields.outcome,
				Date.now() - since.getTime(),
				"ms",
				summary.totalTokens,
				"tokens",
				summary.totalCost,
				"USD",
				summary.byModel,
			);
			expect(doc?.fields.outcome).toBe("completed");
			expect(summary.totalTokens).toBeGreaterThan(0);
			expect(Object.keys(summary.byModel).some((m) => m.includes(settings.model))).toBe(true);
			for (const path of plan.tests) expect(readFileSync(join(h.deskDir, path), "utf8")).toBe(before[path]);
			let source = readFileSync(join(h.deskDir, plan.source), "utf8");
			if (!standard) {
				const result = JSON.parse(readFileSync(join(dir, "result.json"), "utf8"));
				console.log("Repair", result.outcome, result.attempt, result.usage, result.reason);
				expect(result.usage.model).toBe(settings.model);
				await verifyRepairProof(dir, doc!.fields.repair!);
				expect(source).toBe(original);
				const patched = applyPatch(original, readFileSync(join(dir, "candidate.patch"), "utf8"));
				if (patched === false) throw new Error("Patch does not apply.");
				source = patched;
			}
			// Both arms are independently scored on the original tests plus inputs hidden from the proposer.
			const tests = {
				...before,
				"test/holdout.test.ts": `import {it,expect} from "vitest";
 import {page} from "../src/page";
 it("holdout",()=>{for (let i=-32;i<=32;i++)expect(page(i)).toBe(Math.max(0,i));});`,
			};
			const check = await checkRepair(
				createExecutor(),
				h.deskDir,
				{ ...plan, tests: Object.keys(tests) },
				{ source, tests },
				AbortSignal.timeout(15000),
			);
			expect(check.status, check.failures.join("\n")).toBe("pass");
		} finally {
			await h.shutdown();
		}
	},
);
