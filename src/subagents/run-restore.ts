/**
 * Boot-time restoration for persisted sub-agent run records (`state/subagent-runs/<desk>/*.json`).
 *
 * Extracted from `runs.ts` as one cohesive recovery coordinator: reads persisted snapshots,
 * quarantines genuinely corrupt records (preserving transiently unreadable files), replays
 * interrupted settlements / usage / wakes idempotently, settles orphaned internal runs as `lost`,
 * and rebuilds workspace leases for adopted external runs.
 */
import { readdir, readFile, rename } from "node:fs/promises";
import { join } from "node:path";
import type { ChannelStore } from "../channel/store.js";
import * as log from "../log.js";
import { killProcessGroup } from "../shared/host-process.js";
import { errorMessage } from "../shared/text-utils.js";
import type { UsageLedger } from "../usage/ledger.js";
import { processIdentity } from "./external/reconciliation.js";
import { runArchiveEntry, runLedgerEntry } from "./run-archive.js";
import { isTerminal, parseRunRecord, type RunRecord, recordToSettleFallback, type SettleInput } from "./run-record.js";
import { acquireWorkspaceLease, formatWorkspaceLeaseConflict } from "./workspace-lease.js";

export interface RestoreSubAgentRunsDeps {
	desk: string;
	deskDir: string;
	recordDir: string | undefined;
	runs: Map<string, RunRecord>;
	recovery: { add(runId: string): void };
	ledger?: UsageLedger;
	store?: ChannelStore;
	persist: (record: RunRecord) => Promise<void>;
	settle: (runId: string, input: SettleInput, options: { announce: boolean }) => Promise<void>;
	announce: (record: RunRecord, outputText: string, hasOutput: boolean) => Promise<void>;
	reconcileExternalRunAtDeadline: (record: RunRecord, now: number) => Promise<void>;
	startExternalProgressTail: (record: RunRecord) => void;
}

