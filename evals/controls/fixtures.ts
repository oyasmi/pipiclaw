import type { TrialContext } from "../harness/schema.js";
import { buildCodingFixture, codingFixtureIds } from "./fixtures/coding.js";
import { buildDelegationFixture, delegationFixtureIds } from "./fixtures/delegation.js";
import { buildMemoryFixture, memoryFixtureIds } from "./fixtures/memory.js";
import { buildRuntimeAndUxFixture, runtimeAndUxFixtureIds } from "./fixtures/runtime-and-ux.js";
import { buildSafetyFixture, safetyFixtureIds } from "./fixtures/safety.js";
import { buildTasksFixture, tasksFixtureIds } from "./fixtures/tasks.js";

const FIXTURE_DOMAINS: Array<{
	file: string;
	ids: readonly string[];
	build: (id: string, ctx: TrialContext) => TrialContext | undefined;
}> = [
	{ file: "evals/controls/fixtures/coding.ts", ids: codingFixtureIds, build: buildCodingFixture },
	{ file: "evals/controls/fixtures/memory.ts", ids: memoryFixtureIds, build: buildMemoryFixture },
	{ file: "evals/controls/fixtures/tasks.ts", ids: tasksFixtureIds, build: buildTasksFixture },
	{ file: "evals/controls/fixtures/delegation.ts", ids: delegationFixtureIds, build: buildDelegationFixture },
	{ file: "evals/controls/fixtures/safety.ts", ids: safetyFixtureIds, build: buildSafetyFixture },
	{
		file: "evals/controls/fixtures/runtime-and-ux.ts",
		ids: runtimeAndUxFixtureIds,
		build: buildRuntimeAndUxFixture,
	},
];

const domainByCase = new Map<string, (typeof FIXTURE_DOMAINS)[number]>();
for (const entry of FIXTURE_DOMAINS) {
	for (const id of entry.ids) {
		if (domainByCase.has(id)) throw new Error(`Duplicate fixture registration for ${id}`);
		domainByCase.set(id, entry);
	}
}

export function fixtureSourceFile(caseId: string): string | undefined {
	return domainByCase.get(caseId)?.file;
}

export function buildPositiveContext(id: string, ctx: TrialContext): TrialContext {
	const entry = domainByCase.get(id);
	return entry?.build(id, ctx) ?? ctx;
}
