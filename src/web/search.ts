import { addAbortListener } from "node:events";
import type { PipiclawWebToolsConfig, WebSearchBackendConfig, WebSearchProvider } from "../config/tools.js";
import * as log from "../log.js";
import type { SecurityConfig } from "../security/types.js";
import { RecoverableToolError } from "../shared/recoverable-error.js";
import { createWebHttpClient } from "./client.js";
import {
	hasSearchFilters,
	type ResolvedWebSearchRequest,
	supportsSearchFilters,
	WEB_SEARCH_TIMEOUT_MS,
} from "./config.js";
import { formatWebSearchText, type WebSearchResultItem } from "./format.js";
import { searchByProvider, WebSearchProviderError } from "./search-providers.js";
import {
	acquireSearchSlot,
	buildSearchCacheKey,
	orderBackendsByHealth,
	readSearchCache,
	recordBackendFailure,
	recordBackendSuccess,
	sleepAbortable,
	writeSearchCache,
} from "./search-runtime.js";
import { normalizeWebUrl } from "./url-utils.js";

export interface WebSearchExecutionContext {
	webConfig: PipiclawWebToolsConfig;
	securityConfig: SecurityConfig;
	workspaceDir: string;
	appHomeDir?: string;
	channelId?: string;
	/** Optional total budget override (defaults to `WEB_SEARCH_TIMEOUT_MS`); mainly for deterministic tests. */
	timeoutMs?: number;
	/** Skip reading/writing the short-TTL search cache. */
	bypassCache?: boolean;
}

interface SearchFallback {
	from: WebSearchProvider;
	reason: WebSearchProviderError["kind"];
}

export interface WebSearchOutput {
	content: string;
	details: {
		provider: WebSearchProvider;
		query: string;
		count: number;
		results: WebSearchResultItem[];
		durationMs: number;
		searchId?: string;
		fallback?: SearchFallback;
		cached?: boolean;
	};
}

interface AttemptOutcome {
	provider: WebSearchProvider;
	results: WebSearchResultItem[];
	searchId?: string;
	fallback?: SearchFallback;
}

const MAX_RETRY_AFTER_WAIT_MS = 5_000;
const MULTI_QUERY_CONCURRENCY = 2;

async function runAttempt(
	search: (signal: AbortSignal) => ReturnType<typeof searchByProvider>,
	provider: WebSearchProvider,
	timeoutMs: number,
	callerSignal?: AbortSignal,
): ReturnType<typeof searchByProvider> {
	callerSignal?.throwIfAborted();
	const deadline = new AbortController();
	const signal = callerSignal ? AbortSignal.any([callerSignal, deadline.signal]) : deadline.signal;
	const timer = setTimeout(() => {
		deadline.abort(
			new WebSearchProviderError("timeout", `${provider} search timed out. Retry once or narrow the search.`),
		);
	}, timeoutMs);
	// DNS validation can still be awaiting a lookup while the signal is aborted.
	// Race it here, and pass the same signal down so it cannot start HTTP afterward.
	let listener: ReturnType<typeof addAbortListener> | undefined;
	const aborted = new Promise<never>((_resolve, reject) => {
		listener = addAbortListener(signal, () => reject(signal.reason));
	});
	try {
		return await Promise.race([search(signal), aborted]);
	} finally {
		clearTimeout(timer);
		listener?.[Symbol.dispose]();
	}
}

function canSwitchProvider(error: unknown): error is WebSearchProviderError {
	return error instanceof WebSearchProviderError && error.kind !== "configuration" && error.kind !== "invalid_request";
}

function formatChainFailure(
	failures: Array<{ backend: WebSearchBackendConfig; error: WebSearchProviderError }>,
): WebSearchProviderError {
	const last = failures[failures.length - 1]!;
	if (failures.length === 1) return last.error;
	const first = failures[0]!;
	const rest = failures
		.slice(1)
		.map(({ backend, error }) => `fallback ${backend.provider} also failed (${error.kind}: ${error.message})`)
		.join("; ");
	return new WebSearchProviderError(
		last.error.kind,
		`${first.backend.provider} failed (${first.error.kind}: ${first.error.message}); ${rest}`,
	);
}

