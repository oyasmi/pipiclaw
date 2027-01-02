/**
 * Where the Web API keeps what it has told its callers. It lives under the
 * channel's own `state/webapi/`, not in a desk, so a conversation's history survives `/desk bind`.
 *
 *   state/webapi/ 0700
 *   ├── standalone.jsonl request-scoped response snapshots (created and terminal; last wins)
 *   └── conversations/<conv_id>/
 *       ├── conversation.json { id, created_at, metadata, owner }, written atomically
 *       └── responses.jsonl a snapshot per response when created and when ended; the last wins
 *
 * Everything is read into memory once at start. A response that never reached an end (the process
 * died mid-turn) is marked failed then, once — it is never re-run, because its tools may already
 * have had effects.
 */
import { createReadStream } from "node:fs";
import { appendFile, chmod, mkdir, readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import * as log from "../log.js";
import { writeFileAtomically } from "../shared/atomic-file.js";
import { createJsonlAppender, type JsonlAppender } from "../shared/jsonl-appender.js";
import { errorMessage } from "../shared/text-utils.js";
import { isPlainObject } from "../shared/type-guards.js";
import { isConversationId, newId } from "./ids.js";
import { isTerminal, nowSeconds, type ResponseRecord } from "./response-record.js";

export type ConversationClient = "console" | "api";

export interface ConversationRecord {
	id: string;
	created_at: number;
	metadata: Record<string, string> | null;
	owner: string;
	client?: ConversationClient;
}

interface Line {
	path: string;
	record: unknown;
}

const RESTART_MESSAGE = "服务重启，回合被中断。";

const MAX_SNAPSHOT_PENDING_BYTES = 128 * 1024 * 1024;
const DEFAULT_READ_CHUNK_BYTES = 64 * 1024;
const DEFAULT_MAX_STANDALONE_RESPONSES = 500;
const DEFAULT_STANDALONE_RETENTION_SECONDS = 7 * 24 * 60 * 60;
const DEFAULT_COMPACTION_STALE_THRESHOLD = 32;

export interface WebApiStoreOptions {
	/** Chunk size for streaming JSONL recovery (tests override to exercise cross-chunk UTF-8 boundaries). */
	readChunkBytes?: number;
	/** Maximum retained terminal request-scoped responses before oldest unprotected entries are pruned. */
	maxStandaloneResponses?: number;
	/** Maximum retention age in seconds for terminal request-scoped responses. */
	standaloneRetentionSeconds?: number;
	/** Clock source in Unix epoch seconds (tests override for deterministic retention). */
	now?: () => number;
	/** Minimum duplicate/stale snapshot lines before triggering atomic JSONL compaction. */
	compactionStaleThreshold?: number;
}

export type PersistCompletedResponseResult =
	| { status: "committed"; record: ResponseRecord }
	| { status: "duplicate"; record: ResponseRecord }
	| { status: "failed" };

export class WebApiStore {
	private readonly conversations = new Map<string, ConversationRecord>();
	private readonly responses = new Map<string, ResponseRecord>();
	/** Response ids per conversation, in the order they were created. */
	private readonly order = new Map<string, string[]>();
	/** Request-scoped response ids in creation order for bounded retention pruning. */
	private standaloneOrder: string[] = [];
	/** Duplicate or skipped lines accumulated per conversation since last atomic compaction. */
	private readonly staleLinesByConv = new Map<string, number>();
	/** Duplicate or skipped lines accumulated in `standalone.jsonl` since last atomic compaction. */
	private standaloneStaleLines = 0;
	private readonly appender: JsonlAppender;
	private readonly readChunkBytes: number;
	private readonly maxStandaloneResponses: number;
	private readonly standaloneRetentionSeconds: number;
	private readonly now: () => number;
	private readonly compactionStaleThreshold: number;
	/** The tail of the disk writes `saveResponse` has queued. */
	private writes: Promise<void> = Promise.resolve();

	private constructor(
		private readonly dir: string,
		options: WebApiStoreOptions = {},
	) {
		this.readChunkBytes = options.readChunkBytes ?? DEFAULT_READ_CHUNK_BYTES;
		this.maxStandaloneResponses = Math.max(0, options.maxStandaloneResponses ?? DEFAULT_MAX_STANDALONE_RESPONSES);
		this.standaloneRetentionSeconds = options.standaloneRetentionSeconds ?? DEFAULT_STANDALONE_RETENTION_SECONDS;
		this.now = options.now ?? nowSeconds;
		this.compactionStaleThreshold = Math.max(
			1,
			options.compactionStaleThreshold ?? DEFAULT_COMPACTION_STALE_THRESHOLD,
		);
		this.appender = createJsonlAppender({
			pathFor: (_now, record) => (record as Line).path,
			recordForWrite: (record) => (record as Line).record,
			// A snapshot carries its input and its continuation, each able to hold the full set of
			// base64 images a request may attach; the default 8 MiB would refuse a legitimate one.
			maxPendingBytes: MAX_SNAPSHOT_PENDING_BYTES,
		});
	}

	/** Open the store, reading everything and failing the responses a previous run left unfinished. */
	static async open(stateDir: string, options?: WebApiStoreOptions): Promise<WebApiStore> {
		const store = new WebApiStore(stateDir, options);
		await mkdir(join(stateDir, "conversations"), { recursive: true, mode: 0o700 });
		// `mkdir -p` applies the mode to the leaf only; the whole tree must be private.
		await chmod(stateDir, 0o700);
		await chmod(join(stateDir, "conversations"), 0o700);
		await store.load();
		return store;
	}

	private conversationDir(id: string): string {
		return join(this.dir, "conversations", id);
	}

	private async load(): Promise<void> {
		let names: string[] = [];
		try {
			names = await readdir(join(this.dir, "conversations"));
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
			log.logEvent("error", "webapi.store.read_failed", "Web API store read failed", {
				fields: {
					category: "conversations_dir",
					code: (error as NodeJS.ErrnoException).code,
					reason: errorMessage(error),
				},
			});
			throw error;
		}
		for (const name of names.filter(isConversationId).sort()) {
			const conversation = await this.readConversation(name);
			if (!conversation) continue;
			this.conversations.set(conversation.id, conversation);
			await this.readResponses(conversation.id);
		}
		await this.readResponses();
		let interrupted = 0;
		for (const record of this.responses.values()) {
			if (isTerminal(record.status)) continue;
			interrupted++;
			record.status = "failed";
			record.error = { code: "server_error", message: RESTART_MESSAGE };
			record.completed_at = this.now();
			if (record.request_scoped) {
				this.standaloneStaleLines++;
			} else {
				this.staleLinesByConv.set(
					record.conversation_id,
					(this.staleLinesByConv.get(record.conversation_id) ?? 0) + 1,
				);
			}
		}
		if (interrupted > 0) {
			log.logWarn("webapi.store.interrupted", "Responses left unfinished by a restart were marked failed", {
				fields: { count: interrupted },
			});
		}
		for (const [conversationId, stale] of [...this.staleLinesByConv.entries()]) {
			if (stale > 0) await this.compactConversation(conversationId);
		}
		const evicted = this.pruneStandalone();
		if (evicted > 0 || this.standaloneStaleLines > 0) {
			await this.compactStandalone();
		}
	}

	private async readConversation(id: string): Promise<ConversationRecord | undefined> {
		try {
			const parsed: unknown = JSON.parse(
				await readFile(join(this.conversationDir(id), "conversation.json"), "utf-8"),
			);
			if (
				isPlainObject(parsed) &&
				parsed.id === id &&
				typeof parsed.created_at === "number" &&
				typeof parsed.owner === "string"
			) {
				const client = parsed.client === "console" || parsed.client === "api" ? parsed.client : undefined;
				return {
					id,
					created_at: parsed.created_at,
					owner: parsed.owner,
					metadata: isPlainObject(parsed.metadata) ? (parsed.metadata as Record<string, string>) : null,
					...(client ? { client } : {}),
				};
			}
		} catch (error) {
			log.logWarn("webapi.store.conversation_unreadable", "Conversation record skipped", {
				reason: errorMessage(error),
				fields: { conversationId: id },
			});
		}
		return undefined;
	}

	private async readResponses(conversationId?: string): Promise<void> {
		const path = conversationId
			? join(this.conversationDir(conversationId), "responses.jsonl")
			: join(this.dir, "standalone.jsonl");
		const ids: string[] = [];
		let staleLines = 0;
		const processLine = (line: string): void => {
			if (!line.trim()) return;
			try {
				const record = JSON.parse(line) as ResponseRecord;
				if (
					!isPlainObject(record) ||
					typeof record.id !== "string" ||
					(conversationId ? record.conversation_id !== conversationId : record.request_scoped !== true)
				) {
					throw new Error("not a response snapshot");
				}
				if (!this.responses.has(record.id)) ids.push(record.id);
				else staleLines++;
				this.responses.set(record.id, record);
			} catch (error) {
				staleLines++;
				log.logWarn("webapi.store.line_skipped", "Unreadable response snapshot skipped", {
					reason: errorMessage(error),
					fields: { conversationId },
				});
			}
		};

		let hasBytes = false;
		let lastByte = -1;
		const decoder = new StringDecoder("utf8");
		let parts: string[] = [];
		try {
			const stream = createReadStream(path, { highWaterMark: this.readChunkBytes });
			for await (const rawChunk of stream) {
				const chunk = rawChunk as Buffer;
				if (chunk.length === 0) continue;
				hasBytes = true;
				lastByte = chunk[chunk.length - 1]!;
				const text = decoder.write(chunk);
				let start = 0;
				let nl = text.indexOf("\n", start);
				while (nl !== -1) {
					const piece = text.slice(start, nl);
					processLine(parts.length > 0 ? `${parts.join("")}${piece}` : piece);
					parts = [];
					start = nl + 1;
					nl = text.indexOf("\n", start);
				}
				if (start < text.length) parts.push(start > 0 ? text.slice(start) : text);
			}
			const tail = decoder.end();
			if (tail.length > 0) parts.push(tail);
			if (parts.length > 0) processLine(parts.join(""));
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
			log.logEvent("error", "webapi.store.read_failed", "Web API store read failed", {
				fields: {
					category: conversationId ? "conversation_responses" : "standalone_responses",
					...(conversationId ? { conversationId } : {}),
					code: (error as NodeJS.ErrnoException).code,
					reason: errorMessage(error),
				},
			});
			throw error;
		}
		// A crash can leave a partial last line; end it, or the next snapshot would be glued onto it and lost.
		if (hasBytes && lastByte !== 0x0a) {
			await appendFile(path, "\n");
		}
		if (conversationId) {
			this.order.set(conversationId, ids);
			if (staleLines > 0) this.staleLinesByConv.set(conversationId, staleLines);
		} else {
			this.standaloneOrder = ids;
			this.standaloneStaleLines = staleLines;
		}
	}

	// ---- conversations ---------------------------------------------------------------------

	async createConversation(
		owner: string,
		metadata: Record<string, string> | null,
		id: string = newId("conv"),
		options?: { client?: ConversationClient },
	): Promise<ConversationRecord> {
		const record: ConversationRecord = {
			id,
			created_at: nowSeconds(),
			metadata,
			owner,
			...(options?.client ? { client: options.client } : {}),
		};
		this.conversations.set(record.id, record);
		this.order.set(record.id, []);
		await this.writeConversation(record);
		return record;
	}

	async markConversationClient(id: string, client: ConversationClient): Promise<ConversationRecord | undefined> {
		const existing = this.conversations.get(id);
		if (!existing) return undefined;
		if (existing.client === client) return existing;
		const updated: ConversationRecord = { ...existing, client };
		await this.writeConversation(updated);
		this.conversations.set(id, updated);
		return updated;
	}

	getConversation(id: string): ConversationRecord | undefined {
		return this.conversations.get(id);
	}

	listConversations(): ConversationRecord[] {
		return [...this.conversations.values()];
	}

	async updateConversationMetadata(id: string, metadata: Record<string, string> | null): Promise<ConversationRecord> {
		const existing = this.conversations.get(id);
		if (!existing) throw new Error(`Unknown conversation ${id}`);
		const updated = { ...existing, metadata };
		await this.writeConversation(updated);
		this.conversations.set(id, updated);
		return updated;
	}

	/**
	 * Forget a conversation and its responses, and remove its directory.
	 */
	async deleteConversation(id: string): Promise<void> {
		for (const responseId of this.order.get(id) ?? []) this.responses.delete(responseId);
		this.order.delete(id);
		this.staleLinesByConv.delete(id);
		this.conversations.delete(id);
		// Snapshots queued before the delete must not recreate the directory afterwards.
		await this.writes;
		await rm(this.conversationDir(id), { recursive: true, force: true });
	}

	private async writeConversation(record: ConversationRecord): Promise<void> {
		await writeFileAtomically(
			join(this.conversationDir(record.id), "conversation.json"),
			`${JSON.stringify(record)}\n`,
		);
	}

	// ---- responses -------------------------------------------------------------------------

	getResponse(id: string): ResponseRecord | undefined {
		return this.responses.get(id);
	}

	/** A conversation's responses, oldest first. */
	listResponses(conversationId: string): ResponseRecord[] {
		return (this.order.get(conversationId) ?? []).flatMap((id) => {
			const record = this.responses.get(id);
			return record ? [record] : [];
		});
	}

	latestResponseId(conversationId: string): string | undefined {
		return this.order.get(conversationId)?.at(-1);
	}

	/**
	 * Record a response's current state: the first call for an id also registers it in the conversation.
	 * Registration is immediate; the disk writes happen in call order, so the last snapshot on disk is
	 * always the last one saved.
	 */
	saveResponse(record: ResponseRecord): Promise<void> {
		if (record.request_scoped && record.store === false) return Promise.resolve();
		// A late snapshot of a deleted conversation's response (one that was settling) is dropped.
		if (!record.request_scoped && !this.conversations.has(record.conversation_id)) return Promise.resolve();
		const isNew = !this.responses.has(record.id);
		this.responses.set(record.id, record);

		let compactTarget: "standalone" | "conversation" | undefined;
		if (record.request_scoped) {
			if (isNew) {
				this.standaloneOrder.push(record.id);
			} else {
				this.standaloneStaleLines++;
			}
			if (isTerminal(record.status)) {
				const evicted = this.pruneStandalone();
				if (evicted > 0 || this.standaloneStaleLines >= this.compactionStaleThreshold) {
					compactTarget = "standalone";
				}
			}
		} else {
			if (isNew) {
				const ids = this.order.get(record.conversation_id) ?? [];
				ids.push(record.id);
				this.order.set(record.conversation_id, ids);
			} else {
				this.staleLinesByConv.set(
					record.conversation_id,
					(this.staleLinesByConv.get(record.conversation_id) ?? 0) + 1,
				);
			}
			if (isTerminal(record.status)) {
				const stale = this.staleLinesByConv.get(record.conversation_id) ?? 0;
				const uniqueCount = this.order.get(record.conversation_id)?.length ?? 0;
				// Require stale lines to reach at least half the retained count (above the floor) so
				// compaction stays amortized O(1) per turn while capping on-disk duplicate bloat.
				if (stale >= Math.max(this.compactionStaleThreshold, Math.ceil(uniqueCount / 2))) {
					compactTarget = "conversation";
				}
			}
		}

		const snapshot = structuredClone(record);
		const written = this.writes.then(async () => {
			if (compactTarget === "standalone") {
				await this.compactStandalone();
			} else if (compactTarget === "conversation") {
				await this.compactConversation(snapshot.conversation_id);
			} else {
				await this.appendSnapshot(snapshot);
			}
		});
		this.writes = written.catch(() => undefined);
		return written;
	}

	/**
	 * Persist a terminal proactive notice (e.g. task report/receipt) before exposing it in memory.
	 * Returns `{ status: "committed", record }` on first write (carrying the committed
	 * `previous_response_id`), `{ status: "duplicate", record }` when a terminal record with the
	 * same id already exists (serial, concurrent, or post-restart replay), and `{ status: "failed" }`
	 * leaving memory untouched on write error.
	 */
	persistCompletedResponse(record: ResponseRecord): Promise<PersistCompletedResponseResult> {
		if (!this.conversations.has(record.conversation_id)) return Promise.resolve({ status: "failed" });
		const result = this.writes.then(async (): Promise<PersistCompletedResponseResult> => {
			if (!this.conversations.has(record.conversation_id)) return { status: "failed" };
			const existing = this.responses.get(record.id);
			if (existing && isTerminal(existing.status)) {
				return { status: "duplicate", record: structuredClone(existing) };
			}
			const committed: ResponseRecord = structuredClone({
				...record,
				previous_response_id: this.latestResponseId(record.conversation_id) ?? null,
			});
			try {
				await this.appendSnapshot(committed);
			} catch (error) {
				log.logWarn("webapi.response.persist_failed", "Response snapshot write failed", {
					reason: errorMessage(error),
					fields: { responseId: committed.id, conversationId: committed.conversation_id },
				});
				return { status: "failed" };
			}
			const isNew = !this.responses.has(committed.id);
			this.responses.set(committed.id, committed);
			if (isNew) {
				const ids = this.order.get(committed.conversation_id) ?? [];
				ids.push(committed.id);
				this.order.set(committed.conversation_id, ids);
			} else {
				this.staleLinesByConv.set(
					committed.conversation_id,
					(this.staleLinesByConv.get(committed.conversation_id) ?? 0) + 1,
				);
			}
			return { status: "committed", record: structuredClone(committed) };
		});
		this.writes = result.then(
			() => undefined,
			() => undefined,
		);
		return result;
	}

	/**
	 * Atomically rewrite a conversation's stored responses (used by Fork seeding and Rewind).
	 * Drains queued appends first so no earlier snapshot can land after the atomic replacement.
	 * Returns the records removed from the conversation.
	 */
	replaceConversationResponses(
		conversationId: string,
		nextRecords: readonly ResponseRecord[],
	): Promise<ResponseRecord[]> {
		if (!this.conversations.has(conversationId)) {
			return Promise.reject(new Error(`Unknown conversation ${conversationId}`));
		}
		const snapshots = nextRecords.map((record) => structuredClone(record));
		const result = this.writes.then(async (): Promise<ResponseRecord[]> => {
			if (!this.conversations.has(conversationId)) {
				throw new Error(`Unknown conversation ${conversationId}`);
			}
			await this.appender.flush();
			const responsesPath = join(this.conversationDir(conversationId), "responses.jsonl");
			const serialized = snapshots.map((record) => JSON.stringify(record)).join("\n");
			await writeFileAtomically(responsesPath, serialized ? `${serialized}\n` : "");
			await chmod(responsesPath, 0o600).catch(() => undefined);

			const previousIds = this.order.get(conversationId) ?? [];
			const nextIds = new Set(snapshots.map((record) => record.id));
			const removed: ResponseRecord[] = [];
			for (const prevId of previousIds) {
				const prevRecord = this.responses.get(prevId);
				if (prevRecord && !nextIds.has(prevId)) removed.push(prevRecord);
				this.responses.delete(prevId);
			}
			const orderedIds: string[] = [];
			for (const record of snapshots) {
				this.responses.set(record.id, record);
				orderedIds.push(record.id);
			}
			this.order.set(conversationId, orderedIds);
			this.staleLinesByConv.delete(conversationId);
			return removed;
		});
		this.writes = result.then(
			() => undefined,
			() => undefined,
		);
		return result;
	}

	/**
	 * Prune terminal request-scoped responses outside retention or count limits while preserving
	 * `context_parent` chains of retained responses up to a safety ceiling.
	 */
	private pruneStandalone(): number {
		if (this.standaloneOrder.length === 0) return 0;
		const cutoff = this.now() - this.standaloneRetentionSeconds;
		const kept = new Set<string>();
		let nonTerminalCount = 0;

		for (const id of this.standaloneOrder) {
			const record = this.responses.get(id);
			if (record && !isTerminal(record.status)) {
				kept.add(id);
				nonTerminalCount++;
			}
		}

		let directTerminalKept = 0;
		for (let i = this.standaloneOrder.length - 1; i >= 0; i--) {
			const id = this.standaloneOrder[i]!;
			if (kept.has(id)) continue;
			const record = this.responses.get(id);
			if (!record) continue;
			const timestamp = record.completed_at ?? record.created_at;
			if (this.standaloneRetentionSeconds >= 0 && timestamp < cutoff) continue;
			if (directTerminalKept < this.maxStandaloneResponses) {
				kept.add(id);
				directTerminalKept++;
			}
		}

		const hardCeiling = nonTerminalCount + this.maxStandaloneResponses * 2;
		for (let i = this.standaloneOrder.length - 1; i >= 0; i--) {
			const id = this.standaloneOrder[i]!;
			if (!kept.has(id)) continue;
			let current = this.responses.get(id);
			const seen = new Set<string>([id]);
			while (current?.request_scoped && !current.continuation && current.context_parent) {
				const parentId = current.context_parent;
				if (seen.has(parentId)) break;
				seen.add(parentId);
				const parent = this.responses.get(parentId);
				if (!parent || !parent.request_scoped) break;
				if (!kept.has(parentId)) {
					if (kept.size >= hardCeiling) break;
					kept.add(parentId);
				}
				current = parent;
			}
		}

		let evicted = 0;
		const nextOrder: string[] = [];
		for (const id of this.standaloneOrder) {
			if (kept.has(id)) {
				nextOrder.push(id);
			} else {
				this.responses.delete(id);
				evicted++;
			}
		}
		this.standaloneOrder = nextOrder;
		return evicted;
	}

	private async compactConversation(conversationId: string): Promise<void> {
		if (!this.conversations.has(conversationId)) return;
		await this.appender.flush();
		if (!this.conversations.has(conversationId)) return;
		const snapshots = this.listResponses(conversationId);
		const responsesPath = join(this.conversationDir(conversationId), "responses.jsonl");
		const serialized = snapshots.map((record) => JSON.stringify(record)).join("\n");
		await writeFileAtomically(responsesPath, serialized ? `${serialized}\n` : "");
		await chmod(responsesPath, 0o600).catch(() => undefined);
		this.staleLinesByConv.delete(conversationId);
	}

	private async compactStandalone(): Promise<void> {
		await this.appender.flush();
		const snapshots = this.standaloneOrder.flatMap((id) => {
			const record = this.responses.get(id);
			return record ? [record] : [];
		});
		const standalonePath = join(this.dir, "standalone.jsonl");
		const serialized = snapshots.map((record) => JSON.stringify(record)).join("\n");
		await writeFileAtomically(standalonePath, serialized ? `${serialized}\n` : "");
		await chmod(standalonePath, 0o600).catch(() => undefined);
		this.standaloneStaleLines = 0;
	}

	private appendSnapshot(record: ResponseRecord): Promise<void> {
		return this.appender.appendStrict({
			path: record.request_scoped
				? join(this.dir, "standalone.jsonl")
				: join(this.conversationDir(record.conversation_id), "responses.jsonl"),
			record,
		});
	}

	async close(): Promise<void> {
		await this.writes;
		await this.appender.close();
	}
}
