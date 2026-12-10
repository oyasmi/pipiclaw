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
 * Identify an image's real format from its magic bytes rather than trusting HTTP headers or file
 * extensions — covers the four raster formats vision models accept (`jpeg`, `png`, `gif`, `webp`).
 * Returns `null` when bytes are not one of those formats (e.g. SVG, ICO, AVIF, HTML error page).
 */
export function sniffImageMimeType(data: Buffer): string | null {
	if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) {
		return "image/jpeg";
	}
	if (data.length >= 8 && data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
		return "image/png";
	}
	if (data.length >= 6) {
		const header = data.subarray(0, 6).toString("latin1");
		if (header === "GIF87a" || header === "GIF89a") return "image/gif";
	}
	if (
		data.length >= 12 &&
		data.subarray(0, 4).toString("latin1") === "RIFF" &&
		data.subarray(8, 12).toString("latin1") === "WEBP"
	) {
		return "image/webp";
	}
	return null;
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
