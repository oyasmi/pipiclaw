import { BROWSER_USER_AGENT } from "./client.js";
import type { ResolvedWebSearchRequest } from "./config.js";
import { parseHtmlDocument } from "./extract.js";
import type { WebSearchResultItem } from "./format.js";
import {
	buildResult,
	invalidResponse,
	parseRetryAfterMs,
	requestSearchResponse,
	responseError,
	type SearchBatch,
	type SearchProviderContext,
	WebSearchProviderError,
} from "./search-common.js";
import { registerSearchRuntimeReset } from "./search-runtime.js";
import { containsCjk, normalizeWebUrl } from "./url-utils.js";

const BING_HOME_URL = "https://www.bing.com/";
const BING_SEARCH_URL = "https://www.bing.com/search";
const BING_COOKIE_TTL_MS = 30 * 60 * 1000;

const DUCKDUCKGO_URL = "https://html.duckduckgo.com/html/";

interface CookieEntry {
	header: string;
	fetchedAt: number;
}

const bingCookies = new Map<string, CookieEntry>();

export function resetHtmlSearchEngines(): void {
	bingCookies.clear();
}

registerSearchRuntimeReset(resetHtmlSearchEngines);

function acceptLanguageFor(query: string): string {
	return containsCjk(query) ? "zh-CN,zh;q=0.9,en;q=0.8" : "en-US,en;q=0.9";
}

function cookieHeaderFromSetCookies(setCookies: string[]): string | undefined {
	const pairs: string[] = [];
	for (const raw of setCookies) {
		const first = raw.split(";")[0]?.trim();
		if (first?.includes("=")) {
			pairs.push(first);
		}
	}
	return pairs.length > 0 ? pairs.join("; ") : undefined;
}

async function ensureBingCookies(
	context: SearchProviderContext,
	query: string,
	forceRefresh: boolean,
): Promise<string | undefined> {
	const jarKey = context.scopeKey ?? "default";
	const cached = bingCookies.get(jarKey);
	if (!forceRefresh && cached && Date.now() - cached.fetchedAt < BING_COOKIE_TTL_MS) {
		return cached.header;
	}
	const { response } = await requestSearchResponse(context, {
		url: BING_HOME_URL,
		headers: {
			"User-Agent": BROWSER_USER_AGENT,
			Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
			"Accept-Language": acceptLanguageFor(query),
		},
	});
	if (response.status >= 400) {
		if (response.status === 403 || response.status === 429) {
			throw responseError("bing", response.status, parseRetryAfterMs(response.headers));
		}
		return undefined;
	}
	const header = cookieHeaderFromSetCookies(response.setCookies);
	if (header) {
		bingCookies.set(jarKey, { header, fetchedAt: Date.now() });
	}
	return header;
}

