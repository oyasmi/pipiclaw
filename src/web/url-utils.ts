const TRACKING_QUERY_PARAMS = new Set([
	"fbclid",
	"gclid",
	"msclkid",
	"yclid",
	"mc_cid",
	"mc_eid",
	"spm",
	"ref_src",
	"_hsenc",
	"_hsmi",
	"igshid",
]);

const CJK_RE = /[\u3400-\u9fff\uf900-\ufaff]/;

/**
 * Canonicalize an HTTP(S) URL for cache keys and deduplication: lowercase scheme/host,
 * drop default ports (`:80`/`:443`), and strip `#fragment`. Returns trimmed input if unparseable.
 */
export function normalizeWebUrl(raw: string): string {
	const trimmed = raw.trim();
	const parsed = URL.parse(trimmed);
	if (!parsed) return trimmed;
	parsed.hash = "";
	if (
		(parsed.protocol === "http:" && parsed.port === "80") ||
		(parsed.protocol === "https:" && parsed.port === "443")
	) {
		parsed.port = "";
	}
	return parsed.href;
}

/**
 * Strip common analytics/tracking query parameters (`utm_*`, `fbclid`, `gclid`, `spm`, etc.)
 * while leaving functional query parameters and the original URL untouched when none are present.
 */
export function cleanTrackingParams(raw: string): string {
	const trimmed = raw.trim();
	const parsed = URL.parse(trimmed);
	if (!parsed || !parsed.search) return trimmed;
	let removed = false;
	for (const key of [...new Set(parsed.searchParams.keys())]) {
		const lower = key.toLowerCase();
		if (lower.startsWith("utm_") || TRACKING_QUERY_PARAMS.has(lower)) {
			parsed.searchParams.delete(key);
			removed = true;
		}
	}
	return removed ? parsed.href : trimmed;
}

export function containsCjk(text: string): boolean {
	return CJK_RE.test(text);
}
