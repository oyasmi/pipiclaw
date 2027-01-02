/**
 * Desk-wide SQLite FTS5 history search and boundary-reflect queue aggregation for Web Console.
 *
 * Uses the same incremental SQLite FTS5 index (`state/search-index/<desk>.sqlite`) as
 * `session_search` while supporting Console pagination limits (up to 50) and mapping
 * `webapi-<n>` conversation directories back to `conv_xxx` ids via `desk.json`.
 */
import { readdir } from "node:fs/promises";
import { basename, join } from "node:path";
import { getMemoryWorkDir } from "../desk/paths.js";
import { readDeskRecord } from "../desk/registry.js";
import type { DeskConversation } from "../desk/types.js";
import { getBoundaryReflectStatus, requeueFailedBoundaryWork } from "../memory/boundary-work.js";
import { getSearchIndexPath, type SearchIndexHandle, withSearchIndex } from "../memory/search-index-db.js";
import { syncTranscriptSources } from "../memory/search-index-sync.js";
import {
	buildMatchExpression,
	buildQueryTerms,
	effectiveTermCount,
	enoughMatches,
	matchedTerms,
	windowAroundDensestMatch,
} from "../memory/search-terms.js";
import type { SessionSearchRole } from "../memory/session-corpus.js";
import { isNodeError } from "../shared/os.js";
import type { ConsoleDeskSearchResult, ConsoleSearchHit } from "../webapi/console/workbench-types.js";
import { conversationIdOf } from "../webapi/ids.js";
import type { DeskRuntime } from "./desk-runtime.js";
import type { TransportRegistry } from "./transports.js";

const CANDIDATE_LIMIT = 120;
const SNIPPET_MAX_CHARS = 320;
const ROLE_WEIGHT: Record<SessionSearchRole, number> = { user: 1, assistant: 1, tool: 0.7, system: 0.8, unknown: 0.8 };
const RELEVANCE_WEIGHT = 3;
const EXACT_BONUS = 1;
const RECENCY = { day: 0.5, week: 0.25, month: 0.1 };
const stripCodeTicks = (raw: string): string => raw.trim().replace(/^`+|`+$/g, "");

interface RawHit {
	hash: string;
	role: SessionSearchRole;
	text: string;
	source: string;
	path: string;
	line: number;
	conversation: string | null;
	speaker: string | null;
	ts: string | null;
	ts_ms: number | null;
	rank: number;
}

function recencyBoostByAge(timestamp: number | null): number {
	if (timestamp === null) return 0;
	const days = (Date.now() - timestamp) / 86_400_000;
	if (days <= 1) return RECENCY.day;
	if (days <= 7) return RECENCY.week;
	if (days <= 30) return RECENCY.month;
	return 0;
}

function queryDeskIndex(db: SearchIndexHandle["db"], query: string, limit: number) {
	const terms = buildQueryTerms(query);
	const expression = buildMatchExpression(terms);
	if (!expression) return [];
	const rows = db
		.prepare(`
		WITH candidates AS MATERIALIZED (
			SELECT d.id, d.hash, d.role, d.text, bm25(docs_fts) AS rank
			FROM docs_fts JOIN docs d ON d.id = docs_fts.rowid
			WHERE docs_fts MATCH ?
			ORDER BY rank, d.hash LIMIT ?
		)
		SELECT d.hash, d.role, d.text, d.rank, r.*
		FROM candidates d JOIN refs r ON r.doc_id = d.id AND (r.path, r.line) = (
			SELECT path, line FROM refs WHERE doc_id = d.id ORDER BY ts_ms DESC NULLS LAST, path, line LIMIT 1
		)
		ORDER BY d.rank, d.hash
	`)
		.all(expression, CANDIDATE_LIMIT) as unknown as RawHit[];

	const minRank = rows[0]?.rank || -1;
	const effective = effectiveTermCount(terms);
	const lowerQuery = query.toLowerCase();
	return rows
		.flatMap((row) => {
			const searchable = row.speaker ? `${row.speaker}: ${row.text}` : row.text;
			const matched = matchedTerms(searchable, terms);
			const units = effectiveTermCount(matched);
			const exact = searchable.toLowerCase().includes(lowerQuery);
			if (!enoughMatches(units, effective) || (units === 0 && !exact)) return [];
			const score =
				RELEVANCE_WEIGHT * (row.rank / minRank) * ROLE_WEIGHT[row.role] +
				Math.min(1, units / effective) +
				(exact ? EXACT_BONUS : 0) +
				recencyBoostByAge(row.ts_ms);
			return [{ row, score, matches: [...matched.latin, ...matched.cjk] }];
		})
		.sort(
			(a, b) =>
				b.score - a.score ||
				(b.row.ts_ms ?? -Infinity) - (a.row.ts_ms ?? -Infinity) ||
				a.row.hash.localeCompare(b.row.hash),
		)
		.slice(0, limit);
}

