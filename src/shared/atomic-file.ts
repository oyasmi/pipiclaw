import { randomUUID } from "node:crypto";
import { chmodSync, closeSync, fsyncSync, mkdirSync, openSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { mkdir, open, rename, stat, unlink } from "node:fs/promises";
import { dirname } from "node:path";

export function createAtomicTempPath(path: string): string {
	return `${path}.${process.pid}.${randomUUID()}.tmp`;
}

export interface WriteFileAtomicallyOptions {
	/**
	 * `fchmod` the temp file to the existing target's permission bits before renaming over it, so
	 * an atomic overwrite of an executable file does not silently strip its `x` bit.
	 * A missing target (first write) leaves the temp file's own default mode untouched.
	 */
	preserveMode?: boolean;
	/** Explicit POSIX mode applied when creating and chmodding the temp file (e.g. `0o600`). */
	mode?: number;
}

async function existingMode(path: string): Promise<number | undefined> {
	try {
		return (await stat(path)).mode & 0o777;
	} catch {
		return undefined;
	}
}

export async function writeFileAtomically(
	path: string,
	content: string | Buffer,
	options: WriteFileAtomicallyOptions = {},
): Promise<void> {
	const tempPath = createAtomicTempPath(path);
	const dir = dirname(path);
	await mkdir(dir, { recursive: true });
	try {
		const mode = options.mode ?? (options.preserveMode ? await existingMode(path) : undefined);
		const handle = mode !== undefined ? await open(tempPath, "w", mode) : await open(tempPath, "w");
		try {
			if (mode !== undefined) {
				await handle.chmod(mode);
			}
			if (typeof content === "string") {
				await handle.writeFile(content, "utf-8");
			} else {
				await handle.writeFile(content);
			}
			await handle.sync();
		} finally {
			await handle.close();
		}
		await rename(tempPath, path);
		// Best-effort: the rename already succeeded, so a directory-fsync failure
		// (e.g. unsupported on this platform/filesystem) should not surface as a write failure.
		await open(dir, "r")
			.then(async (dirHandle) => {
				try {
					await dirHandle.sync();
				} finally {
					await dirHandle.close();
				}
			})
			.catch(() => undefined);
	} catch (error) {
		await unlink(tempPath).catch(() => undefined);
		throw error;
	}
}

/**
 * Synchronous counterpart to {@link writeFileAtomically} for the handful of call sites that
 * cannot go async (a settings-manager `save(): void` and a per-message conversation-meta write
 * called from a sync event handler) — write-temp-then-rename still beats a direct
 * `writeFileSync`, since a crash mid-write can no longer truncate the target in place.
 */
export interface WriteFileAtomicallySyncOptions {
	/** Explicit POSIX mode applied to the temp file before rename (e.g. `0o600` for files holding tokens). */
	mode?: number;
}

export function writeFileAtomicallySync(
	path: string,
	content: string | Buffer,
	options: WriteFileAtomicallySyncOptions = {},
): void {
	const tempPath = createAtomicTempPath(path);
	const dir = dirname(path);
	mkdirSync(dir, { recursive: true });
	try {
		if (typeof content === "string") {
			writeFileSync(
				tempPath,
				content,
				options.mode !== undefined ? { encoding: "utf-8", mode: options.mode } : "utf-8",
			);
		} else {
			writeFileSync(tempPath, content, options.mode !== undefined ? { mode: options.mode } : undefined);
		}
		if (options.mode !== undefined) {
			chmodSync(tempPath, options.mode);
		}
		renameSync(tempPath, path);
	} catch (error) {
		try {
			unlinkSync(tempPath);
		} catch {}
		throw error;
	}
}

/** The publication already succeeded; unsupported directory fsync must not turn it into a failure. */
export function syncDirectoryBestEffort(path: string): void {
	try {
		const fd = openSync(path, "r");
		try {
			fsyncSync(fd);
		} finally {
			closeSync(fd);
		}
	} catch {}
}
