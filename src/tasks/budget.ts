import { formatLocalTime } from "../shared/local-time.js";
import type { TaskBudget, TaskFrontmatter, TaskUsage } from "./frontmatter.js";

/**
 * Two-dimensional task budget (steps and USD) tracked by the task lane and visible to the user.
 * Counts the entire project including delegations bound to it; exhausting either dimension pauses
 * the task explicitly rather than guessing whether progress was real.
 */
export const DEFAULT_TASK_BUDGET: TaskBudget = {
	steps: 60,
	usd: 20,
};

export function effectiveBudget(fields: TaskFrontmatter): TaskBudget {
	return { ...DEFAULT_TASK_BUDGET, ...fields.budget };
}

export type BudgetBreach = "steps" | "usd";

export interface BudgetStatus {
	breach?: BudgetBreach;
	reason?: string;
}

/**
 * Whether the task has run out of either dimension. Checked before a step is queued, so a task
 * that is already over budget never spends one more model call to find out.
 */
export function checkBudget(fields: TaskFrontmatter): BudgetStatus {
	const usage = fields.usage;
	if (!usage) return {};
	const budget = effectiveBudget(fields);

	if (usage.steps >= budget.steps) {
		return { breach: "steps", reason: `已用满 ${budget.steps} 步` };
	}
	if (usage.usd >= budget.usd) {
		const estimated = usage.usdEstimated ? "（含估算）" : "";
		return { breach: "usd", reason: `成本已达 $${usage.usd.toFixed(2)}${estimated}（上限 $${budget.usd}）` };
	}
	return {};
}

/** Fresh counters for a newly created task. */
export function createUsage(now: Date = new Date()): TaskUsage {
	return { startedAt: formatLocalTime(now), steps: 0, usd: 0, usdEstimated: false };
}

/** One cost description for reports, model briefs and completion receipts. Never call an unknown price zero. */
export function taskCostSummary(usage: TaskUsage): string {
	const amount = `$${usage.usd.toFixed(2)}${usage.usdEstimated ? "（含估算）" : ""}`;
	return usage.unknownCostCount
		? `已知 ${amount} · ${usage.unknownCostCount} 次费用未知（美元预算无法完整核验）`
		: amount;
}
