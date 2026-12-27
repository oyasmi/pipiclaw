import type { WebSearchBackendConfig } from "../config/tools.js";
import { NetworkGuardError } from "../security/network.js";
import { expandEnvTemplate } from "../shared/env-expand.js";
import { isRecord } from "../shared/type-guards.js";
import {
	BROWSER_USER_AGENT,
	type WebHttpClient,
	WebHttpError,
	type WebHttpRequestOptions,
	type WebHttpResponse,
	WebResponseError,
} from "./client.js";
import { hasSearchFilters, isSearchDate, type ResolvedWebSearchRequest } from "./config.js";
import { parseHtmlDocument } from "./extract.js";
import type { WebSearchResultItem } from "./format.js";
import { cleanTrackingParams, containsCjk } from "./url-utils.js";

export type SearchFailureKind =
	| "configuration"
	| "invalid_request"
	| "rate_limit"
	| "timeout"
	| "challenge"
	| "invalid_response"
	| "unavailable";

export class WebSearchProviderError extends Error {
	constructor(
		readonly kind: SearchFailureKind,
		message: string,
		readonly retryAfterMs?: number,
	) {
		super(message);
		this.name = "WebSearchProviderError";
	}
}

export interface SearchProviderContext {
	client: WebHttpClient;
	backend: WebSearchBackendConfig;
	timeoutMs: number;
	signal: AbortSignal;
}

interface SearchBatch {
	results: WebSearchResultItem[];
	searchId?: string;
}

const MAX_RESPONSE_BYTES = 1024 * 1024;
const MAX_SNIPPET_CHARS = 1_500;
const DUCKDUCKGO_URL = "https://html.duckduckgo.com/html/";

const CREDENTIALLESS_PROVIDERS = new Set(["duckduckgo", "searxng"]);
export const SEARCH_PROVIDER_ENV_VARS: Partial<Record<WebSearchBackendConfig["provider"], string>> = {
	parallel: "PARALLEL_API_KEY",
	exa: "EXA_API_KEY",
	tavily: "TAVILY_API_KEY",
	jina: "JINA_API_KEY",
};

function parseRetryAfterMs(headers: Record<string, string>): number | undefined {
	const raw = headers["retry-after"]?.trim();
	if (!raw) return undefined;
	const seconds = Number(raw);
	if (Number.isFinite(seconds) && seconds >= 0) {
		return Math.round(seconds * 1_000);
	}
	return undefined;
}

function parsePublishedDate(date: unknown): string | undefined {
	if (typeof date !== "string") return undefined;
	const trimmed = date.trim();
	if (!trimmed) return undefined;
	const isoMatch = /^(\d{4}-\d{2}-\d{2})(?=$|T|\s)/.exec(trimmed)?.[1];
	if (isoMatch && isSearchDate(isoMatch)) return isoMatch;
	// Providers like Tavily return RFC 2822 timestamps (e.g. "Wed, 09 Dec 2026 11:00:00 GMT").
	const ms = Date.parse(trimmed);
	if (!Number.isFinite(ms)) return undefined;
	const parsed = new Date(ms);
	const year = parsed.getUTCFullYear();
	if (year < 1990 || year > 2100) return undefined;
	const iso = parsed.toISOString().slice(0, 10);
	return isSearchDate(iso) ? iso : undefined;
}

function responseError(provider: string, status: number, retryAfterMs?: number): WebSearchProviderError {
	const prefix = `${provider} search returned HTTP ${status}.`;
	if (status === 429 || status === 402) {
		return new WebSearchProviderError(
			"rate_limit",
			`${prefix} Wait before retrying or use another source.`,
			status === 429 ? retryAfterMs : undefined,
		);
	}
	if (status === 408 || status === 504) {
		return new WebSearchProviderError("timeout", `${prefix} Retry once or narrow the search.`);
	}
	if (status === 403 && CREDENTIALLESS_PROVIDERS.has(provider)) {
		return new WebSearchProviderError(
			"challenge",
			`${prefix} Blocked by upstream; use another source or retry later.`,
		);
	}
	if ([401, 403, 404].includes(status)) {
		return new WebSearchProviderError(
			"configuration",
			`${prefix} Ask the operator to check the provider settings and account access.`,
		);
	}
	if (status === 400 || status === 422) {
		return new WebSearchProviderError("invalid_request", `${prefix} Check the query and filters and retry once.`);
	}
	return new WebSearchProviderError("unavailable", `${prefix} Retry later or use another source.`);
}

