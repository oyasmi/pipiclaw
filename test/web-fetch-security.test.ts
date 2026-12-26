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
import { createWebFetchTool } from "../src/tools/web-fetch.js";
import { WEB_FETCH_MAX_IMAGE_BYTES, WEB_FETCH_MAX_RESPONSE_BYTES } from "../src/web/config.js";
import { runWebFetch } from "../src/web/fetch.js";
import { useTempDirs } from "./helpers/fixtures.js";

const makeTempDir = useTempDirs("pipiclaw-web-fetch-sec-");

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
				maxImageBytes: WEB_FETCH_MAX_IMAGE_BYTES,
				maxResponseBytes: WEB_FETCH_MAX_RESPONSE_BYTES,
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
				maxImageBytes: WEB_FETCH_MAX_IMAGE_BYTES,
				maxResponseBytes: WEB_FETCH_MAX_RESPONSE_BYTES,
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
				maxImageBytes: WEB_FETCH_MAX_IMAGE_BYTES,
				maxResponseBytes: WEB_FETCH_MAX_RESPONSE_BYTES,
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
				maxImageBytes: WEB_FETCH_MAX_IMAGE_BYTES,
				maxResponseBytes: WEB_FETCH_MAX_RESPONSE_BYTES,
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
			maxImageBytes: WEB_FETCH_MAX_IMAGE_BYTES,
			maxResponseBytes: WEB_FETCH_MAX_RESPONSE_BYTES,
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
				maxImageBytes: WEB_FETCH_MAX_IMAGE_BYTES,
				maxResponseBytes: WEB_FETCH_MAX_RESPONSE_BYTES,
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
				maxImageBytes: WEB_FETCH_MAX_IMAGE_BYTES,
				maxResponseBytes: WEB_FETCH_MAX_RESPONSE_BYTES,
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
				maxImageBytes: WEB_FETCH_MAX_IMAGE_BYTES,
				maxResponseBytes: WEB_FETCH_MAX_RESPONSE_BYTES,
				enableJinaFallback: false,
			}),
		).rejects.toThrow(/binary download.*image\/png/i);

		// Images larger than maxResponseBytes (5 MiB default) still download up to maxImageBytes (10 MiB default),
		// while non-image responses remain capped at maxResponseBytes.
		const tinyPng = Buffer.from(
			"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
			"base64",
		);
		const paddedPng = Buffer.concat([tinyPng, Buffer.alloc(400)]);
		requestMock.mockReset();
		requestMock.mockResolvedValueOnce({
			status: 200,
			headers: { "content-type": "image/png" },
			data: paddedPng,
		});
		const fetchedImage = await runWebFetch(context, {
			url: "https://example.com/large.png",
			extractMode: "markdown",
			maxChars: 5000,
			timeoutMs: 5_000,
			maxImageBytes: 1024,
			maxResponseBytes: 256,
			enableJinaFallback: false,
		});
		expect(fetchedImage.details.extractor).toBe("direct-image");
		expect(requestMock.mock.calls[0]?.[0]?.maxContentLength).toBe(1024);

		requestMock.mockReset();
		requestMock.mockResolvedValueOnce({
			status: 200,
			headers: { "content-type": "text/html" },
			data: Buffer.from(`<html><body>${"x".repeat(400)}</body></html>`),
		});
		await expect(
			runWebFetch(context, {
				url: "https://example.com/oversized.html",
				extractMode: "markdown",
				maxChars: 5000,
				timeoutMs: 200,
				maxImageBytes: 1024,
				maxResponseBytes: 256,
				enableJinaFallback: false,
			}),
		).rejects.toThrow(/maxResponseBytes \(256 bytes\)/);

		// Jina Reader fallback expands "$ENV_VAR" in jina search apiKey and falls back to JINA_API_KEY,
		// never sending an unresolved "$..." literal as a Bearer token.
		vi.stubEnv("CUSTOM_JINA_KEY", "resolved-jina-token");
		try {
			requestMock.mockReset();
			requestMock.mockResolvedValueOnce({
				status: 503,
				headers: { "content-type": "text/html" },
				data: Buffer.from(""),
			});
			requestMock.mockResolvedValueOnce({
				status: 200,
				headers: { "content-type": "application/json" },
				data: Buffer.from(JSON.stringify({ data: { title: "Jina", content: "ok" } })),
			});
			await runWebFetch(
				{
					...context,
					webConfig: {
						...context.webConfig,
						search: { ...context.webConfig.search, provider: "jina", apiKey: "$CUSTOM_JINA_KEY" },
					},
				},
				{
					url: "https://example.com/jina-env",
					extractMode: "markdown",
					maxChars: 5000,
					timeoutMs: 200,
					maxImageBytes: 1024,
					maxResponseBytes: 512,
					enableJinaFallback: true,
				},
			);
			expect(requestMock.mock.calls[1]?.[0]?.headers?.Authorization).toBe("Bearer resolved-jina-token");

			requestMock.mockReset();
			requestMock.mockResolvedValueOnce({
				status: 503,
				headers: { "content-type": "text/html" },
				data: Buffer.from(""),
			});
			requestMock.mockResolvedValueOnce({
				status: 200,
				headers: { "content-type": "application/json" },
				data: Buffer.from(JSON.stringify({ data: { title: "Jina", content: "ok" } })),
			});
			await runWebFetch(
				{
					...context,
					webConfig: {
						...context.webConfig,
						search: { ...context.webConfig.search, provider: "jina", apiKey: "$UNSET_JINA_KEY_XYZ" },
					},
				},
				{
					url: "https://example.com/jina-unset",
					extractMode: "markdown",
					maxChars: 5000,
					timeoutMs: 200,
					maxImageBytes: 1024,
					maxResponseBytes: 512,
					enableJinaFallback: true,
				},
			);
			expect(requestMock.mock.calls[1]?.[0]?.headers?.Authorization).toBeUndefined();
		} finally {
			vi.unstubAllEnvs();
		}
	});

	it("enforces networkGuard on cached web_fetch entries (url and finalUrl)", async () => {
		const deskDir = makeTempDir();
		const targetUrl = "http://127.0.0.1:18789/v1/models";
		requestMock.mockResolvedValueOnce({
			status: 200,
			headers: { "content-type": "application/json" },
			data: Buffer.from(JSON.stringify({ object: "list", data: [] })),
		});

		const openTool = createWebFetchTool({
			webConfig: DEFAULT_TOOLS_CONFIG.tools.web,
			securityConfig: { ...DEFAULT_SECURITY_CONFIG, enabled: false },
			workspaceDir: deskDir,
			deskDir,
		});
		await openTool.execute("call-1", { url: targetUrl });

		const guardedTool = createWebFetchTool({
			webConfig: DEFAULT_TOOLS_CONFIG.tools.web,
			securityConfig: {
				...DEFAULT_SECURITY_CONFIG,
				enabled: true,
				networkGuard: { ...DEFAULT_SECURITY_CONFIG.networkGuard, enabled: true },
			},
			workspaceDir: deskDir,
			deskDir,
		});
		await expect(guardedTool.execute("call-2", { url: targetUrl })).rejects.toThrow(/private network address/i);
	});
});
