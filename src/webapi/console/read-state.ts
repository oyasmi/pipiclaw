/**
 * Server-held monotonic conversation read-state for Web Console unread indicators (format v2).
 *
 * Persisted atomically in `state/webapi/read-state.json` (mode 0600). Tracks a catalog epoch
 * (`catalogId`) and strictly increasing arrival order (`completionOrder`) so daemon restarts
 * never erase unread arrivals and stale/out-of-order read acks never clear newer messages.
 *
 * Pure presentation metadata: never injected into model context, memory, or OpenAI Responses payloads.
 */
import { randomUUID } from "node:crypto";
import { chmod, readFile } from "node:fs/promises";
import { join } from "node:path";
import * as log from "../../log.js";
import { writeFileAtomically } from "../../shared/atomic-file.js";
import { createSerialQueue } from "../../shared/serial-queue.js";
import { errorMessage } from "../../shared/text-utils.js";
import { isPlainObject } from "../../shared/type-guards.js";

interface PrincipalReadEntry {
	lastReadOrder?: number;
	markedUnread?: boolean;
	updatedAt: number;
}

interface PersistedReadStateV2 {
	version: 2;
	catalogId: string;
	nextOrder: number;
	conversations: Record<string, number>;
	principals: Record<string, Record<string, PrincipalReadEntry>>;
}

const READ_STATE_FILENAME = "read-state.json";

export interface MarkReadOptions {
	catalogId?: string;
	throughOrder?: number;
}

