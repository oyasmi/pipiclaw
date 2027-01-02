/**
 * Workspace resources that enter the system prompt: SOUL.md and AGENTS.md.
 *
 * Pipiclaw reads and wraps them itself (pi's own `agentsFiles` path is disabled)
 * so that their order, budget and framing are ours. Budgets are applied to the
 * file body here — not to the rendered section — so a truncated file can never
 * cut its own closing tag.
 *
 * SOUL and AGENTS are high-value user instructions. Each has
 * its own generous unit + character budget and never competes with the other, with
 * the runtime catalog, or with skills for space; only a genuinely oversized file is
 * head/tail clipped.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import * as log from "../../log.js";
import { fileStamp } from "../../shared/format.js";
import { clipTextByPromptUnits, countPromptUnits } from "../../shared/prompt-units.js";
import type { LoadedPromptResource, PromptDiagnostic } from "./types.js";
import { DEFAULT_AGENTS, DEFAULT_SOUL, isDefaultWorkspaceTemplate } from "./workspace-templates.js";

/** SOUL.md is identity and voice: normally short, so a tight independent budget. */
export const SOUL_BUDGET_UNITS = 3_000;
export const SOUL_BUDGET_CHARS = 24_000;
/** AGENTS.md carries team procedure and is allowed to be larger. */
export const AGENTS_BUDGET_UNITS = 6_000;
export const AGENTS_BUDGET_CHARS = 48_000;

export interface WorkspacePromptResources {
	soul?: LoadedPromptResource;
	agents?: LoadedPromptResource;
	diagnostics: PromptDiagnostic[];
}

interface CachedResourceEntry {
	stamp: string;
	resource?: LoadedPromptResource;
	diagnostic?: PromptDiagnostic;
}

const MAX_RESOURCE_CACHE_ENTRIES = 32;
const resourceCache = new Map<string, CachedResourceEntry>();

function setCachedResource(key: string, entry: CachedResourceEntry): void {
	if (!resourceCache.has(key) && resourceCache.size >= MAX_RESOURCE_CACHE_ENTRIES) {
		const oldest = resourceCache.keys().next().value;
		if (oldest !== undefined) resourceCache.delete(oldest);
	}
	resourceCache.set(key, entry);
}

function readWorkspaceFile(path: string): { ok: true; content: string } | { ok: false } {
	if (!existsSync(path)) {
		return { ok: true, content: "" };
	}
	try {
		return { ok: true, content: readFileSync(path, "utf-8").replace(/\r/g, "").trim() };
	} catch (error) {
		log.logWarn("agent.prompt.resource_read_failed", "Prompt resource read failed", {
			reason: String(error),
			fields: { path },
		});
		return { ok: false };
	}
}

interface ResourceBudget {
	units: number;
	chars: number;
}

function loadResource(
	path: string,
	template: string,
	budget: ResourceBudget,
	sectionId: string,
	overflowAdvice: string,
	diagnostics: PromptDiagnostic[],
): LoadedPromptResource | undefined {
	const stamp = fileStamp(path);
	const cacheKey = `${sectionId}\0${path}`;
	const cached = resourceCache.get(cacheKey);
	if (cached && cached.stamp === stamp) {
		if (cached.diagnostic) diagnostics.push({ ...cached.diagnostic });
		return cached.resource ? { ...cached.resource } : undefined;
	}

	const read = readWorkspaceFile(path);
	if (!read.ok) {
		return undefined;
	}
	const content = read.content;
	if (!content) {
		setCachedResource(cacheKey, { stamp, resource: undefined });
		return undefined;
	}
	const rawUnits = countPromptUnits(content);
	if (isDefaultWorkspaceTemplate(content, template)) {
		const diagnostic: PromptDiagnostic = {
			level: "info",
			sectionId,
			message: `${path} still holds the bootstrap template; not injected.`,
		};
		const resource: LoadedPromptResource = {
			path,
			content,
			isDefaultTemplate: true,
			rawUnits,
			injectedUnits: rawUnits,
			budgetUnits: budget.units,
			truncated: false,
		};
		setCachedResource(cacheKey, { stamp, resource, diagnostic });
		diagnostics.push({ ...diagnostic });
		return { ...resource };
	}
	if (rawUnits <= budget.units && content.length <= budget.chars) {
		const resource: LoadedPromptResource = {
			path,
			content,
			isDefaultTemplate: false,
			rawUnits,
			injectedUnits: rawUnits,
			budgetUnits: budget.units,
			truncated: false,
		};
		setCachedResource(cacheKey, { stamp, resource });
		return { ...resource };
	}

	// Diagnose in units (the stable budget) but note whichever limit was hit.
	const limit =
		rawUnits > budget.units
			? `${rawUnits} prompt units; injected ${budget.units}`
			: `${content.length} chars; injected ${budget.chars}`;
	const diagnostic: PromptDiagnostic = {
		level: "warning",
		sectionId,
		message: `${path} is unusually large: ${limit}. ${overflowAdvice}`,
	};
	const clipped = clipTextByPromptUnits(content, budget.units, {
		headRatio: 0.6,
		maxChars: budget.chars,
		marker: `\n\n[... truncated: kept ${budget.units} of ${rawUnits} prompt units. ${overflowAdvice} ...]\n\n`,
	});
	const resource: LoadedPromptResource = {
		path,
		content: clipped.text,
		isDefaultTemplate: false,
		rawUnits,
		injectedUnits: clipped.injectedUnits,
		budgetUnits: budget.units,
		truncated: clipped.truncated,
	};
	setCachedResource(cacheKey, { stamp, resource, diagnostic });
	diagnostics.push({ ...diagnostic });
	return { ...resource };
}

/** Read the workspace-wide identity and rules shared by every desk. */
export function loadWorkspacePromptResources(workspaceDir: string): WorkspacePromptResources {
	const diagnostics: PromptDiagnostic[] = [];
	const soul = loadResource(
		join(workspaceDir, "SOUL.md"),
		DEFAULT_SOUL,
		{ units: SOUL_BUDGET_UNITS, chars: SOUL_BUDGET_CHARS },
		"workspace.soul",
		"Run /context detail, and keep SOUL.md to identity and voice.",
		diagnostics,
	);
	const agents = loadResource(
		join(workspaceDir, "AGENTS.md"),
		DEFAULT_AGENTS,
		{ units: AGENTS_BUDGET_UNITS, chars: AGENTS_BUDGET_CHARS },
		"workspace.agents",
		"Run /context detail. Keep global rules in AGENTS.md and move conditional procedures into workspace skills; pi will keep managing all skills.",
		diagnostics,
	);
	return { soul, agents, diagnostics };
}
