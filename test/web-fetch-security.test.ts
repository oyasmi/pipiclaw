import { beforeEach, describe, expect, it, vi } from "vitest";

const { requestMock, lookupMock } = vi.hoisted(() => ({
	requestMock: vi.fn(),
	lookupMock: vi.fn(),
}));

vi.mock("axios", () => ({
	default: {
		request: requestMock,
	},
}));

vi.mock("node:dns/promises", () => ({
	lookup: lookupMock,
}));

import { DEFAULT_TOOLS_CONFIG } from "../src/config/tools.js";
import { DEFAULT_SECURITY_CONFIG } from "../src/security/config.js";
import { runWebFetch } from "../src/web/fetch.js";

const context = {
	webConfig: DEFAULT_TOOLS_CONFIG.tools.web,
	securityConfig: {
		...DEFAULT_SECURITY_CONFIG,
		networkGuard: { ...DEFAULT_SECURITY_CONFIG.networkGuard, enabled: true },
	},
	workspaceDir: "/workspace",
	channelId: "dingtalk:dm:test",
};

describe("web fetch security", () => {
	beforeEach(() => {
		requestMock.mockReset();
		lookupMock.mockReset();
	});

	it("blocks private resolved addresses (including when enableJinaFallback is enabled)", async () => {
		lookupMock.mockResolvedValue([{ address: "169.254.169.254", family: 4 }]);

		await expect(
			runWebFetch(context, {
				url: "https://metadata.example/internal",
				extractMode: "text",
				maxChars: 5000,
				maxImageBytes: context.webConfig.fetch.maxImageBytes,
				maxResponseBytes: context.webConfig.fetch.maxResponseBytes,
				enableJinaFallback: true,
			}),
		).rejects.toThrow(/private network address/i);
		expect(requestMock).not.toHaveBeenCalled();
	});

	it("blocks localhost before making a request (even with Jina fallback enabled)", async () => {
		await expect(
			runWebFetch(context, {
				url: "http://localhost/admin",
				extractMode: "text",
				maxChars: 5000,
				maxImageBytes: context.webConfig.fetch.maxImageBytes,
				maxResponseBytes: context.webConfig.fetch.maxResponseBytes,
				enableJinaFallback: true,
			}),
		).rejects.toThrow(/blocked host/i);
		expect(requestMock).not.toHaveBeenCalled();
	});

	it("blocks redirects to private targets without falling back to Jina", async () => {
		lookupMock
			.mockResolvedValueOnce([{ address: "93.184.216.34", family: 4 }])
			.mockResolvedValueOnce([{ address: "127.0.0.1", family: 4 }]);
		requestMock.mockResolvedValueOnce({
			status: 302,
			headers: { location: "http://127.0.0.1/secret" },
			data: Buffer.alloc(0),
		});

		await expect(
			runWebFetch(context, {
				url: "https://example.com/redirect",
				extractMode: "text",
				maxChars: 5000,
				maxImageBytes: context.webConfig.fetch.maxImageBytes,
				maxResponseBytes: context.webConfig.fetch.maxResponseBytes,
				enableJinaFallback: true,
			}),
		).rejects.toThrow(/private network address|blocked host/i);
		expect(requestMock).toHaveBeenCalledTimes(1);
	});

	it("refuses a binary download (PDF) with a download-then-read next step (batch 2.7)", async () => {
		lookupMock.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
		requestMock.mockResolvedValueOnce({
			status: 200,
			headers: { "content-type": "application/pdf" },
			data: Buffer.from("%PDF-1.7 binary bytes"),
		});

		await expect(
			runWebFetch(context, {
				url: "https://example.com/report.pdf",
				extractMode: "text",
				maxChars: 5000,
				maxImageBytes: context.webConfig.fetch.maxImageBytes,
				maxResponseBytes: context.webConfig.fetch.maxResponseBytes,
				enableJinaFallback: false,
			}),
		).rejects.toThrow(/binary download.*read tool/is);
	});

	it("shares one timeout budget across direct fetch and Jina fallback, and preserves direct error if fallback returns non-JSON", async () => {
		lookupMock.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
		requestMock.mockImplementationOnce(
			({ signal }: { signal?: AbortSignal }) =>
				new Promise((_resolve, reject) => {
					signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
				}),
		);
		requestMock.mockResolvedValueOnce({
			status: 200,
			headers: { "content-type": "application/json" },
			data: Buffer.from(JSON.stringify({ data: { title: "Recovered", content: "from reader" } })),
		});

		const recovered = await runWebFetch(context, {
			url: "https://example.com/slow",
			extractMode: "markdown",
			maxChars: 5000,
			timeoutMs: 90,
			maxImageBytes: context.webConfig.fetch.maxImageBytes,
			maxResponseBytes: context.webConfig.fetch.maxResponseBytes,
			enableJinaFallback: true,
		});
		expect(recovered.details.extractor).toBe("jina");
		expect(requestMock).toHaveBeenCalledTimes(2);
		expect(requestMock.mock.calls[0]?.[0]?.timeout).toBe(60);
		expect(requestMock.mock.calls[1]?.[0]?.timeout).toBeLessThanOrEqual(35);

		requestMock.mockReset();
		requestMock.mockResolvedValueOnce({
			status: 503,
			headers: { "content-type": "text/html" },
			data: Buffer.from("origin down"),
		});
		requestMock.mockResolvedValueOnce({
			status: 502,
			headers: { "content-type": "text/html" },
			data: Buffer.from("<html>bad gateway</html>"),
		});
		await expect(
			runWebFetch(context, {
				url: "https://example.com/down",
				extractMode: "markdown",
				maxChars: 5000,
				timeoutMs: 200,
				maxImageBytes: context.webConfig.fetch.maxImageBytes,
				maxResponseBytes: context.webConfig.fetch.maxResponseBytes,
				enableJinaFallback: true,
			}),
		).rejects.toThrow(/HTTP 503.*Jina Reader fallback also failed/i);

		// Reject unsupported image formats (SVG) and HTML masquerading as image/png before inlining.
		requestMock.mockReset();
		requestMock.mockResolvedValueOnce({
			status: 200,
			headers: { "content-type": "image/svg+xml" },
			data: Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'></svg>"),
		});
		await expect(
			runWebFetch(context, {
				url: "https://example.com/icon.svg",
				extractMode: "markdown",
				maxChars: 5000,
				timeoutMs: 200,
				maxImageBytes: context.webConfig.fetch.maxImageBytes,
				maxResponseBytes: context.webConfig.fetch.maxResponseBytes,
				enableJinaFallback: false,
			}),
		).rejects.toThrow(/binary download.*image\/svg\+xml/i);

		requestMock.mockReset();
		requestMock.mockResolvedValueOnce({
			status: 200,
			headers: { "content-type": "image/png" },
			data: Buffer.from("<html><body>403 Forbidden</body></html>"),
		});
		await expect(
			runWebFetch(context, {
				url: "https://example.com/fake.png",
				extractMode: "markdown",
				maxChars: 5000,
				timeoutMs: 200,
				maxImageBytes: context.webConfig.fetch.maxImageBytes,
				maxResponseBytes: context.webConfig.fetch.maxResponseBytes,
				enableJinaFallback: false,
			}),
		).rejects.toThrow(/binary download.*image\/png/i);
	});
});