function isNonNegativeSafeInt(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export class ConversationReadStateStore {
	private catalogId: string = randomUUID();
	private nextOrder = 0;
	private readonly conversations = new Map<string, number>();
	private readonly principals = new Map<string, Map<string, PrincipalReadEntry>>();
	private readonly writes = createSerialQueue<"file">();
	private readonly filePath: string;

	private constructor(stateDir: string) {
		this.filePath = join(stateDir, READ_STATE_FILENAME);
	}

	static async open(stateDir: string): Promise<ConversationReadStateStore> {
		const store = new ConversationReadStateStore(stateDir);
		await store.load();
		return store;
	}

	private async load(): Promise<void> {
		let raw: string;
		try {
			raw = await readFile(this.filePath, "utf-8");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
			log.logWarn("webapi.read_state.load_failed", "Web Console read state load failed", {
				reason: errorMessage(error),
			});
			return;
		}
		let shouldRebuild = false;
		try {
			const parsed: unknown = JSON.parse(raw);
			if (
				!isPlainObject(parsed) ||
				parsed.version !== 2 ||
				typeof parsed.catalogId !== "string" ||
				!parsed.catalogId.trim() ||
				!isNonNegativeSafeInt(parsed.nextOrder) ||
				!isPlainObject(parsed.conversations) ||
				!isPlainObject(parsed.principals)
			) {
				shouldRebuild = true;
			} else {
				this.catalogId = parsed.catalogId;
				this.nextOrder = parsed.nextOrder;
				for (const [convId, order] of Object.entries(parsed.conversations)) {
					if (isNonNegativeSafeInt(order)) {
						this.conversations.set(convId, order);
						if (order > this.nextOrder) this.nextOrder = order;
					}
				}
				for (const [principalName, entriesObj] of Object.entries(parsed.principals)) {
					if (!isPlainObject(entriesObj)) continue;
					const map = new Map<string, PrincipalReadEntry>();
					for (const [convId, value] of Object.entries(entriesObj)) {
						if (!isPlainObject(value) || typeof value.updatedAt !== "number") continue;
						map.set(convId, {
							...(isNonNegativeSafeInt(value.lastReadOrder) ? { lastReadOrder: value.lastReadOrder } : {}),
							...(typeof value.markedUnread === "boolean" ? { markedUnread: value.markedUnread } : {}),
							updatedAt: value.updatedAt,
						});
					}
					if (map.size > 0) this.principals.set(principalName, map);
				}
			}
		} catch (error) {
			log.logWarn("webapi.read_state.parse_failed", "Web Console read state parse failed", {
				reason: errorMessage(error),
			});
			shouldRebuild = true;
		}

		if (shouldRebuild) {
			log.logWarn("webapi.read_state.rebuilt", "Web Console read state rebuilt", {
				reason: "Unexpected format or version; initialized a fresh v2 catalog",
			});
			this.catalogId = randomUUID();
			this.nextOrder = 0;
			this.conversations.clear();
			this.principals.clear();
			await this.persist();
		}
	}

	private persist(): Promise<void> {
		return this.writes.run("file", async () => {
			const principalsObj: Record<string, Record<string, PrincipalReadEntry>> = {};
			for (const [principalName, map] of this.principals.entries()) {
				principalsObj[principalName] = Object.fromEntries(map);
			}
			const snapshot: PersistedReadStateV2 = {
				version: 2,
				catalogId: this.catalogId,
				nextOrder: this.nextOrder,
				conversations: Object.fromEntries(this.conversations),
				principals: principalsObj,
			};
			await writeFileAtomically(this.filePath, `${JSON.stringify(snapshot, null, 2)}\n`);
			await chmod(this.filePath, 0o600).catch(() => undefined);
		});
	}

	private getOrCreatePrincipal(principalName: string): Map<string, PrincipalReadEntry> {
		let map = this.principals.get(principalName);
		if (!map) {
			map = new Map();
			this.principals.set(principalName, map);
		}
		return map;
	}

	getCatalogId(): string {
		return this.catalogId;
	}

	completionOrderOf(conversationId: string): number {
		return this.conversations.get(conversationId) ?? 0;
	}

	/** Record a newly arrived terminal response or proactive push and advance the monotonic counter. */
	async noteArrival(conversationId: string): Promise<number> {
		const order = ++this.nextOrder;
		this.conversations.set(conversationId, order);
		await this.persist();
		return order;
	}

	isUnread(principalName: string, conversationId: string): boolean {
		const entry = this.principals.get(principalName)?.get(conversationId);
		if (entry?.markedUnread) return true;
		const arrivalOrder = this.conversations.get(conversationId) ?? 0;
		return arrivalOrder > (entry?.lastReadOrder ?? 0);
	}

	/**
	 * Advance a principal's read cursor monotonically.
	 * When `(catalogId, throughOrder)` is supplied, stale epochs or out-of-order lower numbers are
	 * ignored without clearing newer arrivals. Returns `true` only when persisted state changed.
	 */
	async markRead(principalName: string, conversationId: string, opts?: MarkReadOptions): Promise<boolean> {
		const latestOrder = this.conversations.get(conversationId) ?? 0;
		const map = this.getOrCreatePrincipal(principalName);
		const existing = map.get(conversationId);
		const hasCursor = opts?.catalogId !== undefined || opts?.throughOrder !== undefined;

		let nextLastRead: number;
		if (hasCursor) {
			if (opts?.catalogId !== this.catalogId || !isNonNegativeSafeInt(opts?.throughOrder)) {
				return false;
			}
			const clamped = Math.min(opts.throughOrder, latestOrder);
			nextLastRead = Math.max(existing?.lastReadOrder ?? 0, clamped);
			if (existing && existing.markedUnread === false && (existing.lastReadOrder ?? 0) === nextLastRead) {
				return false;
			}
			if (existing?.markedUnread && clamped < latestOrder) {
				// Do not silently clear explicit unread flag with an older ack.
				return false;
			}
		} else {
			nextLastRead = Math.max(existing?.lastReadOrder ?? 0, latestOrder);
			if (existing && existing.markedUnread === false && (existing.lastReadOrder ?? 0) === nextLastRead) {
				return false;
			}
		}

		map.set(conversationId, {
			lastReadOrder: nextLastRead,
			markedUnread: false,
			updatedAt: Date.now(),
		});
		await this.persist();
		return true;
	}

	async markUnread(principalName: string, conversationId: string): Promise<boolean> {
		const map = this.getOrCreatePrincipal(principalName);
		const existing = map.get(conversationId);
		if (existing && existing.markedUnread === true) {
			return false;
		}
		map.set(conversationId, {
			...(existing?.lastReadOrder !== undefined ? { lastReadOrder: existing.lastReadOrder } : {}),
			markedUnread: true,
			updatedAt: Date.now(),
		});
		await this.persist();
		return true;
	}

	async deleteConversation(conversationId: string): Promise<void> {
		let changed = this.conversations.delete(conversationId);
		for (const map of this.principals.values()) {
			if (map.delete(conversationId)) changed = true;
		}
		if (changed) await this.persist();
	}
}
