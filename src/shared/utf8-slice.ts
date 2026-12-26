/**
 * UTF-8 boundary-safe file slicing and tail reading shared by Web Console log streaming and
 * truncated tool-output spill readers.
 */
import { open, stat } from "node:fs/promises";

export interface Utf8ByteSlice {
	text: string;
	offset: number;
	nextOffset: number;
	totalBytes: number;
	truncated: boolean;
	hasMore: boolean;
	fromTail: boolean;
}

/**
 * Read up to `maxBytes` from `filePath` (from the tail when `offset` is omitted), trimming any
 * leading UTF-8 continuation bytes and incomplete trailing multi-byte sequence so callers never
 * see U+FFFD replacement characters across chunk boundaries.
 */
export async function readUtf8ByteSlice(
	filePath: string,
	query: { offset?: number; maxBytes: number },
): Promise<Utf8ByteSlice> {
	const maxBytes = Math.max(1, query.maxBytes);
	const info = await stat(filePath).catch(() => undefined);
	if (!info || !info.isFile()) {
		return { text: "", offset: 0, nextOffset: 0, totalBytes: 0, truncated: false, hasMore: false, fromTail: false };
	}
	const totalBytes = info.size;
	const fromTail = query.offset === undefined;
	const start = fromTail ? Math.max(0, totalBytes - maxBytes) : Math.max(0, Math.min(query.offset!, totalBytes));
	const toRead = Math.min(maxBytes, Math.max(0, totalBytes - start));
	if (toRead === 0) {
		return {
			text: "",
			offset: start,
			nextOffset: start,
			totalBytes,
			truncated: fromTail && start > 0,
			hasMore: start < totalBytes,
			fromTail,
		};
	}
	await using handle = await open(filePath, "r");
	const buf = Buffer.alloc(toRead);
	const { bytesRead } = await handle.read(buf, 0, toRead, start);
	let sliceStart = 0;
	let sliceEnd = bytesRead;
	if (start > 0) {
		while (sliceStart < sliceEnd && sliceStart < 3 && (buf[sliceStart]! & 0xc0) === 0x80) {
			sliceStart++;
		}
	}
	if (start + bytesRead < totalBytes) {
		for (let back = 1; back <= 3 && sliceEnd - back >= sliceStart; back++) {
			const byte = buf[sliceEnd - back]!;
			if ((byte & 0xc0) === 0x80) continue;
			const expectedLen = byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : byte >= 0xc0 ? 2 : 1;
			if (back < expectedLen) sliceEnd -= back;
			break;
		}
	}
	const nextOffset = start + sliceEnd;
	return {
		text: buf.subarray(sliceStart, sliceEnd).toString("utf8"),
		offset: start + sliceStart,
		nextOffset,
		totalBytes,
		truncated: (fromTail && start > 0) || nextOffset < totalBytes,
		hasMore: nextOffset < totalBytes,
		fromTail,
	};
}

/** Read the last `maxBytes` of `filePath` as valid UTF-8 text. */
export async function readUtf8FileTail(filePath: string, maxBytes: number): Promise<string> {
	return (await readUtf8ByteSlice(filePath, { maxBytes })).text;
}
