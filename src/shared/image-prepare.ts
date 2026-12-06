/**
 * Image preparation for model inputs: resizes oversized dimensions/payloads through
 * pi-coding-agent's worker-isolated Photon pipeline (EXIF-aware, picks the smaller of
 * PNG/JPEG, stays below Anthropic's 5MB base64 ceiling) while degrading cleanly when
 * bytes cannot be decoded.
 */
import type { ModelImageResizeOptions } from "@earendil-works/pi-ai";
import { formatDimensionNote, resizeImage } from "@earendil-works/pi-coding-agent";

/** Defensive cap on raw source bytes read from disk before attempting decode/resize. */
export const MAX_IMAGE_SOURCE_BYTES = 20 * 1024 * 1024;

/** Default base64 payload ceiling matching pi-coding-agent (headroom below Anthropic's 5MB limit). */
export const DEFAULT_MAX_IMAGE_BASE64_BYTES = 4.5 * 1024 * 1024;

export interface PreparedImage {
	data: string;
	mimeType: string;
	wasResized: boolean;
	dimensionNote?: string;
}

/** Exact base64 byte length of `rawByteLength` binary bytes. */
export function base64ByteLength(rawByteLength: number): number {
	return Math.ceil(rawByteLength / 3) * 4;
}

/**
 * Resize/normalize image bytes to fit model limits.
 * Returns `null` when decoding fails or the image cannot fit under the configured byte cap.
 */
export async function prepareImageForModel(
	bytes: Uint8Array,
	mimeType: string,
	options?: ModelImageResizeOptions,
): Promise<PreparedImage | null> {
	const resized = await resizeImage(bytes, mimeType, options);
	if (!resized) return null;
	return {
		data: resized.data,
		mimeType: resized.mimeType,
		wasResized: resized.wasResized,
		dimensionNote: formatDimensionNote(resized),
	};
}
