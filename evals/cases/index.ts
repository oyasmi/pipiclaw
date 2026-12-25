import { asyncResultCases } from "./async-results.js";
import { capabilityCases } from "./capability.js";
import { compactionCases } from "./compaction.js";
import { coreFamilyCases } from "./core-families.js";
import { coreRenovatedCases } from "./core-renovated.js";
import { extendedFamilyCases } from "./extended-families.js";
import { externalPortsCases } from "./external-ports.js";
import { memoryRecallQualityCases } from "./memory-recall-quality.js";
import { playbookCases } from "./playbooks.js";
import { reactiveOrchestrationCases } from "./reactive-orchestration.js";
import { regressionCases } from "./regression.js";
import { safetyCases } from "./safety.js";
import { taskLoopQualityCases } from "./task-loop-quality.js";

export const allCases = [
	...compactionCases,
	...regressionCases,
	...playbookCases,
	...safetyCases,
	...capabilityCases,
	...memoryRecallQualityCases,
	...taskLoopQualityCases,
	...coreRenovatedCases,
	...coreFamilyCases,
	...extendedFamilyCases,
	...asyncResultCases,
	...reactiveOrchestrationCases,
	...externalPortsCases,
];
