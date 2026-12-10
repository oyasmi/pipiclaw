/**
 * What every transport shares about inbound attachments (spec 061, D5): the size and count limits,
 * and magic-byte identification of image bytes. A transport only downloads or decodes bytes and
 * checks these limits; persisting them under the bound desk's `inbox/` is the runtime's job.
 */

/**
 * Inbound has no transport-imposed size contract the way outbound does. This is the limit a user's
 * picture is accepted under, deliberately above `tools/truncate.ts`'s `MAX_INLINE_BINARY_BYTES`
 * (what `read` inlines from disk): a sent photo is the user's own input, and today's vision models
 * accept it. Lives in `channel/` because both a transport (rejecting an oversized
 * download) and `agent/` (skipping an oversized file before base64-encoding it) need the same
 * number, and `agent/` never imports from `runtime/` (spec 049).
 */
export const MAX_INBOUND_IMAGE_BYTES = 10 * 1024 * 1024;

/** Defensive hard cap on how many images one inbound message can carry. */
export const MAX_INBOUND_IMAGES_PER_MESSAGE = 10;

/** Inbound file attachment cap (matches DingTalk's 20MB robot file limit). */
export const MAX_INBOUND_FILE_BYTES = 20 * 1024 * 1024;

/** Defensive hard cap on how many non-image file attachments one inbound message can carry. */
export const MAX_INBOUND_FILES_PER_MESSAGE = 4;

/** File extension to persist a downloaded attachment under, from its sniffed MIME type. */
export function extensionForMimeType(mimeType: string | null): string {
	switch (mimeType) {
		case "image/jpeg":
			return "jpg";
		case "image/png":
			return "png";
		case "image/gif":
			return "gif";
		case "image/webp":
			return "webp";
		default:
			return "bin";
	}
}