function unwrapBingRedirect(href: string): string | null {
	const match = /[?&]u=a1([^&#]+)/.exec(href);
	if (!match?.[1]) return null;
	try {
		const decoded = Buffer.from(decodeURIComponent(match[1]), "base64url").toString("utf-8");
		return /^https?:\/\//i.test(decoded) ? decoded : null;
	} catch {
		return null;
	}
}

function isBingChallenge(text: string, document: ReturnType<typeof parseHtmlDocument>): boolean {
	if (document.querySelector("#b_captcha, .b_captcha")) return true;
	return text.includes("/turing/captcha");
}

function parseBingHtml(text: string, count: number): { results: WebSearchResultItem[]; empty: boolean } {
	const document = parseHtmlDocument(text);
	if (isBingChallenge(text, document)) {
		throw new WebSearchProviderError(
			"challenge",
			"Bing returned a verification page. Use another search source or retry later.",
		);
	}
	const results: WebSearchResultItem[] = [];
	const seen = new Set<string>();
	for (const item of document.querySelectorAll("li.b_algo")) {
		if (item.classList?.contains("b_ad") || item.closest?.(".b_ad")) continue;
		const link = item.querySelector("h2 a[href]");
		const rawHref = link?.getAttribute("href");
		if (!link || !rawHref) continue;
		if (rawHref.includes("/aclick")) continue;
		const target = unwrapBingRedirect(rawHref) ?? (/^https?:\/\//i.test(rawHref) ? rawHref : null);
		if (!target) continue;
		const snippetEl = item.querySelector(".b_caption p, .b_lineclamp2, .b_lineclamp3, .b_lineclamp4, .b_algoSlug, p");
		const parsed = buildResult(link.textContent, target, snippetEl?.textContent);
		if (!parsed) continue;
		const dedupeKey = normalizeWebUrl(parsed.url);
		if (seen.has(dedupeKey)) continue;
		seen.add(dedupeKey);
		results.push(parsed);
		if (results.length >= count) break;
	}
	if (results.length === 0 && document.querySelector("li.b_no, .b_no")) {
		return { results: [], empty: true };
	}
	return { results, empty: false };
}

async function fetchBingPage(
	context: SearchProviderContext,
	query: string,
	cookieHeader: string | undefined,
): Promise<string> {
	const isCjk = containsCjk(query);
	const headers: Record<string, string> = {
		"User-Agent": BROWSER_USER_AGENT,
		Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
		"Accept-Language": acceptLanguageFor(query),
		Referer: BING_HOME_URL,
		"Sec-Fetch-Dest": "document",
		"Sec-Fetch-Mode": "navigate",
		"Sec-Fetch-Site": "same-origin",
		"Sec-Fetch-User": "?1",
		"Upgrade-Insecure-Requests": "1",
		...(cookieHeader ? { Cookie: cookieHeader } : {}),
	};
	const { response, text } = await requestSearchResponse(context, {
		url: BING_SEARCH_URL,
		params: {
			q: query,
			mkt: isCjk ? "zh-CN" : "en-US",
			setlang: isCjk ? "zh-hans" : "en",
		},
		headers,
	});
	if (response.status !== 200) {
		throw responseError("bing", response.status, parseRetryAfterMs(response.headers));
	}
	return text;
}

export async function searchBing(
	context: SearchProviderContext,
	{ query, count }: ResolvedWebSearchRequest,
): Promise<SearchBatch> {
	const jarKey = context.scopeKey ?? "default";
	let cookieHeader = await ensureBingCookies(context, query, false);
	let text = await fetchBingPage(context, query, cookieHeader);
	let parsed = parseBingHtml(text, count);
	if (parsed.results.length === 0 && !parsed.empty) {
		// Stale or degraded cookie session: re-bootstrap once and retry.
		bingCookies.delete(jarKey);
		cookieHeader = await ensureBingCookies(context, query, true);
		text = await fetchBingPage(context, query, cookieHeader);
		parsed = parseBingHtml(text, count);
	}
	if (parsed.results.length === 0 && !parsed.empty) {
		throw invalidResponse("bing");
	}
	return { results: parsed.results };
}

function duckDuckGoChallenge(): WebSearchProviderError {
	return new WebSearchProviderError(
		"challenge",
		"DuckDuckGo returned a verification page. Use another search source or open the official site directly.",
	);
}

function duckDuckGoResultUrl(href: string): string | null {
	const url = URL.parse(href, DUCKDUCKGO_URL);
	if (url?.hostname === "duckduckgo.com" && (url.pathname === "/l/" || url.pathname === "/l")) {
		return url.searchParams.get("uddg");
	}
	return url?.href ?? null;
}

function isDuckDuckGoAdUrl(rawUrl: string): boolean {
	const parsed = URL.parse(rawUrl);
	return Boolean(parsed && parsed.hostname.toLowerCase() === "duckduckgo.com" && parsed.pathname === "/y.js");
}

export async function searchDuckDuckGo(
	context: SearchProviderContext,
	{ query, count }: ResolvedWebSearchRequest,
): Promise<SearchBatch> {
	const formBody = new URLSearchParams({ q: query, b: "" }).toString();
	const { response, text } = await requestSearchResponse(context, {
		method: "POST",
		url: DUCKDUCKGO_URL,
		data: formBody,
		headers: {
			"User-Agent": BROWSER_USER_AGENT,
			Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
			"Accept-Language": acceptLanguageFor(query),
			"Content-Type": "application/x-www-form-urlencoded",
			Origin: "https://html.duckduckgo.com",
			Referer: DUCKDUCKGO_URL,
			"Sec-Fetch-Dest": "document",
			"Sec-Fetch-Mode": "navigate",
			"Sec-Fetch-Site": "same-origin",
			"Sec-Fetch-User": "?1",
			"Upgrade-Insecure-Requests": "1",
		},
	});
	const { status } = response;
	if (status === 202 || status === 403) throw duckDuckGoChallenge();
	if (status !== 200) throw responseError("duckduckgo", status, parseRetryAfterMs(response.headers));
	if (!text.trim()) throw duckDuckGoChallenge();

	const document = parseHtmlDocument(text);
	if (
		text.includes("duckduckgo.com/anomaly") ||
		document.querySelector("#challenge-form, #anomaly-modal, .anomaly-modal")
	) {
		throw duckDuckGoChallenge();
	}
	if (document.querySelector(".no-results, .result--no-result")) return { results: [] };

	const results: WebSearchResultItem[] = [];
	for (const item of document.querySelectorAll(".result")) {
		if (item.classList?.contains("result--ad")) continue;
		const link = item.querySelector(".result__title a, a.result__a");
		const href = link?.getAttribute("href");
		if (!link || !href) continue;
		const target = duckDuckGoResultUrl(href);
		if (!target || isDuckDuckGoAdUrl(target)) continue;
		const result = buildResult(link.textContent, target, item.querySelector(".result__snippet")?.textContent);
		if (result) results.push(result);
		if (results.length >= count) break;
	}
	if (results.length === 0) throw invalidResponse("duckduckgo");
	return { results };
}
