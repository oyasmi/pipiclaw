import { beforeEach, describe, expect, it, vi } from "vitest";

const { requestMock } = vi.hoisted(() => ({ requestMock: vi.fn() }));

vi.mock("axios", () => ({
	default: {
		request: requestMock,
	},
}));

import { DEFAULT_TOOLS_CONFIG } from "../src/config/tools.js";
import { DEFAULT_SECURITY_CONFIG } from "../src/security/config.js";
import { createWebHttpClient } from "../src/web/client.js";

// R5: a manually-followed redirect (maxRedirects: 0 on the underlying axios call, so this loop's
// header decision is the only one made) must not carry a caller's credential headers — a
// provider's Authorization or X-Subscription-Token key, in the real callers' case — across an
// origin change. Public IP literals are used throughout so the network guard never needs DNS.
describe("WebHttpClient redirect header scoping", () => {
	const context = {
		webConfig: DEFAULT_TOOLS_CONFIG.tools.web,
		securityConfig: DEFAULT_SECURITY_CONFIG,
		workspaceDir: "/workspace",
	};

	beforeEach(() => {
		requestMock.mockReset();
	});

	it("keeps caller headers across a same-origin redirect", async () => {
		requestMock
			.mockResolvedValueOnce({
				status: 302,
				headers: { location: "https://93.184.216.34/next" },
				data: Buffer.alloc(0),
			})
			.mockResolvedValueOnce({ status: 200, headers: {}, data: Buffer.from("ok") });

		const client = createWebHttpClient(context);
		await client.request({
			url: "https://93.184.216.34/start",
			headers: { Authorization: "Bearer secret-token" },
			timeoutMs: 5000,
		});

		expect(requestMock).toHaveBeenCalledTimes(2);
		expect(requestMock.mock.calls[1]?.[0]?.headers?.Authorization).toBe("Bearer secret-token");
	});

	it("strips caller headers across a cross-origin redirect", async () => {
		requestMock
			.mockResolvedValueOnce({
				status: 302,
				headers: { location: "https://203.0.113.20/next" },
				data: Buffer.alloc(0),
			})
			.mockResolvedValueOnce({ status: 200, headers: {}, data: Buffer.from("ok") });

		const client = createWebHttpClient(context);
		await client.request({
			url: "https://93.184.216.34/start",
			headers: { Authorization: "Bearer secret-token", "X-Subscription-Token": "provider-key" },
			timeoutMs: 5000,
		});

		expect(requestMock).toHaveBeenCalledTimes(2);
		const secondCallHeaders = requestMock.mock.calls[1]?.[0]?.headers;
		expect(secondCallHeaders?.Authorization).toBeUndefined();
		expect(secondCallHeaders?.["X-Subscription-Token"]).toBeUndefined();
		// The hardcoded defaults still go out — only the caller-supplied headers are scoped.
		expect(secondCallHeaders?.["User-Agent"]).toBeTruthy();
	});

	it("restores caller headers if a redirect chain returns to the original origin", async () => {
		requestMock
			.mockResolvedValueOnce({
				status: 302,
				headers: { location: "https://203.0.113.20/away" },
				data: Buffer.alloc(0),
			})
			.mockResolvedValueOnce({
				status: 302,
				headers: { location: "https://93.184.216.34/back" },
				data: Buffer.alloc(0),
			})
			.mockResolvedValueOnce({ status: 200, headers: {}, data: Buffer.from("ok") });

		const client = createWebHttpClient(context);
		await client.request({
			url: "https://93.184.216.34/start",
			headers: { Authorization: "Bearer secret-token" },
			timeoutMs: 5000,
		});

		expect(requestMock).toHaveBeenCalledTimes(3);
		expect(requestMock.mock.calls[1]?.[0]?.headers?.Authorization).toBeUndefined();
		expect(requestMock.mock.calls[2]?.[0]?.headers?.Authorization).toBe("Bearer secret-token");
	});

	it("inherits PIPICLAW_PROXY with PIPICLAW_NO_PROXY bypass, respects proxy='direct', and passes viaProxy to networkGuard", async () => {
		const prevPipiclawProxy = process.env.PIPICLAW_PROXY;
		const prevPipiclawNoProxy = process.env.PIPICLAW_NO_PROXY;
		const prevHttpProxy = process.env.HTTP_PROXY;
		const prevHttpsProxy = process.env.HTTPS_PROXY;
		const prevAllProxy = process.env.ALL_PROXY;
		delete process.env.HTTP_PROXY;
		delete process.env.HTTPS_PROXY;
		delete process.env.ALL_PROXY;
		try {
			process.env.PIPICLAW_PROXY = "http://127.0.0.1:7890";
			process.env.PIPICLAW_NO_PROXY = "93.184.216.34";

			requestMock.mockResolvedValue({ status: 200, headers: {}, data: Buffer.from("ok") });

			const guardedClient = createWebHttpClient({
				webConfig: { ...DEFAULT_TOOLS_CONFIG.tools.web, proxy: null },
				securityConfig: {
					...DEFAULT_SECURITY_CONFIG,
					networkGuard: { ...DEFAULT_SECURITY_CONFIG.networkGuard, enabled: true },
				},
				workspaceDir: "/workspace",
			});

			// Non-bypassed public domain routes through PIPICLAW_PROXY and succeeds under networkGuard without local DNS.
			await guardedClient.request({ url: "https://docs.example.invalid/guide", timeoutMs: 5000 });
			expect(requestMock.mock.calls[0]?.[0]?.httpsAgent?.constructor?.name).toBe("HttpsProxyAgent");

			// Bypassed host skips PIPICLAW_PROXY (falls back to direct DNS-pinned https.Agent, not proxy agent).
			await guardedClient.request({ url: "https://93.184.216.34/direct", timeoutMs: 5000 });
			expect(requestMock.mock.calls[1]?.[0]?.httpsAgent?.constructor?.name).toBe("Agent");

			// Even through a proxy, localhost and metadata hosts stay blocked by networkGuard.
			await expect(
				guardedClient.request({ url: "http://169.254.169.254/latest/meta-data/", timeoutMs: 5000 }),
			).rejects.toThrow(/Blocked|not allowed|private/i);

			// Explicit `proxy: "direct"` bypasses PIPICLAW_PROXY even for non-NO_PROXY hosts.
			const directClient = createWebHttpClient({
				webConfig: { ...DEFAULT_TOOLS_CONFIG.tools.web, proxy: "direct" },
				securityConfig: DEFAULT_SECURITY_CONFIG,
				workspaceDir: "/workspace",
			});
			await directClient.request({ url: "https://203.0.113.20/forced-direct", timeoutMs: 5000 });
			expect(requestMock.mock.calls[2]?.[0]?.httpsAgent).toBeUndefined();
		} finally {
			if (prevPipiclawProxy === undefined) delete process.env.PIPICLAW_PROXY;
			else process.env.PIPICLAW_PROXY = prevPipiclawProxy;
			if (prevPipiclawNoProxy === undefined) delete process.env.PIPICLAW_NO_PROXY;
			else process.env.PIPICLAW_NO_PROXY = prevPipiclawNoProxy;
			if (prevHttpProxy === undefined) delete process.env.HTTP_PROXY;
			else process.env.HTTP_PROXY = prevHttpProxy;
			if (prevHttpsProxy === undefined) delete process.env.HTTPS_PROXY;
			else process.env.HTTPS_PROXY = prevHttpsProxy;
			if (prevAllProxy === undefined) delete process.env.ALL_PROXY;
			else process.env.ALL_PROXY = prevAllProxy;
		}
	});
});
