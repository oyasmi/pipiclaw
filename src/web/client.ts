/**
 * The shared HTTP client behind the web tools: DNS pinning for validated targets, undici for
 * direct and HTTP/HTTPS proxy requests, and `socks-proxy-agent` strictly for SOCKS proxies.
 */
import { Buffer } from "node:buffer";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP, type LookupFunction } from "node:net";
import { SocksProxyAgent } from "socks-proxy-agent";
import { Agent, type Dispatcher, ProxyAgent, request as undiciRequest } from "undici";
import type { PipiclawWebToolsConfig } from "../config/tools.js";
import { logSecurityEvent } from "../security/logger.js";
import { NetworkGuardError, validateNetworkTarget, validateRedirectTarget } from "../security/network.js";
import type { SecurityConfig } from "../security/types.js";
import { resolveProxyFromEnv, shouldBypassProxy } from "../shared/proxy-bypass.js";
import { errorMessage } from "../shared/text-utils.js";

export const WEB_USER_AGENT =
	"Mozilla/5.0 (Macintosh; Intel Mac OS X 14_7_2) AppleWebKit/537.36 (KHTML, like Gecko) Pipiclaw/0.5";
export const BROWSER_USER_AGENT =
	"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/139.0.0.0 Safari/537.36";
export const WEB_MAX_REDIRECTS = 5;

export interface WebRuntimeContext {
	webConfig: PipiclawWebToolsConfig;
	securityConfig: SecurityConfig;
	workspaceDir: string;
	appHomeDir?: string;
	channelId?: string;
}

export interface WebHttpResponse {
	status: number;
	finalUrl: string;
	headers: Record<string, string>;
	setCookies: string[];
	body: Buffer;
}

export interface WebHttpRequestOptions {
	method?: "GET" | "POST";
	url: string;
	headers?: Record<string, string>;
	params?: Record<string, string | number | boolean | undefined>;
	data?: unknown;
	timeoutMs: number;
	signal?: AbortSignal;
	maxRedirects?: number;
	maxResponseBytes?: number;
}

export class WebResponseError extends Error {}

export class WebHttpError extends Error {
	constructor(
		message: string,
		readonly code?: "ETIMEDOUT" | "ECONNABORTED" | "NETWORK",
		options?: ErrorOptions,
	) {
		super(message, options);
		this.name = "WebHttpError";
	}
}

const httpProxyCache = new Map<string, ProxyAgent>();
const socksAgentCache = new Map<string, SocksProxyAgent>();

function extractSetCookies(headers: unknown): string[] {
	if (!headers || typeof headers !== "object") return [];
	const raw = (headers as Record<string, unknown>)["set-cookie"];
	if (typeof raw === "string") return raw.trim() ? [raw] : [];
	if (Array.isArray(raw))
		return raw.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
	return [];
}

function mergeHeaders(base: Record<string, string>, override?: Record<string, string>): Record<string, string> {
	if (!override) return { ...base };
	const result: Record<string, string> = {};
	const keyByLower = new Map<string, string>();
	for (const [key, value] of Object.entries(base)) {
		const lower = key.toLowerCase();
		keyByLower.set(lower, key);
		result[key] = value;
	}
	for (const [key, value] of Object.entries(override)) {
		const lower = key.toLowerCase();
		const existing = keyByLower.get(lower);
		if (existing && existing !== key) {
			delete result[existing];
		}
		keyByLower.set(lower, key);
		result[key] = value;
	}
	return result;
}

function normalizeHeaders(headers: unknown): Record<string, string> {
	if (!headers || typeof headers !== "object") {
		return {};
	}
	const result: Record<string, string> = {};
	for (const [key, value] of Object.entries(headers)) {
		if (typeof value === "string") {
			result[key.toLowerCase()] = value;
		} else if (Array.isArray(value)) {
			result[key.toLowerCase()] = value.join(", ");
		} else if (value !== undefined && value !== null) {
			result[key.toLowerCase()] = String(value);
		}
	}
	return result;
}

function buildUrlWithParams(
	url: string,
	params: Record<string, string | number | boolean | undefined> | undefined,
): string {
	if (!params) {
		return url;
	}
	const resolved = new URL(url);
	for (const [key, value] of Object.entries(params)) {
		if (value === undefined) {
			continue;
		}
		resolved.searchParams.set(key, String(value));
	}
	return resolved.toString();
}

