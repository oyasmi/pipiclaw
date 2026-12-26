/**
 * File-level helpers for `EventsWatcher`: inode-aware cache stamps, invalid-marker persistence,
 * safe deletion, and dispatch-id derivation.
 */
import { statSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import * as log from "../log.js";
import { writeFileAtomicallySync } from "../shared/atomic-file.js";
import { formatLocalTime } from "../shared/local-time.js";
import { clipText, eventNameFromFilename } from "../shared/text-utils.js";
import type { ScheduledEvent } from "./types.js";

const TEXT_PREVIEW_MAX_CHARS = 160;

/** Includes inode alongside mtime/ctime/size so same-ms atomic renames always invalidate the cache. */
export function eventFileStamp(path: string): string {
	try {
		const s = statSync(path);
		return `${s.ino}:${s.mtimeMs}:${s.ctimeMs}:${s.size}`;
	} catch {
		return "";
	}
}

export function truncateTextPreview(text: string): string {
	return clipText(text, TEXT_PREVIEW_MAX_CHARS, { headRatio: 1, omitHint: "…", collapseWhitespace: true });
}

export function eventDispatchId(desk: string, filename: string, event: ScheduledEvent, occurrence: Date): string {
	const name = eventNameFromFilename(filename);
	const when = event.type === "one-shot" ? event.at : occurrence.toISOString();
	return `event:${desk}:${name}:${when}`;
}

export function getInvalidEventMarkerPath(eventsDir: string, filename: string): string {
	return join(eventsDir, `${filename}.error.txt`);
}

export function writeInvalidEventMarker(eventsDir: string, filename: string, message: string): void {
	try {
		writeFileAtomicallySync(
			getInvalidEventMarkerPath(eventsDir, filename),
			[`timestamp: ${formatLocalTime()}`, `file: ${filename}`, "", message.trim()].join("\n"),
		);
	} catch (err) {
		log.logWarn("events.marker.write_failed", "Event error marker write failed", {
			reason: String(err),
			fields: { file: filename },
		});
	}
}

export function clearInvalidEventMarker(eventsDir: string, filename: string): void {
	try {
		unlinkSync(getInvalidEventMarkerPath(eventsDir, filename));
	} catch (err) {
		if (err instanceof Error && "code" in err && err.code !== "ENOENT") {
			log.logWarn("events.marker.delete_failed", "Event error marker delete failed", {
				reason: String(err),
				fields: { file: filename },
			});
		}
	}
}

export function unlinkEventFile(eventsDir: string, filename: string): void {
	try {
		unlinkSync(join(eventsDir, filename));
	} catch (err) {
		if (err instanceof Error && "code" in err && err.code !== "ENOENT") {
			log.logWarn("events.file.delete_failed", "Event file delete failed", {
				reason: String(err),
				fields: { file: filename },
			});
		}
	}
}
