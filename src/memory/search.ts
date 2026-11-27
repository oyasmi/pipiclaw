import { localDayKey } from "../shared/local-time.js";
import { getSearchIndexPath, withSearchIndex } from "./search-index-db.js";
import { type MemorySearchHit, queryNotes, syncNoteSources } from "./search-index-notes.js";
import { buildQueryTerms } from "./search-terms.js";
import type { MemoryEntry } from "./store.js";

// Calibrated against the 050 duplicate guard on the spec 072 acceptance pairs.
const NEAR_DUPLICATE_JACCARD = 0.4;

function normalizeForEquality(text: string): string {
	return text.normalize("NFKC").replace(/\s+/g, " ").trim().toLowerCase();
}

const SIMILARITY_LATIN = /[a-z0-9]+/gi;
const SIMILARITY_CJK_RUN = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]+/gu;
const SIMILARITY_STOP_WORDS = new Set([
	"a",
	"an",
	"and",
	"are",
	"as",
	"at",
	"be",
	"by",
	"for",
	"from",
	"in",
	"is",
	"it",
	"of",
	"on",
	"or",
	"that",
	"the",
	"this",
	"to",
	"with",
]);
const SIMILARITY_CJK_STOP = /的|了|是|在|和|与|也|都|就|还|又|把|被/gu;

function similarityTokens(text: string): Set<string> {
	const tokens = new Set<string>();
	const lower = normalizeForEquality(text);
	for (const match of lower.matchAll(SIMILARITY_LATIN)) {
		if (match[0].length >= 2 && !SIMILARITY_STOP_WORDS.has(match[0])) tokens.add(match[0]);
	}
	for (const match of lower.matchAll(SIMILARITY_CJK_RUN)) {
		for (const fragment of match[0].split(SIMILARITY_CJK_STOP)) {
			const chars = [...fragment];
			if (chars.length === 1) tokens.add(chars[0]);
			for (let i = 1; i < chars.length; i++) tokens.add(chars[i - 1] + chars[i]);
		}
	}
	return tokens;
}

export function descriptionSimilarity(a: string, b: string): number {
	if (normalizeForEquality(a) === normalizeForEquality(b)) {
		return 1;
	}
	const setA = similarityTokens(a);
	const setB = similarityTokens(b);
	if (setA.size === 0 || setB.size === 0) {
		return 0;
	}
	let intersection = 0;
	for (const token of setA) {
		if (setB.has(token)) {
			intersection++;
		}
	}
	return intersection / (setA.size + setB.size - intersection);
}

/** Entries whose description is a near-duplicate of `description`, strongest match first. */
export function findNearDuplicateEntries(description: string, entries: MemoryEntry[]): MemoryEntry[] {
	return entries
		.map((entry) => ({ entry, score: descriptionSimilarity(description, entry.description) }))
		.filter(({ score }) => score >= NEAR_DUPLICATE_JACCARD)
		.sort((a, b) => b.score - a.score)
		.map(({ entry }) => entry);
}

interface MemorySearchInput {
	appHomeDir: string;
	desk: string;
	deskDir: string;
	workspaceDir: string;
	query: string;
	limit?: number;
}

export function searchMemory(input: MemorySearchInput): Promise<MemorySearchHit[]> {
	const { appHomeDir, desk, deskDir, workspaceDir, query } = input;
	const terms = buildQueryTerms(query);
	const requested = input.limit ?? 12;
	const limit = Number.isFinite(requested) ? Math.max(0, Math.min(12, Math.floor(requested))) : 12;
	return withSearchIndex(getSearchIndexPath(appHomeDir, desk), async (handle) => {
		await syncNoteSources(handle, deskDir, workspaceDir);
		return queryNotes(handle, terms, localDayKey(), limit);
	});
}
