/**
 * Persistent non-secret metadata store for `request_private_input`.
 *
 * Persisted atomically in `state/webapi/private-inputs.json` (mode 0600). Secret values are NEVER
 * written here (not even hashed or truncated). On daemon startup, any leftover `writing` entry
 * is marked `failed` so users can inspect the target path and recover explicitly.
 */
import { randomBytes } from "node:crypto";
import { chmod, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { PrivateInputRecord, PrivateInputStatus } from "../../channel/private-input.js";
import * as log from "../../log.js";
import { writeFileAtomically } from "../../shared/atomic-file.js";
import { createSerialQueue } from "../../shared/serial-queue.js";
import { errorMessage } from "../../shared/text-utils.js";
import { isPlainObject } from "../../shared/type-guards.js";

export const PRIVATE_INPUT_TTL_MS = 30 * 60 * 1000;
const FILENAME = "private-inputs.json";
const MAX_RETAINED_RECORDS = 200;

interface PersistedPrivateInputs {
	version: 1;
	records: PrivateInputRecord[];
}

function isStatus(value: unknown): value is PrivateInputStatus {
	return (
		value === "waiting" ||
		value === "writing" ||
		value === "saved" ||
		value === "cancelled" ||
		value === "expired" ||
		value === "failed"
	);
}

export class PrivateInputStore {
	private readonly records = new Map<string, PrivateInputRecord>();
	private readonly fileWrites = createSerialQueue<"file">();
	private readonly transitions = createSerialQueue<string>();
	private readonly filePath: string;

	private constructor(stateDir: string) {
		this.filePath = join(stateDir, FILENAME);
	}

	static async open(stateDir: string): Promise<PrivateInputStore> {
		const store = new PrivateInputStore(stateDir);
		await store.load();
		return store;
	}

	private async load(): Promise<void> {
		let raw: string;
		try {
			raw = await readFile(this.filePath, "utf-8");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
			log.logWarn("webapi.private_input.load_failed", "Private input store load failed", {
				reason: errorMessage(error),
			});
			return;
		}
		let recovered = false;
		try {
			const parsed: unknown = JSON.parse(raw);
			if (!isPlainObject(parsed) || parsed.version !== 1 || !Array.isArray(parsed.records)) return;
			for (const entry of parsed.records) {
				if (
					!isPlainObject(entry) ||
					typeof entry.id !== "string" ||
					typeof entry.conversationId !== "string" ||
					typeof entry.channelId !== "string" ||
					typeof entry.desk !== "string" ||
					typeof entry.owner !== "string" ||
					typeof entry.destination !== "string" ||
					typeof entry.purpose !== "string" ||
					!isStatus(entry.status) ||
					typeof entry.createdAt !== "number" ||
					typeof entry.expiresAt !== "number"
				) {
					continue;
				}
				let status = entry.status;
				let error = typeof entry.error === "string" ? entry.error : undefined;
				if (status === "writing") {
					status = "failed";
					error = "写入过程被中断，请人工检查目标文件后重试。";
					recovered = true;
				}
				this.records.set(entry.id, {
					id: entry.id,
					conversationId: entry.conversationId,
					channelId: entry.channelId,
					desk: entry.desk,
					owner: entry.owner,
					destination: entry.destination,
					purpose: entry.purpose,
					status,
					createdAt: entry.createdAt,
					expiresAt: entry.expiresAt,
					...(error ? { error } : {}),
					...(entry.notified === true ? { notified: true } : {}),
				});
			}
		} catch (error) {
			log.logWarn("webapi.private_input.parse_failed", "Private input store parse failed", {
				reason: errorMessage(error),
			});
		}
		if (recovered) {
			await this.persist();
		}
	}

	private persist(): Promise<void> {
		return this.fileWrites.run("file", async () => {
			const records = [...this.records.values()];
			if (records.length > MAX_RETAINED_RECORDS) {
				records.splice(0, records.length - MAX_RETAINED_RECORDS);
				this.records.clear();
				for (const rec of records) this.records.set(rec.id, rec);
			}
			const snapshot: PersistedPrivateInputs = { version: 1, records };
			await writeFileAtomically(this.filePath, `${JSON.stringify(snapshot, null, 2)}\n`);
			await chmod(this.filePath, 0o600).catch(() => undefined);
		});
	}

	async register(input: {
		conversationId: string;
		channelId: string;
		desk: string;
		owner: string;
		destination: string;
		purpose: string;
	}): Promise<PrivateInputRecord> {
		const now = Date.now();
		const record: PrivateInputRecord = {
			id: `pin_${randomBytes(12).toString("hex")}`,
			conversationId: input.conversationId,
			channelId: input.channelId,
			desk: input.desk,
			owner: input.owner,
			destination: input.destination,
			purpose: input.purpose,
			status: "waiting",
			createdAt: now,
			expiresAt: now + PRIVATE_INPUT_TTL_MS,
		};
		this.records.set(record.id, record);
		await this.persist();
		return { ...record };
	}

	get(requestId: string): PrivateInputRecord | undefined {
		const record = this.records.get(requestId);
		if (!record) return undefined;
		if (record.status === "waiting" && Date.now() >= record.expiresAt) {
			return { ...record, status: "expired", error: "录入请求已过期，请让助手重新发起。" };
		}
		return { ...record };
	}

	runExclusive<T>(requestId: string, fn: () => Promise<T>): Promise<T> {
		return this.transitions.run(requestId, fn);
	}

	async updateStatus(
		requestId: string,
		status: PrivateInputStatus,
		extra?: { error?: string; notified?: boolean },
	): Promise<PrivateInputRecord | undefined> {
		const existing = this.records.get(requestId);
		if (!existing) return undefined;
		const next: PrivateInputRecord = {
			...existing,
			status,
			...(extra?.error !== undefined
				? { error: extra.error }
				: status === "saved" || status === "cancelled"
					? {}
					: existing.error
						? { error: existing.error }
						: {}),
			...(extra?.notified !== undefined
				? { notified: extra.notified }
				: existing.notified
					? { notified: true }
					: {}),
		};
		if (status === "saved" || status === "cancelled") {
			delete next.error;
		}
		this.records.set(requestId, next);
		await this.persist();
		return { ...next };
	}
}