function invalidResponse(provider: string): WebSearchProviderError {
	return new WebSearchProviderError(
		"invalid_response",
		`${provider} search returned an unexpected response. Use another source or retry later.`,
	);
}

async function requestSearchResponse(
	context: SearchProviderContext,
	options: Omit<WebHttpRequestOptions, "timeoutMs" | "signal" | "maxResponseBytes">,
): Promise<{ response: WebHttpResponse; text: string }> {
	const { client, backend, signal, timeoutMs } = context;
	const { provider } = backend;
	try {
		return await client.requestText({
			...options,
			timeoutMs,
			signal,
			maxResponseBytes: MAX_RESPONSE_BYTES,
		});
	} catch (error) {
		signal.throwIfAborted();
		if (error instanceof NetworkGuardError && error.category === "dns-failure") {
			throw new WebSearchProviderError(
				"unavailable",
				`${provider} search could not resolve the host. Use another source or retry later.`,
			);
		}
		if (error instanceof WebResponseError) throw invalidResponse(provider);
		if (!(error instanceof WebHttpError)) throw error;
		if (error.code === "ECONNABORTED" || error.code === "ETIMEDOUT") {
			throw new WebSearchProviderError("timeout", `${provider} search timed out. Retry once or narrow the search.`);
		}
		throw new WebSearchProviderError(
			"unavailable",
			`${provider} search could not reach the server. Use another source or retry later.`,
		);
	}
}

async function requestSearchText(
	context: SearchProviderContext,
	options: Omit<WebHttpRequestOptions, "timeoutMs" | "signal" | "maxResponseBytes">,
): Promise<string> {
	const { provider } = context.backend;
	const payload = await requestSearchResponse(context, options);
	const { status } = payload.response;
	if (status !== 200) throw responseError(provider, status, parseRetryAfterMs(payload.response.headers));
	return payload.text;
}

function decodeSearchJson(text: string, provider: string): Record<string, unknown> {
	let data: unknown;
	try {
		data = JSON.parse(text);
	} catch {
		throw invalidResponse(provider);
	}
	if (!isRecord(data)) throw invalidResponse(provider);
	return data;
}

function buildResult(title: unknown, href: unknown, excerpt: unknown, date?: unknown): WebSearchResultItem | null {
	if (typeof href !== "string") return null;
	const url = URL.parse(href.trim());
	if (!url || !["https:", "http:"].includes(url.protocol) || url.username || url.password) return null;
	const cleanedUrl = cleanTrackingParams(url.href);
	const publishedDate = parsePublishedDate(date);
	return {
		title: (typeof title === "string" ? title.trim().slice(0, 300) : "") || cleanedUrl,
		url: cleanedUrl,
		snippet: typeof excerpt === "string" ? excerpt.trim().slice(0, MAX_SNIPPET_CHARS) : "",
		...(publishedDate ? { publishedDate } : {}),
	};
}

function resultList(
	data: unknown,
	context: SearchProviderContext,
	count: number,
	parse: (row: Record<string, unknown>) => WebSearchResultItem | null,
): WebSearchResultItem[] {
	if (!Array.isArray(data)) throw invalidResponse(context.backend.provider);
	const results: WebSearchResultItem[] = [];
	for (const row of data) {
		const result = isRecord(row) ? parse(row) : null;
		if (result) results.push(result);
		if (results.length >= count) break;
	}
	if (data.length > 0 && results.length === 0) throw invalidResponse(context.backend.provider);
	return results;
}