function mergeQueryResults(batches: WebSearchResultItem[][], count: number): WebSearchResultItem[] {
	const merged: WebSearchResultItem[] = [];
	const seen = new Set<string>();
	const maxLen = Math.max(0, ...batches.map((b) => b.length));
	for (let rank = 0; rank < maxLen && merged.length < count; rank++) {
		for (const batch of batches) {
			const item = batch[rank];
			if (!item) continue;
			const key = normalizeWebUrl(item.url);
			if (seen.has(key)) continue;
			seen.add(key);
			merged.push(item);
			if (merged.length >= count) break;
		}
	}
	return merged;
}

export async function runWebSearch(
	context: WebSearchExecutionContext,
	request: ResolvedWebSearchRequest,
	signal?: AbortSignal,
): Promise<WebSearchOutput> {
	signal?.throwIfAborted();
	const config = context.webConfig.search;
	const filtered = hasSearchFilters(request);
	if (filtered && !supportsSearchFilters(config.provider)) {
		throw new RecoverableToolError(
			"The configured search provider does not support source filters. Omit the filters or ask the operator to use Parallel, Exa, or Tavily.",
		);
	}

	const configuredChain: WebSearchBackendConfig[] = [
		config,
		...config.fallbacks.filter(
			(fb) => fb.provider !== config.provider && (!filtered || supportsSearchFilters(fb.provider)),
		),
	];
	const candidates = orderBackendsByHealth(configuredChain);
	const cacheKey = buildSearchCacheKey(request, configuredChain);

	if (!context.bypassCache) {
		const cached = readSearchCache(cacheKey);
		if (cached) {
			return {
				content: formatWebSearchText(request.query, cached.provider, cached.results, cached.fallback?.from),
				details: {
					provider: cached.provider,
					query: request.query,
					count: request.count,
					results: cached.results,
					durationMs: 0,
					...(cached.searchId ? { searchId: cached.searchId } : {}),
					...(cached.fallback ? { fallback: cached.fallback } : {}),
					cached: true,
				},
			};
		}
	}

	const startedAt = performance.now();
	const totalTimeoutMs = Math.max(1, context.timeoutMs ?? WEB_SEARCH_TIMEOUT_MS);
	const client = createWebHttpClient(context);
	const scopeKey = context.webConfig.proxy ?? "default";

	async function executeChainForQuery(
		queryRequest: ResolvedWebSearchRequest,
		deadlineMs: number,
	): Promise<AttemptOutcome> {
		const chainStart = performance.now();
		const failures: Array<{ backend: WebSearchBackendConfig; error: WebSearchProviderError }> = [];
		const initialPrimary = candidates[0]!.provider;

		for (let i = 0; i < candidates.length; i++) {
			signal?.throwIfAborted();
			const backend = candidates[i]!;
			const remainingCount = candidates.length - i;
			const remainingMs = Math.floor(deadlineMs - (performance.now() - chainStart));
			const minBudget = Math.min(500, Math.max(1, remainingMs));
			if (i > 0 && remainingMs < minBudget) break;

			const attemptBudget =
				remainingCount === 1
					? Math.max(1, remainingMs)
					: Math.max(1, Math.floor((remainingMs * 2) / (remainingCount + 1)));
			const switched: SearchFallback | undefined =
				i > 0
					? {
							from: failures[0]?.backend.provider ?? initialPrimary,
							reason: failures[failures.length - 1]?.error.kind ?? "unavailable",
						}
					: undefined;

			const attemptStartedAt = performance.now();
			try {
				await acquireSearchSlot(backend, signal, Math.min(2_000, Math.floor(attemptBudget / 3)));
				const runOne = () =>
					runAttempt(
						(attemptSignal) =>
							searchByProvider(
								{ client, backend, timeoutMs: attemptBudget, signal: attemptSignal, scopeKey },
								queryRequest,
							),
						backend.provider,
						attemptBudget,
						signal,
					);
				let batch: Awaited<ReturnType<typeof searchByProvider>>;
				try {
					batch = await runOne();
				} catch (err) {
					signal?.throwIfAborted();
					const remainingAfterFirst = Math.floor(deadlineMs - (performance.now() - chainStart));
					const canRetryAfter =
						remainingCount === 1 &&
						err instanceof WebSearchProviderError &&
						err.kind === "rate_limit" &&
						err.retryAfterMs !== undefined &&
						err.retryAfterMs > 0 &&
						err.retryAfterMs <= Math.min(MAX_RETRY_AFTER_WAIT_MS, Math.floor(remainingAfterFirst / 2));
					if (!canRetryAfter) throw err;
					await sleepAbortable(err.retryAfterMs!, signal);
					batch = await runAttempt(
						(attemptSignal) =>
							searchByProvider(
								{
									client,
									backend,
									timeoutMs: Math.max(1, Math.floor(deadlineMs - (performance.now() - chainStart))),
									signal: attemptSignal,
									scopeKey,
								},
								queryRequest,
							),
						backend.provider,
						Math.max(1, Math.floor(deadlineMs - (performance.now() - chainStart))),
						signal,
					);
				}
				signal?.throwIfAborted();
				recordBackendSuccess(backend);
				return {
					provider: backend.provider,
					results: batch.results,
					searchId: batch.searchId,
					fallback: switched,
				};
			} catch (error) {
				signal?.throwIfAborted();
				if (error instanceof WebSearchProviderError) {
					log.logWarn("web.search.failed", "Web search failed", {
						channelId: context.channelId,
						reason: error.kind,
						fields: { provider: backend.provider, durationMs: Math.round(performance.now() - attemptStartedAt) },
					});
					recordBackendFailure(backend, error.kind, error.retryAfterMs);
					failures.push({ backend, error });
					if (!canSwitchProvider(error) || i === candidates.length - 1) {
						throw formatChainFailure(failures);
					}
					continue;
				}
				throw error;
			}
		}
		throw formatChainFailure(failures);
	}

	const useMultiQuery = request.queries.length > 1 && candidates[0]!.provider !== "parallel";
	let outcome: AttemptOutcome;

	if (!useMultiQuery) {
		outcome = await executeChainForQuery(request, totalTimeoutMs);
	} else {
		const queries = request.queries;
		const batches: WebSearchResultItem[][] = [];
		let firstSuccess: AttemptOutcome | undefined;
		let firstError: unknown;

		for (let i = 0; i < queries.length; i += MULTI_QUERY_CONCURRENCY) {
			signal?.throwIfAborted();
			const slice = queries.slice(i, i + MULTI_QUERY_CONCURRENCY);
			const remainingMs = Math.max(1, Math.floor(totalTimeoutMs - (performance.now() - startedAt)));
			const settled = await Promise.allSettled(
				slice.map((q) => executeChainForQuery({ ...request, query: q, queries: [q] }, remainingMs)),
			);
			for (const entry of settled) {
				if (entry.status === "fulfilled") {
					if (!firstSuccess) firstSuccess = entry.value;
					batches.push(entry.value.results);
				} else {
					if (firstError === undefined) firstError = entry.reason;
				}
			}
		}
		signal?.throwIfAborted();
		if (!firstSuccess) throw firstError;
		outcome = {
			provider: firstSuccess.provider,
			results: mergeQueryResults(batches, request.count),
			searchId: firstSuccess.searchId,
			fallback: firstSuccess.fallback,
		};
	}

	const durationMs = Math.round(performance.now() - startedAt);
	log.logInfoEvent("web.search.completed", "Web search completed", {
		channelId: context.channelId,
		fields: {
			provider: outcome.provider,
			durationMs,
			resultCount: outcome.results.length,
			fallbackFrom: outcome.fallback?.from,
		},
	});

	if (!context.bypassCache && outcome.results.length > 0) {
		writeSearchCache(cacheKey, {
			provider: outcome.provider,
			results: outcome.results,
			searchId: outcome.searchId,
			fallback: outcome.fallback,
		});
	}

	return {
		content: formatWebSearchText(request.query, outcome.provider, outcome.results, outcome.fallback?.from),
		details: {
			provider: outcome.provider,
			query: request.query,
			count: request.count,
			results: outcome.results,
			durationMs,
			...(outcome.searchId ? { searchId: outcome.searchId } : {}),
			...(outcome.fallback ? { fallback: outcome.fallback } : {}),
		},
	};
}
