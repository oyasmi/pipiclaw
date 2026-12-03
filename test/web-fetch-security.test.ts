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

	it("blocks private resolved addresses (including when preferJina or enableJinaFallback is enabled)", async () => {
		lookupMock.mockResolvedValue([{ address: "169.254.169.254", family: 4 }]);

		await expect(
			runWebFetch(context, {
				url: "https://metadata.example/internal",
				extractMode: "text",
				maxChars: 5000,
				maxImageBytes: context.webConfig.fetch.maxImageBytes,
				maxResponseBytes: context.webConfig.fetch.maxResponseBytes,
				preferJina: false,
				enableJinaFallback: true,
			}),
		).rejects.toThrow(/private network address/i);
		await expect(
			runWebFetch(context, {
				url: "https://metadata.example/internal",
				extractMode: "text",
				maxChars: 5000,
				maxImageBytes: context.webConfig.fetch.maxImageBytes,
				maxResponseBytes: context.webConfig.fetch.maxResponseBytes,
				preferJina: true,
				enableJinaFallback: true,
			}),
		).rejects.toThrow(/private network address/i);
		expect(requestMock).not.toHaveBeenCalled();
	});

	it("blocks localhost before making a request (even with Jina preferred or fallback enabled)", async () => {
		await expect(
			runWebFetch(context, {
				url: "http://localhost/admin",
				extractMode: "text",
				maxChars: 5000,
				maxImageBytes: context.webConfig.fetch.maxImageBytes,
				maxResponseBytes: context.webConfig.fetch.maxResponseBytes,
				preferJina: true,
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
				preferJina: false,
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
				preferJina: false,
				enableJinaFallback: false,
			}),
		).rejects.toThrow(/binary download.*read tool/is);
	});
});
