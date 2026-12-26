/**
 * Lazy-loaded `@earendil-works/pi-mcp` transport factory for stdio and Streamable HTTP MCP servers.
 *
 * `@earendil-works/pi-mcp` is dynamically imported only when a configured server actually connects,
 * so installations with no MCP servers pay zero startup or memory overhead. HTTP transports wrap
 * `globalThis.fetch` with Pipiclaw's optional `network-guard` SSRF validation (honoring proxy mode).
 */
import type { McpFetch, McpTransport } from "@earendil-works/pi-mcp";
import { validateNetworkTarget, validateRedirectTarget } from "../security/network.js";
import type { SecurityConfig } from "../security/types.js";
import { resolveProxyFromEnv, shouldBypassProxy } from "../shared/proxy-bypass.js";
import type { ResolvedMcpServer } from "./config.js";

const STDIO_CLOSE_TIMEOUT_MS = 2_000;
const MAX_HTTP_REDIRECTS = 5;

export type McpTransportFactory = (server: ResolvedMcpServer) => Promise<McpTransport>;

function isProxiedUrl(url: string): boolean {
	const pipiclawProxy = process.env.PIPICLAW_PROXY?.trim();
	if (pipiclawProxy) {
		const noProxy =
			process.env.PIPICLAW_NO_PROXY?.trim() || process.env.NO_PROXY?.trim() || process.env.no_proxy?.trim();
		if (shouldBypassProxy(url, noProxy)) return false;
		try {
			new URL(pipiclawProxy);
			return true;
		} catch {
			// Invalid PIPICLAW_PROXY falls through to standard proxy env.
		}
	}
	return Boolean(resolveProxyFromEnv(url));
}

function stripBodyHeaders(headers: ConstructorParameters<typeof Headers>[0] | undefined): Headers | undefined {
	if (!headers) return undefined;
	const next = new Headers(headers);
	next.delete("content-length");
	next.delete("content-type");
	return next;
}

/**
 * Wrap `globalThis.fetch` with Pipiclaw's SSRF `network-guard` (when enabled), checking both the
 * initial URL and any redirect hops while stripping credentials across origins and enforcing HTTP
 * redirect semantics.
 */
export function createGuardedMcpFetch(
	getSecurityConfig: () => SecurityConfig,
	fetchImpl: typeof globalThis.fetch = globalThis.fetch,
): McpFetch {
	return async (input, init) => {
		const securityConfig = getSecurityConfig();
		const guardActive = securityConfig.enabled && securityConfig.networkGuard.enabled;
		if (!guardActive) {
			return fetchImpl(input, init);
		}
		let currentUrl = typeof input === "string" ? input : input.toString();
		const initialOrigin = new URL(currentUrl).origin;
		let method = (init?.method ?? "GET").toUpperCase();
		let body = init?.body;
		let headers = init?.headers;

		await validateNetworkTarget(currentUrl, { config: securityConfig, viaProxy: isProxiedUrl(currentUrl) });

		for (let redirects = 0; redirects <= MAX_HTTP_REDIRECTS; redirects++) {
			init?.signal?.throwIfAborted();
			const sameOrigin = new URL(currentUrl).origin === initialOrigin;
			const response = await fetchImpl(currentUrl, {
				...init,
				method,
				body,
				headers: sameOrigin ? headers : undefined,
				redirect: "manual",
			});
			const location = response.headers.get("location");
			if (response.status >= 300 && response.status < 400 && location) {
				await response.body?.cancel().catch(() => undefined);
				if (redirects === MAX_HTTP_REDIRECTS) {
					throw new Error(`MCP HTTP request exceeded maximum redirects (${MAX_HTTP_REDIRECTS}).`);
				}
				const nextUrl = new URL(location, currentUrl).toString();
				await validateRedirectTarget(nextUrl, { config: securityConfig, viaProxy: isProxiedUrl(nextUrl) });
				if (
					response.status === 303 ||
					((response.status === 301 || response.status === 302) && method === "POST")
				) {
					method = "GET";
					body = undefined;
					headers = stripBodyHeaders(headers);
				}
				currentUrl = nextUrl;
				continue;
			}
			return response;
		}
		throw new Error(`MCP HTTP request exceeded maximum redirects (${MAX_HTTP_REDIRECTS}).`);
	};
}

export function createDefaultMcpTransportFactory(getSecurityConfig: () => SecurityConfig): McpTransportFactory {
	return async (server) => {
		const { StdioTransport, StreamableHttpTransport } = await import("@earendil-works/pi-mcp");
		if (server.entry.transport === "stdio") {
			return new StdioTransport({
				command: server.entry.command,
				args: server.entry.args ?? [],
				...(server.entry.cwd ? { cwd: server.entry.cwd } : {}),
				...(server.resolvedEnv ? { env: server.resolvedEnv } : {}),
				inheritEnv: true,
				stderr: "pipe",
				closeTimeoutMs: STDIO_CLOSE_TIMEOUT_MS,
			});
		}
		return new StreamableHttpTransport({
			url: server.entry.url,
			...(server.resolvedHeaders ? { headers: server.resolvedHeaders } : {}),
			fetch: createGuardedMcpFetch(getSecurityConfig),
			openGetStream: false,
		});
	};
}
