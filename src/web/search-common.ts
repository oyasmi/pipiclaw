import type { WebSearchBackendConfig } from "../config/tools.js";
import { NetworkGuardError } from "../security/network.js";
import { expandEnvTemplate } from "../shared/env-expand.js";
import { isRecord } from "../shared/type-guards.js";
import {
	type WebHttpClient,
	WebHttpError,
	type WebHttpRequestOptions,
	type WebHttpResponse,
	WebResponseError,
} from "./client.js";
import { isSearchDate } from "./config.js";
import type { WebSearchResultItem } from "./format.js";
import { cleanTrackingParams } from "./url-utils.js";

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
	/** Optional cache scope (e.g., effective proxy URL) for per-endpoint cookie jars. */
	scopeKey?: string;
}

export interface SearchBatch {
	results: WebSearchResultItem[];
	searchId?: string;
}

export const MAX_SEARCH_RESPONSE_BYTES = 1024 * 1024;
export const MAX_SEARCH_SNIPPET_CHARS = 1_500;

export const CREDENTIALLESS_PROVIDERS = new Set(["bing", "duckduckgo", "searxng"]);
export const SEARCH_PROVIDER_ENV_VARS: Partial<Record<WebSearchBackendConfig["provider"], string>> = {
	parallel: "PARALLEL_API_KEY",
	exa: "EXA_API_KEY",
	tavily: "TAVILY_API_KEY",
	jina: "JINA_API_KEY",
};

export function parseRetryAfterMs(headers: Record<string, string>): number | undefined {
	const raw = headers["retry-after"]?.trim();
	if (!raw) return undefined;
	const seconds = Number(raw);
	if (Number.isFinite(seconds) && seconds >= 0) {
		return Math.round(seconds * 1_000);
	}
	return undefined;
}

export function responseError(provider: string, status: number, retryAfterMs?: number): WebSearchProviderError {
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

export function invalidResponse(provider: string): WebSearchProviderError {
	return new WebSearchProviderError(
		"invalid_response",
		`${provider} search returned an unexpected response. Use another source or retry later.`,
	);
}

export async function requestSearchResponse(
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
			maxResponseBytes: MAX_SEARCH_RESPONSE_BYTES,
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

export async function requestSearchText(
	context: SearchProviderContext,
	options: Omit<WebHttpRequestOptions, "timeoutMs" | "signal" | "maxResponseBytes">,
): Promise<string> {
	const { provider } = context.backend;
	const payload = await requestSearchResponse(context, options);
	const { status } = payload.response;
	if (status !== 200) throw responseError(provider, status, parseRetryAfterMs(payload.response.headers));
	return payload.text;
}

export function decodeSearchJson(text: string, provider: string): Record<string, unknown> {
	let data: unknown;
	try {
		data = JSON.parse(text);
	} catch {
		throw invalidResponse(provider);
	}
	if (!isRecord(data)) throw invalidResponse(provider);
	return data;
}

export function buildResult(
	title: unknown,
	href: unknown,
	excerpt: unknown,
	date?: unknown,
): WebSearchResultItem | null {
	if (typeof href !== "string") return null;
	const url = URL.parse(href.trim());
	if (!url || !["https:", "http:"].includes(url.protocol) || url.username || url.password) return null;
	const cleanedUrl = cleanTrackingParams(url.href);
	const publishedDate = typeof date === "string" ? /^\d{4}-\d{2}-\d{2}(?=$|T)/.exec(date)?.[0] : undefined;
	return {
		title: (typeof title === "string" ? title.trim().slice(0, 300) : "") || cleanedUrl,
		url: cleanedUrl,
		snippet: typeof excerpt === "string" ? excerpt.trim().slice(0, MAX_SEARCH_SNIPPET_CHARS) : "",
		...(publishedDate && isSearchDate(publishedDate) ? { publishedDate } : {}),
	};
}

export function resultList(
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

export function requireApiKey(context: SearchProviderContext): string {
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
