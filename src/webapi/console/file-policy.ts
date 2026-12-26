/**
 * Shared filename policy helpers for read-only Web Console file and diff endpoints.
 */

const SAFE_DOTENV_TEMPLATES = new Set([".env.example", ".env.sample", ".env.template"]);

/** Return true for dotenv secret files (`.env`, `.env.local`, …) excluding safe example templates. */
export function isBlockedDotenvFile(fileName: string): boolean {
	const lower = fileName.toLowerCase();
	if (SAFE_DOTENV_TEMPLATES.has(lower)) return false;
	return lower === ".env" || lower.startsWith(".env.");
}
