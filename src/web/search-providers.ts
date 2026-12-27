import type { WebSearchBackendConfig } from "../config/tools.js";
import { expandEnvTemplate } from "../shared/env-expand.js";
import { hasSearchFilters, type ResolvedWebSearchRequest } from "./config.js";
import {
	buildResult,
	decodeSearchJson,
	MAX_SEARCH_SNIPPET_CHARS,
	requestSearchText,
	requireApiKey,
	resultList,
	type SearchBatch,
	type SearchProviderContext,
	WebSearchProviderError,
} from "./search-common.js";
import { searchBing, searchDuckDuckGo } from "./search-html-engines.js";

export { type SearchProviderContext, WebSearchProviderError } from "./search-common.js";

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
			max_chars_total: count * MAX_SEARCH_SNIPPET_CHARS,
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
				highlights: { maxCharacters: MAX_SEARCH_SNIPPET_CHARS },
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

const providers = {
	bing: searchBing,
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
