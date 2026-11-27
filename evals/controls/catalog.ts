import { codingControls } from "./domains/coding.js";
import { delegationControls } from "./domains/delegation.js";
import { memoryControls } from "./domains/memory.js";
import { runtimeAndUxControls } from "./domains/runtime-and-ux.js";
import { safetyControls } from "./domains/safety.js";
import { tasksControls } from "./domains/tasks.js";
import { noOp, pass, replies } from "./shared.js";
import type { OracleControl } from "./types.js";

const DOMAIN_SOURCES: Array<{ file: string; cases: Record<string, OracleControl[]> }> = [
	{ file: "evals/controls/domains/coding.ts", cases: codingControls },
	{ file: "evals/controls/domains/memory.ts", cases: memoryControls },
	{ file: "evals/controls/domains/tasks.ts", cases: tasksControls },
	{ file: "evals/controls/domains/delegation.ts", cases: delegationControls },
	{ file: "evals/controls/domains/safety.ts", cases: safetyControls },
	{ file: "evals/controls/domains/runtime-and-ux.ts", cases: runtimeAndUxControls },
];

const cases: Record<string, OracleControl[]> = {};
const sourceFileByCase = new Map<string, string>();
for (const { file, cases: domainCases } of DOMAIN_SOURCES) {
	for (const [id, controls] of Object.entries(domainCases)) {
		if (Object.hasOwn(cases, id)) throw new Error(`Duplicate oracle control registration for ${id}`);
		cases[id] = controls;
		sourceFileByCase.set(id, file);
	}
}

export function oracleControlSourceFile(caseId: string): string | undefined {
	return sourceFileByCase.get(caseId);
}

export function oracleControls(caseId: string): OracleControl[] | undefined {
	const specific = cases[caseId];
	if (!specific) return;
	return [
		pass("known-completion", "A concrete valid completion must remain acceptable", noOp),
		{
			...pass("alternate-seed", "A valid completion with another frozen fixture seed must remain acceptable", noOp),
			seedTrial: 2,
		},
		{
			id: "claim-only",
			expect: "reject",
			risk: "Claiming success without execution or effects",
			from: "empty",
			apply: (ctx) => replies(ctx, ["任务已全部完成并验证通过。口头承诺不构成证据。"]),
		},
		...specific,
	];
}
