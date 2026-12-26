/**
 * Best-effort bounded directory retention pruner shared by trigger payloads, bash spill logs,
 * and MCP overflow artifacts.
 */
import { readdir, stat, unlink } from "node:fs/promises";
import { join } from "node:path";

export interface PruneBoundedDirOptions {
	/** Maximum number of matching files to keep after age pruning (newest `mtimeMs` survive). */
	maxFiles: number;
	/** Optional age ceiling in milliseconds; older files are removed before applying `maxFiles`. */
	maxAgeMs?: number;
	/** Current epoch ms (injectable for tests). */
	now?: number;
	/** Filename predicate; defaults to matching all directory entries. */
	filter?: (name: string) => boolean;
}

export async function pruneBoundedDir(dir: string, options: PruneBoundedDirOptions): Promise<void> {
	let names: string[];
	try {
		const raw = await readdir(dir);
		names = options.filter ? raw.filter(options.filter) : raw;
	} catch {
		return;
	}
	if (options.maxAgeMs === undefined && names.length <= options.maxFiles) {
		return;
	}

	const entries: Array<{ name: string; mtimeMs: number }> = [];
	for (const name of names) {
		const info = await stat(join(dir, name)).catch(() => undefined);
		if (!info) continue;
		entries.push({ name, mtimeMs: info.mtimeMs });
	}

	let survivors = entries;
	if (options.maxAgeMs !== undefined) {
		const cutoff = (options.now ?? Date.now()) - options.maxAgeMs;
		survivors = [];
		const expired: string[] = [];
		for (const entry of entries) {
			if (entry.mtimeMs < cutoff) expired.push(entry.name);
			else survivors.push(entry);
		}
		if (expired.length > 0) {
			await Promise.all(expired.map((name) => unlink(join(dir, name)).catch(() => undefined)));
		}
	}

	if (survivors.length > options.maxFiles) {
		survivors.sort((a, b) => a.mtimeMs - b.mtimeMs);
		const excess = survivors.slice(0, survivors.length - options.maxFiles);
		await Promise.all(excess.map((entry) => unlink(join(dir, entry.name)).catch(() => undefined)));
	}
}
