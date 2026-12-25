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
import type { ResolvedMcpServer } from "./config.js";

const STDIO_CLOSE_TIMEOUT_MS = 2_000;
const MAX_HTTP_REDIRECTS = 5;

export type McpTransportFactory = (server: ResolvedMcpServer) => Promise<McpTransport>;

function hasActiveProxyEnv(): boolean {
	return Boolean(
		process.env.PIPICLAW_PROXY?.trim() ||
			process.env.HTTP_PROXY?.trim() ||
			process.env.http_proxy?.trim() ||
			process.env.HTTPS_PROXY?.trim() ||
			process.env.https_proxy?.trim(),
	);
}

/**
 * Wrap `globalThis.fetch` with Pipiclaw's SSRF `network-guard` (when enabled), checking both the
 * initial URL and any redirect hops while delegating actual HTTP transport (and proxy routing via
 * the global undici dispatcher) to `globalThis.fetch`.
 */
function createGuardedMcpFetch(getSecurityConfig: () => SecurityConfig): McpFetch {
	return async (input, init) => {
		const securityConfig = getSecurityConfig();
		const guardActive = securityConfig.enabled && securityConfig.networkGuard.enabled;
		if (!guardActive) {
			return globalThis.fetch(input, init);
		}
		const viaProxy = hasActiveProxyEnv();
		let currentUrl = typeof input === "string" ? input : input.toString();
		await validateNetworkTarget(currentUrl, { config: securityConfig, viaProxy });

		let redirects = 0;
		while (true) {
			const response = await globalThis.fetch(currentUrl, { ...init, redirect: "manual" });
			if (
				response.status >= 300 &&
				response.status < 400 &&
				response.headers.get("location") &&
				redirects < MAX_HTTP_REDIRECTS
			) {
				const nextUrl = new URL(response.headers.get("location")!, currentUrl).toString();
				await validateRedirectTarget(nextUrl, { config: securityConfig, viaProxy });
				currentUrl = nextUrl;
				redirects++;
				continue;
			}
			return response;
		}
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
