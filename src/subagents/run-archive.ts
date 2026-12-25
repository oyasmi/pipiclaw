/**
 * The two observability records a settled run leaves behind: its usage-ledger entry and its
 * `subagent-runs.jsonl` archive entry. Pure shaping only — *when* they are written, and the
 * idempotency marker that keeps a replayed settlement from writing them twice, stay with
 * `SubAgentRunManager.settle`.
 */
import { stat, unlink } from "node:fs/promises";
import { join } from "node:path";
import type { LoggedSubAgentRun } from "../channel/store.js";
import * as log from "../log.js";
import { errorMessage } from "../shared/text-utils.js";
import type { UsageLedgerEntry } from "../usage/ledger.js";
import { isTerminal, RUN_RETENTION_MS, type RunRecord, type SettleInput } from "./run-record.js";
import { sweepExpiredRunWorktree } from "./worktree.js";

/** Archived output is capped; the full text is in the run's `output.md`. */
const ARCHIVED_OUTPUT_MAX_CHARS = 16_000;
const OVERSIZED_EVENTS_MAX_BYTES = 50 * 1024 * 1024;
const OVERSIZED_EVENTS_RETENTION_MS = 24 * 60 * 60_000;

async function unlinkIfPresent(path: string): Promise<void> {
	try {
		await unlink(path);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
}

export async function collectExpiredSubAgentRuns(params: {
	runs: Iterable<RunRecord>;
	now: number;
	oversizedEventsMaxBytes?: number;
	forget: (record: RunRecord) => Promise<void>;
	persist: (record: RunRecord) => Promise<void>;
}): Promise<void> {
	const maxBytes = params.oversizedEventsMaxBytes ?? OVERSIZED_EVENTS_MAX_BYTES;
	for (const record of Array.from(params.runs)) {
		if (!isTerminal(record.status)) continue;
		try {
			if (!record.settledAt || (record.taskId && !record.taskAccounted)) continue;
			if (params.now - record.settledAt >= RUN_RETENTION_MS) {
				await params.forget(record);
				continue;
			}
			if (
				record.runtime === "external" &&
				params.now - record.settledAt >= OVERSIZED_EVENTS_RETENTION_MS &&
				record.usageRecorded &&
				record.wakeEnqueued
			) {
				const eventsPath = join(record.artifactDir, "events.jsonl");
				const size = await stat(eventsPath)
					.then((s) => s.size)
					.catch(() => 0);
				if (size > maxBytes) {
					await unlinkIfPresent(eventsPath);
					log.logInfoEvent("subagent.gc.oversized_events_pruned", "Pruned oversized settled events.jsonl", {
						fields: { runId: record.runId, bytes: size, maxBytes },
					});
				}
			}
			await sweepExpiredRunWorktree(record, params.now, params.persist);
		} catch (error) {
			log.logWarn("subagent.gc.failed", "Run garbage collection failed", {
				reason: errorMessage(error),
				fields: { runId: record.runId },
			});
		}
	}
}

export function runLedgerEntry(desk: string, record: RunRecord, input: SettleInput): Omit<UsageLedgerEntry, "ts"> {
	return {
		channelId: record.channelId,
		desk,
		kind: "subagent",
		model: record.model ?? "unknown",
		label: record.label,
		runId: record.runId,
		taskId: record.taskId,
		usage: {
			input: input.usage.input,
			output: input.usage.output,
			cacheRead: input.usage.cacheRead,
			cacheWrite: input.usage.cacheWrite,
			total: input.usage.total,
		},
		cost: { ...input.usage.cost },
		usageKnown: input.usageKnown,
		costKnown: input.costKnown,
	};
}

export function runArchiveEntry(
	record: RunRecord,
	input: SettleInput,
	status: SettleInput["status"],
): LoggedSubAgentRun {
	const truncated = input.outputText.length > ARCHIVED_OUTPUT_MAX_CHARS;
	return {
		date: new Date().toISOString(),
		toolCallId: record.runId,
		label: record.label,
		agent: record.agent,
		source: record.source,
		model: record.model ?? "unknown",
		tools: record.tools,
		turns: input.turns,
		toolCalls: input.toolCalls,
		durationMs: input.durationMs,
		failed: input.status !== "completed",
		failureReason: input.failureReason,
		output: truncated ? input.outputText.slice(0, ARCHIVED_OUTPUT_MAX_CHARS) : input.outputText,
		outputTruncated: truncated,
		usage: { ...input.usage, cost: { ...input.usage.cost } },
		runId: record.runId,
		runtime: record.runtime,
		harness: record.harness,
		status,
		taskId: record.taskId,
		artifactDir: record.artifactDir,
	};
}
