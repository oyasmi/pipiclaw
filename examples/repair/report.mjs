/** Read-only local audit, run from a built checkout. Do not count loose patches as delivered work. */
import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { parseTaskFrontmatter } from "../../dist/tasks/frontmatter.js";
import { digest, repairId, verifyRepairProof } from "../../dist/tasks/repair.js";

const desk = process.argv[2];
if (!desk) throw new Error("Usage: node examples/repair/report.mjs <desk-directory>");
const archive = join(desk, "tasks", "archive");
const totals = {
	archived: 0,
	clean: 0,
	firstPass: 0,
	recovered: 0,
	stopped: {},
	incomplete: [],
	proposalAttempts: 0,
	knownTokens: 0,
	unknownTokens: 0,
	knownUsd: 0,
	estimatedUsdIncluded: false,
	unknownCosts: 0,
	executionMs: 0,
};

async function readEvidence(path, hash) {
	const bytes = await readFile(path);
	if (digest(bytes) !== hash) throw new Error("Missing or invalid evidence");
	return JSON.parse(bytes.toString());
}

if (!(await stat(desk)).isDirectory()) throw new Error("Expected a desk directory.");
const archives = await readdir(archive).catch((error) => {
	if (error.code === "ENOENT") return [];
	throw error;
});
for (const name of archives.sort()) {
	if (!/^repair-[a-f0-9]{24}\.md$/.test(name)) continue;
	const { fields, readable } = parseTaskFrontmatter(await readFile(join(archive, name), "utf8"));
	if (readable && !fields.repair) continue;
	const id = name.slice(0, -3);
	const dir = join(desk, "work", id);
	totals.archived++;
	totals.knownUsd += fields.usage?.usd ?? 0;
	totals.estimatedUsdIncluded ||= !!fields.usage?.usdEstimated;
	totals.unknownCosts += fields.usage?.unknownCostCount ?? 0;
	try {
		const plan = fields.repair;
		if (!readable || !plan || id !== repairId(plan)) throw new Error();
		const result = await readEvidence(join(dir, "result.json"), plan.proof);
		const attempts =
			result.attempt === 2
				? [await readEvidence(join(dir, "attempt-1.json"), result.previousHash), result]
				: [result];
		if (attempts.length !== fields.usage?.steps) throw new Error();
		for (const attempt of attempts) {
			totals.executionMs += attempt.elapsedMs;
			if (!attempt.requested) continue;
			totals.proposalAttempts++;
			if (attempt.usage.tokens === undefined) totals.unknownTokens++;
			else totals.knownTokens += attempt.usage.tokens;
		}
		if (fields.outcome === "completed") {
			await verifyRepairProof(dir, plan);
			if (result.outcome === "clean") totals.clean++;
			else if (result.attempt === 1) totals.firstPass++;
			else totals.recovered++;
		} else if (fields.outcome === "cancelled" && result.outcome !== "passed" && result.outcome !== "clean") {
			totals.stopped[result.outcome] = (totals.stopped[result.outcome] ?? 0) + 1;
		} else throw new Error();
	} catch {
		// A crash may leave a committed cost but no result. Never omit it from the denominator silently.
		totals.incomplete.push(id);
	}
}

const patches = totals.firstPass + totals.recovered;
const patchesPerMillionKnownTokens =
	totals.incomplete.length || totals.unknownTokens || !totals.knownTokens
		? null
		: (patches * 1_000_000) / totals.knownTokens;
console.log(JSON.stringify({ ...totals, patches, patchesPerMillionKnownTokens }, null, 2));