// Pin the exact IP that the network guard validated so the actual socket connects there,
// closing DNS-rebinding TOCTOU while keeping the hostname for Host header and TLS SNI.
function pinnedLookup(address: string): LookupFunction {
	const family = isIP(address);
	return ((_hostname, options, callback) => {
		const cb = (typeof options === "function" ? options : callback) as (
			err: NodeJS.ErrnoException | null,
			address: string | { address: string; family: number }[],
			family?: number,
		) => void;
		const wantsAll = typeof options === "object" && options?.all === true;
		if (wantsAll) {
			cb(null, [{ address, family }]);
		} else {
			cb(null, address, family);
		}
	}) as LookupFunction;
}

function resolveWebProxyUrl(requestUrl: string, explicitProxy: string | null): string | undefined {
	const trimmedExplicit = explicitProxy?.trim();
	if (trimmedExplicit) {
		if (trimmedExplicit.toLowerCase() === "direct") {
			return undefined;
		}
		return trimmedExplicit;
	}
	const pipiclawProxy = process.env.PIPICLAW_PROXY?.trim();
	if (pipiclawProxy) {
		const noProxy =
			process.env.PIPICLAW_NO_PROXY?.trim() || process.env.NO_PROXY?.trim() || process.env.no_proxy?.trim();
		if (!shouldBypassProxy(requestUrl, noProxy)) {
			try {
				new URL(pipiclawProxy);
				return pipiclawProxy;
			} catch {
				// Invalid PIPICLAW_PROXY is already warned at startup; fall through to standard proxy env.
			}
		} else {
			return undefined;
		}
	}
	return resolveProxyFromEnv(requestUrl);
}

function getHttpProxyDispatcher(proxyUrl: string): ProxyAgent {
	const cached = httpProxyCache.get(proxyUrl);
	if (cached) return cached;
	const agent = new ProxyAgent(proxyUrl);
	httpProxyCache.set(proxyUrl, agent);
	return agent;
}

function getSocksAgent(proxyUrl: string): SocksProxyAgent {
	const cached = socksAgentCache.get(proxyUrl);
	if (cached) return cached;
	const agent = new SocksProxyAgent(proxyUrl);
	socksAgentCache.set(proxyUrl, agent);
	return agent;
}

function serializeRequestBody(
	data: unknown,
	headers: Record<string, string>,
): { body: string | Buffer | Uint8Array | undefined; headers: Record<string, string> } {
	if (data === undefined || data === null) return { body: undefined, headers };
	if (typeof data === "string" || Buffer.isBuffer(data) || data instanceof Uint8Array) {
		return { body: data, headers };
	}
	const hasContentType = Object.keys(headers).some((k) => k.toLowerCase() === "content-type");
	return {
		body: JSON.stringify(data),
		headers: hasContentType ? headers : { "Content-Type": "application/json", ...headers },
	};
}

function buildHopSignal(
	timeoutMs: number,
	callerSignal?: AbortSignal,
): { signal: AbortSignal; cleanup: () => void; didTimeout: () => boolean } {
	const controller = new AbortController();
	let timedOut = false;
	const onCallerAbort = () => {
		controller.abort(callerSignal?.reason);
	};
	if (callerSignal?.aborted) {
		controller.abort(callerSignal.reason);
	} else {
		callerSignal?.addEventListener("abort", onCallerAbort, { once: true });
	}
	const timer =
		Number.isFinite(timeoutMs) && timeoutMs > 0
			? setTimeout(() => {
					timedOut = true;
					controller.abort(new Error(`Request timed out after ${timeoutMs}ms`));
				}, timeoutMs)
			: undefined;
	timer?.unref?.();
	return {
		signal: controller.signal,
		didTimeout: () => timedOut,
		cleanup: () => {
			if (timer) clearTimeout(timer);
			callerSignal?.removeEventListener("abort", onCallerAbort);
		},
	};
}

function classifyTransportError(
	err: unknown,
	callerSignal: AbortSignal | undefined,
	didTimeout: boolean,
): WebHttpError | unknown {
	if (err instanceof WebResponseError || err instanceof WebHttpError) return err;
	if (callerSignal?.aborted) return callerSignal.reason ?? err;
	if (didTimeout) return new WebHttpError(errorMessage(err), "ETIMEDOUT", { cause: err });
	const code =
		typeof err === "object" && err && "code" in err && typeof (err as { code?: unknown }).code === "string"
			? (err as { code: string }).code
			: "";
	if (
		code === "UND_ERR_CONNECT_TIMEOUT" ||
		code === "UND_ERR_HEADERS_TIMEOUT" ||
		code === "UND_ERR_BODY_TIMEOUT" ||
		code === "ETIMEDOUT" ||
		(err instanceof Error && err.name === "TimeoutError")
	) {
		return new WebHttpError(errorMessage(err), "ETIMEDOUT", { cause: err });
	}
	if (code === "ECONNABORTED") {
		return new WebHttpError(errorMessage(err), "ECONNABORTED", { cause: err });
	}
	return new WebHttpError(errorMessage(err), "NETWORK", { cause: err });
}