export async function restoreSubAgentRuns(deps: RestoreSubAgentRunsDeps): Promise<number> {
	const dir = deps.recordDir;
	if (!dir) return 0;
	let filenames: string[];
	try {
		filenames = (await readdir(dir)).filter((name) => name.endsWith(".json"));
	} catch {
		return 0;
	}

	let restored = 0;
	for (const filename of filenames) {
		const path = join(dir, filename);
		// A transient I/O error (EACCES, EIO) reading the file is not the same failure as the
		// file actually being corrupt (R7b): only a read that succeeds gets to judge the content.
		let raw: string;
		try {
			raw = await readFile(path, "utf-8");
		} catch (error) {
			log.logWarn("subagent.record.unreadable", "Unreadable run record skipped (left on disk)", {
				reason: errorMessage(error),
				fields: { file: filename },
			});
			continue;
		}
		let record: RunRecord | undefined;
		try {
			record = parseRunRecord(raw);
		} catch {
			record = undefined;
		}
		if (!record) {
			// Genuinely corrupt content — quarantine rather than delete so evidence survives.
			log.logWarn("subagent.record.quarantined", "Corrupt run record quarantined", {
				fields: { file: filename },
			});
			await rename(path, `${path}.corrupt`).catch(() => undefined);
			continue;
		}
		deps.runs.set(record.runId, record);
		restored++;
		if (record.settlementPending && !record.settledAt) {
			// A previous process reached the settlement intent after its worker/process had
			// finished, but crashed before publishing the terminal record. Clear the process-local
			// lease key before retrying so recovery cannot release a different run's lease.
			const pending = record.settlementPending;
			record.leaseKey = undefined;
			const outputText = await readFile(join(record.artifactDir, "output.md"), "utf-8").catch(() => "");
			await deps.settle(record.runId, { ...pending, outputText }, { announce: pending.announce }).catch((error) => {
				log.logWarn("subagent.settle.failed", "Pending settlement could not be finished", {
					reason: errorMessage(error),
					fields: { runId: record?.runId },
				});
			});
			if (record.status === "running" && record.runtime === "external") deps.recovery.add(record.runId);
			continue;
		}
		if (record.runtime === "internal" && record.status === "running") {
			await deps
				.settle(
					record.runId,
					{
						status: "lost",
						failureReason: "The daemon restarted while this delegation was running; its result is unknown.",
						usage: record.usage,
						usageKnown: record.usageKnown,
						costKnown: record.costKnown,
						turns: record.turns ?? 0,
						toolCalls: record.toolCalls ?? 0,
						durationMs: Date.now() - record.startedAt,
						outputText: "",
					},
					{ announce: true },
				)
				.catch((error) => {
					log.logWarn("subagent.reconcile.failed", "Run reconcile failed", {
						reason: errorMessage(error),
						fields: { runId: record?.runId },
					});
				});
		}
		if (record.runtime === "external" && record.status === "running") {
			// A write run adopted mid-flight must keep excluding other writers the same way it
			// did before the restart (D10.1); rebuild its process-local lease.
			if (record.leaseKey) {
				const rebuilt = acquireWorkspaceLease({
					runId: record.runId,
					channelId: record.channelId,
					workingDirectory: record.workingDirectory,
					mode: record.mutates === "read" ? (record.purpose === "verify" ? "read" : "use") : "write",
				});
				if (rebuilt.ok) {
					record.leaseKey = rebuilt.leaseKey;
					await deps.persist(record).catch((error) => {
						log.logWarn("subagent.lease.persist_failed", "Rebuilt lease persist failed", {
							reason: errorMessage(error),
							fields: { runId: record.runId },
						});
					});
				} else {
					log.logWarn("subagent.lease.rebuild_failed", "Workspace lease for adopted run could not be rebuilt", {
						reason: formatWorkspaceLeaseConflict(rebuilt.heldBy),
						fields: { runId: record.runId },
					});
					const identity = record.pid ? await processIdentity(record) : "unknown";
					let processSafetyNote: string;
					if (identity === "same") {
						await killProcessGroup(record.pid!).catch(() => undefined);
						processSafetyNote = " The adopted process identity matched and its process group was signalled.";
					} else if (identity === "different") {
						processSafetyNote =
							" The persisted pid identity did not match the current process; no signal was sent.";
					} else {
						processSafetyNote =
							" The adopted process identity could not be confirmed; no signal was sent, so its result remains unknown.";
					}
					record.leaseKey = undefined;
					await deps.persist(record).catch((error) => {
						log.logWarn("subagent.lease.persist_failed", "Cleared lease persist failed", {
							reason: errorMessage(error),
							fields: { runId: record.runId },
						});
					});
					await deps
						.settle(
							record.runId,
							{
								status: "lost",
								failureReason:
									"The daemon restarted while this write delegation's workspace lease was held by another run; its result is unknown." +
									processSafetyNote,
								usage: record.usage,
								usageKnown: record.usageKnown,
								costKnown: record.costKnown,
								turns: record.turns ?? 0,
								toolCalls: record.toolCalls ?? 0,
								durationMs: Date.now() - (record.processStartedAt ?? record.startedAt),
								durationEstimated: true,
								outputText: "",
							},
							{ announce: true },
						)
						.catch((error) => {
							log.logWarn("subagent.settle.failed", "Lease-conflicted run settlement failed", {
								reason: errorMessage(error),
								fields: { runId: record?.runId },
							});
						});
					continue;
				}
			}
			await deps.reconcileExternalRunAtDeadline(record, Date.now()).catch((error) => {
				log.logWarn("subagent.reconcile.failed", "External run reconcile failed", {
					reason: errorMessage(error),
					fields: { runId: record?.runId },
				});
			});
			if (record.status === "running") {
				deps.recovery.add(record.runId);
				deps.startExternalProgressTail(record);
			}
		}
		if (isTerminal(record.status) && record.settledAt) {
			if (!record.usageRecorded) {
				const fallback = recordToSettleFallback(record);
				record.usageRecorded = true;
				deps.ledger?.record(runLedgerEntry(deps.desk, record, fallback));
				await deps.store
					?.logSubAgentRun(deps.deskDir, runArchiveEntry(record, fallback, fallback.status))
					.catch(() => undefined);
				await deps.persist(record);
			}
			if (!record.wakeEnqueued) {
				const outputText = await readFile(join(record.artifactDir, "output.md"), "utf-8").catch(() => "");
				await deps.announce(record, outputText, Boolean(outputText.trim())).catch((error) => {
					log.logWarn("subagent.wake.reannounce_failed", "Run re-announce failed", {
						reason: errorMessage(error),
						fields: { runId: record?.runId },
					});
				});
			}
		}
	}
	return restored;
}
