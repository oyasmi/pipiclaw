/** Durable pre-compaction and /new reflect outbox. Inference never holds up the boundary hook. */
import { createHash } from "node:crypto";
import { access, link, readdir, readFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { type Api, contentText, type Model } from "@earendil-works/pi-ai";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { getMemoryWorkDir } from "../desk/paths.js";
import type { DeskConversation } from "../desk/types.js";
import * as log from "../log.js";
import type { ModelRequests } from "../models/requests.js";
import { createAtomicTempPath, syncDirectoryBestEffort, writeFileAtomically } from "../shared/atomic-file.js";
import { formatLocalTime } from "../shared/local-time.js";
import { isNodeError } from "../shared/os.js";
import { errorMessage } from "../shared/text-utils.js";
import { isRecord } from "../shared/type-guards.js";
import { extractAnchors } from "./anchors.js";
import { type DeskMemoryQueue, getDeskMemoryQueue } from "./desk-memory-queue.js";
import { readMemoryMaintenanceState, updateMemoryMaintenanceState } from "./maintenance-state.js";
import { runReflect } from "./reflect.js";
import { reviewLogEntryFor, tryAppendMemoryReviewLog } from "./review-log.js";
import { redactSecrets } from "./secret-redaction.js";
import { MEMORY_TRANSCRIPT_MAX_CHARS, selectMemorySourceBatch } from "./source-window.js";
import { sanitizeMessagesForMemory } from "./transcript.js";

const MAX_BOUNDARY_ATTEMPTS = 4;
const BOUNDARY_RETRY_DELAYS_MS = [60_000, 300_000, 900_000] as const;
const MIN_BOUNDARY_BATCH_CHARS = 7_000;
const MAX_TOOL_ANCHORS = 500;
const MAX_TOOL_ANCHOR_BYTES = 16_384;
const DRAIN_BUDGET_MS = 120_000;
const WORK_FILE_RE = /^[a-f0-9]{32}\.json$/;

interface BoundaryWork {
	version: 1;
	id: string;
	createdAt: number;
	/** Remaining source ids, including metadata; the work id stays stable while batches drain. */
	entryIds: string[];
	messages: Array<{ entryId: string; message: AgentMessage }>;
	/** Compact anchor evidence extracted from omitted tool results so reflect keeps provenance. */
	toolAnchors?: string[];
	attempts?: number;
	nextRetryAt?: number;
	lastError?: string;
	maxBatchChars?: number;
}

export interface BoundaryReflectStatus {
	pending: number;
	due: number;
	backedOff: number;
	failed: number;
	nextRetryAt?: number;
	lastError?: string;
}

function workDir(conversation: DeskConversation): string {
	return join(getMemoryWorkDir(conversation.deskDir), conversation.conversation);
}

function failedDir(conversation: DeskConversation): string {
	return join(workDir(conversation), "failed");
}

async function listJsonFiles(dir: string): Promise<string[]> {
	try {
		return (await readdir(dir)).filter((name) => WORK_FILE_RE.test(name)).sort();
	} catch (error) {
		if (isNodeError(error) && error.code === "ENOENT") return [];
		throw error;
	}
}

async function pendingFiles(conversation: DeskConversation): Promise<string[]> {
	return listJsonFiles(workDir(conversation));
}

async function completed(conversation: DeskConversation, id: string): Promise<boolean> {
	try {
		await access(join(workDir(conversation), `${id}.done`));
		return true;
	} catch (error) {
		if (isNodeError(error) && error.code === "ENOENT") return false;
		throw error;
	}
}

function isValidBoundaryWork(value: unknown, expectedId: string): value is BoundaryWork {
	if (
		!isRecord(value) ||
		value.version !== 1 ||
		typeof value.createdAt !== "number" ||
		!Number.isFinite(value.createdAt) ||
		value.id !== expectedId ||
		!Array.isArray(value.entryIds) ||
		value.entryIds.length === 0 ||
		!value.entryIds.every((id) => typeof id === "string") ||
		!Array.isArray(value.messages) ||
		!value.messages.every(
			(item) =>
				isRecord(item) &&
				typeof item.entryId === "string" &&
				isRecord(item.message) &&
				["user", "assistant"].includes(String(item.message.role)),
		)
	) {
		return false;
	}
	if (
		value.toolAnchors !== undefined &&
		(!Array.isArray(value.toolAnchors) || !value.toolAnchors.every((anchor) => typeof anchor === "string"))
	) {
		return false;
	}
	if (value.attempts !== undefined && (typeof value.attempts !== "number" || !Number.isFinite(value.attempts))) {
		return false;
	}
	if (
		value.nextRetryAt !== undefined &&
		(typeof value.nextRetryAt !== "number" || !Number.isFinite(value.nextRetryAt))
	) {
		return false;
	}
	if (
		value.maxBatchChars !== undefined &&
		(typeof value.maxBatchChars !== "number" || !Number.isFinite(value.maxBatchChars))
	) {
		return false;
	}
	return value.lastError === undefined || typeof value.lastError === "string";
}

function stripImagePayloads(message: AgentMessage): AgentMessage {
	if (message.role !== "user" || !Array.isArray(message.content)) return message;
	if (!message.content.some((part) => part.type === "image")) return message;
	return {
		...message,
		content: message.content.map((part) =>
			part.type === "image" ? { type: "text" as const, text: "[image]" } : part,
		),
	};
}

function collectToolAnchors(entries: SessionEntry[]): string[] {
	const anchors = new Set<string>();
	let bytes = 0;
	for (const entry of entries) {
		if (entry.type !== "message" || entry.message.role !== "toolResult") continue;
		const text = redactSecrets(contentText(entry.message.content));
		for (const anchor of extractAnchors(text)) {
			if (anchors.has(anchor)) continue;
			const nextBytes = bytes + Buffer.byteLength(anchor, "utf8") + 1;
			if (anchors.size >= MAX_TOOL_ANCHORS || nextBytes > MAX_TOOL_ANCHOR_BYTES) return [...anchors];
			anchors.add(anchor);
			bytes = nextBytes;
		}
	}
	return [...anchors];
}

async function quarantineWorkFile(
	conversation: DeskConversation,
	file: string,
	reason: string,
	payload: string | BoundaryWork,
): Promise<void> {
	const dir = failedDir(conversation);
	const content = typeof payload === "string" ? payload : `${JSON.stringify(payload)}\n`;
	await writeFileAtomically(join(dir, file), content);
	syncDirectoryBestEffort(dir);
	await unlink(join(workDir(conversation), file)).catch(() => undefined);
	log.logWarn("memory.boundary.quarantined", "Boundary memory work quarantined", {
		channelId: conversation.channelId,
		reason,
		fields: { file },
	});
	await tryAppendMemoryReviewLog(conversation.deskDir, {
		timestamp: formatLocalTime(),
		channelId: conversation.channelId,
		reason: "reflect-boundary",
		correlationId: file.slice(0, -5),
		error: `quarantined: ${reason}`,
	});
}

export async function hasBoundaryReflectWork(conversation: DeskConversation): Promise<boolean> {
	return (await pendingFiles(conversation)).length > 0;
}

/** True only when at least one snapshot is due to run (or corrupt and ready to be quarantined). */
export async function hasDueBoundaryReflectWork(conversation: DeskConversation, now = Date.now()): Promise<boolean> {
	const files = await pendingFiles(conversation);
	for (const file of files) {
		const id = file.slice(0, -5);
		if (await completed(conversation, id)) return true;
		try {
			const parsed: unknown = JSON.parse(await readFile(join(workDir(conversation), file), "utf8"));
			if (!isValidBoundaryWork(parsed, id)) return true;
			if (parsed.nextRetryAt === undefined || parsed.nextRetryAt <= now) return true;
		} catch {
			return true;
		}
	}
	return false;
}

export async function getBoundaryReflectStatus(
	conversation: DeskConversation,
	now = Date.now(),
): Promise<BoundaryReflectStatus> {
	const files = await pendingFiles(conversation);
	const failedFiles = await listJsonFiles(failedDir(conversation));
	let due = 0;
	let backedOff = 0;
	let nextRetryAt: number | undefined;
	let lastError: string | undefined;
	for (const file of files) {
		const id = file.slice(0, -5);
		if (await completed(conversation, id)) {
			due++;
			continue;
		}
		try {
			const parsed: unknown = JSON.parse(await readFile(join(workDir(conversation), file), "utf8"));
			if (!isValidBoundaryWork(parsed, id)) {
				due++;
				continue;
			}
			if (parsed.nextRetryAt !== undefined && parsed.nextRetryAt > now) {
				backedOff++;
				if (nextRetryAt === undefined || parsed.nextRetryAt < nextRetryAt) nextRetryAt = parsed.nextRetryAt;
			} else {
				due++;
			}
			if (!lastError && parsed.lastError) lastError = parsed.lastError;
		} catch {
			due++;
		}
	}
	if (!lastError && failedFiles.length > 0) {
		try {
			const raw = JSON.parse(await readFile(join(failedDir(conversation), failedFiles.at(-1)!), "utf8")) as unknown;
			if (isRecord(raw) && typeof raw.lastError === "string") lastError = raw.lastError;
		} catch {
			// Ignore unreadable dead-letter files during passive inspection.
		}
	}
	return {
		pending: files.length,
		due,
		backedOff,
		failed: failedFiles.length,
		...(nextRetryAt !== undefined ? { nextRetryAt } : {}),
		...(lastError ? { lastError } : {}),
	};
}

/** Requeue quarantined boundary work and clear backoff timers on pending items. */
export async function requeueFailedBoundaryWork(
	conversation: DeskConversation,
): Promise<{ requeuedFailed: number; resetPending: number }> {
	const queue = getDeskMemoryQueue();
	return queue.run(conversation, async () => {
		let requeuedFailed = 0;
		let resetPending = 0;
		const deadDir = failedDir(conversation);
		const liveDir = workDir(conversation);
		for (const file of await listJsonFiles(deadDir)) {
			const id = file.slice(0, -5);
			const sourcePath = join(deadDir, file);
			try {
				const parsed: unknown = JSON.parse(await readFile(sourcePath, "utf8"));
				if (!isValidBoundaryWork(parsed, id)) continue;
				const { attempts: _a, nextRetryAt: _n, lastError: _e, ...rest } = parsed;
				const reset: BoundaryWork = { ...rest, maxBatchChars: MEMORY_TRANSCRIPT_MAX_CHARS };
				await writeFileAtomically(join(liveDir, file), `${JSON.stringify(reset)}\n`);
				await unlink(sourcePath).catch(() => undefined);
				requeuedFailed++;
			} catch {
				// Leave unreadable dead-letter artifacts intact for operator inspection.
			}
		}
		for (const file of await pendingFiles(conversation)) {
			const id = file.slice(0, -5);
			const targetPath = join(liveDir, file);
			try {
				const parsed: unknown = JSON.parse(await readFile(targetPath, "utf8"));
				if (!isValidBoundaryWork(parsed, id)) continue;
				if (parsed.nextRetryAt !== undefined || (parsed.attempts ?? 0) > 0) {
					const { attempts: _a, nextRetryAt: _n, lastError: _e, ...rest } = parsed;
					await writeFileAtomically(targetPath, `${JSON.stringify(rest)}\n`);
					resetPending++;
				}
			} catch {
				// Corrupt pending entries will be quarantined by the next drain pass.
			}
		}
		return { requeuedFailed, resetPending };
	});
}

/** Persist before context is replaced. No desk-memory queue/lock or model request on this path. */
export async function enqueueBoundaryReflectWork(
	conversation: DeskConversation,
	entries: SessionEntry[],
	firstKeptEntryId: string,
	signal: AbortSignal,
): Promise<void> {
	signal.throwIfAborted();
	const cut = entries.findIndex((entry) => entry.id === firstKeptEntryId);
	if (cut < 0) throw new Error("Cannot preserve compaction memory: kept entry is missing. Use /new to recover.");
	await enqueueBoundaryReflectEntries(conversation, entries.slice(0, cut), signal);
}

/** Also used by /new: publishing a snapshot never takes the inference/desk-memory lock. */
export async function enqueueBoundaryReflectEntries(
	conversation: DeskConversation,
	entries: SessionEntry[],
	signal?: AbortSignal,
): Promise<void> {
	signal?.throwIfAborted();
	if (entries.length === 0) return;
	const id = createHash("sha256")
		.update(entries.map((entry) => entry.id).join("\0"))
		.digest("hex")
		.slice(0, 32);
	if (await completed(conversation, id)) return;
	const toolAnchors = collectToolAnchors(entries);
	const work: BoundaryWork = {
		version: 1,
		id,
		createdAt: Date.now(),
		entryIds: entries.map((entry) => entry.id),
		messages: entries.flatMap((entry) =>
			entry.type === "message"
				? sanitizeMessagesForMemory([entry.message]).map((message) => ({
						entryId: entry.id,
						message: stripImagePayloads(message),
					}))
				: [],
		),
		...(toolAnchors.length > 0 ? { toolAnchors } : {}),
	};
	const path = join(workDir(conversation), `${id}.json`);
	const temporary = createAtomicTempPath(path);
	try {
		await writeFileAtomically(temporary, `${JSON.stringify(work)}\n`);
		signal?.throwIfAborted();
		// Publish once: a duplicate enqueue must never restore already-processed batches.
		await link(temporary, path).catch((error) => {
			if (!isNodeError(error) || error.code !== "EEXIST") throw error;
		});
		syncDirectoryBestEffort(workDir(conversation));
	} finally {
		await unlink(temporary).catch(() => undefined);
	}
	signal?.throwIfAborted();
}

export interface BoundaryReflectOptions {
	conversation: DeskConversation;
	workspaceDir: string;
	appHomeDir: string;
	model: Model<Api>;
	modelRequests: ModelRequests;
	resolveFallbackModel?: () => Promise<Model<Api> | null>;
	queue?: DeskMemoryQueue;
	/** Maximum model-calling batches processed in a single drain. Defaults to 1. */
	maxBatches?: number;
	/** Bypass per-item retry backoff (used by manual `/memory retry`). */
	ignoreBackoff?: boolean;
	now?: () => number;
}

/** Called by the live lifecycle and the startup/idle scheduler, including when idle maintenance is off. */
export async function drainBoundaryReflectWork(options: BoundaryReflectOptions): Promise<void> {
	const { conversation, appHomeDir } = options;
	const nowFn = options.now ?? Date.now;
	const maxBatches = Math.max(1, options.maxBatches ?? 1);
	const deadline = maxBatches > 1 ? nowFn() + DRAIN_BUDGET_MS : Number.POSITIVE_INFINITY;
	try {
		if (!(await hasBoundaryReflectWork(conversation))) return;
		const queue = options.queue ?? getDeskMemoryQueue();
		await queue.run(conversation, async () => {
			let batchesRun = 0;
			const files = await pendingFiles(conversation);
			const work: BoundaryWork[] = [];
			for (const file of files) {
				const id = file.slice(0, -5);
				if (await completed(conversation, id)) {
					await unlink(join(workDir(conversation), file)).catch(() => undefined);
					continue;
				}
				const filePath = join(workDir(conversation), file);
				let raw = "";
				try {
					raw = await readFile(filePath, "utf8");
					const value: unknown = JSON.parse(raw);
					if (!isValidBoundaryWork(value, id)) {
						await quarantineWorkFile(conversation, file, "invalid boundary work schema", raw);
						continue;
					}
					work.push(value);
				} catch (error) {
					await quarantineWorkFile(conversation, file, errorMessage(error), raw);
				}
			}
			work.sort((a, b) => a.createdAt - b.createdAt);
			for (const item of work) {
				let current = item;
				while (batchesRun < maxBatches && nowFn() < deadline) {
					if (!options.ignoreBackoff && current.nextRetryAt !== undefined && current.nextRetryAt > nowFn()) {
						break;
					}
					const state = await readMemoryMaintenanceState(appHomeDir, conversation);
					const cursor = state.lastReflectedEntryId ? current.entryIds.indexOf(state.lastReflectedEntryId) : -1;
					const byId = new Map(current.messages.map((entry) => [entry.entryId, entry.message]));
					const remaining = current.entryIds.slice(cursor + 1).map((id) => ({ id, message: byId.get(id) }));
					const batchLimit = Math.max(
						MIN_BOUNDARY_BATCH_CHARS,
						Math.min(MEMORY_TRANSCRIPT_MAX_CHARS, current.maxBatchChars ?? MEMORY_TRANSCRIPT_MAX_CHARS),
					);
					const batch = selectMemorySourceBatch(remaining, true, batchLimit);
					const throughEntryId = batch.entries.at(-1)?.id;
					try {
						// A crash after checkpointing but before removing work need not repeat inference.
						const result = batch.entries.length
							? await runReflect({
									channelId: conversation.channelId,
									deskDir: conversation.deskDir,
									workspaceDir: options.workspaceDir,
									model: options.model,
									modelRequests: options.modelRequests,
									resolveFallbackModel: options.resolveFallbackModel,
									messages: batch.messages,
									extraProvenance: current.toolAnchors,
									maxTranscriptChars: batchLimit,
									sourceClosed: true,
									usageContext: {
										channelId: conversation.channelId,
										desk: conversation.desk,
										correlationId: current.id,
									},
								})
							: undefined;
						if (throughEntryId) {
							await updateMemoryMaintenanceState(appHomeDir, conversation, (prev) => ({
								...prev,
								lastReflectedEntryId:
									!prev.lastReflectedEntryId || current.entryIds.includes(prev.lastReflectedEntryId)
										? throughEntryId
										: prev.lastReflectedEntryId,
								failureBackoffUntil: null,
								lastReflectAt: batch.hasMore ? prev.lastReflectAt : formatLocalTime(),
							}));
						}
						if (batch.hasMore) {
							const ids = remaining.slice(batch.entries.length).map((entry) => entry.id);
							const pendingSet = new Set(ids);
							const { attempts: _a, nextRetryAt: _n, lastError: _e, ...rest } = current;
							current = {
								...rest,
								entryIds: ids,
								messages: current.messages.filter((entry) => pendingSet.has(entry.entryId)),
								maxBatchChars: batchLimit,
							};
							await writeFileAtomically(
								join(workDir(conversation), `${current.id}.json`),
								`${JSON.stringify(current)}\n`,
							);
						} else {
							await writeFileAtomically(join(workDir(conversation), `${current.id}.done`), `${current.id}\n`);
							await unlink(join(workDir(conversation), `${current.id}.json`));
						}
						if (result) {
							batchesRun++;
							await tryAppendMemoryReviewLog(conversation.deskDir, {
								timestamp: formatLocalTime(),
								channelId: conversation.channelId,
								reason: "reflect-boundary",
								correlationId: current.id,
								...reviewLogEntryFor(result, {
									hasMore: batch.hasMore,
									sampledChars: batch.sampledChars,
									throughEntryId,
									fromEntryId: state.lastReflectedEntryId,
								}),
							});
						}
						if (!batch.hasMore) break;
					} catch (error) {
						const reason = errorMessage(error);
						const nextAttempts = (current.attempts ?? 0) + 1;
						log.logWarn("memory.boundary.failed", "Boundary memory reflect failed", {
							channelId: conversation.channelId,
							reason,
							fields: { id: current.id, attempts: nextAttempts, batchLimit },
						});
						await tryAppendMemoryReviewLog(conversation.deskDir, {
							timestamp: formatLocalTime(),
							channelId: conversation.channelId,
							reason: "reflect-boundary",
							correlationId: current.id,
							error: reason,
						});
						if (nextAttempts >= MAX_BOUNDARY_ATTEMPTS) {
							await quarantineWorkFile(conversation, `${current.id}.json`, reason, {
								...current,
								attempts: nextAttempts,
								lastError: reason.slice(0, 300),
							});
						} else {
							const delayMs =
								BOUNDARY_RETRY_DELAYS_MS[Math.min(nextAttempts - 1, BOUNDARY_RETRY_DELAYS_MS.length - 1)]!;
							const nextBatchChars = Math.max(MIN_BOUNDARY_BATCH_CHARS, Math.floor(batchLimit / 2));
							const updated: BoundaryWork = {
								...current,
								attempts: nextAttempts,
								nextRetryAt: nowFn() + delayMs,
								lastError: reason.slice(0, 300),
								maxBatchChars: nextBatchChars,
							};
							await writeFileAtomically(
								join(workDir(conversation), `${current.id}.json`),
								`${JSON.stringify(updated)}\n`,
							);
						}
						// Move on to the next snapshot instead of blocking the entire conversation queue.
						break;
					}
				}
			}
		});
	} catch (error: unknown) {
		await updateMemoryMaintenanceState(appHomeDir, conversation, (current) => ({
			...current,
			failureBackoffUntil: formatLocalTime(new Date(nowFn() + 30 * 60_000)),
		})).catch(() => undefined);
		log.logWarn("memory.boundary.failed", "Boundary memory reflect failed", {
			channelId: conversation.channelId,
			reason: errorMessage(error),
		});
	}
}
