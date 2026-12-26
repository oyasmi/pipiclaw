/**
 * Scratch files owned by a single background job, all derived from its spill path.
 */
import { unlink } from "node:fs/promises";

export interface JobArtifacts {
	spillFile: string;
	exitFile: string;
	exitTmp: string;
}

export function jobArtifacts(spillFile: string): JobArtifacts {
	return {
		spillFile,
		exitFile: `${spillFile}.exit`,
		exitTmp: `${spillFile}.exit.tmp`,
	};
}

/** Remove a job's scratch files (and optionally its persisted record). Every unlink is best-effort. */
export async function unlinkJobArtifacts(art: JobArtifacts, recordPath?: string): Promise<void> {
	const targets = [recordPath, art.spillFile, art.exitFile, art.exitTmp];
	await Promise.all(
		targets
			.filter((target): target is string => Boolean(target))
			.map((target) => unlink(target).catch(() => undefined)),
	);
}
