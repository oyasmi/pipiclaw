import { Readable } from "node:stream";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { requestMock } = vi.hoisted(() => ({ requestMock: vi.fn() }));

function undiciReply(status: number, data: Buffer | string, headers: Record<string, string> = {}) {
	const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
	const body = Readable.from(buf.byteLength > 0 ? [buf] : []) as Readable & { dump: () => Promise<void> };
	body.dump = async () => {};
	return { statusCode: status, headers, body };
}

vi.mock("undici", async (importOriginal) => {
	const actual = await importOriginal<typeof import("undici")>();
	return { ...actual, request: requestMock };
});

import { DEFAULT_TOOLS_CONFIG } from "../src/config/tools.js";
import { DEFAULT_SECURITY_CONFIG } from "../src/security/config.js";
import { createWebHttpClient } from "../src/web/client.js";

// R5: a manually-followed redirect (maxRedirections: 0 on undici, so this loop's header decision
// is the only one made) must not carry a caller's credential headers across an origin change.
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
			.mockResolvedValueOnce(undiciReply(302, "", { location: "https://93.184.216.34/next" }))
			.mockResolvedValueOnce(undiciReply(200, "ok"));

		const client = createWebHttpClient(context);
		await client.request({
			url: "https://93.184.216.34/start",
			headers: { Authorization: "Bearer secret-token" },
			timeoutMs: 5000,
		});

		expect(requestMock).toHaveBeenCalledTimes(2);
		expect(requestMock.mock.calls[1]?.[1]?.headers?.Authorization).toBe("Bearer secret-token");
	});

	it("strips caller headers across a cross-origin redirect", async () => {
		requestMock
			.mockResolvedValueOnce(undiciReply(302, "", { location: "https://203.0.113.20/next" }))
			.mockResolvedValueOnce(undiciReply(200, "ok"));

		const client = createWebHttpClient(context);
		await client.request({
			url: "https://93.184.216.34/start",
			headers: { Authorization: "Bearer secret-token", "X-Subscription-Token": "provider-key" },
			timeoutMs: 5000,
		});

		expect(requestMock).toHaveBeenCalledTimes(2);
		const secondCallHeaders = requestMock.mock.calls[1]?.[1]?.headers;
		expect(secondCallHeaders?.Authorization).toBeUndefined();
		expect(secondCallHeaders?.["X-Subscription-Token"]).toBeUndefined();
		expect(secondCallHeaders?.["User-Agent"]).toBeTruthy();
	});

	it("restores caller headers if a redirect chain returns to the original origin", async () => {
		requestMock
			.mockResolvedValueOnce(undiciReply(302, "", { location: "https://203.0.113.20/away" }))
			.mockResolvedValueOnce(undiciReply(302, "", { location: "https://93.184.216.34/back" }))
			.mockResolvedValueOnce(undiciReply(200, "ok"));

		const client = createWebHttpClient(context);
		await client.request({
			url: "https://93.184.216.34/start",
			headers: { Authorization: "Bearer secret-token" },
			timeoutMs: 5000,
		});

		expect(requestMock).toHaveBeenCalledTimes(3);
		expect(requestMock.mock.calls[1]?.[1]?.headers?.Authorization).toBeUndefined();
		expect(requestMock.mock.calls[2]?.[1]?.headers?.Authorization).toBe("Bearer secret-token");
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

			requestMock.mockImplementation(async () => undiciReply(200, "ok"));

			const guardedClient = createWebHttpClient({
				webConfig: { ...DEFAULT_TOOLS_CONFIG.tools.web, proxy: null },
				securityConfig: {
					...DEFAULT_SECURITY_CONFIG,
					networkGuard: { ...DEFAULT_SECURITY_CONFIG.networkGuard, enabled: true },
				},
				workspaceDir: "/workspace",
			});

			// Non-bypassed public domain routes through undici ProxyAgent without local DNS.
			await guardedClient.request({ url: "https://docs.example.invalid/guide", timeoutMs: 5000 });
			expect(requestMock.mock.calls[0]?.[1]?.dispatcher?.constructor?.name).toBe("ProxyAgent");

			// Bypassed host skips PIPICLAW_PROXY and uses a DNS-pinned undici Agent.
			await guardedClient.request({ url: "https://93.184.216.34/direct", timeoutMs: 5000 });
			expect(requestMock.mock.calls[1]?.[1]?.dispatcher?.constructor?.name).toBe("Agent");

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
			expect(requestMock.mock.calls[2]?.[1]?.dispatcher).toBeUndefined();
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