async function readBoundedStream(stream: AsyncIterable<unknown>, maxBytes: number | undefined): Promise<Buffer> {
	const limit = maxBytes ?? Number.POSITIVE_INFINITY;
	const chunks: Buffer[] = [];
	let total = 0;
	for await (const raw of stream) {
		const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw as Uint8Array);
		total += chunk.byteLength;
		if (total > limit) {
			throw new WebResponseError(`Response exceeds maxResponseBytes (${maxBytes} bytes)`);
		}
		chunks.push(chunk);
	}
	return total === 0 ? Buffer.alloc(0) : Buffer.concat(chunks, total);
}

async function sendViaSocks(params: {
	method: "GET" | "POST";
	url: string;
	headers: Record<string, string>;
	body: string | Buffer | Uint8Array | undefined;
	proxyUrl: string;
	maxResponseBytes: number | undefined;
	signal: AbortSignal;
}): Promise<{ status: number; headers: Record<string, string>; setCookies: string[]; body: Buffer }> {
	const parsed = new URL(params.url);
	const requester = parsed.protocol === "https:" ? httpsRequest : httpRequest;
	const agent = getSocksAgent(params.proxyUrl);
	return new Promise((resolve, reject) => {
		const req = requester(
			parsed,
			{
				method: params.method,
				headers: params.headers,
				agent,
				signal: params.signal,
			},
			(res) => {
				const status = res.statusCode ?? 0;
				const setCookies = extractSetCookies(res.headers);
				const headers = normalizeHeaders(res.headers);
				const contentLength = Number.parseInt(headers["content-length"] ?? "", 10);
				if (params.maxResponseBytes && Number.isFinite(contentLength) && contentLength > params.maxResponseBytes) {
					res.destroy();
					reject(new WebResponseError(`Response exceeds maxResponseBytes (${params.maxResponseBytes} bytes)`));
					return;
				}
				readBoundedStream(res, params.maxResponseBytes)
					.then((body) => resolve({ status, headers, setCookies, body }))
					.catch((err) => {
						res.destroy();
						reject(err);
					});
			},
		);
		req.on("error", reject);
		if (params.body !== undefined) {
			req.write(params.body);
		}
		req.end();
	});
}

async function logBlockedRequest(context: WebRuntimeContext, error: NetworkGuardError): Promise<void> {
	await logSecurityEvent(
		context.workspaceDir,
		context.securityConfig,
		{
			type: "network",
			tool: "web",
			channelId: context.channelId,
			url: error.url,
			stage: error.stage,
			resolvedHost: error.resolvedHost,
			resolvedAddress: error.resolvedAddress,
			category: error.category,
			reason: error.message,
		},
		context.appHomeDir,
	);
}

function decodeBody(body: Buffer): string {
	return new TextDecoder("utf-8", { fatal: false }).decode(body);
}

