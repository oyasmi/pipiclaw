import { splitH2Sections } from "../shared/markdown-sections.js";
import { clipTextByPromptUnits, countPromptUnits } from "../shared/prompt-units.js";
import { stripCrAndTrim } from "../shared/text-utils.js";
import { type MemoryEntry, memoryActivityDate, renderMemoryIndex } from "./store.js";
import { isDefaultWorkspaceMemory } from "./workspace-template.js";

/**
 * Budgets for `<memory_bootstrap>` on the first turn, and tiering when the desk memory index
 * does not fit. Kept as code constants within the automatic turn-context budget share.
 */
export const WORKSPACE_MEMORY_MAX_UNITS = 500;
export const MEMORY_INDEX_MAX_UNITS = 1_400;
export const JOURNAL_TAIL_MAX_UNITS = 400;
export const JOURNAL_BACKFILL_MIN_UNITS = 150;
const JOURNAL_BACKFILL_MIN_REMAINING_UNITS = 40;
const WORKSPACE_MEMORY_MAX_CHARS = 4_000;
const JOURNAL_TAIL_MAX_CHARS = 3_000;

const ALWAYS_INCLUDED: ReadonlySet<MemoryEntry["type"]> = new Set(["user", "feedback"]);

export interface TieredIndexResult {
	text: string;
	includedNames: string[];
	omittedCount: number;
	/** The full index did not fit; the reflect pass should run in `condense` mode. */
	overBudget: boolean;
}

/**
 * full index if it fits; otherwise `user` + `feedback` entries in full, then
 * `project` / `reference` by `updated` descending until the budget is spent, with a
 * trailing pointer to `memory_search`.
 */
export function buildMemoryIndexForBootstrap(
	entries: MemoryEntry[],
	maxUnits: number = MEMORY_INDEX_MAX_UNITS,
): TieredIndexResult {
	const full = renderMemoryIndex(entries);
	if (entries.length === 0 || countPromptUnits(full) <= maxUnits) {
		return { text: full, includedNames: entries.map((e) => e.name), omittedCount: 0, overBudget: false };
	}

	const pinned = entries.filter((e) => ALWAYS_INCLUDED.has(e.type));
	const droppable = entries
		.filter((e) => !ALWAYS_INCLUDED.has(e.type))
		.sort((a, b) => memoryActivityDate(b).localeCompare(memoryActivityDate(a)) || a.name.localeCompare(b.name));

	let kept = droppable.length;
	let rendered = "";
	while (true) {
		const included = [...pinned, ...droppable.slice(0, kept)];
		const omitted = entries.length - included.length;
		rendered = renderMemoryIndex(included) + (omitted > 0 ? omittedLine(omitted) : "");
		if (kept === 0 || countPromptUnits(rendered) <= maxUnits) {
			return {
				text: rendered,
				includedNames: included.map((e) => e.name),
				omittedCount: omitted,
				overBudget: true,
			};
		}
		kept--;
	}
}

function omittedLine(count: number): string {
	return `\n[- ${count} more ${count === 1 ? "entry" : "entries"} omitted; use memory_search]\n`;
}

/** D11: workspace MEMORY.md, whole H2 sections from the top until the budget is spent. */
export function clipWorkspaceMemoryForBootstrap(
	workspaceMemory: string,
	maxUnits: number = WORKSPACE_MEMORY_MAX_UNITS,
): string {
	const text = stripCrAndTrim(workspaceMemory);
	if (!text || isDefaultWorkspaceMemory(text)) {
		return "";
	}
	if (countPromptUnits(text) <= maxUnits && text.length <= WORKSPACE_MEMORY_MAX_CHARS) {
		return text;
	}
	const sections = splitH2Sections(text);
	const notice = "[... background omitted; read workspace/MEMORY.md ...]";
	if (sections.length === 0) {
		return clipTextByPromptUnits(text, maxUnits, {
			headRatio: 1,
			maxChars: WORKSPACE_MEMORY_MAX_CHARS,
			marker: `\n\n${notice}`,
		}).text;
	}
	if (countPromptUnits(notice) > maxUnits) return "";
	const head = text.slice(0, /^## /m.exec(text)?.index ?? 0).trim();
	const kept: string[] = [];
	if (head) {
		const clipped = clipTextByPromptUnits(head, maxUnits - countPromptUnits(notice), {
			headRatio: 1,
			maxChars: WORKSPACE_MEMORY_MAX_CHARS - notice.length - 2,
			marker: "\n[... omitted ...]",
		}).text;
		if (clipped) kept.push(clipped);
	}
	for (const section of sections) {
		const block = `## ${section.heading}\n\n${section.content}`;
		const candidate = [...kept, block, notice].join("\n\n");
		if (countPromptUnits(candidate) <= maxUnits && candidate.length <= WORKSPACE_MEMORY_MAX_CHARS) {
			kept.push(block);
		}
	}
	return [...kept, notice].join("\n\n");
}

/** Tail of a journal day, clipped to the injection budget (head dropped, newest kept). */
export function clipJournalTailForBootstrap(journalText: string, maxUnits: number = JOURNAL_TAIL_MAX_UNITS): string {
	const text = stripCrAndTrim(journalText);
	if (!text) {
		return "";
	}
	return clipTextByPromptUnits(text, maxUnits, {
		headRatio: 0,
		maxChars: JOURNAL_TAIL_MAX_CHARS,
		marker: "[... earlier entries omitted ...]\n",
	}).text;
}

/**
 * B2: when today's journal is empty or shorter than `JOURNAL_BACKFILL_MIN_UNITS`, fill the
 * remaining budget with the tail of the most recent earlier day so morning sessions keep context.
 */
export function buildJournalBlocksForBootstrap(
	input: { todayDate: string; todayText: string; previous?: { date: string; text: string } },
	maxUnits: number = JOURNAL_TAIL_MAX_UNITS,
): Array<{ date: string; text: string }> {
	const todayClipped = clipJournalTailForBootstrap(input.todayText, maxUnits);
	const todayUnits = todayClipped ? countPromptUnits(todayClipped) : 0;
	const blocks: Array<{ date: string; text: string }> = [];
	if (input.previous && todayUnits < Math.min(JOURNAL_BACKFILL_MIN_UNITS, maxUnits)) {
		const remaining = maxUnits - todayUnits;
		if (remaining >= JOURNAL_BACKFILL_MIN_REMAINING_UNITS) {
			const prevClipped = clipJournalTailForBootstrap(input.previous.text, remaining);
			if (prevClipped) blocks.push({ date: input.previous.date, text: prevClipped });
		}
	}
	if (todayClipped) blocks.push({ date: input.todayDate, text: todayClipped });
	return blocks;
}
