/**
 * Durable record persistence, output file writing, and artifact cleanup helpers extracted from
 * `SubAgentRunManager`.
 */
import { rmdir, unlink } from "node:fs/promises";
import { join } from "node:path";
import * as log from "../log.js";
import { writeFileAtomically } from "../shared/atomic-file.js";
import { errorMessage } from "../shared/text-utils.js";
import { RUN_ARTIFACT_FILENAMES, type RunRecord } from "./run-record.js";
import { type ReclaimWorktreeOutcome, reclaimManagedWorktree } from "./worktree.js";

const PRUNABLE_PROCESS_ARTIFACTS = ["events.jsonl", "stderr.log", "prompt.txt", "system-prompt.txt"] as const;

export async function unlinkIfPresent(path: string): Promise<void> {
	try {
		await unlink(path);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
}

export async function persistRunRecord(
	recordPath: string | undefined,
	record: RunRecord,
	required = false,
): Promise<void> {
	if (!recordPath) return;
	try {
		await writeFileAtomically(recordPath, `${JSON.stringify(record)}\n`);
	} catch (error) {
		if (required) throw error;
		log.logWarn("subagent.persist.failed", "Run persist failed", {
			reason: errorMessage(error),
			fields: { runId: record.runId },
		});
	}
}

export async function writeRunOutputFile(record: RunRecord, outputText: string): Promise<boolean> {
	if (!outputText.trim()) return false;
	try {
		await writeFileAtomically(join(record.artifactDir, "output.md"), outputText);
		return true;
	} catch (error) {
		log.logWarn("subagent.output.write_failed", "Run output.md write failed", {
			reason: errorMessage(error),
			fields: { runId: record.runId },
		});
		return false;
	}
}

export async function deleteRunArtifactsAndRecord(
	record: RunRecord,
	recordPath: string | undefined,
): Promise<{ status: "deleted" } | Extract<ReclaimWorktreeOutcome, { status: "retained" }>> {
	// Reclaim any managed worktree first; if unmerged/dirty/busy, keep `.worktree.json`, `output.md`,
	// and the durable run record so the branch stays visible and reclaimable on future GC runs.
	const worktree = await reclaimManagedWorktree(record.artifactDir);
	if (worktree.status === "retained") {
		await Promise.all(PRUNABLE_PROCESS_ARTIFACTS.map((name) => unlinkIfPresent(join(record.artifactDir, name))));
		return worktree;
	}
	// Delete artifacts before the durable record so a filesystem error retains retry eligibility.
	await Promise.all(RUN_ARTIFACT_FILENAMES.map((name) => unlinkIfPresent(join(record.artifactDir, name))));
	await rmdir(record.artifactDir).catch(() => {});
	if (recordPath) await unlinkIfPresent(recordPath);
	return { status: "deleted" };
}