function isRedirectStatus(status: number): boolean {
	return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

export class WebHttpClient {
	private readonly context: WebRuntimeContext;

	constructor(context: WebRuntimeContext) {
		this.context = context;
	}

	async validateTarget(url: string): Promise<void> {
		try {
			let viaProxy = false;
			try {
				viaProxy = Boolean(resolveWebProxyUrl(url, this.context.webConfig.proxy));
			} catch {
				// Malformed URL is validated and reported as NetworkGuardError below.
			}
			await validateNetworkTarget(url, { config: this.context.securityConfig, viaProxy });
		} catch (error) {
			if (error instanceof NetworkGuardError) {
				await logBlockedRequest(this.context, error);
			}
			throw error;
		}
	}

	async request(options: WebHttpRequestOptions): Promise<WebHttpResponse> {
		const maxRedirects = options.maxRedirects ?? WEB_MAX_REDIRECTS;
		let currentUrl = buildUrlWithParams(options.url, options.params);
		let method = options.method ?? "GET";
		let data = options.data;
		// Strip caller-supplied credential headers whenever a manual redirect changes origin.
		const credentialedOrigin = new URL(currentUrl).origin;

		for (let redirectCount = 0; redirectCount <= maxRedirects; redirectCount++) {
			options.signal?.throwIfAborted();
			let proxyUrl: string | undefined;
			try {
				proxyUrl = resolveWebProxyUrl(currentUrl, this.context.webConfig.proxy);
			} catch {
				// Malformed URL will be rejected cleanly by validateNetworkTarget below.
			}
			let validatedAddress: string | undefined;
			try {
				const guardContext = { config: this.context.securityConfig, viaProxy: Boolean(proxyUrl) };
				const validated =
					redirectCount === 0
						? await validateNetworkTarget(currentUrl, guardContext)
						: await validateRedirectTarget(currentUrl, guardContext);
				validatedAddress = validated.resolvedAddress;
			} catch (error) {
				if (error instanceof NetworkGuardError) {
					await logBlockedRequest(this.context, error);
				}
				throw error;
			}
			options.signal?.throwIfAborted();

			const sameOrigin = new URL(currentUrl).origin === credentialedOrigin;
			const baseHeaders = mergeHeaders(
				{
					"User-Agent": WEB_USER_AGENT,
					Accept: "*/*",
				},
				sameOrigin ? options.headers : undefined,
			);
			const { body: requestBody, headers: requestHeaders } = serializeRequestBody(data, baseHeaders);
			const isSocks = Boolean(proxyUrl && new URL(proxyUrl).protocol.startsWith("socks"));

			const hop = buildHopSignal(options.timeoutMs, options.signal);
			let status: number;
			let headers: Record<string, string>;
			let setCookies: string[];
			let body: Buffer;
			let pinnedDispatcher: Agent | undefined;
			try {
				if (isSocks && proxyUrl) {
					const res = await sendViaSocks({
						method,
						url: currentUrl,
						headers: requestHeaders,
						body: requestBody,
						proxyUrl,
						maxResponseBytes: options.maxResponseBytes,
						signal: hop.signal,
					});
					status = res.status;
					headers = res.headers;
					setCookies = res.setCookies;
					body = res.body;
				} else {
					let dispatcher: Dispatcher | undefined;
					if (proxyUrl) {
						dispatcher = getHttpProxyDispatcher(proxyUrl);
					} else if (validatedAddress) {
						pinnedDispatcher = new Agent({ connect: { lookup: pinnedLookup(validatedAddress) } });
						dispatcher = pinnedDispatcher;
					}
					const res = await undiciRequest(currentUrl, {
						method,
						headers: requestHeaders,
						body: requestBody,
						signal: hop.signal,
						...(dispatcher ? { dispatcher } : {}),
					});
					status = res.statusCode;
					setCookies = extractSetCookies(res.headers);
					headers = normalizeHeaders(res.headers);
					const contentLength = Number.parseInt(headers["content-length"] ?? "", 10);
					if (
						options.maxResponseBytes &&
						Number.isFinite(contentLength) &&
						contentLength > options.maxResponseBytes
					) {
						await res.body.dump().catch(() => undefined);
						throw new WebResponseError(`Response exceeds maxResponseBytes (${options.maxResponseBytes} bytes)`);
					}
					body = await readBoundedStream(res.body, options.maxResponseBytes);
				}
			} catch (error) {
				throw classifyTransportError(error, options.signal, hop.didTimeout());
			} finally {
				hop.cleanup();
				if (pinnedDispatcher) await pinnedDispatcher.close().catch(() => undefined);
			}

			if (isRedirectStatus(status) && headers.location) {
				if (redirectCount === maxRedirects) {
					throw new WebResponseError(`Too many redirects while fetching ${options.url}`);
				}
				try {
					currentUrl = new URL(headers.location, currentUrl).toString();
				} catch {
					throw new WebResponseError(`Invalid redirect Location header while fetching ${options.url}`);
				}
				if (status === 303 || ((status === 301 || status === 302) && method === "POST")) {
					method = "GET";
					data = undefined;
				}
				continue;
			}

			return {
				status,
				finalUrl: currentUrl,
				headers,
				setCookies,
				body,
			};
		}

		throw new WebResponseError(`Too many redirects while fetching ${options.url}`);
	}

	async requestJson<T>(options: WebHttpRequestOptions): Promise<{ response: WebHttpResponse; data: T }> {
		const response = await this.request({
			...options,
			headers: {
				Accept: "application/json",
				...options.headers,
			},
		});
		const text = decodeBody(response.body);
		try {
			return {
				response,
				data: JSON.parse(text) as T,
			};
		} catch (error) {
			throw new Error(`Expected JSON response from ${options.url}, got invalid JSON: ${errorMessage(error)}`);
		}
	}

	async requestText(options: WebHttpRequestOptions): Promise<{ response: WebHttpResponse; text: string }> {
		const response = await this.request(options);
		return {
			response,
			text: decodeBody(response.body),
		};
	}
}

export function createWebHttpClient(context: WebRuntimeContext): WebHttpClient {
	return new WebHttpClient(context);
}