export async function searchDeskHistory(options: {
	appHomeDir: string;
	workspaceDir: string;
	desk: string;
	deskDir: string;
	query: string;
	limit: number;
	deskRuntime: DeskRuntime;
	transports: TransportRegistry;
}): Promise<ConsoleDeskSearchResult> {
	const query = options.query.trim();
	if (!query) {
		return { desk: options.desk, query: "", hits: [] };
	}
	const limit = Math.max(1, Math.min(50, Math.floor(options.limit || 20)));
	const indexPath = getSearchIndexPath(options.appHomeDir, options.desk);
	const ranked = await withSearchIndex(indexPath, async (handle) => {
		await syncTranscriptSources(handle, options.deskDir);
		return queryDeskIndex(handle.db, query, limit);
	});

	const dirToChannel = new Map<string, string>();
	const deskSummary = await readDeskRecord(options.workspaceDir, options.desk).catch(() => undefined);
	if (deskSummary?.record) {
		for (const [channelId, entry] of Object.entries(deskSummary.record.conversations)) {
			dirToChannel.set(entry.dir, channelId);
		}
	}

	const hits: ConsoleSearchHit[] = ranked.map(({ row, score, matches }) => {
		const snippet = windowAroundDensestMatch(row.text, matches, SNIPPET_MAX_CHARS);
		if (row.source === "task") {
			const taskId = basename(row.path, ".md");
			return {
				source: "task",
				taskId,
				role: row.role,
				...(row.speaker ? { speaker: row.speaker } : {}),
				...(row.ts ? { timestamp: row.ts } : {}),
				snippet,
				score: Number(score.toFixed(3)),
			};
		}
		const conversation = row.conversation ?? undefined;
		const channelId = conversation
			? (dirToChannel.get(conversation) ?? options.deskRuntime.channelOfConversation(options.desk, conversation))
			: undefined;
		const conversationId = channelId ? conversationIdOf(channelId) : undefined;
		const channelLabel = channelId ? stripCodeTicks(options.transports.describeChannel(channelId)) : undefined;
		return {
			source: "conversation",
			...(conversation ? { conversation } : {}),
			...(conversationId ? { conversationId } : {}),
			...(channelLabel ? { channelLabel } : {}),
			role: row.role,
			...(row.speaker ? { speaker: row.speaker } : {}),
			...(row.ts ? { timestamp: row.ts } : {}),
			snippet,
			score: Number(score.toFixed(3)),
		};
	});

	return { desk: options.desk, query, hits };
}

async function listBoundaryWorkConversations(desk: string, deskDir: string, cwd: string): Promise<DeskConversation[]> {
	const root = getMemoryWorkDir(deskDir);
	let dirents: import("node:fs").Dirent[];
	try {
		dirents = await readdir(root, { withFileTypes: true });
	} catch (error) {
		if (isNodeError(error) && error.code === "ENOENT") return [];
		throw error;
	}
	return dirents
		.filter((dirent) => dirent.isDirectory() && !dirent.name.startsWith("."))
		.map((dirent) => ({
			desk,
			deskDir,
			cwd,
			channelId: `desk:${desk}:${dirent.name}`,
			conversation: dirent.name,
			conversationDir: join(deskDir, "conversations", dirent.name),
		}));
}

export async function getDeskBoundaryReflectStatus(
	desk: string,
	deskDir: string,
	cwd: string,
): Promise<{ pending: number; backedOff: number; failed: number }> {
	const conversations = await listBoundaryWorkConversations(desk, deskDir, cwd);
	let pending = 0;
	let backedOff = 0;
	let failed = 0;
	for (const conv of conversations) {
		const status = await getBoundaryReflectStatus(conv);
		pending += status.pending;
		backedOff += status.backedOff;
		failed += status.failed;
	}
	return { pending, backedOff, failed };
}

export async function retryDeskBoundaryReflect(desk: string, deskDir: string, cwd: string): Promise<number> {
	const conversations = await listBoundaryWorkConversations(desk, deskDir, cwd);
	let requeued = 0;
	for (const conv of conversations) {
		const result = await requeueFailedBoundaryWork(conv);
		requeued += result.requeuedFailed + result.resetPending;
	}
	return requeued;
}
