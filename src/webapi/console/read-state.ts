/**
 * Server-held conversation read-state for Web Console unread indicators.
 *
 * Persisted atomically in `state/webapi/read-state.json` (mode 0600). Pure presentation metadata:
 * never injected into model context, memory, or OpenAI Responses payloads.
 */
import { chmod, readFile } from "node:fs/promises";
import { join } from "node:path";
import * as log from "../../log.js";
import { writeFileAtomically } from "../../shared/atomic-file.js";
import { createSerialQueue } from "../../shared/serial-queue.js";
import { errorMessage } from "../../shared/text-utils.js";
import { isPlainObject } from "../../shared/type-guards.js";

interface ReadStateEntry {
	lastReadResponseId?: string;
	markedUnread?: boolean;
	updatedAt: number;
}

interface PersistedReadState {
	version: 1;
	entries: Record<string, ReadStateEntry>;
}

const READ_STATE_FILENAME = "read-state.json";

function stateKey(principalName: string, conversationId: string): string {
	return `${principalName}\0${conversationId}`;
}

export class ConversationReadStateStore {
	private readonly entries = new Map<string, ReadStateEntry>();
	private readonly writes = createSerialQueue<"file">();
	private readonly filePath: string;
	private readonly bootTimeSec: number;

	private constructor(stateDir: string) {
		this.filePath = join(stateDir, READ_STATE_FILENAME);
		this.bootTimeSec = Math.floor(Date.now() / 1000);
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
		try {
			const parsed: unknown = JSON.parse(raw);
			if (!isPlainObject(parsed) || parsed.version !== 1 || !isPlainObject(parsed.entries)) return;
			for (const [key, value] of Object.entries(parsed.entries)) {
				if (!isPlainObject(value) || typeof value.updatedAt !== "number") continue;
				this.entries.set(key, {
					...(typeof value.lastReadResponseId === "string"
						? { lastReadResponseId: value.lastReadResponseId }
						: {}),
					...(typeof value.markedUnread === "boolean" ? { markedUnread: value.markedUnread } : {}),
					updatedAt: value.updatedAt,
				});
			}
		} catch (error) {
			log.logWarn("webapi.read_state.parse_failed", "Web Console read state parse failed", {
				reason: errorMessage(error),
			});
		}
	}

	private persist(): Promise<void> {
		return this.writes.run("file", async () => {
			const snapshot: PersistedReadState = {
				version: 1,
				entries: Object.fromEntries(this.entries),
			};
			await writeFileAtomically(this.filePath, `${JSON.stringify(snapshot, null, 2)}\n`);
			await chmod(this.filePath, 0o600).catch(() => undefined);
		});
	}

	isUnread(principalName: string, conversationId: string, latest?: { id: string; createdAt: number }): boolean {
		const entry = this.entries.get(stateKey(principalName, conversationId));
		if (entry?.markedUnread) return true;
		if (!latest) return false;
		if (!entry?.lastReadResponseId) {
			// Treat legacy pre-boot history as read unless explicitly flagged, while new arrivals
			// after boot without a matching cursor show up as unread.
			return latest.createdAt > this.bootTimeSec;
		}
		return entry.lastReadResponseId !== latest.id;
	}

	async markRead(principalName: string, conversationId: string, throughResponseId?: string): Promise<boolean> {
		const key = stateKey(principalName, conversationId);
		const existing = this.entries.get(key);
		const nextLastRead = throughResponseId ?? existing?.lastReadResponseId;
		if (existing && existing.markedUnread === false && existing.lastReadResponseId === nextLastRead) {
			return false;
		}
		this.entries.set(key, {
			lastReadResponseId: nextLastRead,
			markedUnread: false,
			updatedAt: Date.now(),
		});
		await this.persist();
		return true;
	}

	async markUnread(principalName: string, conversationId: string): Promise<boolean> {
		const key = stateKey(principalName, conversationId);
		const existing = this.entries.get(key);
		if (existing && existing.markedUnread === true) {
			return false;
		}
		this.entries.set(key, {
			...(existing?.lastReadResponseId ? { lastReadResponseId: existing.lastReadResponseId } : {}),
			markedUnread: true,
			updatedAt: Date.now(),
		});
		await this.persist();
		return true;
	}

	async deleteConversation(conversationId: string): Promise<void> {
		const suffix = `\0${conversationId}`;
		let changed = false;
		for (const key of [...this.entries.keys()]) {
			if (key.endsWith(suffix)) {
				this.entries.delete(key);
				changed = true;
			}
		}
		if (changed) await this.persist();
	}
}