function requireApiKey(context: SearchProviderContext): string {
	const { provider, apiKey } = context.backend;
	if (apiKey) {
		const expanded = expandEnvTemplate(apiKey);
		if (!expanded.ok) {
			throw new WebSearchProviderError(
				"configuration",
				`${provider} search apiKey references unset environment variable(s): ${expanded.missingEnvVars.join(", ")}. Export them or update config.jsonc (tools.web.search).`,
			);
		}
		const trimmed = expanded.value.trim();
		if (trimmed) return trimmed;
	}
	const envVar = SEARCH_PROVIDER_ENV_VARS[provider];
	const fromEnv = envVar ? process.env[envVar]?.trim() : undefined;
	if (fromEnv) return fromEnv;
	const envHint = envVar ? ` or set ${envVar}` : "";
	throw new WebSearchProviderError(
		"configuration",
		`${provider} search requires an API key. Ask the operator to set the apiKey for this search provider in config.jsonc (tools.web.search)${envHint}.`,
	);
}

async function searchParallel(context: SearchProviderContext, request: ResolvedWebSearchRequest): Promise<SearchBatch> {
	const { objective, queries, count, includeDomains, excludeDomains, publishedAfter } = request;
	const text = await requestSearchText(context, {
		method: "POST",
		url: "https://api.parallel.ai/v1/search",
		headers: { "x-api-key": requireApiKey(context), "Content-Type": "application/json", Accept: "application/json" },
		data: {
			objective,
			search_queries: queries,
			mode: context.backend.mode ?? "fast",
			max_chars_total: count * MAX_SNIPPET_CHARS,
			advanced_settings: {
				max_results: count,
				...(hasSearchFilters(request)
					? {
							source_policy: {
								include_domains: includeDomains.length ? includeDomains : undefined,
								exclude_domains: excludeDomains.length ? excludeDomains : undefined,
								after_date: publishedAfter,
							},
						}
					: {}),
			},
		},
	});
	const data = decodeSearchJson(text, context.backend.provider);
	return {
		searchId: typeof data.search_id === "string" ? data.search_id : undefined,
		results: resultList(data.results, context, count, (row) =>
			buildResult(
				row.title,
				row.url,
				Array.isArray(row.excerpts) ? row.excerpts.filter((part) => typeof part === "string").join("\n\n") : "",
				row.publish_date,
			),
		),
	};
}

async function searchExa(context: SearchProviderContext, request: ResolvedWebSearchRequest): Promise<SearchBatch> {
	const { query, count, includeDomains, excludeDomains, publishedAfter } = request;
	const text = await requestSearchText(context, {
		method: "POST",
		url: "https://api.exa.ai/search",
		headers: { "x-api-key": requireApiKey(context), "Content-Type": "application/json", Accept: "application/json" },
		data: {
			query,
			type: context.backend.mode === "advanced" ? "deep" : "auto",
			numResults: count,
			...(includeDomains.length ? { includeDomains } : {}),
			...(excludeDomains.length ? { excludeDomains } : {}),
			...(publishedAfter ? { startPublishedDate: `${publishedAfter}T00:00:00.000Z` } : {}),
			contents: {
				highlights: { maxCharacters: MAX_SNIPPET_CHARS },
			},
		},
	});
	const data = decodeSearchJson(text, context.backend.provider);
	return {
		searchId: typeof data.requestId === "string" ? data.requestId : undefined,
		results: resultList(data.results, context, count, (row) => {
			const highlights = Array.isArray(row.highlights)
				? row.highlights.filter((part): part is string => typeof part === "string" && part.trim().length > 0)
				: [];
			const excerpt = highlights.length > 0 ? highlights.join("\n\n") : (row.text ?? row.snippet);
			return buildResult(row.title, row.url, excerpt, row.publishedDate);
		}),
	};
}

