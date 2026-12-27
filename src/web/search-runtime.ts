import { addAbortListener } from "node:events";
import type { WebSearchBackendConfig, WebSearchProvider } from "../config/tools.js";
import type { ResolvedWebSearchRequest } from "./config.js";
import type { WebSearchResultItem } from "./format.js";
import type { SearchFailureKind } from "./search-common.js";

const RATE_LIMIT_COOLDOWN_MS = 180_000;
const RATE_LIMIT_MAX_COOLDOWN_MS = 600_000;
const CHALLENGE_COOLDOWN_MS = 180_000;
const TRANSIENT_COOLDOWN_MS = 120_000;
const TRANSIENT_STREAK_WINDOW_MS = 120_000;
const TRANSIENT_STREAK_THRESHOLD = 2;

const SEARCH_CACHE_TTL_MS = 5 * 60 * 1000;
const SEARCH_CACHE_MAX_ENTRIES = 128;

const KEYLESS_HTML_PROVIDERS = new Set<WebSearchProvider>(["bing", "duckduckgo"]);

interface BackendHealth {
	cooldownUntil: number;
	transientFailures: number;
	lastTransientAt: number;
}

interface TokenBucket {
	tokens: number;
	updatedAt: number;
	burst: number;
	refillPerMs: number;
}

export interface CachedSearchEntry {
	provider: WebSearchProvider;
	results: WebSearchResultItem[];
	searchId?: string;
	fallback?: { from: WebSearchProvider; reason: SearchFailureKind };
	cachedAt: number;
}

const healthMap = new Map<string, BackendHealth>();
const limiterMap = new Map<string, TokenBucket>();
const cacheMap = new Map<string, CachedSearchEntry>();
const resetCallbacks = new Set<() => void>();

export function registerSearchRuntimeReset(cb: () => void): void {
	resetCallbacks.add(cb);
}

/** Clear all in-process search cooldowns, rate limiters, result cache, and engine sessions. */
export function resetSearchRuntimeState(): void {
	healthMap.clear();
	limiterMap.clear();
	cacheMap.clear();
	for (const cb of resetCallbacks) cb();
}

function backendKey(backend: WebSearchBackendConfig): string {
	return `${backend.provider}:${backend.baseUrl}`;
}

export function isBackendCoolingDown(backend: WebSearchBackendConfig, now = Date.now()): boolean {
	const state = healthMap.get(backendKey(backend));
	if (!state) return false;
	if (state.cooldownUntil <= now) {
		state.cooldownUntil = 0;
		return false;
	}
	return true;
}

export function recordBackendSuccess(backend: WebSearchBackendConfig): void {
	healthMap.delete(backendKey(backend));
}

export function recordBackendFailure(
	backend: WebSearchBackendConfig,
	kind: SearchFailureKind,
	retryAfterMs?: number,
	now = Date.now(),
): void {
	if (kind === "configuration" || kind === "invalid_request") return;
	const key = backendKey(backend);
	const state = healthMap.get(key) ?? { cooldownUntil: 0, transientFailures: 0, lastTransientAt: 0 };
	if (kind === "rate_limit") {
		const duration = Math.max(RATE_LIMIT_COOLDOWN_MS, Math.min(retryAfterMs ?? 0, RATE_LIMIT_MAX_COOLDOWN_MS));
		state.cooldownUntil = Math.max(state.cooldownUntil, now + duration);
		healthMap.set(key, state);
		return;
	}
	if (kind === "challenge") {
		state.cooldownUntil = Math.max(state.cooldownUntil, now + CHALLENGE_COOLDOWN_MS);
		healthMap.set(key, state);
		return;
	}
	// timeout / unavailable / invalid_response: cool down after consecutive failures within window.
	if (now - state.lastTransientAt > TRANSIENT_STREAK_WINDOW_MS) {
		state.transientFailures = 0;
	}
	state.transientFailures += 1;
	state.lastTransientAt = now;
	if (state.transientFailures >= TRANSIENT_STREAK_THRESHOLD) {
		state.cooldownUntil = Math.max(state.cooldownUntil, now + TRANSIENT_COOLDOWN_MS);
		state.transientFailures = 0;
	}
	healthMap.set(key, state);
}

