/**
 * Bootstrap template for `workspace/MEMORY.md`.
 *
 * Lives in `memory/` (not `app/home.ts`) so first-turn bootstrap, sub-agent context injection,
 * background reflection, and note indexing can recognize an untouched template and skip it —
 * avoiding placeholder boilerplate in prompts and search results.
 */

export const DEFAULT_WORKSPACE_MEMORY = `# Workspace Memory

This file stores stable workspace-level memory.

- It is intended to be managed by a human administrator.
- It is not automatically rewritten by normal runtime consolidation.
- Store durable shared background here when it should apply across all desks.
- Keep this file focused on stable facts, policies, and shared context, not transient conversation history.

## Shared Context

<!-- Put team-wide or workspace-wide background here. -->

## Tooling And Environment

<!-- Put durable tool usage rules, environment assumptions, or shared operational conventions here. -->

## Project Notes

<!-- Put long-lived project facts here. -->
`;

function normalize(content: string): string {
	return content.replace(/\r/g, "").trim();
}

const NORMALIZED_DEFAULT_WORKSPACE_MEMORY = normalize(DEFAULT_WORKSPACE_MEMORY);

/** True when `workspace/MEMORY.md` is still byte-equivalent (modulo line endings/trim) to the shipped template. */
export function isDefaultWorkspaceMemory(content: string): boolean {
	return normalize(content) === NORMALIZED_DEFAULT_WORKSPACE_MEMORY;
}

/** Return empty string when `workspace/MEMORY.md` still holds the untouched bootstrap template. */
export function stripDefaultWorkspaceMemory(content: string): string {
	return isDefaultWorkspaceMemory(content) ? "" : content;
}