async function searchTavily(context: SearchProviderContext, request: ResolvedWebSearchRequest): Promise<SearchBatch> {
	const { query, count, includeDomains, excludeDomains, publishedAfter } = request;
	const text = await requestSearchText(context, {
		method: "POST",
		url: "https://api.tavily.com/search",
		headers: {
			Authorization: `Bearer ${requireApiKey(context)}`,
			"Content-Type": "application/json",
			Accept: "application/json",
		},
		data: {
			query,
			search_depth: context.backend.mode === "advanced" ? "advanced" : "basic",
			max_results: count,
			include_published_date: true,
			...(includeDomains.length ? { include_domains: includeDomains } : {}),
			...(excludeDomains.length ? { exclude_domains: excludeDomains } : {}),
			...(publishedAfter ? { start_date: publishedAfter, filter_by_published_date: true } : {}),
		},
	});
	const data = decodeSearchJson(text, context.backend.provider);
	return {
		results: resultList(data.results, context, count, (row) =>
			buildResult(row.title, row.url, row.content, row.published_date),
		),
	};
}

async function searchJina(
	context: SearchProviderContext,
	{ query, count }: ResolvedWebSearchRequest,
): Promise<SearchBatch> {
	const text = await requestSearchText(context, {
		url: `https://s.jina.ai/${encodeURIComponent(query)}`,
		headers: {
			Authorization: `Bearer ${requireApiKey(context)}`,
			Accept: "application/json",
			"X-Retain-Images": "none",
		},
	});
	const data = decodeSearchJson(text, context.backend.provider);
	return { results: resultList(data.data, context, count, (row) => buildResult(row.title, row.url, row.content)) };
}

function resolveSearxngHeaders(context: SearchProviderContext): Record<string, string> {
	const resolved: Record<string, string> = { Accept: "application/json" };
	const configured = context.backend.headers;
	if (!configured) return resolved;
	for (const [key, rawValue] of Object.entries(configured)) {
		const expanded = expandEnvTemplate(rawValue);
		if (!expanded.ok) {
			throw new WebSearchProviderError(
				"configuration",
				`SearXNG header "${key}" references unset environment variable(s): ${expanded.missingEnvVars.join(", ")}. Export them or update config.jsonc (tools.web.search).`,
			);
		}
		resolved[key] = expanded.value;
	}
	return resolved;
}

async function searchSearxng(
	context: SearchProviderContext,
	{ query, count }: ResolvedWebSearchRequest,
): Promise<SearchBatch> {
	const base = URL.parse(context.backend.baseUrl);
	if (!base || !["http:", "https:"].includes(base.protocol)) {
		throw new WebSearchProviderError(
			"configuration",
			"SearXNG search requires an HTTP(S) baseUrl. Ask the operator to set the URL in config.jsonc (tools.web.search).",
		);
	}
	if (base.username || base.password) {
		throw new WebSearchProviderError(
			"configuration",
			"SearXNG baseUrl must not include embedded credentials. Ask the operator to remove username/password from config.jsonc (tools.web.search).",
		);
	}
	const endpoint = new URL(base.href);
	endpoint.search = "";
	endpoint.hash = "";
	if (!endpoint.pathname.endsWith("/search")) {
		endpoint.pathname = `${endpoint.pathname.replace(/\/+$/, "")}/search`;
	}
	const text = await requestSearchText(context, {
		url: endpoint.href,
		params: { q: query, format: "json" },
		headers: resolveSearxngHeaders(context),
	});
	const data = decodeSearchJson(text, context.backend.provider);
	return {
		results: resultList(data.results, context, count, (row) =>
			buildResult(row.title, row.url, row.content, row.publishedDate),
		),
	};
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

async function searchDuckDuckGo(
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
			"Accept-Language": containsCjk(query) ? "zh-CN,zh;q=0.9,en;q=0.8" : "en-US,en;q=0.9",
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

const providers = {
	duckduckgo: searchDuckDuckGo,
	exa: searchExa,
	parallel: searchParallel,
	tavily: searchTavily,
	jina: searchJina,
	searxng: searchSearxng,
} satisfies Record<
	WebSearchBackendConfig["provider"],
	(context: SearchProviderContext, request: ResolvedWebSearchRequest) => Promise<SearchBatch>
>;

export function searchByProvider(
	context: SearchProviderContext,
	request: ResolvedWebSearchRequest,
): Promise<SearchBatch> {
	return providers[context.backend.provider](context, request);
}