/**
 * Reorder eligible backends so healthy ones come before cooling-down ones while preserving
 * configured priority within each group. Cooled-down backends remain at the tail so search
 * still attempts them if every eligible candidate is cooling down.
 */
export function orderBackendsByHealth(backends: WebSearchBackendConfig[], now = Date.now()): WebSearchBackendConfig[] {
	const healthy: WebSearchBackendConfig[] = [];
	const cooling: WebSearchBackendConfig[] = [];
	for (const backend of backends) {
		if (isBackendCoolingDown(backend, now)) {
			cooling.push(backend);
		} else {
			healthy.push(backend);
		}
	}
	return [...healthy, ...cooling];
}

export async function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
	if (ms <= 0) {
		signal?.throwIfAborted();
		return;
	}
	signal?.throwIfAborted();
	await new Promise<void>((resolve, reject) => {
		const timer = setTimeout(() => {
			listener?.[Symbol.dispose]();
			resolve();
		}, ms);
		timer.unref?.();
		const listener = signal
			? addAbortListener(signal, () => {
					clearTimeout(timer);
					reject(signal.reason);
				})
			: undefined;
	});
}

function getBucket(backend: WebSearchBackendConfig, now: number): TokenBucket {
	const key = backendKey(backend);
	let bucket = limiterMap.get(key);
	if (!bucket) {
		const isKeyless = KEYLESS_HTML_PROVIDERS.has(backend.provider);
		const burst = isKeyless ? 4 : 10;
		const rpm = isKeyless ? 20 : 60;
		bucket = { tokens: burst, updatedAt: now, burst, refillPerMs: rpm / 60_000 };
		limiterMap.set(key, bucket);
	}
	const elapsed = Math.max(0, now - bucket.updatedAt);
	bucket.tokens = Math.min(bucket.burst, bucket.tokens + elapsed * bucket.refillPerMs);
	bucket.updatedAt = now;
	return bucket;
}

/**
 * Gently pace rapid bursts against the same backend without starving the request timeout budget.
 */
export async function acquireSearchSlot(
	backend: WebSearchBackendConfig,
	signal: AbortSignal | undefined,
	maxWaitMs: number,
): Promise<void> {
	signal?.throwIfAborted();
	const bucket = getBucket(backend, performance.now());
	if (bucket.tokens >= 1) {
		bucket.tokens -= 1;
		return;
	}
	const waitMs = Math.ceil((1 - bucket.tokens) / bucket.refillPerMs);
	if (waitMs > maxWaitMs) {
		// Budget is too tight to sleep; let the request proceed rather than timing out locally.
		return;
	}
	bucket.tokens -= 1;
	await sleepAbortable(waitMs, signal);
}

export function buildSearchCacheKey(request: ResolvedWebSearchRequest, backends: WebSearchBackendConfig[]): string {
	const chain = backends.map((b) => `${b.provider}:${b.baseUrl}:${b.mode ?? ""}`).join("|");
	const queries = [...request.queries].sort().join("\n");
	const include = [...request.includeDomains].sort().join(",");
	const exclude = [...request.excludeDomains].sort().join(",");
	return [
		request.query.trim().toLowerCase(),
		queries.toLowerCase(),
		request.objective?.trim().toLowerCase() ?? "",
		String(request.count),
		include,
		exclude,
		request.publishedAfter ?? "",
		chain,
	].join("\0");
}

export function readSearchCache(key: string, now = Date.now()): CachedSearchEntry | null {
	const entry = cacheMap.get(key);
	if (!entry) return null;
	if (now - entry.cachedAt >= SEARCH_CACHE_TTL_MS) {
		cacheMap.delete(key);
		return null;
	}
	// Refresh LRU order.
	cacheMap.delete(key);
	cacheMap.set(key, entry);
	return entry;
}

export function writeSearchCache(key: string, entry: Omit<CachedSearchEntry, "cachedAt">, now = Date.now()): void {
	if (entry.results.length === 0) return;
	if (cacheMap.has(key)) {
		cacheMap.delete(key);
	} else if (cacheMap.size >= SEARCH_CACHE_MAX_ENTRIES) {
		const oldestKey = cacheMap.keys().next().value;
		if (oldestKey !== undefined) cacheMap.delete(oldestKey);
	}
	cacheMap.set(key, { ...entry, cachedAt: now });
}
