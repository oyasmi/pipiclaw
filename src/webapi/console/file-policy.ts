/**
 * Shared filename policy and HTTP header encoding helpers for read-only Web Console file endpoints.
 */
import { extname } from "node:path";

const SAFE_DOTENV_TEMPLATES = new Set([".env.example", ".env.sample", ".env.template"]);

/** Return true for dotenv secret files (`.env`, `.env.local`, …) excluding safe example templates. */
export function isBlockedDotenvFile(fileName: string): boolean {
	const lower = fileName.toLowerCase();
	if (SAFE_DOTENV_TEMPLATES.has(lower)) return false;
	return lower === ".env" || lower.startsWith(".env.");
}

/**
 * RFC 5987 / RFC 8187 `attr-value` percent-encoding for UTF-8 filenames in HTTP headers.
 * Produces pure visible ASCII and safely normalizes unpaired UTF-16 surrogates.
 */
export function encodeHeaderFilename(fileName: string): string {
	return encodeURIComponent(fileName.toWellFormed()).replace(
		/['()*]/g,
		(ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
	);
}

/**
 * Pure visible-ASCII fallback for the quoted `filename="..."` parameter (RFC 6266 §4.3).
 * Node's HTTP layer rejects non-ASCII/control characters in header values with `ERR_INVALID_CHAR`.
 */
function toAsciiFallbackFilename(fileName: string): string {
	const replaced = fileName.replace(/[^\x20-\x7e]|["\\/;]/g, "_").trim();
	const rawExt = extname(fileName).toLowerCase();
	const safeExt = /^\.[a-z0-9]{1,12}$/.test(rawExt) ? rawExt : "";
	if (!replaced || /^[_. ]+$/.test(replaced)) {
		return `download${safeExt}`;
	}
	const ext = extname(replaced);
	const stem = ext ? replaced.slice(0, -ext.length) : replaced;
	if (!/[A-Za-z0-9]/.test(stem)) {
		const fallbackExt = /^\.[a-z0-9]{1,12}$/i.test(ext) ? ext.toLowerCase() : safeExt;
		return `download${fallbackExt}`;
	}
	return replaced;
}

/** Build an RFC 6266 / RFC 5987 compliant `Content-Disposition` header value. */
export function buildContentDisposition(disposition: "inline" | "attachment", fileName: string): string {
	const fallback = toAsciiFallbackFilename(fileName);
	const encoded = encodeHeaderFilename(fileName);
	return `${disposition}; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}
